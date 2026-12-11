/**
 * #1522 P1 — both executable corpus paths run through the reporting entry point
 * (lib/bench.mjs runBench) with STUB completions and REAL child processes.
 * Asserts row conservation, score/denominator reconciliation, zero model calls
 * for misconfigured fixtures, unavailable quality, shared-support Pareto picks,
 * and legacy (v1) report readability. No network, no spend.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { readReport, paretoPick, SCHEMA_VERSION } from '../../../../scripts/cognitum-qe-bench/lib/report.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask, FIXTURES as TG } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeMutationAdequacyTask, FIXTURES as MA } from '../../../../scripts/cognitum-qe-bench/corpus/mutation-adequacy.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { regradeCompletions, frozenCompletions } from '../../../../scripts/cognitum-qe-bench/lib/regrade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { MUTATION_GRADER_REVISION } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';

type Msg = { role: string; content: string };
type Call = { tier: string; messages: Msg[] };
type Row = { sampleId: string; scored: boolean; reason: string | null; pass: number | null; score: number | null; costUsd: number; dispositionCounts: Record<string, number> | null };
type Policy = { assigned: number; qualified: number; attempted: number; scored: number; unavailable: number; unavailableReasons: Record<string, number>; quality: string; passes: number; passRate: number | null; avgScore: number | null; totalCostUsd: number; rows: Row[] };
type TaskEntry = { task: string; counts: { assigned: number; qualified: number; excluded: number; controls: number }; excluded: Array<{ sampleId: string; reason: string }>; controls: Array<{ sampleId: string }>; fixture: { hash: string; samples: Record<string, string> }; perPolicy: Record<string, Policy>; paretoPick: { status: string; policy: string | null; support: number; qualified: number; pairs: Array<{ a: string; b: string; status: string }> } };

const PRICE: Record<string, number> = { low: 0.001, high: 0.01 };
const userText = (messages: Msg[]) => messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');

/** Deterministic stub: low tier writes a weak happy-path suite / always says killed; high tier is strong / correct. */
function stubClient({ failFor = [] as Array<{ tier: string; match: string }> } = {}) {
  const calls: Call[] = [];
  const goldByImpl = new Map<string, string>([
    ['absVal', 'killed'], ['isAdult', 'survived'], ['sum(a)', 'killed'], ['allPositive', 'survived'],
    ['half(n)', 'killed'], ['parseConfig', 'survived'],
  ]);
  async function complete({ tier, messages }: Call) {
    calls.push({ tier, messages });
    const u = userText(messages);
    const base = { ok: true, priceUsd: PRICE[tier], costSource: 'stub', resolvedModel: `stub-${tier}`, requestId: `stub-${calls.length}`, latencyMs: 1, promptTokens: 1, completionTokens: 1 };
    if (failFor.some((f) => f.tier === tier && u.includes(f.match))) return { ok: false, error: 'http 503: stub outage', tier, latencyMs: 1, priceUsd: 0 };
    const tg = TG.find((f: { impl: string }) => u.includes(f.impl));
    if (tg) {
      const strong = [tg.referenceSuite, ...tg.mutants.map((m: { witness: { test: string } }, i: number) => `test("w${i}",()=>{${m.witness.test}})`)].join('\n');
      // Weak: one happy-path test (whatever it kills is reconciled below) — but on
      // dedupe/titleCase/safeDivide only an existence check, which kills nothing.
      const fn = tg.id;
      const weak = ['clamp', 'rangeSum'].includes(fn) ? tg.referenceSuite.split(';')[0] + ';' : `test("exists",()=>{expect(typeof ${fn}).toBe("function")});`;
      return { ...base, text: '```js\n' + (tier === 'high' ? strong : weak) + '\n```\nCONFIDENCE: 0.95' };
    }
    const gold = [...goldByImpl.entries()].find(([k]) => u.includes(k))?.[1] ?? 'killed';
    return { ...base, text: `VERDICT: ${tier === 'high' ? gold : 'killed'}\nCONFIDENCE: 0.95` };
  }
  return { complete, calls };
}

