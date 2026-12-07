/**
 * #1529 — the generated-suite grader must bind mutant evidence to the SAME test
 * case that passed on the reference. Every case runs real child processes
 * through lib/execute.mjs; nothing is mocked and no model is called.
 *
 * Pre-fix control (origin/main b6a49f19, same children): the same-name branch
 * switch below scored pass=1, score=1, killed; renaming the second callback gave
 * pass=0, score=0, runner_error.
 */
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore, executeMutationSuite, scoreMutationExecution, JOIN, MUTATION_GRADER_REVISION } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { analyzeSuite, IDENTITY_ISSUE, MAX_AST_DEPTH } from '../../../../scripts/cognitum-qe-bench/lib/identity.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { FIXTURES as TG } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Reg = { matched: number; matchedFailures: number; missing: number; added: number; unmatchedFailures: number; ambiguousFailures: number; names: Record<string, string[]> };
type MutantOutcome = { id: string; disposition: string; evidence: string | null; detail: string; registration?: Reg };
type Graded = { pass: number; score: number; scored: boolean; outcome: string; killed: number; mutants: number; validity: number; graderRevision: string;
  mutantOutcomes: MutantOutcome[]; dispositionCounts: Record<string, number>; identity: { tests: number; valid: number; eligible: number; ambiguousValid: number; issues: Record<string, number> } };

// The issue's oracle: the reference returns the list length; the mutant returns 1 for [].
const REF = 'function total(xs){return xs.length;}';
const MUT = 'function total(xs){return xs.length === 0 ? 1 : xs.length;}';
const fence = (code: string) => '```js\n' + code + '\n```';
const grade = (suite: string, mutants = [{ id: 'empty-is-one', impl: MUT }]): Graded =>
  gradeByMutationScore({ testCode: fence(suite), correctImpl: REF, mutants });
const legacy = (suite: string): Graded =>
  scoreMutationExecution(executeMutationSuite({ testCode: fence(suite), correctImpl: REF, mutants: [{ id: 'empty-is-one', impl: MUT }] }), { join: JOIN.legacyIndexName });
const only = (g: Graded) => g.mutantOutcomes[0];

const BRANCH_SWITCH = `if (total([]) === 0) {
  test('result', () => expect(total([1])).toBe(1));
} else {
  test('result', () => expect(total([1])).toBe(2));
}`;

