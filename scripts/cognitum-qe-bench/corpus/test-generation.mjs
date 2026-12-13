// test-generation — EXECUTION oracle graded by MUTATION SCORE (the headline
// "can this model write GOOD tests" signal, done properly — see grade.mjs
// gradeByMutationScore + the rethink in the session notes).
//
// The model is given the IMPLEMENTATION (realistic: you write tests for existing
// code; removes spec ambiguity) and asked for a thorough suite. Grading:
//   validity  = fraction of its tests that pass on the reference impl
//               (an over-specified test is DROPPED, never fatal to the suite)
//   score     = mutation score = fraction of a diverse, non-equivalent mutant
//               SET killed by >=1 valid test (Stryker low band 0.6 = pass)
// v1 seed set: 5 pure functions, each with 4 mutants spanning the standard
// operators (arithmetic swap, boundary, off-by-one, return alteration). Since
// #1522 every fixture is QUALIFIED by execution before any model call.
import { gradeByMutationScore, MUTATION_GRADER_REVISION } from '../lib/grade.mjs';
import { qualifyMutationFixture, contentHash } from '../lib/qualify.mjs';

// Each fixture carries (#1522 P0):
//   referenceSuite — a small curated suite that must be NONEMPTY and pass on impl
//   mutants[].witness — { behavior, test }: a reviewed one-assertion test of a
//     documented behaviour that passes on the reference and fails on the mutant.
// Qualification (lib/qualify.mjs) checks all of this by execution before any
// model call; a fixture or mutant that fails is excluded with a typed reason.
const W = (behavior, test) => ({ behavior, test });
export const FIXTURES = [
  {
    id: 'clamp',
    impl: 'function clamp(x,lo,hi){return Math.max(lo,Math.min(hi,x));}',
    referenceSuite: 'test("inside",()=>{expect(clamp(5,0,10)).toBe(5)}); test("below",()=>{expect(clamp(-3,0,10)).toBe(0)}); test("above",()=>{expect(clamp(42,0,10)).toBe(10)});',
    mutants: [
      { op: 'max→min', impl: 'function clamp(x,lo,hi){return Math.min(lo,Math.min(hi,x));}', witness: W('an in-range value is returned unchanged', 'expect(clamp(5,0,10)).toBe(5)') },
      { op: 'min→max', impl: 'function clamp(x,lo,hi){return Math.max(lo,Math.max(hi,x));}', witness: W('an in-range value is returned unchanged', 'expect(clamp(5,0,10)).toBe(5)') },
      { op: 'swap-lo-hi', impl: 'function clamp(x,lo,hi){return Math.max(hi,Math.min(lo,x));}', witness: W('an in-range value is returned unchanged', 'expect(clamp(5,0,10)).toBe(5)') },
      { op: 'off-by-one', impl: 'function clamp(x,lo,hi){return Math.max(lo,Math.min(hi,x+1));}', witness: W('an in-range value is not shifted', 'expect(clamp(1,0,10)).toBe(1)') },
    ],
  },
  {
    id: 'dedupe',
    impl: 'function dedupe(a){const s=new Set();const o=[];for(const x of a){if(!s.has(x)){s.add(x);o.push(x);}}return o;}',
    referenceSuite: 'test("dups",()=>{expect(dedupe([3,1,3,2,1])).toEqual([3,1,2])}); test("empty",()=>{expect(dedupe([])).toEqual([])});',
    mutants: [
      { op: 'no-dedup', impl: 'function dedupe(a){return a.slice();}', witness: W('repeated values appear once', 'expect(dedupe([1,1])).toEqual([1])') },
      { op: 'reversed', impl: 'function dedupe(a){const s=new Set();const o=[];for(const x of a){if(!s.has(x)){s.add(x);o.push(x);}}return o.reverse();}', witness: W('first-seen order is kept', 'expect(dedupe([1,2])).toEqual([1,2])') },
      { op: 'sorted', impl: 'function dedupe(a){return a.slice().sort();}', witness: W('first-seen order is kept, not sorted', 'expect(dedupe([2,1])).toEqual([2,1])') },
      { op: 'drop-first', impl: 'function dedupe(a){const s=new Set();const o=[];for(const x of a){if(!s.has(x)){s.add(x);o.push(x);}}return o.slice(1);}', witness: W('a single element is kept', 'expect(dedupe([7])).toEqual([7])') },
    ],
  },
  {
    id: 'titleCase',
    impl: "function titleCase(s){return s.split(' ').map(w=>w?w[0].toUpperCase()+w.slice(1).toLowerCase():w).join(' ');}",
    referenceSuite: 'test("basic",()=>{expect(titleCase("hello world")).toBe("Hello World")}); test("mixed",()=>{expect(titleCase("hELLO")).toBe("Hello")});',
    mutants: [
      { op: 'no-lower-rest', impl: "function titleCase(s){return s.split(' ').map(w=>w?w[0].toUpperCase()+w.slice(1):w).join(' ');}", witness: W('the rest of each word is lower-cased', 'expect(titleCase("hELLO")).toBe("Hello")') },
      { op: 'lower-first', impl: "function titleCase(s){return s.split(' ').map(w=>w?w[0].toLowerCase()+w.slice(1).toLowerCase():w).join(' ');}", witness: W('the first letter is upper-cased', 'expect(titleCase("hello")).toBe("Hello")') },
      { op: 'all-lower', impl: 'function titleCase(s){return s.toLowerCase();}', witness: W('the first letter is upper-cased', 'expect(titleCase("hello")).toBe("Hello")') },
      { op: 'all-upper', impl: 'function titleCase(s){return s.toUpperCase();}', witness: W('the rest of each word is lower-cased', 'expect(titleCase("hello")).toBe("Hello")') },
    ],
  },
  {
    id: 'rangeSum',
    impl: 'function rangeSum(n){let s=0;for(let i=1;i<=n;i++)s+=i;return s;}',
    referenceSuite: 'test("four",()=>{expect(rangeSum(4)).toBe(10)}); test("zero",()=>{expect(rangeSum(0)).toBe(0)});',
    mutants: [
      { op: 'drop-n', impl: 'function rangeSum(n){let s=0;for(let i=1;i<n;i++)s+=i;return s;}', witness: W('n itself is included', 'expect(rangeSum(1)).toBe(1)') },
      { op: 'extra-term', impl: 'function rangeSum(n){let s=0;for(let i=1;i<=n+1;i++)s+=i;return s;}', witness: W('no term beyond n is added', 'expect(rangeSum(1)).toBe(1)') },
      { op: 'start-at-2', impl: 'function rangeSum(n){let s=0;for(let i=2;i<=n;i++)s+=i;return s;}', witness: W('the sum starts at 1', 'expect(rangeSum(1)).toBe(1)') },
      { op: 'formula-neg', impl: 'function rangeSum(n){return n*(n+1)/2;}', witness: W('a negative n sums nothing', 'expect(rangeSum(-2)).toBe(0)') }, // differs on n<=-2
    ],
  },
  {
    id: 'safeDivide',
    impl: 'function safeDivide(a,b){if(b===0)throw new Error("div by zero");return a/b;}',
    referenceSuite: 'test("divides",()=>{expect(safeDivide(6,3)).toBe(2)}); test("zero",()=>{expect(()=>safeDivide(1,0)).toThrow()});',
    mutants: [
      { op: 'no-throw', impl: 'function safeDivide(a,b){return a/b;}', witness: W('dividing by zero throws', 'expect(()=>safeDivide(1,0)).toThrow()') },
      { op: 'guard-b===1', impl: 'function safeDivide(a,b){if(b===1)throw new Error("x");return a/b;}', witness: W('dividing by zero throws', 'expect(()=>safeDivide(1,0)).toThrow()') },
      { op: 'swap-operands', impl: 'function safeDivide(a,b){if(b===0)throw new Error("x");return b/a;}', witness: W('a is the dividend', 'expect(safeDivide(6,3)).toBe(2)') },
      { op: 'mul', impl: 'function safeDivide(a,b){if(b===0)throw new Error("x");return a*b;}', witness: W('the result is a quotient', 'expect(safeDivide(6,3)).toBe(2)') },
    ],
  },
];

