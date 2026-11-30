/**
 * Agentic QE v3 - MCP Server Entry Point
 *
 * Starts the MCP protocol server for stdio communication.
 * Also starts an HTTP server for AG-UI/A2A/A2UI protocols if AQE_HTTP_PORT is set.
 * Based on claude-flow's MCP pattern.
 *
 * Usage:
 *   npm run mcp
 *   npx tsx src/mcp/entry.ts
 *
 * Environment Variables:
 *   AQE_HTTP_PORT: Port for HTTP server (0 = disabled, default: 0)
 *   AQE_VERBOSE: Enable verbose logging
 *   AQE_MCP_DAEMON: 1 = daemon mode (#1158): stdin EOF does not shut the
 *     server down; only honoured when stdin is not a pipe. See daemon-mode.ts.
 *   AQE_DAEMON_HEARTBEAT_SECONDS / AQE_DAEMON_LOG_MAX_SIZE: daemon mode only,
 *     heartbeat interval and daemon.log size cap (#1207).
 */

import { quickStart, MCPProtocolServer } from './protocol-server';
import { createHTTPServer, type HTTPServer } from './http-server.js';
import { createRequire } from 'module';
import { bootstrapTokenTracking, shutdownTokenTracking } from '../init/token-bootstrap.js';
import { closeLiveAuditSessions, killLiveAuditSessionsSync } from '../integrations/browser/agent-browser/audit-sessions.js';
import { initializeExperienceCapture, stopCleanupTimer } from '../learning/experience-capture-middleware.js';
import { createInfraHealingOrchestratorSync, ShellCommandRunner } from '../strange-loop/infra-healing/index.js';
import { setInfraHealingOrchestrator, handleFleetInit, isFleetInitialized } from './handlers/index.js';
import { parallelPrefetch } from '../boot/parallel-prefetch.js';
import { initFeatureFlagsFromEnv } from '../integrations/ruvector/feature-flags.js';
import { resetSharedRvfAdapter } from '../integrations/ruvector/shared-rvf-adapter.js';
import { resetSharedRvfDualWriter } from '../integrations/ruvector/shared-rvf-dual-writer.js';
import { claimProcessLifecycle, closeRegisteredStores } from '../kernel/process-lifecycle.js';
import { INTERACTIVE_LOCK_WAIT_MS, isLockedMessage, retryOnceWhenLocked, setLockWaitCap } from '../shared/sqlite-lock-wait.js';
import { setDefaultFileReaderHardlinks } from '../shared/io/file-reader.js';
import { getBackgroundWorkersState, startBackgroundWorkers } from './background-workers.js';
import { deferStoreStartup } from './store-startup.js';
import { enableLazyFleetInit } from './lazy-fleet-init.js';
import { findProjectRoot } from '../kernel/project-root.js';
import { applyDatabaseFreeProject, isProjectInitialized } from '../kernel/project-store.js';
import {
  DAEMON_HEARTBEAT_ENV, DAEMON_LOG_MAX_SIZE_ENV, DAEMON_LOG_PATH_ENV, DAEMON_MODE_ENV,
  createDaemonLogRotator, detectStdinKind, parseDaemonHeartbeatMs, parseDaemonLogMaxBytes,
  resolveStdinGuardMode, startDaemonHeartbeat, type DaemonHeartbeatStatus,
} from './daemon-mode.js';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };

let server: MCPProtocolServer | null = null;
let httpServer: HTTPServer | null = null;

/**
 * Close the shared RVF stores (#801). Closing the native handle is what removes
 * its own `patterns.rvf.lock` marker; an adapter that never opened (or another
 * live process's store) is untouched. Both resets are synchronous and
 * idempotent: each handle is closed at most once however many shutdown paths
 * reach this.
 */
function releaseSharedRvfStores(): void {
  // Dual writer first, then the adapter, each independent of the other's failure.
  try { resetSharedRvfDualWriter(); } catch { /* best effort */ }
  try { resetSharedRvfAdapter(); } catch { /* best effort */ }
}

let processStoresReleased = false;

/** Bound on closing open accessibility-audit browser sessions at shutdown (#1465). */
const AUDIT_SESSION_CLOSE_MS = 1500;