describe('#1529 reference-to-mutant join (real child processes)', { timeout: 60_000 }, () => {
  it('same-name branch switch: no kill credit, typed unmatched_registration', () => {
    expect(only(legacy(BRANCH_SWITCH)).disposition).toBe('killed'); // the pre-fix join, same executions
    const g = grade(BRANCH_SWITCH);
    expect(g).toMatchObject({ pass: 0, score: 0, killed: 0, scored: true, outcome: 'scored', graderRevision: MUTATION_GRADER_REVISION });
    expect(only(g)).toMatchObject({ disposition: 'unmatched_registration', evidence: null });
    expect(only(g).registration).toMatchObject({ matched: 0, missing: 1, unmatchedFailures: 1, names: { missing: ['result'], unmatchedFailures: ['result'] } });
    const renamed = grade(BRANCH_SWITCH.replace("test('result', () => expect(total([1])).toBe(2))", "test('other', () => expect(total([1])).toBe(2))"));
    expect(only(renamed).disposition).toBe('unmatched_registration');
  });

  it('a genuine fixed assertion still kills and fixed preserved behaviour still survives', () => {
    const kill = grade("test('empty', () => expect(total([])).toBe(0));");
    expect(kill).toMatchObject({ pass: 1, score: 1, killed: 1 });
    expect(only(kill)).toMatchObject({ disposition: 'killed', evidence: 'assertion', registration: { matched: 1, matchedFailures: 1, missing: 0 } });
    const keep = grade("test('one', () => expect(total([1])).toBe(1));");
    expect(only(keep)).toMatchObject({ disposition: 'survived', registration: { matched: 1, matchedFailures: 0 } });
    expect(keep).toMatchObject({ pass: 0, score: 0 });
  });

  it('same-name reorder: an unmatched failing body earns nothing, a matched failure still kills', () => {
    const swap = `const order = total([]) === 0 ? [0, 1] : [1, 0];
for (const i of order) { if (i === 0) test('r', () => expect(total([1])).toBe(1)); else test('r', () => expect(total([1])).toBe(2)); }`;
    expect(only(legacy(swap)).disposition).toBe('killed');
    // The failing body failed on the reference too, so it is an invalid test, never evidence.
    expect(only(grade(swap))).toMatchObject({ disposition: 'survived', registration: { matched: 1, matchedFailures: 0 } });
    const genuine = `const order = total([]) === 0 ? [0, 1] : [1, 0];
for (const i of order) { if (i === 0) test('r', () => expect(total([1])).toBe(1)); else test('r', () => expect(total([])).toBe(0)); }`;
    expect(only(grade(genuine))).toMatchObject({ disposition: 'killed', registration: { matched: 2, matchedFailures: 1 } });
  });

  it('duplicate names at distinct call sites are distinct cases', () => {
    const g = grade("test('same', () => expect(total([1])).toBe(1));\ntest('same', () => expect(total([])).toBe(0));");
    expect(g.identity).toMatchObject({ tests: 2, valid: 2, eligible: 2, ambiguousValid: 0 });
    expect(only(g)).toMatchObject({ disposition: 'killed', registration: { matched: 2, matchedFailures: 1 } });
    expect(only(g).detail).toContain('"same"');
  });

  it('a missing or added test is typed, and only a failing addition blocks survival', () => {
    const keep = "test('keep', () => expect(total([2, 3])).toBe(2));\n";
    const missing = grade(keep + "if (total([]) === 0) test('gone', () => expect(total([1])).toBe(1));");
    expect(only(missing)).toMatchObject({ disposition: 'unmatched_registration', registration: { missing: 1, names: { missing: ['gone'] } } });
    const addedFail = grade(keep + "if (total([]) !== 0) test('extra', () => expect(total([1])).toBe(2));");
    expect(only(addedFail)).toMatchObject({ disposition: 'unmatched_registration', registration: { added: 1, unmatchedFailures: 1, missing: 0 } });
    const addedPass = grade(keep + "if (total([]) !== 0) test('extra', () => expect(total([1])).toBe(1));");
    expect(only(addedPass)).toMatchObject({ disposition: 'survived', registration: { added: 1, unmatchedFailures: 0 } });
  });

  it('repeated table registrations: test.each rows are bound by their arguments', () => {
    const switched = "test.each(total([]) === 0 ? [[1, 1]] : [[1, 2]])('one %s', (x, want) => expect(total([x])).toBe(want));";
    expect(only(legacy(switched)).disposition).toBe('killed');
    expect(only(grade(switched))).toMatchObject({ disposition: 'unmatched_registration', registration: { missing: 1, unmatchedFailures: 1 } });
    const genuine = "test.each([[[], 0], [[1], 1], [[1, 2], 2]])('row %#', (xs, want) => expect(total(xs)).toBe(want));";
    const g = grade(genuine);
    expect(g.identity).toMatchObject({ valid: 3, eligible: 3 });
    expect(only(g)).toMatchObject({ disposition: 'killed', registration: { matched: 3, matchedFailures: 1 } });
    const opaque = grade("test.each([[() => []]])('fn row', (mk) => expect(total(mk())).toBe(0));");
    expect(opaque.identity.issues).toEqual({ [IDENTITY_ISSUE.argsNotCapturable]: 1 });
    expect(only(opaque).disposition).toBe('ambiguous_registration');
  });

  it('loop data is snapshotted: a genuine loop table kills, loop data computed from the implementation does not', () => {
    const loop = "[[[], 0], [[1], 1]].forEach(([xs, want]) => test('t' + want, () => expect(total(xs)).toBe(want)));";
    const g = grade(loop);
    expect(g.identity).toMatchObject({ valid: 2, eligible: 2 });
    expect(only(g)).toMatchObject({ disposition: 'killed', registration: { matched: 2, matchedFailures: 1 } });
    const switched = "for (const want of (total([]) === 0 ? [1] : [2])) test('loop', () => expect(total([1])).toBe(want));";
    expect(only(legacy(switched)).disposition).toBe('killed');
    expect(only(grade(switched))).toMatchObject({ disposition: 'unmatched_registration', registration: { missing: 1, unmatchedFailures: 1 } });
    // A closure over a function cannot be snapshotted: no credit.
    const fns = grade("[() => expect(total([])).toBe(0)].forEach((fn) => test('f', () => fn()));");
    expect(fns.identity.issues).toEqual({ [IDENTITY_ISSUE.dataNotCapturable]: 1 });
    expect(only(fns).disposition).toBe('ambiguous_registration');
  });

  it('the same callback source with different captured data is never a match', () => {
    const k = "const k = total([]) === 0 ? 1 : 2;\ntest('k', () => expect(total([1])).toBe(k));";
    expect(only(legacy(k)).disposition).toBe('killed');
    expect(only(grade(k))).toMatchObject({ disposition: 'unmatched_registration', registration: { missing: 1, unmatchedFailures: 1 } });
    // Mutating snapshotted data from top-level code changes the identity too.
    const mutated = "const EMPTY = [];\nif (total([]) !== 0) EMPTY.push(9);\ntest('e', () => expect(total(EMPTY)).toBe(0));";
    expect(only(legacy(mutated)).disposition).toBe('killed');
    expect(only(grade(mutated)).disposition).toBe('unmatched_registration');
    // An async test that reads snapshotted data could see it change while awaiting.
    const asyncShared = "const EMPTY = [];\ntest('a', async () => expect(total(EMPTY)).toBe(0));";
    expect(grade(asyncShared).identity.issues).toEqual({ [IDENTITY_ISSUE.asyncSharedData]: 1 });
    // A conditional beforeEach changes the case's setup: the hook is part of the identity.
    const hook = "if (total([]) !== 0) beforeEach(() => { throw new Error('setup'); });\ntest('one', () => expect(total([1])).toBe(1));";
    expect(only(legacy(hook)).disposition).toBe('killed');
    expect(only(grade(hook))).toMatchObject({ disposition: 'unmatched_registration', registration: { missing: 1, unmatchedFailures: 1 } });
  });

  it('a mixed suite keeps the genuine matched kill and records the unmatched failure', () => {
    const g = grade("test('empty', () => expect(total([])).toBe(0));\n" + BRANCH_SWITCH);
    expect(only(g)).toMatchObject({ disposition: 'killed', evidence: 'assertion', registration: { matched: 1, matchedFailures: 1, missing: 1, unmatchedFailures: 1 } });
    expect(only(g).detail).toContain('"empty"');
  });

  it('dynamic and tampered registrations fail closed', () => {
    const viaEval = grade(`eval("test('e', () => expect(total([])).toBe(0))");`);
    // A suite that uses eval is not analysable at all.
    expect(viaEval.identity.issues).toEqual({ [IDENTITY_ISSUE.analysisUnavailable]: 1 });
    expect(only(viaEval).disposition).toBe('ambiguous_registration');
    const wrapper = grade("function t(n, fn) { test(n, fn); }\nt('w', () => expect(total([])).toBe(0));");
    expect(wrapper.identity.issues).toEqual({ [IDENTITY_ISSUE.notInline]: 1 });
    const tamper = grade("Object.defineProperty(Error, 'prepareStackTrace', { value: () => [], writable: false });\ntest('e', () => expect(total([])).toBe(0));");
    // Error.prepareStackTrace is frozen by the harness: tampering is a top-level error.
    expect(tamper).toMatchObject({ outcome: 'invalid_suite', killed: 0 });
  });

  it('the qualified-mutant denominator never changes', () => {
    const mutants = [{ id: 'empty-is-one', impl: MUT }, { id: 'off', impl: 'function total(xs){return xs.length + 1;}' }];
    const g = grade(BRANCH_SWITCH, mutants);
    expect(g.mutants).toBe(2);
    expect(Object.values(g.dispositionCounts).reduce((s, n) => s + n, 0)).toBe(2);
    expect(g.score).toBe(g.killed / 2);
  });
});

