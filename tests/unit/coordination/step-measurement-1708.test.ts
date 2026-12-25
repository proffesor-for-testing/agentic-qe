/**
 * #1708: pipeline status shows what each step measured, without raw outputs.
 */

import { describe, it, expect } from 'vitest';
import {
  MAX_REASONS,
  MAX_TEXT_LENGTH,
  measurementSummaryLines,
  stepMeasurementOutcome,
  summarizeStepMeasurements,
} from '../../../src/coordination/step-measurement';
import type { StepExecutionResult } from '../../../src/coordination/workflow-types';

const step = (output: unknown): StepExecutionResult => ({ stepId: 's', status: 'completed', startedAt: new Date(), output });

/** The output shape of the visual-accessibility runVisualTest action with nothing captured. */
const visualNotMeasured = {
  passed: 0, failed: 0, totalTests: 2, newBaselines: 0, notMeasured: 2,
  status: 'not-measured', message: 'Visual tests NOT MEASURED for 2 of 2 URL/viewport pair(s)',
  results: [
    { url: 'https://a', viewport: '1280x720', status: 'not-measured', notMeasuredReason: 'Screenshot not captured at 1280x720' },
    { url: 'https://a', viewport: '375x812', status: 'not-measured', notMeasuredReason: 'Screenshot not captured at 375x812' },
  ],
  secretField: 'raw output that must not be copied',
};

describe('#1708 stepMeasurementOutcome', () => {
  it('reads status, count, message and reasons of a not-measured visual step', () => {
    expect(stepMeasurementOutcome('visual', visualNotMeasured)).toEqual({
      stepId: 'visual',
      status: 'not-measured',
      notMeasured: 2,
      message: 'Visual tests NOT MEASURED for 2 of 2 URL/viewport pair(s)',
      reasons: ['Screenshot not captured at 1280x720', 'Screenshot not captured at 375x812'],
    });
  });

  it('reads an accessibility step whose notMeasured is a list of { url, reason }', () => {
    const outcome = stepMeasurementOutcome('a11y', {
      status: 'partial', measuredUrls: 1, message: '1 of 2 URLs not audited',
      notMeasured: [{ url: 'https://b', reason: 'no browser' }],
    });
    expect(outcome).toMatchObject({ status: 'partial', notMeasured: 1, reasons: ['no browser'] });
  });

  it('treats measured: false as not measured', () => {
    expect(stepMeasurementOutcome('x', { measured: false, notMeasuredReason: 'why' }))
      .toMatchObject({ status: 'not-measured', reasons: ['why'] });
  });

  it('ignores outputs without a measurement status', () => {
    expect(stepMeasurementOutcome('x', { status: 'completed', count: 3 })).toBeNull();
    expect(stepMeasurementOutcome('x', 'text output')).toBeNull();
    expect(stepMeasurementOutcome('x', undefined)).toBeNull();
    expect(stepMeasurementOutcome('x', [{ status: 'not-measured' }])).toBeNull();
  });

  it('bounds the number and length of reasons and the message', () => {
    const long = 'x'.repeat(MAX_TEXT_LENGTH + 50);
    const outcome = stepMeasurementOutcome('x', {
      status: 'not-measured', message: long,
      results: Array.from({ length: 20 }, (_, i) => ({ notMeasuredReason: `reason ${i}` })),
    });
    expect(outcome!.reasons).toHaveLength(MAX_REASONS);
    expect(outcome!.message!.length).toBe(MAX_TEXT_LENGTH + 1);
  });
});

describe('#1708 summarizeStepMeasurements', () => {
  it('is not-measured when every measuring step measured nothing', () => {
    const summary = summarizeStepMeasurements(new Map([['visual', step(visualNotMeasured)], ['other', step({ ok: true })]]));
    expect(summary.status).toBe('not-measured');
    expect(summary.notMeasuredSteps).toBe(1);
    expect(summary.steps.map((s) => s.stepId)).toEqual(['visual']);
    expect(JSON.stringify(summary)).not.toContain('raw output that must not be copied');
  });

  it('is partial when some steps measured and some did not', () => {
    const summary = summarizeStepMeasurements(new Map([
      ['a', step({ status: 'measured' })],
      ['b', step(visualNotMeasured)],
    ]));
    expect(summary).toMatchObject({ status: 'partial', notMeasuredSteps: 1 });
  });

  it('is measured when every measuring step measured', () => {
    expect(summarizeStepMeasurements(new Map([['a', step({ status: 'measured' })]])).status).toBe('measured');
  });

  it("is 'none' when no step reports a measurement, or there are no results", () => {
    expect(summarizeStepMeasurements(new Map([['a', step({ ok: 1 })]]))).toEqual({ status: 'none', notMeasuredSteps: 0, steps: [] });
    expect(summarizeStepMeasurements(undefined).status).toBe('none');
  });

  it('reads stepResults restored as a plain object', () => {
    const summary = summarizeStepMeasurements({ visual: step(visualNotMeasured) });
    expect(summary.status).toBe('not-measured');
  });

  it('prints lines for the CLI, and none when nothing was reported', () => {
    const lines = measurementSummaryLines(summarizeStepMeasurements(new Map([['visual', step(visualNotMeasured)]])));
    expect(lines[0]).toBe('Measurement: not-measured (1 of 1 measuring stages not fully measured)');
    expect(lines).toContain('  visual: not-measured, 2 not measured');
    expect(lines).toContain('    - Screenshot not captured at 375x812');
    expect(measurementSummaryLines(summarizeStepMeasurements(undefined))).toEqual([]);
  });
});
