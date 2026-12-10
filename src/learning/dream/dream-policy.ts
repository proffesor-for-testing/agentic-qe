/**
 * Dream operator policy (#1581)
 *
 * Environment switches that let an operator keep dream cycles from running.
 * Dream cycles write `dream_cycles`, `dream_insights`, `concept_nodes` and
 * `concept_edges`; on a shared runtime the operator may want learning writes
 * to come only from explicit actions, or not at all.
 *
 * - `AQE_DREAM_SCHEDULER_ENABLED`: an off value (`false`, `0`, `off`, `no`,
 *   `none`, `disable`, `disabled`) stops automatic dreams: the kernel does not
 *   start its DreamScheduler, a DreamScheduler built elsewhere does not run
 *   timed, experience or event-triggered dreams, the learning-consolidation
 *   worker skips its dream step and the hook trigger does nothing. An
 *   explicit request (MCP `qe/learning/dream`, `aqe learning dream`) still
 *   runs. Unset, empty or an on value (`true`, `1`, `on`, `yes`, `enable`,
 *   `enabled`) keeps automatic dreams on. Any other value turns them off
 *   (this is an off-switch, so a typo does not leave dreams running); the
 *   first read in a process writes one stderr line naming the value.
 * - `AQE_DREAM_EXECUTION`: `disabled` (or another off value above) refuses
 *   every dream, explicit or automatic, with a `DreamExecutionDisabledError`
 *   before anything is written. It also stops automatic dreams. Unset, empty
 *   or an on value allows dreams. Any other value is treated as `disabled`
 *   (the error names the value): this switch exists to stop writes, so a
 *   value that cannot be read does not let them through.
 * - `AQE_DREAM_SCHEDULE_INTERVAL_MS`, `AQE_DREAM_EXPERIENCE_THRESHOLD`,
 *   `AQE_DREAM_ON_QUALITY_FAILURE`: DreamScheduler overrides; see
 *   {@link resolveDreamSchedulerEnvOverrides}.
 */

import type { DreamSchedulerConfig } from './dream-scheduler.js';

export type DreamEnv = Readonly<Record<string, string | undefined>>;

export const DREAM_SCHEDULER_ENABLED_ENV = 'AQE_DREAM_SCHEDULER_ENABLED';
export const DREAM_EXECUTION_ENV = 'AQE_DREAM_EXECUTION';
export const DREAM_SCHEDULE_INTERVAL_ENV = 'AQE_DREAM_SCHEDULE_INTERVAL_MS';
export const DREAM_EXPERIENCE_THRESHOLD_ENV = 'AQE_DREAM_EXPERIENCE_THRESHOLD';
export const DREAM_ON_QUALITY_FAILURE_ENV = 'AQE_DREAM_ON_QUALITY_FAILURE';

/** Same off spellings as the daemon settings (src/mcp/daemon-mode.ts). */
const OFF_VALUES = new Set(['0', 'off', 'false', 'no', 'none', 'disable', 'disabled']);
const ON_VALUES = new Set(['1', 'on', 'true', 'yes', 'enable', 'enabled']);

/**
 * Shortest accepted schedule interval (1 min) and the setTimeout maximum.
 * Timed dreams are also kept minTimeBetweenDreamsMs (5 min) apart.
 */
const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 2_147_483_647;
const MAX_EXPERIENCE_THRESHOLD = 1_000_000;

type SwitchValue = 'on' | 'off' | 'unset' | 'invalid';

function readSwitch(raw: string | undefined): SwitchValue {
  if (raw === undefined || raw.trim() === '') return 'unset';
  const value = raw.trim().toLowerCase();
  if (OFF_VALUES.has(value)) return 'off';
  if (ON_VALUES.has(value)) return 'on';
  return 'invalid';
}

/** Invalid switch values already reported in this process (name=value). */
const warnedSwitchValues = new Set<string>();

/** @internal Test hook: report invalid switch values again. */
export function resetDreamPolicyWarnings(): void {
  warnedSwitchValues.clear();
}

/**
 * Read an operator switch. The first time a process reads a value that is
 * neither on nor off it writes one short line to stderr, whichever consumer
 * (CLI, hook, worker, MCP server) reads it first. stdout stays untouched, so
 * `--json` output is unaffected.
 */
function readPolicySwitch(name: string, env: DreamEnv, consequence: string): SwitchValue {
  const raw = env[name];
  const value = readSwitch(raw);
  if (value === 'invalid') {
    const key = `${name}=${raw}`;
    if (!warnedSwitchValues.has(key)) {
      warnedSwitchValues.add(key);
      try {
        process.stderr.write(`[aqe] Invalid ${name}=${JSON.stringify(raw)}; expected an on or off value ` +
          `such as "true" or "false". ${consequence}\n`);
      } catch {
        // A closed stderr must not change the policy decision.
      }
    }
  }
  return value;
}

/** A dream was requested while `AQE_DREAM_EXECUTION` disables dreams. */
export class DreamExecutionDisabledError extends Error {
  readonly code = 'DREAM_EXECUTION_DISABLED';