// A suite passes at mutation score >= 0.6 (Stryker's low band).
const PASS_BAR = 0.6;

export function makeTestGenerationTask(fixtures = FIXTURES) {
  return {
    id: 'test-generation',
    title: 'Write a test suite that catches bugs (graded by mutation score)',
    oracleType: 'execution',
    maxTokens: 2500,
    // The model only ever sees `impl`; reference suites and witnesses stay grader-side.
    samples: fixtures.map((f) => ({ id: f.id, impl: f.impl })),
    fixtureHash: contentHash(fixtures),
    // Scorer identity, persisted in the run's replay contract (#1616).
    scorer: { id: MUTATION_GRADER_REVISION, passBar: PASS_BAR },
    qualify(samples, opts) {
      const ids = new Set(samples.map((s) => s.id));
      return fixtures.filter((f) => ids.has(f.id)).map((f) => {
        const q = qualifyMutationFixture(f, opts);
        return { ...q, sample: q.qualified ? { id: f.id, impl: f.impl, mutants: q.mutants } : null };
      });
    },
    buildPrompt(sample) {
      return [
        { role: 'system', content: 'Output ONLY a single JavaScript code block and NOTHING else — no analysis, no prose, no explanation before or after. Your response MUST begin with ```js on the first line and end with ```. Inside, write many `test(name, fn)` calls using `expect(x).toBe(y)`, `expect(x).toEqual(arr)`, and `expect(fn).toThrow()`. Call the function directly by name (already in scope). Do not re-declare the function or import anything. The only lifecycle hook the grader runs is a synchronous `beforeEach`; a suite that uses `afterEach`, `beforeAll`, `afterAll`, async setup or a `done` callback scores zero.' },
        { role: 'user', content: `Write a THOROUGH test suite for this function that catches subtle bugs — wrong boundaries, swapped operators, off-by-one, missing edge cases. Cover boundary values and edge cases, not just the happy path.\n\n${sample.impl}\n\nRespond with only the \`\`\`js code block.` },
      ];
    },
    async grade(sample, output) {
      return gradeByMutationScore({ testCode: output, correctImpl: sample.impl, mutants: sample.mutants, bar: PASS_BAR });
    },
  };
}

export default makeTestGenerationTask();
