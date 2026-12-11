// grade.mjs — the oracles. This is the QE-perspective differentiator: several
// tasks are graded by EXECUTION (delivered quality), which is strictly stronger
// than the LLM-judge (predicted quality) that ruflo's benches lean on. Each
// oracle returns { pass: 0|1, detail } and declares its provenance tier
// (ADR-121: oracle:test-exec > judge:llm > proxy:structural) so the run-record
// is honest about HOW each number was earned.
import { runSuite, RUN_STATUS } from './execute.mjs';
import { analyzeSuite, identify, IDENTITY_ISSUE } from './identity.mjs';
import { assessLifecycle, scanLifecycle } from './lifecycle.mjs';

export const PROVENANCE = {
  execution: 'oracle:test-exec',
  labeled: 'oracle:labeled',
  structural: 'proxy:structural',
  judge: 'judge:llm',
};

// --- Execution oracle: MUTATION SCORE (ADR-aligned, mutation-testing/SKILL) ---
// Test-generation is the headline "can this model write GOOD tests" signal, so
// it is graded the way real mutation testing does, not by a single-mutant coin
// flip:
//   1. Give the model the IMPLEMENTATION and ask for a thorough suite.
//   2. Run EACH test independently (instrumented harness, lib/execute.mjs) — one
//      over-specified assertion is DROPPED, never fatal to the suite. "Valid
//      tests" = those that pass on the reference.
//   3. mutationScore = killed / qualified mutants. Mutants arrive PRE-QUALIFIED
//      (lib/qualify.mjs: each one loads and a reviewed witness distinguishes it
//      from the reference), so the denominator is fixed before any model call.
//   4. Report validity (valid/total) so "1 good test + noise" is visible.
//
// #1522 — outcomes are preserved, never collapsed. A mutant is KILLED only when a
// valid test, EXECUTED against the mutant, fails (assertion or exception inside
// the test body). A mutant that fails to load, a suite that throws outside any
// test, a timeout or a runner fault is recorded under its own disposition and
// earns NO credit. An empty suite is never a pass. Grader-side infrastructure
// faults on the reference make the row UNAVAILABLE (scored:false) instead of 0.
//
// #1529 — the reference-to-mutant join is by STABLE TEST IDENTITY (lib/identity.mjs),
// not by registration index + name. Only a case whose identity is stable and
// unique, and that passes in BOTH reference runs, is ELIGIBLE (a case that flips
// between the runs is `nondeterministic`). A mutant is killed only when an eligible case,
// matched exactly in the mutant run, fails there. When no matched case fails:
//   unmatched_registration  an eligible case is missing from the mutant run, or a
//                           stable case that never ran on the reference fails
//   ambiguous_registration  the only failures are in cases without a stable
//                           identity (unsnapshottable data, duplicates, dynamic
//                           sites, nondeterminism), or no case is eligible
//   survived                every eligible case matched and passed, and nothing
//                           else failed
// Both registration dispositions earn NO kill credit and stay in the fixed
// qualified-mutant denominator. They are limitations of the SUBMITTED suite, so
// the row stays scored:true (unlike runner/grader infrastructure faults).
//
// #1542 — lifecycle. The supported subset is a synchronous beforeEach
// (lib/lifecycle.mjs). A suite that uses afterEach, beforeAll, afterAll or async
// setup — statically anywhere in the executed text, or at runtime in ANY child —
// is decided as `unsupported_lifecycle`: scored, zero validity and zero kills, with
// a diagnostic naming the hook. It stays in the scored denominator, like
// invalid_suite. A use visible in the suite text decides the row even when the
// suite's own reference run fails (timeout, crash, signal, exit code, output
// flood, even an impl-setup failure the suite could fake); only a genuine spawn
// failure keeps the row unscored. A suite that replaces the harness's output
// primitive (run status `tampered`) in ANY child is an invalid suite: scored, zero.
// v3 (#1578): the results line and the harness's records no longer pass through
// suite-reachable hooks (toJSON, Array/Promise prototype methods), so a suite can
// no longer rewrite its own per-test outcomes. Honest suites grade the same as v2.
export const MUTATION_GRADER_REVISION = 'mutation-identity-lifecycle.v3';

