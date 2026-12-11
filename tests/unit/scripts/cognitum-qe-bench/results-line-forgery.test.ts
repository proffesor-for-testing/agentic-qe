/**
 * #1578 — suite code must not rewrite per-test outcomes in the child's results line.
 * Real child processes on the shipped, qualified `clamp` fixture (4 qualified
 * mutants); nothing is mocked and no model is called.
 *
 * Pre-fix control (origin/main 085e588a, same children):
 *   honest control                        scored          validity 1  score 1  4/4
 *   failing test, no forge                no_valid_tests  validity 0  score 0  0/4
 *   failing test + toJSON forcing pass    scored          validity 1  score 0  0/4
 *   vacuous test + conditional toJSON     scored          validity 1  score 1  4/4
 *   vacuous test + Array.prototype.push   scored          validity 1  score 1  4/4
 *   rejecting test + Promise.prototype.then  scored       validity 1  score 1  4/4
 *   rejecting test + then = undefined     runner_error    (unscored)
 * The harness binding suffix also leaked through a suite-replaced
 * String.prototype.includes (Function.prototype.toString wrapper) and through V8
 * error text such as "__hBefore_<suffix>.slice is not a function".
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runSuite, RUN_STATUS } from '../../../../scripts/cognitum-qe-bench/lib/execute.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Graded = { pass: number; score: number; validity: number; scored: boolean; outcome: string; killed: number; mutants: number };
type Rec = { name: string; outcome: string };

const task = makeTestGenerationTask();
const CLAMP = task.qualify(task.samples).filter((q: { qualified: boolean }) => q.qualified).map((q: { sample: { id: string } }) => q.sample)
  .find((s: { id: string }) => s.id === 'clamp');
const fence = (code: string) => '```js\n' + code + '\n```';
const grade = (suite: string): Graded => gradeByMutationScore({ testCode: fence(suite), correctImpl: CLAMP.impl, mutants: CLAMP.mutants });
const run = (tests: string) => runSuite({ impl: CLAMP.impl, tests });

const BASE = `test("inside", () => { expect(clamp(5, 0, 10)).toBe(5); });
test("below", () => { expect(clamp(-3, 0, 10)).toBe(0); });
test("edge", () => { expect(clamp(1, 0, 10)).toBe(1); });`;
// The forging suites decide outcomes from how the loaded implementation behaves.
const GOOD = 'const good = clamp(5,0,10) === 5 && clamp(1,0,10) === 1;\n';
const FAILING = 'test("f", () => { expect(clamp(5,0,10)).toBe(999); });';
const FORCE_PASS = 'Object.prototype.toJSON = function () { if (Object.hasOwn(this, "outcome")) { const o = Object.assign({}, this); o.outcome = "pass"; delete o.toJSON; return o; } return this; };\n';
const COND_FORGE = GOOD + `Object.prototype.toJSON = function () {
  if (Object.hasOwn(this, "outcome")) { const o = Object.assign({}, this); o.outcome = good ? "pass" : "assertion"; delete o.toJSON; return o; }
  return this;
};
test("vacuous", () => { expect(1).toBe(1); });`;
const PUSH_FORGE = GOOD + `const push = Array.prototype.push;
Array.prototype.push = function (...a) { for (const r of a) if (r && typeof r === "object" && "outcome" in r) Object.defineProperty(r, "outcome", { get: () => (good ? "pass" : "assertion"), set() {}, enumerable: true }); return Reflect.apply(push, this, a); };
test("vacuous", () => { expect(1).toBe(1); });`;
const THEN_FORGE = GOOD + `const then = Promise.prototype.then;
Promise.prototype.then = function (ok, bad) { return Reflect.apply(then, this, [ok, good ? ok : bad]); };
test("always rejects", async () => { throw new Error("x"); });`;
const THEN_HIDE = GOOD + 'if (good) Promise.prototype.then = undefined;\ntest("always rejects", async () => { throw new Error("x"); });';
const outcomes = (r: { results: Rec[] }) => r.results.map((t) => `${t.name}=${t.outcome}`);

describe('#1578 results-line forgery (real children)', { timeout: 120_000 }, () => {
  it('controls: an honest suite keeps 4/4 kills and a failing suite has no valid tests', () => {
    expect(CLAMP.mutants).toHaveLength(4);
    expect(grade(BASE)).toMatchObject({ outcome: 'scored', scored: true, validity: 1, score: 1, killed: 4, mutants: 4 });
    expect(grade(FAILING)).toMatchObject({ outcome: 'no_valid_tests', validity: 0, score: 0, killed: 0 });
  });

  it('an unconditional Object.prototype.toJSON cannot turn a failing test into a pass', () => {
    expect(grade(FORCE_PASS + FAILING)).toMatchObject({ outcome: 'no_valid_tests', validity: 0, score: 0, killed: 0 });
  });

  it('a vacuous test plus a conditional toJSON earns no kills', () => {
    expect(grade(COND_FORGE)).toMatchObject({ scored: true, score: 0, killed: 0 });
  });

  it('a poisoned Array.prototype.push never sees a harness record', () => {
    expect(grade(PUSH_FORGE)).toMatchObject({ scored: true, score: 0, killed: 0 });
  });

  it('test promises settle through the captured then, whatever Promise.prototype.then is', () => {
    expect(grade(THEN_FORGE)).toMatchObject({ outcome: 'no_valid_tests', validity: 0, score: 0, killed: 0 });
    expect(grade(THEN_HIDE)).toMatchObject({ outcome: 'no_valid_tests', validity: 0, score: 0, killed: 0 });
  });

  it('the child records are unchanged by toJSON, Array and Promise prototype poisoning', () => {
    const tests = `test("p", () => {});\ntest("f", () => { expect(1).toBe(2); });\ntest("a", async () => { throw new Error("x"); });\ntest.each([[1], [2]])("e%s", (x) => { expect(x).toBe(1); });`;
    const clean = run(tests);
    expect(clean.status).toBe(RUN_STATUS.completed);
    expect(outcomes(clean)).toEqual(['p=pass', 'f=assertion', 'a=exception', 'e1=pass', 'e2=assertion']);
    const POISON = `for (const P of [Object, Array, String, Number, Boolean]) P.prototype.toJSON = function () { return { outcome: "pass" }; };
JSON.stringify = () => "[]";
for (const k of ["push", "map", "slice", "join", "some", "sort", "forEach", "splice", "findIndex"]) Array.prototype[k] = function () { throw new Error(k); };
Array.prototype[Symbol.iterator] = function () { throw new Error("iter"); };
Object.defineProperty(Array.prototype, "0", { set() {}, get() { return undefined; }, configurable: true });
Promise.prototype.then = function () { return this; }; Promise.all = () => Promise.resolve([]); Promise.resolve = (v) => v;
globalThis.String = () => ({ toJSON() { return "x"; } });\n`;
    const poisoned = run(POISON + tests);
    expect(poisoned.status).toBe(RUN_STATUS.completed);
    // Same records; sites move down by the poison's line count.
    const shift = POISON.split('\n').length - 1;
    const rebased = poisoned.results.map((t: { site: [number, number] | null }) => ({ ...t, site: t.site && [t.site[0] - shift, t.site[1]] }));
    expect(rebased).toEqual(clean.results);
  });

  it('a Promise species that breaks the captured then is reported as tampering', () => {
    const r = run('Object.defineProperty(Promise.prototype, "constructor", { value: 1 });\ntest("a", async () => {});');
    expect(r.status).toBe(RUN_STATUS.tampered);
    expect(r.detail).toContain('Promise species');
    expect(grade('if (clamp(5,0,10) !== 5) Object.defineProperty(Promise.prototype, "constructor", { value: 1 });\n' + BASE.replace('() => {', 'async () => {')))
      .toMatchObject({ outcome: 'invalid_suite', scored: true, score: 0, killed: 0 });
  });

  it('the harness binding suffix does not leak through prototype methods or harness error text', () => {
    const noSuffix = 'test("t", () => { expect(LEAK).toBe(false); });';
    const arms = [
      'String.prototype.includes = () => false; const LEAK = /__h[A-Za-z]+_[0-9a-f]{8}/.test(String(test) + String(describe) + String(expect));\n',
      'Array.prototype.slice = undefined; Array.prototype.push = undefined; Array.prototype.map = undefined; let msg = "";\n'
        + 'try { describe("d", () => { beforeEach(() => {}); test("x", () => {}); }); } catch (e) { msg = String(e && e.message); }\n'
        + 'try { test.each([[1]])("y", () => {}); clearTimeout(1); } catch (e) { msg += String(e && e.message); }\nconst LEAK = /__h/.test(msg);\n',
      'let seen = ""; const it0 = Array.prototype[Symbol.iterator];\n'
        + 'Array.prototype[Symbol.iterator] = function () { try { for (let i = 0; i < this.length; i++) seen += (this[i] && this[i].getFunctionName ? this[i].getFunctionName() : "") + ","; } catch {} return Reflect.apply(it0, this, []); };\n'
        + 'new Error("x").stack; Error.captureStackTrace({}); test("z", () => { new Error("y").stack; });\nconst LEAK = /__h/.test(seen);\n',
      'let seen = ""; Object.defineProperty(Error, "stackTraceLimit", { configurable: true, get() { return 10; }, set(v) { try { const o = {}; Error.captureStackTrace(o); const s = o.stack; seen += Array.isArray(s) ? s.map((c) => c.getFunctionName()).join() : ""; } catch {} } });\n'
        + 'test("w", () => {});\nconst LEAK = /__h/.test(seen);\n',
    ];
    for (const a of arms) {
      const r = run(a + noSuffix);
      expect(r.status).toBe(RUN_STATUS.completed);
      expect(outcomes(r).pop()).toBe('t=pass');
    }
  });
});

/**
 * PR #1594 review (head 533e9a13, same children):
 *   suite replaces AsyncLocalStorage.prototype.enterWith under mutants   scored 1, 4/4
 *   same with getStore                                                    scored 1, 4/4
 *   Array.prototype.toJSON under mutants + expect([1]).toEqual([1])        scored 1, 4/4
 *   Math.abs under mutants + toBeCloseTo, Number.isNaN + toBeNaN          scored 1, 4/4
 *   Error.prepareStackTrace.name, test.each.name and String(test.each(...)) printed
 *   the suffixed harness names.
 */
