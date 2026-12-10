/**
 * #1528: when the CLI bundle is missing, the MCP server falls back to npx. On
 * Windows `npx` is the batch shim `npx.cmd`, which execFile cannot start
 * without a shell (CVE-2024-27980). The resolver must run npm's npx-cli.js with
 * node.exe, and only take a quoted `npx.cmd` shell command line when that file
 * is missing, with npx.cmd found by absolute path (never in the cwd) and any
 * argument cmd.exe would interpret refused. advisor_consult input is validated
 * at the MCP boundary, because npx itself starts the package bin via cmd.exe.
 *
 * The platform is injected through the resolver's `platform` option; nothing
 * here touches process.platform.
 */
import { describe, expect, it } from 'vitest';
import { dirname, join, win32 } from 'node:path';
import { NPX_ALLOW_SCRIPTS, resolveOwnCliInvocation, validateAdvisorInput } from '../../../src/mcp/own-cli-invocation.js';
import { findOnWindowsPath, windowsCmdLine } from '../../../src/shared/npm-cli-invocation.js';

const NODE_DIR = 'C:\\Program Files\\nodejs';
const NODE_EXE = `${NODE_DIR}\\node.exe`;
// The host path module, like npmCliInvocation: path.win32 on a real Windows host.
const NPX_CLI = join(dirname(NODE_EXE), 'node_modules', 'npm', 'bin', 'npx-cli.js');
const NPX_CMD = `${NODE_DIR}\\npx.cmd`;
// `.` and a relative entry come first, and each holds a planted npx.cmd.
const PATH_ENV = `.;tools\\bin;"${NODE_DIR}";C:\\Windows\\system32`;
const PLANTED = new Set(['npx.cmd', '.\\npx.cmd', win32.join('.', 'npx.cmd'), win32.join('tools\\bin', 'npx.cmd')]);
const NO_CWD_SEARCH = { NoDefaultCurrentDirectoryInExePath: '1' };
// A temp dir with a space and an ampersand, as os.tmpdir() can return.
const TRANSCRIPT = 'C:\\Users\\Ann & Bob\\AppData\\Local\\Temp\\aqe-advisor\\mcp-1.json';
const ARGS = ['llm', 'advise', '--transcript', TRANSCRIPT, '--agent', 'qe-test-architect', '--json'];

/** Bundle missing; npm's npx-cli.js present or not; npx.cmd in NODE_DIR unless `npxCmdOnPath` is false. */
function resolveWin32(npxCliPresent: boolean, cliArgs: readonly string[] = ARGS, npxCmdOnPath = true) {
  return resolveOwnCliInvocation(cliArgs, {
    packageRoot: 'C:\\aqe',
    version: '3.15.25',
    execPath: NODE_EXE,
    platform: 'win32',
    pathEnv: PATH_ENV,
    exists: (p) => (npxCliPresent && p === NPX_CLI) || (npxCmdOnPath && p === NPX_CMD) || PLANTED.has(p),
  });
}

