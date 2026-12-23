// bench.mjs — the benchmark core (policies → rows → report), separated from the
// CLI in run-bench.mjs so it can be driven end-to-end with stub completions and
// real child processes (#1522 acceptance). No env, argv or file I/O here.
//
// Order of operations per task:
//   1. select samples (assigned)
//   2. QUALIFY fixtures by execution — excluded fixtures and controls spend
//      ZERO model calls but stay visible in the counts
//   3. run each policy on qualified samples only; a failed model call or a grader
//      infrastructure fault makes the row UNAVAILABLE (cost kept), not 0
//   4. aggregate with conservation counts, pick on shared scored support
//
// #1525 — every model call goes through the run-scoped spend ledger
// (lib/ledger.mjs): admitted before dispatch (cap, unknown allowance, optional
// worst-case estimate), recorded after. A refused P3 escalation leaves a partial
// row (`budget_stop`, its cost kept); a refused first call leaves the sample not
// attempted. Unknown prices stay null; rows keep their known subtotal.
import { mockQuality } from './cognitum.mjs';
import { SCHEMA_VERSION, UNAVAILABLE, aggregate, paretoPick } from './report.mjs';
import { createLedger, reconcile } from './ledger.mjs';
import { buildReplayContract, fingerprint } from './replay.mjs';

/**
 * @param {{ tasks: object[], policies?: string[], client: { complete: Function }, mode: string,
 *   samples?: 'all'|number, qualityBar?: number, escalateBar?: number, maxCost?: number,
 *   keys?: { worker?: string, judge?: string }, revision?: string|null, mock?: boolean, onTask?: Function,
 *   keepCompletions?: boolean, runId?: string|null, estimateCallUsd?: Function, onLedgerEntry?: Function }} opts
 * keepCompletions stores each row's final completion text (`completion`) so the
 * run can be regraded offline later (regrade.mjs); off by default.
 * The cap is enforced in live mode. estimateCallUsd({ tier, messages, maxTokens, role })
 * returns a worst-case USD for one call (or null); onLedgerEntry receives each
 * ledger entry as it is appended.
 */
