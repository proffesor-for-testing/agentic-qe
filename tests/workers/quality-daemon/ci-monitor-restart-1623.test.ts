/**
 * #1623: the CI monitor's per-workflow state survives a daemon restart.
 *
 * A "restart" is a new CIMonitor (as a new daemon process builds) reading the
 * same WorkerMemory. The last block uses the real persistence layer
 * (UnifiedMemoryManager + PersistentWorkerMemory) on a temp-dir database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PriorityQueue } from '../../../src/workers/quality-daemon/priority-queue';
import { CIMonitor } from '../../../src/workers/quality-daemon/ci-monitor';
import { CI_STATE_KEY, parseWorkflowStates } from '../../../src/workers/quality-daemon/ci-state-store';
import { PersistentWorkerMemory } from '../../../src/workers/quality-daemon/persistent-memory';
import { UnifiedMemoryManager } from '../../../src/kernel/unified-memory';
import { QualityDaemon } from '../../../src/workers/quality-daemon';
import type { WorkerMemory } from '../../../src/workers/interfaces';

const mockExecFile = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));
vi.mock('../../../src/shared/git/git-process', () => ({ runGit: vi.fn(async () => '') }));

type Conclusion = 'success' | 'failure';

/** `gh run list` output for one workflow, newest first. */
function ghReturns(name: string, conclusions: Conclusion[]): void {
  const data = conclusions.map((conclusion, i) => {
    const n = conclusions.length - i;
    return { name, status: 'completed', conclusion, headBranch: 'main', number: n, databaseId: 1000 + n, createdAt: '2026-12-01' };
  });
  mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    cb?.(null, { stdout: JSON.stringify(data), stderr: '' });
  });
}

const RED = ['failure', 'failure', 'failure'] as Conclusion[];
const GREEN = ['success'] as Conclusion[];

function mapMemory(): WorkerMemory & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get<T>(key: string) { return store.get(key) as T | undefined; },
    async set<T>(key: string, value: T) { store.set(key, JSON.parse(JSON.stringify(value))); },
    async search() { return []; },
  };
}

/** Alerts raised: queued ci_failure items, which the daemon turns into one notification each. */
function alerts(queue: PriorityQueue): number {
  let count = 0;
  while (queue.dequeue()) count++;
  return count;
}

describe('CIMonitor state across restarts (#1623)', () => {
  let queue: PriorityQueue;
  let memory: ReturnType<typeof mapMemory>;
  const start = () => new CIMonitor(queue, { flakyThreshold: 3 });

  beforeEach(() => {
    vi.clearAllMocks();
    queue = new PriorityQueue();
    memory = mapMemory();
  });

  it('alerts once when a workflow is already red at the very first start', async () => {
    ghReturns('Deploy', RED);
    const monitor = start();

    const first = await monitor.check(memory);
    const second = await monitor.check(memory);

    expect(first.transitions).toEqual([expect.objectContaining({ workflowName: 'Deploy', kind: 'failing' })]);
    expect(second.transitions).toEqual([]);
    expect(alerts(queue)).toBe(1);
  });

  it('restarting while red, still red after the restart, raises exactly one alert in total', async () => {
    ghReturns('Deploy', GREEN);
    const before = start();
    await before.check(memory);
    ghReturns('Deploy', RED);
    await before.check(memory); // alert 1

    // Restart several times; the workflow stays red throughout.
    for (let i = 0; i < 3; i++) {
      const after = start();
      expect((await after.check(memory)).transitions).toEqual([]);
      expect((await after.check(memory)).transitions).toEqual([]);
    }
    expect(alerts(queue)).toBe(1);
  });

  it('first start while red, then restarts while still red, raises exactly one alert', async () => {
    ghReturns('Deploy', RED);
    await start().check(memory); // alert 1, saved as failing
    await start().check(memory);
    await start().check(memory);
    expect(alerts(queue)).toBe(1);
  });

  it('a workflow that turns red while the daemon is stopped alerts on the first poll after the restart', async () => {
    ghReturns('Deploy', GREEN);
    await start().check(memory); // saved as passing

    ghReturns('Deploy', RED); // went red while stopped
    const report = await start().check(memory);

    expect(report.transitions).toEqual([expect.objectContaining({ workflowName: 'Deploy', kind: 'failing', runId: 1003 })]);
    expect(alerts(queue)).toBe(1);
  });

  it('a workflow that recovers while the daemon is stopped reports the recovery after the restart', async () => {
    ghReturns('Deploy', RED);
    await start().check(memory);
    alerts(queue);

    ghReturns('Deploy', ['success', 'failure', 'failure', 'failure']);
    const report = await start().check(memory);
    expect(report.transitions.map((t) => t.kind)).toEqual(['recovered']);
  });

  it('writes the state only when it changes', async () => {
    const setSpy = vi.spyOn(memory, 'set');
    ghReturns('Deploy', GREEN);
    const monitor = start();
    await monitor.check(memory);
    await monitor.check(memory);
    await monitor.check(memory);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(memory.store.get(CI_STATE_KEY)).toEqual({ version: 1, workflows: [{ name: 'Deploy', state: 'passing' }] });
  });

  it('when the saved state cannot be read, the first poll is a silent baseline (no duplicate of a past alert)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(memory, 'get').mockRejectedValueOnce(new Error('database is locked'));
    ghReturns('Deploy', RED);
    const monitor = start();

    expect((await monitor.check(memory)).transitions).toEqual([]);
    expect((await monitor.check(memory)).transitions).toEqual([]);
    expect(alerts(queue)).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
    // The state it observed is still saved, so the next restart reads it.
    expect(parseWorkflowStates(memory.store.get(CI_STATE_KEY)).get('Deploy')).toBe('failing');
  });

  it('a failed write is retried on the next poll and does not break the report', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setSpy = vi.spyOn(memory, 'set').mockRejectedValueOnce(new Error('disk full'));
    ghReturns('Deploy', RED);
    const monitor = start();

    const report = await monitor.check(memory);
    expect(report.dataStatus).toBe('ok');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    await monitor.check(memory);
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(parseWorkflowStates(memory.store.get(CI_STATE_KEY)).get('Deploy')).toBe('failing');
  });

  it('ignores malformed saved state instead of trusting it', async () => {
    memory.store.set(CI_STATE_KEY, {
      version: 1,
      workflows: [
        { name: 'Deploy', state: 'exploded' },
        { name: 42, state: 'failing' },
        null,
        { name: 'x'.repeat(10_000), state: 'failing' },
        { name: 'Docs', state: 'failing' },
      ],
    });
    expect([...parseWorkflowStates(memory.store.get(CI_STATE_KEY))]).toEqual([['Docs', 'failing']]);
    expect(parseWorkflowStates('garbage').size).toBe(0);
    expect(parseWorkflowStates({ version: 2, workflows: [] }).size).toBe(0);

    // Deploy's bad entry counts as unknown, so a red Deploy alerts once.
    ghReturns('Deploy', RED);
    expect((await start().check(memory)).transitions.map((t) => t.workflowName)).toEqual(['Deploy']);
  });

  it('keeps workflow names like __proto__ as plain data', async () => {
    ghReturns('__proto__', RED);
    await start().check(memory);
    const report = await start().check(memory);
    expect(report.transitions).toEqual([]);
    expect(alerts(queue)).toBe(1);
    expect(({} as Record<string, unknown>).state).toBeUndefined();
  });
});

