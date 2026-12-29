/**
 * Tests for the QE Quality Daemon CI Monitor (IMP-10).
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { PriorityQueue } from '../../../src/workers/quality-daemon/priority-queue';
import { CIMonitor, MAX_CONSECUTIVE_FETCH_FAILURES } from '../../../src/workers/quality-daemon/ci-monitor';

// Mock child_process.execFile
const mockExecFile = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

// Promisify mock behavior
function setupExecMock(data: unknown[]): void {
  mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) {
      cb(null, { stdout: JSON.stringify(data), stderr: '' });
    }
  });
}

/** Make the next `gh` calls fail with the given error (what execFile hands its callback). */
function setupExecError(err: Error & Record<string, unknown>): void {
  mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(err, { stdout: '', stderr: '' });
  });
}

function ghMissing(): Error & Record<string, unknown> {
  return Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn gh', path: 'gh' });
}

function ghExit(code: number, stderr: string): Error & Record<string, unknown> {
  return Object.assign(new Error(`Command failed: gh run list\n${stderr}`), { code, killed: false, signal: null, stdout: '', stderr });
}

function ghTimeout(): Error & Record<string, unknown> {
  return Object.assign(new Error('Command failed: gh run list'), { code: null, killed: true, signal: 'SIGTERM', stdout: '', stderr: '' });
}

type Conclusion = 'success' | 'failure' | 'cancelled' | '';

function run(name: string, conclusion: Conclusion, n: number, status = 'completed'): Record<string, unknown> {
  return { name, status, conclusion, headBranch: 'main', number: n, databaseId: 1000 + n, createdAt: `2026-04-${String(n).padStart(2, '0')}` };
}

/** Newest first, as `gh run list` returns them. */
function runs(name: string, conclusions: Conclusion[]): Record<string, unknown>[] {
  return conclusions.map((c, i) => run(name, c, conclusions.length - i));
}

