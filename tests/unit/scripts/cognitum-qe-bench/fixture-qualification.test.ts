/**
 * #1522 P0 — curated mutation fixtures are qualified by execution before any
 * model call. Real child processes throughout.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { qualifyMutationFixture, qualifyPredictionFixture, contentHash, EXCLUSION } from '../../../../scripts/cognitum-qe-bench/lib/qualify.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { gradeByMutationScore } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import testGeneration, { FIXTURES as TG_FIXTURES } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import mutationAdequacy from '../../../../scripts/cognitum-qe-bench/corpus/mutation-adequacy.mjs';

type Q = { id: string; qualified: boolean; reason?: string; gold?: string; control?: boolean; hash: string; mutants: Array<{ id: string }>; excludedMutants: Array<{ id: string; reason: string }>; controls: Array<{ id: string }> };

const IMPL = 'function absVal(x){return x<0?-x:x;}';
const SUITE = 'test("neg",()=>{expect(absVal(-4)).toBe(4)});';
const witness = (test: string) => ({ behavior: 'negative input yields magnitude', test });

describe('qualifyMutationFixture', { timeout: 30_000 }, () => {
  it('rejects an empty baseline suite and a failing baseline suite', () => {
    const base = { id: 'x', impl: IMPL, mutants: [{ op: 'w', impl: 'function absVal(x){return x;}', witness: witness('expect(absVal(-1)).toBe(1)') }] };
    expect(qualifyMutationFixture({ ...base, referenceSuite: '' })).toMatchObject({ qualified: false, reason: EXCLUSION.emptyReferenceSuite });
    expect(qualifyMutationFixture({ ...base, referenceSuite: 'test("bad",()=>{expect(absVal(-4)).toBe(-4)})' })).toMatchObject({ qualified: false, reason: EXCLUSION.referenceSuiteFails });
    expect(qualifyMutationFixture({ ...base, impl: 'throw new Error("setup")', referenceSuite: SUITE })).toMatchObject({ qualified: false, reason: EXCLUSION.referenceLoadError });
  });

  it('excludes malformed, setup-error, hanging, unwitnessed and non-distinguishing mutants with typed reasons', () => {
    const q: Q = qualifyMutationFixture({
      id: 'abs', impl: IMPL, referenceSuite: SUITE,
      mutants: [
        { op: 'genuine', impl: 'function absVal(x){return x;}', witness: witness('expect(absVal(-1)).toBe(1)') },
        { op: 'malformed', impl: 'function absVal(x){return x<0?-x:;}', witness: witness('expect(absVal(-1)).toBe(1)') },
        { op: 'setup', impl: 'throw new Error("boom"); function absVal(x){return -x;}', witness: witness('expect(absVal(-1)).toBe(1)') },
        { op: 'hang', impl: 'function absVal(x){while(true){}}', witness: witness('expect(absVal(-1)).toBe(1)') },
        { op: 'no-witness', impl: 'function absVal(x){return 0;}' },
        { op: 'weak-witness', impl: 'function absVal(x){return x<-100?x:(x<0?-x:x);}', witness: witness('expect(absVal(-1)).toBe(1)') },
        { op: 'bad-witness', impl: 'function absVal(x){return 0;}', witness: witness('expect(absVal(-1)).toBe(-1)') },
      ],
    }, { timeoutMs: 1500 });
    expect(q.qualified).toBe(true);
    expect(q.mutants.map((m) => m.id)).toEqual(['genuine']);
    expect(Object.fromEntries(q.excludedMutants.map((m) => [m.id, m.reason]))).toEqual({
      malformed: EXCLUSION.malformedMutant,
      setup: EXCLUSION.mutantSetupError,
      hang: EXCLUSION.mutantTimeout,
      'no-witness': EXCLUSION.missingWitness,
      'weak-witness': EXCLUSION.witnessDoesNotDistinguish,
      'bad-witness': EXCLUSION.witnessFailsOnReference,
    });
  });

  it('keeps a tagged equivalent mutant as a control, and rejects a mis-tagged one', () => {
    const q: Q = qualifyMutationFixture({
      id: 'neg', impl: 'function includesNeg(a){return a.some(x=>x<0);}', referenceSuite: 'test("t",()=>{expect(includesNeg([-1])).toBe(true)})',
      mutants: [
        { op: 'real', impl: 'function includesNeg(a){return a.some(x=>x<=0);}', witness: witness('expect(includesNeg([0])).toBe(false)') },
        { op: 'equiv', impl: 'function includesNeg(a){return a.length>0 && a.some(x=>x<0);}', equivalent: true, agreement: 'expect(includesNeg([])).toBe(false)' },
        { op: 'not-equiv', impl: 'function includesNeg(a){return a.length===0 || a.some(x=>x<0);}', equivalent: true, agreement: 'expect(includesNeg([])).toBe(false)' },
      ],
    });
    expect(q.controls.map((c) => c.id)).toEqual(['equiv']);
    expect(q.mutants.map((m) => m.id)).toEqual(['real']);
    expect(q.excludedMutants).toEqual([expect.objectContaining({ id: 'not-equiv', reason: EXCLUSION.controlNotEquivalent })]);
  });

  it('binds identity to content: any fixture or witness edit changes the hash', () => {
    const fx = { id: 'a', impl: IMPL, referenceSuite: SUITE, mutants: [{ op: 'w', impl: 'function absVal(x){return x;}', witness: witness('expect(absVal(-1)).toBe(1)') }] };
    const h = contentHash(fx);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(contentHash({ ...fx })).toBe(h);
    expect(contentHash({ ...fx, mutants: [{ ...fx.mutants[0], witness: witness('expect(absVal(-2)).toBe(2)') }] })).not.toBe(h);
  });
});

// Documented error-propagation variants: the reference RETHROWS with context;
// `swallow` catches and returns null (a real, silent defect); `setup-fail`
// cannot even load. The visible suite only exercises valid input.
describe('error-propagation variants: rethrow / swallow / setup-fail', { timeout: 30_000 }, () => {
  const rethrow = 'function parseConfig(t){try{return JSON.parse(t);}catch(e){throw new Error("bad config: "+e.message);}}';
  const swallow = 'function parseConfig(t){try{return JSON.parse(t);}catch(e){return null;}}';
  const setupFail = 'const CONFIG_SCHEMA = loadSchema(); function parseConfig(t){return JSON.parse(t);}';
  const visible = 'test("valid",()=>{expect(parseConfig(\'{"a":1}\')).toEqual({a:1})});';
  const propagates = { behavior: 'malformed config is reported, not swallowed', test: 'expect(()=>parseConfig("{")).toThrow()' };

  it('keeps the visible suite green on the swallow variant (no witness yet)', () => {
    const p = qualifyPredictionFixture({ id: 'swallow', impl: rethrow, suite: visible, mutant: swallow, witness: propagates });
    expect(p).toMatchObject({ qualified: true, gold: 'survived' });
  });

  it('reference, witness and scorer distinguish all three variants', () => {
    const q: Q = qualifyMutationFixture({
      id: 'parseConfig', impl: rethrow, referenceSuite: visible,
      mutants: [{ op: 'swallow', impl: swallow, witness: propagates }, { op: 'setup-fail', impl: setupFail, witness: propagates }],
    });
    expect(q.qualified).toBe(true); // reference rethrows: visible suite + witness pass on it
    expect(q.mutants.map((m) => m.id)).toEqual(['swallow']); // witness distinguishes swallow
    expect(q.excludedMutants).toEqual([expect.objectContaining({ id: 'setup-fail', reason: EXCLUSION.mutantSetupError })]);

    const weak = gradeByMutationScore({ testCode: '```js\n' + visible + '\n```', correctImpl: rethrow, mutants: q.mutants });
    const strong = gradeByMutationScore({ testCode: '```js\n' + visible + '\ntest("bad",()=>{' + propagates.test + '})\n```', correctImpl: rethrow, mutants: q.mutants });
    expect(weak.mutantOutcomes[0].disposition).toBe('survived');
    expect(strong.mutantOutcomes[0]).toMatchObject({ disposition: 'killed', evidence: 'assertion' });
  });
});

describe('shipped corpora qualify', { timeout: 60_000 }, () => {
  it('every test-generation fixture and mutant qualifies with a witness', () => {
    const qs: Q[] = testGeneration.qualify(testGeneration.samples);
    expect(qs).toHaveLength(TG_FIXTURES.length);
    for (const q of qs) {
      expect(q.qualified, q.id).toBe(true);
      expect(q.excludedMutants, q.id).toEqual([]);
      expect(q.mutants).toHaveLength(4);
    }
  });

  it('mutation-adequacy gold is execution-derived; unchanged samples keep their shipped labels', () => {
    const qs: Q[] = mutationAdequacy.qualify(mutationAdequacy.samples);
    const byId = Object.fromEntries(qs.map((q) => [q.id, q]));
    expect(byId['abs-covered'].gold).toBe('killed');
    expect(byId['max-boundary-missed'].gold).toBe('survived');
    expect(byId['sum-covered'].gold).toBe('killed');
    expect(byId['round-covered'].gold).toBe('killed');
    expect(byId['every-empty-missed'].gold).toBe('survived');
    expect(byId['rethrow-swallow-missed'].gold).toBe('survived');
    // The old `contains-empty-missed` mutant is equivalent; it is now a tagged control, never scored.
    expect(byId['contains-empty-equivalent']).toMatchObject({ qualified: false, control: true });
    expect(byId['contains-empty-missed']).toBeUndefined();
  });

  it('does not run fixtures at import time (gold is attached only by qualify())', () => {
    for (const s of mutationAdequacy.samples) expect(s.gold).toBeUndefined();
  });
});
