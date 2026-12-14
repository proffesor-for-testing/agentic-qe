/**
 * #1608 — every provider call has a deadline.
 *
 * - The client passes an abort signal to fetch and gives up at the deadline even
 *   when fetch never settles and ignores the signal, or when the body stalls.
 * - A timed-out call lands in the spend ledger as `receipt: "timeout"`, unpriced
 *   (the provider may still bill it); its row is unavailable (`call_timeout`),
 *   a timed-out grader call does the same to the row it judged, and the unknown
 *   allowance stops further dispatch in a capped live run.
 * - The real run-bench.mjs CLI honours `--call-timeout` and refuses bad values.
 * Tiny deadlines (tens of ms) keep this fast. Stub fetch only: no network, no spend.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeClient, DEFAULT_CALL_TIMEOUT_MS } from '../../../../scripts/cognitum-qe-bench/lib/cognitum.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { receiptOf } from '../../../../scripts/cognitum-qe-bench/lib/ledger.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import prSeverity from '../../../../scripts/cognitum-qe-bench/corpus/pr-severity.mjs';

type Entry = Record<string, unknown> & { kind: string };
type Init = { body: string; signal?: AbortSignal };

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const ONE = { ...prSeverity, samples: prSeverity.samples.slice(0, 1) };
const never = () => new Promise<Response>(() => {});
const receipt = (requestId: string, price = 0.001, text = 'SEVERITY: minor\nCONFIDENCE: 0.9') =>
  new Response(JSON.stringify({ id: requestId, choices: [{ message: { content: text } }], usage: { prompt_tokens: 5, completion_tokens: 5 }, x_cognitum: { request_id: requestId, price_usd: price } }), { status: 200 });
const tierOf = (init: Init) => String(JSON.parse(init.body).model).replace(/^cognitum-/, '');
/** Stub fetch: a per-tier handler; records each request's tier and signal. */
function stubFetch(byTier: Record<string, (init: Init) => Promise<Response>>) {
  const seen: Array<{ tier: string; signal?: AbortSignal }> = [];
  globalThis.fetch = (async (_url: string, init: Init) => {
    const tier = tierOf(init);
    seen.push({ tier, signal: init.signal });
    return (byTier[tier] ?? (() => receipt(`ok-${tier}`)))(init);
  }) as unknown as typeof fetch;
  return seen;
}
const call = (c: { complete: Function }, tier = 'low') => c.complete({ key: 'k', tier, messages: [{ role: 'user', content: 'x' }] });

describe('#1608 client: every call has a deadline', () => {
  it('a fetch that never settles and ignores the signal times out, unpriced', async () => {
    const seen = stubFetch({ low: never });
    const c = makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 30 });
    const t0 = Date.now();
    const r = await call(c);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r).toMatchObject({ ok: false, timedOut: true, priceUsd: null, costSource: 'missing', tier: 'low' });
    expect(r.error).toMatch(/timeout: no complete response within 30 ms/);
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].signal!.aborted).toBe(true);
    expect(receiptOf(r)).toEqual({ receipt: 'timeout', priceUsd: null });
  });

  it('a fetch that honours the signal rejects at the deadline: a timeout, not a network error', async () => {
    stubFetch({ low: (init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))) });
    const r = await call(makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 30 }));
    expect(r).toMatchObject({ ok: false, timedOut: true, priceUsd: null });
  });

  it('headers in time but a body that never ends still times out', async () => {
    stubFetch({ low: async () => new Response(new ReadableStream({ start() { /* never enqueues, never closes */ } }), { status: 200 }) });
    const r = await call(makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 30 }));
    expect(r).toMatchObject({ ok: false, timedOut: true, priceUsd: null });
  });

  it('an error body that never ends times out too, instead of reading as an empty http error', async () => {
    stubFetch({ low: async () => new Response(new ReadableStream({ start() { /* stalls */ } }), { status: 503 }) });
    const r = await call(makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 30 }));
    expect(r).toMatchObject({ ok: false, timedOut: true });
  });

  it('a call that answers in time is unaffected, and a real network error stays a network error', async () => {
    stubFetch({ low: async () => receipt('r1', 0.002), high: async () => { throw new TypeError('connect ECONNREFUSED'); } });
    const c = makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 5_000 });
    expect(await call(c)).toMatchObject({ ok: true, priceUsd: 0.002, requestId: 'r1' });
    const failed = await call(c, 'high');
    expect(failed).toMatchObject({ ok: false, error: 'network: connect ECONNREFUSED' });
    expect(failed.timedOut).toBeUndefined();
  });

  it('defaults to 120000 ms and refuses an unusable timeout', () => {
    expect(DEFAULT_CALL_TIMEOUT_MS).toBe(120_000);
    expect(makeClient({}).callTimeoutMs).toBe(120_000);
    for (const bad of [0, -1, 1.5, NaN, Infinity, 2_147_483_648, '100', null]) {
      expect(() => makeClient({ callTimeoutMs: bad }), String(bad)).toThrow(/callTimeoutMs must be a whole number/);
    }
  });
});

