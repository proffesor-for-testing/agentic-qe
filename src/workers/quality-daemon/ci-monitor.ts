/**
 * IMP-10: QE Quality Daemon — CI/CD Health Monitor
 *
 * Polls GitHub Actions workflow status via the `gh` CLI.
 * Detects failure patterns (same test failing N times) and
 * enqueues 'now' priority notifications for quality gate failures.
 *
 * Alerts fire on state transitions only (#1609): the first poll sets a
 * baseline per workflow, passing -> failing enqueues one `ci_failure`, and
 * failing -> passing is reported as a recovery. A workflow that stays red
 * does not raise a new alert on every poll.
 *
 * The state survives restarts (#1623): given the daemon's WorkerMemory, the
 * monitor loads the saved state before its first scored poll and saves it
 * after each change. A workflow seen failing with no known prior state
 * (first start, or a new workflow) counts as a transition and alerts once;
 * after a restart, a workflow saved as failing that is still red stays quiet.
 *
 * A failed fetch is not a healthy repository (#1610): when `gh` is missing,
 * exits non-zero, times out or prints unparseable output, the report carries
 * an unknown (null) health score and the reason. After
 * MAX_CONSECUTIVE_FETCH_FAILURES failures in a row the report flags it once.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import type { PriorityQueue, CIFailurePayload, QueueItem, DaemonTaskPayload } from './priority-queue';
import { createSafeRecord, getOwn, setOwn } from '../../shared/utils/safe-record.js';
import type { WorkerMemory } from '../interfaces';
import {
  loadWorkflowStates,
  saveWorkflowStates,
  serializeWorkflowStates,
  type WorkflowState,
} from './ci-state-store';

const execFileAsync = promisify(execFile);

/** Consecutive failed fetches before the monitor reports it (once per streak). */
export const MAX_CONSECUTIVE_FETCH_FAILURES = 5;

const GH_TIMEOUT_MS = 15000;

export interface CIMonitorOptions {
  /** How many recent runs to fetch per workflow */
  runsPerWorkflow?: number;
  /** Consecutive failure count to trigger flaky detection */
  flakyThreshold?: number;
  /** Repository in owner/repo format (auto-detected if omitted) */
  repo?: string;
}

const DEFAULTS: Required<CIMonitorOptions> = {
  runsPerWorkflow: 10,
  flakyThreshold: 3,
  repo: '',
};

export interface WorkflowRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
  readonly headBranch: string;
  readonly runNumber: number;
  readonly databaseId: number;
  readonly createdAt: string;
}

/** Why the run list could not be read. */
export type CIFetchFailureReason =
  | 'gh_missing'
  | 'gh_not_authenticated'
  | 'gh_failed'
  | 'timeout'
  | 'invalid_output';

export interface CIFetchFailure {
  readonly reason: CIFetchFailureReason;
  /** Human-readable detail (error message or gh stderr, trimmed). */
  readonly detail: string;
}

/**
 * - `ok`: runs were fetched and scored.
 * - `no_runs`: gh answered, but there are no workflow runs to score.
 * - `unavailable`: the runs could not be fetched; see `unavailable`.
 */
export type CIDataStatus = 'ok' | 'no_runs' | 'unavailable';

/** A workflow changed state since the previous successful poll. */
export interface WorkflowTransition {
  readonly workflowName: string;
  readonly kind: 'failing' | 'recovered';
  readonly runId: number;
  readonly conclusion: string;
}