function assertConservation(entry: TaskEntry) {
  const c = entry.counts;
  expect(c.assigned).toBe(c.qualified + c.excluded + c.controls);
  for (const [p, a] of Object.entries(entry.perPolicy)) {
    expect(a.qualified, p).toBe(c.qualified);
    expect(a.scored + a.unavailable, p).toBe(a.qualified);
    expect(Object.values(a.unavailableReasons).reduce((s, n) => s + n, 0), p).toBe(a.unavailable);
    expect(a.rows.length, p).toBe(a.attempted);
    expect(a.rows.filter((r) => r.scored).length, p).toBe(a.scored);
    // score / denominator reconciliation
    expect(a.passes, p).toBe(a.rows.filter((r) => r.scored && r.pass).length);
    if (a.scored) expect(a.passRate, p).toBeCloseTo(a.passes / a.scored, 3);
    else expect(a.passRate, p).toBeNull();
    const scores = a.rows.filter((r) => r.scored && typeof r.score === 'number').map((r) => r.score as number);
    if (scores.length) expect(a.avgScore, p).toBeCloseTo(scores.reduce((s, x) => s + x, 0) / scores.length, 3);
    expect(a.totalCostUsd, p).toBeCloseTo(a.rows.reduce((s, r) => s + r.costUsd, 0), 6);
  }
  // Pareto support = samples scored by every policy
  const ids = Object.values(entry.perPolicy).map((a) => new Set(a.rows.filter((r) => r.scored).map((r) => r.sampleId)));
  const shared = [...ids[0]].filter((id) => ids.every((s) => s.has(id)));
  expect(entry.paretoPick.support).toBe(shared.length);
}

describe('runBench end-to-end with stub completions and real children', { timeout: 120_000 }, () => {
  it('test-generation: mutation scores reconcile with per-mutant dispositions', async () => {
    const client = stubClient();
    const report = await runBench({ tasks: [makeTestGenerationTask()], policies: ['p1', 'p2'], client, mode: 'stub', revision: 'test-rev' });
    expect(report.schemaVersion).toBe(SCHEMA_VERSION);
    expect(report.benchmarkRevision).toBe('test-rev');
    const entry: TaskEntry = report.perTask[0];
    assertConservation(entry);
    expect(entry.counts).toEqual({ assigned: 5, qualified: 5, excluded: 0, controls: 0 });
    expect(Object.keys(entry.fixture.samples).sort()).toEqual(TG.map((f: { id: string }) => f.id).sort());
    for (const r of entry.perPolicy.p2.rows) {
      expect(r.score).toBe(1); // the strong suite contains every witness
      expect(r.dispositionCounts).toMatchObject({ killed: 4, survived: 0, invalid_fixture: 0, runner_error: 0, timeout: 0 });
    }
    for (const r of entry.perPolicy.p1.rows) {
      const d = r.dispositionCounts as Record<string, number>;
      expect(d.killed + d.survived).toBe(4);
      expect(r.score).toBeCloseTo(d.killed / 4, 6);
    }
    expect(entry.perPolicy.p1.passes).toBeLessThan(4); // weak suites cannot clear the 0.8 bar
    expect(entry.paretoPick).toMatchObject({ status: 'conclusive', policy: 'p2', support: 5 });
    expect(client.calls).toHaveLength(10);
  });

  it('mutation-adequacy: controls and excluded fixtures cost zero model calls but stay in the counts', async () => {
    const broken = [
      { id: 'empty-baseline', impl: 'function z(x){return x;}', suite: '', mutant: 'function z(x){return -x;}', witness: { behavior: 'identity', test: 'expect(z(1)).toBe(1)' } },
      { id: 'malformed-mutant', impl: 'function y(x){return x;}', suite: 'test("t",()=>{expect(y(1)).toBe(1)})', mutant: 'function y(x){return ;;x+}', witness: { behavior: 'identity', test: 'expect(y(2)).toBe(2)' } },
      { id: 'setup-error-mutant', impl: 'function w(x){return x;}', suite: 'test("t",()=>{expect(w(1)).toBe(1)})', mutant: 'throw new Error("setup"); function w(x){return x;}', witness: { behavior: 'identity', test: 'expect(w(2)).toBe(2)' } },
    ];
    const client = stubClient();
    const report = await runBench({ tasks: [makeMutationAdequacyTask([...MA, ...broken])], policies: ['p1', 'p2'], client, mode: 'stub' });
    const entry: TaskEntry = report.perTask[0];
    assertConservation(entry);
    expect(entry.counts).toEqual({ assigned: MA.length + 3, qualified: 6, excluded: 3, controls: 1 });
    expect(Object.fromEntries(entry.excluded.map((e) => [e.sampleId, e.reason]))).toEqual({
      'empty-baseline': 'empty_reference_suite', 'malformed-mutant': 'malformed_mutant', 'setup-error-mutant': 'mutant_setup_error',
    });
    expect(entry.controls.map((c) => c.sampleId)).toEqual(['contains-empty-equivalent']);
    // zero calls for anything not qualified
    expect(client.calls).toHaveLength(6 * 2);
    for (const c of client.calls) for (const f of ['function z(', 'function y(', 'function w(', 'includesNeg']) expect(userText(c.messages)).not.toContain(f);
    // p2 answers gold; p1 always says killed → passes only on killed-gold samples
    expect(entry.perPolicy.p2).toMatchObject({ scored: 6, passes: 6 });
    expect(entry.perPolicy.p1).toMatchObject({ scored: 6, passes: 3 });
  });

  it('a failed model call is unavailable (cost kept), and the pick becomes inconclusive on shared support', async () => {
    const client = stubClient({ failFor: [{ tier: 'high', match: 'isAdult' }] });
    const report = await runBench({ tasks: [makeMutationAdequacyTask(MA)], policies: ['p1', 'p2'], client, mode: 'stub' });
    const entry: TaskEntry = report.perTask[0];
    assertConservation(entry);
    expect(entry.perPolicy.p2).toMatchObject({ attempted: 6, scored: 5, unavailable: 1, unavailableReasons: { model_call_failed: 1 } });
    expect(entry.perPolicy.p2.rows.find((r) => r.sampleId === 'max-boundary-missed')).toMatchObject({ scored: false, pass: null });
    expect(entry.paretoPick).toMatchObject({ status: 'inconclusive', support: 5, qualified: 6 });
    expect(entry.paretoPick.pairs).toEqual([expect.objectContaining({ a: 'p1', b: 'p2', status: 'inconclusive' })]);
  });

  it('a policy with zero scored rows has unavailable quality, never 0 or 1', async () => {
    const client = stubClient({ failFor: [{ tier: 'high', match: 'IMPLEMENTATION' }] });
    const report = await runBench({ tasks: [makeMutationAdequacyTask(MA)], policies: ['p1', 'p2'], client, mode: 'stub' });
    const p2: Policy = report.perTask[0].perPolicy.p2;
    expect(p2).toMatchObject({ scored: 0, quality: 'unavailable', passRate: null, avgScore: null, unavailable: 6 });
    expect(report.perTask[0].paretoPick).toMatchObject({ status: 'inconclusive', policy: null, support: 0 });
  });

  it('the live budget cap leaves remaining samples as not-attempted unavailable rows', async () => {
    const client = stubClient();
    const report = await runBench({ tasks: [makeMutationAdequacyTask(MA)], policies: ['p2'], client, mode: 'live', maxCost: 0.025 });
    const p2: Policy = report.perTask[0].perPolicy.p2;
    expect(p2).toMatchObject({ attempted: 3, scored: 3, unavailable: 3, unavailableReasons: { 'not_attempted:budget_cap': 3 } });
    expect(report.overall.aborted).toBe(true);
  });
});

