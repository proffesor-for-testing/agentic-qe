/**
 * IMP-10: QE Quality Daemon — Orchestrator
 *
 * Central tick-loop that coordinates all daemon subsystems:
 * - Priority queue processing
 * - Git commit watching
 * - Coverage delta analysis
 * - CI/CD health monitoring
 * - Test suggestion generation
 * - Nightly consolidation (dream cycle)
 * - Notification delivery
 *
 * Resource-aware: throttles when load/CPU > 0.7 or memory > 80% used (resource-guard.ts).
 */

import type { WorkerMemory } from '../interfaces';
import { LoggerFactory } from '../../logging/index.js';
import { checkResources, type ResourceProbe } from './resource-guard';
import { PriorityQueue } from './priority-queue';
import type { DaemonTaskPayload, QueueItem } from './priority-queue';
import { GitWatcher, type GitWatcherOptions } from './git-watcher';
import { CoverageDeltaAnalyzer, type CoverageDeltaOptions } from './coverage-delta';
import { CIMonitor, MAX_CONSECUTIVE_FETCH_FAILURES, type CIMonitorOptions } from './ci-monitor';
import { TestSuggester, type TestSuggesterOptions } from './test-suggester';
import { NightlyConsolidation, type NightlyConsolidationOptions, type DaemonStats } from './nightly-consolidation';
import { NotificationService, type NotificationServiceOptions } from './notification-service';

export interface QualityDaemonConfig {
  /** Tick interval in ms (default: 30s) */
  tickIntervalMs?: number;
  /** CI poll interval in ms (default: 5 min) */
  ciPollIntervalMs?: number;
  /** Coverage check interval in ms (default: 2 min) */
  coverageCheckIntervalMs?: number;
  /** CPU usage threshold to throttle (0-1, default: 0.7) */
  cpuThreshold?: number;
  /** Memory usage threshold to throttle (0-1, default: 0.8) */
  memoryThreshold?: number;
  /** Git watcher options */
  git?: GitWatcherOptions;
  /** Coverage delta options */
  coverage?: CoverageDeltaOptions;
  /** CI monitor options */
  ci?: CIMonitorOptions;
  /** Test suggester options */
  suggestions?: TestSuggesterOptions;
  /** Nightly consolidation options */
  nightly?: NightlyConsolidationOptions;
  /** Notification service options */
  notifications?: NotificationServiceOptions;
  /** Host resource probe overrides (tests); defaults read /proc/meminfo and os. */
  resourceProbe?: ResourceProbe;
}

const DEFAULT_CONFIG: Required<Pick<QualityDaemonConfig, 'tickIntervalMs' | 'ciPollIntervalMs' | 'coverageCheckIntervalMs' | 'cpuThreshold' | 'memoryThreshold'>> = {
  tickIntervalMs: 30_000,
  ciPollIntervalMs: 5 * 60_000,
  coverageCheckIntervalMs: 2 * 60_000,
  cpuThreshold: 0.7,
  memoryThreshold: 0.8,
};

export interface QualityDaemonStatus {
  readonly running: boolean;
  readonly uptimeSeconds: number;
  readonly tickCount: number;
  readonly queueDepth: { now: number; next: number; later: number };
  readonly lastTickAt: number | undefined;
  readonly throttled: boolean;
  /** Why the last tick was throttled (periodic checks skipped); undefined when not. */
  readonly throttleReason: string | undefined;
  /** Ticks whose periodic checks (CI poll, coverage) were skipped by throttling. */
  readonly throttledTicks: number;
  readonly commitsAnalyzed: number;
  readonly suggestionsGenerated: number;
  readonly notificationsSent: number;
  /** 0-100, or null when CI health is unknown (not checked yet, gh unavailable, no runs). */
  readonly ciHealth: number | null;
  /** Why `ciHealth` is null; undefined when it is a measured score. */
  readonly ciHealthReason: string | undefined;
  /** 0-100, or null when coverage health is unknown (not measured yet, no metric collected). */
  readonly coverageHealth: number | null;
  /** Why `coverageHealth` is null; undefined when it is a measured score. */
  readonly coverageHealthReason: string | undefined;
  readonly lastCICheck: number | undefined;
  readonly lastCoverageCheck: number | undefined;
}

export class QualityDaemon {
  // Subsystems
  readonly queue: PriorityQueue;
  readonly gitWatcher: GitWatcher;
  readonly coverageDelta: CoverageDeltaAnalyzer;
  readonly ciMonitor: CIMonitor;
  readonly testSuggester: TestSuggester;
  readonly nightlyConsolidation: NightlyConsolidation;
  readonly notificationService: NotificationService;

