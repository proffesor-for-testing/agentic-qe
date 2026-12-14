// regrade.mjs — offline audit of the #1529 grader change on FROZEN completions.
//
// Each completion is executed ONCE (real children: reference + every qualified
// mutant) and that same evidence is scored twice: with the pre-#1529 index+name
// join and with the stable-identity join. No model calls, no spend. The summary
// reports changed dispositions, scored rows, the qualified-mutant denominators
// and the shared-support Pareto comparison under both graders.
//
// #1536 — the comparison unit is ONE row per (policy, qualified sample). Both
// input paths (--completions arrays and --report run-records) are normalized
// here and pass the same preflight BEFORE any completion executes: a repeated
// comparison key, identical or conflicting, rejects the whole input with a
// RegradeInputError naming the policy, sample and source row positions.
// Completion-only rows (no policy) and rows for unqualified samples are not
// comparison keys: they stay listed for diagnostics and outside the pick.
//
// #1542 — the legacy column is the pre-#1529 join WITHOUT the lifecycle gate (the
// suite keeps executing as the old grader did, on today's harness), and the current
// column applies it. A row the gate decided carries `lifecycle` (issues + uses), its
// outcome transition is counted in `summary.outcomeTransitions`, and the summary
// reports `unsupportedLifecycle` rows overall and per policy.
//
// #1616 — a `--report` regrade keeps the run's comparison contract (lib/replay.mjs):
// replayReport() checks the recorded fixtures and completions against the current
// corpus before anything executes, replays on the recorded qualified set (the
// denominator, even for rows whose completion is absent) with the recorded quality
// bar, and withholds the pick when the contract cannot be verified.
import { executeMutationSuite, scoreMutationExecution, JOIN, MUTATION_GRADER_REVISION } from './grade.mjs';
import { paretoPick, COST_TRUSTED_SCHEMA_VERSIONS } from './report.mjs';
import {
  COMPARISON, REPLAY_KIND, REPLAY_NOTE, contractFromReport, verifyContract, comparisonStatus, contractView, passBarOf, qualityBarOf,
} from './replay.mjs';

export class RegradeInputError extends Error {
  /** @param {string} message @param {{ code: string, duplicates?: object[], problems?: string[] }} details */
  constructor(message, details) {
    super(message);
    this.name = 'RegradeInputError';
    this.code = details.code;
    this.duplicates = details.duplicates ?? [];
    this.problems = details.problems ?? [];
  }
}

const NOT_OBJECT = Symbol('not-an-object');

/** #1525: the ledger's rule — a cost is a finite number >= 0, or it is unpriced (null). */
export const validCost = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
const COST_FIELDS = ['costUsd', 'knownCostUsd'];

/** Rows whose costUsd/knownCostUsd is present but not a finite number >= 0 (read as unpriced). */
export function invalidCosts(completions) {
  const out = [];
  (Array.isArray(completions) ? completions : []).forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    for (const field of COST_FIELDS) {
      if (c[field] != null && validCost(c[field]) == null) out.push({ source: c.source ?? `completions[${i}]`, field, value: c[field] });
    }
  });
  return out;
}

/** Normalize a `--completions` array; every row records its source position. */
export function completionsFromArray(list, source = 'completions') {
  if (!Array.isArray(list)) throw new RegradeInputError(`${source} must be a JSON array of { sampleId, text, policy?, label?, costUsd? }`, { code: 'invalid_input' });
  return list.map((c, i) => (c && typeof c === 'object' && !Array.isArray(c) ? { ...c, source: `${source}[${i}]` } : { [NOT_OBJECT]: true, source: `${source}[${i}]` }));
}

/**
 * #1525: records before cognitum-qe.v4 stored a missing price receipt as $0, so
 * their row costs are only LOWER bounds. Returns the warning for such a record.
 */
export function reportCostWarning(report) {
  const v = report?.schemaVersion;
  return COST_TRUSTED_SCHEMA_VERSIONS.includes(v) ? null
    : `${v ?? 'unversioned'} record: missing price receipts were stored as $0 (#1525); row costs are read as unpriced lower bounds, so no cheapest policy is named from them.`;
}

