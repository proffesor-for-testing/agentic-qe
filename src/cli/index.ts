#!/usr/bin/env node

/**
 * Agentic QE v3 - Command Line Interface
 *
 * Provides CLI access to the v3 DDD architecture through the Queen Coordinator.
 * All commands delegate to domain services via the coordination layer.
 *
 * Refactored to use CommandRegistry and handlers for better maintainability.
 * See: cli/handlers/ for command implementations
 * See: cli/commands/ for additional command modules
 */

import { toErrorMessage } from '../shared/error-utils.js';
import { initFeatureFlagsFromEnv } from '../integrations/ruvector/feature-flags.js';
import { createRequire } from 'node:module';
import { Command } from 'commander';
import chalk from 'chalk';
import type { QEKernel } from '../kernel/interfaces.js';
import type { WorkflowOrchestrator } from '../coordination/workflow-orchestrator.js';
import { DomainName, ALL_DOMAINS } from '../shared/types';
import type { VisualAccessibilityAPI } from '../domains/visual-accessibility/plugin.js';
import type { RequirementsValidationExtendedAPI } from '../domains/requirements-validation/plugin.js';

// Handler interfaces — type-only, erased at compile time
import type { CLIContext } from './handlers/interfaces.js';

// ============================================================================
// Route internal diagnostics to stderr, filtered by AQE_LOG_LEVEL / LOG_LEVEL /
// AQE_VERBOSE (default: warn), so stdout stays clean for CI/JSON.
// ============================================================================

import { applyCommandVerbosity, installCliLogGate, isCliLogLevelEnabled } from './log-gate.js';
import { LogLevel } from '../logging/index.js';
import { formatErrorForLog } from '../logging/redaction.js';
import { releaseCliProcessStores } from './process-store-cleanup.js';

installCliLogGate();
// Backstop for direct process.exit() paths as well as cleanupAndExit(). An
// in-process MCP owner still drains before exit; this callback is synchronous.
process.on('exit', releaseCliProcessStores);

// ============================================================================
// CLI State
// ============================================================================

const context: CLIContext = {
  kernel: null,
  queen: null,
  router: null,
  workflowOrchestrator: null,
  scheduledWorkflows: new Map(),
  persistentScheduler: null,
  initialized: false,
};

/**
 * Register domain workflow actions with the WorkflowOrchestrator (Issue #206)
 */
