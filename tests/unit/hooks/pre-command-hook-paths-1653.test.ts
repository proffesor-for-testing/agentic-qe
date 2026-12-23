/**
 * #1653: the dangerous-command guard through each platform's REAL hook path.
 *
 * No host passes the command as `--command`: Claude Code sends the tool call
 * as JSON on stdin (its `$TOOL_INPUT_command` is never set), and the Codex
 * and Antigravity adapters forward a translated payload on stdin. These tests
 * run the built CLI (dist/cli/bundle.js) through the installed shim
 * (.claude/hooks/aqe-hook.cjs) exactly as each host invokes it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const BUNDLE = join(REPO_ROOT, 'dist/cli/bundle.js');
const SHIM = join(REPO_ROOT, '.claude/hooks/aqe-hook.cjs');
const CODEX_ADAPTER = join(REPO_ROOT, '.codex/hooks/aqe-codex-hook.cjs');
const ANTIGRAVITY_ADAPTER = join(REPO_ROOT, '.antigravity/hooks/aqe-antigravity-hook.cjs');

const ROOT_DELETE = 'rm -rf /';
const ROOT_DELETE_REASON = 'Dangerous command blocked: Recursive delete of root filesystem';
const TIMEOUT = 60_000;

/** The PreToolUse Bash hook command `aqe init` writes to .claude/settings.json. */
function installedPreCommandHook(): string {
  const source = readFileSync(join(REPO_ROOT, 'src/init/phases/07-hooks.ts'), 'utf8');
  const match = source.match(/command: '(node "\$\{CLAUDE_PROJECT_DIR:-\.\}\/\.claude\/hooks\/aqe-hook\.cjs" pre-command [^']*)'/);
  if (!match) throw new Error('pre-command hook not found in src/init/phases/07-hooks.ts');
  return match[1];
}

let project = '';