export const MUTANT_DISPOSITION = Object.freeze({
  killed: 'killed',
  survived: 'survived',
  unmatchedRegistration: 'unmatched_registration',
  ambiguousRegistration: 'ambiguous_registration',
  invalidFixture: 'invalid_fixture',
  runnerError: 'runner_error',
  timeout: 'timeout',
});

// Row-level outcomes. scored:true outcomes count toward quality (the model's own
// output decided them); scored:false outcomes are unavailable evidence.
export const ROW_OUTCOME = Object.freeze({
  scored: 'scored',               // suite ran on the reference; mutation score computed
  noCode: 'no_code',              // model emitted no test code (instruction failure)
  invalidSuite: 'invalid_suite',  // generated suite malformed / crashed on the known-good fixture
  unsupportedLifecycle: 'unsupported_lifecycle', // suite uses a lifecycle hook the grader does not execute (#1542)
  emptySuite: 'empty_suite',      // generated suite declared zero tests
  noValidTests: 'no_valid_tests', // every test failed on the reference
  invalidFixture: 'invalid_fixture', // the fixture itself failed (should be caught by qualification)
  runnerError: 'runner_error',
  timeout: 'timeout',
});

// How reference and mutant results are joined. LEGACY reproduces the pre-#1529
// index+name join and exists only so regrade audits can compare both on the
// same executions; the benchmark never scores with it.
export const JOIN = Object.freeze({ identity: 'identity', legacyIndexName: 'legacy-index-name' });

export function gradeByMutationScore({ testCode, correctImpl, mutants, bar = 0.6, timeoutMs }) {
  return scoreMutationExecution(executeMutationSuite({ testCode, correctImpl, mutants, timeoutMs }), { bar, join: JOIN.identity });
}

/**
 * Run a generated suite on the reference and on every mutant (real children).
 * Returns either { final } (the row is decided before any mutant runs) or the
 * raw evidence for scoreMutationExecution().
 * keepUngated (offline regrade only): when the #1542 lifecycle gate decides the
 * row, keep executing as the pre-#1542 grader did and attach that evidence as
 * `ungated`, so an audit can show what the gate changed. `final` is unchanged.
 */