/** Normalize a bench run-record stored with --keep-completions. */
export function completionsFromReport(report) {
  const trusted = reportCostWarning(report) == null;
  // v4 rows carry costUsd (null when unpriced) and knownCostUsd; older rows' costs are lower bounds only.
  // Values pass through as recorded: invalidCosts() reports bad ones and regradeCompletions() reads them as unpriced.
  const costOf = (row) => (trusted
    ? { costUsd: row.costUsd ?? null, knownCostUsd: row.knownCostUsd ?? validCost(row.costUsd) ?? 0 }
    : { costUsd: null, knownCostUsd: row.costUsd ?? 0 });
  const tasks = Array.isArray(report?.perTask) ? report.perTask : [];
  const ti = tasks.findIndex((t) => t?.task === 'test-generation');
  if (ti < 0) throw new RegradeInputError('report has no test-generation task', { code: 'invalid_input' });
  const out = [];
  for (const [policy, a] of Object.entries(tasks[ti].perPolicy || {})) {
    (a?.rows || []).forEach((row, j) => {
      if (typeof row?.completion === 'string') {
        out.push({ sampleId: row.sampleId, policy, label: policy, text: row.completion, ...costOf(row), recorded: recordedOutcome(row),
          source: `perTask[${ti}].perPolicy[${JSON.stringify(policy)}].rows[${j}]` });
      }
    });
  }
  if (!out.length) throw new RegradeInputError('report rows carry no completion text (run the bench with --keep-completions)', { code: 'invalid_input' });
  return out;
}

/** The outcome the run itself recorded for a row, kept next to the replayed one. */
const recordedOutcome = (row) => ({ scored: row.scored ?? null, pass: row.pass ?? null, score: row.score ?? null, outcome: row.outcome ?? null });

/**
 * Shared preflight (#1536). Pure: executes nothing. Validates row shape and
 * finds repeated comparison keys (policy + qualified sample).
 * @returns {{ ok: boolean, problems: string[], duplicates: Array<{ policy: string, sampleId: string, rows: string[], identical: boolean }> }}
 */
export function preflightCompletions({ samples, completions }) {
  const problems = [];
  if (!Array.isArray(completions)) return { ok: false, problems: ['completions must be an array'], duplicates: [] };
  const qualified = new Set(samples.map((s) => s.id));
  const keys = new Map();
  completions.forEach((c, i) => {
    const at = c?.source ?? `completions[${i}]`;
    if (!c || typeof c !== 'object' || c[NOT_OBJECT]) { problems.push(`${at}: not an object`); return; }
    if (typeof c.sampleId !== 'string' || !c.sampleId) problems.push(`${at}: sampleId must be a non-empty string`);
    if (typeof c.text !== 'string') problems.push(`${at}: text must be a string`);
    if (c.policy != null && (typeof c.policy !== 'string' || !c.policy)) problems.push(`${at}: policy must be a non-empty string when present`);
    if (typeof c.policy !== 'string' || !c.policy || !qualified.has(c.sampleId)) return; // not a comparison key
    const k = JSON.stringify([c.policy, c.sampleId]);
    if (!keys.has(k)) keys.set(k, []);
    keys.get(k).push({ at, c });
  });
  const duplicates = [];
  for (const group of keys.values()) {
    if (group.length < 2) continue;
    const [first] = group;
    const same = (x) => x.c.text === first.c.text && (x.c.costUsd ?? null) === (first.c.costUsd ?? null);
    duplicates.push({ policy: first.c.policy, sampleId: first.c.sampleId, rows: group.map((g) => g.at), identical: group.every(same) });
  }
  return { ok: !problems.length && !duplicates.length, problems, duplicates };
}

/** Human-readable diagnostic for a failed preflight. */
export function describePreflight({ problems, duplicates }) {
  return [
    ...problems,
    ...duplicates.map((d) => `duplicate comparison row: policy ${JSON.stringify(d.policy)} × sample ${JSON.stringify(d.sampleId)} appears ${d.rows.length} times (${d.identical ? 'identical' : 'conflicting'}) at ${d.rows.join(', ')}`),
  ].join('\n');
}

const brief = (g) => ({
  scored: g.scored, outcome: g.outcome, pass: g.pass, score: g.score, killed: g.killed ?? 0,
  mutants: g.mutants, dispositionCounts: g.dispositionCounts ?? null,
});