describe('#1608 bench: a timed-out call in the ledger, the row and the run', () => {
  async function run(byTier: Record<string, (init: Init) => Promise<Response>>, opts: Record<string, unknown> = {}) {
    const seen = stubFetch(byTier);
    const entries: Entry[] = [];
    const client = makeClient({ baseUrl: 'http://stub.invalid', callTimeoutMs: 30 });
    const report = await runBench({ tasks: [ONE], policies: ['p1', 'p2'], client, mode: 'live', maxCost: 5, keys: { worker: 'w', judge: 'j' },
      runId: 'run-1608', onLedgerEntry: (e: Entry) => entries.push(e), ...opts });
    return { report, entries, seen, task: report.perTask[0] };
  }

  it('candidate timeout: row call_timeout with unknown cost, ledger receipt timeout, then allowance_unknown stops dispatch', async () => {
    const { report, entries, seen, task } = await run({ low: never });
    expect(seen.map((s) => s.tier)).toEqual(['low']); // p2's high call was never sent
    expect(task.perPolicy.p1.rows[0]).toMatchObject({ scored: false, reason: 'call_timeout', pass: null, costUsd: null, unpricedCalls: 1 });
    expect(task.perPolicy.p1.rows[0].calls[0]).toMatchObject({ role: 'candidate', tier: 'low', ok: false, priceUsd: null, receipt: 'timeout' });
    expect(task.perPolicy.p1.unavailableReasons).toMatchObject({ call_timeout: 1 });
    expect(entries.map((e) => e.kind)).toEqual(['dispatch', 'call', 'refused', 'close']);
    expect(entries[1]).toMatchObject({ kind: 'call', dispatchSeq: 1, receipt: 'timeout', priceUsd: null, unpricedCalls: 1 });
    expect(entries[2]).toMatchObject({ kind: 'refused', policy: 'p2', reason: 'allowance_unknown' });
    expect(report.overall).toMatchObject({ timedOutCalls: 1, unpricedCalls: 1, totalCostUsd: null, aborted: true, stopReason: 'allowance_unknown' });
    expect(report.spend).toMatchObject({ timedOutCalls: 1, inFlight: 0, reconciled: { ok: true } });
    expect(report.notes.join('\n')).toMatch(/1 call\(s\) timed out before a complete response \(unpriced: the provider may still bill them\)/);
    expect(task.paretoPick.status).toBe('inconclusive');
  });

  it('P3: a cheap call that times out is unavailable; its escalation is refused (unknown allowance), not sent', async () => {
    const { seen, task, report } = await run({ low: never }, { policies: ['p3'] });
    expect(seen.map((s) => s.tier)).toEqual(['low']);
    expect(task.perPolicy.p3.rows[0]).toMatchObject({ scored: false, reason: 'budget_stop', costUsd: null });
    expect(task.perPolicy.p3.rows[0].calls[0]).toMatchObject({ receipt: 'timeout' });
    expect(report.overall).toMatchObject({ timedOutCalls: 1, stopReason: 'allowance_unknown' });
  });

  it('a grader (judge) call that times out leaves its row unavailable (call_timeout), with the judge call unpriced', async () => {
    const judged = {
      ...ONE, id: 'judged', oracleType: 'judge:llm',
      grade: async (_s: unknown, _text: string, { judge }: { judge: Function }) => {
        const res = await judge([{ role: 'user', content: 'grade this' }]);
        return res.ok ? { pass: 1, provenance: 'judge:llm' } : { pass: 0, ran: false, detail: `judge failed: ${res.error}`, provenance: 'judge:llm' };
      },
    };
    // The candidate (low) answers; the judge (high) hangs.
    const { task, entries, report } = await run({ high: never }, { tasks: [judged], policies: ['p1'] });
    const row = task.perPolicy.p1.rows[0];
    expect(row).toMatchObject({ scored: false, reason: 'call_timeout', pass: null, unpricedCalls: 0, graderCostUsd: null });
    expect(row.detail).toMatch(/grader call timeout/);
    expect(row.graderCalls[0]).toMatchObject({ role: 'grader', tier: 'high', receipt: 'timeout', priceUsd: null });
    expect(entries.filter((e) => e.kind === 'call').map((e) => [e.role, e.receipt])).toEqual([['candidate', 'priced'], ['grader', 'timeout']]);
    expect(report.overall).toMatchObject({ timedOutCalls: 1, totalCostUsd: null });
  });
});