describe('#1529 stable test identity through the bench entry point', { timeout: 120_000 }, () => {
  // Low tier submits the branch-switch suite (a different same-named test per
  // implementation); high tier submits the genuine strong suite.
  const frozen = frozenCompletions(TG);
  const textFor = (impl: string, label: string) => frozen.find((c: { sampleId: string; label: string }) => c.label === label && TG.find((f: { id: string; impl: string }) => f.id === c.sampleId).impl === impl).text;
  function adversarialClient() {
    const calls: Call[] = [];
    async function complete({ tier, messages }: Call) {
      calls.push({ tier, messages });
      const f = TG.find((x: { impl: string }) => userText(messages).includes(x.impl));
      return { ok: true, priceUsd: PRICE[tier], costSource: 'stub', resolvedModel: `stub-${tier}`, requestId: `stub-${calls.length}`, latencyMs: 1,
        text: textFor(f.impl, tier === 'high' ? 'strong' : 'branch-switch') };
    }
    return { complete, calls };
  }

  it('exports typed dispositions, keeps the qualified denominators and support, and regrades the frozen rows', async () => {
    const client = adversarialClient();
    const report = await runBench({ tasks: [makeTestGenerationTask()], policies: ['p1', 'p2'], client, mode: 'stub', keepCompletions: true });
    expect(report).toMatchObject({ schemaVersion: 'cognitum-qe.v4', graders: { mutation: MUTATION_GRADER_REVISION } });
    const entry: TaskEntry = report.perTask[0];
    assertConservation(entry);
    expect(entry.counts).toEqual({ assigned: 5, qualified: 5, excluded: 0, controls: 0 });
    type IRow = Row & { completion: string; mutantOutcomes: Array<{ disposition: string; registration: { missing: number; unmatchedFailures: number } }> };
    for (const r of entry.perPolicy.p1.rows as IRow[]) {
      expect(r).toMatchObject({ scored: true, pass: 0, score: 0 });
      expect(r.dispositionCounts).toMatchObject({ killed: 0, unmatched_registration: 4 });
      expect(r.mutantOutcomes.every((m) => m.disposition === 'unmatched_registration' && m.registration.missing >= 1 && m.registration.unmatchedFailures === m.registration.missing)).toBe(true);
      expect(typeof r.completion).toBe('string');
    }
    for (const r of entry.perPolicy.p2.rows as IRow[]) expect(r.dispositionCounts).toMatchObject({ killed: 4 });
    for (const a of Object.values(entry.perPolicy)) for (const r of a.rows) expect(Object.values(r.dispositionCounts as Record<string, number>).reduce((s, n) => s + n, 0)).toBe(4);
    expect(entry.paretoPick).toMatchObject({ status: 'conclusive', policy: 'p2', support: 5, qualified: 5 });

    // Offline regrade of the exported completions (the same text the bench graded).
    const task = makeTestGenerationTask();
    const samples = task.qualify(task.samples).map((q: { sample: unknown }) => q.sample);
    const completions = Object.entries(entry.perPolicy).flatMap(([policy, a]) => (a.rows as IRow[]).map((r) => ({ sampleId: r.sampleId, policy, text: r.completion, costUsd: r.costUsd })));
    const { summary } = regradeCompletions({ samples, completions });
    expect(summary).toMatchObject({ regraded: 10, changedRows: 5, transitions: { 'killed→unmatched_registration': 20 } });
    expect(summary.legacy).toMatchObject({ scored: 10, qualifiedMutants: 40, killed: 40 });
    expect(summary.current).toMatchObject({ scored: 10, qualifiedMutants: 40, killed: 20 });
    // The old join picked the cheap branch-switching policy; on identical support the new one does not.
    expect(summary.pick.legacy).toMatchObject({ policy: 'p1', support: 5, status: 'conclusive' });
    expect(summary.pick.current).toMatchObject({ policy: 'p2', support: 5, status: 'conclusive' });
  });

  it('regrades the built-in frozen set: only branch-switch and closure rows change, denominators stay fixed', () => {
    const task = makeTestGenerationTask();
    const samples = task.qualify(task.samples).map((q: { sample: unknown }) => q.sample);
    const { rows, summary } = regradeCompletions({ samples, completions: frozen });
    for (const r of rows) {
      const changed = r.changes.length > 0;
      expect(changed, `${r.sampleId}/${r.label}`).toBe(['branch-switch', 'captured-data', 'loop-witnesses'].includes(r.label));
      expect(r.current.scored).toBe(r.legacy.scored);
    }
    expect(Object.keys(summary.transitions).sort()).toEqual(['killed→ambiguous_registration', 'killed→unmatched_registration']);
    expect(summary.current.qualifiedMutants).toBe(summary.legacy.qualifiedMutants);
    expect(summary.current.scored).toBe(summary.legacy.scored);
  });
});

