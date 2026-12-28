/**
 * qe-browser: batch.js unit tests
 *
 * Tests the pre-validation pass and records dispatch against a stub engine.
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const batch = require('../../../.claude/skills/qe-browser/scripts/batch.js');
const { runRecordedCli } = require('../../../.claude/skills/qe-browser/fixtures/record-browser-cli.cjs');
const click = { action: 'click', selector: '#apply' };
const emptyAssertion = { action: 'assert', checks: [] };
const clickResponse = { status: 0, stdout: '', stderr: '' };

describe('qe-browser batch CLI', () => {
  it.each([
    { name: 'standalone step', steps: [emptyAssertion], flags: [], index: 0 },
    { name: 'after a valid click', steps: [click, emptyAssertion], flags: [], index: 1 },
    { name: 'after a valid click with continue-on-failure', steps: [click, emptyAssertion], flags: ['--continue-on-failure'], index: 1 },
  ])('rejects empty checks $name before any engine call', ({ steps, flags, index }) => {
    const result = runRecordedCli('batch.js', ['--steps', JSON.stringify(steps), ...flags], { click: clickResponse });

    expect(result.exitCode).toBe(1);
    expect(result.engineCalls).toEqual([]);
    expect(result.envelope).toMatchObject({
      status: 'failed',
      output: {
        operation: 'batch',
        error: `1 step(s) failed pre-validation: step ${index} (assert): checks must contain at least one assertion`,
      },
    });
    expect(result.envelope.output.batch).toBeUndefined();
  });

  // #1625: each check element is validated with assert.js's rules before
  // the first step runs, so the click is never dispatched.
  it.each([
    { name: 'an unknown kind', check: { kind: 'bogus' }, reason: 'unknown check kind: bogus' },
    { name: 'a null entry', check: null, reason: 'check must be an object' },
    { name: 'a missing required field', check: { kind: 'value_equals', selector: '#e' }, reason: 'value_equals: missing "value"' },
  ])('rejects $name in an assert step before any engine call', ({ check, reason }) => {
    for (const flags of [[], ['--continue-on-failure']]) {
      const steps = [click, { action: 'assert', checks: [{ kind: 'no_console_errors' }, check] }];
      const result = runRecordedCli('batch.js', ['--steps', JSON.stringify(steps), ...flags], { click: clickResponse });

      expect(result.exitCode).toBe(1);
      expect(result.engineCalls).toEqual([]);
      expect(result.envelope.output.error).toBe(
        `1 step(s) failed pre-validation: step 1 (assert): checks[1]: ${reason}`
      );
      expect(result.envelope.output.batch).toBeUndefined();
    }
  });

  it.each([true, false])('preserves child assertion observations with ok=%s', (ok) => {
    const checks = [{ kind: 'attribute_equals', selector: '#state', attribute: 'data-state', value: 'applied' }];
    const steps = [click, { action: 'assert', checks }];
    const actual = ok ? 'applied' : 'pending';
    const result = runRecordedCli('batch.js', ['--steps', JSON.stringify(steps)], {
      click: clickResponse,
      eval: { status: 0, stdout: JSON.stringify({ ok: true, result: JSON.stringify({ ok, actual }) }) },
    });

    expect(result.exitCode).toBe(ok ? 0 : 1);
    expect(result.engineCalls).toEqual(['click', 'eval']);
    expect(result.envelope.output.batch.passedSteps).toBe(ok ? 2 : 1);
    if (!ok) {
      expect(result.envelope.output.batch.failedStep).toMatchObject({ index: 1, action: 'assert' });
      expect(result.postcondition).toMatchObject({ passed: false, unavailable: false, actual: 'pending' });
    }
  });

  it('preserves unavailable telemetry in a delegated assertion failure', () => {
    const steps = [click, { action: 'assert', checks: [{ kind: 'no_console_errors' }] }];
    const result = runRecordedCli('batch.js', ['--steps', JSON.stringify(steps)], {
      click: clickResponse,
      console: { status: 1, stdout: '', stderr: 'console unavailable' },
    });

    expect(result.exitCode).toBe(1);
    expect(result.engineCalls).toEqual(['click', 'console']);
    expect(result.postcondition).toMatchObject({ passed: false, unavailable: true });
  });

  it('still runs an action-only plan', () => {
    const result = runRecordedCli('batch.js', ['--steps', JSON.stringify([click])], { click: clickResponse });

    expect(result.exitCode).toBe(0);
    expect(result.engineCalls).toEqual(['click']);
    expect(result.envelope.output.batch.passedSteps).toBe(1);
  });
});

describe('qe-browser batch', () => {
  describe('VALID_ACTIONS', () => {
    it('exposes the documented action whitelist', () => {
      expect(batch.VALID_ACTIONS.has('go')).toBe(true);
      expect(batch.VALID_ACTIONS.has('click')).toBe(true);
      expect(batch.VALID_ACTIONS.has('fill')).toBe(true);
      expect(batch.VALID_ACTIONS.has('assert')).toBe(true);
      expect(batch.VALID_ACTIONS.has('typo_action')).toBe(false);
    });
  });

  // M6 regression — devil's-advocate finding:
  // batch.js originally validated each step lazily during dispatch, so a
  // typo in step 17 surfaced AFTER steps 1-16 had already executed.
  // validateAllSteps() now walks every step's required fields BEFORE the
  // first vibium call.
  describe('M6: validateStep / validateAllSteps', () => {
    it('passes a well-formed go step', () => {
      expect(batch.validateStep({ action: 'go', url: 'https://example.com' }, 0)).toBeNull();
    });

    it('flags missing url on go', () => {
      const err = batch.validateStep({ action: 'go' }, 0);
      expect(err).toMatch(/missing "url"/);
      expect(err).toContain('step 0');
    });

    it('flags an unknown action', () => {
      const err = batch.validateStep({ action: 'clikc', selector: '#x' }, 3);
      expect(err).toMatch(/unknown action "clikc"/);
      expect(err).toContain('step 3');
    });

    it('flags click without ref or selector', () => {
      const err = batch.validateStep({ action: 'click' }, 1);
      expect(err).toMatch(/missing "ref" or "selector"/);
    });

    it('accepts click with ref', () => {
      expect(batch.validateStep({ action: 'click', ref: '@e1' }, 0)).toBeNull();
    });

    it('accepts click with selector', () => {
      expect(batch.validateStep({ action: 'click', selector: 'button' }, 0)).toBeNull();
    });

    it('flags fill without text (even when target is set)', () => {
      const err = batch.validateStep({ action: 'fill', selector: '#email' }, 2);
      expect(err).toMatch(/"text" must be a string/);
    });

    it('accepts fill with text=""', () => {
      // Empty string is a legitimate value (clear the input).
      expect(
        batch.validateStep({ action: 'fill', selector: '#email', text: '' }, 0)
      ).toBeNull();
    });

    it('flags assert without checks array', () => {
      const err = batch.validateStep({ action: 'assert' }, 5);
      expect(err).toMatch(/"checks" must be an array/);
    });

    it('flags assert with empty checks array', () => {
      expect(batch.validateStep(emptyAssertion, 0)).toContain('at least one assertion');
    });

    it('flags non-object steps', () => {
      const err = batch.validateStep(null, 0);
      expect(err).toMatch(/must be an object/);
    });

    it('validateAllSteps returns errors from EVERY bad step', () => {
      const steps = [
        { action: 'go', url: 'https://example.com' },
        { action: 'click' }, // missing target
        { action: 'unknown_op' }, // unknown action
        { action: 'fill', selector: '#x' }, // missing text
      ];
      const errors = batch.validateAllSteps(steps);
      expect(errors.length).toBe(3);
      expect(errors[0]).toContain('step 1');
      expect(errors[1]).toContain('step 2');
      expect(errors[2]).toContain('step 3');
    });

    it('validateAllSteps returns [] for an all-valid plan', () => {
      const steps = [
        { action: 'go', url: 'https://example.com' },
        { action: 'fill', selector: '#email', text: 'a@b.c' },
        { action: 'click', ref: '@e1' },
        { action: 'wait_url', pattern: '/dashboard' },
        { action: 'assert', checks: [{ kind: 'no_console_errors' }] },
      ];
      expect(batch.validateAllSteps(steps)).toEqual([]);
    });
  });
});