  constructor(readonly rawValue: string) {
    super(
      `Dream cycles are disabled by operator policy (${DREAM_EXECUTION_ENV}=${JSON.stringify(rawValue)}); ` +
        'no dream ran and nothing was written. Unset it or set it to "enabled" to allow dreams.'
    );
    this.name = 'DreamExecutionDisabledError';
  }
}

/** True when `AQE_DREAM_EXECUTION` refuses dreams (an off value or one that cannot be read). */
export function isDreamExecutionDisabled(env: DreamEnv = process.env): boolean {
  const value = readPolicySwitch(DREAM_EXECUTION_ENV, env, 'Dreams are refused until this is fixed.');
  return value === 'off' || value === 'invalid';
}

/** Throw {@link DreamExecutionDisabledError} when dreams are disabled by operator policy. */
export function assertDreamExecutionAllowed(env: DreamEnv = process.env): void {
  if (isDreamExecutionDisabled(env)) {
    throw new DreamExecutionDisabledError(env[DREAM_EXECUTION_ENV] ?? '');
  }
}

/**
 * Whether automatic dreams (scheduler timer, experience and event triggers,
 * the consolidation worker, the hook trigger) may run: off when either
 * `AQE_DREAM_SCHEDULER_ENABLED` is off or `AQE_DREAM_EXECUTION` disables dreams.
 */
export function isAutomaticDreamingEnabled(env: DreamEnv = process.env): boolean {
  if (isDreamExecutionDisabled(env)) return false;
  const value = readPolicySwitch(DREAM_SCHEDULER_ENABLED_ENV, env, 'Automatic dreams are off until this is fixed.');
  return value === 'on' || value === 'unset';
}

/**
 * The `dreamReason` hook JSON reports: dreams run in the long-lived kernel
 * (ADR-094) unless an operator switch turned automatic dreams off.
 */
export function hookDreamReason(env: DreamEnv = process.env): 'deferred-to-kernel' | 'disabled-by-policy' {
  return isAutomaticDreamingEnabled(env) ? 'deferred-to-kernel' : 'disabled-by-policy';
}

export interface DreamSchedulerEnvOverrides {
  /** Only the settings the environment overrides. */
  readonly overrides: Partial<DreamSchedulerConfig>;
  /** One line per rejected value; the default applies for that setting. */
  readonly warnings: readonly string[];
}

function parseWholeNumber(
  name: string, raw: string | undefined, min: number, max: number, warnings: string[],
): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    if (value >= min && value <= max) return value;
  }
  warnings.push(`Invalid ${name}=${JSON.stringify(raw)}; expected a whole number from ${min} to ${max}. ` +
    'The default applies.');
  return undefined;
}

/**
 * Read the DreamScheduler overrides. They take precedence over the config a
 * caller passes, so the operator's setting wins.
 *
 * - `AQE_DREAM_SCHEDULE_INTERVAL_MS`: whole milliseconds, 60000 to 2147483647
 *   (`autoScheduleIntervalMs`). Timed dreams stay at least
 *   `minTimeBetweenDreamsMs` (5 min) apart whatever the interval.
 * - `AQE_DREAM_EXPERIENCE_THRESHOLD`: whole number, 1 to 1000000
 *   (`experienceThreshold`).
 * - `AQE_DREAM_ON_QUALITY_FAILURE`: on/off (`enableQualityGateFailureTrigger`).
 *
 * Unset or empty values leave the setting alone. A value that cannot be read
 * is ignored with a warning, and the default applies.
 */
export function resolveDreamSchedulerEnvOverrides(env: DreamEnv = process.env): DreamSchedulerEnvOverrides {
  const warnings: string[] = [];
  const overrides: Partial<DreamSchedulerConfig> = {};

  const interval = parseWholeNumber(DREAM_SCHEDULE_INTERVAL_ENV, env[DREAM_SCHEDULE_INTERVAL_ENV],
    MIN_INTERVAL_MS, MAX_INTERVAL_MS, warnings);
  if (interval !== undefined) overrides.autoScheduleIntervalMs = interval;

  const threshold = parseWholeNumber(DREAM_EXPERIENCE_THRESHOLD_ENV, env[DREAM_EXPERIENCE_THRESHOLD_ENV],
    1, MAX_EXPERIENCE_THRESHOLD, warnings);
  if (threshold !== undefined) overrides.experienceThreshold = threshold;

  const qualityRaw = env[DREAM_ON_QUALITY_FAILURE_ENV];
  const quality = readSwitch(qualityRaw);
  if (quality === 'on' || quality === 'off') {
    overrides.enableQualityGateFailureTrigger = quality === 'on';
  } else if (quality === 'invalid') {
    warnings.push(`Invalid ${DREAM_ON_QUALITY_FAILURE_ENV}=${JSON.stringify(qualityRaw)}; expected "true" or "false". ` +
      'The default applies.');
  }

  // An invalid AQE_DREAM_SCHEDULER_ENABLED / AQE_DREAM_EXECUTION is reported
  // by the policy reader itself (readPolicySwitch), once per process.

  return { overrides, warnings };
}
