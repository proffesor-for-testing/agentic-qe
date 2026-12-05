/**
 * #1528: when the CLI bundle is missing, the MCP server falls back to npx. On
 * Windows `npx` is the batch shim `npx.cmd`, which execFile cannot start
 * without a shell (CVE-2024-27980). The resolver must run npm's npx-cli.js with
 * node.exe, and only take a quoted `npx.cmd` shell command line when that file
 * is missing, refusing any argument cmd.exe would interpret.
 *
 * The platform is injected through the resolver's `platform` option; nothing
 * here touches process.platform.
 */
import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { NPX_ALLOW_SCRIPTS, resolveOwnCliInvocation } from '../../../src/mcp/own-cli-invocation.js';
import { windowsCmdLine } from '../../../src/shared/npm-cli-invocation.js';

const NODE_EXE = 'C:\\Program Files\\nodejs\\node.exe';
// The host path module, like the resolver: path.win32 on a real Windows host.
const NPX_CLI = join(dirname(NODE_EXE), 'node_modules', 'npm', 'bin', 'npx-cli.js');
// A temp dir with a space and an ampersand, as os.tmpdir() can return.
const TRANSCRIPT = 'C:\\Users\\Ann & Bob\\AppData\\Local\\Temp\\aqe-advisor\\mcp-1.json';
const ARGS = ['llm', 'advise', '--transcript', TRANSCRIPT, '--agent', 'qe-test-architect', '--json'];

/** Bundle missing; npm's npx-cli.js present or not. */
function resolveWin32(npxCliPresent: boolean, cliArgs: readonly string[] = ARGS) {
  return resolveOwnCliInvocation(cliArgs, {
    packageRoot: 'C:\\aqe',
    version: '3.15.25',
    execPath: NODE_EXE,
    platform: 'win32',
    exists: (p) => npxCliPresent && p === NPX_CLI,
  });
}

describe('resolveOwnCliInvocation on win32 (#1528)', () => {
  it('runs npm\'s npx-cli.js with node.exe, never the npx.cmd shim', () => {
    expect(resolveWin32(true)).toEqual({
      command: NODE_EXE,
      args: [NPX_CLI, '-y', NPX_ALLOW_SCRIPTS, 'agentic-qe@3.15.25', ...ARGS],
      source: 'npx-pinned',
    });
  });

  it('needs no shell on that route, so arguments stay argv entries', () => {
    const inv = resolveWin32(true, [...ARGS, '--provider', 'x" & calc & "', '--model', '%COMSPEC%']);
    expect(inv.shell).toBeUndefined();
    expect(inv.args.slice(-4)).toEqual(['--provider', 'x" & calc & "', '--model', '%COMSPEC%']);
  });

  it('still prefers the shipped bundle on win32', () => {
    const inv = resolveOwnCliInvocation(ARGS, {
      packageRoot: 'C:\\aqe', execPath: NODE_EXE, platform: 'win32', exists: () => true,
    });
    expect(inv.source).toBe('own-bundle');
    expect(inv.command).toBe(NODE_EXE);
  });

  it('falls back to a fully quoted npx.cmd command line with shell:true when npx-cli.js is missing', () => {
    const inv = resolveWin32(false);
    expect(inv.source).toBe('npx-cmd-shell');
    expect(inv.shell).toBe(true);
    expect(inv.args).toEqual([]);
    expect(inv.command).toBe(
      `npx.cmd "-y" "${NPX_ALLOW_SCRIPTS}" "agentic-qe@3.15.25" "llm" "advise" `
      + `"--transcript" "${TRANSCRIPT}" "--agent" "qe-test-architect" "--json"`,
    );
  });

  it('keeps POSIX behaviour unchanged: plain npx from PATH, no shell', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const inv = resolveOwnCliInvocation(ARGS, {
        packageRoot: '/pkg', version: '3.15.25', execPath: '/usr/bin/node', platform, exists: () => false,
      });
      expect(inv).toEqual({ command: 'npx', args: ['-y', NPX_ALLOW_SCRIPTS, 'agentic-qe@3.15.25', ...ARGS], source: 'npx-pinned' });
    }
  });
});

describe('npx.cmd shell route refuses hostile input (#1528)', () => {
  // provider/model come from MCP tool input; the transcript path from os.tmpdir().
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

  it.each(HOSTILE)('throws for a hostile model or transcript path %j as well', (value) => {
    expect(() => resolveWin32(false, [...ARGS, '--model', value])).toThrow(/cmd\.exe/);
    expect(() => resolveWin32(false, ['llm', 'advise', '--transcript', `C:\\Temp\\${value}\\t.json`])).toThrow(/cmd\.exe/);
  });

  it('leaves no unquoted shell metacharacter in an accepted command line', () => {
    const tokens = ['C:\\A & B\\t.json', 'a|b', '<in', 'out>', '(x)', 'semi;colon', 'comma,eq=1', "it's", 'ünïcödé'];
    const line = windowsCmdLine('npx.cmd', tokens);
    // Every argument is wrapped in one pair of quotes; outside them only the program and spaces.
    expect(line).toBe(['npx.cmd', ...tokens.map((t) => `"${t}"`)].join(' '));
    const outsideQuotes = line.split('"').filter((_, i) => i % 2 === 0).join('');
    expect(outsideQuotes).toMatch(/^npx\.cmd *$/);
  });

  it('leaves a bare program name unquoted (a quoted "npx.cmd" breaks the shim\'s %~dp0) but quotes a path with spaces', () => {
    expect(windowsCmdLine('npx.cmd', ['-y'])).toBe('npx.cmd "-y"');
    expect(windowsCmdLine('C:\\nodejs\\npx.cmd', ['-y'])).toBe('C:\\nodejs\\npx.cmd "-y"');
    expect(windowsCmdLine('C:\\Program Files\\nodejs\\npx.cmd', ['-y'])).toBe('"C:\\Program Files\\nodejs\\npx.cmd" "-y"');
    expect(windowsCmdLine('C:\\A&B\\shim.cmd', [])).toBe('"C:\\A&B\\shim.cmd"');
  });

  it('doubles trailing backslashes so the closing quote is not escaped (CRT argv rules)', () => {
    expect(windowsCmdLine('npx.cmd', ['C:\\dir\\', 'C:\\dir\\\\', 'a\\b'])).toBe('npx.cmd "C:\\dir\\\\" "C:\\dir\\\\\\\\" "a\\b"');
  });
});