  // State
  private tickTimer: NodeJS.Timeout | undefined;
  private _running = false;
  private _startedAt = 0;
  private _tickCount = 0;
  private _lastTickAt: number | undefined;
  private _throttled = false;
  private _throttleReason: string | undefined;
  private _throttledTicks = 0;
  private readonly resourceProbe: ResourceProbe | undefined;
  private readonly logger = LoggerFactory.create('quality-daemon');
  private _commitsAnalyzed = 0;
  private _suggestionsGenerated = 0;
  private _ciHealth: number | null = null;
  private _ciHealthReason: string | undefined = 'not checked yet';
  // #1624: nothing is measured until the first coverage snapshot; unknown, not 100.
  private _coverageHealth: number | null = null;
  private _coverageHealthReason: string | undefined = 'not measured yet';
  private _lastCICheck: number | undefined;
  private _lastCoverageCheck: number | undefined;
  private _memory: WorkerMemory | undefined;

  // Config
  private config: typeof DEFAULT_CONFIG;

  constructor(config?: QualityDaemonConfig) {
    this.config = {
      tickIntervalMs: config?.tickIntervalMs ?? DEFAULT_CONFIG.tickIntervalMs,
      ciPollIntervalMs: config?.ciPollIntervalMs ?? DEFAULT_CONFIG.ciPollIntervalMs,
      coverageCheckIntervalMs: config?.coverageCheckIntervalMs ?? DEFAULT_CONFIG.coverageCheckIntervalMs,
      cpuThreshold: config?.cpuThreshold ?? DEFAULT_CONFIG.cpuThreshold,
      memoryThreshold: config?.memoryThreshold ?? DEFAULT_CONFIG.memoryThreshold,
    };
    this.resourceProbe = config?.resourceProbe;

    this.queue = new PriorityQueue();
    this.gitWatcher = new GitWatcher(this.queue, config?.git);
    this.coverageDelta = new CoverageDeltaAnalyzer(this.queue, config?.coverage);
    this.ciMonitor = new CIMonitor(this.queue, config?.ci);
    this.testSuggester = new TestSuggester(config?.suggestions);
    this.nightlyConsolidation = new NightlyConsolidation(this.queue, config?.nightly);
    this.notificationService = new NotificationService(config?.notifications);
  }

  get running(): boolean {
    return this._running;
  }

  /**
   * Start the quality daemon tick loop.
   */
  async start(memory: WorkerMemory): Promise<void> {
    if (this._running) return;

    this._memory = memory;
    this._running = true;
    this._startedAt = Date.now();

    // Initialize subsystems
    this.notificationService.initialize();
    await this.gitWatcher.start().catch((err) => {
      console.debug('[QualityDaemon] Git watcher failed to start:', err);
    });

    // Start tick loop
    this.scheduleTick();
  }

  /**
   * Stop the quality daemon.
   */
  async stop(): Promise<void> {
    if (!this._running) return;

    this._running = false;

    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = undefined;
    }

    this.gitWatcher.stop();

