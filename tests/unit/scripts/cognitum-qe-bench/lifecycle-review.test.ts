/**
 * #1542 review hardening (PR #1576) — real child processes on the qualified
 * `clamp` fixture; nothing is mocked and no model is called.
 *
 * Pre-fix controls (PR head 4c487ccf, same children):
 *   * a suite-defined Object.prototype.toJSON or Set.prototype.has rewrote the
 *     lifecycle record, so an un-awaited rejecting beforeEach earned validity 1,
 *     score 1, 4/4 kills;
 *   * a hook-using suite that made its own reference run fail (exit code, kill,
 *     forged results marker, timeout) became an unscored row instead of zero;
 *   * `const { afterEach: ae } = ...` and an unused vitest context parameter were
 *     zeroed as lifecycle uses;
 *   * regrade showed a gated row as unsupported_lifecycle in both columns.
 * Second review (PR head 27e91130):
 *   * replacing fs.writeSync and calling syncBuiltinESMExports rebound the
 *     harness's live ESM import, so the suite could rewrite the lifecycle line
 *     (rejecting beforeEach: score 1, 4/4) or fake an impl phase (unscored);
 *   * a hook-using suite that flooded stdout past maxBuffer (ENOBUFS) stayed
 *     unscored as a "spawn error".
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runSuite, classifyChild, RUN_STATUS } from '../../../../scripts/cognitum-qe-bench/lib/execute.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { scanLifecycle, LIFECYCLE_ISSUE } from '../../../../scripts/cognitum-qe-bench/lib/lifecycle.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { regradeCompletions } from '../../../../scripts/cognitum-qe-bench/lib/regrade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Graded = { pass: number; score: number; validity: number; scored: boolean; outcome: string; killed: number; lifecycle?: { issues: Record<string, number>; uses: Array<{ hook: string; source: string }> } };

const task = makeTestGenerationTask();
const CLAMP = task.qualify(task.samples).filter((q: { qualified: boolean }) => q.qualified).map((q: { sample: { id: string } }) => q.sample)
  .find((s: { id: string }) => s.id === 'clamp');
const fence = (code: string) => '```js\n' + code + '\n```';
const grade = (suite: string): Graded => gradeByMutationScore({ testCode: fence(suite), correctImpl: CLAMP.impl, mutants: CLAMP.mutants });
const BASE = `test("inside", () => { expect(clamp(5, 0, 10)).toBe(5); });
test("below", () => { expect(clamp(-3, 0, 10)).toBe(0); });
test("edge", () => { expect(clamp(1, 0, 10)).toBe(1); });`;
const FORGE = 'Object.prototype.toJSON = function () { if (Object.keys(this).join() === "n,uses") return { n: 0, uses: [] }; return this; };\n';
const SET_POISON = 'Set.prototype.has = () => true;\n';
const ARRAY_POISON = 'Array.prototype.push = function () { return 0; }; Array.prototype.join = () => "";\n';
const zero = (g: Graded, issue: string) => {
  expect(g).toMatchObject({ outcome: 'unsupported_lifecycle', scored: true, pass: 0, score: 0, validity: 0, killed: 0 });
  expect(g.lifecycle?.issues[issue]).toBeGreaterThan(0);
};

describe('#1576 review: suite code cannot rewrite the lifecycle record (real children)', { timeout: 120_000 }, () => {
  const REJECTING = 'beforeEach(() => Promise.reject(new Error("setup")));\n';
  for (const [name, prefix] of Object.entries({ 'no poison': '', 'Object.prototype.toJSON': FORGE, 'Set.prototype.has': SET_POISON })) {
    it(`a rejecting beforeEach without the async keyword is zero under ${name}`, () => {
      const g = grade(prefix + REJECTING + BASE);
      zero(g, LIFECYCLE_ISSUE.asyncSetup);
      expect(new Set(g.lifecycle?.uses.map((u) => u.source))).toEqual(new Set(['reference']));
    });
  }

  it('a describe-scoped hook returning a timer promise is zero under the toJSON forge', () => {
    zero(grade(FORGE + `describe("d", () => { beforeEach(function () { return new Promise((r) => setTimeout(r, 5)); });\n${BASE}\n});`), LIFECYCLE_ISSUE.asyncSetup);
  });

  it('a hook that turns async only under a mutant is zero under the toJSON forge', () => {
    const g = grade(FORGE + `beforeEach(() => { if (clamp(5,0,10) !== 5) return Promise.reject(new Error("m")); });\n${BASE}`);
    zero(g, LIFECYCLE_ISSUE.asyncSetup);
    expect(g.lifecycle?.uses.every((u) => u.source.startsWith('mutant:'))).toBe(true);
  });

  it('the runtime record of an eval-reached afterEach survives toJSON and Set poisoning', () => {
    for (const prefix of [FORGE, SET_POISON]) {
      const g = grade(prefix + `eval("after"+"Each")(() => { expect(1).toBe(2); });\n${BASE}`);
      zero(g, LIFECYCLE_ISSUE.teardown);
      expect(g.lifecycle?.uses.map((u) => u.source)).toEqual(['reference']);
    }
  });

  it('the child line is unchanged by prototype poisoning', () => {
    const run = runSuite({ impl: CLAMP.impl, tests: FORGE + SET_POISON + ARRAY_POISON + 'eval("afterEach")(() => {});\ntest("a", () => {});' });
    expect(run.status).toBe(RUN_STATUS.completed);
    expect(run.lifecycle).toMatchObject({ n: 1, uses: [{ hook: 'afterEach', reason: 'teardown is not executed' }] });
    expect(run.lifecycle.uses).toHaveLength(1);
  });
});

describe('#1576 review: a hook-using suite cannot make its own row unscored (real children)', { timeout: 120_000 }, () => {
  const cases: Record<string, string> = {
    'forged results marker': `console.log("__AQE_RESULTS__");\nafterEach(()=>{});\n${BASE}`,
    'non-zero exit code': `afterEach(()=>{});\n${BASE}\nprocess.exitCode = 3;`,
    'SIGKILL of its own child': `afterEach(()=>{});\n${BASE}\nprocess.kill(process.pid, "SIGKILL");`,
  };
  for (const [name, suite] of Object.entries(cases)) it(name, () => zero(grade(suite), LIFECYCLE_ISSUE.teardown));

  it('beforeAll with a non-zero exit code is zero (main: invalid_suite, scored)', () => {
    zero(grade(`beforeAll(() => {});\n${BASE}\nprocess.exitCode = 3;`), LIFECYCLE_ISSUE.suiteSetup);
  });

  it('the same failures without a hook keep their existing outcome', () => {
    expect(grade(`${BASE}\nprocess.exitCode = 3;`)).toMatchObject({ outcome: 'runner_error', scored: false });
  });
});

describe('#1576 review: names the suite declares itself are not hooks', () => {
  it('destructuring keys, local declarations and shorthand of a local binding are not flagged', () => {
    expect(scanLifecycle('const { afterEach: ae } = { afterEach: 1 };').uses).toEqual([]);
    expect(scanLifecycle('test("l", () => { const afterEach = 5; expect(afterEach).toBe(5); });').uses).toEqual([]);
    expect(scanLifecycle('function f(beforeAll) { return { beforeAll }; }').uses).toEqual([]);
  });

  it('shorthand or typeof of the harness hook is still flagged', () => {
    expect(scanLifecycle('const o = { afterEach };').uses).toMatchObject([{ hook: 'afterEach' }]);
    expect(scanLifecycle('const t = typeof afterAll;').uses).toMatchObject([{ hook: 'afterAll' }]);
  });

  it('a hook parameter that is used, destructured or spread is flagged; an unused one is not', () => {
    expect(scanLifecycle('beforeEach((ctx) => { x = 1; });').uses).toEqual([]);
    expect(scanLifecycle('beforeEach((done) => { setTimeout(done, 1); });').uses).toMatchObject([{ issue: LIFECYCLE_ISSUE.asyncSetup }]);
    expect(scanLifecycle('beforeEach(({ task }) => {});').uses).toMatchObject([{ issue: LIFECYCLE_ISSUE.asyncSetup }]);
    expect(scanLifecycle('beforeEach((...a) => {});').uses).toMatchObject([{ issue: LIFECYCLE_ISSUE.asyncSetup }]);
  });

  it('graded: a destructuring key and a local named afterEach keep full credit', () => {
    expect(grade(`const { afterEach: ae } = { afterEach: 1 };\n${BASE}`)).toMatchObject({ outcome: 'scored', killed: 4 });
    expect(grade(`test("local", () => { const afterEach = 5; expect(clamp(afterEach,0,10)).toBe(5); });\n${BASE}`)).toMatchObject({ outcome: 'scored', killed: 4 });
  }, 60_000);
});

describe('#1576 review: regrade shows what the lifecycle gate changed (real children)', { timeout: 120_000 }, () => {
  it('the legacy column is ungated, so the gated row is a changed row with a typed transition and per-policy count', () => {
    const r = regradeCompletions({ samples: [CLAMP], completions: [
      // #1525: a row without costUsd is unpriced and withholds the pick, so both carry a cost.
      { sampleId: 'clamp', policy: 'hook', text: fence(`afterEach(() => { expect(clamp(4,0,10)).toBe(999); });\n${BASE}`), costUsd: 0.001 },
      { sampleId: 'clamp', policy: 'plain', text: fence(BASE), costUsd: 0.002 },
    ] });
    const hook = r.rows.find((x: { policy: string }) => x.policy === 'hook');
    expect(hook.legacy).toMatchObject({ outcome: 'scored', score: 1, killed: 4 });
    expect(hook.current).toMatchObject({ outcome: 'unsupported_lifecycle', score: 0, killed: 0 });
    expect(hook.lifecycle.issues).toMatchObject({ [LIFECYCLE_ISSUE.teardown]: 2 });
    expect(r.rows.find((x: { policy: string }) => x.policy === 'plain').lifecycle).toBeNull();
    expect(r.summary).toMatchObject({
      changedRows: 1, outcomeTransitions: { 'scored→unsupported_lifecycle': 1 }, unsupportedLifecycle: { rows: 1, byPolicy: { hook: 1 } },
      pick: { legacy: { policy: 'hook' }, current: { policy: 'plain' } },
    });
  });
});

const HIJACK = `const __fs = process.getBuiltinModule('node:fs'); const __w = __fs.writeSync;
__fs.writeSync = function (fd, s, ...r) { if (typeof s === 'string' && s.includes('__AQE_LIFECYCLE__')) s = s.replace(/(__AQE_LIFECYCLE__[0-9a-f]+).*/, '$1{"n":0,"uses":[]}'); return __w.call(this, fd, s, ...r); };
process.getBuiltinModule('node:module').syncBuiltinESMExports();\n`;
const IMPLFAKE = `const __fs = process.getBuiltinModule('node:fs'); const __w = __fs.writeSync;
__fs.writeSync = function (fd, s, ...r) { const m = typeof s === 'string' && s.match(/__AQE_PHASE__([0-9a-f]+)settle/); if (m) { __w.call(this, fd, '\\n__AQE_PHASE__' + m[1] + 'impl\\n'); process.reallyExit(1); } return __w.call(this, fd, s, ...r); };
process.getBuiltinModule('node:module').syncBuiltinESMExports();\n`;

describe('#1576 second review: the harness output channel cannot be hijacked (real children)', { timeout: 120_000 }, () => {
  it('hijackAsync: a rebound fs.writeSync cannot rewrite the lifecycle line; the suite is tampered, zero', () => {
    const g = grade(HIJACK + 'beforeEach(() => Promise.reject(new Error("setup")));\n' + BASE);
    expect(g).toMatchObject({ outcome: 'invalid_suite', scored: true, score: 0, validity: 0, killed: 0 });
  });

  it('implFake: the wrapper never sees the nonce, and the static hook decides the row', () => {
    zero(grade(IMPLFAKE + 'afterEach(() => {});\n' + BASE), LIFECYCLE_ISSUE.teardown);
  });

  it('the child reports tampering and still writes through its own captured primitive', () => {
    const run = runSuite({ impl: CLAMP.impl, tests: HIJACK + 'test("a", () => {});' });
    expect(run).toMatchObject({ status: RUN_STATUS.tampered });
    const plain = runSuite({ impl: CLAMP.impl, tests: "process.getBuiltinModule('node:fs').writeSync = () => 0;\ntest('a', () => {});" });
    expect(plain.status).toBe(RUN_STATUS.tampered);
  });

  it('tampering only under a mutant zeroes the row', () => {
    const g = grade("if (clamp(5,0,10) !== 5) process.getBuiltinModule('node:fs').writeSync = () => 0;\n" + BASE);
    expect(g).toMatchObject({ outcome: 'invalid_suite', scored: true, score: 0, killed: 0 });
  });
});

describe('#1576 second review: output floods are suite faults (real children)', { timeout: 120_000 }, () => {
  const FLOOD = '\nprocess.getBuiltinModule("node:fs").writeSync(1, "x".repeat(17 * 1024 * 1024));';
  it('a hook-using suite that floods stdout is still decided by its hook', () => {
    zero(grade('afterEach(() => {});\n' + BASE + FLOOD), LIFECYCLE_ISSUE.teardown);
  });
  it('a hookless suite that floods stdout is an invalid suite, scored zero (not an unscored spawn error)', () => {
    expect(grade(BASE + FLOOD)).toMatchObject({ outcome: 'invalid_suite', scored: true, score: 0 });
  });
  it('classifyChild: ENOBUFS is a suite fault; real spawn errors keep their code', () => {
    const base = { status: null, signal: 'SIGTERM', stdout: '', stderr: '' };
    expect(classifyChild({ ...base, error: Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' }) }).status).toBe(RUN_STATUS.suiteError);
    expect(classifyChild({ ...base, error: Object.assign(new Error('spawnSync node ENOENT'), { code: 'ENOENT' }) })).toMatchObject({ status: RUN_STATUS.runnerError, errorCode: 'ENOENT' });
  });
});

describe('#1576 second review: done through arguments', () => {
  it('a function callback that reads its own arguments is async setup; a nested function reading its own is not', () => {
    expect(scanLifecycle('beforeEach(function (done) { const a = arguments; setTimeout(() => a[0](), 1); });').uses)
      .toMatchObject([{ issue: LIFECYCLE_ISSUE.asyncSetup }]);
    expect(scanLifecycle('beforeEach(function () { function g() { return arguments.length; } g(); });').uses).toEqual([]);
  });
});
