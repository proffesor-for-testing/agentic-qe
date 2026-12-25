/**
 * Agentic QE v3 - What each workflow step measured (#1708)
 *
 * A workflow step can complete without measuring anything: since #1696 a
 * `runVisualTest` step with no captured screenshot returns
 * `status: 'not-measured'` and a reason. `pipeline_status` (MCP) and
 * `aqe workflow run --watch` / `aqe workflow status` (CLI) showed only
 * "completed", so a stage that measured nothing looked like a success.
 *
 * This reads only the measurement fields of each step's output (status,
 * not-measured count, message and reasons). It never copies the rest of a
 * step's output, which pipeline_status deliberately does not publish.
 */

import type { StepExecutionResult } from './workflow-types.js';

export type MeasurementStatus = 'measured' | 'partial' | 'not-measured';

/** The measurement outcome one step reported. */
export interface StepMeasurementOutcome {
  readonly stepId: string;
  readonly status: MeasurementStatus;
  /** How many items the step did not measure, when it reported a count. */
  readonly notMeasured?: number;
  readonly message?: string;
  /** Distinct reasons the step gave for what it did not measure (at most MAX_REASONS). */
  readonly reasons: string[];
}

/** What a workflow run measured, from the steps that reported a measurement status. */
export interface WorkflowMeasurementSummary {
  /** 'none' when no step reported a measurement status. */
  readonly status: MeasurementStatus | 'none';
  /** Steps that were not fully measured (status partial or not-measured). */
  readonly notMeasuredSteps: number;
  readonly steps: StepMeasurementOutcome[];
}

export const MAX_REASONS = 5;
export const MAX_TEXT_LENGTH = 500;

const STATUSES: ReadonlySet<string> = new Set(['measured', 'partial', 'not-measured']);

const clip = (text: string): string =>
  text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reasons from `notMeasuredReason` fields and `notMeasured: [{ reason }]` lists, one level deep. */
function collectReasons(output: Record<string, unknown>): string[] {
  const reasons = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '' && reasons.size < MAX_REASONS) reasons.add(clip(value));
  };
  add(output.notMeasuredReason);
  for (const value of Object.values(output)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (!isRecord(item)) continue;
      add(item.notMeasuredReason);
      if (value === output.notMeasured) add(item.reason);
    }
  }
  return [...reasons];
}

/** The measurement outcome of one step's output, or null when it reports none. */
export function stepMeasurementOutcome(stepId: string, output: unknown): StepMeasurementOutcome | null {
  if (!isRecord(output)) return null;
  const status: MeasurementStatus | null = typeof output.status === 'string' && STATUSES.has(output.status)
    ? output.status as MeasurementStatus
    : output.measured === false ? 'not-measured' : null;
  if (!status) return null;

  const notMeasured = typeof output.notMeasured === 'number'
    ? output.notMeasured
    : Array.isArray(output.notMeasured) ? output.notMeasured.length : undefined;
  return {
    stepId,
    status,
    ...(notMeasured !== undefined ? { notMeasured } : {}),
    ...(typeof output.message === 'string' ? { message: clip(output.message) } : {}),
    reasons: collectReasons(output),
  };
}

/** Summarize what the steps of a workflow run measured. */
export function summarizeStepMeasurements(
  stepResults: ReadonlyMap<string, StepExecutionResult> | Record<string, StepExecutionResult> | undefined
): WorkflowMeasurementSummary {
  // A restored execution holds stepResults as a plain object, not a Map
  const entries = stepResults instanceof Map ? [...stepResults] : Object.entries(stepResults ?? {});
  const steps: StepMeasurementOutcome[] = [];
  for (const [stepId, result] of entries) {
    const outcome = stepMeasurementOutcome(stepId, result?.output);
    if (outcome) steps.push(outcome);
  }
  const notMeasuredSteps = steps.filter((s) => s.status !== 'measured').length;
  const status: WorkflowMeasurementSummary['status'] = steps.length === 0
    ? 'none'
    : notMeasuredSteps === 0
      ? 'measured'
      : steps.every((s) => s.status === 'not-measured') ? 'not-measured' : 'partial';
  return { status, notMeasuredSteps, steps };
}

/** Plain-text lines describing a summary, for CLI output. Empty when nothing was reported. */
export function measurementSummaryLines(summary: WorkflowMeasurementSummary): string[] {
  if (summary.status === 'none') return [];
  const lines = [`Measurement: ${summary.status} (${summary.notMeasuredSteps} of ${summary.steps.length} measuring stages not fully measured)`];
  for (const step of summary.steps) {
    const count = step.notMeasured !== undefined ? `, ${step.notMeasured} not measured` : '';
    lines.push(`  ${step.stepId}: ${step.status}${count}`);
    if (step.message) lines.push(`    ${step.message}`);
    for (const reason of step.reasons) lines.push(`    - ${reason}`);
  }
  return lines;
}
