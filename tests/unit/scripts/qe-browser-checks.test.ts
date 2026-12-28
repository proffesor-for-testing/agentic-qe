/**
 * qe-browser: lib/checks.js — the one assertion validator shared by
 * assert.js (runCheck) and batch.js (pre-validation). Issue #1625.
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const skillDir = (root: string) => join(__dirname, '../../..', root, 'skills/qe-browser');
const checks = require(join(skillDir('.claude'), 'scripts/lib/checks.js'));
const assertModule = require(join(skillDir('.claude'), 'scripts/assert.js'));

// Every JSON example in the shipped reference, one per documented kind.
const referenceExamples: Array<Record<string, unknown>> = [
  ...readFileSync(join(skillDir('.claude'), 'references/assertion-kinds.md'), 'utf8')
    .matchAll(/```json\n(\{[^`]*\})\n```/g),
].map((m) => JSON.parse(m[1]));

describe('qe-browser check validator', () => {
  it('has one documented example per supported kind', () => {
    const kinds = referenceExamples.map((c) => c.kind).sort();
    expect(kinds).toEqual([...checks.CHECK_KINDS].sort());
    expect(kinds).toHaveLength(16);
  });

  it.each(referenceExamples.map((c) => [c.kind, c]))('accepts the documented %s example', (_kind, check) => {
    expect(checks.validateCheck(check)).toBeNull();
  });

  it('is the kind list assert.js exports', () => {
    expect(assertModule.CHECK_KINDS).toBe(checks.CHECK_KINDS);
  });

  it.each([
    [null, 'check must be an object'],
    ['url_contains', 'check must be an object'],
    [[{ kind: 'url_contains', text: 'x' }], 'check must be an object'],
    [{}, 'unknown check kind: undefined'],
    [{ kind: 'bogus' }, 'unknown check kind: bogus'],
    [{ kind: 'url_contains' }, 'url_contains: missing "text"'],
    [{ kind: 'url_contains', text: 5 }, 'url_contains: "text" must be a string'],
    [{ kind: 'selector_visible', selector: '' }, 'selector_visible: "selector" must be a non-empty string'],
    [{ kind: 'value_equals', selector: '#e' }, 'value_equals: missing "value"'],
    [{ kind: 'attribute_equals', selector: '#e', value: 'x' }, 'attribute_equals: missing "attribute"'],
    [{ kind: 'response_status', url: '/api' }, 'response_status: missing "status"'],
    [{ kind: 'response_status', url: '/api', status: 'ok' }, 'response_status: "status" must be a finite number'],
    [{ kind: 'element_count', selector: '.r', count: null }, 'element_count: "count" must be a finite number'],
    [{ kind: 'element_count', selector: '.r', count: 1, op: '!=' }, 'element_count: "op" must be one of ==, >=, <=, >, <'],
    [{ kind: 'title_matches' }, 'title_matches: missing "pattern"'],
  ])('rejects %j', (check, reason) => {
    expect(checks.validateCheck(check)).toBe(reason);
  });

  it.each([
    { kind: 'url_contains', text: '' },
    { kind: 'value_equals', selector: '#e', value: '' },
    { kind: 'attribute_equals', selector: '#e', attribute: 'disabled', value: null },
    { kind: 'element_count', selector: '.r', count: 0 },
    { kind: 'element_count', selector: '.r', count: '3', op: '>=' },
    { kind: 'response_status', url: '', status: '200' },
  ])('accepts falsy or numeric-string values %j', (check) => {
    expect(checks.validateCheck(check)).toBeNull();
  });

  it('reports every bad element with its index', () => {
    const list = [{ kind: 'no_console_errors' }, null, { kind: 'bogus' }];
    expect(checks.validateCheckList(list, 'not an array')).toBe(
      'checks[1]: check must be an object; checks[2]: unknown check kind: bogus'
    );
  });

  it('checks only the list shape when elements=false', () => {
    expect(checks.validateCheckList([null], 'x', { elements: false })).toBeNull();
    expect(checks.validateCheckList([], 'x', { elements: false })).toContain('at least one assertion');
    expect(checks.validateCheckList({}, 'x', { elements: false })).toBe('x');
  });

  it('runCheck rejects a missing required field without touching vibium', () => {
    // No vibium stub is installed: reaching the engine would yield an
    // eval error in `actual`, not this validation message.
    expect(assertModule.runCheck({ kind: 'value_equals', selector: '#e' })).toEqual({
      kind: 'value_equals',
      passed: false,
      message: 'value_equals: missing "value"',
    });
  });

  it('ships an identical copy under assets/', () => {
    for (const file of ['scripts/lib/checks.js', 'scripts/lib/vibium.js', 'scripts/assert.js', 'scripts/batch.js']) {
      expect(readFileSync(join(skillDir('assets'), file), 'utf8')).toBe(
        readFileSync(join(skillDir('.claude'), file), 'utf8')
      );
    }
  });
});