describe('CIMonitor', () => {
  let queue: PriorityQueue;
  let monitor: CIMonitor;

  beforeEach(() => {
    queue = new PriorityQueue();
    monitor = new CIMonitor(queue, { flakyThreshold: 3 });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports an unknown score, not 100, when gh succeeds but there are no runs', async () => {
    setupExecMock([]);
    const report = await monitor.check();
    expect(report.healthScore).toBeNull();
    expect(report.dataStatus).toBe('no_runs');
    expect(report.failingWorkflows).toBe(0);
    expect(report.flakyWorkflows).toHaveLength(0);
  });

  it('detects failing workflows', async () => {
    setupExecMock([
      { name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', number: 1, databaseId: 100, createdAt: '2026-04-01' },
      { name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', number: 2, databaseId: 101, createdAt: '2026-03-31' },
    ]);

    const report = await monitor.check();
    expect(report.failingWorkflows).toBe(1);
    const ci = report.workflows.find((w) => w.name === 'CI');
    expect(ci).toBeDefined();
    expect(ci!.lastConclusion).toBe('failure');
    expect(ci!.failedRuns).toBe(1);
  });

  it('identifies flaky workflows with consecutive failures above threshold', async () => {
    setupExecMock(runs('Tests', ['failure', 'failure', 'failure']));

    const report = await monitor.check();
    expect(report.flakyWorkflows).toContain('Tests');
  });

  it('calculates health score from success rates', async () => {
    setupExecMock([
      { name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', number: 2, databaseId: 102, createdAt: '2026-04-01' },
      { name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', number: 1, databaseId: 101, createdAt: '2026-03-31' },
    ]);

    const report = await monitor.check();
    expect(report.healthScore).toBe(50); // 1/2 success
    expect(report.dataStatus).toBe('ok');
  });

  it.each(['constructor', 'toString', '__proto__'])('groups runs of a workflow named %s', async (name) => {
    setupExecMock([
      { name, status: 'completed', conclusion: 'failure', headBranch: 'main', number: 2, databaseId: 101, createdAt: '2026-04-02' },
      { name, status: 'completed', conclusion: 'success', headBranch: 'main', number: 1, databaseId: 100, createdAt: '2026-04-01' },
    ]);

    const report = await monitor.check();
    expect(report.workflows).toHaveLength(1);
    expect(report.workflows[0]).toMatchObject({ name, recentRuns: 2, failedRuns: 1, lastConclusion: 'failure' });
  });

  // ---------------------------------------------------------------------------
  // #1609: alert on state transitions only
  // ---------------------------------------------------------------------------

  describe('state transitions (#1609)', () => {
    it('first poll raises no alert for a passing workflow', async () => {
      setupExecMock(runs('Deploy', ['success', 'failure']));

      const report = await monitor.check();
      expect(report.transitions).toEqual([]);
      expect(queue.size).toBe(0);
    });

    it('first poll alerts once for a workflow that is already failing (#1623)', async () => {
      setupExecMock(runs('Deploy', ['failure', 'failure', 'failure']));

      const report = await monitor.check();
      expect(report.flakyWorkflows).toEqual(['Deploy']);
      expect(report.transitions).toEqual([
        expect.objectContaining({ workflowName: 'Deploy', kind: 'failing', runId: 1003 }),
      ]);
      expect(queue.size).toBe(1);
    });

    it('enqueues one "now" alert when a workflow goes from passing to failing', async () => {
      setupExecMock(runs('Deploy', ['success', 'failure']));
      await monitor.check(); // baseline: passing

      setupExecMock(runs('Deploy', ['failure', 'failure', 'failure', 'success']));
      const report = await monitor.check();

      expect(report.transitions).toEqual([
        expect.objectContaining({ workflowName: 'Deploy', kind: 'failing', runId: 1004 }),
      ]);
      expect(queue.size).toBe(1);
      const item = queue.dequeue()!;
      expect(item.priority).toBe('now');
      expect(item.source).toBe('ci-monitor');
      expect(item.payload).toMatchObject({ type: 'ci_failure', workflowName: 'Deploy', runId: 1004 });
    });

    it('raises one alert when three polls see the same failing workflow', async () => {
      setupExecMock(runs('Tests', ['success']));
      await monitor.check(); // baseline: passing

      setupExecMock(runs('Tests', ['failure', 'failure', 'failure', 'success']));
      const reports = [await monitor.check(), await monitor.check(), await monitor.check()];

      expect(reports.map((r) => r.transitions.length)).toEqual([1, 0, 0]);
      expect(reports.every((r) => r.flakyWorkflows.includes('Tests'))).toBe(true);
      expect(queue.size).toBe(1);
    });

    it('raises a recovery notice, then a new alert on a new failure', async () => {
      setupExecMock(runs('Tests', ['success']));
      await monitor.check(); // baseline: passing

      setupExecMock(runs('Tests', ['failure', 'failure', 'failure', 'success']));
      const failed = await monitor.check();

      setupExecMock(runs('Tests', ['success', 'failure', 'failure', 'failure']));
      const recovered = await monitor.check();

      setupExecMock(runs('Tests', ['failure', 'failure', 'failure', 'success']));
      const failedAgain = await monitor.check();

      expect(failed.transitions.map((t) => t.kind)).toEqual(['failing']);
      expect(recovered.transitions).toEqual([
        expect.objectContaining({ workflowName: 'Tests', kind: 'recovered' }),
      ]);
      expect(failedAgain.transitions.map((t) => t.kind)).toEqual(['failing']);
      // Recovery is a notice for the daemon, not a queued ci_failure item.
      expect(queue.size).toBe(2);
    });

    it('raises a recovery notice for a workflow that was failing at baseline', async () => {
      setupExecMock(runs('Tests', ['failure', 'failure', 'failure']));
      await monitor.check(); // first poll: failing (alerts once)

      setupExecMock(runs('Tests', ['success', 'failure', 'failure', 'failure']));
      const report = await monitor.check();
      expect(report.transitions.map((t) => t.kind)).toEqual(['recovered']);
    });

    it('does not flap when an in-progress or cancelled run sits on top of a failure streak', async () => {
      setupExecMock(runs('Tests', ['success']));
      await monitor.check(); // baseline: passing

      setupExecMock(runs('Tests', ['failure', 'failure', 'failure']));
      expect((await monitor.check()).transitions).toHaveLength(1);

      // A new run is in progress (empty conclusion), then one gets cancelled.
      setupExecMock([run('Tests', '', 5, 'in_progress'), ...runs('Tests', ['failure', 'failure', 'failure'])]);
      const inProgress = await monitor.check();
      setupExecMock([run('Tests', 'cancelled', 5), ...runs('Tests', ['failure', 'failure', 'failure'])]);
      const cancelled = await monitor.check();
      setupExecMock([run('Tests', 'failure', 5), ...runs('Tests', ['failure', 'failure', 'failure'])]);
      const failedAgain = await monitor.check();

      expect(inProgress.transitions).toEqual([]);
      expect(cancelled.transitions).toEqual([]);
      expect(failedAgain.transitions).toEqual([]);
      expect(queue.size).toBe(1);
    });

    it('tracks each workflow separately', async () => {
      setupExecMock([...runs('A', ['success']), ...runs('B', ['success'])]);
      await monitor.check();

      setupExecMock([...runs('A', ['failure', 'failure', 'failure']), ...runs('B', ['success'])]);
      const first = await monitor.check();
      setupExecMock([...runs('A', ['failure', 'failure', 'failure']), ...runs('B', ['failure', 'failure', 'failure'])]);
      const second = await monitor.check();

      expect(first.transitions.map((t) => t.workflowName)).toEqual(['A']);
      expect(second.transitions.map((t) => t.workflowName)).toEqual(['B']);
      expect(queue.size).toBe(2);
    });

    it('keeps the last known state across a failed fetch, so no alert repeats after it', async () => {
      setupExecMock(runs('Tests', ['success']));
      await monitor.check();
      setupExecMock(runs('Tests', ['failure', 'failure', 'failure']));
      await monitor.check(); // alert 1

      setupExecError(ghTimeout());
      const unavailable = await monitor.check();
      setupExecMock(runs('Tests', ['failure', 'failure', 'failure']));
      const back = await monitor.check();

      expect(unavailable.transitions).toEqual([]);
      expect(back.transitions).toEqual([]);
      expect(queue.size).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // #1610: "could not fetch" is not "healthy"
  // ---------------------------------------------------------------------------

  describe('fetch failures (#1610)', () => {
    it('gh missing gives an unknown score with reason gh_missing, not 100', async () => {
      setupExecError(ghMissing());

      const report = await monitor.check();
      expect(report.healthScore).toBeNull();
      expect(report.dataStatus).toBe('unavailable');
      expect(report.unavailable).toMatchObject({ reason: 'gh_missing' });
      expect(report.unavailable!.detail).toMatch(/not found|ENOENT/);
      expect(report.workflows).toHaveLength(0);
    });

    it('gh non-zero exit gives an unknown score with reason gh_failed and the stderr', async () => {
      setupExecError(ghExit(1, 'HTTP 404: Not Found (https://api.github.com/repos/x/y/actions/runs)'));

      const report = await monitor.check();
      expect(report.healthScore).toBeNull();
      expect(report.unavailable).toMatchObject({ reason: 'gh_failed' });
      expect(report.unavailable!.detail).toContain('HTTP 404');
    });

    it('gh not authenticated is reported as gh_not_authenticated', async () => {
      setupExecError(ghExit(4, 'To get started with GitHub CLI, please run:  gh auth login'));

      const report = await monitor.check();
      expect(report.healthScore).toBeNull();
      expect(report.unavailable).toMatchObject({ reason: 'gh_not_authenticated' });
    });

    it('gh timeout gives an unknown score with reason timeout', async () => {
      setupExecError(ghTimeout());

      const report = await monitor.check();
      expect(report.healthScore).toBeNull();
      expect(report.unavailable).toMatchObject({ reason: 'timeout' });
    });

    it('unparseable gh output gives an unknown score with reason invalid_output', async () => {
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
        if (cb) cb(null, { stdout: 'not json', stderr: '' });
      });

      const report = await monitor.check();
      expect(report.healthScore).toBeNull();
      expect(report.unavailable).toMatchObject({ reason: 'invalid_output' });
    });

    it(`reports ${MAX_CONSECUTIVE_FETCH_FAILURES} consecutive fetch failures once`, async () => {
      expect(MAX_CONSECUTIVE_FETCH_FAILURES).toBe(5);
      setupExecError(ghMissing());

      const reports = [];
      for (let i = 0; i < 8; i++) reports.push(await monitor.check());

      expect(reports.map((r) => r.consecutiveFetchFailures)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(reports.map((r) => r.fetchFailureAlert)).toEqual([false, false, false, false, true, false, false, false]);
    });

    it('a successful fetch resets the failure count, and a later streak is reported again', async () => {
      setupExecError(ghTimeout());
      for (let i = 0; i < 5; i++) await monitor.check();

      setupExecMock(runs('CI', ['success']));
      const ok = await monitor.check();
      expect(ok.consecutiveFetchFailures).toBe(0);
      expect(ok.healthScore).toBe(100);

      setupExecError(ghTimeout());
      const again = [];
      for (let i = 0; i < 5; i++) again.push(await monitor.check());
      expect(again.map((r) => r.fetchFailureAlert)).toEqual([false, false, false, false, true]);
    });

    it('fewer than 5 failures in a row are never reported', async () => {
      for (let round = 0; round < 3; round++) {
        setupExecError(ghExit(1, 'boom'));
        for (let i = 0; i < 4; i++) expect((await monitor.check()).fetchFailureAlert).toBe(false);
        setupExecMock(runs('CI', ['success']));
        await monitor.check();
      }
    });
  });
});