describe('resolveOwnCliInvocation on win32 (#1528)', () => {
  it('runs npm\'s npx-cli.js with node.exe, never the npx.cmd shim, and stops cmd.exe searching the cwd', () => {
    expect(resolveWin32(true)).toEqual({
      command: NODE_EXE,
      args: [NPX_CLI, '-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@3.15.25', 'agentic-qe', ...ARGS],
      source: 'npx-pinned',
      env: NO_CWD_SEARCH,
    });
  });

  it('needs no shell of its own on that route, so arguments stay argv entries', () => {
    const inv = resolveWin32(true, [...ARGS, '--model', 'meta-llama/llama-3.1-8b-instruct:free']);
    expect(inv.shell).toBeUndefined();
    expect(inv.args.slice(-2)).toEqual(['--model', 'meta-llama/llama-3.1-8b-instruct:free']);
  });

  it('still prefers the shipped bundle on win32', () => {
    const inv = resolveOwnCliInvocation(ARGS, {
      packageRoot: 'C:\\aqe', execPath: NODE_EXE, platform: 'win32', exists: () => true,
    });
    expect(inv.source).toBe('own-bundle');
    expect(inv.command).toBe(NODE_EXE);
  });

  it('falls back to npx.cmd by absolute path from PATH, quoted, with shell:true, when npx-cli.js is missing', () => {
    const inv = resolveWin32(false);
    expect(inv.source).toBe('npx-cmd-shell');
    expect(inv.shell).toBe(true);
    expect(inv.args).toEqual([]);
    expect(inv.env).toEqual(NO_CWD_SEARCH);
    expect(inv.command).toBe(
      `"${NPX_CMD}" "-y" "${NPX_ALLOW_SCRIPTS}" "--package=agentic-qe@3.15.25" "agentic-qe" "llm" "advise" `
      + `"--transcript" "${TRANSCRIPT}" "--agent" "qe-test-architect" "--json"`,
    );
  });

  it('never picks an npx.cmd from the cwd or a relative PATH entry', () => {
    expect(findOnWindowsPath('npx.cmd', PATH_ENV, (p) => PLANTED.has(p) || p === NPX_CMD)).toBe(NPX_CMD);
    expect(findOnWindowsPath('npx.cmd', '.;tools\\bin;\\rooted;C:relative', () => true)).toBeUndefined();
    expect(findOnWindowsPath('npx.cmd', '\\\\server\\share\\node', () => true)).toBe('\\\\server\\share\\node\\npx.cmd');
  });

  it('never picks a project\'s node_modules\\.bin\\npx.cmd that npm put first on PATH (#1541)', () => {
    const projectBin = 'C:\\proj\\node_modules\\.bin';
    const inv = resolveOwnCliInvocation(ARGS, {
      packageRoot: 'C:\\aqe', version: '3.15.25', execPath: NODE_EXE, platform: 'win32',
      pathEnv: `${projectBin};"${NODE_DIR}"`,
      exists: (p) => p === win32.join(projectBin, 'npx.cmd') || p === NPX_CMD,
    });
    expect(inv.source).toBe('npx-cmd-shell');
    expect(inv.command.startsWith(`"${NPX_CMD}" `)).toBe(true);
  });

  it('runs nothing and says why when npx.cmd is on no absolute PATH entry', () => {
    expect(() => resolveWin32(false, ARGS, false)).toThrow(/npx\.cmd is not in any absolute PATH directory/);
  });

  it('keeps POSIX behaviour unchanged: plain npx from PATH, no shell, no env changes', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const inv = resolveOwnCliInvocation(ARGS, {
        packageRoot: '/pkg', version: '3.15.25', execPath: '/usr/bin/node', platform, exists: () => false,
      });
      expect(inv).toEqual({ command: 'npx', args: ['-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@3.15.25', 'agentic-qe', ...ARGS], source: 'npx-pinned' });
    }
  });
});