function registerDomainWorkflowActions(
  kernel: QEKernel,
  orchestrator: WorkflowOrchestrator
): void {
  // Register visual-accessibility workflow actions
  const visualAccessibilityAPI = kernel.getDomainAPI<VisualAccessibilityAPI>('visual-accessibility');
  if (visualAccessibilityAPI?.registerWorkflowActions) {
    try {
      visualAccessibilityAPI.registerWorkflowActions(orchestrator);
    } catch (error) {
      console.error(
        chalk.yellow(`  Warning: Could not register visual-accessibility workflow actions: ${toErrorMessage(error)}`)
      );
    }
  }

  // Register requirements-validation workflow actions (QCSD Ideation Swarm)
  const requirementsValidationAPI = kernel.getDomainAPI<RequirementsValidationExtendedAPI>('requirements-validation');
  if (requirementsValidationAPI?.registerWorkflowActions) {
    try {
      requirementsValidationAPI.registerWorkflowActions(orchestrator);
    } catch (error) {
      console.error(
        chalk.yellow(`  Warning: Could not register requirements-validation workflow actions: ${toErrorMessage(error)}`)
      );
    }
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

async function autoInitialize(): Promise<void> {
  const { QEKernelImpl } = await import('../kernel/kernel.js');
  const { CrossDomainEventRouter } = await import('../coordination/cross-domain-router.js');
  const { DefaultProtocolExecutor } = await import('../coordination/protocol-executor.js');
  const { WorkflowOrchestrator } = await import('../coordination/workflow-orchestrator.js');
  const { createQueenCoordinator } = await import('../coordination/queen-coordinator.js');
  const { createPersistentScheduler } = await import('./scheduler/index.js');
  const { loadCLIDomainPlugins } = await import('./helpers/domain-plugins.js');

  context.kernel = new QEKernelImpl({
    maxConcurrentAgents: 15,
    memoryBackend: 'sqlite',
    hnswEnabled: true,
    lazyLoading: true,
    enabledDomains: [...ALL_DOMAINS],
    // CLI commands are short-lived and don't benefit from the bridge's
    // event-driven domain reactions.
    enableExperienceBridge: false,
  });

  await context.kernel.initialize();
  const domainPlugins = await loadCLIDomainPlugins(context.kernel.plugins);

  context.router = new CrossDomainEventRouter(context.kernel.eventBus);
  await context.router.initialize();

  const getDomainAPI = <T>(domain: DomainName): T | undefined => {
    return context.kernel!.getDomainAPI<T>(domain);
  };
  const protocolExecutor = new DefaultProtocolExecutor(
    context.kernel.eventBus,
    context.kernel.memory,
    getDomainAPI
  );

  context.workflowOrchestrator = new WorkflowOrchestrator(
    context.kernel.eventBus,
    context.kernel.memory,
    context.kernel.coordinator
  );
  await context.workflowOrchestrator.initialize();

  registerDomainWorkflowActions(context.kernel, context.workflowOrchestrator);

  context.persistentScheduler = createPersistentScheduler();

  context.queen = createQueenCoordinator(
    context.kernel,
    context.router,
    protocolExecutor,
    undefined,
    domainPlugins
  );
  await context.queen.initialize();

  // Bridge the CLI-initialized components into the MCP handlers' fleet state.
  // The memory/agent/task/team/pipeline handlers are shared between the MCP
  // server and the CLI and are guarded by isFleetInitialized(); without this
  // bridge every CLI invocation failed with "Fleet not initialized" even
  // after a successful auto-init (MCP-CLI parity).
  const { adoptExternalFleet } = await import('../mcp/handlers/core-handlers.js');
  adoptExternalFleet({
    kernel: context.kernel,
    queen: context.queen,
    router: context.router,
    workflowOrchestrator: context.workflowOrchestrator,
  });

  context.initialized = true;
}

async function ensureInitializedStrict(): Promise<boolean> {
  if (context.initialized && context.kernel && context.queen) {
    return true;
  }

  // For diagnostic commands: check if project was explicitly initialized.
  // #1490: a real store (config.yaml or a non-empty memory.db), not merely
  // the `.agentic-qe` directory, which other tools can leave behind.
  const { requireInitializedProject } = await import('./helpers/require-initialized.js');
  if (!requireInitializedProject({ strict: true })) return false;

  return ensureInitialized();
}

async function ensureInitialized(): Promise<boolean> {
  if (context.initialized && context.kernel && context.queen) {
    return true;
  }

  const showProgress = isCliLogLevelEnabled(LogLevel.INFO);
  if (showProgress) {
    process.stderr.write(chalk.gray('Auto-initializing v3 system...') + '\n');
  }
  const timeout = 30000;
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('Initialization timeout after 30 seconds')), timeout);
  });

  try {
    await Promise.race([autoInitialize(), timeoutPromise]);
    if (showProgress) {
      process.stderr.write(chalk.green('System ready') + '\n\n');
    }
    return true;
  } catch (err) {
    const error = err as Error;
    if (error.message.includes('timeout')) {
      console.error(chalk.red('Initialization timed out after 30 seconds.'));
      console.log(chalk.yellow('Try running `aqe init` manually.'));
    } else {
      console.error(chalk.red('Failed to auto-initialize:'), err);
      console.log(chalk.yellow('Try running `aqe init` manually.'));
    }
    // Callers `return` on false; main() then exits with this code (#758).
    process.exitCode = 1;
    return false;
  }
}

/**
 * Cleanup resources and exit the process
 */
async function cleanupAndExit(code: number | string = 0): Promise<never> {
  // Synchronous best-effort cleanup first — no awaits that could block.
  try {
    if (context.workflowOrchestrator) { context.workflowOrchestrator.dispose().catch(() => {}); }
    if (context.queen) { context.queen.dispose().catch(() => {}); }
    if (context.router) { context.router.dispose().catch(() => {}); }
    if (context.kernel) { context.kernel.dispose().catch(() => {}); }
  } catch { /* best effort */ }

  releaseCliProcessStores();

  // Force exit after synchronous store cleanup. Native NAPI handles (@ruvector/rvf-node and
  // historically @ruvector/router, replaced by hnswlib-node in #399 /
  // ADR-090) create ref'd event loop handles that prevent natural exit,
  // and dynamic import() of cleanup modules can load more native
  // bindings that make it worse. Do not wait for asynchronous disposers here.
  process.exit(code);
}