const ROOT = resolve(__dirname, '../../../..');
const CLI = join(ROOT, 'scripts/cognitum-qe-bench/run-bench.mjs');
const STUB = join(__dirname, 'fixtures/fetch-stub.mjs');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const readJsonl = (p: string): Entry[] => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function cli(plan: Record<string, unknown[]>, args: string[], mode: string[] = ['--live', '--confirm']) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-1608-'));
  dirs.push(dir);
  const out = join(dir, 'run.json');
  const r = spawnSync(process.execPath, ['--import', STUB, CLI, ...mode, '--tasks', 'pr-severity', '--samples', '1', '--out', out, ...args], {
    cwd: dir, encoding: 'utf8', timeout: 50_000,
    env: { PATH: process.env.PATH ?? '', COG_QE_BENCH_WORKER_KEY: 'fake-worker', COG_QE_BENCH_JUDGE_KEY: 'fake-judge', BENCH_FETCH_STUB: JSON.stringify(plan), BENCH_FETCH_LOG: join(dir, 'stub.jsonl') },
  });
  return {
    status: r.status, stdout: r.stdout, stderr: r.stderr,
    report: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null,
    ledger: readJsonl(join(dir, 'run.ledger.jsonl')), stubLog: readJsonl(join(dir, 'stub.jsonl')),
  };
}

describe('#1608 CLI: --call-timeout', { timeout: 60_000 }, () => {
  it('a hung request is cut off at --call-timeout; the run finishes and records it as an unpriced timeout', () => {
    const r = cli({ low: [{ price: 'hang' }], high: [{ price: 0.001 }] }, ['--policies', 'p1,p2', '--call-timeout', '200']);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain('call timeout 200 ms');
    expect(r.stdout).toMatch(/timed out: 1 call\(s\) got no complete response within 200 ms/);
    expect(r.stubLog).toHaveLength(1); // only the hung call reached the stub
    expect(r.report.perTask[0].perPolicy.p1.rows[0]).toMatchObject({ reason: 'call_timeout', costUsd: null });
    expect(r.ledger.map((e) => e.kind)).toEqual(['dispatch', 'call', 'refused', 'close']);
    expect(r.ledger[1]).toMatchObject({ receipt: 'timeout', priceUsd: null });
    expect(r.report.overall).toMatchObject({ timedOutCalls: 1, stopReason: 'allowance_unknown' });
  });

  it('--mock accepts a valid --call-timeout', () => {
    const r = cli({}, ['--policies', 'p1', '--call-timeout', '5000'], ['--mock']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('call timeout 5000 ms');
  });

  it.each([
    [['--call-timeout', '0'], '--call-timeout must be a whole number of milliseconds from 1 to 2147483647 (got "0")'],
    [['--call-timeout', '-5'], '(got "-5")'],
    [['--call-timeout', '1.5'], '(got "1.5")'],
    [['--call-timeout', '30s'], '(got "30s")'],
    [['--call-timeout', 'NaN'], '(got "NaN")'],
    [['--call-timeout', '2147483648'], '(got "2147483648")'],
    [['--call-timeout=100'], '"--call-timeout=100": the --flag=value form is not supported; use --call-timeout <value>'],
    [['--call-timeout'], '--call-timeout needs a value (got nothing)'],
    [['--call-timeout', '--mock'], '--call-timeout needs a value (got "--mock")'],
  ])('%j refuses to start: exit 1, no call, no run file', (tail, message) => {
    const r = cli({ low: [{ price: 0.001 }] }, ['--policies', 'p1', ...tail]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stubLog).toHaveLength(0);
    expect(r.report).toBeNull();
  });
});
