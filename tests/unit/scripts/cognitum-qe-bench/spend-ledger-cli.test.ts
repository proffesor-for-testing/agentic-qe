/**
 * #1525 through the actual run-bench.mjs CLI, with globalThis.fetch replaced by
 * fixtures/fetch-stub.mjs (`node --import`). Fake keys, no network, no spend.
 * Covers the default pre-call estimate, the AQE_MAX_BUDGET_USD cap, and the
 * spend ledger file: unwritable at start, failing mid-run, and reused across runs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { v4Record } from './fixtures/replay-meta';

type Step = { price: number | 'missing' | 'fail' | 'die'; confidence?: number };
type Entry = Record<string, unknown> & { kind: string };

const ROOT = resolve(__dirname, '../../../..');
const CLI = join(ROOT, 'scripts/cognitum-qe-bench/run-bench.mjs');
const STUB = join(__dirname, 'fixtures/fetch-stub.mjs');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) { try { chmodSync(join(d, 'run.ledger.jsonl'), 0o644); } catch { /* absent */ } rmSync(d, { recursive: true, force: true }); }
});
const newDir = () => { const d = mkdtempSync(join(tmpdir(), 'bench-1525-')); dirs.push(d); return d; };
const readJsonl = (p: string): Entry[] => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function cli(plan: Record<string, Step[]>, args: string[], { dir = newDir(), env = {} as Record<string, string>, out = join(dir, 'run.json') } = {}) {
  const log = join(dir, 'stub.jsonl');
  const r = spawnSync(process.execPath, ['--import', STUB, CLI, '--live', '--confirm', '--tasks', 'pr-severity', '--samples', '1', '--out', out, ...args], {
    cwd: dir, encoding: 'utf8', timeout: 50_000,
    env: { PATH: process.env.PATH ?? '', COG_QE_BENCH_WORKER_KEY: 'fake-worker', COG_QE_BENCH_JUDGE_KEY: 'fake-judge', BENCH_FETCH_STUB: JSON.stringify(plan), BENCH_FETCH_LOG: log, ...env },
  });
  return {
    status: r.status, stdout: r.stdout, stderr: r.stderr, dir,
    report: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null,
    ledgerPath: out.replace(/\.json$/, '') + '.ledger.jsonl',
    ledger: readJsonl(out.replace(/\.json$/, '') + '.ledger.jsonl'), stubLog: readJsonl(log),
  };
}
const ok = (r: ReturnType<typeof cli>) => { expect(r.status, r.stderr + r.stdout).toBe(0); return r; };