export interface CIHealthReport {
  readonly timestamp: number;
  readonly workflows: WorkflowStatus[];
  readonly failingWorkflows: number;
  /** Workflows currently at or above the consecutive-failure threshold. */
  readonly flakyWorkflows: string[];
  /** 0-100, or null when there is no evidence to score (see `dataStatus`). */
  readonly healthScore: number | null;
  readonly dataStatus: CIDataStatus;
  /** Set when `dataStatus` is `unavailable`. */
  readonly unavailable?: CIFetchFailure;
  /** State changes since the previous poll; empty on the baseline poll. */
  readonly transitions: WorkflowTransition[];
  /** Failed fetches in a row, including this one (0 after a successful fetch). */
  readonly consecutiveFetchFailures: number;
  /** True only on the poll where the failure streak reaches MAX_CONSECUTIVE_FETCH_FAILURES. */
  readonly fetchFailureAlert: boolean;
}

type FetchResult =
  | { readonly ok: true; readonly runs: WorkflowRun[] }
  | { readonly ok: false; readonly failure: CIFetchFailure };

/** Only these conclusions say whether a workflow passes; pending, cancelled and skipped runs do not. */
const DECISIVE_CONCLUSIONS = new Set(['success', 'failure']);

export interface WorkflowStatus {
  readonly name: string;
  readonly recentRuns: number;
  readonly failedRuns: number;
  readonly successRate: number;
  readonly lastConclusion: string;
  readonly consecutiveFailures: number;
}

export class CIMonitor {
  private options: Required<CIMonitorOptions>;
  /** Last known state per workflow name (#1609). Kept across failed fetches. */
  private readonly lastState = new Map<string, WorkflowState>();
  private consecutiveFetchFailures = 0;
  /** Saved state has been read (or the read failed and was given up on). */
  private stateLoaded = false;
  /** Serialized form last written to memory, to skip unchanged writes. */
  private savedState: string | undefined;

