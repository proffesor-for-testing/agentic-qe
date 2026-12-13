/**
 * #1616 — `regrade.mjs --report` replays a run under its ORIGINAL comparison
 * contract: the run's quality bar, its qualified fixtures (by ID and content
 * hash) as the denominator, and its stored completions (by fingerprint).
 *
 * Runs are produced by the real bench (lib/bench.mjs runBench) with a stub
 * completion adapter and REAL child-process execution, then replayed through the
 * real regrade CLI (and the library for a changed corpus). No model, no network.
 *
 * Pre-fix control (origin/main e1cf4182, same inputs): the replay ignored the
 * recorded bar (fell back to 0.8) and qualified today's whole corpus, so a bar-0
 * run that cleared its bar did not on replay, and a one-sample run (conclusive
 * on 1/1) replayed as inconclusive on 1/5.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — .mjs bench module has no type declarations
import { runBench } from '../../../../scripts/cognitum-qe-bench/lib/bench.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { replayReport } from '../../../../scripts/cognitum-qe-bench/lib/regrade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { REPLAY_CONTRACT_VERSION, fingerprint } from '../../../../scripts/cognitum-qe-bench/lib/replay.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { readReport } from '../../../../scripts/cognitum-qe-bench/lib/report.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { MUTATION_GRADER_REVISION } from '../../../../scripts/cognitum-qe-bench/lib/grade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask, FIXTURES } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Msg = { role: string; content: string };
type Fixture = { id: string; impl: string; referenceSuite: string; mutants: Array<{ witness: { test: string } }> };
type Row = { sampleId: string; scored: boolean; pass: number | null; completion?: string };
type Pick = { status: string; policy: string | null; clearedBar: boolean; bar: number; support: number; qualified: number };
type Entry = { counts: { qualified: number }; perPolicy: Record<string, { passRate: number | null; rows: Row[] }>; paretoPick: Pick; replayContract: Record<string, unknown> & { fixtureHashes: Record<string, string>; qualifiedIds: string[]; scorer: { id: string } } };
type Diag = { code: string; sampleId?: string; policy?: string; recorded?: string; current?: string; fields?: string[] };

const CLI = resolve(__dirname, '../../../../scripts/cognitum-qe-bench/regrade.mjs');
const fence = (code: string) => '```js\n' + code + '\n```';
const fixtureFor = (messages: Msg[]) => (FIXTURES as Fixture[]).find((f) => messages.some((m) => m.role === 'user' && m.content.includes(f.impl))) as Fixture;
const strongSuite = (f: Fixture) => [f.referenceSuite, ...f.mutants.map((m, i) => `test("w${i}",()=>{${m.witness.test}})`)].join('\n');
const weakSuite = (f: Fixture) => f.referenceSuite.split(';')[0] + ';';
// The issue's control: a harmless suite that kills nothing (every score and pass is 0).
const harmless = (f: Fixture) => `test("exists",()=>{expect(typeof ${f.id}).toBe("function")});`;
// A suite that records that it was executed (child processes may use node:fs).
const probe = (marker: string) => 'test("probe", () => { process.getBuiltinModule("node:fs").appendFileSync(' + JSON.stringify(marker) + ', "ran\\n"); expect(1).toBe(1); });';

/** Stub completion adapter: per tier, a suite built from the fixture the prompt shows; fixed positive receipts. */
function client(suite: Record<string, (f: Fixture) => string>) {
  return {
    async complete({ tier, messages }: { tier: string; messages: Msg[] }) {
      return { ok: true, text: fence(suite[tier](fixtureFor(messages))), priceUsd: tier === 'high' ? 0.01 : 0.001, costSource: 'stub',
        resolvedModel: `stub-${tier}`, requestId: `stub-${tier}`, latencyMs: 1, promptTokens: 1, completionTokens: 1 };
    },
  };
}
const WEAK_STRONG = { low: weakSuite, high: strongSuite };
const HARMLESS = { low: harmless, high: harmless };