// ============================================================================
// CLI Program
// ============================================================================

const program = new Command();

const require = createRequire(import.meta.url);
const packageVersion = (require('../../package.json') as { version: string }).version;
const VERSION = typeof __CLI_VERSION__ !== 'undefined' ? __CLI_VERSION__ : packageVersion;

program
  .name('aqe')
  .description('Agentic QE - Domain-Driven Quality Engineering')
  .version(VERSION)
  .addHelpText('after', `
Environment:
  AQE_LOG_LEVEL   Internal log level: debug | info | warn | error | silent (default: warn)
  LOG_LEVEL       Same as AQE_LOG_LEVEL; AQE_LOG_LEVEL takes precedence
  AQE_VERBOSE=1   Shorthand for info-level logging (full system-init output)
Diagnostics are written to stderr; stdout carries command output only.`);

// A command's own --verbose flag (aqe sync|status|workflow|eval ... --verbose)
// raises the log gate to INFO for that run; AQE_LOG_LEVEL / LOG_LEVEL win.
program.hook('preAction', (_thisCommand, actionCommand) => {
  applyCommandVerbosity(actionCommand.opts());
});

// ============================================================================
// Register Handlers (lazy — each handler loads only when its command runs)
// ============================================================================

import { registerLazyCommand, registerLazyHandler } from './lazy-registry.js';
import { isForegroundCommandActive } from './foreground-command.js';
import { requestOwnedShutdown } from '../kernel/process-lifecycle.js';

registerLazyHandler(program, 'init', 'Initialize the AQE v3 system',
  () => import('./handlers/init-handler.js').then(m => m.createInitHandler(cleanupAndExit)),
  context,
);
registerLazyHandler(program, 'status', 'Show system status',
  () => import('./handlers/status-handler.js').then(m => m.createStatusHandler(cleanupAndExit, ensureInitializedStrict)),
  context,
);
registerLazyHandler(program, 'health', 'Check system health',
  () => import('./handlers/status-handler.js').then(m => m.createHealthHandler(cleanupAndExit, ensureInitializedStrict)),
  context,
);
registerLazyHandler(program, 'task', 'Manage QE tasks',
  () => import('./handlers/task-handler.js').then(m => m.createTaskHandler(cleanupAndExit, ensureInitialized)),
  context,
);
registerLazyHandler(program, 'agent', 'Manage QE agents',
  () => import('./handlers/agent-handler.js').then(m => m.createAgentHandler(cleanupAndExit, ensureInitialized)),
  context,
);
registerLazyHandler(program, 'domain', 'Domain operations',
  () => import('./handlers/domain-handler.js').then(m => m.createDomainHandler(cleanupAndExit, ensureInitialized)),
  context,
);
registerLazyHandler(program, 'protocol', 'Execute coordination protocols',
  () => import('./handlers/protocol-handler.js').then(m => m.createProtocolHandler(cleanupAndExit, ensureInitialized)),
  context,
);
registerLazyHandler(program, 'brain', 'Export, import, and inspect QE brain state',
  () => import('./handlers/brain-handler.js').then(m => m.createBrainHandler(cleanupAndExit, ensureInitialized)),
  context,
);
registerLazyHandler(program, 'hypergraph', 'Query the code knowledge hypergraph',
  () => import('./handlers/hypergraph-handler.js').then(m => m.createHypergraphHandler(cleanupAndExit, ensureInitialized)),
  context, ['hg'],
);
registerLazyHandler(program, 'heartbeat', 'Manage the token-free heartbeat scheduler',
  () => import('./handlers/heartbeat-handler.js').then(m => m.createHeartbeatHandler(cleanupAndExit)),
  context,
);
registerLazyHandler(program, 'routing', 'View routing performance, economics, and accuracy',
  () => import('./handlers/routing-handler.js').then(m => m.createRoutingHandler(cleanupAndExit)),
  context,
);

// Workflow command — lazy loaded from commands/workflow.ts
registerLazyCommand(program, {
  name: 'workflow',
  description: 'Manage QE workflows and pipelines (ADR-041)',
  factory: () => import('./commands/workflow.js').then(m => m.createWorkflowCommand(context, cleanupAndExit, ensureInitialized)),
});