    // Persist state
    if (this._memory) {
      await this._memory.set('quality-daemon:state', {
        stoppedAt: Date.now(),
        tickCount: this._tickCount,
        commitsAnalyzed: this._commitsAnalyzed,
        suggestionsGenerated: this._suggestionsGenerated,
      });
    }
  }

  /**
   * Get daemon status.
   */
  getStatus(): QualityDaemonStatus {
    return {
      running: this._running,
      uptimeSeconds: this._running
        ? Math.floor((Date.now() - this._startedAt) / 1000)
        : 0,
      tickCount: this._tickCount,
      queueDepth: this.queue.depths,
      lastTickAt: this._lastTickAt,
      throttled: this._throttled,
      throttleReason: this._throttleReason,
      throttledTicks: this._throttledTicks,
      commitsAnalyzed: this._commitsAnalyzed,
      suggestionsGenerated: this._suggestionsGenerated,
      notificationsSent: this.notificationService.sentCount,
      ciHealth: this._ciHealth,
      ciHealthReason: this._ciHealthReason,
      coverageHealth: this._coverageHealth,
      coverageHealthReason: this._coverageHealthReason,
      lastCICheck: this._lastCICheck,
      lastCoverageCheck: this._lastCoverageCheck,
    };
  }

  // ============================================================================
  // Tick Loop
  // ============================================================================

  private scheduleTick(): void {
    if (!this._running) return;
    this.tickTimer = setTimeout(() => this.tick(), this.config.tickIntervalMs);
    // Issue #513: the tick loop must not keep an orphaned process alive on its own.
    this.tickTimer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this._running || !this._memory) return;

    this._tickCount++;
    this._lastTickAt = Date.now();

    // Resource check (#1749: skips are observable via status + debug log)
    const resources = checkResources(this.config, this.resourceProbe);
    [this._throttled, this._throttleReason] = [resources.constrained, resources.reason];
    if (this._throttled) {
      this._throttledTicks++;
      this.logger.debug('Throttled: periodic checks skipped', { reason: resources.reason, ticks: this._throttledTicks });
      // Only process 'now' items when throttled
      await this.processNowItems(this._memory);
      this.scheduleTick();
      return;
    }

    // Process queue items
    await this.processQueue(this._memory);

    // Periodic checks
    await this.runPeriodicChecks(this._memory);

    // Nightly consolidation
    this.nightlyConsolidation.scheduleIfDue();

    // Prune expired queue items
    this.queue.pruneExpired();

    this.scheduleTick();
  }

  private async processQueue(memory: WorkerMemory): Promise<void> {
    // Process up to 10 items per tick to avoid starving the loop
    let processed = 0;
    const maxPerTick = 10;

    while (processed < maxPerTick && !this.queue.isEmpty) {
      const item = this.queue.dequeue();
      if (!item) break;

      await this.handleQueueItem(item, memory);
      processed++;
    }
  }

  private async processNowItems(memory: WorkerMemory): Promise<void> {
    const nowItems = this.queue.drainPriority('now');
    for (const item of nowItems) {
      await this.handleQueueItem(item, memory);
    }
  }

  private async handleQueueItem(
    item: QueueItem<DaemonTaskPayload>,
    memory: WorkerMemory
  ): Promise<void> {
    const payload = item.payload;

    switch (payload.type) {
      case 'git_commit':
        { this._commitsAnalyzed++;
        // Trigger coverage analysis for changed files
        const snapshot = await this.coverageDelta.buildSnapshot(memory);
        if (snapshot) {
          const delta = await this.coverageDelta.analyze(
            snapshot,
            memory,
            payload.changedFiles
          );
          if (delta.regressionDetected) {
            await this.notificationService.send({
              type: 'coverage_drop',
              title: 'Coverage Regression Detected',
              message: `Line coverage delta: ${delta.overallDelta.line.toFixed(1)}% (${delta.affectedFiles.length} files affected)`,
              severity: 'high',
              metadata: { delta: delta.overallDelta, commit: payload.commitHash },
            });
          }
          if (delta.newGaps.length > 0) {
            const suggestions = await this.testSuggester.suggest(
              delta.newGaps,
              payload.changedFiles ?? [],
              memory
            );
            this._suggestionsGenerated += suggestions.length;
            if (suggestions.length > 0) {
              await this.notificationService.send({
                type: 'suggestion_available',
                title: 'New Test Suggestions Available',
                message: `${suggestions.length} test suggestions generated for uncovered code`,
                severity: 'info',
                metadata: { count: suggestions.length },
              });
            }
          }
        }
        break; }

      case 'coverage_delta': {
        // coverage_delta items are enqueued by analyze() when regression/gaps
        // are found. The analysis itself was already completed by the
        // git_commit handler or periodic check that triggered it.
        // Here we just ensure pending test suggestions are surfaced.
        const pending = await this.testSuggester.getPending(memory);
        if (pending.length > 0) {
          await this.notificationService.send({
            type: 'suggestion_available',
            title: 'Test Suggestions Pending',
            message: `${pending.length} test suggestions awaiting review`,
            severity: 'info',
            metadata: { count: pending.length },
          });
        }
        break;
      }

      case 'gate_failure':
        await this.notificationService.send({
          type: 'gate_failure',
          title: `Quality Gate Failed: ${payload.gateName}`,
          message: `Score ${payload.score} below threshold ${payload.threshold}`,
          severity: 'critical',
          metadata: { gate: payload.gateName, score: payload.score, threshold: payload.threshold },
        });
        break;

      case 'ci_failure':
        await this.notificationService.send({
          type: 'ci_failure',
          title: `CI Failure: ${payload.workflowName}`,
          message: `Workflow ${payload.workflowName} run #${payload.runId} concluded: ${payload.conclusion}`,
          severity: 'high',
          metadata: { workflow: payload.workflowName, runId: payload.runId },
        });
        break;

      case 'nightly': {
        const stats: DaemonStats = {
          coverageHealth: this._coverageHealth,
          ciHealth: this._ciHealth,
          commitsAnalyzed: this._commitsAnalyzed,
          suggestionsGenerated: this._suggestionsGenerated,
          notificationsSent: this.notificationService.sentCount,
          queueDepthAvg: this.queue.size,
          uptimeSeconds: Math.floor((Date.now() - this._startedAt) / 1000),
        };
        await this.nightlyConsolidation.execute(memory, stats);
        break;
      }

      default: {
        // Exhaustiveness check — TypeScript will error if a new payload type
        // is added to DaemonTaskPayload without handling it here.
        const _exhaustive: never = payload;
        console.warn('[QualityDaemon] Unhandled payload type:', (_exhaustive as any).type);
      }
    }
  }

  private async runPeriodicChecks(memory: WorkerMemory): Promise<void> {
    const now = Date.now();

    // CI check
    if (
      !this._lastCICheck ||
      now - this._lastCICheck >= this.config.ciPollIntervalMs
    ) {
      try {
        const report = await this.ciMonitor.check(memory);
        // #1610: an unknown score stays null with its reason; it never falls
        // back to 100 or to the previous measurement.
        this._ciHealth = report.healthScore;
        this._ciHealthReason = report.unavailable
          ? `${report.unavailable.reason}: ${report.unavailable.detail}`
          : report.healthScore === null
            ? 'no workflow runs found'
            : undefined;
        this._lastCICheck = now;

        // #1609: notify on state transitions only, not on every poll.
        const nowFailing = report.transitions.filter((t) => t.kind === 'failing').map((t) => t.workflowName);
        const recovered = report.transitions.filter((t) => t.kind === 'recovered').map((t) => t.workflowName);

        if (nowFailing.length > 0) {
          await this.notificationService.send({
            type: 'flaky_detected',
            title: 'Flaky Workflows Detected',
            message: `${nowFailing.length} workflows started failing repeatedly: ${nowFailing.join(', ')}`,
            severity: 'medium',
            metadata: { workflows: nowFailing },
          });
        }

        if (recovered.length > 0) {
          await this.notificationService.send({
            type: 'ci_recovered',
            title: 'CI Workflows Recovered',
            message: `${recovered.length} workflows passing again: ${recovered.join(', ')}`,
            severity: 'info',
            metadata: { workflows: recovered, runs: report.transitions.filter((t) => t.kind === 'recovered') },
          });
        }

        if (report.fetchFailureAlert && report.unavailable) {
          await this.notificationService.send({
            type: 'daemon_health',
            title: 'CI Monitor Cannot Read GitHub Actions',
            message:
              `${report.consecutiveFetchFailures} CI polls in a row failed (${report.unavailable.reason}): ` +
              `${report.unavailable.detail}. CI health is unknown until a poll succeeds.`,
            severity: 'medium',
            metadata: {
              reason: report.unavailable.reason,
              detail: report.unavailable.detail,
              consecutiveFailures: report.consecutiveFetchFailures,
              threshold: MAX_CONSECUTIVE_FETCH_FAILURES,
            },
          });
        }
      } catch {
        // CI check failed, keep going
      }
    }

    // Coverage health check — read-only metrics update.
    // Full analysis is triggered by git commits; periodic check only updates
    // the health score from the latest snapshot without re-running analyze()
    // to avoid duplicate notifications.
    if (
      !this._lastCoverageCheck ||
      now - this._lastCoverageCheck >= this.config.coverageCheckIntervalMs
    ) {
      try {
        const snapshot = await this.coverageDelta.buildSnapshot(memory);
        if (snapshot) {
          // #1027 B2: average the metrics that were collected; an uncollected
          // one (null) is left out rather than dragging health down as 0.
          const collected = [snapshot.overall.line, snapshot.overall.branch,
            snapshot.overall.function, snapshot.overall.statement]
            .filter((v): v is number => typeof v === 'number');
          // #1624: a snapshot with no collected metric is still unknown, not NaN.
          if (collected.length > 0) {
            this._coverageHealth = Math.round(collected.reduce((a, v) => a + v, 0) / collected.length);
            this._coverageHealthReason = undefined;
          } else {
            this._coverageHealth = null;
            this._coverageHealthReason = 'no coverage metric collected';
          }
          this._lastCoverageCheck = now;
        }
      } catch {
        // Coverage check failed, keep going
      }
    }
  }
}

// Re-export subsystems
export { PriorityQueue } from './priority-queue';
export type { QueueItem, QueuePriority, DaemonTaskPayload } from './priority-queue';
export { GitWatcher } from './git-watcher';
export { CoverageDeltaAnalyzer } from './coverage-delta';
export { CIMonitor } from './ci-monitor';
export { TestSuggester } from './test-suggester';
export { NightlyConsolidation } from './nightly-consolidation';
export { NotificationService } from './notification-service';
export { PersistentWorkerMemory } from './persistent-memory';