export function executeMutationSuite({ testCode, correctImpl, mutants, timeoutMs, keepUngated = false }) {
  const base = { provenance: PROVENANCE.execution, mutants: mutants.length, graderRevision: MUTATION_GRADER_REVISION };
  const code = extractCode(testCode);
  // emitted = the model produced runnable-looking test code at all. Kept separate
  // from mutation score so an instruction-following failure (no code) is not
  // conflated with a test-quality failure (weak tests).
  if (!code) return { final: { ...base, pass: 0, score: 0, validity: 0, emitted: false, scored: true, outcome: ROW_OUTCOME.noCode, killed: 0, detail: 'no test code found in output (emission failure)' } };
  if (!mutants.length) return { final: { ...base, pass: 0, score: null, validity: null, emitted: true, scored: false, outcome: ROW_OUTCOME.invalidFixture, killed: 0, detail: 'no qualified mutants for this fixture' } };

  // Static analysis first: the suite is executed in its INSTRUMENTED form (probe
  // arguments inserted) so reference and mutants run identical text.
  const prepare = (c) => { const analysis = analyzeSuite(c, correctImpl); return { analysis, execCode: analysis.ok ? analysis.instrumented : c }; };
  let runCode = code;
  let { analysis, execCode } = prepare(runCode);
  const run = (impl, tests = execCode) => runSuite({ impl, tests, timeoutMs, probeName: analysis.ok ? analysis.probeName : undefined });
  let onRef = run(correctImpl);
  if (onRef.status === RUN_STATUS.suiteSyntax && runCode.lastIndexOf('});') > 0) {
    // Truncated mid-statement (a verbose model exceeded the token budget): trim to
    // the last COMPLETE test block so the parseable prefix still scores. Retry once.
    runCode = runCode.slice(0, runCode.lastIndexOf('});') + 3);
    ({ analysis, execCode } = prepare(runCode));
    onRef = run(correctImpl);
  }
  if (onRef.status === RUN_STATUS.suiteSyntax && execCode !== runCode) {
    // Safety net: never let instrumentation turn a parseable suite into an invalid one.
    const raw = runSuite({ impl: correctImpl, tests: runCode, timeoutMs });
    if (raw.status !== RUN_STATUS.suiteSyntax) { onRef = raw; execCode = runCode; analysis = { ok: false, reason: 'instrumented suite did not parse' }; }
  }
  let gated = null;
  const gate = (decided) => { if (decided && !gated) gated = decided; return !!gated && !keepUngated; };
  const done = (exec) => (gated ? { ...gated, ungated: exec } : exec);
  const refFail = referenceFailure(onRef);
  // #1542: decided on the text actually executed (after truncation / raw fallback) and every completed run.
  const staticUses = scanLifecycle(runCode).uses;
  const unsupported = (runs) => {
    const life = assessLifecycle(staticUses, runs);
    return life ? { final: unsupportedLifecycleRow(base, life, onRef) } : null;
  };
  if (!graderFault(onRef)) {
    const early = unsupported(onRef.status === RUN_STATUS.completed ? [{ source: 'reference', run: onRef }] : []);
    if (gate(early)) return early;
  }
  if (refFail) return done({ final: { ...base, pass: 0, score: refFail.scored ? 0 : null, validity: refFail.scored ? 0 : null, emitted: true, killed: 0, ...refFail } });

  const total = onRef.results.length;
  if (total === 0) return done({ final: { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.emptySuite, killed: 0, detail: 'suite declared no test cases (an empty suite is never a pass)' } });
  if (!onRef.results.some((r) => r.outcome === 'pass')) return done({ final: { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.noValidTests, killed: 0, detail: `all ${total} tests failed on the reference impl (invalid suite)` } });

  // A second reference run (one extra child per graded suite): a case is eligible
  // only if it has the same identity and passes in BOTH runs.
  const onRefRepeat = run(correctImpl);
  const mutantRuns = mutants.map((m) => ({ id: m.id || m.op || 'mutant', run: run(m.impl) }));
  // A hook registered or made async only on some path (e.g. only under a mutant) still decides the row.
  const late = unsupported([{ source: 'reference', run: onRef }, { source: 'reference-repeat', run: onRefRepeat },
    ...mutantRuns.map(({ id, run: r }) => ({ source: `mutant:${id}`, run: r }))]);
  if (gate(late)) return late;
  const tampered = [onRefRepeat, ...mutantRuns.map((m) => m.run)].find((r) => r.status === RUN_STATUS.tampered);
  if (tampered) return done({ final: { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.invalidSuite, killed: 0, detail: `generated suite tampered with the harness in a later run: ${tampered.detail}` } });
  return done({ base, onRef, onRefRepeat, analysis, mutantRuns });
}

// Faults that are the grader's, not the suite's: the child could not be started.
// Output-limit errors (ENOBUFS) are suite faults (lib/execute.mjs: suite_error).
const GRADER_SPAWN_ERRORS = new Set(['spawn_failed', 'ENOENT', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'EPERM']);
function graderFault(run) {
  return run.status === RUN_STATUS.runnerError && GRADER_SPAWN_ERRORS.has(run.errorCode);
}

function unsupportedLifecycleRow(base, life, onRef) {
  const reference = onRef.status === RUN_STATUS.completed
    ? { status: onRef.status, tests: onRef.results.length, bodiesPassed: onRef.results.filter((r) => r.outcome === 'pass').length }
    : { status: onRef.status };
  return { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.unsupportedLifecycle, killed: 0,
    lifecycle: { ...life, reference }, detail: life.detail };
}

