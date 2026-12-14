/**
 * #1536 P0 — the offline regrade compares ONE row per (policy, qualified
 * sample). Support counts unique sample IDs while Pareto averages count rows, so
 * a repeated row silently reweighted a fixture and could flip the pick while
 * both graders still reported complete support.
 *
 * Inputs are the project's frozen weak/strong suites for every qualified
 * fixture with synthetic costs ($0.001 vs $0.01). Rows run in REAL child
 * processes; no model is called. "Nothing executed" is proven with a probe
 * completion that appends to a marker file when it runs.
 *
 * Pre-fix control (origin/main 5a6fa7c4, real CLI): unique → weak 4/5, weak
 * picked; exact copy / reordered copy of weak's failing safeDivide row → weak
 * 4/6, strong picked, "conclusive", support 5/5 on both graders.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — .mjs bench module has no type declarations
import { regradeCompletions, frozenCompletions, preflightCompletions, completionsFromArray, completionsFromReport, RegradeInputError } from '../../../../scripts/cognitum-qe-bench/lib/regrade.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { paretoPick } from '../../../../scripts/cognitum-qe-bench/lib/report.mjs';
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask, FIXTURES } from '../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';
import { v4Record } from './fixtures/replay-meta';

type Completion = { sampleId: string; policy?: string; label?: string; text: string; costUsd?: number; source?: string };
type Dup = { policy: string; sampleId: string; rows: string[]; identical: boolean };
type Pick = { status: string; policy: string | null; support: number; qualified: number; clearedBar: boolean };
type Side = { scored: number; passes: number };
type Result = {
  rows: Array<{ sampleId: string; policy: string | null; source?: string; skipped?: string; current: { pass: number } }>;
  summary: { regraded: number; legacy: Side; current: Side; pick: { legacy: Pick; current: Pick } };
};

const CLI = resolve(__dirname, '../../../../scripts/cognitum-qe-bench/regrade.mjs');
const COST: Record<string, number> = { weak: 0.001, strong: 0.01 };
const task = makeTestGenerationTask();
const samples = task.qualify(task.samples).filter((q: { qualified: boolean }) => q.qualified).map((q: { sample: unknown }) => q.sample) as Array<{ id: string }>;
const qualifiedIds = new Set(samples.map((s) => s.id));
const base: Completion[] = (frozenCompletions(FIXTURES) as Completion[])
  .filter((c) => qualifiedIds.has(c.sampleId) && c.policy && COST[c.policy] != null)
  .map((c) => ({ ...c, costUsd: COST[c.policy as string] }));
const find = (policy: string, sampleId: string) => base.find((c) => c.policy === policy && c.sampleId === sampleId) as Completion;
const weakFail = find('weak', 'safeDivide');

// A suite that records that it was executed (child processes may use node:fs).
const probe = (marker: string): string => '```js\ntest("probe", () => { process.getBuiltinModule("node:fs").appendFileSync('
  + JSON.stringify(marker) + ', "ran\\n"); expect(1).toBe(1); });\n```';

const VARIANTS: Record<string, (rows: Completion[]) => Completion[]> = {
  'exact copy': (rows) => [...rows, { ...weakFail }],
  'reordered copy': (rows) => [{ ...weakFail }, ...rows],
  'conflicting copy': (rows) => [...rows, { ...find('strong', 'safeDivide'), policy: 'weak', label: 'weak', costUsd: COST.weak }],
};

function toReport(rows: Completion[]) {
  const perPolicy: Record<string, { rows: Array<{ sampleId: string; completion: string; costUsd: number }> }> = {};
  for (const c of rows) (perPolicy[c.policy as string] ??= { rows: [] }).rows.push({ sampleId: c.sampleId, completion: c.text, costUsd: c.costUsd ?? 0 });
  // v4: a pre-v4 record's costs are unpriced lower bounds (#1525), which would withhold every pick here.
  // With its fixture metadata (#1616), so the regrade can verify the run's contract.
  return v4Record(perPolicy);
}

const weakPasses = (r: Result) => r.rows.filter((x) => x.policy === 'weak' && !x.skipped && x.current.pass).length;

let dir = '';
let marker = '';
beforeEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), 'regrade-1536-'));
  marker = join(dir, 'executed.log');
});

describe('#1536 regrade library: one comparison row per policy and qualified sample', { timeout: 120_000 }, () => {
  it('unique control (--completions shape): weak 4/5 is picked; policy-less rows are graded but stay out of the pick', () => {
    // Two completion-only rows for the same sample are NOT comparison keys.
    const extra = [{ sampleId: 'clamp', text: probe(marker), label: 'probe-a' }, { sampleId: 'clamp', text: probe(marker), label: 'probe-b' }];
    const r = regradeCompletions({ samples, completions: completionsFromArray([...base, ...extra]) }) as Result;
    expect(readFileSync(marker, 'utf8')).toMatch(/^(ran\n)+$/); // positive control: the probe does record execution
    expect(weakPasses(r)).toBe(4);
    expect(r.rows.filter((x) => x.policy === 'weak')).toHaveLength(5);
    expect(r.rows.filter((x) => x.policy === null)).toHaveLength(2);
    expect(r.rows.map((x) => x.source)).toEqual([...base, ...extra].map((_, i) => `completions[${i}]`));
    // The SAME admitted rows feed both graders, and the support denominator is the qualified set.
    expect(r.summary.legacy.scored).toBe(12);
    expect(r.summary.current.scored).toBe(12);
    for (const k of ['legacy', 'current'] as const) {
      expect(r.summary.pick[k]).toMatchObject({ status: 'conclusive', policy: 'weak', support: 5, qualified: 5, clearedBar: true });
    }
  });

  it('unique control (--report shape): identical outcome, rows carry report positions', () => {
    const r = regradeCompletions({ samples, completions: completionsFromReport(toReport(base)) }) as Result;
    expect(weakPasses(r)).toBe(4);
    expect(r.rows.find((x) => x.policy === 'weak' && x.sampleId === 'safeDivide')?.source).toBe('perTask[0].perPolicy["weak"].rows[4]');
    for (const k of ['legacy', 'current'] as const) {
      expect(r.summary.pick[k]).toMatchObject({ status: 'conclusive', policy: 'weak', support: 5, qualified: 5 });
    }
  });

  it('a missing policy/fixture pair remains inconclusive (support 4/5)', () => {
    const r = regradeCompletions({ samples, completions: completionsFromArray(base.filter((c) => c !== weakFail)) }) as Result;
    for (const k of ['legacy', 'current'] as const) expect(r.summary.pick[k]).toMatchObject({ status: 'inconclusive', support: 4, qualified: 5 });
  });

  for (const [name, make] of Object.entries(VARIANTS)) {
    for (const shape of ['completions', 'report'] as const) {
      it(`${name} (${shape}): rejected before ANY completion executes, naming policy, sample and rows`, () => {
        const probeRow: Completion = shape === 'completions'
          ? { sampleId: 'clamp', text: probe(marker) } // completion-only row, first in line
          : { sampleId: 'clamp', policy: 'aaa-probe', text: probe(marker) };
        const rows = [probeRow, ...make(base)];
        const input = shape === 'completions' ? completionsFromArray(rows) : completionsFromReport(toReport(rows));
        let err: (Error & { code?: string; duplicates?: Dup[] }) | null = null;
        try { regradeCompletions({ samples, completions: input }); } catch (e) { err = e as Error & { code?: string; duplicates?: Dup[] }; }
        expect(err).toBeInstanceOf(RegradeInputError);
        expect(err?.code).toBe('duplicate_comparison_rows');
        expect(err?.duplicates).toHaveLength(1);
        const d = (err?.duplicates as Dup[])[0];
        expect(d).toMatchObject({ policy: 'weak', sampleId: 'safeDivide', identical: name !== 'conflicting copy' });
        expect(d.rows).toHaveLength(2);
        expect(err?.message).toContain('"weak"');
        expect(err?.message).toContain('"safeDivide"');
        for (const at of d.rows) expect(err?.message).toContain(at);
        if (shape === 'report') for (const at of d.rows) expect(at).toMatch(/^perTask\[0\]\.perPolicy\["weak"\]\.rows\[\d\]$/);
        else expect(d.rows).toEqual(name === 'reordered copy' ? ['completions[1]', 'completions[11]'] : ['completions[10]', 'completions[11]']);
        expect(existsSync(marker)).toBe(false); // preflight ran before execution
      });
    }
  }
});

describe('#1536 preflight contract (pure, executes nothing)', () => {
  it('a sample ID shared once by each policy is valid', () => {
    expect(preflightCompletions({ samples, completions: base })).toEqual({ ok: true, problems: [], duplicates: [] });
  });

  it('repeats outside the comparison (no policy, or an unqualified sample) are not comparison keys', () => {
    const rows = [...base, { sampleId: 'clamp', text: 'x' }, { sampleId: 'clamp', text: 'y' },
      { sampleId: 'not-a-fixture', policy: 'weak', text: 'x' }, { sampleId: 'not-a-fixture', policy: 'weak', text: 'x' }];
    expect(preflightCompletions({ samples, completions: rows })).toMatchObject({ ok: true, duplicates: [] });
  });

  it('every repeated key is reported, with all of its rows', () => {
    const rows = [...base, { ...weakFail }, { ...weakFail }, { ...find('strong', 'clamp'), text: 'other' }];
    const pre = preflightCompletions({ samples, completions: completionsFromArray(rows) });
    expect(pre.ok).toBe(false);
    expect(pre.duplicates).toEqual([
      { policy: 'strong', sampleId: 'clamp', rows: ['completions[0]', 'completions[12]'], identical: false },
      { policy: 'weak', sampleId: 'safeDivide', rows: ['completions[9]', 'completions[10]', 'completions[11]'], identical: true },
    ]);
  });

  it('malformed rows are rejected with their positions instead of being executed', () => {
    const input = completionsFromArray([base[0], null, 'text', { sampleId: 'clamp' }, { text: 'x' }, { sampleId: 'clamp', text: 'x', policy: 7 }]);
    const pre = preflightCompletions({ samples, completions: input });
    expect(pre.ok).toBe(false);
    expect(pre.problems).toEqual([
      'completions[1]: not an object', 'completions[2]: not an object',
      'completions[3]: text must be a string', 'completions[4]: sampleId must be a non-empty string',
      'completions[5]: policy must be a non-empty string when present',
    ]);
    expect(() => regradeCompletions({ samples, completions: input })).toThrow(/completions\[1\]: not an object/);
    expect(() => completionsFromArray({})).toThrow(RegradeInputError);
  });
});

describe('#1536 paretoPick boundary: duplicate scored keys never yield a pick', () => {
  // The issue's numbers: weak passes 4/5 (fails safeDivide) at $0.001, strong 5/5 at $0.01.
  const row = (sampleId: string, pass: number, costUsd: number, scored = true) => ({ sampleId, pass, costUsd, scored });
  const ids = ['clamp', 'dedupe', 'titleCase', 'rangeSum', 'safeDivide'];
  const weak = ids.map((id) => row(id, id === 'safeDivide' ? 0 : 1, 0.001));
  const strong = ids.map((id) => row(id, 1, 0.01));

  it('unique rows: weak clears the 0.80 bar and is picked', () => {
    expect(paretoPick({ weak: { qualified: 5, rows: weak }, strong: { qualified: 5, rows: strong } }, 0.8))
      .toMatchObject({ status: 'conclusive', policy: 'weak', support: 5, qualified: 5 });
  });

  it('a repeated scored row (either order) is inconclusive with no policy, and names the key', () => {
    for (const rows of [[...weak, weak[4]], [weak[4], ...weak]]) {
      const pick = paretoPick({ weak: { qualified: 5, rows }, strong: { qualified: 5, rows: strong } }, 0.8);
      expect(pick).toMatchObject({ status: 'inconclusive', policy: null, clearedBar: false, support: 5, qualified: 5,
        duplicates: [{ policy: 'weak', sampleId: 'safeDivide', count: 2 }] });
      expect(pick.reason).toMatch(/duplicate scored rows: weak\/safeDivide×2/);
      expect(pick.pairs).toEqual([expect.objectContaining({ a: 'weak', b: 'strong', status: 'inconclusive' })]);
    }
  });

  it('a repeated UNSCORED row does not enter the averages and does not block the pick', () => {
    const rows = [...weak, row('safeDivide', 0, 0.001, false)];
    expect(paretoPick({ weak: { qualified: 5, rows }, strong: { qualified: 5, rows: strong } }, 0.8))
      .toMatchObject({ status: 'conclusive', policy: 'weak' });
  });
});

describe('#1536 regrade CLI (real process)', { timeout: 120_000 }, () => {
  const run = (flag: string, file: string) => {
    const r = spawnSync(process.execPath, [CLI, flag, file, '--json'], { encoding: 'utf8', timeout: 90_000 });
    return { status: r.status, stderr: r.stderr, json: r.stdout ? JSON.parse(r.stdout) : null };
  };
  const write = (name: string, data: unknown) => { const f = join(dir, name); writeFileSync(f, JSON.stringify(data)); return f; };

  for (const shape of ['completions', 'report'] as const) {
    const fileFor = (rows: Completion[]) => write(`${shape}.json`, shape === 'completions' ? rows : toReport(rows));

    it(`--${shape} unique control: exit 0, weak 4/5, weak picked by both graders on support 5/5`, () => {
      const { status, json } = run(`--${shape}`, fileFor(base));
      expect(status).toBe(0);
      expect(weakPasses(json as Result)).toBe(4);
      for (const k of ['legacy', 'current']) expect(json.summary.pick[k]).toMatchObject({ status: 'conclusive', policy: 'weak', support: 5, qualified: 5 });
    });

    for (const [name, make] of Object.entries(VARIANTS)) {
      it(`--${shape} ${name}: exit 2, explicit diagnostic, no pick, nothing executed`, () => {
        const probeRow: Completion = shape === 'completions' ? { sampleId: 'clamp', text: probe(marker) } : { sampleId: 'clamp', policy: 'aaa-probe', text: probe(marker) };
        const { status, json } = run(`--${shape}`, fileFor([probeRow, ...make(base)]));
        expect(status).toBe(2);
        expect(json).toMatchObject({ status: 'rejected', code: 'duplicate_comparison_rows',
          duplicates: [{ policy: 'weak', sampleId: 'safeDivide', identical: name !== 'conflicting copy' }] });
        expect(json.summary).toBeUndefined();
        expect(json.message).toMatch(/duplicate comparison row: policy "weak" × sample "safeDivide" appears 2 times/);
        expect(existsSync(marker)).toBe(false);
      });
    }
  }

  // A real shell pipe into a consumer that sleeps before reading: pre-fix, `console.log(...); process.exit(2)`
  // exited while the rest of stdout was still queued, so the consumer got only the first 65535 bytes.
  it.skipIf(process.platform === 'win32')('a --json rejection larger than the 64 KB pipe buffer reaches a slow piped consumer intact', () => {
    const rows = Array.from({ length: 2000 }, () => ({ sampleId: 'safeDivide', policy: 'weak', text: 'x', costUsd: COST.weak }));
    const f = write('big-dup.json', rows);
    const piped = spawnSync('sh', ['-c', '"$0" "$1" --completions "$2" --json | { sleep 1; cat; }', process.execPath, CLI, f],
      { encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024 });
    expect(piped.stdout.length).toBeGreaterThan(65_536);
    expect(JSON.parse(piped.stdout)).toMatchObject({ status: 'rejected', code: 'duplicate_comparison_rows', duplicates: [{ policy: 'weak', sampleId: 'safeDivide' }] });
  });

  it('human-readable mode prints the diagnostic to stderr and exits 2', () => {
    const f = write('dup.json', VARIANTS['exact copy'](base));
    const r = spawnSync(process.execPath, [CLI, '--completions', f], { encoding: 'utf8', timeout: 90_000 });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/rejected before execution[\s\S]*policy "weak" × sample "safeDivide" appears 2 times \(identical\) at completions\[9\], completions\[10\]/);
  });
});