registerLazyCommand(program, {
  name: 'test',
  description: 'Test generation, execution, scheduling, and load testing',
  factory: () => import('./commands/test.js').then(m => m.createTestCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'coverage',
  description: 'Coverage analysis shortcut',
  factory: () => import('./commands/coverage.js').then(m => m.createCoverageCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'quality',
  description: 'Quality assessment shortcut',
  factory: () => import('./commands/quality.js').then(m => m.createQualityCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'quality-gate',
  description: 'Two-gate, three-valued quality verdict against a pinned checklist (ADR-119)',
  factory: () => import('./commands/quality-gate.js').then(m => m.createQualityGateCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'security',
  description: 'Security scanning and URL validation',
  factory: () => import('./commands/security.js').then(m => m.createSecurityCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'arena',
  description: 'Competitive test-strategy tournaments (ADR-104)',
  factory: () => import('./commands/arena.js').then(m => m.createArenaCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'code',
  description: 'Code intelligence analysis',
  factory: () => import('./commands/code.js').then(m => m.createCodeCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'completions',
  description: 'Generate shell completions for aqe',
  factory: () => import('./commands/completions.js').then(m => m.createCompletionsCommand(cleanupAndExit)),
});
registerLazyCommand(program, {
  name: 'upgrade',
  description: 'Detect optional native bindings and recommend install / flag changes',
  factory: () => import('./commands/upgrade.js').then(m => m.createUpgradeCommand(cleanupAndExit)),
});
registerLazyCommand(program, {
  name: 'fleet',
  description: 'Fleet operations with multi-agent progress tracking',
  factory: () => import('./commands/fleet.js').then(m => m.createFleetCommand(context, cleanupAndExit, ensureInitialized, registerDomainWorkflowActions)),
});
registerLazyCommand(program, {
  name: 'validate',
  description: 'Validation commands for skills and agents',
  factory: () => import('./commands/validate-swarm.js').then(m => m.createValidateSwarmCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'skill',
  description: 'Skill validation and reporting (ADR-056)',
  factory: () => import('./commands/validate.js').then(m => m.createValidateCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'eval',
  description: 'Run skill evaluation suites in parallel',
  factory: () => import('./commands/eval.js').then(m => m.createEvalCommand()),
});
registerLazyCommand(program, {
  name: 'ci',
  description: 'CI/CD pipeline orchestration',
  factory: () => import('./commands/ci.js').then(m => m.createCICommand(context, cleanupAndExit, ensureInitialized)),
});

// External command modules
registerLazyCommand(program, {
  name: 'token-usage',
  description: 'View and analyze token consumption metrics (ADR-042)',
  factory: () => import('./commands/token-usage.js').then(m => m.createTokenUsageCommand()),
});
registerLazyCommand(program, {
  name: 'llm',
  description: 'LLM Router management (ADR-043)',
  factory: () => import('./commands/llm-router.js').then(m => m.createLLMRouterCommand()),
});
registerLazyCommand(program, {
  name: 'sync',
  description: 'Sync local learning data to cloud PostgreSQL',
  factory: () => import('./commands/sync.js').then(m => m.createSyncCommands()),
});
registerLazyCommand(program, {
  name: 'hooks',
  description: 'Self-learning QE hooks for pattern recognition and guidance',
  factory: () => import('./commands/hooks.js').then(m => m.createHooksCommand()),
});
registerLazyCommand(program, {
  name: 'learning',
  description: 'AQE self-learning system management (standalone, no claude-flow required)',
  factory: () => import('./commands/learning.js').then(m => m.createLearningCommand()),
});
registerLazyCommand(program, {
  name: 'memory',
  description: 'Memory store, retrieve, search, and delete operations',
  // Memory subcommands open only the memory store, not the full v3 system.
  factory: () => Promise.all([
    import('./commands/memory.js'),
    import('./helpers/standalone-memory.js'),
  ]).then(([m, h]) => m.createMemoryCommand(context, cleanupAndExit, h.createEnsureMemoryBackend(context))),
});
registerLazyCommand(program, {
  name: 'mcp',
  description: 'Start the MCP protocol server for Claude Code integration',
  factory: () => import('./commands/mcp.js').then(m => m.createMcpCommand()),
});
registerLazyCommand(program, {
  name: 'platform',
  description: 'Manage coding agent platform configurations',
  factory: () => import('./commands/platform.js').then(m => m.createPlatformCommand()),
});
registerLazyCommand(program, {
  name: 'prove',
  description: 'Generate a verifiable Proof-of-Quality attestation',
  factory: () => import('./commands/prove.js').then(m => m.createProveCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'ruvector',
  description: 'RuVector integration management',
  factory: () => import('./commands/ruvector-commands.js').then(m => m.createRuVectorCommand()),
});
registerLazyCommand(program, {
  name: 'audit',
  description: 'Witness chain audit trail management',
  factory: () => import('./commands/audit.js').then(m => m.createAuditCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'pipeline',
  description: 'Manage YAML deterministic pipelines (Imp-9)',
  factory: () => import('./commands/pipeline.js').then(m => m.createPipelineCommand(context, cleanupAndExit, ensureInitialized)),
});
registerLazyCommand(program, {
  name: 'plugin',
  description: 'Manage external QE domain plugins',
  factory: () => import('./commands/plugin.js').then(m => m.createPluginCommand()),
});
registerLazyCommand(program, {
  name: 'daemon',
  description: 'Manage the QE Quality Daemon',
  factory: () => import('./commands/daemon.js').then(m => m.createDaemonCommand()),
});

// ============================================================================
// Shutdown Handlers
// ============================================================================

// #801: `aqe mcp` runs the MCP server in this process and it claims the
// lifecycle; exiting here would pre-empt its graceful shutdown (which releases
// the shared patterns RVF lock). Every other command keeps the immediate exit.
process.on('SIGINT', async () => {
  if (requestOwnedShutdown('SIGINT')) return;
  console.log(chalk.yellow('\n\nShutting down...'));
  console.log(chalk.green('Shutdown complete\n'));
  await cleanupAndExit(0);
});

process.on('SIGTERM', async () => {
  if (requestOwnedShutdown('SIGTERM')) return;
  console.log(chalk.yellow('\nReceived SIGTERM, shutting down gracefully...'));
  await cleanupAndExit(0);
});

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  // IMP-06: Fast path for --version / -v — skip all heavy initialization
  const { isVersionFastPath } = await import('../boot/fast-paths.js');
  if (isVersionFastPath(process.argv)) {
    console.log(VERSION);
    process.exit(0);
  }

  initFeatureFlagsFromEnv();

  // File recovery must validate its input before anything opens, migrates, or
  // auto-restores the project's database. Commander accepts `--` separators.
  const commandArgs = process.argv.slice(2).filter(arg => arg !== '--');
  const learningSnapshot = commandArgs[0] === 'learning'
    && (commandArgs[1] === 'backup' || commandArgs[1] === 'restore');
  // `aqe init` must not create a mistyped AQE_PROJECT_ROOT, so the check runs
  // before anything resolves or touches the project root.
  if (commandArgs[0] === 'init') {
    const { explicitRootError } = await import('./handlers/init-guard.js');
    const rootError = explicitRootError();
    if (rootError) {
      console.error(chalk.red(`\n  ${rootError}\n`));
      await cleanupAndExit(1);
      return;
    }
  }
  // #1498: a project set up with `aqe init --no-database` stays database-free
  // for every command, not only inside the MCP server's env. `aqe init` picks
  // its own backend (a re-init without the flag switches back to SQLite).
  if (commandArgs[0] !== 'init') {
    const [{ findProjectRoot }, { applyDatabaseFreeProject }] = await Promise.all([
      import('../kernel/project-root.js'),
      import('../kernel/project-store.js'),
    ]);
    applyDatabaseFreeProject(findProjectRoot());
  }
  if (!learningSnapshot) {
    const { bootstrapTokenTracking } = await import('../init/token-bootstrap.js');
    await bootstrapTokenTracking({
      enableOptimization: true,
      enablePersistence: true,
      verbose: process.env.AQE_VERBOSE === 'true',
    });
  }

  await program.parseAsync();

  // Foreground commands own their process lifetime after command dispatch.
  if (isForegroundCommandActive()) return;

  // If the command didn't explicitly exit, clean up and exit now.
  // This prevents process hangs from active handles (domain init, embeddings, etc.)
  await cleanupAndExit(process.exitCode ?? 0);
}

main().catch(async (error) => {
  console.error(chalk.red('Fatal error:'), formatErrorForLog(error));
  await cleanupAndExit(1);
});
