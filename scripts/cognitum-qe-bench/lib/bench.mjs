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
import { mockQuality } from './cognitum.mjs';
import { SCHEMA_VERSION, UNAVAILABLE, aggregate, paretoPick } from './report.mjs';

/**
 * @param {{ tasks: object[], policies?: string[], client: { complete: Function }, mode: string,
 *   samples?: 'all'|number, qualityBar?: number, escalateBar?: number, maxCost?: number,
 *   keys?: { worker?: string, judge?: string }, revision?: string|null, mock?: boolean, onTask?: Function,
 *   keepCompletions?: boolean }} opts
 * keepCompletions stores each row's final completion text (`completion`) so the
 * run can be regraded offline later (regrade.mjs); off by default.
 */
export async function runBench(opts) {
  const {
    tasks, policies = ['p1', 'p2', 'p3'], client, mode, samples: sampleSpec = 'all',
    qualityBar = 0.8, escalateBar = 0.7, maxCost = Infinity, keys = {}, revision = null, mock = false, onTask,
    keepCompletions = false,
  } = opts;
  const keyForTier = (tier) => (tier === 'high' ? keys.judge : keys.worker);
  const resolved = {};
  const ctx = { client, keyForTier, keys, mock, escalateBar, resolved };

  const report = {
    schemaVersion: SCHEMA_VERSION, benchmarkRevision: revision, graders: {}, mode, startedAt: null,
    qualityBar, escalateBar, perTask: [], overall: {}, notes: [],
  };
  let cumCost = 0;
  let aborted = false;

  for (const task of tasks) {
    const n = sampleSpec === 'all' ? task.samples.length : Math.min(Number(sampleSpec), task.samples.length);
    const assignedSamples = task.samples.slice(0, n);
    const fx = qualifyTask(task, assignedSamples);
    const perPolicy = {};
    for (const p of policies) {
      const rows = [];
      let notAttempted = 0;
      for (const sample of fx.qualifiedSamples) {
        if (mode === 'live' && cumCost >= maxCost) { notAttempted += 1; aborted = true; continue; }
        const r = await RUNNERS[p](ctx, task, sample);
        cumCost += r.costUsd;
        rows.push(r);
      }
      if (notAttempted) report.notes.push(`cap $${maxCost} reached — ${notAttempted} ${task.id}/${p} sample(s) NOT ATTEMPTED (counted as unavailable)`);
      // Record a grader revision only when that grader actually decided a row.
      for (const r of rows) if (r.graderRevision) report.graders.mutation = r.graderRevision;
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
    };
    report.perTask.push(entry);
    if (onTask) onTask(task, perPolicy, pick, entry);
  }
  report.overall = { totalCostUsd: round6(cumCost), aborted, cap: Number.isFinite(maxCost) ? maxCost : null };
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

async function attempt(ctx, { task, sample, tier, askConfidence }) {
  const messages = task.buildPrompt(sample).slice();
  if (askConfidence) {
    messages.push({ role: 'system', content: 'After your answer, output a final line exactly: CONFIDENCE: <number 0..1> — your honest probability the answer is correct.' });
  }
  let r;
  try {
    r = await ctx.client.complete({ key: ctx.keyForTier(tier), tier, messages, maxTokens: task.maxTokens });
  } catch (e) {
    r = { ok: false, error: String(e?.message || e) };
  }
  return { ...r, tier, confidence: askConfidence && r.ok ? parseConfidence(r.text) : null };
}

export function parseConfidence(text) {
  const m = String(text).match(/confidence\s*[:=]\s*(0?\.\d+|1(?:\.0+)?|\d{1,3}%)/i);
  if (!m) return null;
  const v = m[1];
  if (v.endsWith('%')) return Math.max(0, Math.min(1, parseFloat(v) / 100));
  return Math.max(0, Math.min(1, parseFloat(v)));
}

const RUNNERS = {
  p1: async (ctx, task, sample) => finalize(ctx, task, sample, [await attempt(ctx, { task, sample, tier: 'low' })], false),
  p2: async (ctx, task, sample) => finalize(ctx, task, sample, [await attempt(ctx, { task, sample, tier: 'high' })], false),
  p3: async (ctx, task, sample) => {
    const cheap = await attempt(ctx, { task, sample, tier: 'low', askConfidence: true });
    const conf = cheap.confidence ?? (ctx.mock ? (mockQuality(sample.id, 'low') ? 0.9 : 0.4) : 0.5);
    if (cheap.ok && conf >= ctx.escalateBar) return finalize(ctx, task, sample, [cheap], false);
    const strong = await attempt(ctx, { task, sample, tier: 'high' }); // escalate to the advisor
    return finalize(ctx, task, sample, [cheap, strong], true);
  },
};

async function finalize(ctx, task, sample, calls, escalated) {
  const costUsd = calls.reduce((s, c) => s + (c.priceUsd || 0), 0);
  const latencyMs = calls.reduce((s, c) => s + (c.latencyMs || 0), 0);
  const tokens = calls.reduce((s, c) => s + (c.promptTokens || 0) + (c.completionTokens || 0), 0);
  const last = calls[calls.length - 1];
  for (const c of calls) if (c.resolvedModel) ctx.resolved[c.tier] = c.resolvedModel;
  let graded;
  if (!last.ok) {
    graded = { scored: false, reason: UNAVAILABLE.modelCallFailed, pass: null, detail: `model call failed: ${last.error || 'unknown'}`, provenance: task.oracleType };
  } else if (ctx.mock) {
    graded = { pass: mockQuality(sample.id, last.tier), detail: 'SYNTHETIC (mock)', provenance: 'mock' };
  } else {
    try {
      graded = await task.grade(sample, last.text, { judge: (m) => ctx.client.complete({ key: ctx.keys.judge, tier: 'high', messages: m }) });
    } catch (e) {
      // A grader fault is infrastructure, never the model's score, and never aborts the run.
      graded = { scored: false, outcome: 'runner_error', reason: 'runner_error', pass: null, provenance: task.oracleType,
        detail: `grader threw: ${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 120)}` };
    }
  }
  // A grader marks infrastructure-only evidence scored:false (or ran:false for the judge).
  const scored = graded.scored ?? graded.ran !== false;
  return {
    sampleId: sample.id, scored, reason: scored ? null : (graded.reason || graded.outcome || 'grader_unavailable'),
    pass: scored ? graded.pass : null, outcome: graded.outcome ?? null,
    costUsd, latencyMs, tokens, escalated, tierUsed: last.tier,
    score: scored && typeof graded.score === 'number' ? graded.score : null,
    validity: scored && typeof graded.validity === 'number' ? graded.validity : null,
    emitted: typeof graded.emitted === 'boolean' ? graded.emitted : null,
    dispositionCounts: graded.dispositionCounts ?? null, identity: graded.identity ?? null, graderRevision: graded.graderRevision ?? null,
    lifecycle: graded.lifecycle ?? null,
    mutantOutcomes: graded.mutantOutcomes ?? null, completion: last.ok ? last.text : null,
    resolvedModel: last.resolvedModel, requestId: last.requestId,
    calls: calls.map((c) => ({ tier: c.tier, ok: !!c.ok, model: c.resolvedModel, requestId: c.requestId, priceUsd: round6(c.priceUsd || 0) })),
    provenance: graded.provenance, detail: graded.detail, anyMissingCost: calls.some((c) => c.ok && c.costSource === 'missing'),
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
    costUsd: round6(r.costUsd), latencyMs: Math.round(r.latencyMs),
    escalated: r.escalated, tierUsed: r.tierUsed, resolvedModel: r.resolvedModel, requestId: r.requestId, calls: r.calls,
    detail: r.detail, provenance: r.provenance,
  };
}

function roundPolicies(perPolicy) {
  const o = {};
  const r3 = (x) => (x == null ? null : round(x));
  for (const [k, v] of Object.entries(perPolicy)) {
    o[k] = {
      ...v, passRate: r3(v.passRate), avgScore: r3(v.avgScore), avgValidity: r3(v.avgValidity), emissionRate: r3(v.emissionRate),
      avgCostUsd: round6(v.avgCostUsd), totalCostUsd: round6(v.totalCostUsd), usdPerQuality: v.usdPerQuality == null ? null : round6(v.usdPerQuality),
      costPer1kPasses: r3(v.costPer1kPasses), escalationRate: round(v.escalationRate),
    };
  }
  return o;
}

export const round = (x) => Math.round(x * 1000) / 1000;
export const round6 = (x) => Math.round(x * 1e6) / 1e6;
