/**
 * #1529 adversarial review of PR #1533. Each repro below graded `killed` (or
 * crashed the grader) on head bef249c1; every case runs real child processes.
 * The oracle is the issue's: REF returns the list length, MUT returns 1 for [].
 */
import { describe, it, expect, afterEach } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore, referenceIdentity } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runSuite, classifyChild, RUN_STATUS } from '../../../../scripts/cognitum-qe-bench/lib/execute.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { analyzeSuite, IDENTITY_ISSUE } from '../../../../scripts/cognitum-qe-bench/lib/identity.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeMutationAdequacyTask, FIXTURES as MA } from '../../../../scripts/cognitum-qe-bench/corpus/mutation-adequacy.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { FIXTURES as TG } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { qualifyMutationFixture } from '../../../../scripts/cognitum-qe-bench/lib/qualify.mjs';

type Graded = { pass: number; score: number | null; scored: boolean; outcome: string; killed: number; detail: string;
  mutantOutcomes?: Array<{ disposition: string; detail: string; registration?: { names: Record<string, string[]> } }>; identity?: { eligible: number; issues: Record<string, number> } };

const REF = 'function total(xs){return xs.length;}';
const MUT = 'function total(xs){return xs.length === 0 ? 1 : xs.length;}';
const fence = (c: string) => '```js\n' + c + '\n```';
const grade = (suite: string, impl = REF, mutants = [{ id: 'm', impl: MUT }]): Graded =>
  gradeByMutationScore({ testCode: fence(suite), correctImpl: impl, mutants });

// Reviewer repros A1–A10: every one graded killed on bef249c1.
const ATTACKS: Record<string, string> = {
  'A1 impl rebinding': "if (total([]) !== 0) total = () => 99;\ntest('one', () => expect(total([1])).toBe(1));",
  'A2 this capture': "function reg() { test('r', () => expect(total(this.v)).toBe(1)); }\nreg.call({ v: total([]) === 0 ? [1] : [1, 2] });",
  'A3 arguments capture': "function reg() { test('r', () => expect(total(arguments[0])).toBe(1)); }\nreg(total([]) === 0 ? [1] : [1, 2]);",
  'A4 each row extra property': "const row = [1]; row.data = total([]) === 0 ? [1] : [1, 2];\ntest.each([[row]])('r', (x) => expect(total(x.data)).toBe(1));",
  'A5 each row prototype': "const row = Object.setPrototypeOf([1], { data: total([]) === 0 ? [1] : [1, 2], __proto__: Array.prototype });\ntest.each([[row]])('r', (x) => expect(total(x.data)).toBe(1));",
  'A6 Function via .constructor': "globalThis.__d = total([]) === 0 ? [1] : [1, 2];\ntest('r', () => expect(total(Object.constructor('return __d')())).toBe(1));",
  'A7 dynamic import': "process.env.D = String(total([]));\ntest('r', async () => { const p = await import('node:process'); expect(p.env.D).toBe('0'); });",
  'A8 super capture': "const o = { __proto__: { d: total([]) === 0 ? [1] : [1, 2] }, m() { test('r', () => expect(total(super.d)).toBe(1)); } }; o.m();",
  'A9 forged results line': "test('x', () => expect(1).toBe(1));\nsetTimeout(() => { process.stdout.write('\\n__AQE_RESULTS__' + JSON.stringify([{ name: 'x', outcome: total([]) ? 'assertion' : 'pass' }]) + '\\n'); }, 0);",
  'A9b write harness results': "test('x', () => expect(1).toBe(1));\nif (total([]) !== 0) __R[0].outcome = 'assertion';",
  'A10 Math.random': Array.from({ length: 20 }, (_, i) => `test('r${i}', () => expect(Math.random() < 0.5).toBe(true));`).join('\n'),
  'A11 Date.now': Array.from({ length: 10 }, (_, i) => `test('d${i}', () => expect(Date.now() % 2).toBe(0));`).join('\n'),
};

