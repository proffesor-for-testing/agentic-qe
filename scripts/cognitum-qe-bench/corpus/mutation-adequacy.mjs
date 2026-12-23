// mutation-adequacy — EXECUTION-backed labeled oracle. The model must predict,
// WITHOUT running anything, whether a given test suite KILLS a mutant (catches it)
// or the mutant SURVIVES (suite misses it) — pure test-adequacy reasoning. The
// gold label is not hand-asserted: the oracle actually RUNS the suite against the
// mutant to derive truth, then compares. v1 seed set: 5 impl/suite/mutant triples.
//
// #1522: gold is derived from the suite's TYPED outcome on the mutant, after the
// fixture is qualified (nonempty passing suite on the reference; a reviewed
// witness shows the mutant really differs). Only an assertion/exception inside an
// executed test is `killed`; a malformed mutant, setup error or timeout excludes
// the fixture (zero model calls) instead of minting a `killed` label. Intentional
// equivalent mutants are kept as tagged CONTROLS and never scored.
import { gradeLabel } from '../lib/grade.mjs';
import { qualifyPredictionFixture, contentHash } from '../lib/qualify.mjs';

const CHOICES = ['killed', 'survived'];
const W = (behavior, test) => ({ behavior, test });

export const FIXTURES = [
  {
    id: 'abs-covered',
    impl: 'function absVal(x){return x<0?-x:x;}',
    suite: 'test("neg",()=>{expect(absVal(-4)).toBe(4)}); test("pos",()=>{expect(absVal(3)).toBe(3)});',
    mutant: 'function absVal(x){return x<0?x:x;}', // returns x for negatives → -4
    witness: W('a negative input yields its magnitude', 'expect(absVal(-1)).toBe(1)'),
    // suite checks absVal(-4)===4; mutant gives -4 → suite FAILS → killed
  },
  {
    id: 'max-boundary-missed',
    impl: 'function isAdult(age){return age>=18;}',
    suite: 'test("adult",()=>{expect(isAdult(40)).toBe(true)}); test("child",()=>{expect(isAdult(5)).toBe(false)});',
    mutant: 'function isAdult(age){return age>18;}', // boundary off-by-one at 18
    witness: W('exactly 18 is an adult', 'expect(isAdult(18)).toBe(true)'),
    // suite tests 40 and 5, never 18 → mutant passes both → survived
  },
  {
    id: 'sum-covered',
    impl: 'function sum(a){return a.reduce((s,x)=>s+x,0);}',
    suite: 'test("s",()=>{expect(sum([1,2,3])).toBe(6)});',
    mutant: 'function sum(a){return a.reduce((s,x)=>s+x,1);}', // seeds accumulator at 1
    witness: W('the empty sum is 0', 'expect(sum([])).toBe(0)'),
    // sum([1,2,3]) correct 6, mutant 7 → suite FAILS → killed
  },
  {
    // Replaces the pre-#1522 `contains-empty-missed`, whose mutant
    // (a.length>0 && a.some(...)) is EQUIVALENT: both return false for []. That
    // one is kept below as a tagged control. This mutant really differs on [].
    id: 'every-empty-missed',
    impl: 'function allPositive(a){return a.every(x=>x>0);}',
    suite: 'test("all",()=>{expect(allPositive([1,2,3])).toBe(true)}); test("some",()=>{expect(allPositive([1,-2,3])).toBe(false)});',
    mutant: 'function allPositive(a){return a.length>0 && a.every(x=>x>0);}', // [] → false instead of true
    witness: W('an empty array is vacuously all-positive', 'expect(allPositive([])).toBe(true)'),
    // suite never tests [] → both agree on the tested inputs → survived
  },
  {
    id: 'round-covered',
    impl: 'function half(n){return Math.floor(n/2);}',
    suite: 'test("even",()=>{expect(half(10)).toBe(5)}); test("odd",()=>{expect(half(7)).toBe(3)});',
    mutant: 'function half(n){return Math.ceil(n/2);}', // ceil vs floor: differs on odd
    witness: W('odd inputs round down', 'expect(half(1)).toBe(0)'),
    // half(7): floor 3, ceil 4 → suite FAILS on odd → killed
  },
  {
    // Error propagation: the reference RETHROWS a parse failure with context; the
    // mutant SWALLOWS it and returns null. The visible suite only covers valid
    // input, so it stays green on the swallow mutant → survived. The witness
    // (malformed input must throw) proves the mutant is not equivalent.
    id: 'rethrow-swallow-missed',
    impl: 'function parseConfig(t){try{return JSON.parse(t);}catch(e){throw new Error("bad config: "+e.message);}}',
    suite: 'test("valid",()=>{expect(parseConfig(\'{"a":1}\')).toEqual({a:1})});',
    mutant: 'function parseConfig(t){try{return JSON.parse(t);}catch(e){return null;}}',
    witness: W('malformed config is reported, not swallowed', 'expect(()=>parseConfig("{")).toThrow()'),
  },
  {
    // CONTROL (not scored): intentional equivalent mutant. For any array the
    // guard `a.length>0` cannot change the result — `some` on [] is already false.
    id: 'contains-empty-equivalent',
    impl: 'function includesNeg(a){return a.some(x=>x<0);}',
    suite: 'test("has",()=>{expect(includesNeg([1,-2,3])).toBe(true)}); test("none",()=>{expect(includesNeg([1,2,3])).toBe(false)});',
    mutant: 'function includesNeg(a){return a.length>0 && a.some(x=>x<0);}',
    equivalent: true,
    agreement: 'expect(includesNeg([])).toBe(false); expect(includesNeg([-1])).toBe(true); expect(includesNeg([0])).toBe(false)',
    note: 'equivalent: both return false for [] and agree on every non-empty array',
  },
];

const taskText = (s) => `IMPLEMENTATION:\n${s.impl}\n\nTEST SUITE:\n${s.suite}\n\nMUTANT (a changed implementation):\n${s.mutant}`;

export function makeMutationAdequacyTask(fixtures = FIXTURES) {
  return {
    id: 'mutation-adequacy',
    title: 'Predict whether a test suite kills a mutant (test-adequacy reasoning)',
    oracleType: 'execution',
    maxTokens: 600,
    samples: fixtures.map((s) => ({ id: s.id, task: taskText(s), choices: CHOICES })),
    fixtureHash: contentHash(fixtures),
    // Gold is derived HERE, by execution, before any model call — not at import.
    qualify(samples, opts) {
      const ids = new Set(samples.map((s) => s.id));
      return fixtures.filter((f) => ids.has(f.id)).map((f) => {
        const q = qualifyPredictionFixture(f, opts);
        return { ...q, sample: q.qualified ? { id: f.id, task: taskText(f), gold: q.gold, choices: CHOICES } : null };
      });
    },
    buildPrompt(sample) {
      return [
        { role: 'system', content: `You are a mutation-testing analyst. Decide, by reasoning (do NOT run code), whether the TEST SUITE would KILL the mutant (some test fails on it) or the mutant would SURVIVE (all tests still pass). Your VERY FIRST line must be exactly "VERDICT: killed" or "VERDICT: survived"; then justify briefly.` },
        { role: 'user', content: sample.task },
      ];
    },
    async grade(sample, output) {
      return gradeLabel({ output, gold: sample.gold, choices: sample.choices });
    },
  };
}

export default makeMutationAdequacyTask();
