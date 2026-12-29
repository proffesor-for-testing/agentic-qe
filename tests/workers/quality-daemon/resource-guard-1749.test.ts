/**
 * #1749: why the daemon throttles is observable, page cache is not counted as
 * used memory, and a throttled tick (skipped CI poll / coverage check) shows
 * in getStatus().
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { freemem, totalmem } from 'os';
import { QualityDaemon } from '../../../src/workers/quality-daemon';
import { checkResources, type ResourceProbe } from '../../../src/workers/quality-daemon/resource-guard';
import type { WorkerMemory } from '../../../src/workers/interfaces';
import { LoggerFactory, LogLevel } from '../../../src/logging/index.js';

vi.mock('child_process', () => ({
  execFile: vi.fn((_c: string, _a: string[], _o: unknown, cb?: Function) => cb?.(null, { stdout: '[]', stderr: '' })),
}));
vi.mock('../../../src/shared/git/git-process', () => ({ runGit: vi.fn(async () => '') }));

const GiB = 1024 ** 3;
const DEFAULTS = { memoryThreshold: 0.8, cpuThreshold: 0.7 };

/** 61 GiB host with `availableGiB` available (what os.freemem() returns on Linux), 16 CPUs. */
function host(availableGiB: number, load1 = 0.5): ResourceProbe {
  return { freemem: () => availableGiB * GiB, totalmem: () => 61 * GiB, loadavg: () => [load1, load1, load1], cpuCount: () => 16 };
}

function meminfoKiB(field: string): number | undefined {
  const m = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(readFileSync('/proc/meminfo', 'utf8'));
  return m ? Number(m[1]) : undefined;
}

describe('os.freemem() on Linux is MemAvailable, not MemFree (#1749)', () => {
  // The daemon's memory check relies on this (libuv >= 1.45). If a runtime
  // ever reports MemFree again, page cache would count as used memory.
  it.runIf(process.platform === 'linux' && meminfoKiB('MemAvailable') !== undefined)(
    'tracks MemAvailable within 3% of total memory',
    () => {
      const available = meminfoKiB('MemAvailable')! * 1024;
      const reported = freemem();
      expect(Math.abs(reported - available) / totalmem()).toBeLessThan(0.03);
    }
  );
});

describe('checkResources', () => {
  it('high available memory is not constrained on default thresholds', () => {
    const r = checkResources(DEFAULTS, host(50));
    expect(r).toMatchObject({ constrained: false, kind: undefined, reason: undefined });
    expect(r.memoryUsedRatio).toBeCloseTo(11 / 61, 3);
  });

  it('genuinely low available memory is constrained, with the reason', () => {
    const r = checkResources(DEFAULTS, host(4));
    expect(r).toMatchObject({ constrained: true, kind: 'memory', reason: 'memory 93.4% used > 80.0%' });
  });

  it('throttles on load per CPU above the threshold, with the reason', () => {
    const r = checkResources(DEFAULTS, host(50, 12)); // 12 / 16 = 0.75
    expect(r).toMatchObject({ constrained: true, kind: 'cpu', reason: 'load 0.75/cpu > 0.7', cpuLoadRatio: 0.75 });
  });

  it('treats an unusable memory reading as no memory pressure, not NaN', () => {
    for (const [free, total] of [[0, 0], [5, Number.NaN], [-1, 100]]) {
      const r = checkResources(DEFAULTS, { ...host(50), freemem: () => free, totalmem: () => total });
      expect(r).toMatchObject({ constrained: false, memoryUsedRatio: 0 });
    }
  });

  it('treats zero CPUs or an invalid load average as no CPU pressure', () => {
    expect(checkResources(DEFAULTS, { ...host(50), cpuCount: () => 0 }).cpuLoadRatio).toBe(0);
    expect(checkResources(DEFAULTS, { ...host(50), loadavg: () => [Number.NaN] }).cpuLoadRatio).toBe(0);
  });

  it('reads the real host without throwing', () => {
    const r = checkResources(DEFAULTS);
    expect(r.memoryUsedRatio).toBeGreaterThanOrEqual(0);
    expect(r.memoryUsedRatio).toBeLessThanOrEqual(1);
    expect(r.cpuLoadRatio).toBeGreaterThanOrEqual(0);
  });
});