/** Longest graceful shutdown waits for queued memory.db writes (#1283). */
const SHUTDOWN_WRITE_DRAIN_MS = 2000;
/** The drain ends this long after shutdown starts, before the 3 s watchdog. */
const SHUTDOWN_DRAIN_DEADLINE_MS = 2700;

/**
 * Release every process-wide store exactly once, on every shutdown path:
 * the shared RVF stores first, then the kernel's unified persistence/memory
 * (registered closers), whose close() checkpoints the memory.db WAL. All
 * synchronous, so the process 'exit' backstop can run it too; never throws.
 */
function releaseProcessStores(): void {
  if (processStoresReleased) return;
  processStoresReleased = true;
  releaseSharedRvfStores();
  try { closeRegisteredStores(); } catch { /* best effort */ }
}

async function main(): Promise<void> {
  // #1263: a write waiting on another process's lock blocks the event loop, so
  // memory writes wait briefly per attempt and retry asynchronously instead.
  setLockWaitCap(INTERACTIVE_LOCK_WAIT_MS);
  // #1350: every FileReader in this process serves MCP callers, who name the
  // paths read, so a file with more than one hardlink is refused. FileReader
  // reads cannot disclose a node_modules exemption, so there is none.
  setDefaultFileReaderHardlinks('refuse');
  initFeatureFlagsFromEnv();
  // Output startup message BEFORE suppressing stderr (Claude Code health check needs this)
  const version = pkg.version;
  process.stderr.write(`[agentic-qe-v3] MCP server starting v${version}\n`);

  // Handle graceful shutdown (includes QualityDaemon)
  const shutdownDaemon = async () => {
    try {
      const { getDaemon } = await import('../workers/daemon.js');
      const daemon = getDaemon();
      // Stop quality daemon first (if started)
      try { const qd = daemon.getQualityDaemon(); await qd.stop(); } catch { /* not started */ }
      await daemon.stop();
    } catch { /* ignore */ }
  };

  // Issue #513: single idempotent shutdown shared by every termination trigger
  // (signals + stdin EOF). A re-entrancy guard prevents overlapping runs, and
  // an unref()'d watchdog guarantees the process exits even if a graceful step
  // hangs — the old async SIGTERM handler could stall on an await that never
  // resolved, which is why `kill <pid>` appeared to be "ignored" and only
  // `kill -9` worked.
  let shuttingDown = false;
  let stopDaemonHeartbeat: (() => void) | null = null;
  let daemonStatus: (() => DaemonHeartbeatStatus | undefined) | null = null;
  const daemonWarnings: string[] = [];
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    originalStderrWrite(`[AQE] Shutting down (${reason})\n`);
    stopDaemonHeartbeat?.();

    const shutdownStarted = Date.now();
    const watchdog = setTimeout(() => {
      originalStderrWrite('[AQE] Shutdown watchdog fired — forcing exit\n');
      process.exit(0);
    }, 3000);
    watchdog.unref();

    try {
      // #1465: close the browser sessions of audits still running; their
      // agent-browser daemons would otherwise outlive this process.
      await closeLiveAuditSessions(AUDIT_SESSION_CLOSE_MS).catch(() => undefined);
      stopCleanupTimer();
      await shutdownTokenTracking();
      await shutdownDaemon();
      if (httpServer) {
        await httpServer.stop();
      }
      if (server) {
        await server.stop();
      }
    } catch { /* best-effort — the watchdog still guarantees exit */ } finally {
      // #1283: writes still queued behind another process's lock would run
      // on a closed handle and be lost. Give them until shortly before the
      // watchdog (at most SHUTDOWN_WRITE_DRAIN_MS) to land.
      try {
        const { drainUnifiedMemoryWrites } = await import('../kernel/unified-memory.js');
        const drainMs = Math.min(SHUTDOWN_WRITE_DRAIN_MS, shutdownStarted + SHUTDOWN_DRAIN_DEADLINE_MS - Date.now());
        if (!(await drainUnifiedMemoryWrites(drainMs))) {
          originalStderrWrite('[AQE] Shutdown: queued memory.db writes still locked; closing without them\n');
        }
      } catch { /* best effort */ }
      // Close data stores AFTER the server has drained connections, and even
      // when a step above threw. Shared pattern-store consumers leave
      // singleton disposal to this lifecycle; memory.db closes last.
      releaseProcessStores();
    }
    process.exit(0);
  };

  // #801: this server owns the process lifecycle. The kernel stores' and the
  // `aqe` CLI wrapper's SIGINT/SIGTERM handlers, and the JSON-RPC `shutdown`
  // method, route to this one shutdown instead of calling process.exit()
  // underneath it (which skipped the drain and leaked patterns.rvf.lock).
  claimProcessLifecycle({ name: 'mcp', shutdown: (reason) => { void shutdown(reason); } });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  // Last line of defence for exits that bypass shutdown() (the watchdog, or a
  // process.exit elsewhere): 'exit' listeners run synchronously on every exit.
  process.on('exit', releaseProcessStores);
  // #1465: any audit session still open on exit: SIGTERM its daemon (Linux).
  process.on('exit', killLiveAuditSessionsSync);

  // Issue #513: when the parent (e.g. the Claude Code session) exits, our stdin
  // reaches EOF. An orphaned stdio MCP server has no parent to serve, so exit
  // instead of lingering at high CPU. Guarded to a piped stdin so an
  // interactive TTY debug session (Ctrl-D) is unaffected.
  // #1158: start-daemon.cjs runs the server with no stdin and AQE_MCP_DAEMON=1;
  // that daemon mode skips this guard (only when stdin is not a client pipe).
  const stdinGuard = resolveStdinGuardMode(process.env, detectStdinKind(process.stdin));
  const daemonLogPath = process.env[DAEMON_LOG_PATH_ENV];
  delete process.env[DAEMON_MODE_ENV]; // never inherited by processes we spawn
  delete process.env[DAEMON_LOG_PATH_ENV];
  if (stdinGuard.mode === 'stdio') {
    process.stdin.on('end', () => { void shutdown('stdin-eof'); });
    process.stdin.on('close', () => { void shutdown('stdin-close'); });
  } else if (stdinGuard.mode === 'daemon') {
    // Worker timers are unref'd (#513), so a daemon with no stdin needs its
    // own ref'd timer to stay up, from the start of boot; it also logs
    // liveness to daemon.log.
    // #1207: each heartbeat also keeps daemon.log under its size cap.
    const heartbeat = parseDaemonHeartbeatMs(process.env[DAEMON_HEARTBEAT_ENV]);
    const logCap = parseDaemonLogMaxBytes(process.env[DAEMON_LOG_MAX_SIZE_ENV]);
    for (const parsed of [heartbeat, logCap]) if (parsed.warning) daemonWarnings.push(parsed.warning);
    const log = (message: string): void => { originalStderrWrite(message); }; // declared further down
    stopDaemonHeartbeat = startDaemonHeartbeat(
      log,
      () => daemonStatus?.(),
      heartbeat.value,
      createDaemonLogRotator(daemonLogPath, logCap.value, log),
    );
  }

  // Catch unhandled exceptions/rejections to prevent MCP connection drops
  process.on('uncaughtException', (error) => {
    process.stderr.write(`[AQE] FATAL uncaught exception: ${error.message}\n`);
    // Don't exit — keep MCP connection alive
  });
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[AQE] WARN unhandled rejection: ${reason}\n`);
  });

  // Suppress stderr output in MCP mode (stdio expects clean JSON-RPC)
  // This must come AFTER the startup message for Claude Code health checks
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  // Allow more message types through for better debugging
  const allowedPatterns = ['FATAL', '[MCP]', 'ERROR', 'WARN', '[AQE]', 'Deprecation'];
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    // Only write to stderr if it matches allowed patterns
    if (typeof chunk === 'string') {
      if (allowedPatterns.some(pattern => chunk.includes(pattern))) {
        return originalStderrWrite(chunk);
      }
    }
    return true;
  }) as typeof process.stderr.write;

  // CRITICAL (stdio MCP framing): stdout must carry ONLY JSON-RPC messages.
  // Lazily-loaded subsystems use console.log() for diagnostics (e.g.
  // "[ParserRegistry] tree-sitter…", "[AdversarialDefense]…", "[Daemon] Not
  // running"). Those stray lines interleave with the JSON-RPC stream and make
  // strict clients (OpenCode, the official MCP SDK) fail with "Failed to get
  // tools". console.log/info/debug default to stdout, so re-route them to the
  // (filtered) stderr. JSON-RPC responses are written via the transport's
  // process.stdout.write directly and are unaffected.
  const routeConsoleToStderr = (...args: unknown[]): void => {
    process.stderr.write(
      args.map(a => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ') + '\n',
    );
  };
  console.log = routeConsoleToStderr as typeof console.log;
  console.info = routeConsoleToStderr as typeof console.info;
  console.debug = routeConsoleToStderr as typeof console.debug;

  try {
    // IMP-06: Run independent init tasks in parallel via parallelPrefetch.
    // Token tracking, experience capture, infra-healing, and fleet init are
    // all independent — total startup time is bounded by the slowest task
    // rather than the sum of all tasks.
    // Database-free mode (AQE_MEMORY_BACKEND=memory): boot the SAME subsystems as
    // normal — fleet, experience capture, ReasoningBank, workers, CrossPhaseHooks —
    // but every persistence layer (unified memory, RVF, hypergraph, sessions,
    // results) is gated to run in-memory and write nothing under .agentic-qe/.
    // This keeps full functional parity (health, domains, memory delete,
    // cross-phase stats) while remaining database-free.
    // #1498: a `--no-database` project stays in-memory even when the server
    // was registered without its env (e.g. a user-scope MCP entry).
    const projectRoot = findProjectRoot();
    applyDatabaseFreeProject(projectRoot);
    const memOnly = process.env.AQE_MEMORY_BACKEND === 'memory';
    if (memOnly) {
      originalStderrWrite('[MCP] Database-free mode: in-memory backend (full feature parity)\n');
    }
    // #1498: in a project that was never initialized, start without creating
    // .agentic-qe/. Everything that opens the store waits for the first
    // tool that writes (lazy fleet init) or an explicit fleet_init.
    const deferStore = !memOnly && !isProjectInitialized(projectRoot);
    if (deferStore) {
      originalStderrWrite('[MCP] Project not initialized: no store until a tool writes, fleet_init, or `aqe init`\n');
    }

    // Startup's fleet auto-init; in an uninitialized project the first tool
    // that writes runs it instead (#1498).
    const autoInitFleet = async () => {
      // #1356: a memory.db locked past the busy_timeout fails the
      // (queued, non-blocking) startup migrations; try once more so the
      // fleet still comes up once the other process lets go.
      const fleetResult = await retryOnceWhenLocked(
        () => handleFleetInit({
          topology: 'hierarchical',
          maxAgents: 15,
          // handleFleetInit forces the in-memory kernel backend when
          // AQE_MEMORY_BACKEND=memory, so 'hybrid' here is self-correcting.
          memoryBackend: 'hybrid',
          lazyLoading: true,
        }),
        (result) => !result.success && isLockedMessage(result.error),
        () => originalStderrWrite('[MCP] Fleet auto-init found memory.db locked; retrying once\n'),
      );
      if (fleetResult.success) {
        originalStderrWrite(`[MCP] Fleet ready: ${fleetResult.data?.fleetId}\n`);
      } else {
        originalStderrWrite(`[MCP] WARNING: Fleet auto-init failed: ${fleetResult.error}\n`);
      }
      return fleetResult;
    };

    originalStderrWrite('[MCP] Initializing subsystems in parallel...\n');
    const prefetchResult = await parallelPrefetch([
      {
        // ADR-042: Initialize token tracking and optimization
        name: 'token-tracking',
        fn: async () => {
          await bootstrapTokenTracking({
            enableOptimization: true,
            enablePersistence: !memOnly,
            verbose: process.env.AQE_VERBOSE === 'true',
          });
        },
      },
      {
        // ADR-051: Initialize experience capture and unified memory BEFORE server starts.
        // This ensures all tool invocations (domain, memory, core) use unified memory
        // from the first request. In database-free mode unified memory is an ephemeral
        // :memory: DB, so this is safe and keeps full functional parity.
        name: 'experience-capture',
        fn: async () => {
          if (deferStore) return;
          await initializeExperienceCapture();
        },
      },
      {
        // ADR-057: Initialize infrastructure self-healing
        name: 'infra-healing',
        fn: async () => {
          const __filename = fileURLToPath(import.meta.url);
          const __dirname = dirname(__filename);
          const playbookPath = resolve(__dirname, '../strange-loop/infra-healing/default-playbook.yaml');
          let playbookContent: string;
          try {
            playbookContent = readFileSync(playbookPath, 'utf-8');
          } catch {
            // Fallback for bundled environments where the YAML may not be at the resolved path
            playbookContent = [
              'services:',
              '  postgres:',
              '    healthCheck: "pg_isready -h localhost -p 5432"',
              '    recover: "echo postgres-recovery-placeholder"',
              '    verify: "pg_isready -h localhost -p 5432"',
              '  redis:',
              '    healthCheck: "redis-cli ping"',
              '    recover: "echo redis-recovery-placeholder"',
              '    verify: "redis-cli ping"',
              '  node:',
              '    healthCheck: "node --version"',
              '    recover: "echo node-recovery-placeholder"',
              '    verify: "node --version"',
            ].join('\n');
          }

          if (playbookContent) {
            const infraOrchestrator = createInfraHealingOrchestratorSync({
              commandRunner: new ShellCommandRunner(),
              playbook: playbookContent,
            });
            setInfraHealingOrchestrator(infraOrchestrator);
            originalStderrWrite(`[MCP] Infra-healing ready (${infraOrchestrator.getPlaybook().listServices().length} services)\n`);
          } else {
            originalStderrWrite('[MCP] Infra-healing skipped: no playbook found\n');
          }
        },
      },
      {
        // Auto-initialize fleet so tools work without requiring an explicit
        // fleet_init call. In database-free mode the kernel runs on the in-memory
        // backend (and unified memory / RVF are gated to write nothing), so the
        // fleet boots normally without touching .agentic-qe/.
        name: 'fleet-init',
        fn: async () => {
          if (deferStore) return;
          await autoInitFleet();
        },
      },
    ]);

    // Log prefetch results
    if (prefetchResult.completedTasks.length > 0) {
      originalStderrWrite(`[MCP] Initialized: ${prefetchResult.completedTasks.join(', ')} (${prefetchResult.totalTimeMs.toFixed(0)}ms)\n`);
    }
    for (const failed of prefetchResult.failedTasks) {
      originalStderrWrite(`[MCP] WARNING: ${failed.name} init failed: ${failed.error}\n`);
    }

    // Start the MCP server
    originalStderrWrite('[MCP] Starting server...\n');
    server = await quickStart({
      name: 'agentic-qe-v3',
      version,
    });
    originalStderrWrite('[MCP] Ready\n');

    // Subsystems that open the store: now, or on the first fleet_init (#1498).
    const startStoreSubsystems = async (): Promise<void> => {
      // Eagerly initialize CrossPhaseHooks so kv_store / qcsd-memory rows
      // actually grow under sustained queen-event-handlers traffic. The lazy
      // singleton in hooks/cross-phase-hooks.ts is created on first use, but
      // its initialize() (config-load + memory wiring) only runs when
      // explicitly called. Doing it here means hook events fire through a
      // fully-initialized executor from the first MCP request.
      try {
        const { getCrossPhaseHookExecutor } = await import('../hooks/cross-phase-hooks.js');
        await getCrossPhaseHookExecutor().initialize();
        originalStderrWrite('[MCP] CrossPhaseHooks initialized (eager init via patch 010)\n');
      } catch (cpErr) {
        originalStderrWrite(`[MCP] WARNING: CrossPhaseHooks eager init failed: ${cpErr instanceof Error ? cpErr.message : 'unknown'}\n`);
      }

      // Pre-warm ReasoningBankService so HNSW A is populated before the first
      // task_orchestrate arrives. Fire-and-forget: getReasoningBankService()
      // builds the singleton + EnhancedReasoningBankAdapter.initialize() +
      // HNSW A index population. Without this, the first task_orchestrate pays
      // the cold-start cost and routing falls through to context-only matches.
      void (async () => {
        try {
          const { getReasoningBankService } = await import('./services/reasoning-bank-service.js');
          await getReasoningBankService();
          originalStderrWrite('[MCP] ReasoningBank prewarmed\n');
        } catch (rbErr) {
          originalStderrWrite(`[MCP] WARNING: ReasoningBank prewarm failed: ${rbErr instanceof Error ? rbErr.message : 'unknown'}\n`);
        }
      })();

      // IMP-10: Start background workers (heartbeat scheduler, etc.) and the
      // QualityDaemon. #1061: AQE_WORKERS_ENABLED=false skips both.
      await startBackgroundWorkers(originalStderrWrite);
    };
    if (deferStore) {
      deferStoreStartup(async () => {
        await initializeExperienceCapture();
        await startStoreSubsystems();
      });
      // The first write tool runs the fleet init (and so the held startup).
      enableLazyFleetInit(autoInitFleet, isFleetInitialized);
    } else {
      await startStoreSubsystems();
    }

    if (stdinGuard.warning) originalStderrWrite(stdinGuard.warning);
    for (const warning of daemonWarnings) originalStderrWrite(warning);
    if (stdinGuard.mode === 'daemon') {
      if (getBackgroundWorkersState().state !== 'disabled') {
        const { getDaemon } = await import('../workers/daemon.js');
        daemonStatus = () => {
          const health = getDaemon().getStatus().workerManager;
          const workers = Object.values(health.workers);
          return {
            totalWorkers: health.totalWorkers,
            errorWorkers: health.errorWorkers,
            totalExecutions: workers.reduce((sum, w) => sum + w.totalExecutions, 0),
            failedExecutions: workers.reduce((sum, w) => sum + w.failedExecutions, 0),
          };
        };
      }
      originalStderrWrite(`[AQE] Daemon mode (${DAEMON_MODE_ENV}): stdin EOF ignored; stop with SIGTERM (stop-daemon.cjs)\n`);
    }

    // Start HTTP server for AG-UI/A2A/A2UI if port is specified
    const httpPort = parseInt(process.env.AQE_HTTP_PORT || '0', 10);
    if (httpPort > 0) {
      try {
        originalStderrWrite(`[AQE] Starting HTTP server on port ${httpPort}...\n`);
        httpServer = createHTTPServer({
          // Share event adapter with MCP server for event streaming
          eventAdapter: server.getEventAdapter(),
        });
        await httpServer.start(httpPort);
        originalStderrWrite(`[AQE] HTTP server ready on port ${httpPort}\n`);
        originalStderrWrite(`[AQE] Protocols: AG-UI (SSE), A2A (Discovery), A2UI (Surfaces)\n`);
        originalStderrWrite(`[AQE] Endpoints:\n`);
        originalStderrWrite(`[AQE]   GET  /.well-known/agent.json - Platform discovery\n`);
        originalStderrWrite(`[AQE]   POST /agent/stream          - AG-UI SSE streaming\n`);
        originalStderrWrite(`[AQE]   POST /a2a/tasks             - Task submission\n`);
        originalStderrWrite(`[AQE]   GET  /health                - Health check\n`);
      } catch (httpError) {
        originalStderrWrite(`[AQE] WARNING: HTTP server failed to start: ${httpError}\n`);
        // Don't fail startup, MCP server is primary
      }
    }

    // Keep the process alive - the server listens on stdin
    // The process will exit when stdin closes or SIGINT/SIGTERM is received
  } catch (error) {
    // Write error to stderr for debugging (won't interfere with JSON-RPC)
    originalStderrWrite(`[MCP Entry] Fatal error: ${error}\n`);
    process.exit(1);
  }
}

// H3: main() runs fire-and-forget, so a rejection that escapes its internal
// try/catch would otherwise hit the unhandledRejection handler above — which
// deliberately keeps the server alive at *runtime*. A failed *startup* must
// instead exit non-zero, especially on the in-process `agentic-qe mcp` path
// (#528) where the CLI wrapper awaits a never-resolving promise and would
// otherwise hang with a half-dead server and a zero exit code.
main().catch((error) => {
  process.stderr.write(`[MCP Entry] Fatal startup error: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
