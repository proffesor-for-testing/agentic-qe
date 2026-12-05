/**
 * #1528: advisor_consult, called through the MCP protocol server on Windows
 * with the CLI bundle missing, must not execFile `npx` (a .cmd shim that
 * Node refuses to start without a shell). It runs npm's npx-cli.js with
 * node.exe, or, when that file is missing, a fully quoted `npx.cmd` command
 * line with shell:true, and refuses hostile provider/model values there.
 *
 * Windows is injected at the npm-cli-invocation module boundary (its platform
 * argument), never by changing process.platform. child_process.execFile is
 * mocked to record what would run; fs.existsSync steers the bundle and npx-cli.js.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; opts: { shell?: unknown } }>,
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

const ownVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
const NPX_CLI = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');

describe('advisor_consult npx fallback on win32 (#1528)', () => {
  let server: MCPProtocolServer;
  let n = 0;

  async function consult(extra: Record<string, string> = {}) {
    const result = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: `plan tests ${++n}`, ...extra } },
    }) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  beforeAll(() => {
    server = createMCPProtocolServer();
  });

  afterAll(async () => {
    await server?.stop();
  });

  beforeEach(() => {
    state.calls.length = 0;
  });

  it('runs npm\'s npx-cli.js with node, no shell, pinned to its own version', async () => {
    state.npxCliPresent = true;
    expect(await consult({ provider: 'claude' })).toEqual({ advice: 'ok' });
    expect(state.calls).toHaveLength(1);
    const [call] = state.calls;
    expect(call.command).toBe(process.execPath);
    expect(call.args.slice(0, 6)).toEqual([NPX_CLI, '-y', '--allow-scripts=better-sqlite3,hnswlib-node', `agentic-qe@${ownVersion}`, 'llm', 'advise']);
    expect(call.args).toEqual(expect.arrayContaining(['--provider', 'claude']));
    expect(call.opts.shell).toBe(false);
  });

  it('passes hostile provider/model values as plain argv on that route', async () => {
    state.npxCliPresent = true;
    await consult({ provider: 'x" & calc & "', model: '%COMSPEC%' });
    const [call] = state.calls;
    expect(call.opts.shell).toBe(false);
    expect(call.args.slice(-4)).toEqual(['--provider', 'x" & calc & "', '--model', '%COMSPEC%']);
  });

  it('falls back to a quoted npx.cmd command line with shell:true when npx-cli.js is missing', async () => {
    state.npxCliPresent = false;
    expect(await consult({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4' })).toEqual({ advice: 'ok' });
    expect(state.calls).toHaveLength(1);
    const [call] = state.calls;
    expect(call.opts.shell).toBe(true);
    expect(call.args).toEqual([]);
    expect(call.command.startsWith(`"npx.cmd" "-y" "--allow-scripts=better-sqlite3,hnswlib-node" "agentic-qe@${ownVersion}" "llm" "advise" "--transcript" "`)).toBe(true);
    expect(call.command.endsWith('"--provider" "openrouter" "--model" "anthropic/claude-sonnet-4"')).toBe(true);
  });

  it.each([
    ['provider', 'x" & calc & "'],
    ['provider', 'claude"&whoami&"'],
    ['model', '%COMSPEC%'],
    ['model', '!PATH!'],
    ['model', 'm\r\nwhoami'],
  ])('on the shell route, refuses hostile %s %j and runs nothing', async (field, value) => {
    state.npxCliPresent = false;
    const result = await consult({ [field]: value });
    expect(String(result.error)).toMatch(/Refusing to pass .* through cmd\.exe/);
    expect(state.calls).toEqual([]);
  });
});