/** Score executed evidence with a join strategy (identity for the benchmark). */
export function scoreMutationExecution(exec, { bar = 0.6, join = JOIN.identity } = {}) {
  if (exec.final) return exec.final;
  const { base, onRef, onRefRepeat, analysis, mutantRuns } = exec;
  const total = onRef.results.length;
  const valid = onRef.results.filter((r) => r.outcome === 'pass').length;
  const reference = join === JOIN.identity ? referenceIdentity(onRef.results, analysis, onRefRepeat) : legacyReference(onRef.results);
  const classify = join === JOIN.identity ? (run) => classifyMutantRun(run, reference, analysis) : (run) => legacyClassify(run, reference);
  const mutantOutcomes = mutantRuns.map(({ id, run }) => ({ id, ...classify(run) }));
  const counts = countDispositions(mutantOutcomes);
  const killed = counts.killed;
  const score = killed / mutantRuns.length; // conservative: undecided mutants earn no credit
  const notKilled = mutantOutcomes.filter((m) => m.disposition !== MUTANT_DISPOSITION.killed).map((m) => `${m.id}(${m.disposition})`);
  const identity = join === JOIN.identity ? reference.summary : undefined;
  return {
    ...base, ...(join === JOIN.identity ? {} : { graderRevision: join }), pass: score >= bar ? 1 : 0, score, validity: valid / total, emitted: true, killed,
    scored: true, outcome: ROW_OUTCOME.scored, mutantOutcomes, dispositionCounts: counts, ...(identity ? { identity } : {}),
    detail: `mutation score ${killed}/${mutantRuns.length}=${score.toFixed(2)}, validity ${valid}/${total}${identity ? `, identifiable ${identity.eligible}/${valid}` : ''}${notKilled.length ? `, not killed: ${notKilled.join(',')}` : ''}`,
  };
}

// Reference run of a GENERATED suite on a known-good (qualified) fixture.
function referenceFailure(run) {
  switch (run.status) {
    case RUN_STATUS.completed: return null;
    case RUN_STATUS.tampered:
    case RUN_STATUS.suiteSyntax:
    case RUN_STATUS.suiteError:
      return { scored: true, outcome: ROW_OUTCOME.invalidSuite, detail: `generated suite unusable on the reference impl (${run.status}): ${run.detail}` };
    case RUN_STATUS.implSyntax:
    case RUN_STATUS.implSetupError:
      return { scored: false, outcome: ROW_OUTCOME.invalidFixture, detail: `reference impl failed to load (${run.status}): ${run.detail}` };
    case RUN_STATUS.timeout:
      return { scored: false, outcome: ROW_OUTCOME.timeout, detail: 'reference run timed out' };
    default:
      return { scored: false, outcome: ROW_OUTCOME.runnerError, detail: `runner error on reference: ${run.detail}` };
  }
}

/**
 * Reference-side identity: which passing cases are ELIGIBLE (stable + unique).
 * summary goes into the row so a reader can see how much of the suite counted.
 */
export function referenceIdentity(results, analysis, repeat = null) {
  const ids = identify(results, analysis);
  // Keys that passed in the repeated reference run (null run = nothing confirmed).
  const confirmed = new Set();
  if (repeat?.status === RUN_STATUS.completed) {
    const rids = identify(repeat.results, analysis);
    repeat.results.forEach((r, i) => { if (rids[i].stable && r.outcome === 'pass') confirmed.add(rids[i].key); });
  }
  const eligible = new Map();       // key -> name
  const known = new Set();          // stable keys seen on the reference, passing or not
  const duplicated = new Set();     // keys registered more than once on the reference
  const issues = {};
  let ambiguousValid = 0;
  const bump = (k) => { ambiguousValid += 1; issues[k] = (issues[k] || 0) + 1; };
  results.forEach((r, i) => {
    const id = ids[i];
    if (id.stable) known.add(id.key);
    else if (id.dupKey) duplicated.add(id.dupKey);
    if (r.outcome !== 'pass') return;
    if (!id.stable) bump(id.issue);
    else if (repeat && !confirmed.has(id.key)) { bump(IDENTITY_ISSUE.nondeterministic); duplicated.add(id.key); }
    else eligible.set(id.key, r.name);
  });
  return {
    eligible, known, duplicated,
    summary: { tests: results.length, valid: results.filter((r) => r.outcome === 'pass').length, eligible: eligible.size, ambiguousValid, issues,
      ...(analysis && !analysis.ok ? { analysis: analysis.reason } : {}) },
  };
}