/**
 * @param {{ samples: Array<{ id: string, impl: string, mutants: object[] }>,
 *   completions: Array<{ sampleId: string, text: string, policy?: string, label?: string, costUsd?: number, source?: string }>,
 *   bar?: number, qualityBar?: number, timeoutMs?: number, policies?: string[] }} opts
 * `policies` fixes the compared policies (a replay passes the recorded ones, so a
 * policy whose completions are all absent still counts, with no support).
 * @throws {RegradeInputError} before executing anything when the input repeats a
 *   (policy, qualified sample) comparison key or a row is malformed.
 */
export function regradeCompletions({ samples, completions, bar = 0.6, qualityBar = 0.8, timeoutMs, policies }) {
  // Preflight first: nothing is executed for an input that would be rejected.
  const pre = preflightCompletions({ samples, completions });
  if (!pre.ok) {
    throw new RegradeInputError(`regrade input rejected before execution (one row per policy and qualified sample, #1536):\n${describePreflight(pre)}`,
      { code: pre.duplicates.length ? 'duplicate_comparison_rows' : 'invalid_input', duplicates: pre.duplicates, problems: pre.problems });
  }
  const byId = new Map(samples.map((s) => [s.id, s]));
  const rows = [];
  for (const c of completions) {
    const meta = { sampleId: c.sampleId, policy: c.policy ?? null, label: c.label ?? null, costUsd: validCost(c.costUsd),
      ...(validCost(c.knownCostUsd) != null ? { knownCostUsd: c.knownCostUsd } : {}), ...(c.source ? { source: c.source } : {}),
      ...(c.recorded ? { recorded: c.recorded } : {}) };
    const s = byId.get(c.sampleId);
    if (!s) { rows.push({ ...meta, skipped: 'sample is not a qualified fixture' }); continue; }
    const exec = executeMutationSuite({ testCode: c.text, correctImpl: s.impl, mutants: s.mutants, timeoutMs, keepUngated: true });
    const legacy = scoreMutationExecution(exec.ungated ?? exec, { bar, join: JOIN.legacyIndexName });
    const current = scoreMutationExecution(exec, { bar, join: JOIN.identity });
    const changes = current.mutantOutcomes && legacy.mutantOutcomes
      ? current.mutantOutcomes.map((m, i) => ({ id: m.id, from: legacy.mutantOutcomes[i].disposition, to: m.disposition })).filter((x) => x.from !== x.to)
      : [];
    const lifecycle = current.lifecycle ? { issues: current.lifecycle.issues, totalUses: current.lifecycle.totalUses, uses: current.lifecycle.uses } : null;
    rows.push({ ...meta, legacy: brief(legacy), current: { ...brief(current), identity: current.identity ?? null }, lifecycle, changes });
  }
  return { graders: { legacy: JOIN.legacyIndexName, current: MUTATION_GRADER_REVISION }, rows, summary: summarize(rows, samples, qualityBar, policies) };
}

function summarize(rows, samples, qualityBar, fixedPolicies) {
  const graded = rows.filter((r) => !r.skipped);
  const side = (k) => {
    const scored = graded.filter((r) => r[k].scored);
    return {
      scored: scored.length, passes: scored.filter((r) => r[k].pass).length,
      killed: scored.reduce((s, r) => s + r[k].killed, 0),
      qualifiedMutants: scored.reduce((s, r) => s + r[k].mutants, 0), // the fixed denominator
      avgScore: scored.length ? scored.reduce((s, r) => s + (r[k].score ?? 0), 0) / scored.length : null,
    };
  };
  const transitions = {};
  for (const r of graded) for (const c of r.changes) transitions[`${c.from}→${c.to}`] = (transitions[`${c.from}→${c.to}`] || 0) + 1;
  const outcomeTransitions = {};
  for (const r of graded) if (r.legacy.outcome !== r.current.outcome) { const k = `${r.legacy.outcome}→${r.current.outcome}`; outcomeTransitions[k] = (outcomeTransitions[k] || 0) + 1; }
  const gatedRows = graded.filter((r) => r.lifecycle);
  const byPolicy = {};
  for (const r of gatedRows) { const p = r.policy ?? '(none)'; byPolicy[p] = (byPolicy[p] || 0) + 1; }
  const unsupportedLifecycle = { rows: gatedRows.length, byPolicy };
  const policies = fixedPolicies ?? [...new Set(graded.map((r) => r.policy).filter(Boolean))];
  const pick = (k) => {
    if (!policies.length) return null;
    const per = Object.fromEntries(policies.map((p) => [p, {
      qualified: samples.length,
      rows: graded.filter((r) => r.policy === p).map((r) => ({ sampleId: r.sampleId, scored: r[k].scored, pass: r[k].pass, costUsd: r.costUsd, knownCostUsd: r.knownCostUsd })),
    }]));
    const { status, policy, support, qualified, clearedBar, bar: pickBar, reason, costIncomplete } = paretoPick(per, qualityBar);
    return { status, policy, support, qualified, clearedBar, bar: pickBar, ...(reason ? { reason } : {}), ...(costIncomplete ? { costIncomplete } : {}) };
  };
  return {
    completions: rows.length, regraded: graded.length, skipped: rows.length - graded.length,
    changedRows: graded.filter((r) => r.changes.length || r.legacy.pass !== r.current.pass || r.legacy.score !== r.current.score).length,
    transitions, outcomeTransitions, unsupportedLifecycle, legacy: side('legacy'), current: side('current'),
    pick: policies.length ? { legacy: pick('legacy'), current: pick('current') } : null,
  };
}