  constructor(
    private readonly queue: PriorityQueue,
    options?: CIMonitorOptions
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /**
   * Poll GitHub Actions and produce a health report.
   *
   * @param memory - where the per-workflow state is saved across restarts
   *   (#1623). Without it the state lives in this instance only.
   */
  async check(memory?: WorkerMemory): Promise<CIHealthReport> {
    const fetched = await this.fetchRecentRuns();

    if (!fetched.ok) {
      this.consecutiveFetchFailures++;
      return {
        timestamp: Date.now(),
        workflows: [],
        failingWorkflows: 0,
        flakyWorkflows: [],
        healthScore: null,
        dataStatus: 'unavailable',
        unavailable: fetched.failure,
        transitions: [],
        consecutiveFetchFailures: this.consecutiveFetchFailures,
        fetchFailureAlert: this.consecutiveFetchFailures === MAX_CONSECUTIVE_FETCH_FAILURES,
      };
    }

    this.consecutiveFetchFailures = 0;
    // If the saved state cannot be read, treat this poll as a silent baseline:
    // alerting on every unknown workflow could repeat alerts already sent.
    const alertOnUnknown = memory ? await this.restoreState(memory) : true;
    const grouped = this.groupByWorkflow(fetched.runs);

    const workflows: WorkflowStatus[] = [];
    const flakyWorkflows: string[] = [];
    const transitions: WorkflowTransition[] = [];
    let failingCount = 0;

    for (const [name, workflowRuns] of Object.entries(grouped)) {
      const failedRuns = workflowRuns.filter((r) => r.conclusion === 'failure').length;
      const successRate =
        workflowRuns.length > 0
          ? ((workflowRuns.length - failedRuns) / workflowRuns.length) * 100
          : 100;

      const consecutiveFailures = this.countConsecutiveFailures(workflowRuns);
      const lastConclusion = workflowRuns[0]?.conclusion ?? 'unknown';

      if (lastConclusion === 'failure') {
        failingCount++;
      }

      if (consecutiveFailures >= this.options.flakyThreshold) {
        flakyWorkflows.push(name);
      }

      const transition = this.updateState(name, workflowRuns, consecutiveFailures, alertOnUnknown);
      if (transition) {
        transitions.push(transition);
        // Enqueue a 'now' alert once, when the workflow starts failing.
        if (transition.kind === 'failing') {
          this.enqueueFailureAlert(transition);
        }
      }

      workflows.push({
        name,
        recentRuns: workflowRuns.length,
        failedRuns,
        successRate: Math.round(successRate * 10) / 10,
        lastConclusion,
        consecutiveFailures,
      });
    }

    const healthScore = this.calculateHealthScore(workflows);
    if (memory) await this.persistState(memory);

    return {
      timestamp: Date.now(),
      workflows,
      failingWorkflows: failingCount,
      flakyWorkflows,
      healthScore,
      dataStatus: workflows.length === 0 ? 'no_runs' : 'ok',
      transitions,
      consecutiveFetchFailures: 0,
      fetchFailureAlert: false,
    };
  }

  // ============================================================================
  // Private
  // ============================================================================

  /**
   * Work out the workflow's state from its newest decisive run and compare it
   * with the last known state. Returns the transition, if any.
   *
   * - newest decisive run succeeded -> passing
   * - failure streak at or above the threshold -> failing
   * - otherwise (a short failure streak) -> unchanged; passing when unknown
   *
   * Unknown -> failing is a transition when `alertOnUnknown` is set (#1623).
   */
  private updateState(
    name: string,
    runs: WorkflowRun[],
    consecutiveFailures: number,
    alertOnUnknown: boolean
  ): WorkflowTransition | undefined {
    const decisive = runs.filter((r) => DECISIVE_CONCLUSIONS.has(r.conclusion));
    const newest = decisive[0];
    const previous = this.lastState.get(name);

    let next: WorkflowState | undefined;
    if (newest?.conclusion === 'success') next = 'passing';
    else if (consecutiveFailures >= this.options.flakyThreshold) next = 'failing';
    next ??= previous ?? 'passing';

    this.lastState.set(name, next);
    if (previous === next || !newest) return undefined;
    if (previous === undefined && (next !== 'failing' || !alertOnUnknown)) return undefined;

    return {
      workflowName: name,
      kind: next === 'failing' ? 'failing' : 'recovered',
      runId: newest.databaseId,
      conclusion: newest.conclusion,
    };
  }

  /**
   * Load the saved state once. Saved entries never overwrite state this
   * instance already observed. Returns false when the read failed.
   */
  private async restoreState(memory: WorkerMemory): Promise<boolean> {
    if (this.stateLoaded) return true;
    this.stateLoaded = true;
    const loaded = await loadWorkflowStates(memory);
    if (!loaded.ok) {
      console.warn(`[CIMonitor] Could not read saved CI state, using a silent baseline: ${loaded.error}`);
      return false;
    }
    for (const [name, state] of loaded.states) {
      if (!this.lastState.has(name)) this.lastState.set(name, state);
    }
    this.savedState = serializeWorkflowStates(loaded.states);
    return true;
  }

  /** Save the state when it changed. A failed write is retried on the next poll. */
  private async persistState(memory: WorkerMemory): Promise<void> {
    if (serializeWorkflowStates(this.lastState) === this.savedState) return;
    try {
      this.savedState = await saveWorkflowStates(memory, this.lastState);
    } catch (err) {
      console.warn(`[CIMonitor] Could not save CI state: ${errorMessage(err)}`);
    }
  }

  private async fetchRecentRuns(): Promise<FetchResult> {
    let stdout: string;
    try {
      const args = [
        'run', 'list',
        '--limit', String(this.options.runsPerWorkflow * 5), // fetch extra to cover multiple workflows
        '--json', 'name,status,conclusion,headBranch,number,databaseId,createdAt',
      ];

      if (this.options.repo) {
        args.push('--repo', this.options.repo);
      }

      ({ stdout } = await execFileAsync('gh', args, {
        timeout: GH_TIMEOUT_MS,
      }));
    } catch (err) {
      return { ok: false, failure: classifyGhError(err) };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      return {
        ok: false,
        failure: { reason: 'invalid_output', detail: `gh output is not JSON: ${errorMessage(err)}` },
      };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, failure: { reason: 'invalid_output', detail: 'gh output is not a JSON array' } };
    }

    const runs = (parsed as Array<{
      name: string;
      status: string;
      conclusion: string | null;
      headBranch: string;
      number: number;
      databaseId: number;
      createdAt: string;
    }>).map((r) => ({
      name: r.name,
      status: r.status,
      conclusion: r.conclusion || 'pending',
      headBranch: r.headBranch,
      runNumber: r.number,
      databaseId: r.databaseId,
      createdAt: r.createdAt,
    }));
    return { ok: true, runs };
  }