async function bench(suite: Record<string, (f: Fixture) => string>, { samples = 'all' as 'all' | number, qualityBar = 0.8 } = {}) {
  const report = await runBench({ tasks: [makeTestGenerationTask()], policies: ['p1', 'p2'], client: client(suite), mode: 'stub',
    samples, qualityBar, keepCompletions: true, revision: 'rev-1616' });
  return report;
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const newDir = () => { const d = mkdtempSync(join(tmpdir(), 'regrade-1616-')); dirs.push(d); return d; };

function regrade(report: object, args: string[] = []) {
  const dir = newDir();
  const file = join(dir, 'run.json');
  writeFileSync(file, JSON.stringify(report));
  const r = spawnSync(process.execPath, [CLI, '--report', file, '--json', ...args], { cwd: dir, encoding: 'utf8', timeout: 110_000, env: { PATH: process.env.PATH ?? '' } });
  return { status: r.status, stderr: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null };
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const tg = (report: { perTask: Entry[] }) => report.perTask[0];
const pickFields = (p: Pick) => ({ status: p.status, policy: p.policy, clearedBar: p.clearedBar, bar: p.bar, support: p.support, qualified: p.qualified });

describe('#1616 round trip: the replay preserves the recorded decision (real execution, real CLI)', { timeout: 300_000 }, () => {
  const cases: Array<[string, Record<string, (f: Fixture) => string>, 'all' | number, number]> = [
    ['weak/strong · full · default bar 0.8', WEAK_STRONG, 'all', 0.8],
    ['weak/strong · full · custom bar 0.5', WEAK_STRONG, 'all', 0.5],
    ['weak/strong · full · bar 0', WEAK_STRONG, 'all', 0],
    ['weak/strong · 1 sample · default bar', WEAK_STRONG, 1, 0.8],
    ['weak/strong · 2 samples · custom bar 0.5', WEAK_STRONG, 2, 0.5],
    ['harmless · full · default bar', HARMLESS, 'all', 0.8],
    ['harmless · full · bar 0 (boundary)', HARMLESS, 'all', 0],
    ['harmless · 1 sample · default bar', HARMLESS, 1, 0.8],
    ['harmless · 1 sample · bar 0 (boundary)', HARMLESS, 1, 0],
  ];
  it.each(cases)('%s', async (_name, suite, samples, qualityBar) => {
    const report = await bench(suite, { samples, qualityBar });
    const entry = tg(report);
    const { status, out, stderr } = regrade(report);
    expect(status, stderr).toBe(0);
    expect(out.comparison).toMatchObject({ status: 'verified', comparable: true, contractSource: 'recorded', diagnostics: [], kind: 'rescore-same-evidence' });
    expect(out.comparison.recorded).toMatchObject({ version: REPLAY_CONTRACT_VERSION, qualityBar, qualified: entry.counts.qualified, sourceRevision: 'rev-1616' });
    expect(out.comparison.effective).toMatchObject({ qualityBar, qualified: entry.counts.qualified, qualifiedIds: entry.replayContract.qualifiedIds });
    // Pass rate, qualified count, shared support, bar clearance and conclusive status all preserved.
    expect(pickFields(out.summary.pick.current)).toEqual(pickFields(entry.paretoPick));
    expect(out.summary.pick.recorded).toEqual(pickFields(entry.paretoPick));
    for (const [p, a] of Object.entries(entry.perPolicy)) {
      const rows = out.rows.filter((r: { policy: string }) => r.policy === p);
      const scored = rows.filter((r: { current: { scored: boolean } }) => r.current.scored);
      expect(scored.length ? scored.filter((r: { current: { pass: number } }) => r.current.pass).length / scored.length : null, p).toBeCloseTo(a.passRate as number, 3);
      for (const r of rows) expect(r.current.pass, `${p}/${r.sampleId}`).toBe(r.recorded.pass);
    }
    expect(out.summary.missingCompletions).toEqual([]);
    // The issue's two observed flips, held explicitly: a zero bar is cleared, a one-sample run is conclusive on 1/1.
    if (qualityBar === 0) expect(out.summary.pick.current).toMatchObject({ clearedBar: true, bar: 0 });
    if (samples === 1) expect(out.summary.pick.current).toMatchObject({ status: 'conclusive', support: 1, qualified: 1 });
  });

  it('a v4 record (no persisted contract) is verified from its fixture hashes and counts, and keeps its bar', async () => {
    const report = await bench(HARMLESS, { samples: 1, qualityBar: 0 });
    const v4 = clone(report);
    v4.schemaVersion = 'cognitum-qe.v4';
    delete tg(v4).replayContract;
    const { status, out } = regrade(v4);
    expect(status).toBe(0);
    expect(out.comparison).toMatchObject({ status: 'verified', comparable: true, contractSource: 'derived', recorded: { version: null, derivedFrom: 'cognitum-qe.v4', qualityBar: 0, qualified: 1 } });
    expect(out.summary.pick.current).toMatchObject({ status: 'conclusive', clearedBar: true, bar: 0, support: 1, qualified: 1 });
    expect(readReport(v4).notes.at(-1)).toMatch(/no replay contract was persisted \(#1616\)/);
  });
});

describe('#1616 drift and missing evidence never produce a comparable pick', { timeout: 300_000 }, () => {
  // The run graded probe suites, so a replay that executes a completion leaves a mark.
  async function probedRun(marker: string) {
    const report = await bench({ low: () => probe(marker), high: () => probe(marker) });
    expect(existsSync(marker)).toBe(true); // positive control: the bench did execute them
    rmSync(marker);
    return report;
  }
  const withFixture = (id: string, change: (f: Fixture) => Fixture | null) =>
    makeTestGenerationTask((FIXTURES as Fixture[]).map((f) => (f.id === id ? change(f) : f)).filter(Boolean));

  it('fixture changed under the same ID: detected before any completion executes; exploratory shows both contracts', async () => {
    const marker = join(newDir(), 'ran.log');
    const report = await probedRun(marker);
    const changed = withFixture('clamp', (f) => ({ ...f, referenceSuite: `${f.referenceSuite}\n// edited` }));
    const refused = replayReport({ report, task: changed });
    expect(refused.refused).toBe(true);
    expect(refused.comparison).toMatchObject({ status: 'drifted', comparable: false, effective: null });
    expect(refused.comparison.diagnostics).toEqual([expect.objectContaining({ code: 'fixture_hash_mismatch', sampleId: 'clamp', recorded: tg(report).replayContract.fixtureHashes.clamp })]);
    expect(existsSync(marker)).toBe(false);

    const ex = replayReport({ report, task: changed, exploratory: true });
    expect(ex.comparison).toMatchObject({ status: 'exploratory', exploratoryFrom: 'drifted', comparable: false, recorded: { qualified: 5 }, effective: { qualified: 5 } });
    expect(ex.comparison.effective.fixtureHashes.clamp).not.toBe(ex.comparison.recorded.fixtureHashes.clamp);
    for (const k of ['legacy', 'current']) expect(ex.summary.pick[k].status).toBe('exploratory');
    expect(existsSync(marker)).toBe(true); // exploratory does execute
  });

  it('recorded qualified fixture removed: fixture_missing, nothing executed; exploratory shrinks only the effective set', async () => {
    const marker = join(newDir(), 'ran.log');
    const report = await probedRun(marker);
    const removed = withFixture('rangeSum', () => null);
    const refused = replayReport({ report, task: removed });
    expect(refused).toMatchObject({ refused: true, comparison: { status: 'drifted', diagnostics: [{ code: 'fixture_missing', sampleId: 'rangeSum' }] } });
    expect(existsSync(marker)).toBe(false);
    const ex = replayReport({ report, task: removed, exploratory: true });
    expect(ex.comparison).toMatchObject({ status: 'exploratory', recorded: { qualified: 5 }, effective: { qualified: 4 } });
    expect(ex.comparison.effective.qualifiedIds).not.toContain('rangeSum');
    for (const k of ['legacy', 'current']) expect(ex.summary.pick[k]).toMatchObject({ status: 'exploratory', qualified: 4 });
  });

  it('CLI: a recorded hash that no longer matches exits 3 with a machine-readable diagnostic and executes nothing', async () => {
    const marker = join(newDir(), 'ran.log');
    const report = await probedRun(marker);
    const drifted = clone(report);
    tg(drifted).replayContract.fixtureHashes.dedupe = '0000000000000000';
    const r = regrade(drifted);
    expect(r.status).toBe(3);
    expect(r.out).toMatchObject({ status: 'contract_mismatch', comparison: { status: 'drifted', comparable: false,
      diagnostics: [{ code: 'fixture_hash_mismatch', sampleId: 'dedupe', recorded: '0000000000000000' }] } });
    expect(r.out.summary).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    const ex = regrade(drifted, ['--exploratory']);
    expect(ex.status).toBe(0);
    expect(ex.out.comparison).toMatchObject({ status: 'exploratory', exploratoryFrom: 'drifted', comparable: false });
    expect(ex.out.comparison.recorded.fixtureHashes.dedupe).toBe('0000000000000000');
    expect(ex.out.comparison.effective.fixtureHashes.dedupe).not.toBe('0000000000000000');
    for (const k of ['legacy', 'current']) expect(ex.out.summary.pick[k].status).toBe('exploratory');
  });

  it('a stored completion that differs from the graded one is inconsistent (fingerprint), exit 3', async () => {
    const report = await bench(WEAK_STRONG, { samples: 1 });
    const edited = clone(report);
    const row = tg(edited).perPolicy.p1.rows[0];
    expect(tg(edited).replayContract.completions).toMatchObject({ p1: { [row.sampleId]: fingerprint(row.completion) } });
    row.completion = fence(strongSuite((FIXTURES as Fixture[]).find((f) => f.id === row.sampleId) as Fixture));
    const r = regrade(edited);
    expect(r.status).toBe(3);
    expect(r.out.comparison).toMatchObject({ status: 'inconsistent', diagnostics: [{ code: 'completion_fingerprint_mismatch', policy: 'p1', sampleId: row.sampleId }] });
  });

  it('a removed completion reduces support but keeps the recorded denominator; a policy with none keeps its place', async () => {
    const report = await bench(WEAK_STRONG);
    const one = clone(report);
    const gone = tg(one).perPolicy.p1.rows[2];
    delete gone.completion;
    const r = regrade(one);
    expect(r.status).toBe(0);
    expect(r.out.comparison).toMatchObject({ status: 'verified', comparable: true });
    expect(r.out.summary.missingCompletions).toEqual([{ policy: 'p1', sampleId: gone.sampleId, recordedRow: { scored: true, reason: null } }]);
    for (const k of ['legacy', 'current']) expect(r.out.summary.pick[k]).toMatchObject({ status: 'inconclusive', support: 4, qualified: 5 });

    const none = clone(report);
    for (const row of tg(none).perPolicy.p2.rows) delete row.completion;
    const n = regrade(none);
    expect(n.out.summary.missingCompletions).toHaveLength(5);
    expect(n.out.summary.pick.current).toMatchObject({ status: 'inconclusive', policy: null, support: 0, qualified: 5, reason: 'no shared scored support' });
  });

  it('legacy record without metadata: per-row diagnostics, status unverified, picks withheld (exploratory shows them, never as comparable)', async () => {
    const report = await bench(WEAK_STRONG, { samples: 1 });
    const legacy = { schemaVersion: 'cognitum-qe.v4', perTask: [{ task: 'test-generation', perPolicy: clone(tg(report).perPolicy) }] };
    const r = regrade(legacy);
    expect(r.status).toBe(0);
    expect(r.out.comparison).toMatchObject({ status: 'unverified', comparable: false, contractSource: 'missing', recorded: null });
    const diag = r.out.comparison.diagnostics as Diag[];
    expect(diag).toEqual([expect.objectContaining({ code: 'metadata_missing', fields: ['qualityBar', 'fixture.samples', 'counts.qualified', 'excluded', 'controls'] })]);
    expect(r.out.rows).toHaveLength(2); // per-row diagnostics are still there
    for (const k of ['legacy', 'current']) expect(r.out.summary.pick[k]).toEqual({ status: 'withheld', policy: null, reason: 'comparison unverified: no comparable policy decision' });

    const ex = regrade(legacy, ['--exploratory']);
    expect(ex.out.comparison).toMatchObject({ status: 'exploratory', exploratoryFrom: 'unverified', effective: { qualityBar: 0.8, qualified: 5 } });
    for (const k of ['legacy', 'current']) expect(ex.out.summary.pick[k]).toMatchObject({ status: 'exploratory', qualified: 5 });
  });

  it('inconsistent v4 metadata (qualified count disagrees with the hashes) is refused, exit 3', async () => {
    const report = await bench(WEAK_STRONG, { samples: 2 });
    const v4 = clone(report);
    v4.schemaVersion = 'cognitum-qe.v4';
    delete tg(v4).replayContract;
    tg(v4).counts.qualified = 1;
    const r = regrade(v4);
    expect(r.status).toBe(3);
    expect(r.out.comparison).toMatchObject({ status: 'inconsistent', contractSource: 'derived', diagnostics: [{ code: 'metadata_inconsistent' }] });
  });

  it('a row outside the recorded qualified set is inconsistent, exit 3', async () => {
    const report = await bench(WEAK_STRONG, { samples: 1 });
    const extra = clone(report);
    const other = (FIXTURES as Fixture[]).find((f) => f.id !== tg(extra).perPolicy.p1.rows[0].sampleId) as Fixture;
    tg(extra).perPolicy.p1.rows.push({ sampleId: other.id, scored: true, pass: 1, completion: fence(strongSuite(other)) });
    const r = regrade(extra);
    expect(r.status).toBe(3);
    expect(r.out.comparison.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'row_outside_contract', policy: 'p1', sampleId: other.id })]));
  });
});

