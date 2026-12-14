// report.mjs — evidence-carrying aggregation and Pareto selection (#1522 P1).
//
// Row conservation, per task:
//   assigned  = qualified + excluded (fixture failed qualification) + controls
// and per policy:
//   qualified = scored + unavailable          (unavailable carries reasons)
//   attempted = rows that made a model call   (their cost is always kept)
// A policy with zero scored rows has quality "unavailable" — passRate/avgScore
// are null, never 0 or 1. Policy comparisons use the SHARED scored support (the
// samples every compared policy scored); when any policy is missing a qualified
// sample the pick and the affected pairs are "inconclusive".
//
// Reports are versioned. cognitum-qe.v1 run-records stay readable through
// readReport() as LEGACY results whose unavailable/invalid outcomes cannot be
// recovered from the original schema.
//
// cognitum-qe.v3 (#1529) records `graders.mutation`: the test-generation grader
// joins reference and mutant results by stable test identity and adds the
// unmatched_registration / ambiguous_registration dispositions (no kill credit).
// Row conservation and the qualified-mutant denominator are unchanged from v2.
// v2 records stay readable, marked with the index+name join they were graded by.
//
// cognitum-qe.v4 (#1525) keeps unknown cost unknown. A call without a price
// receipt has `priceUsd: null` and a `receipt` disposition; a row, policy or run
// with any unpriced call has `costUsd`/`totalCostUsd: null` next to its
// `knownCostUsd` subtotal and `unpricedCalls`. Every call carries its `role`
// (candidate, escalation, grader). The run carries a `spend` block (the ledger
// summary, reconciliation and entries) and `overall` gains the stop reason and
// cap overrun. v3 records stay readable with a note: they stored a missing
// receipt as $0, so their cost comparisons may be wrong.
//
// cognitum-qe.v5 (#1616) adds a versioned `replayContract` to every task entry
// (lib/replay.mjs): the quality bar, the policies, the assigned and qualified
// fixture IDs with their content hashes, a fingerprint of every completion, the
// source revision and the scorer identity, so an offline regrade can replay the
// run on the same population and bar. v4 records stay readable as they are; a
// regrade derives their contract from the fixture hashes and counts they carry.
export const SCHEMA_VERSION = 'cognitum-qe.v5';
export const LEGACY_SCHEMA_VERSIONS = Object.freeze(['cognitum-qe.v1']);
export const PRIOR_SCHEMA_VERSIONS = Object.freeze(['cognitum-qe.v2', 'cognitum-qe.v3']);
/** Versions whose costs keep unknown receipts unknown (#1525). */
export const COST_TRUSTED_SCHEMA_VERSIONS = Object.freeze(['cognitum-qe.v4', SCHEMA_VERSION]);
const INDEX_NAME_SCHEMA_VERSIONS = Object.freeze(['cognitum-qe.v2']);
export const INDEX_NAME_JOIN = 'index-name';

export const UNAVAILABLE = Object.freeze({
  notAttemptedBudgetCap: 'not_attempted:budget_cap',
  modelCallFailed: 'model_call_failed',
  budgetStop: 'budget_stop', // #1525: a P3 escalation was refused before dispatch
  callTimeout: 'call_timeout', // #1608: a model call got no complete response before the client deadline
});

/** A row's cost: known (a number, billed zero included) or unknown (null). Rows without a cost field are unknown. */
const rowCost = (r) => (typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) ? r.costUsd : null);
const rowKnown = (r) => rowCost(r) ?? (typeof r.knownCostUsd === 'number' ? r.knownCostUsd : 0);

/**
 * Aggregate one policy's rows for one task.
 * @param {object[]} rows  rows with { sampleId, scored, reason, pass, score, validity, emitted, costUsd, latencyMs, escalated }
 * @param {{ qualified: number, notAttempted?: number }} ctx
 */
