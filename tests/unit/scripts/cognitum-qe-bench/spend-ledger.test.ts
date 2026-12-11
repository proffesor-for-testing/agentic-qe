/**
 * #1525 — cost accounting and the run-scoped spend ledger.
 *
 * - A missing receipt stays unknown (null, "unpriced"), never $0, through rows,
 *   aggregates and the Pareto pick. A billed zero stays eligible.
 * - The cap is checked BEFORE every dispatch (candidate, P3 escalation, grader),
 *   with an optional worst-case estimate; refusals stop dispatch with a reason.
 * - Every dispatched call lands in an append-only ledger that reconciles with
 *   the rows and the cap.
 * Stub clients and a fetch stub only: no network, no keys, no spend.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { paretoPick, aggregate, readReport, SCHEMA_VERSION } from '../../../../scripts/cognitum-qe-bench/lib/report.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeClient } from '../../../../scripts/cognitum-qe-bench/lib/cognitum.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { receiptOf, reconcile } from '../../../../scripts/cognitum-qe-bench/lib/ledger.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import prSeverity from '../../../../scripts/cognitum-qe-bench/corpus/pr-severity.mjs';

type Msg = { role: string; content: string };
type Step = { price: number | 'missing' | 'fail'; confidence?: number };
// CLI-level tests (fetch stub, real run-bench.mjs) live in spend-ledger-cli.test.ts.
type Entry = Record<string, unknown> & { kind: string; role?: string; priceUsd?: number | null; requestId?: string | null; receipt?: string };

const ONE = { ...prSeverity, samples: prSeverity.samples.slice(0, 1) };
const TWO = { ...prSeverity, samples: prSeverity.samples.slice(0, 2) };

/** Stub client: per-tier step sequences (the last step repeats); answers the gold label. */
function stub(plan: Record<string, Step[]>) {
  const calls: Array<{ tier: string; requestId: string }> = [];
  const used: Record<string, number> = {};
  async function complete({ tier, messages }: { tier: string; messages: Msg[] }) {
    const steps = plan[tier] ?? [{ price: 0.001 }];
    used[tier] = (used[tier] ?? 0) + 1;
    const step = steps[Math.min(used[tier], steps.length) - 1];
    const requestId = `req-${tier}-${calls.length + 1}`;
    calls.push({ tier, requestId });
    if (step.price === 'fail') return { ok: false, error: 'http 503: stub', tier, latencyMs: 1 };
    const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const s = prSeverity.samples.find((x: { task: string }) => user.includes(x.task));
    const missing = step.price === 'missing';
    return {
      ok: true, text: `SEVERITY: ${s ? s.gold : 'minor'}\nCONFIDENCE: ${step.confidence ?? 0.9}`,
      promptTokens: 50, completionTokens: 10, priceUsd: missing ? null : step.price, costSource: missing ? 'missing' : 'provider-receipt',
      resolvedModel: `stub-${tier}`, requestId, latencyMs: 1,
    };
  }
  return { complete, calls };
}

async function run(plan: Record<string, Step[]>, opts: Record<string, unknown> = {}) {
  const client = stub(plan);
  const entries: Entry[] = [];
  const report = await runBench({ tasks: [ONE], policies: ['p1', 'p2'], client, mode: 'live', runId: 'run-test', onLedgerEntry: (e: Entry) => entries.push(e), ...opts });
  return { report, entries, client, task: report.perTask[0] };
}

