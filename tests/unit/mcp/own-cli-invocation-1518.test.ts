/**
 * #1518: the MCP server ran `npx aqe ...` when `aqe` was not on PATH. On npm,
 * `aqe` is an unrelated package. The resolver must run the server's own CLI.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  advisorError,
  advisorResultFromStdout,
  withAdvisorSuccessFlag,
  defaultPackageRoot,
  extractFirstJsonBlock,
  parseCliJsonError,
  NPX_ALLOW_SCRIPTS,
  resolveOwnCliInvocation,
} from '../../../src/mcp/own-cli-invocation.js';

const ARGS = ['llm', 'advise', '--agent', 'qe-test-architect', '--json'];

function fakePackageRoot(opts: { bundle: boolean; name?: string; version?: string }): string {
  const root = mkdtempSync(join(tmpdir(), 'aqe-1518-root-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: opts.name ?? 'agentic-qe', version: opts.version ?? '9.9.9' }));
  if (opts.bundle) {
    mkdirSync(join(root, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(root, 'dist', 'cli', 'bundle.js'), '');
  }
  return root;
}

describe('resolveOwnCliInvocation (#1518)', () => {
  it('runs the bundled CLI with the current node binary when the bundle exists', () => {
    const root = fakePackageRoot({ bundle: true });
    try {
      const inv = resolveOwnCliInvocation(ARGS, { packageRoot: root });
      expect(inv).toEqual({ command: process.execPath, args: [join(root, 'dist', 'cli', 'bundle.js'), ...ARGS], source: 'own-bundle' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to npx agentic-qe pinned to its own package.json version when the bundle is missing', () => {
    const root = fakePackageRoot({ bundle: false, version: '3.99.1' });
    try {
      // A node with no npm installed next to it: bare npx (see the #1541 cases below).
      const inv = resolveOwnCliInvocation(ARGS, { packageRoot: root, execPath: join(root, 'no-npm', 'bin', 'node'), platform: 'linux' });
      expect(inv).toEqual({ command: 'npx', args: ['-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@3.99.1', 'agentic-qe', ...ARGS], source: 'npx-pinned' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses an explicit version over package.json', () => {
    const inv = resolveOwnCliInvocation(ARGS, { packageRoot: '/nonexistent', version: '1.2.3', exists: () => false });
    expect(inv.args.slice(0, 4)).toEqual(['-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@1.2.3', 'agentic-qe']);
  });

  it('does not pin a version read from a package.json that is not agentic-qe', () => {
    const root = fakePackageRoot({ bundle: false, name: 'aqe', version: '0.0.0' });
    try {
      const inv = resolveOwnCliInvocation(ARGS, { packageRoot: root });
      expect(inv.args[inv.args.indexOf(NPX_ALLOW_SCRIPTS) + 1]).toBe('--package=agentic-qe');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never names the unrelated npm package "aqe" in any strategy', () => {
    for (const exists of [() => true, () => false]) {
      const inv = resolveOwnCliInvocation(ARGS, { packageRoot: '/pkg', version: '1.0.0', exists });
      expect(inv.command).not.toBe('aqe');
      expect(inv.args.filter((a) => a === 'aqe' || a.startsWith('aqe@'))).toEqual([]);
    }
  });

  it('POSIX: runs npm\'s npx-cli.js installed with node, not `npx` from PATH (#1541)', () => {
    const npxCli = join('/opt/node', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    const exists = (p: string) => p === npxCli;
    for (const platform of ['linux', 'darwin'] as const) {
      const inv = resolveOwnCliInvocation(ARGS, { packageRoot: '/pkg', version: '1.2.3', execPath: '/opt/node/bin/node', exists, platform });
      expect(inv).toEqual({
        command: '/opt/node/bin/node', args: [npxCli, '-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@1.2.3', 'agentic-qe', ...ARGS], source: 'npx-pinned',
      });
    }
  });

  it('POSIX: falls back to bare npx only when node has no npm installed next to it (#1541)', () => {
    const inv = resolveOwnCliInvocation(ARGS, { packageRoot: '/pkg', version: '1.2.3', execPath: '/usr/bin/node', exists: () => false, platform: 'linux' });
    expect(inv).toEqual({ command: 'npx', args: ['-y', NPX_ALLOW_SCRIPTS, '--package=agentic-qe@1.2.3', 'agentic-qe', ...ARGS], source: 'npx-pinned' });
  });

  it('accepts an injected node binary', () => {
    const inv = resolveOwnCliInvocation(ARGS, { packageRoot: '/pkg', execPath: '/opt/node', exists: () => true });
    expect(inv.command).toBe('/opt/node');
  });

  it('locates the agentic-qe package root from its own module path', () => {
    const pkg = JSON.parse(readFileSync(join(defaultPackageRoot(), 'package.json'), 'utf-8')) as { name: string };
    expect(pkg.name).toBe('agentic-qe');
  });
});

describe('CLI output parsing (#1518 parity)', () => {
  it('extracts the first JSON block around log lines', () => {
    const out = 'log line\n{\n  "a": { "b": 1 }\n}\ntrailing {not json}\n';
    expect(JSON.parse(extractFirstJsonBlock(out))).toEqual({ a: { b: 1 } });
    expect(extractFirstJsonBlock('no json here')).toBe('');
  });

  it('returns the JSON error a failed CLI printed on stderr, else on stdout', () => {
    expect(parseCliJsonError({ stderr: '{"error":"x","exit_code":1}', stdout: '' })).toEqual({ error: 'x', exit_code: 1 });
    expect(parseCliJsonError({ stderr: 'boom', stdout: '{"error":"y"}' })).toEqual({ error: 'y' });
  });

  it('ignores output without a JSON error object', () => {
    expect(parseCliJsonError({ stderr: 'boom', stdout: '' })).toBeUndefined();
    expect(parseCliJsonError({ stdout: '{"advice":"ok"}' })).toBeUndefined();
    expect(parseCliJsonError({ stderr: '{ broken' })).toBeUndefined();
    expect(parseCliJsonError(new Error('x'))).toBeUndefined();
    expect(parseCliJsonError(null)).toBeUndefined();
  });
});

// #1684: advisor_consult answers in the MCP envelope: a boolean `success`,
// with the CLI's own fields kept as they are.
describe('advisor_consult result envelope (#1684)', () => {
  it('adds success: true to an advice result and keeps its fields', () => {
    expect(advisorResultFromStdout('log\n{"advice":"ok","model":"m"}\n')).toEqual({ success: true, advice: 'ok', model: 'm' });
  });

  it('adds success: false to a CLI error and keeps error and exit_code', () => {
    expect(withAdvisorSuccessFlag({ error: 'No enabled LLM provider is available for advisor.', exit_code: 1 }))
      .toEqual({ success: false, error: 'No enabled LLM provider is available for advisor.', exit_code: 1 });
  });

  it('keeps a success flag the result already has', () => {
    expect(withAdvisorSuccessFlag({ success: false, advice: 'x' })).toEqual({ success: false, advice: 'x' });
  });

  it.each([
    ['empty output', ''],
    ['log lines only', 'starting\ndone\n'],
    ['broken JSON', '{ "advice": \n'],
  ])('reports %s as a failure, never an empty success', (_label, stdout) => {
    expect(advisorResultFromStdout(stdout)).toEqual({
      success: false,
      error: 'advisor_consult: the advisor CLI printed no JSON result',
    });
  });

  it('builds a failure from a message', () => {
    expect(advisorError("advisor_consult: 'task' is required (non-empty string)"))
      .toEqual({ success: false, error: "advisor_consult: 'task' is required (non-empty string)" });
  });
});