export function aggregate(rows, { qualified, notAttempted = 0 }) {
  const scoredRows = rows.filter((r) => r.scored);
  const unavailableReasons = {};
  for (const r of rows) if (!r.scored) bump(unavailableReasons, r.reason || 'unknown');
  if (notAttempted > 0) unavailableReasons[UNAVAILABLE.notAttemptedBudgetCap] = notAttempted;
  const scored = scoredRows.length;
  const passes = scoredRows.filter((r) => r.pass).length;
  const passRate = scored ? passes / scored : null;
  // #1525: one unpriced row makes the total unknown; the known subtotal stays visible.
  const knownCost = rows.reduce((s, r) => s + rowKnown(r), 0);
  const unpricedRows = rows.filter((r) => rowCost(r) == null).length;
  const unpricedCalls = rows.reduce((s, r) => s + (rowCost(r) == null ? (r.unpricedCalls ?? 1) : 0), 0);
  const costComplete = unpricedRows === 0;
  const totalCost = costComplete ? knownCost : null;
  const avgCost = !rows.length ? 0 : (costComplete ? totalCost / rows.length : null);
  const lat = rows.map((r) => r.latencyMs || 0).sort((a, b) => a - b);
  const p = (q) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] : 0);
  const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const emittable = scoredRows.filter((r) => typeof r.emitted === 'boolean');
  return {
    qualified, attempted: rows.length, scored, unavailable: qualified - scored, unavailableReasons,
    quality: scored ? 'measured' : 'unavailable',
    n: scored, passes, passRate,
    avgScore: mean(scoredRows.filter((r) => typeof r.score === 'number').map((r) => r.score)),
    avgValidity: mean(scoredRows.filter((r) => typeof r.validity === 'number').map((r) => r.validity)),
    emissionRate: emittable.length ? emittable.filter((r) => r.emitted).length / emittable.length : null,
    totalCostUsd: totalCost, avgCostUsd: avgCost, knownCostUsd: knownCost, unpricedCalls, costComplete,
    costPer1kPasses: passes && costComplete ? (totalCost / passes) * 1000 : null,
    usdPerQuality: passRate && costComplete ? avgCost / passRate : null,
    latencyMs: { p50: p(0.5), p95: p(0.95) },
    escalationRate: rows.length ? rows.filter((r) => r.escalated).length / rows.length : 0,
  };
}

/**
 * Pareto pick on SHARED scored support: cheapest policy whose pass rate on the
 * shared samples clears `bar`; else the best one (and we say so). status is
 * "conclusive" only when every policy scored every qualified sample.
 *
 * #1536: the comparison unit is one scored row per (policy, sample). Support
 * counts unique sample IDs while averages count rows, so a repeated scored key
 * would silently reweight that sample. Such input is never picked from: the
 * result is "inconclusive" with policy null and the repeated keys listed.
 *
 * #1525: an unpriced row (costUsd null) is never ranked as cheap. A priced
 * policy is named cheapest only when its cost is below every unpriced clearing
 * policy's known subtotal (costs are never negative); otherwise the pick is
 * withheld (policy null, `costIncomplete` lists the unpriced policies). Pass
 * rates stay in `onSupport`.
 * @param {Record<string, { qualified:number, scored:number, rows: object[] }>} perPolicy
 */
export function paretoPick(perPolicy, bar) {
  const names = Object.keys(perPolicy);
  const duplicates = duplicateScoredKeys(perPolicy);
  const scoredIds = (p) => new Set(perPolicy[p].rows.filter((r) => r.scored).map((r) => r.sampleId));
  const sets = Object.fromEntries(names.map((p) => [p, scoredIds(p)]));
  const support = names.length ? [...sets[names[0]]].filter((id) => names.every((p) => sets[p].has(id))) : [];
  const qualified = names.length ? perPolicy[names[0]].qualified : 0;
  const pairs = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const [a, b] = [names[i], names[j]];
    const shared = [...sets[a]].filter((id) => sets[b].has(id)).length;
    pairs.push({ a, b, shared, qualified, status: qualified > 0 && shared === qualified ? 'complete' : 'inconclusive' });
  }
  if (duplicates.length) {
    const dupPolicies = new Set(duplicates.map((d) => d.policy));
    for (const pr of pairs) if (dupPolicies.has(pr.a) || dupPolicies.has(pr.b)) pr.status = 'inconclusive';
    return {
      status: 'inconclusive', policy: null, clearedBar: false, bar, support: support.length, qualified,
      reason: `duplicate scored rows: ${duplicates.map((d) => `${d.policy}/${d.sampleId}×${d.count}`).join(', ')} (one row per policy and sample)`,
      duplicates, pairs,
    };
  }
  if (!support.length) {
    return { status: 'inconclusive', policy: null, clearedBar: false, bar, support: 0, qualified, reason: 'no shared scored support', pairs };
  }
  const supportSet = new Set(support);
  const onSupport = names.map((p) => {
    const rows = perPolicy[p].rows.filter((r) => r.scored && supportSet.has(r.sampleId));
    const known = rows.reduce((s, r) => s + rowKnown(r), 0) / rows.length;
    const unpriced = rows.filter((r) => rowCost(r) == null).length;
    return [p, { passRate: rows.filter((r) => r.pass).length / rows.length, avgCostUsd: unpriced ? null : known, knownAvgCostUsd: known, unpricedRows: unpriced }];
  });
  const clears = onSupport.filter(([, a]) => a.passRate >= bar);
  const priced = clears.filter(([, a]) => a.avgCostUsd != null).sort((x, y) => x[1].avgCostUsd - y[1].avgCostUsd);
  const unpricedClears = clears.filter(([, a]) => a.avgCostUsd == null);
  const complete = support.length === qualified;
  if (unpricedClears.length && (!priced.length || unpricedClears.some(([, a]) => !(priced[0][1].avgCostUsd < a.knownAvgCostUsd)))) {
    const costIncomplete = unpricedClears.map(([p]) => p);
    return {
      status: 'inconclusive', policy: null, clearedBar: true, bar, support: support.length, qualified, onSupport: Object.fromEntries(onSupport),
      reason: `cheapest policy not established: ${costIncomplete.join(', ')} clear the bar with unpriced receipts on the shared support${complete ? '' : `; only ${support.length}/${qualified} qualified samples scored by every policy`}`,
      costIncomplete, pairs,
    };
  }
  const chosen = clears.length ? priced[0] : onSupport.slice().sort((x, y) => y[1].passRate - x[1].passRate)[0];
  return {
    status: complete ? 'conclusive' : 'inconclusive', policy: chosen[0], clearedBar: clears.length > 0, bar,
    support: support.length, qualified, onSupport: Object.fromEntries(onSupport),
    ...(complete ? {} : { reason: `only ${support.length}/${qualified} qualified samples scored by every policy` }),
    pairs,
  };
}