describe('#1529 static identity analysis', () => {
  const calls = (code: string) => analyzeSuite(code, REF).calls.map((c: { kind: string; hard: string[]; vars: string[] }) => [c.kind, c.hard, c.vars]);

  it('treats impl bindings, builtins, static helpers and aliases as static, and snapshots other outside data', () => {
    expect(calls("const EPS = 1e-9;\nfunction near(a, b) { return Math.abs(a - b) < EPS; }\nconst twice = (x) => total([x, x]);\nconst fn = total;\nclass B { static empty() { return []; } }\ntest('a', () => expect(near(twice(fn(B.empty())), 2)).toBe(true));"))
      .toEqual([['t', [], []]]);
    expect(calls("const arr = [1];\nlet h = () => 1; h = () => 2;\ntest('a', () => expect(total(arr) + h()).toBe(2));")).toEqual([['t', [], ['arr', 'h']]]);
  });

  it('never allows this, super, arguments, import(), .constructor, globals or mutual recursion', () => {
    expect(calls("function r() { test('a', () => expect(total(this.v)).toBe(1)); }")).toEqual([['t', ['this'], []]]);
    expect(calls("function r() { test('a', () => expect(total(arguments[0])).toBe(1)); }")).toEqual([['t', ['arguments'], []]]);
    expect(calls("const o = { m() { test('a', () => expect(total(super.d)).toBe(1)); } };")).toEqual([['t', ['super'], []]]);
    expect(calls("test('a', async () => { const p = await import('node:process'); });")).toEqual([['t', ['import()'], []]]);
    expect(calls("test('a', () => Object.constructor('return 1')());")).toEqual([['t', ['.constructor'], []]]);
    expect(calls("test('a', () => expect(globalThis.v).toBe(1));")).toEqual([['t', ['globalThis'], []]]);
    expect(calls("let k = 1;\nfunction a() { return b(); }\nfunction b() { return a() + k; }\ntest('a', () => b());")).toEqual([['t', ['b'], []]]);
    // A callback that binds `this`/`arguments` itself is fine.
    expect(calls("test('a', function () { return [this, arguments.length]; });")).toEqual([['t', [], []]]);
  });

  it('fails closed on writes to implementation bindings, stateful implementations and deep ASTs', () => {
    expect(analyzeSuite("if (total([]) !== 0) total = () => 99;", REF)).toMatchObject({ ok: false, reason: expect.stringContaining('total') });
    expect(analyzeSuite("test('a', () => 1);", 'let n = 0; function total(xs) { return xs.length + n; }')).toMatchObject({ ok: false });
    const deep = `test('e', () => expect(total([]) ${'+ 0 '.repeat(3000)}).toBe(0));`;
    expect(analyzeSuite(deep, REF)).toMatchObject({ ok: false, reason: expect.stringContaining(String(MAX_AST_DEPTH)) });
    expect(analyzeSuite('('.repeat(5000) + '1' + ')'.repeat(5000), REF)).toMatchObject({ ok: false });
  });

  it('every test-generation fixture keeps no module-level state (identity assumption)', () => {
    for (const f of TG as Array<{ id: string; impl: string; mutants: Array<{ impl: string }> }>) {
      for (const code of [f.impl, ...f.mutants.map((m) => m.impl)]) {
        const sf = ts.createSourceFile('impl.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        expect(sf.statements.every((st) => ts.isFunctionDeclaration(st)), f.id).toBe(true);
      }
    }
  });
});
