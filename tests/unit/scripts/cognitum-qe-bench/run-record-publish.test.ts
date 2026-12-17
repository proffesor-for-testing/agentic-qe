/**
 * #1632 — the run-record is published atomically and a failed publication fails
 * the run. Drives the real run-bench.mjs CLI in --mock mode (no network, no
 * spend); faults are placed at the publication boundary by
 * fixtures/publish-fault.mjs (`node --import`). The oracle is what a reader of
 * the destination sees afterwards: the complete previous record, the complete
 * new record, or (fresh destination) no file — asserted by run ID.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — .mjs bench module has no type declarations
import { publishFile, PublishError } from '../../../../scripts/cognitum-qe-bench/lib/publish.mjs';

type Entry = Record<string, unknown> & { runId: string; kind: string };
type Run = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

const ROOT = resolve(__dirname, '../../../..');
const CLI = join(ROOT, 'scripts/cognitum-qe-bench/run-bench.mjs');
const REGRADE = join(ROOT, 'scripts/cognitum-qe-bench/regrade.mjs');
const FAULT = join(__dirname, 'fixtures/publish-fault.mjs');
const ENV = { PATH: process.env.PATH ?? '' }; // no AQE_* or COG_* leaks into the child

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const newDir = () => { const d = mkdtempSync(join(tmpdir(), 'bench-1632-')); dirs.push(d); return d; };

const benchArgs = (out: string, task = 'coverage-gap') => [CLI, '--mock', '--tasks', task, '--samples', '1', '--policies', 'p1', '--keep-completions', '--out', out];
function bench(out: string, { fault, task }: { fault?: string; task?: string } = {}): Run {
  const pre = fault ? ['--import', FAULT] : [];
  const env = fault ? { ...ENV, BENCH_FAULT: fault, BENCH_FAULT_DIR: resolve(out, '..') } : ENV;
  const r = spawnSync(process.execPath, [...pre, ...benchArgs(out, task)], { encoding: 'utf8', timeout: 50_000, env });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
}
/** The run ID the child produced, from the stdout payload printed before publication. */
const stdoutRunId = (r: Run): string => {
  const lines = r.stdout.split('\n');
  return JSON.parse(lines[lines.indexOf('===BENCH_JSON===') + 1]).spend.runId;
};
/** What a reader of the destination sees: a complete record's run ID, or null when no file is published. */
const visible = (path: string): string | null => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).spend.runId : null);
const ledger = (out: string): Entry[] => readFileSync(out.replace(/\.json$/, '.ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const leftovers = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.tmp'));

function seeded(withPrevious: boolean) {
  const dir = newDir();
  const out = join(dir, 'run.json');
  let previous: string | null = null;
  if (withPrevious) {
    const seed = bench(out);
    expect(seed.status, seed.stderr).toBe(0);
    previous = visible(out);
    expect(previous).toBe(stdoutRunId(seed));
  }
  return { dir, out, previous };
}

