/**
 * #1518: advisor_consult, called through the MCP protocol server with `aqe`
 * absent from PATH, must run the server's own CLI, never `npx aqe` (an
 * unrelated npm package). child_process.execFile is mocked at the boundary to
 * record which command would run; fs.existsSync is steered for the bundle.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  bundlePresent: true,
  failWith: null as null | { stdout: string; stderr: string },
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = (command: string, args: string[], _opts: unknown, cb: (err: Error | null, out?: unknown) => void) => {
    state.calls.push({ command, args: [...args] });
    // `which aqe` fails: aqe is not on PATH.
    if (command === 'which') {
      cb(Object.assign(new Error('which: no aqe'), { code: 1 }));
      return;
    }
    if (state.failWith) {
      cb(Object.assign(new Error(`Command failed: ${command} ${args.join(' ')}`), { code: 1, ...state.failWith }));
      return;
    }
    cb(null, { stdout: JSON.stringify({ advice: 'ok', ran: command }) + '\n', stderr: '' });
  };
  return { ...actual, default: { ...actual, execFile }, execFile };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (p: Parameters<typeof actual.existsSync>[0]) =>
    String(p).endsWith(join('dist', 'cli', 'bundle.js')) ? state.bundlePresent : actual.existsSync(p);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

import { createMCPProtocolServer, type MCPProtocolServer } from '../../../src/mcp/protocol-server.js';
import { privateTestDir } from '../../fixtures/npx-hostile-project';
import { nodeBundledNpmCli } from '../../../src/shared/npm-cli-invocation.js';

const ownVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;

describe('advisor_consult runs its own CLI, never `npx aqe` (#1518)', () => {
  let server: MCPProtocolServer;
  let n = 0;

  // Distinct tasks: identical repeated calls would trip loop detection.
  async function consult() {
    const result = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: `plan tests ${++n}` } },
    }) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  function advisorCall() {
    const advise = state.calls.filter((c) => c.args.includes('advise'));
    expect(advise).toHaveLength(1);
    return advise[0];
  }

  // The npx fallback makes (and sweeps) neutral dirs: keep them out of the real ~/.cache (#1541).
  let npxCache: string;

  beforeAll(() => {
    npxCache = privateTestDir('advisor-consult-cache-');
    vi.stubEnv('XDG_CACHE_HOME', npxCache);
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('LOCALAPPDATA', npxCache);
    vi.stubEnv('PATH', '/usr/bin:/bin');
    server = createMCPProtocolServer();
  });

  afterAll(async () => {
    await server?.stop();
    vi.unstubAllEnvs();
    rmSync(npxCache, { recursive: true, force: true });
  });

  beforeEach(() => {
    state.calls.length = 0;
    state.failWith = null;
  });

  it('runs the shipped CLI bundle with the current node binary', async () => {
    state.bundlePresent = true;
    const result = await consult();
    const call = advisorCall();
    expect(call.command).toBe(process.execPath);
    expect(call.args[0]).toMatch(/dist[\\/]cli[\\/]bundle\.js$/);
    expect(call.args.slice(1, 3)).toEqual(['llm', 'advise']);
    // #1684: the CLI's fields plus the MCP envelope's boolean success.
    expect(result).toEqual({ success: true, advice: 'ok', ran: process.execPath });
  });

  it('falls back to npx agentic-qe@<own version> when the bundle is missing', async () => {
    state.bundlePresent = false;
    await consult();
    const call = advisorCall();
    // #1541: npm's npx-cli.js installed with this node when there is one, else bare npx.
    const npxCli = nodeBundledNpmCli('npx');
    expect(call.command).toBe(npxCli ? process.execPath : 'npx');
    const npxArgs = npxCli ? call.args.slice(1) : call.args;
    if (npxCli) expect(call.args[0]).toBe(npxCli);
    expect(npxArgs.slice(0, 6)).toEqual(['-y', '--allow-scripts=better-sqlite3,hnswlib-node', `--package=agentic-qe@${ownVersion}`, 'agentic-qe', 'llm', 'advise']);
    expect(call.args).toEqual(expect.arrayContaining(['--agent', 'qe-test-architect', '--json']));
  });

  it('never runs `aqe` or `npx aqe`', async () => {
    for (const present of [true, false]) {
      state.bundlePresent = present;
      await consult();
    }
    for (const c of state.calls) {
      expect(c.command).not.toBe('aqe');
      // PATH is not consulted: a different global aqe must not answer for this server.
      expect(c.command).not.toBe('which');
      if (c.command === 'npx') expect(c.args).not.toContain('aqe');
    }
  });

  it('returns the CLI\'s own JSON error when the CLI fails (MCP-CLI parity)', async () => {
    state.bundlePresent = true;
    const cliError = { error: 'No enabled LLM provider is available for advisor.', exit_code: 1 };
    state.failWith = { stdout: '', stderr: JSON.stringify(cliError, null, 2) + '\n' };
    // #1684: the CLI's own error fields, plus success: false.
    expect(await consult()).toEqual({ success: false, ...cliError });
  });

  it('keeps the wrapper message when the CLI printed no JSON', async () => {
    state.bundlePresent = true;
    state.failWith = { stdout: '', stderr: 'segfault\n' };
    const result = await consult();
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/^Command failed: /);
  });
});