function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A developer's AQE_* settings (strict modes, timeouts) must not leak in.
    if (!key.startsWith('AQE_') && key !== 'TOOL_INPUT_command') env[key] = value;
  }
  return {
    ...env,
    CLAUDE_PROJECT_DIR: project,
    AQE_HOOK_BUNDLE: BUNDLE,
    AQE_HOOK_TIMEOUT_MS: '30000',
    ...extra,
  };
}

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'aqe-1653-'));
  execFileSync('git', ['init', '--quiet', project]);
  mkdirSync(join(project, '.claude/hooks'), { recursive: true });
  mkdirSync(join(project, '.codex/hooks'), { recursive: true });
  copyFileSync(SHIM, join(project, '.claude/hooks/aqe-hook.cjs'));
  copyFileSync(SHIM, join(project, '.codex/hooks/aqe-runtime.cjs'));
  copyFileSync(CODEX_ADAPTER, join(project, '.codex/hooks/aqe-codex-hook.cjs'));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('Claude Code: settings.json command, event on stdin', () => {
  function claudeHook(command: string, env: Record<string, string> = {}): Record<string, unknown> {
    const stdout = execFileSync('sh', ['-c', installedPreCommandHook()], {
      cwd: project,
      env: hostEnv(env),
      input: JSON.stringify({
        session_id: 's1',
        cwd: project,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command, description: 'test' },
        tool_use_id: 'toolu_1653',
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    return JSON.parse(stdout);
  }

  it('the installed hook passes an empty --command, so the CLI must read stdin', () => {
    expect(installedPreCommandHook()).toContain('--command "$TOOL_INPUT_command" --json');
  });

  it('denies a root delete read from the stdin event', () => {
    expect(claudeHook(ROOT_DELETE)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: ROOT_DELETE_REASON,
      },
    });
  }, TIMEOUT);

  it('denies a wrapped root delete', () => {
    const out = claudeHook(`timeout 10 bash -c "${ROOT_DELETE}"`);
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('returns no permission decision for a safe command', () => {
    expect(claudeHook('ls -la')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  }, TIMEOUT);

  it('warns, without deciding, about git push --force by default', () => {
    const out = claudeHook('git push --force origin main');
    expect(out.hookSpecificOutput).not.toHaveProperty('permissionDecision');
    expect(out.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      additionalContext: expect.stringContaining('Force push can overwrite remote history'),
    });
  }, TIMEOUT);

  it('denies git reset --hard with AQE_STRICT_COMMAND_GUARD=1', () => {
    expect(claudeHook('git reset --hard', { AQE_STRICT_COMMAND_GUARD: '1' }).hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Dangerous command blocked: Hard reset discards uncommitted changes',
    });
  }, TIMEOUT);

  it('fails open with no decision on an unparseable event', () => {
    const stdout = execFileSync('sh', ['-c', installedPreCommandHook()], {
      cwd: project, env: hostEnv(), input: '{not json', encoding: 'utf8', timeout: TIMEOUT,
    });
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  }, TIMEOUT);
});

describe('manual invocation: --command still works without stdin', () => {
  it('denies the command given as a flag', () => {
    const stdout = execFileSync(process.execPath, [join(project, '.claude/hooks/aqe-hook.cjs'),
      'pre-command', '--command', ROOT_DELETE, '--json'], {
      cwd: project, env: hostEnv(), input: '', encoding: 'utf8', timeout: TIMEOUT,
    });
    expect(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason).toBe(ROOT_DELETE_REASON);
  }, TIMEOUT);

  it('the flag wins over the stdin event', () => {
    const stdout = execFileSync(process.execPath, [join(project, '.claude/hooks/aqe-hook.cjs'),
      'pre-command', '--command', 'ls', '--json'], {
      cwd: project,
      env: hostEnv(),
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: ROOT_DELETE } }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  }, TIMEOUT);
});

describe('guard: a file that is not protected gets no permission decision', () => {
  function guard(file: string): Record<string, unknown> {
    const stdout = execFileSync(process.execPath, [join(project, '.claude/hooks/aqe-hook.cjs'),
      'guard', '--file', file, '--json'], {
      cwd: project, env: hostEnv(), input: '', encoding: 'utf8', timeout: TIMEOUT,
    });
    return JSON.parse(stdout);
  }

  it('returns no decision (not "allow") for an ordinary file', () => {
    expect(guard('src/app.ts')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  }, TIMEOUT);

  it('still denies a protected file', () => {
    expect(guard('.agentic-qe/memory.db').hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);
});

describe('Codex: .codex/hooks/aqe-codex-hook.cjs pre-command', () => {
  function codexHook(command: string, env: Record<string, string> = {}): string {
    const res = spawnSync(process.execPath, [join(project, '.codex/hooks/aqe-codex-hook.cjs'), 'pre-command'], {
      cwd: project,
      env: hostEnv(env),
      input: JSON.stringify({
        session_id: 's1',
        turn_id: 't1',
        cwd: project,
        hook_event_name: 'PreToolUse',
        model: 'gpt-5',
        tool_name: 'Bash',
        tool_input: { command },
        tool_use_id: 'call_1653',
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return res.stdout;
  }

  it('forwards the deny with its reason', () => {
    expect(JSON.parse(codexHook(ROOT_DELETE))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: ROOT_DELETE_REASON,
      },
    });
  }, TIMEOUT);

  it('returns an empty response (continue) for a safe or warned command', () => {
    expect(codexHook('ls -la')).toBe('');
    expect(codexHook('git push --force')).toBe('');
  }, TIMEOUT);

  it('forwards a strict-mode deny', () => {
    expect(JSON.parse(codexHook('git push -f', { AQE_STRICT_COMMAND_GUARD: '1' })).hookSpecificOutput)
      .toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);
});

describe('Antigravity: aqe-antigravity-hook.cjs pre-command', () => {
  function antigravityHook(commandLine: string): Record<string, unknown> {
    const stdout = execFileSync(process.execPath, [ANTIGRAVITY_ADAPTER, 'pre-command'], {
      cwd: project,
      env: hostEnv({ AQE_ANTIGRAVITY_RUNTIME: join(project, '.claude/hooks/aqe-hook.cjs') }),
      input: JSON.stringify({
        conversationId: 'c1',
        cwd: project,
        toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: commandLine } },
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    return JSON.parse(stdout.trim());
  }

  it('maps the deny to {"decision":"deny"} with the reason', () => {
    expect(antigravityHook(ROOT_DELETE)).toEqual({ decision: 'deny', reason: ROOT_DELETE_REASON });
  }, TIMEOUT);

  it('maps no decision to {"decision":"allow"}', () => {
    expect(antigravityHook('npm test')).toEqual({ decision: 'allow' });
  }, TIMEOUT);
});