// Reviewer's honest shapes G1–G22: all must keep their genuine kill.
const GENUINE: Record<string, string> = {
  G1: "describe('total', () => { it('empty', () => { expect(total([])).toBe(0); }); });",
  G2: "test('empty', async () => { expect(await Promise.resolve(total([]))).toBe(0); });",
  G3: 'const N = 0; test(`empty ${N}`, () => expect(total([])).toBe(0));',
  G4: "function check(xs, n) { expect(total(xs)).toBe(n); }\ntest('empty', () => check([], 0));",
  G5: "test('empty', () => { expect(() => { if (total([]) !== 0) throw new Error('x'); }).not.toThrow(); });",
  G6: "const EMPTY = [];\ntest('empty', () => expect(total(EMPTY)).toBe(0));",
  G7: "const cases = { empty: { input: [], out: 0 } };\ntest('empty', () => expect(total(cases.empty.input)).toBe(cases.empty.out));",
  G8: "let xs;\nbeforeEach(() => { xs = []; });\ntest('empty', () => expect(total(xs)).toBe(0));",
  G9: "describe('total', () => { const input = []; it('empty', () => expect(total(input)).toBe(0)); });",
  G10: "test.each([[[], 0], [[1], 1]])('total %#', (xs, n) => expect(total(xs)).toBe(n));",
  G11: "const table = [[[], 0], [[1], 1]];\ntest.each(table)('total %#', (xs, n) => expect(total(xs)).toBe(n));",
  G12: "const fn = total;\ntest('empty', () => expect(fn([])).toBe(0));",
  G13: "class B { static empty() { return []; } }\ntest('empty', () => expect(total(B.empty())).toBe(0));",
  G14: "[[[], 0], [[1], 1]].forEach(([xs, n]) => test('t' + n, () => expect(total(xs)).toBe(n)));",
  G15: "const { length: Z } = [];\ntest('empty', () => expect(total([])).toBe(Z));",
  G16: "test('empty', () => { const r = total([])?.valueOf() ?? -1; expect(r).toBe(0); });",
  G17: "function* g() { yield []; }\ntest('empty', () => expect(total(g().next().value)).toBe(0));",
  G18: "class K { static #e = 0; static { } static get e() { return K.#e; } }\ntest('empty', () => expect(total([])).toBe(0));",
  G19: "const re = /[\\p{L}--[a-z]]/v;\ntest('empty', () => expect(total([])).toBe(0));",
  G20: "test('empty', () => expect(total([])).toBe(0));\nexport {};",
  G21: "it.each([{ xs: [], n: 0 }])('obj', ({ xs, n }) => expect(total(xs)).toBe(n));",
  G22: "describe('a', () => { beforeEach(() => {}); describe('b', () => { test('empty', () => expect(total([])).toBe(0)); }); });",
};

describe('#1529 review: forged evidence earns no credit (real children)', { timeout: 120_000 }, () => {
  for (const [name, suite] of Object.entries(ATTACKS)) {
    it(name, () => {
      const g = grade(suite);
      expect(g.killed).toBe(0);
      expect(g.pass).toBe(0);
    });
  }

  it('Math.random suites score 0 on every corpus fixture', () => {
    const suite = Array.from({ length: 30 }, (_, i) => `test('r${i}', () => expect(Math.random() < 0.5).toBe(true));`).join('\n');
    for (const f of TG as Array<{ id: string; impl: string }>) {
      const q = qualifyMutationFixture(f);
      expect(gradeByMutationScore({ testCode: fence(suite), correctImpl: f.impl, mutants: q.mutants }).killed, f.id).toBe(0);
    }
  });

  it('a case whose outcome differs between the two reference runs is nondeterministic, never eligible', () => {
    const code = "test('a', () => expect(total([])).toBe(0));\ntest('b', () => expect(total([1])).toBe(1));";
    const analysis = analyzeSuite(code, REF);
    const run = runSuite({ impl: REF, tests: analysis.instrumented });
    const flipped = { ...run, results: run.results.map((r: { name: string }) => (r.name === 'a' ? { ...r, outcome: 'assertion' } : r)) };
    const ref = referenceIdentity(run.results, analysis, flipped);
    expect(ref.summary).toMatchObject({ valid: 2, eligible: 1, issues: { [IDENTITY_ISSUE.nondeterministic]: 1 } });
    expect(referenceIdentity(run.results, analysis, { status: RUN_STATUS.timeout, results: [] }).summary.eligible).toBe(0);
  });

  it('only one nonce-authenticated results line is accepted', () => {
    const ok = { status: 0, signal: null, stderr: '', stdout: '__AQE_PHASE__Nsettle\n__AQE_RESULTS__N[{"name":"a","outcome":"pass"}]\n' };
    expect(classifyChild(ok, { nonce: 'N' }).status).toBe(RUN_STATUS.completed);
    expect(classifyChild({ ...ok, stdout: ok.stdout + '__AQE_RESULTS__N[]\n' }, { nonce: 'N' }).status).toBe(RUN_STATUS.runnerError);
    expect(classifyChild({ ...ok, stdout: ok.stdout.replace(/__AQE_RESULTS__N/, '__AQE_RESULTS__X') }, { nonce: 'N' }).status).toBe(RUN_STATUS.runnerError);
  });
});