describe('npx.cmd shell route refuses hostile input (#1528)', () => {
  // agent/provider/model come from MCP tool input; the transcript path from os.tmpdir().
  const HOSTILE = [
    'x" & calc & "',
    '"',
    'claude" & del /q C:\\* & rem "',
    '%COMSPEC%',
    '%PATH:~0,1%',
    '!PATH!',
    'a^&b',
    'line1\r\nwhoami',
    'line1\nwhoami',
    'nul\u0000byte',
    'tab\there',
  ];

  it.each(HOSTILE)('throws instead of building a command line for provider %j', (value) => {
    expect(() => resolveWin32(false, [...ARGS, '--provider', value])).toThrow(/Refusing to pass .* through cmd\.exe/);
  });

  it.each(HOSTILE)('throws for a hostile agent, model or transcript path %j as well', (value) => {
    expect(() => resolveWin32(false, ['llm', 'advise', '--agent', value])).toThrow(/cmd\.exe/);
    expect(() => resolveWin32(false, [...ARGS, '--model', value])).toThrow(/cmd\.exe/);
    expect(() => resolveWin32(false, ['llm', 'advise', '--transcript', `C:\\Temp\\${value}\\t.json`])).toThrow(/cmd\.exe/);
  });

  it('refuses a non-string argument with a clear error', () => {
    expect(() => windowsCmdLine(NPX_CMD, [['claude'] as unknown as string])).toThrow(/Refusing to pass/);
  });

  it('refuses a bare or relative program (cmd.exe would search the cwd first)', () => {
    for (const program of ['npx.cmd', '.\\npx.cmd', 'tools\\npx.cmd', '\\npx.cmd', 'C:npx.cmd']) {
      expect(() => windowsCmdLine(program, [])).toThrow(/must be an absolute path/);
    }
  });

  it('leaves no unquoted shell metacharacter in an accepted command line', () => {
    const tokens = ['C:\\A & B\\t.json', 'a|b', '<in', 'out>', '(x)', 'semi;colon', 'comma,eq=1', "it's", 'ünïcödé'];
    const line = windowsCmdLine(NPX_CMD, tokens);
    // Every token, program included, is wrapped in one pair of quotes; between them only spaces.
    expect(line).toBe([NPX_CMD, ...tokens].map((t) => `"${t}"`).join(' '));
    const outsideQuotes = line.split('"').filter((_, i) => i % 2 === 0).join('');
    expect(outsideQuotes).toMatch(/^ *$/);
  });

  it('doubles trailing backslashes so the closing quote is not escaped (CRT argv rules)', () => {
    expect(windowsCmdLine('C:\\n\\npx.cmd', ['C:\\dir\\', 'C:\\dir\\\\', 'a\\b'])).toBe('"C:\\n\\npx.cmd" "C:\\dir\\\\" "C:\\dir\\\\\\\\" "a\\b"');
  });
});

describe('validateAdvisorInput: the MCP boundary (#1528)', () => {
  it.each([
    ['anthropic/claude-sonnet-4', 'openrouter'],
    ['meta-llama/llama-3.1-8b-instruct:free', 'openrouter'],
    ['llama3.1:8b', 'ollama'],
    ['anthropic.claude-3-5-sonnet-20240620-v1:0', 'bedrock'],
    ['gpt-4o_deploy', 'azure-openai'],
    ['claude-opus-4-1@20250805', 'claude'],
    ['local-model', 'my-host-2'],
  ])('accepts real model id %j with provider %j', (model, provider) => {
    expect(validateAdvisorInput({ agent: ' qe-test-architect ', provider, model })).toEqual({ agent: 'qe-test-architect', provider, model });
  });

  it('treats an absent or empty provider/model as not given', () => {
    expect(validateAdvisorInput({ agent: 'qe-x', provider: '', model: undefined })).toEqual({ agent: 'qe-x' });
  });

  it.each(['x" & calc & "', 'claude & whoami', 'm\r\nwhoami', '%COMSPEC%', 'a b', 'x'.repeat(129)])('refuses hostile model %j', (model) => {
    expect(validateAdvisorInput({ agent: 'qe-x', model })).toEqual({ error: expect.stringMatching(/'model' must match/) });
  });

  it.each(['Claude', 'claude&calc', 'open router', '-flag', 'm\nx'])('refuses provider %j', (provider) => {
    expect(validateAdvisorInput({ agent: 'qe-x', provider })).toEqual({ error: expect.stringMatching(/'provider' must match/) });
  });

  it.each(['qe x', 'qe-x & calc', 'qe\r\nx', '!PATH!'])('refuses hostile agent %j', (agent) => {
    expect(validateAdvisorInput({ agent })).toEqual({ error: expect.stringMatching(/'agent' must match/) });
  });

  it('gives a clear error for non-string values', () => {
    expect(validateAdvisorInput({ agent: 'qe-x', provider: ['claude'] })).toEqual({ error: "advisor_consult: 'provider' must be a string" });
    expect(validateAdvisorInput({ agent: 'qe-x', model: 42 })).toEqual({ error: "advisor_consult: 'model' must be a string" });
    expect(validateAdvisorInput({ agent: ['qe-x'] })).toEqual({ error: "advisor_consult: 'agent' is required (non-empty string)" });
  });
});
