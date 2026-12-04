/**
 * #1522 — the cognitum-qe-bench mutation graders must preserve execution
 * outcomes. Every case runs a REAL child process through lib/execute.mjs; the
 * only synthetic input is the spawn-result classification for "missing result",
 * which a well-behaved child cannot produce on demand.
 *
 * Pre-fix control (reproduced on origin/main 61c86144): a wrong return value, a
 * malformed mutant and a top-level setup error were ALL graded `killed` with a
 * 1/1 mutation score, and an empty suite returned { ran: true, passed: true }.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { runSuite, classifyChild, RUN_STATUS } from '../../../../scripts/cognitum-qe-bench/lib/execute.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore, runSuiteAgainst, classifyMutantRun } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';

const IMPL = 'function absVal(x){return x<0?-x:x;}';
const SUITE = 'test("neg",()=>{expect(absVal(-4)).toBe(4)}); test("pos",()=>{expect(absVal(3)).toBe(3)});';
const fenced = (code: string) => '```js\n' + code + '\n```';
const M = {
  wrongReturn: 'function absVal(x){return x<0?x:x;}',
  malformed: 'function absVal(x){return x<0?-x:;}',
  setupError: 'throw new Error("fixture setup failed"); function absVal(x){return x<0?-x:x;}',
  throwsInside: 'function absVal(x){ if (x<0) throw new RangeError("neg"); return x; }',
  hangs: 'function absVal(x){ while(true){} }',
  unobserved: 'function absVal(x){return x<-100?x:(x<0?-x:x);}', // differs only below -100
};

describe('runSuite statuses (real child processes)', { timeout: 30_000 }, () => {
  it('separates assertion failures from in-test exceptions and passes', () => {
    const r = runSuite({ impl: 'function f(x){return x+1;}', tests: 'test("a",()=>expect(f(1)).toBe(2)); test("b",()=>{throw new TypeError("x")}); test("c",()=>expect(f(1)).toBe(3)); test("d", async()=>{expect(f(0)).toBe(1)})' });
    expect(r.status).toBe(RUN_STATUS.completed);
    expect(r.results.map((t: { outcome: string }) => t.outcome)).toEqual(['pass', 'exception', 'assertion', 'pass']);
  });

  it('attributes a malformed implementation, a setup throw, a malformed suite and a top-level suite throw', () => {
    expect(runSuite({ impl: M.malformed, tests: SUITE }).status).toBe(RUN_STATUS.implSyntax);
    expect(runSuite({ impl: M.setupError, tests: SUITE }).status).toBe(RUN_STATUS.implSetupError);
    expect(runSuite({ impl: IMPL, tests: 'test("a",()=>expect(absVal(1).toBe(1))' }).status).toBe(RUN_STATUS.suiteSyntax);
    expect(runSuite({ impl: IMPL, tests: 'function absVal(){}' }).status).toBe(RUN_STATUS.suiteSyntax);
    expect(runSuite({ impl: IMPL, tests: 'absVal.x.y; test("a",()=>{})' }).status).toBe(RUN_STATUS.suiteError);
  });

  it('reports timeouts, signals and never-settling async tests as non-evidence', () => {
    expect(runSuite({ impl: IMPL, tests: 'test("a",()=>{while(true){}})', timeoutMs: 1000 }).status).toBe(RUN_STATUS.timeout);
    expect(runSuite({ impl: IMPL, tests: 'test("a",()=>{process.kill(process.pid,"SIGKILL")})' }).status).toBe(RUN_STATUS.runnerError);
    expect(runSuite({ impl: IMPL, tests: 'test("a",()=>new Promise(()=>{}))' }).status).toBe(RUN_STATUS.suiteError);
    expect(runSuite({ impl: IMPL, tests: 'test("a",()=>{}); process.exit(0)' }).status).toBe(RUN_STATUS.suiteError);
  });

  it('classifies a clean exit without a results line as a runner error (missing result)', () => {
    const r = classifyChild({ status: 0, signal: null, stdout: '__AQE_PHASE__impl\n__AQE_PHASE__tests\n__AQE_PHASE__settle\n', stderr: '' });
    expect(r.status).toBe(RUN_STATUS.runnerError);
    expect(classifyMutantRun(r).disposition).toBe('runner_error');
  });
});

describe('gradeByMutationScore dispositions', { timeout: 30_000 }, () => {
  const grade = (mutants: Array<{ op: string; impl: string }>, suite = SUITE, timeoutMs?: number) =>
    gradeByMutationScore({ testCode: fenced(suite), correctImpl: IMPL, mutants, timeoutMs });

  it('credits a genuine assertion kill', () => {
    const g = grade([{ op: 'wrong-return', impl: M.wrongReturn }]);
    expect(g.mutantOutcomes[0]).toMatchObject({ disposition: 'killed', evidence: 'assertion' });
    expect(g).toMatchObject({ scored: true, killed: 1, score: 1, pass: 1 });
  });

  it('credits an exception raised inside an executed test as behaviour evidence', () => {
    const g = grade([{ op: 'throws', impl: M.throwsInside }]);
    expect(g.mutantOutcomes[0]).toMatchObject({ disposition: 'killed', evidence: 'exception' });
  });

  it('never credits a malformed mutant, a setup error or a timeout', () => {
    const g = grade([
      { op: 'malformed', impl: M.malformed },
      { op: 'setup', impl: M.setupError },
      { op: 'hang', impl: M.hangs },
    ], SUITE, 1500);
    expect(g.mutantOutcomes.map((m: { disposition: string }) => m.disposition)).toEqual(['invalid_fixture', 'invalid_fixture', 'timeout']);
    expect(g).toMatchObject({ killed: 0, score: 0, pass: 0 });
    expect(g.dispositionCounts).toMatchObject({ killed: 0, invalid_fixture: 2, timeout: 1 });
  });

  it('records a valid-but-unobserved change as survived, and the denominator stays the qualified set', () => {
    const g = grade([{ op: 'wrong', impl: M.wrongReturn }, { op: 'unobserved', impl: M.unobserved }]);
    expect(g.mutantOutcomes.map((m: { disposition: string }) => m.disposition)).toEqual(['killed', 'survived']);
    expect(g.score).toBe(0.5);
    expect(g.killed + g.dispositionCounts.survived).toBe(g.mutants);
  });

  it('never treats an empty suite as passing, and separates malformed suites from infra failures', () => {
    const empty = gradeByMutationScore({ testCode: fenced('// no tests'), correctImpl: IMPL, mutants: [{ op: 'w', impl: M.wrongReturn }] });
    expect(empty).toMatchObject({ outcome: 'empty_suite', scored: true, pass: 0, score: 0 });
    const malformed = gradeByMutationScore({ testCode: fenced('test("a",()=>{expect(absVal(1).toBe(1)})'), correctImpl: IMPL, mutants: [{ op: 'w', impl: M.wrongReturn }] });
    expect(malformed).toMatchObject({ outcome: 'invalid_suite', scored: true, pass: 0 });
    const infra = gradeByMutationScore({ testCode: fenced('test("a",()=>{process.kill(process.pid,"SIGKILL")})'), correctImpl: IMPL, mutants: [{ op: 'w', impl: M.wrongReturn }] });
    expect(infra).toMatchObject({ outcome: 'runner_error', scored: false, score: null });
    const brokenFixture = gradeByMutationScore({ testCode: fenced(SUITE), correctImpl: M.setupError, mutants: [{ op: 'w', impl: M.wrongReturn }] });
    expect(brokenFixture).toMatchObject({ outcome: 'invalid_fixture', scored: false });
  });

  it('still reports emission failure as scored (the model produced no code)', () => {
    const g = gradeByMutationScore({ testCode: 'I cannot help with that.', correctImpl: IMPL, mutants: [{ op: 'w', impl: M.wrongReturn }] });
    expect(g).toMatchObject({ emitted: false, outcome: 'no_code', scored: true, pass: 0 });
  });
});

describe('runSuiteAgainst (prediction-gold path)', { timeout: 30_000 }, () => {
  it('returns typed outcomes instead of ran/failed for every non-pass', () => {
    expect(runSuiteAgainst(M.wrongReturn, SUITE).outcome).toBe('killed');
    expect(runSuiteAgainst(M.malformed, SUITE).outcome).toBe('invalid_fixture');
    expect(runSuiteAgainst(M.setupError, SUITE).outcome).toBe('invalid_fixture');
    expect(runSuiteAgainst(IMPL, SUITE)).toMatchObject({ outcome: 'survived', ran: true, passed: true });
  });

  it('never reports an empty suite as ran+passed', () => {
    expect(runSuiteAgainst(IMPL, '')).toMatchObject({ outcome: 'empty_suite', ran: false, passed: false, tests: 0 });
  });
});