describe('#1616 intentional re-scoring and existing controls', { timeout: 300_000 }, () => {
  it('shows the recorded and current scorer identities and applies both rules to the same identified rows', async () => {
    const report = await bench(WEAK_STRONG, { samples: 2 });
    const older = clone(report);
    tg(older).replayContract.scorer.id = 'mutation-index-name.v1';
    const r = regrade(older);
    expect(r.status).toBe(0);
    expect(r.out.comparison).toMatchObject({ status: 'verified', effective: { rescoring: true, scorers: { recorded: { id: 'mutation-index-name.v1' }, current: MUTATION_GRADER_REVISION, legacy: 'legacy-index-name' } } });
    const same = regrade(report);
    expect(same.out.comparison.effective).toMatchObject({ rescoring: false, scorers: { recorded: { id: MUTATION_GRADER_REVISION } } });
    // Same population on both sides: every row graded under both joins.
    expect(r.out.summary.legacy.scored + r.out.summary.current.scored).toBe(2 * r.out.summary.regraded);
    expect(r.out.summary.pick.legacy.qualified).toBe(r.out.summary.pick.current.qualified);
  });

  it('a duplicated row in a contract-bearing record is still rejected first (exit 2), nothing executed', async () => {
    const marker = join(newDir(), 'ran.log');
    const report = await bench({ low: () => probe(marker), high: () => probe(marker) }, { samples: 1 });
    rmSync(marker);
    const dup = clone(report);
    tg(dup).perPolicy.p1.rows.push(clone(tg(dup).perPolicy.p1.rows[0]));
    const r = regrade(dup);
    expect(r.status).toBe(2);
    expect(r.out).toMatchObject({ status: 'rejected', code: 'duplicate_comparison_rows' });
    expect(existsSync(marker)).toBe(false);
  });

  it('unpriced rows of a verified record stay unpriced: no cheapest policy is named', async () => {
    const report = await bench(HARMLESS, { samples: 1, qualityBar: 0 });
    const unpriced = clone(report);
    for (const a of Object.values(tg(unpriced).perPolicy)) for (const row of a.rows as Array<Row & { costUsd: number | null }>) row.costUsd = null;
    const r = regrade(unpriced);
    expect(r.out.comparison.status).toBe('verified');
    expect(r.out.summary.pick.current).toMatchObject({ policy: null, clearedBar: true, costIncomplete: ['p1', 'p2'] });
  });

  it('the bench persists a versioned contract with qualified IDs, fingerprints, bar, revision and scorer', async () => {
    const report = await bench(WEAK_STRONG, { samples: 2, qualityBar: 0.5 });
    expect(report.schemaVersion).toBe('cognitum-qe.v5');
    const rc = tg(report).replayContract;
    expect(rc).toMatchObject({ version: REPLAY_CONTRACT_VERSION, task: 'test-generation', qualityBar: 0.5, policies: ['p1', 'p2'],
      assignedIds: ['clamp', 'dedupe'], qualifiedIds: ['clamp', 'dedupe'], sourceRevision: 'rev-1616', scorer: { id: MUTATION_GRADER_REVISION, passBar: 0.6 } });
    expect(Object.keys(rc.fixtureHashes)).toEqual(['clamp', 'dedupe']);
    for (const p of ['p1', 'p2']) for (const row of tg(report).perPolicy[p].rows) expect((rc.completions as Record<string, Record<string, string>>)[p][row.sampleId]).toBe(fingerprint(row.completion));
  });
});