describe('CIMonitor state through the real persistence layer (#1623)', () => {
  let dir: string;
  const savedEnv = { root: process.env.AQE_PROJECT_ROOT, backend: process.env.AQE_MEMORY_BACKEND };

  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1623-'));
    delete process.env.AQE_MEMORY_BACKEND;
    process.env.AQE_PROJECT_ROOT = dir;
    UnifiedMemoryManager.resetInstance();
  });

  afterEach(() => {
    UnifiedMemoryManager.resetInstance();
    if (savedEnv.root === undefined) delete process.env.AQE_PROJECT_ROOT;
    else process.env.AQE_PROJECT_ROOT = savedEnv.root;
    if (savedEnv.backend !== undefined) process.env.AQE_MEMORY_BACKEND = savedEnv.backend;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Open the temp-dir database the way the CLI and MCP daemons do. */
  async function openMemory(): Promise<PersistentWorkerMemory> {
    const unified = await UnifiedMemoryManager.getInstanceAsync({ dbPath: path.join(dir, 'memory.db') });
    return new PersistentWorkerMemory(unified);
  }

  it('a red workflow alerts once across a close and reopen of the database', async () => {
    const queue = new PriorityQueue();
    ghReturns('Deploy', RED);

    await new CIMonitor(queue, { flakyThreshold: 3 }).check(await openMemory()); // alert 1
    UnifiedMemoryManager.resetInstance(); // process exits

    const report = await new CIMonitor(queue, { flakyThreshold: 3 }).check(await openMemory());
    expect(report.transitions).toEqual([]);
    expect(alerts(queue)).toBe(1);
    expect(fs.existsSync(path.join(dir, 'memory.db'))).toBe(true);
  });
});

describe('QualityDaemon notifications across a restart (#1623)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** One daemon lifetime: start on the shared memory, poll CI a few times, stop. */
  async function runDaemon(memory: WorkerMemory): Promise<number> {
    const daemon = new QualityDaemon({
      tickIntervalMs: 100, ciPollIntervalMs: 500, coverageCheckIntervalMs: 10_000,
      cpuThreshold: 1.1, memoryThreshold: 1.1,
    });
    vi.spyOn(daemon.gitWatcher, 'start').mockResolvedValue(undefined);
    const send = vi.spyOn(daemon.notificationService, 'send');
    await daemon.start(memory);
    await vi.advanceTimersByTimeAsync(1600); // ~3 CI polls
    await daemon.stop();
    return send.mock.calls.filter((c) => (c[0] as { type: string }).type === 'flaky_detected').length;
  }

  it('a workflow red at startup is notified once, and not again after restarts while still red', async () => {
    vi.useFakeTimers();
    const memory = mapMemory();
    ghReturns('Deploy', RED);

    const perLifetime = [await runDaemon(memory), await runDaemon(memory), await runDaemon(memory)];
    expect(perLifetime).toEqual([1, 0, 0]);
  });
});