describe('report schema', () => {
  it('reads an archived v1 record as legacy without inventing unavailable counts', () => {
    const v1 = { schemaVersion: 'cognitum-qe.v1', mode: 'live', perTask: [{ task: 'test-generation', samples: 5, perPolicy: { p1: { n: 5, passRate: 0.8, passes: 4, rows: [] } }, paretoPick: { policy: 'p1', clearedBar: true, bar: 0.8 } }], notes: [] };
    const r = readReport(v1);
    expect(r.legacy).toBe(true);
    expect(r.perTask[0].perPolicy.p1).toMatchObject({ passRate: 0.8, scored: 5, unavailable: null, quality: 'legacy-unqualified' });
    expect(r.perTask[0].paretoPick.status).toBe('legacy');
    expect(r.notes.at(-1)).toMatch(/LEGACY/);
    expect(readReport({ schemaVersion: SCHEMA_VERSION, perTask: [] }).legacy).toBe(false);
    const v2 = readReport({ schemaVersion: 'cognitum-qe.v2', perTask: [], notes: [] });
    expect(v2).toMatchObject({ legacy: false, graders: { mutation: 'index-name' } });
    expect(v2.notes.at(-1)).toMatch(/#1529/);
    expect(() => readReport({ schemaVersion: 'cognitum-qe.v0' })).toThrow(/unsupported/);
  });

  it('paretoPick compares on shared support only', () => {
    const row = (sampleId: string, pass: number, costUsd: number, scored = true) => ({ sampleId, pass, costUsd, scored });
    const pick = paretoPick({
      cheap: { qualified: 3, rows: [row('a', 1, 1), row('b', 1, 1), row('c', 0, 1, false)] },
      pricey: { qualified: 3, rows: [row('a', 1, 5), row('b', 1, 5), row('c', 1, 5)] },
    }, 0.8);
    expect(pick).toMatchObject({ status: 'inconclusive', policy: 'cheap', support: 2, qualified: 3 });
  });
});