/**
 * #1616 — replay a run-record under its comparison contract.
 *
 * Order: normalize the completions and the contract (pure), then verify the
 * recorded fixture identities, hashes and completion fingerprints against the
 * current corpus (fixture code only), and only then execute completions.
 *   verified      replayed on the recorded qualified set with the recorded bars;
 *                 the picks are comparable with the run's own.
 *   drifted / inconsistent
 *                 nothing executes: `refused: true` with the diagnostics, unless
 *                 `exploratory`, which replays on the effective contract (the
 *                 recorded fixtures that still exist and qualify).
 *   unverified    (no metadata) replayed on today's corpus for per-row
 *                 diagnostics; picks withheld unless `exploratory`.
 * Exploratory picks keep their numbers but have status `exploratory`, never a
 * comparable `conclusive`. Absent completions stay in the denominator and only
 * reduce support (`missingCompletions`).
 * @param {{ report: object, task: object, exploratory?: boolean, timeoutMs?: number, currentRevision?: string|null }} opts
 * @throws {RegradeInputError} for unusable input (no rows, duplicates, malformed rows), before anything executes.
 */
export function replayReport({ report, task, exploratory = false, timeoutMs, currentRevision = null }) {
  const completions = completionsFromReport(report);
  const norm = contractFromReport(report, task.id);
  const contract = norm.contract;
  // #1536 first: a repeated or malformed row rejects the input (exit 2) whatever the contract says.
  if (contract) {
    const pre = preflightCompletions({ samples: contract.qualifiedIds.map((id) => ({ id })), completions });
    if (!pre.ok) {
      throw new RegradeInputError(`regrade input rejected before execution (one row per policy and qualified sample, #1536):\n${describePreflight(pre)}`,
        { code: pre.duplicates.length ? 'duplicate_comparison_rows' : 'invalid_input', duplicates: pre.duplicates, problems: pre.problems });
    }
  }
  const verification = contract ? verifyContract(contract, task, completions) : null;
  const diagnostics = [...norm.diagnostics, ...(verification?.diagnostics ?? [])];
  const status = comparisonStatus(contract, diagnostics);
  const comparable = status === COMPARISON.verified;
  const recorded = contractView(contract);
  const scorers = { recorded: contract?.scorer ?? null, legacy: JOIN.legacyIndexName, current: MUTATION_GRADER_REVISION };
  const base = { status, comparable, kind: REPLAY_KIND, note: REPLAY_NOTE, contractSource: norm.source, diagnostics, recorded };

  if ((status === COMPARISON.drifted || status === COMPARISON.inconsistent) && !exploratory) {
    return { refused: true, comparison: { ...base, effective: null, decision: 'withheld: the recorded comparison contract does not hold; nothing was executed (pass --exploratory to replay on the effective contract)' } };
  }
  // The population: the verified recorded set, the recorded fixtures still usable, or (no contract) today's corpus.
  const samples = contract && verification ? verification.samples
    : task.qualify(task.samples, { timeoutMs }).filter((q) => q.qualified).map((q) => q.sample);
  const qualityBar = contract ? contract.qualityBar : qualityBarOf(report);
  const passBar = passBarOf(contract);
  const policies = contract ? contract.policies : undefined;
  const result = regradeCompletions({ samples, completions, bar: passBar, qualityBar, timeoutMs, policies });

  const ids = samples.map((s) => s.id);
  const have = new Set(completions.map((c) => JSON.stringify([c.policy, c.sampleId])));
  const entry = report.perTask.find((t) => t?.task === task.id);
  const missingCompletions = [];
  for (const p of policies ?? Object.keys(entry?.perPolicy || {})) {
    for (const id of ids) {
      if (have.has(JSON.stringify([p, id]))) continue;
      const row = (entry?.perPolicy?.[p]?.rows || []).find((r) => r?.sampleId === id);
      missingCompletions.push({ policy: p, sampleId: id, recordedRow: row ? { scored: row.scored ?? null, reason: row.reason ?? null } : null });
    }
  }
  const finalStatus = comparable ? status : (exploratory ? COMPARISON.exploratory : status);
  const effective = {
    qualityBar, passBar, policies: policies ?? null, qualified: ids.length, qualifiedIds: ids,
    fixtureHashes: verification ? Object.fromEntries(ids.map((id) => [id, verification.currentHashes[id] ?? null])) : null,
    sourceRevision: currentRevision, scorers, rescoring: scorers.recorded?.id != null && scorers.recorded.id !== scorers.current,
  };
  const pick = result.summary.pick && {
    legacy: decide(result.summary.pick.legacy, finalStatus, comparable),
    current: decide(result.summary.pick.current, finalStatus, comparable),
    recorded: entry?.paretoPick ? briefPick(entry.paretoPick) : null,
  };
  return {
    ...result,
    summary: { ...result.summary, pick, missingCompletions },
    comparison: { ...base, status: finalStatus, ...(finalStatus === COMPARISON.exploratory ? { exploratoryFrom: status } : {}), effective,
      decision: comparable ? 'comparable: replayed on the recorded contract'
        : finalStatus === COMPARISON.exploratory ? 'exploratory: not comparable with the recorded run (see recorded vs effective)'
          : 'withheld: the comparison contract could not be verified (per-row diagnostics only; pass --exploratory to see picks)' },
  };
}

