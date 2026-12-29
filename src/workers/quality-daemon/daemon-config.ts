/**
 * QualityDaemon configuration and status types (split from index.ts, #1749).
 */

import type { GitWatcherOptions } from './git-watcher';
import type { CoverageDeltaOptions } from './coverage-delta';
import type { CIMonitorOptions } from './ci-monitor';
import type { TestSuggesterOptions } from './test-suggester';
import type { NightlyConsolidationOptions } from './nightly-consolidation';
import type { NotificationServiceOptions } from './notification-service';
import type { ResourceProbe } from './resource-guard';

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
  /** Host resource probe overrides (tests); defaults read os. */
  resourceProbe?: ResourceProbe;
}

export const DEFAULT_CONFIG: Required<Pick<QualityDaemonConfig, 'tickIntervalMs' | 'ciPollIntervalMs' | 'coverageCheckIntervalMs' | 'cpuThreshold' | 'memoryThreshold'>> = {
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
  /** Why the last tick was throttled; undefined when not. */
  readonly throttleReason: string | undefined;
  /**
   * Throttled ticks: coverage and queue work were skipped; the CI poll was
   * skipped too when the throttle was memory, not CPU load (#1749).
   */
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
