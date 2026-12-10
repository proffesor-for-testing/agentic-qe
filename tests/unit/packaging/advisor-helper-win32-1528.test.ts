/**
 * #1528: advisor-call.cjs (ADR-092 helper, shipped in 4 byte-identical copies, see
 * plugin-advisor-helper-1506.test.ts) found `aqe` with `which` and fell back to
 * execFileSync('npx', ...). On Windows `which` does not exist and `aqe`/`npx` are
 * .cmd shims that execFileSync refuses to start without a shell. The helper must
 * run npm's npx-cli.js with the running node instead, and fail with a JSON error
 * when that file is missing, never pass the task text through cmd.exe.
 *
 * Windows is simulated only inside the helper's child process: a `-r` preload
 * sets its process.platform to win32 and its process.execPath to a node symlink
 * in a scratch dir whose node_modules/npm/bin/npx-cli.js is a recording stub.
 * The test process's own process.platform is never touched.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..', '..', '..');
const HELPER = join(ROOT, 'assets', 'agents', 'v3', 'helpers', 'advisor-call.cjs');
const POSIX = process.platform !== 'win32';

describe.runIf(POSIX)('advisor-call.cjs on win32 (#1528)', () => {
  let scratch: string;
  let nodeDir: string;
  let npxCli: string;
  let bin: string;
  let project: string;
  let argLog: string;
  let shimLog: string;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'aqe-advisor-win32-1528-'));
    nodeDir = join(scratch, 'nodejs');
    mkdirSync(join(nodeDir, 'node_modules', 'npm', 'bin'), { recursive: true });
    symlinkSync(process.execPath, join(nodeDir, 'node.exe'));
    npxCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    argLog = join(scratch, 'npx-cli-args.json');
    shimLog = join(scratch, 'shim-called.log');

    writeFileSync(join(scratch, 'fake-win32.cjs'),
      "Object.defineProperty(process, 'platform', { value: 'win32' });\n"
      + 'process.execPath = process.env.FAKE_NODE_EXE;\n');

    // Stubs for every PATH route the helper must NOT take on Windows.
    bin = join(scratch, 'bin');
    mkdirSync(bin);
    for (const name of ['which', 'aqe', 'npx']) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${shimLog}'\necho '{"advice":"from-${name}"}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    project = join(scratch, 'project');
    mkdirSync(project);
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(argLog, { force: true });
    rmSync(shimLog, { force: true });
    rmSync(npxCli, { force: true });
  });

  function runHelper(task: string, opts: { agent?: string; env?: Record<string, string> } = {}) {
    return spawnSync(process.execPath, [
      '-r', join(scratch, 'fake-win32.cjs'), HELPER,
      '--agent', opts.agent ?? 'qe-test-architect', '--task', task, '--context', 'found 3 gaps',
    ], {
      cwd: project,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        // os.tmpdir() on (simulated) win32 reads TEMP, which real Windows always sets.
        PATH: `${bin}:/usr/bin:/bin`, HOME: scratch, TMPDIR: scratch, TEMP: scratch,
        FAKE_NODE_EXE: join(nodeDir, 'node.exe'), ANTHROPIC_API_KEY: 'test-key-1528',
        ...opts.env,
      },
    });
  }

  /** npx-cli.js stub: records argv and the cwd-search env flag, then runs `body`. */
  function stubNpxCli(body: string): void {
    writeFileSync(npxCli, `const fs = require('fs');\nfs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify({ argv: process.argv.slice(2), noCwd: process.env.NoDefaultCurrentDirectoryInExePath, cwd: process.cwd(), `
      + `nodeCmd: fs.existsSync('node_modules/.bin/node.cmd') ? fs.readFileSync('node_modules/.bin/node.cmd', 'utf8') : null }));\n${body}\n`);
  }

  it('runs npm\'s npx-cli.js with the running node, never which/aqe/npx from PATH', () => {
    stubNpxCli("console.log(JSON.stringify({ advice: 'via-npx-cli' }));");
    const task = 'plan tests for "a & b" with 100% coverage';
    const res = runHelper(task);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ advice: 'via-npx-cli' });
    expect(existsSync(shimLog)).toBe(false);

    const { argv: args, noCwd, cwd, nodeCmd } = JSON.parse(readFileSync(argLog, 'utf8')) as { argv: string[]; noCwd?: string; cwd: string; nodeCmd: string | null };
    // cmd.exe, which npx uses for the package bin, must not search the cwd first.
    expect(noCwd).toBe('1');
    // #1534/#1541: npx runs from a throwaway dir under %LOCALAPPDATA%\agentic-qe\npx, not the project.
    expect(cwd.startsWith(join(scratch, 'AppData', 'Local', 'agentic-qe', 'npx', 'aqe-npx-'))).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    // npx walks node_modules/.bin up to the drive root; npm's bin shim finds this node first.
    expect(nodeCmd).toBe(`@"${join(nodeDir, 'node.exe')}" %*\r\n`);
    expect(args.slice(0, 6)).toEqual(['-y', '--allow-scripts=better-sqlite3,hnswlib-node', '--package=agentic-qe', 'agentic-qe', 'llm', 'advise']);
    expect(args[args.indexOf('--provider') + 1]).toBe('claude');
    // The task travels in the transcript file, not on any command line.
    expect(args.join(' ')).not.toContain(task);
  });

  it('exits 7 with a JSON error, and runs nothing, when npx-cli.js is missing', () => {
    const res = runHelper('plan tests');
    expect(res.status).toBe(7);
    const err = JSON.parse(res.stderr) as { error: string; exit_code: number; source: string };
    expect(err).toMatchObject({ exit_code: 7, source: 'advisor-call' });
    expect(err.error).toContain('npx-cli.js was not found');
    expect(existsSync(shimLog)).toBe(false);
  });

  it.each(['qe-x\r\nwhoami', 'qe-x" & calc & "', 'qe x'])('refuses hostile agent %j with exit 1, running nothing', (agent) => {
    stubNpxCli("console.log('{}');");
    const res = runHelper('plan tests', { agent });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stderr)).toMatchObject({ exit_code: 1, source: 'advisor-call' });
    expect(existsSync(argLog)).toBe(false);
  });

  it('forwards a CLI failure with its own exit status, marked source aqe-cli', () => {
    stubNpxCli("console.error(JSON.stringify({ error: 'No enabled LLM provider', exit_code: 7 })); process.exit(7);");
    const res = runHelper('plan tests');
    expect(res.status).toBe(7);
    // execFileSync also echoes the child's stderr; the helper's JSON is the last line.
    const err = JSON.parse(res.stderr.trim().split('\n').pop()!) as { error: string; source: string };
    expect(err.source).toBe('aqe-cli');
    expect(err.error).toContain('No enabled LLM provider');
  });

  it('reports a timeout distinctly: exit 124, timed_out, source advisor-call', () => {
    stubNpxCli('setTimeout(() => {}, 20_000);');
    const started = Date.now();
    const res = runHelper('plan tests', { env: { AQE_ADVISOR_TIMEOUT_MS: '500' } });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(res.status).toBe(124);
    expect(JSON.parse(res.stderr)).toMatchObject({ exit_code: 124, timed_out: true, source: 'advisor-call' });
  });

  it('reports a kill signal distinctly: exit 125 with the signal', () => {
    stubNpxCli("process.kill(process.pid, 'SIGTERM');");
    const res = runHelper('plan tests');
    expect(res.status).toBe(125);
    expect(JSON.parse(res.stderr)).toMatchObject({ exit_code: 125, signal: 'SIGTERM', source: 'advisor-call' });
  });
});
