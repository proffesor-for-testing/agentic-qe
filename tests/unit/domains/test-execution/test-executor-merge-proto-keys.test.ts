/**
 * CodeQL js/prototype-polluting-assignment (code-scanning alert 233): merging
 * per-run istanbul maps looked each file up in a plain `{}`. A file key of
 * `__proto__` or `constructor` read an inherited value (Object.prototype,
 * Object) instead of the file's own entry, and the merge then wrote into it.
 *
 * In production the key comes from fileCoverageKey, which always returns an
 * absolute path, so a report cannot produce these keys today. The merge is
 * now keyed by a prototype-less map, so it no longer depends on that
 * normalization: these tests replace it with the identity to reach the merge
 * with the raw keys.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/domains/coverage-analysis/collected-metrics.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/domains/coverage-analysis/collected-metrics.js')>()),
  fileCoverageKey: (filePath: string) => filePath,
}));

import { TestExecutorService } from '../../../../src/domains/test-execution/services/test-executor.js';

const ENTRY = {
  statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } },
  fnMap: {},
  branchMap: {},
  s: { 0: 1 },
  f: {},
  b: {},
};

/** Two separate runs that each report the same files, keyed as written. */
async function mergeRuns(keys: string[]) {
  const executor = new TestExecutorService({ memory: { set: vi.fn(), get: vi.fn() } as never }, { enableLLMAnalysis: false });
  const internals = executor as unknown as { executeTestFile(file: string): Promise<Record<string, unknown>> };
  // JSON.parse makes `__proto__` an own key, as it is in a parsed coverage-final.json.
  const raw = `{${keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify({ ...ENTRY, path: key })}`).join(',')}}`;
  internals.executeTestFile = vi.fn(async () => ({
    total: 1, passed: 1, failed: 0, skipped: 0, failedTests: [], rawCoverageMap: JSON.parse(raw),
  }));
  const result = await executor.execute({ testFiles: ['a.test.ts', 'b.test.ts'], framework: 'vitest' });
  if (!result.success) throw result.error;
  return result.value;
}

const INHERITED = ['statementMap', 'fnMap', 'branchMap', 's', 'f', 'b', 'path'];

afterEach(() => {
  for (const name of INHERITED) delete (Object.prototype as Record<string, unknown>)[name];
});

describe('sequential coverage merge with prototype-named file keys (CodeQL alert 233)', () => {
  it.each(['__proto__', 'constructor'])('merges a file keyed %j as its own entry', async (key) => {
    const value = await mergeRuns([key, '/project/src/a.ts']);

    expect(value.fileCoverages?.map((file) => file.path).sort()).toEqual(['/project/src/a.ts', key].sort());
    expect(value.coverage?.line).toBe(100);
  });

  it('leaves Object.prototype untouched', async () => {
    await mergeRuns(['__proto__', 'constructor', 'prototype']);

    expect(INHERITED.filter((name) => Object.prototype.hasOwnProperty.call(Object.prototype, name))).toEqual([]);
  });
});