/** Read a run-record of any supported schema version. v1 is surfaced as legacy. */
export function readReport(report) {
  const v = report?.schemaVersion;
  if (v === SCHEMA_VERSION) return { ...report, legacy: false };
  if (v === 'cognitum-qe.v4') {
    return { ...report, legacy: false, notes: [...(report.notes || []), `${v} record: no replay contract was persisted (#1616); a regrade derives it from the recorded fixture hashes, counts and quality bar.`] };
  }
  if (PRIOR_SCHEMA_VERSIONS.includes(v)) {
    const costNote = `${v} record: a call without a price receipt was stored as $0 and the cap was only checked between samples (#1525). Its cost totals and cheapest-policy picks may be wrong; quality verdicts are unaffected.`;
    if (!INDEX_NAME_SCHEMA_VERSIONS.includes(v)) return { ...report, legacy: false, notes: [...(report.notes || []), costNote] };
    return {
      ...report, legacy: false, graders: { ...(report.graders || {}), mutation: INDEX_NAME_JOIN },
      notes: [...(report.notes || []), costNote, `${v} record: test-generation kills were joined by registration index + display name, so a kill may come from a test body that never passed on the reference (#1529). Regrade the frozen completions before comparing with ${SCHEMA_VERSION}.`],
    };
  }
  if (!LEGACY_SCHEMA_VERSIONS.includes(v)) throw new Error(`unsupported cognitum-qe report schemaVersion: ${v}`);
  return {
    ...report,
    legacy: true,
    perTask: (report.perTask || []).map((t) => ({
      ...t,
      counts: { assigned: t.samples ?? null, qualified: null, excluded: null, controls: null },
      perPolicy: Object.fromEntries(Object.entries(t.perPolicy || {}).map(([p, a]) => [p, {
        ...a, qualified: null, attempted: a.n ?? null, scored: a.n ?? null, unavailable: null, unavailableReasons: null,
        quality: 'legacy-unqualified',
      }])),
      paretoPick: { ...(t.paretoPick || {}), status: 'legacy' },
    })),
    notes: [...(report.notes || []), `${v} record read as LEGACY: fixtures were not qualified and runner/setup errors may have been scored as kills; unavailable outcomes cannot be recovered from this schema.`],
  };
}

/** Scored (policy, sampleId) keys that occur more than once. */
export function duplicateScoredKeys(perPolicy) {
  const out = [];
  for (const [policy, a] of Object.entries(perPolicy)) {
    const counts = new Map();
    for (const r of a.rows || []) if (r.scored) counts.set(r.sampleId, (counts.get(r.sampleId) || 0) + 1);
    for (const [sampleId, count] of counts) if (count > 1) out.push({ policy, sampleId, count });
  }
  return out;
}

function bump(o, k) { o[k] = (o[k] || 0) + 1; }