describe('#1632 run-record publication: CLI outcomes', { timeout: 120_000 }, () => {
  it('a fresh destination: exit 0, a complete record of this run, "wrote" after publication, no staging file left', () => {
    const { dir, out } = seeded(false);
    const r = bench(out);
    expect(r.status, r.stderr).toBe(0);
    expect(visible(out)).toBe(stdoutRunId(r));
    expect(r.stdout).toContain(`wrote ${out}`);
    expect(leftovers(dir)).toEqual([]);
  });

  it('an existing directory as the destination refuses before the run: exit 1, the path on stderr, nothing spent or written', () => {
    const dir = newDir();
    const out = join(dir, 'run.json');
    mkdirSync(out);
    const r = bench(out);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`cannot publish the run-record to ${out}`);
    expect(r.stderr).toContain('EISDIR');
    expect(r.stdout).not.toContain('===BENCH_JSON===');
    expect(existsSync(join(dir, 'run.ledger.jsonl'))).toBe(false);
  });

  // Child-process controls on both sides of the rename, with a valid previous record and with an empty destination.
  describe.each([true, false])('with a previous record: %s', (withPrevious) => {
    it.each([
      ['torn-write', 'SIGKILL mid-write of the record'],
      ['kill-before-rename', 'SIGKILL just before the rename'],
    ])('%s (%s): the reader sees the previous record, or no file', (fault) => {
      const { out, previous } = seeded(withPrevious);
      const r = bench(out, { fault });
      expect(r.signal).toBe('SIGKILL');
      expect(visible(out)).toBe(previous); // parses: never a torn record
    });

    it('kill-after-rename: the reader sees the complete new record, bound to its own ledger entries', () => {
      const { out, previous } = seeded(withPrevious);
      const r = bench(out, { fault: 'kill-after-rename' });
      expect(r.signal).toBe('SIGKILL');
      const runId = stdoutRunId(r);
      expect(runId).not.toBe(previous);
      expect(visible(out)).toBe(runId);
      const record = JSON.parse(readFileSync(out, 'utf8'));
      expect(ledger(out).filter((e) => e.runId === runId)).toEqual(record.spend.entries);
    });

    it.each([
      ['write-fails', 'staging the record failed: ENOSPC'],
      ['rename-fails', 'rename into place failed: EACCES'],
    ])('%s: exit 1, a stderr diagnostic naming the path, no "wrote", the previous record kept, no staging file', (fault, reason) => {
      const { dir, out, previous } = seeded(withPrevious);
      const r = bench(out, { fault });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`run-record NOT published to ${out}: ${reason}`);
      expect(r.stdout).not.toContain(`wrote ${out}`);
      expect(r.stdout).toContain('===BENCH_JSON==='); // stdout JSON is kept for clients that consume it
      expect(visible(out)).toBe(previous);
      expect(leftovers(dir)).toEqual([]);
    });
  });

  it('regrade --report consumes a published test-generation record, and still consumes it after a torn overwrite attempt', () => {
    const { out } = seeded(false);
    const first = bench(out, { task: 'test-generation' });
    expect(first.status, first.stderr).toBe(0);
    const torn = bench(out, { task: 'test-generation', fault: 'torn-write' });
    expect(torn.signal).toBe('SIGKILL');
    expect(visible(out)).toBe(stdoutRunId(first));
    const rg = spawnSync(process.execPath, [REGRADE, '--report', out, '--json'], { encoding: 'utf8', timeout: 110_000, env: ENV });
    expect(rg.status, rg.stderr).toBe(0);
    const res = JSON.parse(rg.stdout);
    expect(res.comparison.status).toBe('verified');
    expect(res.rows.length).toBeGreaterThan(0);
  });

  it('two concurrent publishers to one destination: one complete record, bound only to its own ledger entries', async () => {
    const dir = newDir();
    const out = join(dir, 'run.json');
    const run = () => new Promise<Run>((done) => {
      const c = spawn(process.execPath, benchArgs(out), { env: ENV });
      let stdout = '', stderr = '';
      c.stdout.on('data', (b) => { stdout += b; });
      c.stderr.on('data', (b) => { stderr += b; });
      c.on('close', (status, signal) => done({ status, signal, stdout, stderr }));
    });
    const [a, b] = await Promise.all([run(), run()]);
    for (const r of [a, b]) expect(r.status, r.stderr).toBe(0);
    const ids = [stdoutRunId(a), stdoutRunId(b)];
    expect(ids[0]).not.toBe(ids[1]);
    const record = JSON.parse(readFileSync(out, 'utf8'));
    expect(ids).toContain(record.spend.runId);
    const entries = ledger(out);
    expect(new Set(entries.map((e) => e.runId))).toEqual(new Set(ids));
    expect(entries.filter((e) => e.runId === record.spend.runId)).toEqual(record.spend.entries);
    expect(leftovers(dir)).toEqual([]);
  });
});

describe('#1632 publishFile', () => {
  it('creates the parent directory and publishes the data', () => {
    const dir = newDir();
    const path = join(dir, 'nested', 'run.json');
    publishFile(path, '{"a":1}');
    expect(readFileSync(path, 'utf8')).toBe('{"a":1}');
    expect(leftovers(join(dir, 'nested'))).toEqual([]);
  });

  it('replaces an existing record whole', () => {
    const dir = newDir();
    const path = join(dir, 'run.json');
    writeFileSync(path, JSON.stringify({ old: 'x'.repeat(10_000) }));
    publishFile(path, '{"new":true}');
    expect(readFileSync(path, 'utf8')).toBe('{"new":true}');
  });

  it('a directory at the destination is a PublishError naming the path; nothing is staged', () => {
    const dir = newDir();
    const path = join(dir, 'run.json');
    mkdirSync(path);
    let err: unknown;
    try { publishFile(path, '{}'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PublishError);
    expect(err).toMatchObject({ path, stage: 'prepare', code: 'EISDIR' });
    expect(leftovers(dir)).toEqual([]);
  });
});