const NAMES_CAP = 5;
const NAME_MAX = 120;
/** Test names are model-authored: strip control characters and truncate before export. */
export const safeName = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, NAME_MAX);
const capNames = (xs) => xs.slice(0, NAMES_CAP).map(safeName);

/**
 * Classify one mutant run. With a reference (from referenceIdentity) the join is
 * by stable identity (#1529); without one every executed test must have passed
 * on the reference (curated, qualified suites).
 */
export function classifyMutantRun(run, reference = null, analysis = null) {
  switch (run.status) {
    case RUN_STATUS.completed: {
      if (!reference) {
        if (!run.results.length) return { disposition: MUTANT_DISPOSITION.runnerError, evidence: null, detail: 'no valid test executed against the mutant' };
        const hit = run.results.find((r) => r.outcome !== 'pass');
        if (hit) return { disposition: MUTANT_DISPOSITION.killed, evidence: hit.outcome, detail: `test "${safeName(hit.name)}" failed (${hit.outcome})` };
        return { disposition: MUTANT_DISPOSITION.survived, evidence: null, detail: `${run.results.length} valid test(s) passed` };
      }
      return joinByIdentity(run.results, identify(run.results, analysis), reference);
    }
    case RUN_STATUS.implSyntax:
    case RUN_STATUS.implSetupError:
      return { disposition: MUTANT_DISPOSITION.invalidFixture, evidence: null, detail: `mutant failed to load (${run.status}): ${run.detail}` };
    case RUN_STATUS.timeout:
      return { disposition: MUTANT_DISPOSITION.timeout, evidence: null, detail: 'mutant run timed out' };
    default:
      return { disposition: MUTANT_DISPOSITION.runnerError, evidence: null, detail: `${run.status}: ${run.detail}` };
  }
}

function joinByIdentity(results, ids, reference) {
  const matched = [], matchedFailures = [], unmatchedFailures = [], ambiguousFailures = [], added = [];
  const present = new Set();
  results.forEach((r, i) => {
    const id = ids[i];
    const failed = r.outcome !== 'pass';
    if (id.stable && reference.eligible.has(id.key)) {
      present.add(id.key); matched.push(r);
      if (failed) matchedFailures.push(r);
    } else if (id.stable && reference.duplicated.has(id.key)) {
      // duplicated or nondeterministic on the reference: never evidence
      if (failed) ambiguousFailures.push(r);
    } else if (id.stable && reference.known.has(id.key)) {
      // the same case already failed on the reference: an invalid test, not evidence
    } else if (id.stable) {
      added.push(r.name);
      if (failed) unmatchedFailures.push(r);
    } else if (failed) ambiguousFailures.push(r);
  });
  const missing = [...reference.eligible].filter(([k]) => !present.has(k)).map(([, name]) => name);
  const registration = {
    matched: matched.length, matchedFailures: matchedFailures.length, missing: missing.length, added: added.length,
    unmatchedFailures: unmatchedFailures.length, ambiguousFailures: ambiguousFailures.length,
    names: { missing: capNames(missing), unmatchedFailures: capNames(unmatchedFailures.map((r) => r.name)), ambiguousFailures: capNames(ambiguousFailures.map((r) => r.name)) },
  };
  if (matchedFailures.length) {
    const hit = matchedFailures[0];
    return { disposition: MUTANT_DISPOSITION.killed, evidence: hit.outcome, detail: `test "${safeName(hit.name)}" failed (${hit.outcome})`, registration };
  }
  if (!reference.eligible.size) {
    return { disposition: MUTANT_DISPOSITION.ambiguousRegistration, evidence: null, detail: 'no reference-passing test has a stable identity', registration };
  }
  if (missing.length || unmatchedFailures.length) {
    return { disposition: MUTANT_DISPOSITION.unmatchedRegistration, evidence: null, detail: `registration changed: ${missing.length} reference-passing test(s) missing, ${unmatchedFailures.length} failing test(s) never ran on the reference`, registration };
  }
  if (ambiguousFailures.length) {
    return { disposition: MUTANT_DISPOSITION.ambiguousRegistration, evidence: null, detail: `${ambiguousFailures.length} failing test(s) have no stable identity`, registration };
  }
  return { disposition: MUTANT_DISPOSITION.survived, evidence: null, detail: `${matched.length} identified test(s) passed`, registration };
}

