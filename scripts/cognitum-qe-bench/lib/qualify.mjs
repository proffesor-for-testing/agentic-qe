// qualify.mjs — fixture qualification BEFORE any model call (#1522 P0).
//
// A curated mutation fixture only enters the scored set when execution shows it
// is what it claims to be:
//   * the reference implementation loads and its curated suite is NONEMPTY and
//     passes (an empty or failing baseline can't anchor anything);
//   * every scored mutant loads, and its WITNESS — a small reviewed test of a
//     documented behaviour — passes on the reference and fails, inside an
//     executed test, on the mutant (so the mutant is provably non-equivalent);
//   * an intentional equivalent/no-op mutant is tagged `equivalent: true`, kept
//     as a separate CONTROL (never scored), and its `agreement` test must pass
//     on both reference and mutant.
// Anything else is excluded with a typed reason, costs zero model calls, and is
// still visible in the report counts. Fixture identity (content hashes) is
// returned so a report can bind its numbers to the exact fixtures used.
import { createHash } from 'node:crypto';
import { runSuite, RUN_STATUS } from './execute.mjs';
import { runSuiteAgainst } from './grade.mjs';

export const EXCLUSION = Object.freeze({
  emptyReferenceSuite: 'empty_reference_suite',
  referenceSuiteFails: 'reference_suite_fails',
  referenceLoadError: 'reference_load_error',
  referenceRunnerError: 'reference_runner_error',
  witnessFailsOnReference: 'witness_fails_on_reference',
  missingWitness: 'missing_witness',
  malformedMutant: 'malformed_mutant',
  mutantSetupError: 'mutant_setup_error',
  witnessDoesNotDistinguish: 'witness_does_not_distinguish',
  controlNotEquivalent: 'control_not_equivalent',
  mutantTimeout: 'mutant_timeout',
  mutantRunnerError: 'mutant_runner_error',
  noQualifiedMutants: 'no_qualified_mutants',
  goldUndetermined: 'gold_undetermined',
});

