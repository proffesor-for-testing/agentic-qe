/**
 * QualityDaemon resource guard.
 *
 * Decides whether the host is too busy for the daemon's periodic checks and
 * says why, so a skipped check is observable (#1749).
 *
 * Memory: 1 - os.freemem() / os.totalmem(). On Linux, os.freemem() is
 * MemAvailable on every supported Node (libuv >= 1.45, Node >= 20.3; engines
 * require >= 22.13), so reclaimable page cache is not counted as used.
 * tests/workers/quality-daemon/resource-guard-1749.test.ts pins that.
 *
 * CPU: 1-minute load average divided by the logical CPU count. A rough proxy:
 * Linux load also counts tasks blocked on I/O, and Windows always reports 0,
 * so CPU never throttles there. A CPU throttle skips coverage and queue work
 * but not the CI poll (one `gh` call); a memory throttle skips both.
 */

import { cpus, freemem, loadavg, totalmem } from 'os';

export interface ResourceProbe {
  freemem?: () => number;
  totalmem?: () => number;
  loadavg?: () => number[];
  cpuCount?: () => number;
}

export interface ResourceThresholds {
  /** 0-1 fraction of memory in use above which the daemon throttles. */
  readonly memoryThreshold: number;
  /** 0-1 load-per-CPU above which the daemon throttles. */
  readonly cpuThreshold: number;
}

export interface ResourceCheck {
  readonly constrained: boolean;
  /** Human-readable reason when constrained; undefined otherwise. */
  readonly reason: string | undefined;
  /** Which limit tripped (memory is checked first); undefined when not constrained. */
  readonly kind: 'memory' | 'cpu' | undefined;
  /** 0-1 memory in use; 0 when the OS reports no usable total. */
  readonly memoryUsedRatio: number;
  /** 1-minute load per CPU; 0 when unavailable. */
  readonly cpuLoadRatio: number;
}

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;

function memoryUsedRatio(probe: ResourceProbe): number {
  const total = (probe.totalmem ?? totalmem)();
  const free = (probe.freemem ?? freemem)();
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free) || free < 0) return 0;
  return Math.min(1, Math.max(0, 1 - free / total));
}

function cpuLoadRatio(probe: ResourceProbe): number {
  const count = (probe.cpuCount ?? (() => cpus().length))();
  const load1 = (probe.loadavg ?? loadavg)()[0];
  return count > 0 && Number.isFinite(load1) && load1 >= 0 ? load1 / count : 0;
}

export function checkResources(thresholds: ResourceThresholds, probe: ResourceProbe = {}): ResourceCheck {
  const mem = memoryUsedRatio(probe);
  const cpu = cpuLoadRatio(probe);
  const base = { memoryUsedRatio: mem, cpuLoadRatio: cpu };

  if (mem > thresholds.memoryThreshold) {
    return { ...base, constrained: true, kind: 'memory', reason: `memory ${pct(mem)} used > ${pct(thresholds.memoryThreshold)}` };
  }
  if (cpu > thresholds.cpuThreshold) {
    return { ...base, constrained: true, kind: 'cpu', reason: `load ${cpu.toFixed(2)}/cpu > ${thresholds.cpuThreshold}` };
  }
  return { ...base, constrained: false, kind: undefined, reason: undefined };
}