// --- legacy join (audit only) ---
const legacyKey = (r, i) => `${i}:${r.name}`;
function legacyReference(results) {
  return new Set(results.map((r, i) => [legacyKey(r, i), r]).filter(([, r]) => r.outcome === 'pass').map(([k]) => k));
}
function legacyClassify(run, validKeys) {
  if (run.status !== RUN_STATUS.completed) return classifyMutantRun(run);
  const considered = run.results.map((r, i) => [legacyKey(r, i), r]).filter(([k]) => validKeys.has(k));
  if (!considered.length) return { disposition: MUTANT_DISPOSITION.runnerError, evidence: null, detail: 'no valid test executed against the mutant' };
  const hit = considered.find(([, r]) => r.outcome !== 'pass');
  if (hit) return { disposition: MUTANT_DISPOSITION.killed, evidence: hit[1].outcome, detail: `test "${safeName(hit[1].name)}" failed (${hit[1].outcome})` };
  return { disposition: MUTANT_DISPOSITION.survived, evidence: null, detail: `${considered.length} valid test(s) passed` };
}

export function countDispositions(outcomes) {
  const c = Object.fromEntries(Object.values(MUTANT_DISPOSITION).map((d) => [d, 0]));
  for (const o of outcomes) c[o.disposition] += 1;
  return c;
}

/**
 * Run a CURATED suite against an implementation and report the typed outcome
 * (used by mutation-adequacy to derive execution-backed gold). Unlike the
 * pre-#1522 version, an empty suite is never `passed`, and setup errors,
 * malformed code, timeouts and runner faults are reported as such — never as a
 * failed (= killing) suite.
 * @returns {{ outcome: string, ran: boolean, passed: boolean, tests: number, detail: string, run: object }}
 */
export function runSuiteAgainst(implCode, suiteCode, opts) {
  // The pre-#1522 third argument was a harness string (always null in-tree); it is ignored.
  const timeoutMs = opts && typeof opts === 'object' ? opts.timeoutMs : undefined;
  const run = runSuite({ impl: implCode, tests: suiteCode, timeoutMs });
  if (run.status === RUN_STATUS.completed && run.results.length === 0) {
    return { outcome: 'empty_suite', ran: false, passed: false, tests: 0, detail: 'suite declared no tests', run };
  }
  const c = classifyMutantRun(run);
  const ran = run.status === RUN_STATUS.completed;
  return { outcome: c.disposition, ran, passed: ran && c.disposition === MUTANT_DISPOSITION.survived, tests: run.results.length, detail: c.detail, run };
}

// --- Labeled oracle ---------------------------------------------------------
// Exact-label or set-membership match against ground truth. Used where the QE
// task has a discrete correct answer (a severity class, an exploitability verdict,
// a root-cause class). We parse the model's declared label out of its output.
export function gradeLabel({ output, gold, choices }) {
  const got = extractLabel(output, choices);
  if (!got) return { pass: 0, detail: `no label in {${choices.join(',')}} found in output`, provenance: PROVENANCE.labeled, got: null };
  const pass = got === String(gold).toLowerCase() ? 1 : 0;
  return { pass, detail: pass ? `correct: ${got}` : `got ${got}, gold ${gold}`, provenance: PROVENANCE.labeled, got };
}

function extractLabel(output, choices) {
  const low = String(output).toLowerCase();
  // Prefer an explicit "VERDICT: x" / "label: x" line; else first choice mentioned.
  const tagged = low.match(/(?:verdict|label|answer|classification|severity)\s*[:=]\s*([a-z-]+)/);
  if (tagged && choices.map((c) => c.toLowerCase()).includes(tagged[1])) return tagged[1];
  for (const c of choices) if (new RegExp(`\\b${c.toLowerCase()}\\b`).test(low)) return c.toLowerCase();
  return null;
}

