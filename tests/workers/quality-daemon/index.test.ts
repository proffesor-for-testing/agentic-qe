/**
 * Tests for the QE Quality Daemon Orchestrator (IMP-10).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QualityDaemon } from '../../../src/workers/quality-daemon';
import type { WorkerMemory } from '../../../src/workers/interfaces';

// Mock child_process for git/gh commands
vi.mock('child_process', () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '[]', stderr: '' });
  }),
}));

vi.mock('../../../src/shared/git/git-process', () => ({ runGit: vi.fn(async () => '') }));

// Mock fs.watch for git watcher
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    watch: vi.fn(() => ({ close: vi.fn(), on: vi.fn() })),
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => 'abc123\n'),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    unlinkSync: vi.fn(),
  };
});

function createMockMemory(): WorkerMemory {
  const store = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return store.get(key) as T | undefined;
    },
    async set<T>(key: string, value: T): Promise<void> {
      store.set(key, value);
    },
    async search(pattern: string): Promise<string[]> {
      const regex = new RegExp(pattern.replace(/\*/g, '.*'));
      return Array.from(store.keys()).filter((k) => regex.test(k));
    },
  };
}

describe('QualityDaemon', () => {
  let daemon: QualityDaemon;
  let memory: WorkerMemory;

  beforeEach(() => {
    vi.useFakeTimers();
    daemon = new QualityDaemon({
      tickIntervalMs: 100,
      ciPollIntervalMs: 500,
      coverageCheckIntervalMs: 300,
      // Queue-processing tests must not depend on the host's instantaneous
      // memory pressure or load average.
      cpuThreshold: 1.1,
      memoryThreshold: 1.1,
    });
    memory = createMockMemory();
  });

  afterEach(async () => {
    await daemon.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  it('starts and reports running', async () => {
    expect(daemon.running).toBe(false);
    await daemon.start(memory);
    expect(daemon.running).toBe(true);
  });

  it('stops cleanly', async () => {
    await daemon.start(memory);
    await daemon.stop();
    expect(daemon.running).toBe(false);
  });

  it('double start is a no-op', async () => {
    await daemon.start(memory);
    await daemon.start(memory);
    expect(daemon.running).toBe(true);
  });

  it('stop when not running is a no-op', async () => {
    await daemon.stop();
    expect(daemon.running).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  it('reports initial status', () => {
    const status = daemon.getStatus();
    expect(status.running).toBe(false);
    expect(status.tickCount).toBe(0);
    expect(status.uptimeSeconds).toBe(0);
    expect(status.queueDepth).toEqual({ now: 0, next: 0, later: 0 });
  });

  it('reports uptime after start', async () => {
    await daemon.start(memory);
    await vi.advanceTimersByTimeAsync(5000);
    const status = daemon.getStatus();
    expect(status.uptimeSeconds).toBeGreaterThanOrEqual(4);
  });

  it('tracks tick count', async () => {
    await daemon.start(memory);
    await vi.advanceTimersByTimeAsync(350);
    const status = daemon.getStatus();
    expect(status.tickCount).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // Queue processing — verified with spies
  // -------------------------------------------------------------------------

  it('tick actually dequeues and handles gate_failure items', async () => {
    await daemon.start(memory);

    const dequeueSpy = vi.spyOn(daemon.queue, 'dequeue');

    daemon.queue.enqueue({
      id: 'gate-1',
      priority: 'now',
      payload: {
        type: 'gate_failure',
        gateName: 'coverage',
        score: 45,
        threshold: 70,
      },
      createdAt: Date.now(),
      source: 'test',
    });

    await vi.advanceTimersByTimeAsync(200);

    expect(dequeueSpy).toHaveBeenCalled();
    expect(daemon.queue.isEmpty).toBe(true);
    // gate_failure triggers notification — verify sentCount incremented
    expect(daemon.notificationService.sentCount).toBeGreaterThanOrEqual(1);
  });

  it('tick dequeues and handles ci_failure items', async () => {
    await daemon.start(memory);

    daemon.queue.enqueue({
      id: 'ci-1',
      priority: 'now',
      payload: {
        type: 'ci_failure',
        workflowName: 'Tests',
        runId: 123,
        conclusion: 'failure',
      },
      createdAt: Date.now(),
      source: 'test',
    });

    await vi.advanceTimersByTimeAsync(200);

    expect(daemon.queue.isEmpty).toBe(true);
    expect(daemon.notificationService.sentCount).toBeGreaterThanOrEqual(1);
  });

  it('tick processes coverage_delta items by checking pending suggestions', async () => {
    await daemon.start(memory);

    const getPendingSpy = vi.spyOn(daemon.testSuggester, 'getPending');

    daemon.queue.enqueue({
      id: 'cd-1',
      priority: 'next',
      payload: {
        type: 'coverage_delta',
        previousSnapshot: 'snap-1',
        currentSnapshot: 'snap-2',
      },
      createdAt: Date.now(),
      source: 'test',
    });

    await vi.advanceTimersByTimeAsync(200);

    expect(daemon.queue.isEmpty).toBe(true);
    // coverage_delta handler checks pending suggestions (not re-analyze)
    expect(getPendingSpy).toHaveBeenCalled();
  });

  it('tick processes nightly items', async () => {
    await daemon.start(memory);

    const executeSpy = vi.spyOn(daemon.nightlyConsolidation, 'execute');

    daemon.queue.enqueue({
      id: 'nightly-1',
      priority: 'later',
      payload: {
        type: 'nightly',
        tasks: ['consolidate_patterns'],
      },
      createdAt: Date.now(),
      source: 'test',
    });

    await vi.advanceTimersByTimeAsync(200);

    expect(daemon.queue.isEmpty).toBe(true);
    expect(executeSpy).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Persists state on stop
  // -------------------------------------------------------------------------

  it('persists state to memory on stop', async () => {
    await daemon.start(memory);
    await vi.advanceTimersByTimeAsync(200);
    await daemon.stop();

    const state = await memory.get<{ stoppedAt: number }>('quality-daemon:state');
    expect(state).toBeDefined();
    expect(state!.stoppedAt).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Subsystem initialization
  // -------------------------------------------------------------------------

  it('initializes all subsystems', () => {
    expect(daemon.queue).toBeDefined();
    expect(daemon.notificationService).toBeDefined();
    expect(daemon.gitWatcher).toBeDefined();
    expect(daemon.ciMonitor).toBeDefined();
    expect(daemon.coverageDelta).toBeDefined();
    expect(daemon.testSuggester).toBeDefined();
    expect(daemon.nightlyConsolidation).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // CI monitoring (#1609, #1610)
  // -------------------------------------------------------------------------

  describe('CI monitoring', () => {
    type Report = Awaited<ReturnType<QualityDaemon['ciMonitor']['check']>>;

    function report(overrides: Partial<Report>): Report {
      return {
        timestamp: Date.now(),
        workflows: [],
        failingWorkflows: 0,
        flakyWorkflows: [],
        healthScore: 100,
        dataStatus: 'ok',
        transitions: [],
        consecutiveFetchFailures: 0,
        fetchFailureAlert: false,
        ...overrides,
      };
    }

    function sentOfType(sendSpy: ReturnType<typeof vi.spyOn>, type: string): unknown[] {
      return sendSpy.mock.calls.map((c) => c[0] as { type: string }).filter((n) => n.type === type);
    }

    it('reports CI health as unknown before the first check, not 100', () => {
      const status = daemon.getStatus();
      expect(status.ciHealth).toBeNull();
      expect(status.ciHealthReason).toBe('not checked yet');
    });

    it('sends one flaky_detected per pass-to-fail transition, not one per poll', async () => {
      const sendSpy = vi.spyOn(daemon.notificationService, 'send');
      const failing = report({ healthScore: 0, flakyWorkflows: ['Tests'], failingWorkflows: 1 });
      vi.spyOn(daemon.ciMonitor, 'check')
        .mockResolvedValueOnce(report({ flakyWorkflows: [] }))
        .mockResolvedValueOnce({ ...failing, transitions: [{ workflowName: 'Tests', kind: 'failing', runId: 7, conclusion: 'failure' }] })
        .mockResolvedValue(failing);

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(2600); // ~5 CI polls at 500ms

      expect(vi.mocked(daemon.ciMonitor.check).mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(sentOfType(sendSpy, 'flaky_detected')).toHaveLength(1);
      expect(sentOfType(sendSpy, 'flaky_detected')[0]).toMatchObject({ metadata: { workflows: ['Tests'] } });
    });

    it('sends a ci_recovered notice when a workflow recovers', async () => {
      const sendSpy = vi.spyOn(daemon.notificationService, 'send');
      vi.spyOn(daemon.ciMonitor, 'check')
        .mockResolvedValueOnce(report({ transitions: [{ workflowName: 'Tests', kind: 'recovered', runId: 9, conclusion: 'success' }] }))
        .mockResolvedValue(report({}));

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(1100);

      expect(sentOfType(sendSpy, 'ci_recovered')).toEqual([
        expect.objectContaining({ severity: 'info', metadata: expect.objectContaining({ workflows: ['Tests'] }) }),
      ]);
      expect(sentOfType(sendSpy, 'flaky_detected')).toHaveLength(0);
    });

    it('keeps CI health unknown with the reason when gh cannot be reached', async () => {
      const unavailable = report({
        healthScore: null,
        dataStatus: 'unavailable',
        unavailable: { reason: 'gh_missing', detail: 'gh CLI not found on PATH' },
        consecutiveFetchFailures: 1,
      });
      vi.spyOn(daemon.ciMonitor, 'check').mockResolvedValue(unavailable);

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(200);

      const status = daemon.getStatus();
      expect(status.ciHealth).toBeNull();
      expect(status.ciHealthReason).toBe('gh_missing: gh CLI not found on PATH');
      expect(status.lastCICheck).toBeDefined();
    });

    it('drops a previous score when the next fetch fails, instead of keeping the stale number', async () => {
      vi.spyOn(daemon.ciMonitor, 'check')
        .mockResolvedValueOnce(report({ healthScore: 90 }))
        .mockResolvedValue(report({ healthScore: null, dataStatus: 'unavailable', unavailable: { reason: 'timeout', detail: 'gh timed out after 15000ms' } }));

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(200);
      expect(daemon.getStatus().ciHealth).toBe(90);
      await vi.advanceTimersByTimeAsync(600);
      expect(daemon.getStatus().ciHealth).toBeNull();
      expect(daemon.getStatus().ciHealthReason).toContain('timeout');
    });

    it('sends one daemon_health notice when the CI monitor reports repeated fetch failures', async () => {
      const sendSpy = vi.spyOn(daemon.notificationService, 'send');
      let calls = 0;
      vi.spyOn(daemon.ciMonitor, 'check').mockImplementation(async () => {
        calls++;
        return report({
          healthScore: null,
          dataStatus: 'unavailable',
          unavailable: { reason: 'gh_missing', detail: 'gh CLI not found on PATH' },
          consecutiveFetchFailures: calls,
          fetchFailureAlert: calls === 5,
        });
      });

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(4100); // ~8 CI polls

      expect(calls).toBeGreaterThanOrEqual(7);
      const health = sentOfType(sendSpy, 'daemon_health');
      expect(health).toHaveLength(1);
      expect(health[0]).toMatchObject({ metadata: { reason: 'gh_missing', consecutiveFailures: 5 } });
    });

    it('passes an unknown CI health to the nightly report as null, not 0 or 100', async () => {
      vi.spyOn(daemon.ciMonitor, 'check').mockResolvedValue(
        report({ healthScore: null, dataStatus: 'unavailable', unavailable: { reason: 'timeout', detail: 'x' } }),
      );
      const executeSpy = vi.spyOn(daemon.nightlyConsolidation, 'execute');

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(200);
      daemon.queue.enqueue({
        id: 'nightly-ci', priority: 'later', payload: { type: 'nightly', tasks: [] }, createdAt: Date.now(), source: 'test',
      });
      await vi.advanceTimersByTimeAsync(200);

      expect(executeSpy).toHaveBeenCalled();
      expect(executeSpy.mock.calls[0][1].ciHealth).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Coverage health (#1624)
  // -------------------------------------------------------------------------

  describe('coverage health', () => {
    const snapshot = (line: number, branch: number | null) => ({
      timestamp: Date.now(),
      overall: { line, branch, function: null, statement: null },
      files: {},
    });

    it('reports coverage health as unknown before anything is measured, not 100', () => {
      const status = daemon.getStatus();
      expect(status.coverageHealth).toBeNull();
      expect(status.coverageHealthReason).toBe('not measured yet');
    });

    it('stays unknown while no measured coverage snapshot exists', async () => {
      vi.spyOn(daemon.coverageDelta, 'buildSnapshot').mockResolvedValue(undefined);

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(700);

      expect(vi.mocked(daemon.coverageDelta.buildSnapshot).mock.calls.length).toBeGreaterThan(0);
      expect(daemon.getStatus().coverageHealth).toBeNull();
      expect(daemon.getStatus().coverageHealthReason).toBe('not measured yet');
    });

    it('reports the measured average of the collected metrics once a snapshot exists', async () => {
      vi.spyOn(daemon.coverageDelta, 'buildSnapshot').mockResolvedValue(snapshot(70, 90));

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(200);

      expect(daemon.getStatus().coverageHealth).toBe(80);
      expect(daemon.getStatus().coverageHealthReason).toBeUndefined();
    });

    it('reports unknown, not NaN, for a snapshot with no collected metric', async () => {
      const empty = { timestamp: Date.now(), overall: { line: null, branch: null, function: null, statement: null }, files: {} };
      vi.spyOn(daemon.coverageDelta, 'buildSnapshot').mockResolvedValue(empty as never);

      await daemon.start(memory);
      await vi.advanceTimersByTimeAsync(200);

      expect(daemon.getStatus().coverageHealth).toBeNull();
      expect(daemon.getStatus().coverageHealthReason).toBe('no coverage metric collected');
    });

    it('passes an unknown coverage health to the nightly report as null, not 0 or 100', async () => {
      vi.spyOn(daemon.coverageDelta, 'buildSnapshot').mockResolvedValue(undefined);
      const executeSpy = vi.spyOn(daemon.nightlyConsolidation, 'execute');

      await daemon.start(memory);
      daemon.queue.enqueue({
        id: 'nightly-coverage', priority: 'later', payload: { type: 'nightly', tasks: [] }, createdAt: Date.now(), source: 'test',
      });
      await vi.advanceTimersByTimeAsync(300);

      expect(executeSpy).toHaveBeenCalled();
      expect(executeSpy.mock.calls[0][1].coverageHealth).toBeNull();
    });
  });
});
