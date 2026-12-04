// grade.mjs — the oracles. This is the QE-perspective differentiator: several
// tasks are graded by EXECUTION (delivered quality), which is strictly stronger
// than the LLM-judge (predicted quality) that ruflo's benches lean on. Each
// oracle returns { pass: 0|1, detail } and declares its provenance tier
// (ADR-121: oracle:test-exec > judge:llm > proxy:structural) so the run-record
// is honest about HOW each number was earned.
import { runSuite, RUN_STATUS, testKey } from './execute.mjs';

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
export const MUTANT_DISPOSITION = Object.freeze({
  killed: 'killed',
  survived: 'survived',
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
  emptySuite: 'empty_suite',      // generated suite declared zero tests
  noValidTests: 'no_valid_tests', // every test failed on the reference
  invalidFixture: 'invalid_fixture', // the fixture itself failed (should be caught by qualification)
  runnerError: 'runner_error',
  timeout: 'timeout',
});

export function gradeByMutationScore({ testCode, correctImpl, mutants, bar = 0.6, timeoutMs }) {
  const base = { provenance: PROVENANCE.execution, mutants: mutants.length };
  const code = extractCode(testCode);
  // emitted = the model produced runnable-looking test code at all. Kept separate
  // from mutation score so an instruction-following failure (no code) is not
  // conflated with a test-quality failure (weak tests).
  if (!code) return { ...base, pass: 0, score: 0, validity: 0, emitted: false, scored: true, outcome: ROW_OUTCOME.noCode, killed: 0, detail: 'no test code found in output (emission failure)' };
  if (!mutants.length) return { ...base, pass: 0, score: null, validity: null, emitted: true, scored: false, outcome: ROW_OUTCOME.invalidFixture, killed: 0, detail: 'no qualified mutants for this fixture' };

  let runCode = code;
  let onRef = runSuite({ impl: correctImpl, tests: runCode, timeoutMs });
  if (onRef.status === RUN_STATUS.suiteSyntax && runCode.lastIndexOf('});') > 0) {
    // Truncated mid-statement (a verbose model exceeded the token budget): trim to
    // the last COMPLETE test block so the parseable prefix still scores. Retry once.
    runCode = runCode.slice(0, runCode.lastIndexOf('});') + 3);
    onRef = runSuite({ impl: correctImpl, tests: runCode, timeoutMs });
  }
  const refFail = referenceFailure(onRef);
  if (refFail) return { ...base, pass: 0, score: refFail.scored ? 0 : null, validity: refFail.scored ? 0 : null, emitted: true, killed: 0, ...refFail };

  const total = onRef.results.length;
  if (total === 0) return { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.emptySuite, killed: 0, detail: 'suite declared no test cases (an empty suite is never a pass)' };
  const validKeys = new Set(onRef.results.map((r, i) => [testKey(r, i), r]).filter(([, r]) => r.outcome === 'pass').map(([k]) => k));
  const validity = validKeys.size / total;
  if (validKeys.size === 0) return { ...base, pass: 0, score: 0, validity: 0, emitted: true, scored: true, outcome: ROW_OUTCOME.noValidTests, killed: 0, detail: `all ${total} tests failed on the reference impl (invalid suite)` };

  const mutantOutcomes = mutants.map((m) => ({ id: m.id || m.op || 'mutant', ...classifyMutantRun(runSuite({ impl: m.impl, tests: runCode, timeoutMs }), validKeys) }));
  const counts = countDispositions(mutantOutcomes);
  const killed = counts.killed;
  const score = killed / mutants.length; // conservative: undecided mutants earn no credit
  const notKilled = mutantOutcomes.filter((m) => m.disposition !== MUTANT_DISPOSITION.killed).map((m) => `${m.id}(${m.disposition})`);
  return {
    ...base, pass: score >= bar ? 1 : 0, score, validity, emitted: true, killed,
    scored: true, outcome: ROW_OUTCOME.scored, mutantOutcomes, dispositionCounts: counts,
    detail: `mutation score ${killed}/${mutants.length}=${score.toFixed(2)}, validity ${validKeys.size}/${total}${notKilled.length ? `, not killed: ${notKilled.join(',')}` : ''}`,
  };
}

// Reference run of a GENERATED suite on a known-good (qualified) fixture.
function referenceFailure(run) {
  switch (run.status) {
    case RUN_STATUS.completed: return null;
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
 * Classify one mutant run. validKeys = tests that passed on the reference; when
 * omitted every executed test must have passed on the reference (curated suites).
 */
export function classifyMutantRun(run, validKeys = null) {
  switch (run.status) {
    case RUN_STATUS.completed: {
      const considered = run.results.map((r, i) => [testKey(r, i), r]).filter(([k]) => !validKeys || validKeys.has(k));
      if (!considered.length) return { disposition: MUTANT_DISPOSITION.runnerError, evidence: null, detail: 'no valid test executed against the mutant' };
      const hit = considered.find(([, r]) => r.outcome !== 'pass');
      if (hit) return { disposition: MUTANT_DISPOSITION.killed, evidence: hit[1].outcome, detail: `test "${hit[1].name}" failed (${hit[1].outcome})` };
      return { disposition: MUTANT_DISPOSITION.survived, evidence: null, detail: `${considered.length} valid test(s) passed` };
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
  return { pass: score >= (sample.bar ?? 0.7) ? 1 : 0, score, detail: parsed.comment || '', provenance: PROVENANCE.judge, ran: true, judgeCost: res.priceUsd ?? 0 };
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