  private groupByWorkflow(runs: WorkflowRun[]): Record<string, WorkflowRun[]> {
    // Workflow names come from GitHub: no prototype, so `constructor` is just a name (#978).
    const grouped = createSafeRecord<WorkflowRun[]>();
    for (const run of runs) {
      let bucket = getOwn(grouped, run.name);
      if (!bucket) {
        bucket = [];
        setOwn(grouped, run.name, bucket);
      }
      bucket.push(run);
    }
    // Limit per workflow
    for (const name of Object.keys(grouped)) {
      setOwn(grouped, name, getOwn(grouped, name)!.slice(0, this.options.runsPerWorkflow));
    }
    return grouped;
  }

  /**
   * Failures in a row from the newest run back. Pending, cancelled and skipped
   * runs neither extend nor break the streak, so an in-progress run on top of
   * a red streak does not read as a recovery.
   */
  private countConsecutiveFailures(runs: WorkflowRun[]): number {
    let count = 0;
    for (const run of runs) {
      if (!DECISIVE_CONCLUSIONS.has(run.conclusion)) continue;
      if (run.conclusion === 'failure') {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  private calculateHealthScore(workflows: WorkflowStatus[]): number | null {
    // No runs is no evidence of health (#1610).
    if (workflows.length === 0) return null;
    const avgSuccess =
      workflows.reduce((sum, w) => sum + w.successRate, 0) / workflows.length;
    return Math.round(avgSuccess);
  }

  private enqueueFailureAlert(transition: WorkflowTransition): void {
    const payload: CIFailurePayload = {
      type: 'ci_failure',
      workflowName: transition.workflowName,
      runId: transition.runId,
      conclusion: transition.conclusion,
    };

    const item: QueueItem<DaemonTaskPayload> = {
      id: `ci-failure-${transition.workflowName}-${Date.now()}`,
      priority: 'now',
      payload,
      createdAt: Date.now(),
      source: 'ci-monitor',
      ttlMs: 30 * 60 * 1000, // 30 min TTL
    };

    this.queue.enqueue(item);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Last non-empty lines of gh's stderr, or the error message, kept short for status output. */
function shortDetail(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-2).join(' ');
  return tail.length > 300 ? `${tail.slice(0, 297)}...` : tail;
}

/** Map an execFile rejection to a reason the daemon can report. */
export function classifyGhError(err: unknown): CIFetchFailure {
  const e = (err ?? {}) as { code?: unknown; killed?: boolean; signal?: unknown; stderr?: unknown };
  const stderr = typeof e.stderr === 'string' ? e.stderr : '';

  if (e.code === 'ENOENT') {
    return { reason: 'gh_missing', detail: 'gh CLI not found on PATH (ENOENT)' };
  }
  if (e.killed || e.code === 'ETIMEDOUT') {
    return { reason: 'timeout', detail: `gh run list did not finish within ${GH_TIMEOUT_MS}ms` };
  }
  if (/gh auth login|not logged in|authentication required|GH_TOKEN/i.test(stderr)) {
    return { reason: 'gh_not_authenticated', detail: shortDetail(stderr) };
  }
  const exit = typeof e.code === 'number' ? `exit ${e.code}: ` : '';
  return { reason: 'gh_failed', detail: `${exit}${shortDetail(stderr || errorMessage(err))}` };
}