export async function runBench(opts) {
  const {
    tasks, policies = ['p1', 'p2', 'p3'], client, mode, samples: sampleSpec = 'all',
    qualityBar = 0.8, escalateBar = 0.7, maxCost = Infinity, keys = {}, revision = null, mock = false, onTask,
    keepCompletions = false, runId = null, estimateCallUsd = null, onLedgerEntry = null,
  } = opts;
  const keyForTier = (tier) => (tier === 'high' ? keys.judge : keys.worker);
  const resolved = {};
  const ledger = createLedger({ cap: maxCost, enforce: mode === 'live', runId, estimateCallUsd, onEntry: onLedgerEntry });
  const ctx = { client, keyForTier, keys, mock, escalateBar, resolved, ledger };

  const report = {
    schemaVersion: SCHEMA_VERSION, benchmarkRevision: revision, graders: {}, mode, startedAt: null,
    qualityBar, escalateBar, perTask: [], overall: {}, notes: [],
  };
  let rowsKnownUsd = 0, rowCalls = 0;
  let aborted = false;

  for (const task of tasks) {
    const n = sampleSpec === 'all' ? task.samples.length : Math.min(Number(sampleSpec), task.samples.length);
    const assignedSamples = task.samples.slice(0, n);
    const fx = qualifyTask(task, assignedSamples);
    const perPolicy = {};
    const fingerprints = {};
    for (const p of policies) {
      const rows = [];
      let notAttempted = 0;
      for (const sample of fx.qualifiedSamples) {
        if (ledger.stopped) { notAttempted += 1; aborted = true; continue; }
        const r = await RUNNERS[p]({ ...ctx, where: { task: task.id, policy: p, sampleId: sample.id } }, task, sample);
        if (r.notAttempted) { notAttempted += 1; aborted = true; continue; }
        for (const c of [...r.calls, ...r.graderCalls]) { rowCalls += 1; rowsKnownUsd += c.priceUsd ?? 0; }
        rows.push(r);
      }
      if (notAttempted) report.notes.push(`budget stop (${ledger.stopReason}) — ${notAttempted} ${task.id}/${p} sample(s) NOT ATTEMPTED (counted as unavailable)`);
      // Record a grader revision only when that grader actually decided a row.
      for (const r of rows) if (r.graderRevision) report.graders.mutation = r.graderRevision;
      fingerprints[p] = Object.fromEntries(rows.filter((r) => r.completion != null).map((r) => [r.sampleId, fingerprint(r.completion)]));
      // #1542: suites with unsupported lifecycle hooks stay scored (zero credit) and are counted next to the assigned rows.
      const unsupportedLifecycle = rows.filter((r) => r.outcome === 'unsupported_lifecycle').length;
      perPolicy[p] = { ...aggregate(rows, { qualified: fx.qualifiedSamples.length, notAttempted }), assigned: n, unsupportedLifecycle, rows: rows.map((r) => publicRow(r, keepCompletions)) };
    }
    const pick = paretoPick(perPolicy, qualityBar);
    const firstRow = perPolicy[policies[0]]?.rows?.[0];
    const entry = {
      task: task.id, title: task.title, oracle: task.oracleType, provenance: firstRow?.provenance || task.oracleType,
      samples: n,
      fixture: { hash: task.fixtureHash ?? null, samples: fx.hashes },
      counts: { assigned: n, qualified: fx.qualifiedSamples.length, excluded: fx.excluded.length, controls: fx.controls.length },
      excluded: fx.excluded, controls: fx.controls, excludedMutants: fx.excludedMutants, controlMutants: fx.controlMutants,
      perPolicy: roundPolicies(perPolicy), paretoPick: pick,
      // #1616: what an offline regrade must replay — the population, the bar and the evidence identities.
      replayContract: buildReplayContract({ task, qualityBar, policies, assignedIds: assignedSamples.map((s) => s.id),
        qualifiedIds: fx.qualifiedSamples.map((s) => s.id), fixtureHashes: fx.hashes, completions: fingerprints, revision }),
    };
    report.perTask.push(entry);
    if (onTask) onTask(task, perPolicy, pick, entry);
  }
  const s = ledger.summary();
  const reconciled = reconcile({ ledgerCalls: s.calls, ledgerKnownUsd: s.knownUsd, rowCalls, rowsKnownUsd: round6(rowsKnownUsd) });
  report.spend = ledger.close(reconciled);
  if (!reconciled.ok) report.notes.push(`spend ledger does NOT reconcile with the rows: ${JSON.stringify(reconciled)}`);
  report.overall = {
    totalCostUsd: s.totalUsd, knownCostUsd: s.knownUsd, unpricedCalls: s.unpricedCalls, timedOutCalls: s.timedOutCalls, costComplete: s.complete,
    // aborted whenever dispatch was stopped, whichever call (candidate, escalation, grader) was refused.
    aborted: aborted || s.stopReason != null, stopReason: s.stopReason, cap: s.cap, overrunUsd: s.overrunUsd,
  };
  if (s.timedOutCalls) report.notes.push(`${s.timedOutCalls} call(s) timed out before a complete response (unpriced: the provider may still bill them)`);
  if (s.stopReason) report.notes.push(`dispatch stopped: ${s.stopReason} — ${s.stopDetail}`);
  if (s.overrunUsd) report.notes.push(`known spend $${s.knownUsd} overran the $${s.cap} cap by $${s.overrunUsd} (a call's price is only known after it returns)`);
  if (!s.complete) report.notes.push(`${s.unpricedCalls} call(s) had no price receipt: total cost unknown, known subtotal $${s.knownUsd}`);
  report.resolvedModels = resolved;
  return report;
}

// Qualify the assigned samples. Tasks without qualify() treat every sample as qualified.
function qualifyTask(task, assignedSamples) {
  if (typeof task.qualify !== 'function') {
    return { qualifiedSamples: assignedSamples, excluded: [], controls: [], excludedMutants: [], controlMutants: [], hashes: {} };
  }
  const results = task.qualify(assignedSamples);
  const out = { qualifiedSamples: [], excluded: [], controls: [], excludedMutants: [], controlMutants: [], hashes: {} };
  for (const q of results) {
    out.hashes[q.id] = q.hash;
    if (q.qualified) out.qualifiedSamples.push(q.sample);
    else if (q.control) out.controls.push({ sampleId: q.id, reason: q.reason, detail: q.detail });
    else out.excluded.push({ sampleId: q.id, reason: q.reason, detail: q.detail });
    // Mutant-level evidence inside a fixture (scored mutants are only the qualified ones).
    for (const m of q.excludedMutants || []) out.excludedMutants.push({ sampleId: q.id, mutant: m.id, reason: m.reason, detail: m.detail });
    if (!q.control) for (const c of q.controls || []) out.controlMutants.push({ sampleId: q.id, mutant: c.id, reason: 'equivalent_control', detail: c.behavior });
  }
  return out;
}