describe('QualityDaemon throttling (#1749)', () => {
  let daemon: QualityDaemon | undefined;
  const memory: WorkerMemory = {
    async get() { return undefined; },
    async set() {},
    async search() { return []; },
  };

  afterEach(async () => {
    await daemon?.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function runTicks(probe: ResourceProbe): Promise<QualityDaemon> {
    vi.useFakeTimers();
    vi.spyOn(console, 'debug').mockImplementation(() => {}); // git watcher has no repo here
    daemon = new QualityDaemon({ tickIntervalMs: 100, ciPollIntervalMs: 100, coverageCheckIntervalMs: 100, resourceProbe: probe });
    vi.spyOn(daemon.coverageDelta, 'buildSnapshot').mockResolvedValue(null);
    vi.spyOn(daemon.ciMonitor, 'check').mockResolvedValue({
      timestamp: Date.now(), workflows: [], failingWorkflows: 0, flakyWorkflows: [], healthScore: 100,
      dataStatus: 'ok', transitions: [], consecutiveFetchFailures: 0, fetchFailureAlert: false,
    });
    await daemon.start(memory);
    await vi.advanceTimersByTimeAsync(350); // 3 ticks
    return daemon;
  }

  it('polls CI on default thresholds when memory is available', async () => {
    const d = await runTicks(host(50));
    expect(vi.mocked(d.ciMonitor.check).mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(d.getStatus()).toMatchObject({ throttled: false, throttleReason: undefined, throttledTicks: 0, ciHealth: 100 });
  });

  it('memory-constrained: skips both the CI poll and the coverage check, and says so in status', async () => {
    const d = await runTicks(host(4));
    expect(d.ciMonitor.check).not.toHaveBeenCalled();
    expect(d.coverageDelta.buildSnapshot).not.toHaveBeenCalled();
    expect(d.getStatus()).toMatchObject({ throttled: true, throttledTicks: 3, throttleReason: 'memory 93.4% used > 80.0%' });
  });

  it('CPU-constrained: still polls CI but skips the coverage check and queue work', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    daemon = new QualityDaemon({ tickIntervalMs: 100, ciPollIntervalMs: 100, coverageCheckIntervalMs: 100, resourceProbe: host(50, 16) });
    const d = daemon;
    vi.spyOn(d.coverageDelta, 'buildSnapshot').mockResolvedValue(null);
    vi.spyOn(d.ciMonitor, 'check').mockResolvedValue({
      timestamp: Date.now(), workflows: [], failingWorkflows: 0, flakyWorkflows: [], healthScore: 100,
      dataStatus: 'ok', transitions: [], consecutiveFetchFailures: 0, fetchFailureAlert: false,
    });
    d.queue.enqueue({
      id: 'later-1', priority: 'later', createdAt: Date.now(), source: 'test',
      payload: { type: 'gate_failure', gateName: 'g', score: 1, threshold: 2 },
    });
    await d.start(memory);
    await vi.advanceTimersByTimeAsync(350); // 3 ticks

    expect(vi.mocked(d.ciMonitor.check).mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(d.coverageDelta.buildSnapshot).not.toHaveBeenCalled();
    expect(d.queue.size).toBe(1); // 'later' work is not processed while throttled
    expect(d.getStatus()).toMatchObject({ throttled: true, throttledTicks: 3, throttleReason: 'load 1.00/cpu > 0.7', ciHealth: 100 });
  });

  it('memory and CPU both constrained: memory wins, so the CI poll is skipped too', async () => {
    const d = await runTicks(host(4, 16));
    expect(d.ciMonitor.check).not.toHaveBeenCalled();
    expect(d.coverageDelta.buildSnapshot).not.toHaveBeenCalled();
    expect(d.getStatus().throttleReason).toMatch(/^memory /);
  });

  it('not constrained: runs both the CI poll and the coverage check', async () => {
    const d = await runTicks(host(50));
    expect(d.ciMonitor.check).toHaveBeenCalled();
    expect(d.coverageDelta.buildSnapshot).toHaveBeenCalled();
  });

  it('logs throttled ticks at debug level only (quiet by default)', async () => {
    const d = await runTicks(host(4));
    const debugLines = vi.mocked(console.debug).mock.calls.map((c) => String(c[0]));
    expect(d.getStatus().throttledTicks).toBe(3);
    // Default LoggerFactory level is INFO, so the debug skip line is filtered out.
    expect(debugLines.filter((l) => l.includes('Throttled'))).toEqual([]);
  });

  it('logs the skip reason when the quality-daemon logger is at debug level', async () => {
    LoggerFactory.setDomainLevel('quality-daemon', LogLevel.DEBUG);
    try {
      await runTicks(host(4));
      const debugLines = vi.mocked(console.debug).mock.calls.map((c) => String(c[0]));
      expect(debugLines.filter((l) => l.includes('Throttled: periodic checks skipped'))).toHaveLength(3);
      expect(debugLines.find((l) => l.includes('Throttled'))).not.toContain('coverage and queue');
      expect(debugLines.find((l) => l.includes('Throttled'))).toContain('memory 93.4% used');
    } finally {
      LoggerFactory.clearDomainLevel('quality-daemon');
    }
  });

  it('clears the throttle reason once memory recovers', async () => {
    let available = 4;
    const d = await runTicks({ ...host(4), freemem: () => available * GiB });
    available = 50;
    await vi.advanceTimersByTimeAsync(100);
    expect(d.getStatus()).toMatchObject({ throttled: false, throttleReason: undefined, throttledTicks: 3 });
    expect(d.ciMonitor.check).toHaveBeenCalledTimes(1);
  });
});
