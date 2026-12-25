/**
 * #1528: advisor_consult, called through the MCP protocol server on Windows
 * with the CLI bundle missing, must not execFile `npx` (a .cmd shim that
 * Node refuses to start without a shell). It runs npm's npx-cli.js with
 * node.exe, or, when that file is missing, a quoted command line for npx.cmd
 * found by absolute path on PATH, with shell:true. Either way the child gets
 * NoDefaultCurrentDirectoryInExePath=1, and hostile agent/provider/model values
 * are refused at the MCP boundary before anything runs.
 *
 * Windows is injected at the npm-cli-invocation module boundary (its platform
 * argument), never by changing process.platform. child_process.execFile is
 * mocked to record what would run; fs.existsSync steers the bundle, npx-cli.js
 * and npx.cmd.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const NPX_CMD_DIR = 'C:\\Program Files\\nodejs';
const NPX_CMD = `${NPX_CMD_DIR}\\npx.cmd`;

const state = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; opts: { shell?: unknown; env?: NodeJS.ProcessEnv } }>,
  npxCliPresent: true,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = (command: string, args: string[], opts: { shell?: unknown }, cb: (err: Error | null, out?: unknown) => void) => {
    state.calls.push({ command, args: [...args], opts });
    cb(null, { stdout: JSON.stringify({ advice: 'ok' }) + '\n', stderr: '' });
  };
  return { ...actual, default: { ...actual, execFile }, execFile };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (p: Parameters<typeof actual.existsSync>[0]) => {
    const s = String(p);
    if (s.endsWith(join('dist', 'cli', 'bundle.js'))) return false;
    if (s.endsWith(join('node_modules', 'npm', 'bin', 'npx-cli.js'))) return state.npxCliPresent;
    if (s === 'C:\\Program Files\\nodejs\\npx.cmd') return true;
    return actual.existsSync(p);
  };
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

vi.mock('../../../src/shared/npm-cli-invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/npm-cli-invocation.js')>();
  return {
    ...actual,
    npmCliInvocation: (tool: 'npm' | 'npx', _platform: NodeJS.Platform, execPath: string, exists: (p: string) => boolean) =>
      actual.npmCliInvocation(tool, 'win32', execPath, exists),
  };
});

import { createMCPProtocolServer, type MCPProtocolServer } from '../../../src/mcp/protocol-server.js';
import { privateTestDir } from '../../fixtures/npx-hostile-project';

const ownVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
const NPX_CLI = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');

describe('advisor_consult npx fallback on win32 (#1528)', () => {
  let server: MCPProtocolServer;
  let n = 0;

  async function consult(extra: Record<string, unknown> = {}) {
    const result = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: `plan tests ${++n}`, ...extra } },
    }) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  // The npx fallback makes (and sweeps) neutral dirs: keep them out of the real ~/.cache (#1541).
  let npxCache: string;

  beforeAll(() => {
    npxCache = privateTestDir('advisor-consult-cache-');
    vi.stubEnv('XDG_CACHE_HOME', npxCache);
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('LOCALAPPDATA', npxCache);
    // A cwd entry and a relative entry first: the resolver must skip both.
    vi.stubEnv('PATH', `.;node_modules\\.bin;${NPX_CMD_DIR};C:\\Windows\\system32`);
    // Some hosts (CI shells, agent harnesses) already export this flag; remove it
    // so the assertions below see only what the resolver adds.
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
    server = createMCPProtocolServer();
  });

  afterAll(async () => {
    await server?.stop();
    vi.unstubAllEnvs();
    rmSync(npxCache, { recursive: true, force: true });
  });

  beforeEach(() => {
    state.calls.length = 0;
  });

  it('runs npm\'s npx-cli.js with node, no shell, pinned to its own version, cwd exe search off', async () => {
    state.npxCliPresent = true;
    expect(await consult({ provider: 'claude', model: 'meta-llama/llama-3.1-8b-instruct:free' })).toEqual({ success: true, advice: 'ok' });
    expect(state.calls).toHaveLength(1);
    const [call] = state.calls;
    expect(call.command).toBe(process.execPath);
    expect(call.args.slice(0, 7)).toEqual([NPX_CLI, '-y', '--allow-scripts=better-sqlite3,hnswlib-node', `--package=agentic-qe@${ownVersion}`, 'agentic-qe', 'llm', 'advise']);
    expect(call.args.slice(-4)).toEqual(['--provider', 'claude', '--model', 'meta-llama/llama-3.1-8b-instruct:free']);
    expect(call.opts.shell).toBe(false);
    expect(process.env.NoDefaultCurrentDirectoryInExePath).toBeUndefined();
    expect(call.opts.env?.NoDefaultCurrentDirectoryInExePath).toBe('1');
  });

  it('falls back to the absolute npx.cmd from PATH, quoted, with shell:true, when npx-cli.js is missing', async () => {
    state.npxCliPresent = false;
    expect(await consult({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4' })).toEqual({ success: true, advice: 'ok' });
    expect(state.calls).toHaveLength(1);
    const [call] = state.calls;
    expect(call.opts.shell).toBe(true);
    expect(call.opts.env?.NoDefaultCurrentDirectoryInExePath).toBe('1');
    expect(call.args).toEqual([]);
    expect(call.command.startsWith(`"${NPX_CMD}" "-y" "--allow-scripts=better-sqlite3,hnswlib-node" "--package=agentic-qe@${ownVersion}" "agentic-qe" "llm" "advise" "--transcript" "`)).toBe(true);
    expect(call.command.endsWith('"--provider" "openrouter" "--model" "anthropic/claude-sonnet-4"')).toBe(true);
  });

  it.each([
    ['provider', 'x" & calc & "', /'provider' must match/],
    ['provider', 'claude"&whoami&"', /'provider' must match/],
    // #1682: a non-string fails the advertised schema before the handler runs.
    ['provider', ['claude'], /^Validation failed: provider must be of type string, got array$/],
    ['model', '%COMSPEC%', /'model' must match/],
    ['model', '!PATH!', /'model' must match/],
    ['model', 'm\r\nwhoami', /'model' must match/],
    ['model', 'x & echo pwned > marker', /'model' must match/],
    ['agent', 'qe-x\r\nwhoami', /'agent' must match/],
    ['agent', 'qe-x" & calc & "', /'agent' must match/],
  ])('on both routes, refuses hostile %s %j at the MCP boundary and runs nothing', async (field, value, message) => {
    for (const present of [true, false]) {
      state.npxCliPresent = present;
      const result = await consult({ [field]: value });
      expect(String(result.error)).toMatch(message);
    }
    expect(state.calls).toEqual([]);
  });
});