// --- Structural oracle ------------------------------------------------------
// Weakest (proxy) tier: the output must include the right tokens and avoid the
// wrong ones. For tasks like "name the uncovered branch" where an exact string
// oracle over identifiers is meaningful but not execution-backed.
export function gradeStructural({ output, mustInclude = [], mustNotInclude = [] }) {
  const low = String(output).toLowerCase();
  const missing = mustInclude.filter((t) => !low.includes(t.toLowerCase()));
  const banned = mustNotInclude.filter((t) => low.includes(t.toLowerCase()));
  const pass = missing.length === 0 && banned.length === 0 ? 1 : 0;
  return {
    pass,
    detail: pass ? 'all required tokens present, none banned' : `missing:[${missing}] banned:[${banned}]`,
    provenance: PROVENANCE.structural,
  };
}

// --- LLM-judge oracle (parameterizable tier) --------------------------------
// A rubric graded by a model. Crucially the judge tier is a PARAMETER — the
// whole experiment is comparing a cheap judge vs cognitum-high as judge — so the
// grader takes a `judge` callback bound to whatever key/tier the policy assigns.
// Two-stage (structural gate then rubric) mirrors ruflo benchmark-models-midtier.
export async function gradeByJudge({ output, sample, judge }) {
  const rubric = sample.rubric || [{ name: 'correct', weight: 1, desc: 'Is the answer correct and complete?' }];
  const prompt = [
    { role: 'system', content: 'You are a strict QE reviewer. Score each criterion 0, 0.5, or 1. Reply ONLY with JSON: {"scores":{"<name>":<0|0.5|1>},"comment":"..."}.' },
    { role: 'user', content: `TASK:\n${sample.task}\n\nCANDIDATE ANSWER:\n${output}\n\nGROUND TRUTH / REFERENCE:\n${sample.reference || '(none)'}\n\nRUBRIC:\n${rubric.map((r) => `- ${r.name} (w=${r.weight}): ${r.desc}`).join('\n')}` },
  ];
  const res = await judge(prompt);
  if (!res.ok) return { pass: 0, score: 0, detail: `judge failed: ${res.error}`, provenance: PROVENANCE.judge, ran: false };
  const parsed = parseJson(res.text);
  if (!parsed?.scores) return { pass: 0, score: 0, detail: 'judge returned unparseable JSON', provenance: PROVENANCE.judge, ran: false };
  let score = 0, wsum = 0;
  for (const r of rubric) { score += (parsed.scores[r.name] ?? 0) * r.weight; wsum += r.weight; }
  score = wsum ? score / wsum : 0;
  return { pass: score >= (sample.bar ?? 0.7) ? 1 : 0, score, detail: parsed.comment || '', provenance: PROVENANCE.judge, ran: true, judgeCost: typeof res.priceUsd === 'number' ? res.priceUsd : null };
}

// --- helpers ---------------------------------------------------------------
export function extractCode(text) {
  const s = String(text);
  let code = null;
  // 1. A properly closed fenced block (preferred).
  let m = s.match(/```(?:js|javascript|mjs|typescript|ts)?\s*([\s\S]*?)```/);
  if (m) code = m[1];
  // 2. An UNCLOSED fence (verbose model truncated mid-block): take to end.
  else if ((m = s.match(/```(?:js|javascript|mjs|typescript|ts)?\s*([\s\S]*)$/))) code = m[1];
  // 3. No fence, but the text is itself test-like.
  else if (/(?:^|\n)\s*(?:test|it|describe|expect|assert)\s*\(/.test(s)) code = s;
  if (code == null) return null; // model emitted no tests (an emission failure, not a quality one)
  // Strip lines that break inline execution — imports/requires/exports of the
  // helpers/impl we inline ourselves.
  return code
    .split('\n')
    .filter((l) => !/^\s*(import\s|export\s|(?:const|let|var)\s+\{[^}]*\}\s*=\s*require\(|.*=\s*require\()/.test(l))
    .join('\n')
    .trim();
}
function parseJson(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