describe('#1525 unknown cost stays unknown', () => {
  it('a missing receipt is unpriced in the row, the aggregate and the pick, and cannot win as $0', async () => {
    const { task, report } = await run({ low: [{ price: 'missing' }], high: [{ price: 0.001 }] });
    const p1 = task.perPolicy.p1;
    expect(p1.rows[0]).toMatchObject({ scored: true, pass: 1, costUsd: null, knownCostUsd: 0, unpricedCalls: 1 });
    expect(p1.rows[0].calls[0]).toMatchObject({ role: 'candidate', receipt: 'missing', priceUsd: null });
    expect(p1).toMatchObject({ costComplete: false, totalCostUsd: null, avgCostUsd: null, knownCostUsd: 0, unpricedCalls: 1, usdPerQuality: null, passRate: 1 });
    expect(task.perPolicy.p2).toMatchObject({ costComplete: true, totalCostUsd: 0.001, avgCostUsd: 0.001, passRate: 1 });
    expect(task.paretoPick).toMatchObject({ status: 'inconclusive', policy: null, clearedBar: true, costIncomplete: ['p1'] });
    expect(task.paretoPick.reason).toMatch(/unpriced/);
    expect(report.overall).toMatchObject({ totalCostUsd: null, knownCostUsd: 0.001, unpricedCalls: 1, costComplete: false });
  });

  it('an explicit billed zero stays eligible and wins on cost', async () => {
    const { task } = await run({ low: [{ price: 0 }], high: [{ price: 0.001 }] });
    expect(task.perPolicy.p1.rows[0]).toMatchObject({ costUsd: 0, unpricedCalls: 0 });
    expect(task.perPolicy.p1.rows[0].calls[0]).toMatchObject({ receipt: 'priced', priceUsd: 0 });
    expect(task.paretoPick).toMatchObject({ status: 'conclusive', policy: 'p1' });
  });

  it('keeps the known subtotal of a row when another receipt is missing', async () => {
    const { task } = await run({ low: [{ price: 'missing', confidence: 0.2 }], high: [{ price: 0.003 }] }, { policies: ['p3'] });
    const row = task.perPolicy.p3.rows[0];
    expect(row).toMatchObject({ escalated: true, costUsd: null, knownCostUsd: 0.003, unpricedCalls: 1 });
    expect(row.calls.map((c: Entry) => [c.role, c.receipt, c.priceUsd])).toEqual([['candidate', 'missing', null], ['escalation', 'priced', 0.003]]);
  });

  it('a failed response without a receipt is unpriced, not $0', async () => {
    const { task } = await run({ low: [{ price: 'fail' }] }, { policies: ['p1'] });
    expect(task.perPolicy.p1.rows[0]).toMatchObject({ scored: false, reason: 'model_call_failed', costUsd: null, unpricedCalls: 1 });
    expect(task.perPolicy.p1.rows[0].calls[0]).toMatchObject({ ok: false, receipt: 'failed', priceUsd: null });
  });

  it('a negative, NaN or infinite price is invalid and unpriced, never spend (or credit)', async () => {
    for (const priceUsd of [-0.001, NaN, Infinity, -Infinity]) {
      expect(receiptOf({ ok: true, priceUsd, costSource: 'provider-receipt' }), String(priceUsd)).toEqual({ receipt: 'invalid', priceUsd: null });
    }
    expect(receiptOf({ ok: true, priceUsd: 0, costSource: 'provider-receipt' })).toEqual({ receipt: 'priced', priceUsd: 0 });
    // Through the bench: a negative receipt cannot lower known spend or widen the allowance.
    const { task, report, client } = await run({ low: [{ price: 0.004 }, { price: -0.003 }], high: [{ price: 0.001 }] }, { tasks: [TWO], policies: ['p1'], maxCost: 1 });
    expect(task.perPolicy.p1.rows[1]).toMatchObject({ costUsd: null, knownCostUsd: 0, unpricedCalls: 1 });
    expect(task.perPolicy.p1.rows[1].calls[0]).toMatchObject({ receipt: 'invalid', priceUsd: null });
    expect(report.overall).toMatchObject({ knownCostUsd: 0.004, totalCostUsd: null, unpricedCalls: 1 });
    expect(client.calls).toHaveLength(2);
  });

  it('paretoPick names a priced policy cheapest only when it beats every unpriced known subtotal', () => {
    const r = (sampleId: string, costUsd: number | null, knownCostUsd: number) => ({ sampleId, scored: true, pass: 1, costUsd, knownCostUsd });
    const clear = paretoPick({ cheap: { qualified: 1, rows: [r('a', 1, 1)] }, unpriced: { qualified: 1, rows: [r('a', null, 5)] } }, 0.8);
    expect(clear).toMatchObject({ status: 'conclusive', policy: 'cheap' });
    const open = paretoPick({ cheap: { qualified: 1, rows: [r('a', 1, 1)] }, unpriced: { qualified: 1, rows: [r('a', null, 0.5)] } }, 0.8);
    expect(open).toMatchObject({ status: 'inconclusive', policy: null, costIncomplete: ['unpriced'] });
    // A row without any cost field is unknown too, never $0.
    const bare = paretoPick({ a: { qualified: 1, rows: [{ sampleId: 'x', scored: true, pass: 1 }] }, b: { qualified: 1, rows: [r('x', 1, 1)] } }, 0.8);
    expect(bare).toMatchObject({ policy: null, costIncomplete: ['a'] });
  });

  it('aggregate never turns an unknown cost into $0', () => {
    const a = aggregate([{ sampleId: 'a', scored: true, pass: 1, costUsd: null, knownCostUsd: 0.002, unpricedCalls: 1 }, { sampleId: 'b', scored: true, pass: 1, costUsd: 0.001 }], { qualified: 2 });
    expect(a).toMatchObject({ totalCostUsd: null, avgCostUsd: null, costPer1kPasses: null, usdPerQuality: null, knownCostUsd: 0.003, unpricedCalls: 1, costComplete: false });
  });

  it('the client keeps missing token counts and an unparseable billed body unknown', async () => {
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], x_cognitum: { request_id: 'r1' } }), { status: 200 })) as typeof fetch;
      const c = makeClient({ baseUrl: 'http://stub.invalid' });
      expect(await c.complete({ key: 'fake', tier: 'low', messages: [] })).toMatchObject({ ok: true, priceUsd: null, costSource: 'missing', promptTokens: null, completionTokens: null });
      globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
      expect(await c.complete({ key: 'fake', tier: 'low', messages: [] })).toMatchObject({ ok: false, priceUsd: null, costSource: 'missing' });
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('#1525 budget is checked before every dispatch', () => {
  it('a first receipt over the cap yields one call, a partial row and a cap overrun, even on the last sample', async () => {
    const { task, report, client, entries } = await run({ low: [{ price: 0.011, confidence: 0.2 }], high: [{ price: 0.003 }] }, { policies: ['p3'], maxCost: 0.01 });
    expect(client.calls).toHaveLength(1);
    const p3 = task.perPolicy.p3;
    expect(p3.rows).toHaveLength(1);
    expect(p3.rows[0]).toMatchObject({ scored: false, reason: 'budget_stop', escalated: false, costUsd: 0.011 });
    expect(p3.rows[0].detail).toMatch(/escalation refused.*cap_reached/);
    expect(p3).toMatchObject({ assigned: 1, attempted: 1, scored: 0, unavailable: 1, unavailableReasons: { budget_stop: 1 } });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_reached', knownCostUsd: 0.011, overrunUsd: 0.001 });
    expect(report.spend).toMatchObject({ stopReason: 'cap_reached', overrunUsd: 0.001, calls: 1, refused: 1 });
    expect(entries.filter((e) => e.kind === 'call')[0]).toMatchObject({ overrun: true, priceUsd: 0.011 });
    expect(entries.find((e) => e.kind === 'refused')).toMatchObject({ role: 'escalation', reason: 'cap_reached', sampleId: ONE.samples[0].id });
  });

  it('an escalation that fits the remaining allowance still runs and reconciles', async () => {
    const { task, report, client } = await run({ low: [{ price: 0.004, confidence: 0.2 }], high: [{ price: 0.003 }] }, { policies: ['p3'], maxCost: 0.01 });
    expect(client.calls).toHaveLength(2);
    expect(task.perPolicy.p3.rows[0]).toMatchObject({ scored: true, escalated: true, costUsd: 0.007 });
    expect(report.overall).toMatchObject({ aborted: false, stopReason: null, totalCostUsd: 0.007, overrunUsd: 0 });
    expect(report.spend.reconciled).toMatchObject({ ok: true, ledgerKnownUsd: 0.007, rowsKnownUsd: 0.007 });
  });

  it('refuses an escalation whose worst-case estimate could exceed the cap', async () => {
    const estimateCallUsd = ({ tier }: { tier: string }) => (tier === 'high' ? 0.02 : 0.0001);
    const { task, report, client, entries } = await run({ low: [{ price: 0.004, confidence: 0.2 }], high: [{ price: 0.003 }] }, { policies: ['p3'], maxCost: 0.01, estimateCallUsd });
    expect(client.calls).toHaveLength(1);
    expect(task.perPolicy.p3.rows[0]).toMatchObject({ scored: false, reason: 'budget_stop', costUsd: 0.004 });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_would_exceed', overrunUsd: 0 });
    expect(entries.find((e) => e.kind === 'refused')).toMatchObject({ reason: 'cap_would_exceed', estimateUsd: 0.02, knownUsd: 0.004 });
  });

  it('stops dispatch when an unpriced receipt makes the remaining allowance unknown', async () => {
    const { task, report, client } = await run({ low: [{ price: 'missing' }], high: [{ price: 0.001 }] }, { tasks: [TWO], maxCost: 1 });
    expect(client.calls).toHaveLength(1);
    expect(task.perPolicy.p1).toMatchObject({ assigned: 2, attempted: 1, scored: 1, unavailableReasons: { 'not_attempted:budget_cap': 1 } });
    expect(task.perPolicy.p2).toMatchObject({ assigned: 2, attempted: 0, scored: 0, unavailableReasons: { 'not_attempted:budget_cap': 2 } });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'allowance_unknown', totalCostUsd: null, unpricedCalls: 1 });
  });

  it('a failed response without a receipt stops a capped live run (allowance unknown)', async () => {
    const { task, report, client, entries } = await run({ low: [{ price: 'fail' }], high: [{ price: 0.001 }] }, { tasks: [TWO], maxCost: 1 });
    expect(client.calls).toHaveLength(1);
    expect(task.perPolicy.p1.rows[0]).toMatchObject({ scored: false, reason: 'model_call_failed', costUsd: null });
    expect(task.perPolicy.p1).toMatchObject({ attempted: 1, unavailableReasons: { model_call_failed: 1, 'not_attempted:budget_cap': 1 } });
    expect(task.perPolicy.p2).toMatchObject({ attempted: 0, unavailableReasons: { 'not_attempted:budget_cap': 2 } });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'allowance_unknown', unpricedCalls: 1 });
    expect(entries.find((e) => e.kind === 'refused')).toMatchObject({ reason: 'allowance_unknown', policy: 'p1' });
  });

  it('a $0 cap spends nothing: the first call is refused before dispatch', async () => {
    const { task, report, client, entries } = await run({}, { maxCost: 0 });
    expect(client.calls).toHaveLength(0);
    expect(entries.map((e) => e.kind)).toEqual(['refused', 'close']);
    expect(entries[0]).toMatchObject({ reason: 'cap_reached' });
    expect(task.perPolicy.p1).toMatchObject({ attempted: 0, unavailableReasons: { 'not_attempted:budget_cap': 1 } });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_reached', totalCostUsd: 0, cap: 0 });
  });

  it('a grader call refused by the budget makes the row budget_stop and the run aborted', async () => {
    const lenient = {
      ...ONE, id: 'lenient',
      // A grader that ignores the refusal and passes anyway must not produce a verdict.
      async grade(_s: unknown, _out: string, { judge }: { judge: (m: Msg[]) => Promise<{ ok: boolean }> }) {
        await judge([{ role: 'user', content: 'grade it' }]);
        return { pass: 1, detail: 'passed regardless', provenance: 'judge:llm' };
      },
    };
    const estimateCallUsd = ({ role }: { role: string }) => (role === 'grader' ? 5 : 0.0001);
    const client = stub({ low: [{ price: 0.001 }] });
    const report = await runBench({ tasks: [lenient], policies: ['p1'], client, mode: 'live', maxCost: 1, estimateCallUsd });
    expect(client.calls).toHaveLength(1);
    expect(report.perTask[0].perPolicy.p1.rows[0]).toMatchObject({ scored: false, pass: null, reason: 'budget_stop', costUsd: 0.001 });
    expect(report.perTask[0].perPolicy.p1.rows[0].detail).toMatch(/grader call refused before dispatch: cap_would_exceed/);
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_would_exceed' });
  });

  it('a refused first call leaves the sample not attempted, with no row and no spend', async () => {
    const estimateCallUsd = () => 2;
    const { task, client } = await run({}, { maxCost: 1, estimateCallUsd });
    expect(client.calls).toHaveLength(0);
    expect(task.perPolicy.p1).toMatchObject({ attempted: 0, unavailableReasons: { 'not_attempted:budget_cap': 1 } });
  });
});