describe('#1525 CLI: cost accounting and the cap', { timeout: 60_000 }, () => {
  it('missing receipt stays unknown in the JSON and cannot win; the ledger matches the stub', () => {
    // P2 first: under the live cap an unpriced receipt stops any later dispatch.
    const { report, ledger, stubLog, stdout } = ok(cli({ low: [{ price: 'missing' }], high: [{ price: 0.001 }] }, ['--policies', 'p2,p1']));
    const t = report.perTask[0];
    expect(t.perPolicy.p1.rows[0]).toMatchObject({ scored: true, pass: 1, costUsd: null, unpricedCalls: 1 });
    expect(t.perPolicy.p2.rows[0]).toMatchObject({ scored: true, pass: 1, costUsd: 0.001 });
    expect(t.paretoPick).toMatchObject({ policy: null, status: 'inconclusive', costIncomplete: ['p1'] });
    expect(report.overall).toMatchObject({ totalCostUsd: null, knownCostUsd: 0.001, unpricedCalls: 1 });
    expect(stdout).toMatch(/unpriced/);
    const calls = ledger.filter((e) => e.kind === 'call');
    expect(calls.map((e) => [e.requestId, e.priceUsd])).toEqual(stubLog.map((s) => [s.requestId, s.price]));
    expect(ledger.at(-1)).toMatchObject({ kind: 'close', knownUsd: 0.001, unpricedCalls: 1 });
  });

  it('a first receipt over a $0.010 cap is the only call; the overrun is reported', () => {
    const { report, ledger, stubLog } = ok(cli({ low: [{ price: 0.011, confidence: 0.2 }], high: [{ price: 0.003 }] }, ['--policies', 'p3', '--max-cost', '0.01']));
    expect(stubLog).toHaveLength(1);
    expect(report.perTask[0].perPolicy.p3.rows[0]).toMatchObject({ scored: false, reason: 'budget_stop' });
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_reached', overrunUsd: 0.001 });
    expect(ledger.map((e) => e.kind)).toEqual(['dispatch', 'call', 'refused', 'close']);
  });

  it('default estimator: the escalation is priced at the full maxTokens, so $0.004 + a high call cannot fit $0.010', () => {
    const plan = { low: [{ price: 0.004, confidence: 0.2 }], high: [{ price: 0.003 }] };
    const { report, ledger, stubLog } = ok(cli(plan, ['--policies', 'p3', '--max-cost', '0.01']));
    expect(stubLog).toHaveLength(1);
    const refused = ledger.find((e) => e.kind === 'refused') as Entry & { estimateUsd: number };
    expect(refused).toMatchObject({ role: 'escalation', tier: 'high', reason: 'cap_would_exceed', knownUsd: 0.004 });
    // 600 maxTokens × $15/Mtok alone is $0.009 > the $0.006 left.
    expect(refused.estimateUsd).toBeGreaterThan(0.009);
    expect(report.overall).toMatchObject({ aborted: true, stopReason: 'cap_would_exceed', knownCostUsd: 0.004, overrunUsd: 0 });
  });

  it('--no-call-estimate: the issue example ($0.004 then $0.003 under $0.010) runs and reconciles to $0.007', () => {
    const plan = { low: [{ price: 0.004, confidence: 0.2 }], high: [{ price: 0.003 }] };
    const { report, ledger, stubLog, stdout } = ok(cli(plan, ['--policies', 'p3', '--max-cost', '0.01', '--no-call-estimate']));
    expect(stubLog).toHaveLength(2);
    expect(report.perTask[0].perPolicy.p3.rows[0]).toMatchObject({ scored: true, escalated: true, costUsd: 0.007 });
    expect(report.overall).toMatchObject({ aborted: false, stopReason: null, totalCostUsd: 0.007, overrunUsd: 0 });
    expect(ledger.at(-1)).toMatchObject({ kind: 'close', knownUsd: 0.007, reconciled: { ok: true } });
    expect(stdout).toMatch(/pre-call estimate OFF/);
  });

  it('AQE_MAX_BUDGET_USD lowers the cap to min(--max-cost, env); empty is ignored', () => {
    // p1 (low tier): its projection fits under the small caps, so the run starts.
    const plan = { low: [{ price: 0.001 }] };
    expect(ok(cli(plan, ['--policies', 'p1', '--max-cost', '5'], { env: { AQE_MAX_BUDGET_USD: '0.002' } })).report.overall.cap).toBe(0.002);
    expect(ok(cli(plan, ['--policies', 'p1', '--max-cost', '0.003'], { env: { AQE_MAX_BUDGET_USD: '5' } })).report.overall.cap).toBe(0.003);
    expect(ok(cli(plan, ['--policies', 'p1', '--max-cost', '5'], { env: { AQE_MAX_BUDGET_USD: '' } })).report.overall.cap).toBe(5);
    expect(ok(cli(plan, ['--policies', 'p1', '--max-cost', '5'], { env: { AQE_MAX_BUDGET_USD: '  ' } })).report.overall.cap).toBe(5);
  });

  it.each([
    ['AQE_MAX_BUDGET_USD', 'abc'], ['AQE_MAX_BUDGET_USD', 'NaN'], ['AQE_MAX_BUDGET_USD', '-1'], ['AQE_MAX_BUDGET_USD', 'Infinity'],
    ['--max-cost', 'abc'], ['--max-cost', '-0.5'],
  ])('an unusable %s=%j refuses to start: exit 1, no call, no run file', (name, value) => {
    const r = name === '--max-cost'
      ? cli({}, ['--policies', 'p2', '--max-cost', value])
      : cli({}, ['--policies', 'p2'], { env: { AQE_MAX_BUDGET_USD: value } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${name} must be a finite number >= 0`); // names the source
    expect(r.stubLog).toHaveLength(0);
    expect(r.report).toBeNull();
  });
});

describe('#1525 CLI: cap sources and a $0 cap', { timeout: 60_000 }, () => {
  it.each([
    [['--max-cost', '--live', '--confirm'], '"--live"'],
    [['--max-cost'], 'nothing'],
  ])('--max-cost without a value (%j) refuses to start instead of running uncapped', (tail, got) => {
    // cli() puts --live --confirm first; the tail makes --max-cost swallow a flag, or end the line.
    const r = cli({ high: [{ price: 0.001 }] }, ['--policies', 'p2', ...tail]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`--max-cost needs a value (got ${got})`);
    expect(r.stubLog).toHaveLength(0);
    expect(r.report).toBeNull();
  });

  it.each([
    [['--max-cost=0.6'], '"--max-cost=0.6": the --flag=value form is not supported; use --max-cost <value>'],
    [['--samples=1'], '"--samples=1": the --flag=value form is not supported; use --samples <value>'],
    [['--confirm=yes'], '"--confirm=yes": the --flag=value form is not supported; use --confirm <value>'],
    [['--max-costs', '0.6'], 'unknown option "--max-costs"'],
    [['--budget=0.6'], 'unknown option "--budget"'],
    [['0.6'], 'unexpected argument "0.6"'],
  ])('%j refuses to start: exit 1, no call (never the silent default cap)', (tail, message) => {
    // The reviewer's repro: --max-cost=0.6 was ignored and 10 calls spent the default $5.
    const r = cli({ low: [{ price: 0.5 }], high: [{ price: 0.5 }] }, ['--policies', 'p1,p2', ...tail]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`ABORT: ${message}`);
    expect(r.stubLog).toHaveLength(0);
    expect(r.report).toBeNull();
  });

  it.each([
    [{ AQE_MAX_BUDGET_USD: '0' }, ['--max-cost', '5'], 'AQE_MAX_BUDGET_USD'],
    [{}, ['--max-cost', '0'], '--max-cost'],
  ])('a zero cap (env %j, args %j) spends nothing: refused before any call, naming %s', (env, args, source) => {
    const r = cli({ low: [{ price: 0.001 }] }, ['--policies', 'p1', ...args], { env });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`the cap is $0 (${source}): spend nothing`);
    expect(r.stubLog).toHaveLength(0);
  });

  it('the projection abort names the source of the cap', () => {
    const r = cli({ high: [{ price: 0.001 }] }, ['--policies', 'p2', '--max-cost', '5'], { env: { AQE_MAX_BUDGET_USD: '0.001' } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/projection \$[\d.]+ > the cap \$0\.001 \(AQE_MAX_BUDGET_USD\)/);
    expect(r.stubLog).toHaveLength(0);
  });
});

describe('#1525 CLI: the spend ledger file', { timeout: 60_000 }, () => {
  it('a process that dies mid-request leaves a dispatch entry with no call entry', () => {
    const r = cli({ low: [{ price: 0.001 }], high: [{ price: 'die' }] }, ['--policies', 'p1,p2']);
    expect(r.status).toBe(9);
    expect(r.ledger.map((e) => [e.kind, e.tier])).toEqual([['dispatch', 'low'], ['call', 'low'], ['dispatch', 'high']]);
    expect(r.ledger[1]).toMatchObject({ dispatchSeq: 1 });
    expect(r.ledger[2]).toMatchObject({ role: 'candidate', policy: 'p2', sampleId: 'auth-bypass', knownUsd: 0.001 });
    expect(typeof r.ledger[2].estimateUsd).toBe('number'); // the default estimate is recorded before the request leaves
  });


  it('an unwritable ledger path aborts before any call', () => {
    const dir = newDir();
    writeFileSync(join(dir, 'blocker'), 'a file, not a directory');
    const r = cli({ high: [{ price: 0.001 }] }, ['--policies', 'p2'], { dir, out: join(dir, 'blocker', 'run.json') });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/ABORT: cannot write the spend ledger/);
    expect(r.stubLog).toHaveLength(0);
  });

  it.skipIf(process.getuid?.() === 0)('an append failure mid-run warns, the run continues, and the run file keeps every entry', () => {
    const dir = newDir();
    const r = ok(cli({ low: [{ price: 0.001 }], high: [{ price: 0.002 }] }, ['--policies', 'p1,p2'], { dir, env: { BENCH_FETCH_BREAK_LEDGER: join(dir, 'run.ledger.jsonl') } }));
    expect(r.stubLog).toHaveLength(2); // both policies still ran
    // The first dispatch entry is written before the request that breaks the file; every later append fails.
    expect(r.ledger.map((e) => [e.seq, e.kind])).toEqual([[1, 'dispatch']]);
    for (const seq of [2, 3, 4, 5]) expect(r.stderr).toContain(`spend ledger append failed (entry ${seq}, kept in the run-record's spend.entries)`);
    expect(r.report.spend.entries.map((e: Entry) => e.kind)).toEqual(['dispatch', 'call', 'dispatch', 'call', 'close']);
    expect(r.report.spend.entries.filter((e: Entry) => e.kind === 'call').map((e: Entry) => e.requestId)).toEqual(r.stubLog.map((s) => s.requestId));
    expect(r.report.spend).toMatchObject({ knownUsd: 0.003, reconciled: { ok: true } });
  });

  it('reusing --out appends a second run to the same ledger, told apart by runId', () => {
    const dir = newDir();
    const first = ok(cli({ high: [{ price: 0.001 }] }, ['--policies', 'p2'], { dir }));
    const second = ok(cli({ high: [{ price: 0.002 }] }, ['--policies', 'p2'], { dir }));
    const ids = [first.report.spend.runId, second.report.spend.runId];
    expect(ids[0]).not.toBe(ids[1]);
    const ledger = second.ledger;
    for (const id of ids) expect(id).toMatch(/^cognitum-qe-live-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{12}$/); // ms + 48 random bits
    expect(ledger.map((e) => [e.runId, e.kind])).toEqual([[ids[0], 'dispatch'], [ids[0], 'call'], [ids[0], 'close'], [ids[1], 'dispatch'], [ids[1], 'call'], [ids[1], 'close']]);
    expect(ledger.filter((e) => e.runId === ids[1]).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(ledger.filter((e) => e.kind === 'close').map((e) => e.knownUsd)).toEqual([0.001, 0.002]);
    expect(second.report.spend.runId).toBe(ids[1]); // the run file holds the latest run only
  });
});

describe('#1525 regrade CLI: --completions without costUsd', { timeout: 120_000 }, () => {
  const REGRADE = join(ROOT, 'scripts/cognitum-qe-bench/regrade.mjs');
  function regrade(rows: object[]) {
    const dir = newDir();
    const file = join(dir, 'completions.json');
    writeFileSync(file, JSON.stringify(rows));
    const r = spawnSync(process.execPath, [REGRADE, '--completions', file, '--json'], { cwd: dir, encoding: 'utf8', timeout: 110_000, env: { PATH: process.env.PATH ?? '' } });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  async function strongRows() {
    // @ts-expect-error — .mjs bench module has no type declarations
    const { frozenCompletions } = await import('../../../../scripts/cognitum-qe-bench/lib/regrade.mjs');
    // @ts-expect-error — .mjs bench module has no type declarations
    const { FIXTURES } = await import('../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs');
    const strong = frozenCompletions(FIXTURES).find((c: { label: string }) => c.label === 'strong');
    return ['a', 'b'].map((policy) => ({ sampleId: strong.sampleId, policy, text: strong.text }));
  }

  it('rows without costUsd are unpriced end to end: kept null, and no cheapest policy is named', async () => {
    const out = regrade(await strongRows());
    expect(out.rows.map((r: { costUsd: unknown }) => r.costUsd)).toEqual([null, null]);
    for (const k of ['legacy', 'current']) {
      expect(out.summary.pick[k]).toMatchObject({ policy: null, clearedBar: true, costIncomplete: ['a', 'b'] });
    }
  });

  it('the same rows with explicit costs pick the cheaper policy', async () => {
    const rows = (await strongRows()).map((r, i) => ({ ...r, costUsd: [0.002, 0.001][i] }));
    const out = regrade(rows);
    expect(out.summary.pick.current).toMatchObject({ policy: 'b', clearedBar: true });
    expect(out.summary.pick.current.costIncomplete).toBeUndefined();
  });
});

describe('#1525 regrade CLI: --report costs by schema version', { timeout: 120_000 }, () => {
  const REGRADE = join(ROOT, 'scripts/cognitum-qe-bench/regrade.mjs');
  async function record(schemaVersion: string, costs: Array<number | null>, extra: (i: number) => object = () => ({})) {
    // @ts-expect-error — .mjs bench module has no type declarations
    const { frozenCompletions } = await import('../../../../scripts/cognitum-qe-bench/lib/regrade.mjs');
    // @ts-expect-error — .mjs bench module has no type declarations
    const { FIXTURES } = await import('../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs');
    const strong = frozenCompletions(FIXTURES).find((c: { label: string }) => c.label === 'strong');
    const perPolicy = Object.fromEntries(['a', 'b'].map((p, i) => [p, { rows: [{ sampleId: strong.sampleId, scored: true, completion: strong.text, costUsd: costs[i], ...extra(i) }] }]));
    return v4Record(perPolicy, { sampleIds: [strong.sampleId], schemaVersion });
  }
  function regradeReport(rec: object) {
    const dir = newDir();
    const file = join(dir, 'run.json');
    writeFileSync(file, JSON.stringify(rec));
    const r = spawnSync(process.execPath, [REGRADE, '--report', file, '--json'], { cwd: dir, encoding: 'utf8', timeout: 110_000, env: { PATH: process.env.PATH ?? '' } });
    expect(r.status, r.stderr).toBe(0);
    return { out: JSON.parse(r.stdout), stderr: r.stderr };
  }

  it('a v3 record: its $0 may be a missing receipt, so costs are unpriced lower bounds, with a warning and no cheapest pick', async () => {
    const { out, stderr } = regradeReport(await record('cognitum-qe.v3', [0, 0.002]));
    expect(stderr).toMatch(/cognitum-qe\.v3 record: missing price receipts were stored as \$0 \(#1525\)/);
    expect(out.rows.map((r: { costUsd: unknown; knownCostUsd: unknown }) => [r.costUsd, r.knownCostUsd])).toEqual([[null, 0], [null, 0.002]]);
    expect(out.summary.pick.current).toMatchObject({ policy: null, costIncomplete: ['a', 'b'] });
    expect(out.summary.pick.current.reason).toMatch(/cheapest policy not established/);
  });

  it('a v4 record keeps its priced and unpriced rows as recorded, without a warning', async () => {
    const priced = regradeReport(await record('cognitum-qe.v4', [0.002, 0.001]));
    expect(priced.stderr).not.toMatch(/#1525/);
    expect(priced.out.summary.pick.current).toMatchObject({ policy: 'b' });
    // b is unpriced but its known subtotal already exceeds a's price, so a is still provably cheapest.
    const partial = regradeReport(await record('cognitum-qe.v4', [0.001, null], (i) => (i === 1 ? { knownCostUsd: 0.005, unpricedCalls: 1 } : {})));
    expect(partial.out.rows.map((r: { costUsd: unknown; knownCostUsd: unknown }) => [r.costUsd, r.knownCostUsd])).toEqual([[0.001, 0.001], [null, 0.005]]);
    expect(partial.out.summary.pick.current).toMatchObject({ policy: 'a' });
  });
});

describe('#1525 regrade CLI: invalid costs are unpriced, never cheapest', { timeout: 120_000 }, () => {
  const REGRADE = join(ROOT, 'scripts/cognitum-qe-bench/regrade.mjs');
  async function strong() {
    // @ts-expect-error — .mjs bench module has no type declarations
    const { frozenCompletions } = await import('../../../../scripts/cognitum-qe-bench/lib/regrade.mjs');
    // @ts-expect-error — .mjs bench module has no type declarations
    const { FIXTURES } = await import('../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs');
    return frozenCompletions(FIXTURES).find((c: { label: string }) => c.label === 'strong');
  }
  function run(kind: '--completions' | '--report', payload: object) {
    const dir = newDir();
    const file = join(dir, 'in.json');
    writeFileSync(file, JSON.stringify(payload));
    const r = spawnSync(process.execPath, [REGRADE, kind, file, '--json'], { cwd: dir, encoding: 'utf8', timeout: 110_000, env: { PATH: process.env.PATH ?? '' } });
    expect(r.status, r.stderr).toBe(0);
    return { out: JSON.parse(r.stdout), stderr: r.stderr };
  }

  it('--completions: a negative costUsd is unpriced with a warning, so the -1 policy is not named cheapest', async () => {
    const s = await strong();
    const { out, stderr } = run('--completions', [
      { sampleId: s.sampleId, policy: 'neg', text: s.text, costUsd: -1 },
      { sampleId: s.sampleId, policy: 'pos', text: s.text, costUsd: 0.001 },
    ]);
    expect(stderr).toContain('completions[0]: costUsd -1 is not a finite number >= 0; read as unpriced (#1525)');
    expect(out.rows.map((r: { policy: string; costUsd: unknown }) => [r.policy, r.costUsd])).toEqual([['neg', null], ['pos', 0.001]]);
    for (const k of ['legacy', 'current']) expect(out.summary.pick[k]).toMatchObject({ policy: null, costIncomplete: ['neg'] });
  });

  it('a v4 --report: negative costUsd and knownCostUsd are unpriced with warnings', async () => {
    const s = await strong();
    const row = (costUsd: number, extra = {}) => ({ sampleId: s.sampleId, scored: true, completion: s.text, costUsd, ...extra });
    const rec = v4Record({ neg: { rows: [row(-1)] }, pos: { rows: [row(0.001, { knownCostUsd: -5 })] } }, { sampleIds: [s.sampleId] });
    const { out, stderr } = run('--report', rec);
    expect(stderr).toMatch(/perPolicy\["neg"\]\.rows\[0\]: costUsd -1 is not a finite number >= 0/);
    expect(stderr).toMatch(/perPolicy\["pos"\]\.rows\[0\]: knownCostUsd -5 is not a finite number >= 0/);
    expect(out.rows.find((r: { policy: string }) => r.policy === 'neg')).toMatchObject({ costUsd: null });
    expect(out.summary.pick.current).toMatchObject({ policy: null, costIncomplete: ['neg'] });
  });
});
