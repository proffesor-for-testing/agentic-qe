/**
 * #1686: `mcp:goldens:update` replays every tool in a second fresh fixture.
 * The replay is a full second contract check: if it crashes, never answers,
 * fails an envelope or assertion check, or drifts from the first observation,
 * the update fails for that tool, exits non-zero, and writes NO golden for it
 * (an existing golden stays byte-identical).
 *
 * Runs the unmodified runner from a throwaway copy of the repo layout whose
 * dist/mcp/bundle.js is a scripted stdio MCP server
 * (tests/fixtures/mcp-goldens-fake-server.mjs), so no product tool is involved.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const FAKE_SERVER = path.join(ROOT, 'tests/fixtures/mcp-goldens-fake-server.mjs');
const TOOLS = ['stable_tool', 'exit_tool', 'hang_tool', 'iserror_tool', 'drift_tool', 'firstbad_tool'];
const SEED = '{"seeded":"existing golden, must survive a failed update"}\n';

let repo: string;
afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

/** A minimal repo copy: the runner, its helpers, a manifest and the fake server as the built bundles. */
function makeRepo(seedGoldens: string[] = []): string {
  repo = mkdtempSync(path.join(tmpdir(), 'goldens-update-'));
  cpSync(path.join(ROOT, 'scripts/mcp-contract-goldens.mjs'), path.join(repo, 'scripts/mcp-contract-goldens.mjs'));
  cpSync(path.join(ROOT, 'scripts/mcp-goldens'), path.join(repo, 'scripts/mcp-goldens'), { recursive: true });
  for (const bundle of ['dist/mcp/bundle.js', 'dist/cli/bundle.js']) cpSync(FAKE_SERVER, path.join(repo, bundle));
  const tools = Object.fromEntries(TOOLS.map(name => [name, {
    noBadInput: 'scripted fake server tool without input',
    ...(name === 'hang_tool' ? { timeoutMs: 800 } : {}),
    cases: [{ name: 'ok', args: {} }],
  }]));
  mkdirSync(path.join(repo, 'verification/mcp-goldens/goldens'), { recursive: true });
  writeFileSync(path.join(repo, 'verification/mcp-goldens/manifest.json'), JSON.stringify({ defaults: { setup: [], timeoutMs: 5000 }, tools }));
  for (const tool of seedGoldens) writeFileSync(goldenPath(tool), SEED);
  mkdirSync(path.join(repo, 'state'));
  return repo;
}

const goldenPath = (tool: string) => path.join(repo, 'verification/mcp-goldens/goldens', `${tool}.json`);
const hash = (file: string) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'absent');

function runGoldens(tools: string[], update: boolean) {
  const report = path.join(repo, `report-${Date.now()}.json`);
  const env = { ...process.env, FAKE_MCP_STATE: path.join(repo, 'state'), AQE_GOLDENS_TMPDIR: path.join(repo, 'fixtures') };
  const args = [path.join(repo, 'scripts/mcp-contract-goldens.mjs'), ...(update ? ['--update'] : []), '--tool', tools.join(','), '--json', report, '--concurrency', '1'];
  const run = spawnSync(process.execPath, args, { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
  const parsed = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : undefined;
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, report: parsed };
}

const problemsOf = (report: any, tool: string) => report.results.filter((r: any) => r.tool === tool).flatMap((r: any) => r.problems ?? []).join('\n');

describe('goldens --update replay gate (#1686)', () => {
  it('stable responses: exit 0, golden written, and check mode accepts it', () => {
    makeRepo();
    const update = runGoldens(['stable_tool'], true);
    expect(update.status, update.stdout + update.stderr).toBe(0);
    expect(update.report.counts).toEqual({ pass: 1 });
    expect(JSON.parse(readFileSync(goldenPath('stable_tool'), 'utf8')).cases.ok.response).toEqual({ outcome: 'success', payload: { success: true, data: { value: 1 } } });
    expect(runGoldens(['stable_tool'], false).status).toBe(0);
  });

  const REPLAY_FAILURES: Array<{ tool: string; problem: RegExp; row: string }> = [
    { row: 'server exits before replying', tool: 'exit_tool', problem: /infrastructure: MCP server exited \(code=3/ },
    { row: 'server never replies', tool: 'hang_tool', problem: /infrastructure: timeout after 800ms/ },
    { row: 'same payload, inconsistent isError: true', tool: 'iserror_tool', problem: /result: isError \(true\) must equal success === false \(false\)/ },
    { row: 'valid response with changed data', tool: 'drift_tool', problem: /golden drift: payload\.data\.value: expected 1, got 2/ },
  ];

  it.each(REPLAY_FAILURES)('replay fails ($row): exit 1, observation 2 reported, golden untouched', ({ tool, problem }) => {
    makeRepo([tool]);
    const before = hash(goldenPath(tool));
    const run = runGoldens([tool], true);
    expect(run.status, run.stdout + run.stderr).toBe(1);
    const replay = run.report.results.find((r: any) => r.tool === tool && r.status === 'replay-fail');
    expect(replay).toMatchObject({ case: 'ok', observation: 2 });
    expect(replay.problems.join('\n')).toMatch(problem);
    // The first observation is counted once as a case; the replay is a separate diagnostic.
    expect(run.report.counts).toEqual({ pass: 1, 'replay-fail': 1 });
    expect(run.report.goldensNotWritten).toEqual([tool]);
    expect(run.stdout).toMatch(new RegExp(`REPLAY-FAIL ${tool} :: ok \\(observation 2\\)`));
    expect(hash(goldenPath(tool))).toBe(before);
  });

  it('a failing first observation writes nothing either, even when the replay is clean', () => {
    makeRepo();
    const run = runGoldens(['firstbad_tool'], true);
    expect(run.status).toBe(1);
    expect(problemsOf(run.report, 'firstbad_tool')).toMatch(/isError \(true\) must equal success === false \(false\)/);
    expect(existsSync(goldenPath('firstbad_tool'))).toBe(false);
  });

  it('multi-tool run: the healthy tool is refreshed, the failing replay is not, exit 1', () => {
    makeRepo(['stable_tool', 'drift_tool']);
    const driftBefore = hash(goldenPath('drift_tool'));
    const run = runGoldens(['stable_tool', 'drift_tool'], true);
    expect(run.status).toBe(1);
    expect(readFileSync(goldenPath('stable_tool'), 'utf8')).not.toBe(SEED);
    expect(hash(goldenPath('drift_tool'))).toBe(driftBefore);
    expect(run.report.goldensNotWritten).toEqual(['drift_tool']);
  });
});