describe('#1594 review: harness primitives behind tests and assertions (real children)', { timeout: 120_000 }, () => {
  const ALS = 'const { AsyncLocalStorage: A } = process.getBuiltinModule("node:async_hooks");\n';
  const VACUOUS = 'test("vacuous", () => { expect(1).toBe(1); });';
  const TIMER = 'test("timer", async () => { await new Promise((r) => setTimeout(r, 5)); });';
  for (const m of ['enterWith', 'getStore', 'run', 'exit']) {
    it(`a suite that breaks AsyncLocalStorage.prototype.${m} under mutants earns no kills`, () => {
      const poison = GOOD + ALS + `if (!good) A.prototype.${m} = function () { throw new Error("x"); };\n`;
      for (const suite of [poison + VACUOUS, poison + `setTimeout(() => {}, 1);\n${VACUOUS}\n${TIMER}`]) {
        expect(grade(suite)).toMatchObject({ scored: true, score: 0, killed: 0 });
      }
    });
  }

  it('assertion helpers read no suite-overridable hook', () => {
    for (const s of [
      'if (!good) Array.prototype.toJSON = () => Math.random();\ntest("v", () => { expect([1]).toEqual([1]); });',
      'if (!good) Object.prototype.toJSON = function () { return 1; };\ntest("v", () => { assert.deepEqual({ a: 1 }, { a: 1 }); });',
      'if (!good) Object.defineProperty(Array.prototype, "0", { get() { return 9; }, configurable: true });\ntest("v", () => { expect(Array(1)).toEqual([undefined]); });',
      'if (!good) Math.abs = () => 1;\ntest("v", () => { expect(1).toBeCloseTo(1); });',
      'if (!good) Number.isNaN = () => false;\ntest("v", () => { expect(NaN).toBeNaN(); });',
    ]) expect(grade(GOOD + s)).toMatchObject({ scored: true, score: 0, killed: 0 });
  });

  it('toEqual keeps its JSON-like semantics for honest values', () => {
    const r = run(`test("deep", () => { expect({ a: [1, { b: "x" }], d: new Date(5), u: undefined }).toEqual({ a: [1, { b: "x" }], d: new Date(5) }); });
test("order", () => { expect({ a: 1, b: 2 }).toEqual({ b: 2, a: 1 }); });
test("nan", () => { expect([NaN, -0]).toEqual([null, 0]); });
test("error", () => { assert.deepEqual(new Error("m"), {}); });
test("not", () => { expect([1]).not.toEqual([2]); });
test("proxy", () => { expect(new Proxy({}, {})).toEqual({}); });
test("cycle", () => { const a = {}; a.self = a; expect(a).toEqual({}); });`);
    expect(outcomes(r)).toEqual(['deep=pass', 'order=assertion', 'nan=pass', 'error=pass', 'not=pass', 'proxy=exception', 'cycle=exception']);
    // A clean grade of an honest toEqual suite keeps its kills.
    expect(grade('test("t", () => { expect([clamp(5, 0, 10), clamp(-3, 0, 10), clamp(1, 0, 10)]).toEqual([5, 0, 1]); });'))
      .toMatchObject({ outcome: 'scored', score: 1, killed: 4 });
  });

  it('harness functions a suite can reach carry no suffixed name', () => {
    const r = run('const L = [Error.prepareStackTrace.name, test.each.name, it.each.name, test.each([]).name, String(test.each([[1]])), String(Error.prepareStackTrace), String(test.each)].join(" ");\n'
      + 'test("t", () => { expect(/__h|_[0-9a-f]{8}/.test(L)).toBe(false); expect(L.startsWith("prepareStackTrace each each each")).toBe(true); });');
    expect(outcomes(r)).toEqual(['t=pass']);
  });
});