describe('#1525 spend ledger', () => {
  it('records every dispatched call append-only and reconciles with rows, request IDs and the cap', async () => {
    const { report, entries, client } = await run({ low: [{ price: 0.002, confidence: 0.2 }, { price: 'missing' }], high: [{ price: 0.003 }] }, { tasks: [TWO], policies: ['p3', 'p1'] });
    const calls = entries.filter((e) => e.kind === 'call');
    expect(calls.map((e) => e.requestId)).toEqual(client.calls.map((c) => c.requestId));
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    for (const e of calls) {
      expect(e).toMatchObject({ runId: 'run-test', task: 'pr-severity' });
      for (const k of ['policy', 'sampleId', 'role', 'tier', 'model', 'promptTokens', 'completionTokens', 'receipt']) expect(e, k).toHaveProperty(k);
    }
    expect(calls.filter((e) => e.receipt === 'missing').every((e) => e.priceUsd === null)).toBe(true);
    const known = calls.reduce((s, e) => s + (typeof e.priceUsd === 'number' ? e.priceUsd : 0), 0);
    expect(report.spend).toMatchObject({ runId: 'run-test', calls: calls.length, unpricedCalls: 3, complete: false, totalUsd: null });
    expect(report.spend.knownUsd).toBeCloseTo(known, 6);
    expect(report.spend.reconciled).toMatchObject({ ok: true, ledgerCalls: calls.length, rowCalls: calls.length });
    expect(entries.at(-1)).toMatchObject({ kind: 'close', knownUsd: report.spend.knownUsd, calls: calls.length });
    expect(report.spend.entries).toEqual(entries);
  });

  it('writes a dispatch entry before each request, and a call entry even when the client throws', async () => {
    const entries: Entry[] = [];
    let seenAtDispatch: string[] = [];
    const client = {
      async complete() {
        seenAtDispatch = entries.map((e) => e.kind); // what the ledger held while the request was in flight
        throw new Error('socket hang up');
      },
    };
    const report = await runBench({ tasks: [ONE], policies: ['p1'], client, mode: 'live', maxCost: 1, onLedgerEntry: (e: Entry) => entries.push(e) });
    expect(seenAtDispatch).toEqual(['dispatch']);
    expect(entries.map((e) => e.kind)).toEqual(['dispatch', 'call', 'close']);
    expect(entries[0]).toMatchObject({ seq: 1, role: 'candidate', tier: 'low', policy: 'p1', sampleId: ONE.samples[0].id, estimateUsd: null, knownUsd: 0 });
    expect(entries[1]).toMatchObject({ dispatchSeq: 1, ok: false, receipt: 'failed', priceUsd: null });
    expect(report.spend).toMatchObject({ dispatched: 1, calls: 1, inFlight: 0 });
    expect(report.perTask[0].perPolicy.p1.rows[0]).toMatchObject({ scored: false, reason: 'model_call_failed', costUsd: null });
  });

  it('reconcile flags a call or a dollar the rows do not account for', () => {
    expect(reconcile({ ledgerCalls: 2, ledgerKnownUsd: 0.003, rowCalls: 2, rowsKnownUsd: 0.003 })).toMatchObject({ ok: true });
    expect(reconcile({ ledgerCalls: 3, ledgerKnownUsd: 0.003, rowCalls: 2, rowsKnownUsd: 0.003 })).toMatchObject({ ok: false, ledgerCalls: 3, rowCalls: 2 });
    expect(reconcile({ ledgerCalls: 2, ledgerKnownUsd: 0.005, rowCalls: 2, rowsKnownUsd: 0.003 })).toMatchObject({ ok: false, ledgerKnownUsd: 0.005, rowsKnownUsd: 0.003 });
  });

  it('a grader call billed outside its row makes the run fail reconciliation, with a note', async () => {
    // The grader fires a judge call it never awaits. The provider answers it only
    // when the next task's call arrives, so the ledger bills it after its row was
    // counted: the ledger has 3 calls, the rows account for 2.
    const leaky = {
      ...ONE, id: 'leaky',
      async grade(_s: unknown, _out: string, { judge }: { judge: (m: Msg[]) => Promise<unknown> }) {
        void judge([{ role: 'user', content: 'late' }]);
        return { pass: 1, detail: 'graded before the judge returned', provenance: 'labeled' };
      },
    };
    const inner = stub({ low: [{ price: 0.001 }], high: [{ price: 0.002 }] });
    let releaseJudge: (() => void) | null = null;
    const client = {
      async complete(args: { tier: string; messages: Msg[] }) {
        if (args.tier === 'high') { await new Promise<void>((r) => { releaseJudge = r; }); return inner.complete(args); }
        if (releaseJudge) { releaseJudge(); releaseJudge = null; await new Promise((r) => setTimeout(r, 0)); }
        return inner.complete(args);
      },
    };
    const report = await runBench({ tasks: [leaky, ONE], policies: ['p1'], client, mode: 'live' });
    expect(report.spend.reconciled).toMatchObject({ ok: false, ledgerCalls: 3, rowCalls: 2 });
    expect(report.spend.reconciled.ledgerKnownUsd).toBeCloseTo(0.004, 6);
    expect(report.notes.join('\n')).toMatch(/does NOT reconcile/);
    expect(report.spend.entries.at(-1)).toMatchObject({ kind: 'close', reconciled: { ok: false } });
  });

  it('routes the grader callback through the ledger, separately attributed, and keeps an unparseable bill visible', async () => {
    const judged = {
      ...ONE, id: 'judged',
      async grade(_s: unknown, _out: string, { judge }: { judge: (m: Msg[]) => Promise<{ ok: boolean; text?: string }> }) {
        const res = await judge([{ role: 'user', content: 'grade it' }]);
        return { pass: 0, ran: false, detail: res.ok ? 'judge returned unparseable JSON' : 'judge failed', provenance: 'judge:llm' };
      },
    };
    const client = stub({ low: [{ price: 0.001 }], high: [{ price: 0.002 }] });
    const entries: Entry[] = [];
    const report = await runBench({ tasks: [judged], policies: ['p1'], client, mode: 'live', onLedgerEntry: (e: Entry) => entries.push(e) });
    const row = report.perTask[0].perPolicy.p1.rows[0];
    expect(row).toMatchObject({ scored: false, costUsd: 0.001, graderCostUsd: 0.002 });
    expect(row.graderCalls).toEqual([expect.objectContaining({ role: 'grader', tier: 'high', receipt: 'priced', priceUsd: 0.002 })]);
    expect(entries.filter((e) => e.kind === 'call').map((e) => e.role)).toEqual(['candidate', 'grader']);
    expect(report.perTask[0].perPolicy.p1.totalCostUsd).toBe(0.001); // inference only
    expect(report.spend.knownUsd).toBeCloseTo(0.003, 6);
    expect(report.spend.reconciled.ok).toBe(true);
  });
});

describe('#1525 report schema', () => {
  it('bumps the schema and reads cognitum-qe.v3 records with a cost-accounting note', () => {
    expect(SCHEMA_VERSION).toBe('cognitum-qe.v4');
    const v3 = readReport({ schemaVersion: 'cognitum-qe.v3', perTask: [], notes: [] });
    expect(v3.legacy).toBe(false);
    expect(v3.notes.at(-1)).toMatch(/#1525/);
  });
});