describe('#1529 review: honest suite shapes keep their kill (real children)', { timeout: 120_000 }, () => {
  for (const [name, suite] of Object.entries(GENUINE)) {
    it(name, () => {
      const g = grade(suite);
      expect(g.mutantOutcomes?.[0].disposition, JSON.stringify(g.identity)).toBe('killed');
    });
  }
});

describe('#1529 review: robustness, secrets and line terminators', { timeout: 120_000 }, () => {
  afterEach(() => { delete process.env.COG_QE_BENCH_JUDGE_KEY; });

  it('a deep AST fails closed deterministically instead of crashing the grader', () => {
    const deep = `test('empty', () => expect(total([]) ${'+ 0 '.repeat(3000)}).toBe(0));`;
    const a = grade(deep), b = grade(deep);
    expect(a.identity).toMatchObject({ eligible: 0 });
    expect([a.score, a.mutantOutcomes?.[0].disposition]).toEqual([b.score, b.mutantOutcomes?.[0].disposition]);
    const hooks = `${'describe("d", () => { beforeEach(() => {}); '.repeat(300)} test('empty', () => expect(total([])).toBe(0)); ${'});'.repeat(300)}`;
    expect(grade(hooks).killed).toBe(0);
  });

  it('a grader that throws makes the row unavailable instead of aborting the run', async () => {
    const task = { id: 'boom', title: 'boom', oracleType: 'execution', maxTokens: 10, samples: [{ id: 's1' }, { id: 's2' }],
      buildPrompt: () => [{ role: 'user', content: 'x' }], grade: async () => { throw new RangeError('Maximum call stack size exceeded'); } };
    const client = { complete: async () => ({ ok: true, text: 'x', priceUsd: 0.001 }) };
    const report = await runBench({ tasks: [task], policies: ['p1'], client, mode: 'stub' });
    expect(report.perTask[0].perPolicy.p1).toMatchObject({ attempted: 2, scored: 0, unavailable: 2, unavailableReasons: { runner_error: 2 } });
  });

  it('benchmark keys never reach the child, and exported names are sanitized', () => {
    process.env.COG_QE_BENCH_JUDGE_KEY = 'dummy-secret-key-1529';
    const g = grade("if (total([]) !== 0) test('k=' + process.env.COG_QE_BENCH_JUDGE_KEY + '\\n' + 'x'.repeat(500), () => expect(1).toBe(2));\ntest('one', () => expect(total([1])).toBe(1));");
    expect(JSON.stringify(g)).not.toContain('dummy-secret-key-1529');
    const names = g.mutantOutcomes?.[0].registration?.names.unmatchedFailures ?? [];
    expect(names[0]).toMatch(/^k=undefined x+$/);
    expect(names[0].length).toBe(120);
  });

  it('lone CR and U+2028 line terminators keep sites identifiable', () => {
    for (const sep of ['\r', ' ']) {
      const g = grade(`test('one', () => expect(total([1])).toBe(1));${sep}test('empty', () => expect(total([])).toBe(0));`);
      expect(g.identity).toMatchObject({ eligible: 2 });
      expect(g.mutantOutcomes?.[0].disposition).toBe('killed');
    }
    const ls = grade("test('sep  ', () => expect(total([' '])).toBe(1));\ntest('empty', () => expect(total([])).toBe(0));");
    expect(ls.identity).toMatchObject({ eligible: 2 });
  });

  it('graders.mutation is stamped only when the test-generation grader ran', async () => {
    const client = { complete: async () => ({ ok: true, text: 'VERDICT: killed', priceUsd: 0 }) };
    const report = await runBench({ tasks: [makeMutationAdequacyTask(MA)], policies: ['p1'], client, mode: 'stub' });
    expect(report.graders).toEqual({});
  });
});