/** Short, stable content hash (sha256, 16 hex) of any JSON-serialisable value. */
export function contentHash(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

const witnessTest = (name, body) => `test(${JSON.stringify(name)}, () => { ${body} });`;

/**
 * Qualify one reference implementation + curated suite + mutant set.
 * @param {{ id: string, impl: string, referenceSuite: string, mutants: Array<{id?:string, op?:string, impl:string, witness?:{behavior:string,test:string}, equivalent?:boolean, agreement?:string}> }} fx
 * @returns {{ id, hash, qualified: boolean, reason?: string, detail?: string, mutants: object[], excludedMutants: object[], controls: object[] }}
 */
export function qualifyMutationFixture(fx, { timeoutMs } = {}) {
  const hash = contentHash(fx);
  const res = { id: fx.id, hash, qualified: false, mutants: [], excludedMutants: [], controls: [] };
  const mutantId = (m) => m.id || m.op;

  // 1. Baseline: curated suite + every witness/agreement on the reference, in one child.
  const probes = fx.mutants.map((m) => (m.equivalent ? m.agreement : m.witness?.test)).map((t, i) => (t ? witnessTest(`__probe__${i}`, t) : '')).join('\n');
  const base = runSuite({ impl: fx.impl, tests: `${fx.referenceSuite || ''}\n${probes}`, timeoutMs });
  const baseFail = baselineFailure(base);
  if (baseFail) return { ...res, ...baseFail };
  const suiteResults = base.results.filter((r) => !r.name.startsWith('__probe__'));
  if (!suiteResults.length) return { ...res, reason: EXCLUSION.emptyReferenceSuite, detail: 'reference suite declares no tests' };
  const failing = suiteResults.filter((r) => r.outcome !== 'pass');
  if (failing.length) return { ...res, reason: EXCLUSION.referenceSuiteFails, detail: `reference suite fails on the reference: ${failing.map((r) => r.name).join(',')}` };
  const probeOk = new Map(base.results.filter((r) => r.name.startsWith('__probe__')).map((r) => [Number(r.name.slice(9)), r.outcome === 'pass']));

  // 2. Each mutant: witness must distinguish it (or agreement must hold for a control).
  fx.mutants.forEach((m, i) => {
    const id = mutantId(m);
    const exclude = (reason, detail) => res.excludedMutants.push({ id, reason, detail });
    const body = m.equivalent ? m.agreement : m.witness?.test;
    if (!body) return exclude(EXCLUSION.missingWitness, m.equivalent ? 'equivalent control has no agreement test' : 'scored mutant has no witness');
    if (!probeOk.get(i)) return exclude(EXCLUSION.witnessFailsOnReference, `${m.equivalent ? 'agreement' : 'witness'} test fails on the reference`);
    const run = runSuite({ impl: m.impl, tests: witnessTest('witness', body), timeoutMs });
    const loadFail = mutantLoadFailure(run);
    if (loadFail) return exclude(loadFail, run.detail);
    const outcome = run.results[0]?.outcome;
    if (m.equivalent) {
      if (outcome !== 'pass') return exclude(EXCLUSION.controlNotEquivalent, 'agreement test differs on the tagged-equivalent mutant');
      return res.controls.push({ id, behavior: m.witness?.behavior ?? m.note ?? 'equivalent control' });
    }
    if (outcome === 'pass') return exclude(EXCLUSION.witnessDoesNotDistinguish, `witness "${m.witness.behavior}" passes on the mutant`);
    res.mutants.push({ ...m, id, witnessEvidence: outcome });
  });

  if (!res.mutants.length) return { ...res, reason: EXCLUSION.noQualifiedMutants, detail: 'no scored mutant survived qualification' };
  return { ...res, qualified: true };
}

/**
 * Qualify a mutation-adequacy (prediction) fixture: impl + suite + ONE mutant.
 * Gold is derived from the suite's typed outcome on the mutant: killed or
 * survived. Anything else (setup error, malformed mutant, timeout, ...) is an
 * excluded fixture — never a `killed` label.
 */
export function qualifyPredictionFixture(fx, { timeoutMs } = {}) {
  const q = qualifyMutationFixture({ id: fx.id, impl: fx.impl, referenceSuite: fx.suite, mutants: [{ id: fx.id, impl: fx.mutant, witness: fx.witness, equivalent: fx.equivalent, agreement: fx.agreement }] }, { timeoutMs });
  const base = { id: fx.id, hash: q.hash };
  if (q.controls.length) return { ...base, qualified: false, control: true, reason: 'equivalent_control', detail: q.controls[0].behavior, gold: 'survived' };
  if (!q.qualified) {
    const ex = q.excludedMutants[0];
    return { ...base, qualified: false, reason: ex?.reason || q.reason, detail: ex?.detail || q.detail };
  }
  const r = runSuiteAgainst(fx.mutant, fx.suite, { timeoutMs });
  if (r.outcome !== 'killed' && r.outcome !== 'survived') return { ...base, qualified: false, reason: EXCLUSION.goldUndetermined, detail: `suite outcome on mutant: ${r.outcome} — ${r.detail}` };
  return { ...base, qualified: true, gold: r.outcome, goldEvidence: r.detail };
}

function baselineFailure(run) {
  switch (run.status) {
    case RUN_STATUS.completed: return null;
    case RUN_STATUS.implSyntax:
    case RUN_STATUS.implSetupError:
      return { reason: EXCLUSION.referenceLoadError, detail: run.detail };
    case RUN_STATUS.suiteSyntax:
    case RUN_STATUS.suiteError:
      return { reason: EXCLUSION.referenceSuiteFails, detail: run.detail };
    default:
      return { reason: EXCLUSION.referenceRunnerError, detail: `${run.status}: ${run.detail}` };
  }
}

function mutantLoadFailure(run) {
  switch (run.status) {
    case RUN_STATUS.completed: return run.results.length === 1 ? null : EXCLUSION.mutantRunnerError;
    case RUN_STATUS.implSyntax: return EXCLUSION.malformedMutant;
    case RUN_STATUS.implSetupError: return EXCLUSION.mutantSetupError;
    case RUN_STATUS.timeout: return EXCLUSION.mutantTimeout;
    default: return EXCLUSION.mutantRunnerError;
  }
}