async function attempt(ctx, { task, sample, tier, askConfidence, role = 'candidate' }) {
  const messages = task.buildPrompt(sample).slice();
  if (askConfidence) {
    messages.push({ role: 'system', content: 'After your answer, output a final line exactly: CONFIDENCE: <number 0..1> — your honest probability the answer is correct.' });
  }
  const call = { ...ctx.where, role, tier, messages, maxTokens: task.maxTokens };
  const { res: r, pub } = await ctx.ledger.dispatch(call, () => ctx.client.complete({ key: ctx.keyForTier(tier), tier, messages, maxTokens: task.maxTokens }));
  return { ...r, tier, pub, confidence: askConfidence && r.ok ? parseConfidence(r.text) : null };
}

export function parseConfidence(text) {
  const m = String(text).match(/confidence\s*[:=]\s*(0?\.\d+|1(?:\.0+)?|\d{1,3}%)/i);
  if (!m) return null;
  const v = m[1];
  if (v.endsWith('%')) return Math.max(0, Math.min(1, parseFloat(v) / 100));
  return Math.max(0, Math.min(1, parseFloat(v)));
}

// A refused first call never reached the provider: the sample is not attempted.
const NOT_ATTEMPTED = Object.freeze({ notAttempted: true });
const single = (tier) => async (ctx, task, sample) => {
  const a = await attempt(ctx, { task, sample, tier });
  return a.refused ? NOT_ATTEMPTED : finalize(ctx, task, sample, [a], false);
};

const RUNNERS = {
  p1: single('low'),
  p2: single('high'),
  p3: async (ctx, task, sample) => {
    const cheap = await attempt(ctx, { task, sample, tier: 'low', askConfidence: true });
    if (cheap.refused) return NOT_ATTEMPTED;
    const conf = cheap.confidence ?? (ctx.mock ? (mockQuality(sample.id, 'low') ? 0.9 : 0.4) : 0.5);
    if (cheap.ok && conf >= ctx.escalateBar) return finalize(ctx, task, sample, [cheap], false);
    const strong = await attempt(ctx, { task, sample, tier: 'high', role: 'escalation' }); // escalate to the advisor
    // #1525: the escalation was refused before dispatch — keep the partial row and its cost, unscored.
    if (strong.refused) return finalize(ctx, task, sample, [cheap], false, strong);
    return finalize(ctx, task, sample, [cheap, strong], true);
  },
};

