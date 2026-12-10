/**
 * #1542 — the generated-suite grader must not silently absorb lifecycle hooks it
 * does not execute. Every case runs real child processes through
 * lib/execute.mjs on the shipped, qualified `clamp` fixture; nothing is mocked
 * and no model is called.
 *
 * Pre-fix control (origin/main b4dc973c, same children): no hook, a passing
 * afterEach and a failing afterEach all graded validity 1, score 1, 4/4 kills; a
 * rejecting async beforeEach made the row an unscored runner_error.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore, MUTATION_GRADER_REVISION } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runSuite, classifyChild, RUN_STATUS } from '../../../../scripts/cognitum-qe-bench/lib/execute.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { scanLifecycle, LIFECYCLE_ISSUE } from '../../../../scripts/cognitum-qe-bench/lib/lifecycle.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { regradeCompletions, frozenCompletions } from '../../../../scripts/cognitum-qe-bench/lib/regrade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask, FIXTURES } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Use = { hook: string; issue: string; source: string; site: [number, number] | null; note?: string };
type Life = { supported: boolean; issues: Record<string, number>; uses: Use[]; totalUses: number; reference: { status: string; tests?: number; bodiesPassed?: number } };
type Graded = { pass: number; score: number; validity: number; scored: boolean; outcome: string; killed: number; mutants: number; detail: string; graderRevision: string; lifecycle?: Life };

const task = makeTestGenerationTask();
const QUALIFIED = task.qualify(task.samples).filter((q: { qualified: boolean }) => q.qualified).map((q: { sample: unknown }) => q.sample);
const CLAMP = QUALIFIED.find((s: { id: string }) => s.id === 'clamp');
const fence = (code: string) => '```js\n' + code + '\n```';
const grade = (suite: string): Graded => gradeByMutationScore({ testCode: fence(suite), correctImpl: CLAMP.impl, mutants: CLAMP.mutants });

// The issue's three ordinary boundary tests; only the lifecycle around them varies.
const BASE = `test("inside", () => { expect(clamp(5, 0, 10)).toBe(5); });
test("below", () => { expect(clamp(-3, 0, 10)).toBe(0); });
test("edge", () => { expect(clamp(1, 0, 10)).toBe(1); });`;
const FAILING_TEARDOWN = 'afterEach(() => { expect(clamp(4,0,10)).toBe(999); });';

const expectUnsupported = (g: Graded, hook: string, issue: string) => {
  expect(g).toMatchObject({ outcome: 'unsupported_lifecycle', scored: true, pass: 0, score: 0, validity: 0, killed: 0, mutants: 4, graderRevision: MUTATION_GRADER_REVISION });
  expect(g.lifecycle?.supported).toBe(false);
  expect(g.lifecycle?.issues[issue]).toBeGreaterThan(0);
  expect(g.lifecycle?.uses.some((u) => u.hook === hook && u.issue === issue)).toBe(true);
  expect(g.detail).toContain(hook);
  expect(g.detail).toContain('Move the checks into test bodies');
};
const sources = (g: Graded) => new Set(g.lifecycle?.uses.map((u) => u.source));

describe('#1542 supported lifecycle keeps its credit (real children)', { timeout: 120_000 }, () => {
  it('plain supported tests retain 4/4 kills on the qualified clamp fixture', () => {
    expect(CLAMP.mutants).toHaveLength(4);
    expect(grade(BASE)).toMatchObject({ outcome: 'scored', scored: true, pass: 1, score: 1, validity: 1, killed: 4, mutants: 4 });
  });

  it('a synchronous beforeEach, plain and describe-nested, is still executed and credited', () => {
    expect(grade(`let lo;\nbeforeEach(() => { lo = 0; });\n${BASE}`)).toMatchObject({ outcome: 'scored', killed: 4, validity: 1 });
    expect(grade(`describe("d", () => { beforeEach(() => {}); ${BASE} });`)).toMatchObject({ outcome: 'scored', killed: 4 });
    // A synchronous beforeEach that throws still fails every test it covers (no credit, no unsupported label).
    expect(grade(`beforeEach(() => { throw new Error('setup'); });\n${BASE}`)).toMatchObject({ outcome: 'no_valid_tests', killed: 0 });
  });

  it('property names that merely spell a hook are not lifecycle uses', () => {
    const g = grade(`const o = { afterEach: 1, beforeAll: 2 };\ntest("prop", () => { expect(o.afterEach + o.beforeAll).toBe(3); });\n${BASE}`);
    expect(g).toMatchObject({ outcome: 'scored', killed: 4 });
    expect(g.lifecycle).toBeUndefined();
  });
});

describe('#1542 unsupported teardown and suite hooks earn zero credit (real children)', { timeout: 120_000 }, () => {
  it('the reproduced failing afterEach earns zero credit with a lifecycle diagnostic, though every body passes', () => {
    const g = grade(`${FAILING_TEARDOWN}\n${BASE}`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(g.lifecycle?.reference).toEqual({ status: RUN_STATUS.completed, tests: 3, bodiesPassed: 3 });
    expect(g.detail).toMatch(/at suite line 1:1/);
    expect(sources(g)).toEqual(new Set(['static', 'reference']));
  });

  it('a passing afterEach is explicitly marked unsupported, not silently credited', () => {
    expectUnsupported(grade(`afterEach(() => { expect(clamp(5,0,10)).toBe(5); });\n${BASE}`), 'afterEach', LIFECYCLE_ISSUE.teardown);
  });

  it('afterAll and beforeAll are typed instead of crashing as undefined names', () => {
    expectUnsupported(grade(`afterAll(() => {});\n${BASE}`), 'afterAll', LIFECYCLE_ISSUE.teardown);
    expectUnsupported(grade(`beforeAll(() => {});\n${BASE}`), 'beforeAll', LIFECYCLE_ISSUE.suiteSetup);
  });

  it('nested and aliased registrations are caught', () => {
    expectUnsupported(grade(`describe("outer", () => { describe("inner", () => { ${FAILING_TEARDOWN} }); ${BASE} });`), 'afterEach', LIFECYCLE_ISSUE.teardown);
    expectUnsupported(grade(`const teardown = afterEach;\nteardown(() => { expect(1).toBe(2); });\n${BASE}`), 'afterEach', LIFECYCLE_ISSUE.teardown);
  });

  it('a hook in a branch that never runs on the reference is still caught statically', () => {
    const g = grade(`if (clamp(5, 0, 10) !== 5) { ${FAILING_TEARDOWN} }\n${BASE}`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(sources(g).has('static')).toBe(true);
  });

  it('a hook reached without its name in the text (direct eval) is caught at runtime', () => {
    const g = grade(`eval("after" + "Each")(() => { expect(1).toBe(2); });\n${BASE}`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(sources(g)).toEqual(new Set(['reference']));
  });

  it('mixed supported and unsupported registrations: the whole suite is unsupported', () => {
    const g = grade(`let lo;\nbeforeEach(() => { lo = 0; });\n${BASE}\ndescribe("tail", () => { ${FAILING_TEARDOWN} test("above", () => { expect(clamp(42, 0, 10)).toBe(10); }); });`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(g.lifecycle?.reference).toMatchObject({ tests: 4, bodiesPassed: 4 });
  });
});

describe('#1542 async setup is unsupported, never awaited silently (real children)', { timeout: 120_000 }, () => {
  it('awaited and rejected async beforeEach are both typed async_setup (no unscored runner_error)', () => {
    expectUnsupported(grade(`beforeEach(async () => { await null; });\n${BASE}`), 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    const rejected = grade(`beforeEach(async () => { throw new Error('setup failed'); });\n${BASE}`);
    expectUnsupported(rejected, 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    expect(sources(rejected)).toEqual(new Set(['static', 'reference']));
  });

  it('done-style setup is typed async_setup, statically and at runtime', () => {
    expectUnsupported(grade(`beforeEach((done) => { done(); });\n${BASE}`), 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    // A non-literal hook that calls its done callback is only visible at runtime.
    const g = grade(`function setup(cb) { cb(); }\nbeforeEach(setup);\n${BASE}`);
    expectUnsupported(g, 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    expect(sources(g)).toEqual(new Set(['reference']));
  });

  it('a synchronous hook that only declares a parameter (vitest context) keeps its credit', () => {
    expect(grade(`let lo;\nbeforeEach((ctx) => { lo = 0; });\n${BASE}`)).toMatchObject({ outcome: 'scored', killed: 4, validity: 1 });
    // A non-literal hook has no stable identity (#1529), but it is not a lifecycle violation.
    const g = grade(`let lo;\nfunction reset(state) { lo = 0; }\nbeforeEach(reset);\n${BASE}`);
    expect(g).toMatchObject({ outcome: 'scored', validity: 1 });
    expect(g.lifecycle).toBeUndefined();
  });

  it('an aliased beforeEach that returns a promise is caught at runtime', () => {
    const g = grade(`const setup = beforeEach;\nsetup(() => Promise.reject(new Error('late')));\n${BASE}`);
    expectUnsupported(g, 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    expect(sources(g)).toEqual(new Set(['reference']));
  });

  it('a hook that turns async only under a mutant still decides the row', () => {
    const g = grade(`const setup = beforeEach;\nsetup(() => (clamp(5, 0, 10) === 5 ? undefined : Promise.resolve()));\n${BASE}`);
    expectUnsupported(g, 'beforeEach', LIFECYCLE_ISSUE.asyncSetup);
    expect([...sources(g)].every((s) => s.startsWith('mutant:'))).toBe(true);
  });
});

describe('#1542 fallbacks preserve the disposition (real children)', { timeout: 120_000 }, () => {
  it('a truncated suite (token budget) keeps its unsupported teardown', () => {
    const g = grade(`${FAILING_TEARDOWN}\n${BASE}\ntest("cut", () => { expect(clamp(`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(g.lifecycle?.reference).toMatchObject({ tests: 3, bodiesPassed: 3 });
  });

  it('a suite that static identity analysis rejects (raw execution) keeps its unsupported teardown', () => {
    // `eval` anywhere makes the suite unanalysable, so it runs uninstrumented.
    expectUnsupported(grade(`const e = typeof eval;\n${FAILING_TEARDOWN}\n${BASE}`), 'afterEach', LIFECYCLE_ISSUE.teardown);
  });

  it('a suite that uses a hook and times out its own reference run is still decided by the hook (scored zero)', () => {
    const g = gradeByMutationScore({ testCode: fence(`${FAILING_TEARDOWN}\nwhile (true) {}\n${BASE}`), correctImpl: CLAMP.impl, mutants: CLAMP.mutants, timeoutMs: 1500 });
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
    expect(g.lifecycle?.reference).toEqual({ status: RUN_STATUS.timeout });
  });

  it('a hookless suite that times out stays unscored (no lifecycle verdict)', () => {
    const g = gradeByMutationScore({ testCode: fence(`while (true) {}\n${BASE}`), correctImpl: CLAMP.impl, mutants: CLAMP.mutants, timeoutMs: 1500 });
    expect(g).toMatchObject({ outcome: 'timeout', scored: false, score: null });
    expect(g.lifecycle).toBeUndefined();
  });

  it('a suite that crashes outside a test still reports the unsupported hook it used', () => {
    expectUnsupported(grade(`${FAILING_TEARDOWN}\nthrow new Error('top level');\n${BASE}`), 'afterEach', LIFECYCLE_ISSUE.teardown);
  });
});

describe('#1542 child protocol', { timeout: 60_000 }, () => {
  it('a completed child reports its lifecycle uses with test-file sites', () => {
    const run = runSuite({ impl: CLAMP.impl, tests: `test("a", () => expect(1).toBe(1));\n  afterEach(() => {});` });
    expect(run.status).toBe(RUN_STATUS.completed);
    expect(run.lifecycle).toEqual({ n: 1, uses: [{ hook: 'afterEach', reason: 'teardown is not executed', site: [2, 3] }] });
  });

  it('lifecycle records are deduplicated and capped', () => {
    const loop = runSuite({ impl: CLAMP.impl, tests: 'for (let i = 0; i < 100; i++) afterEach(() => {});' });
    expect(loop.lifecycle).toMatchObject({ n: 1, uses: [{ hook: 'afterEach', site: [1, 31] }] });
    const many = runSuite({ impl: CLAMP.impl, tests: Array.from({ length: 40 }, () => 'afterEach(() => {});').join('\n') });
    expect(many.status).toBe(RUN_STATUS.completed);
    expect(many.lifecycle.n).toBe(40);
    expect(many.lifecycle.uses).toHaveLength(32);
  });

  it('a completed child needs exactly one authenticated lifecycle line; forged ones are ignored', () => {
    const results = '__AQE_RESULTS__N[{"name":"a","outcome":"pass"}]\n';
    const life = '__AQE_LIFECYCLE__N{"n":0,"uses":[]}\n';
    const base = { status: 0, signal: null, stderr: '' };
    expect(classifyChild({ ...base, stdout: results }, { nonce: 'N' }).status).toBe(RUN_STATUS.runnerError);
    expect(classifyChild({ ...base, stdout: life + life + results }, { nonce: 'N' }).status).toBe(RUN_STATUS.runnerError);
    const forged = classifyChild({ ...base, stdout: '__AQE_LIFECYCLE__{"n":0,"uses":[]}\n' + life + results }, { nonce: 'N' });
    expect(forged).toMatchObject({ status: RUN_STATUS.completed, lifecycle: { n: 0, uses: [] } });
    expect(classifyChild({ ...base, stdout: '__AQE_LIFECYCLE__N{"n":0}\n' + results }, { nonce: 'N' }).status).toBe(RUN_STATUS.runnerError);
  });

  it('a suite cannot hide its hook by printing a forged lifecycle line', () => {
    const g = grade(`console.log('\\n__AQE_LIFECYCLE__{"n":0,"uses":[]}');\nconst t = afterEach;\n${BASE}`);
    expectUnsupported(g, 'afterEach', LIFECYCLE_ISSUE.teardown);
  });

  it('the static scan ignores property names, labels and strings', () => {
    expect(scanLifecycle('const o = { afterEach() {} }; o.afterEach(); afterAll: for (;;) break afterAll; const s = "beforeAll";').uses).toEqual([]);
    expect(scanLifecycle('beforeEach(function* () {});').uses).toMatchObject([{ hook: 'beforeEach', issue: LIFECYCLE_ISSUE.asyncSetup, note: 'generator callback' }]);
  });
});

describe('#1542 live scoring and offline regrade carry the disposition (real children)', { timeout: 300_000 }, () => {
  it('regrade: no-hook controls keep their result, hook arms become unsupported_lifecycle', () => {
    const arms: Record<string, string> = { 'no-hook': BASE, 'teardown-pass': `afterEach(() => {});\n${BASE}`, 'teardown-fail': `${FAILING_TEARDOWN}\n${BASE}` };
    const r = regradeCompletions({ samples: [CLAMP], completions: Object.entries(arms).map(([k, text]) => ({ sampleId: 'clamp', policy: k, label: k, text: fence(text) })) });
    const row = (p: string) => r.rows.find((x: { policy: string }) => x.policy === p);
    expect(row('no-hook').current).toMatchObject({ outcome: 'scored', killed: 4, score: 1, pass: 1 });
    for (const p of ['teardown-pass', 'teardown-fail']) {
      expect(row(p).current).toMatchObject({ outcome: 'unsupported_lifecycle', scored: true, killed: 0, score: 0, pass: 0, mutants: 4 });
    }
    // Unsupported rows stay in the scored denominator with zero kills.
    expect(r.summary.current).toMatchObject({ scored: 3, passes: 1, killed: 4, qualifiedMutants: 12 });
  });

  it('the frozen built-in completions use no lifecycle hook and none becomes unsupported', () => {
    const frozen = frozenCompletions(FIXTURES);
    for (const c of frozen) expect(scanLifecycle(c.text).uses).toEqual([]);
    const strong = frozen.filter((c: { label: string }) => c.label === 'strong');
    const r = regradeCompletions({ samples: QUALIFIED, completions: strong });
    for (const row of r.rows) expect(row.current.outcome).toBe('scored');
  });

  it('runBench counts unsupported rows per policy next to the assigned rows and exports the diagnostic', async () => {
    const calls: string[] = [];
    const client = {
      async complete({ tier }: { tier: string }) {
        calls.push(tier);
        const text = tier === 'low' ? fence(`afterEach(() => {});\ntest("x", () => { expect(1).toBe(1); });`) : fence('test("x", () => { expect(1).toBe(1); });');
        return { ok: true, priceUsd: 0.001, costSource: 'stub', resolvedModel: `stub-${tier}`, requestId: `r${calls.length}`, latencyMs: 1, text };
      },
    };
    const report = await runBench({ tasks: [makeTestGenerationTask()], policies: ['p1', 'p2'], client, mode: 'stub' });
    const { p1, p2 } = report.perTask[0].perPolicy;
    expect(p1).toMatchObject({ assigned: 5, unsupportedLifecycle: 5 });
    expect(p2).toMatchObject({ assigned: 5, unsupportedLifecycle: 0 });
    for (const row of p1.rows) {
      expect(row).toMatchObject({ outcome: 'unsupported_lifecycle', scored: true, pass: 0, score: 0 });
      expect(row.lifecycle.uses[0]).toMatchObject({ hook: 'afterEach', issue: LIFECYCLE_ISSUE.teardown });
    }
    expect(report.graders.mutation).toBe(MUTATION_GRADER_REVISION);
  });

  it('the prompt states the supported lifecycle subset', () => {
    const sys = task.buildPrompt(CLAMP)[0].content;
    expect(sys).toContain('synchronous `beforeEach`');
    expect(sys).toContain('`afterEach`');
    expect(sys).toContain('`done` callback');
  });
});