function decide(pick, status, comparable) {
  if (!pick || comparable) return pick;
  if (status === COMPARISON.exploratory) return { ...pick, status: COMPARISON.exploratory, computedStatus: pick.status };
  return { status: 'withheld', policy: null, reason: `comparison ${status}: no comparable policy decision` };
}

const briefPick = (p) => ({ status: p.status ?? null, policy: p.policy ?? null, clearedBar: p.clearedBar ?? null, bar: p.bar ?? null, support: p.support ?? null, qualified: p.qualified ?? null });

// A deterministic frozen set built from the fixtures themselves (no model):
//   strong          reference suite + one test per witness (genuine kills)
//   weak            the first reference test only
//   empty           no tests
//   branch-switch   #1529: the witness picks WHICH same-named test is registered
//   captured-data   one callback whose captured constant is computed by the witness
//   loop-witnesses  genuine witnesses registered through a loop closure
export function frozenCompletions(fixtures) {
  const fence = (code) => '```js\n' + code + '\n```';
  const out = [];
  for (const f of fixtures) {
    const w = f.mutants.map((m) => m.witness.test);
    const firstRef = f.referenceSuite.split(';')[0] + ';';
    const probe = (wt) => `(() => { try { (() => { ${wt}; })(); return true; } catch { return false; } })()`;
    const branch = f.mutants.map((m, i) => `if (${probe(m.witness.test)}) { test('result ${i}', () => { expect(1).toBe(1); }); } else { test('result ${i}', () => { expect(1).toBe(2); }); }`).join('\n');
    const captured = f.mutants.map((m, i) => `const k${i} = ${probe(m.witness.test)} ? 1 : 2;\ntest('k ${i}', () => { expect(k${i}).toBe(1); });`).join('\n');
    const loop = `const cases = [${w.map((t) => `() => { ${t}; }`).join(', ')}];\ncases.forEach((fn, i) => test('w' + i, () => fn()));`;
    const suites = {
      strong: [f.referenceSuite, ...w.map((t, i) => `test("w${i}",()=>{${t}})`)].join('\n'),
      weak: firstRef, empty: '// no tests', 'branch-switch': branch, 'captured-data': captured, 'loop-witnesses': loop,
    };
    // No model produced these rows, so nothing was billed: an explicit $0, not an unknown cost (#1525).
    for (const [label, code] of Object.entries(suites)) out.push({ sampleId: f.id, policy: label, label, text: fence(code), costUsd: 0 });
  }
  return out;
}