async function finalize(ctx, task, sample, calls, escalated, refusedEscalation = null) {
  const pubCalls = calls.map((c) => c.pub);
  const knownCostUsd = pubCalls.reduce((s, c) => s + (c.priceUsd ?? 0), 0);
  const unpricedCalls = pubCalls.filter((c) => c.priceUsd == null).length;
  const latencyMs = calls.reduce((s, c) => s + (c.latencyMs || 0), 0);
  const last = calls[calls.length - 1];
  for (const c of calls) if (c.resolvedModel) ctx.resolved[c.tier] = c.resolvedModel;
  const graderCalls = [];
  let graderRefused = null, graderTimedOut = null;
  // A model-backed grader is billed through the same ledger, attributed to the row as evaluation spend.
  const judge = async (m) => {
    const { res, pub } = await ctx.ledger.dispatch({ ...ctx.where, role: 'grader', tier: 'high', messages: m, maxTokens: 1024 },
      () => ctx.client.complete({ key: ctx.keys.judge, tier: 'high', messages: m }));
    if (pub) graderCalls.push(pub);
    if (res.refused) graderRefused = graderRefused ?? res.budgetStop;
    if (res.timedOut) graderTimedOut = graderTimedOut ?? res.error;
    return res;
  };
  let graded;
  if (refusedEscalation) {
    graded = { scored: false, reason: UNAVAILABLE.budgetStop, pass: null, provenance: task.oracleType,
      detail: `escalation refused before dispatch: ${refusedEscalation.budgetStop}` };
  } else if (!last.ok && last.timedOut) {
    // #1608: no verdict on a completion that never arrived; its cost stays unknown.
    graded = { scored: false, reason: UNAVAILABLE.callTimeout, pass: null, detail: `model call ${last.error}`, provenance: task.oracleType };
  } else if (!last.ok) {
    graded = { scored: false, reason: UNAVAILABLE.modelCallFailed, pass: null, detail: `model call failed: ${last.error || 'unknown'}`, provenance: task.oracleType };
  } else if (ctx.mock) {
    graded = { pass: mockQuality(sample.id, last.tier), detail: 'SYNTHETIC (mock)', provenance: 'mock' };
  } else {
    try {
      graded = await task.grade(sample, last.text, { judge });
    } catch (e) {
      // A grader fault is infrastructure, never the model's score, and never aborts the run.
      graded = { scored: false, outcome: 'runner_error', reason: 'runner_error', pass: null, provenance: task.oracleType,
        detail: `grader threw: ${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 120)}` };
    }
  }
  // #1525: a grader call refused by the budget leaves the judgment incomplete,
  // whatever the grader made of the refusal: budget_stop, never a verdict.
  // #1608: a grader call that timed out leaves the judgment incomplete too; it
  // is the root cause when a later grader call is then refused (unknown allowance).
  if (graderTimedOut) {
    graded = { ...graded, scored: false, reason: UNAVAILABLE.callTimeout, detail: `grader call ${graderTimedOut}` };
  } else if (graderRefused) {
    graded = { ...graded, scored: false, reason: UNAVAILABLE.budgetStop, detail: `grader call refused before dispatch: ${graderRefused}` };
  }
  // A grader marks infrastructure-only evidence scored:false (or ran:false for the judge).
  const scored = graded.scored ?? graded.ran !== false;
  return {
    sampleId: sample.id, scored, reason: scored ? null : (graded.reason || graded.outcome || 'grader_unavailable'),
    pass: scored ? graded.pass : null, outcome: graded.outcome ?? null,
    costUsd: unpricedCalls ? null : knownCostUsd, knownCostUsd, unpricedCalls, latencyMs, escalated, tierUsed: last.tier,
    score: scored && typeof graded.score === 'number' ? graded.score : null,
    validity: scored && typeof graded.validity === 'number' ? graded.validity : null,
    emitted: typeof graded.emitted === 'boolean' ? graded.emitted : null,
    dispositionCounts: graded.dispositionCounts ?? null, identity: graded.identity ?? null, graderRevision: graded.graderRevision ?? null,
    lifecycle: graded.lifecycle ?? null,
    mutantOutcomes: graded.mutantOutcomes ?? null, completion: last.ok ? last.text : null,
    resolvedModel: last.resolvedModel, requestId: last.requestId,
    calls: pubCalls, graderCalls,
    graderCostUsd: graderCalls.some((c) => c.priceUsd == null) ? null : graderCalls.reduce((s, c) => s + c.priceUsd, 0),
    provenance: graded.provenance, detail: graded.detail,
  };
}

function publicRow(r, keepCompletion) {
  return {
    sampleId: r.sampleId, scored: r.scored, reason: r.reason, pass: r.pass, outcome: r.outcome, score: r.score, validity: r.validity,
    emitted: r.emitted, dispositionCounts: r.dispositionCounts,
    ...(r.identity ? { identity: r.identity } : {}),
    ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}),
    ...(r.mutantOutcomes ? { mutantOutcomes: r.mutantOutcomes.map((m) => ({ id: m.id, disposition: m.disposition, evidence: m.evidence, ...(m.registration ? { registration: m.registration } : {}) })) } : {}),
    ...(keepCompletion && r.completion != null ? { completion: r.completion } : {}),
    costUsd: round6(r.costUsd), knownCostUsd: round6(r.knownCostUsd), unpricedCalls: r.unpricedCalls, latencyMs: Math.round(r.latencyMs),
    escalated: r.escalated, tierUsed: r.tierUsed, resolvedModel: r.resolvedModel, requestId: r.requestId, calls: r.calls,
    ...(r.graderCalls.length ? { graderCalls: r.graderCalls, graderCostUsd: round6(r.graderCostUsd) } : {}),
    detail: r.detail, provenance: r.provenance,
  };
}

function roundPolicies(perPolicy) {
  const o = {};
  const r3 = (x) => (x == null ? null : round(x));
  for (const [k, v] of Object.entries(perPolicy)) {
    o[k] = {
      ...v, passRate: r3(v.passRate), avgScore: r3(v.avgScore), avgValidity: r3(v.avgValidity), emissionRate: r3(v.emissionRate),
      avgCostUsd: round6(v.avgCostUsd), totalCostUsd: round6(v.totalCostUsd), knownCostUsd: round6(v.knownCostUsd), usdPerQuality: round6(v.usdPerQuality),
      costPer1kPasses: r3(v.costPer1kPasses), escalationRate: round(v.escalationRate),
    };
  }
  return o;
}

export const round = (x) => Math.round(x * 1000) / 1000;
export const round6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6); // null = unknown, never $0
