/**
 * #1671: the Codex hooks outside a git repository.
 *
 * The installed .codex/hooks.json launched the adapter at
 * `$(git rev-parse --show-toplevel)/.codex/hooks/...`, which is
 * `/.codex/hooks/...` outside a repository, and the adapter itself took its
 * root only from `git rev-parse` (and threw on a missing git binary). Either
 * way no AQE hook ran and Codex continued. These tests run the exact
 * hooks.json commands and the real adapter, unmodified, in a temp project
 * that is NOT a git repository, against the built CLI through the installed
 * runtime shim.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const BUNDLE = join(REPO_ROOT, 'dist/cli/bundle.js');
const TIMEOUT = 90_000;
const ROOT_DELETE_DENY = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: 'Dangerous command blocked: Recursive delete of root filesystem',
  },
};

let project = '';

function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A developer's AQE_* settings must not leak in.
    if (!key.startsWith('AQE_')) env[key] = value;
  }
  return { ...env, AQE_HOOK_BUNDLE: BUNDLE, AQE_HOOK_TIMEOUT_MS: '60000', ...extra };
}

function bashEvent(cwd: string, command: string): string {
  return JSON.stringify({
    session_id: 's1', turn_id: 't1', cwd, hook_event_name: 'PreToolUse', model: 'gpt-5',
    tool_name: 'Bash', tool_input: { command }, tool_use_id: 'call_1671',
  });
}

function editEvent(cwd: string, file: string): string {
  return JSON.stringify({
    session_id: 's1', turn_id: 't1', cwd, hook_event_name: 'PreToolUse', model: 'gpt-5',
    tool_name: 'Write', tool_input: { file_path: file, content: 'x' }, tool_use_id: 'call_1671',
  });
}

/** The installed hooks.json command for the AQE adapter and `subcommand`. */
function installedCommand(subcommand: string): string {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, '.codex/hooks.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  const command = Object.values(config.hooks).flat().flatMap((g) => g.hooks).map((h) => h.command)
    .find((c) => c.includes('/aqe-codex-hook.cjs') && c.endsWith(` ${subcommand}`));
  if (!command) throw new Error(`no hooks.json command for ${subcommand}`);
  return command;
}

/** Run a hooks.json command the way Codex does: a shell in the session cwd. */
function viaHooksJson(subcommand: string, cwd: string, input: string, env: Record<string, string> = {}) {
  return spawnSync('sh', ['-c', installedCommand(subcommand)], {
    cwd, env: hostEnv(env), input, encoding: 'utf8', timeout: TIMEOUT,
  });
}

beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1671-')));
  // Must not sit inside a repository, or git would find that one.
  const probe = spawnSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (probe.status === 0) throw new Error(`temp dir ${project} is inside a git repository`);
  mkdirSync(join(project, '.codex/hooks'), { recursive: true });
  copyFileSync(join(REPO_ROOT, '.codex/hooks/aqe-codex-hook.cjs'), join(project, '.codex/hooks/aqe-codex-hook.cjs'));
  copyFileSync(join(REPO_ROOT, '.claude/hooks/aqe-hook.cjs'), join(project, '.codex/hooks/aqe-runtime.cjs'));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('Codex hooks in a project that is not a git repository', () => {
  it('every AQE hooks.json command falls back to the working directory when git finds no repository', () => {
    const config = readFileSync(join(REPO_ROOT, '.codex/hooks.json'), 'utf8');
    expect(config).not.toContain('"$(git rev-parse --show-toplevel)/');
    expect(installedCommand('pre-command')).toBe(
      'node "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.codex/hooks/aqe-codex-hook.cjs" pre-command',
    );
  });

  it('pre-command through the installed command denies a root delete', () => {
    const res = viaHooksJson('pre-command', project, bashEvent(project, 'rm -rf /'));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(ROOT_DELETE_DENY);
  }, TIMEOUT);

  it('pre-edit through the installed command denies a write to .agentic-qe/memory.db (#1670)', () => {
    const file = join(project, '.agentic-qe/memory.db');
    const res = viaHooksJson('pre-edit', project, editEvent(project, file));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: `Protected file: AQE memory database must not be directly edited (${file})`,
    });
  }, TIMEOUT);

  it('the adapter uses the event cwd when there is no git binary at all', () => {
    // No git on PATH: spawnSync('git') returns no stdout instead of throwing.
    const res = spawnSync(process.execPath, [join(project, '.codex/hooks/aqe-codex-hook.cjs'), 'pre-command'], {
      cwd: project,
      env: hostEnv({ PATH: join(project, 'no-such-bin') }),
      input: bashEvent(project, 'rm -rf /'),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.stderr).not.toContain('TypeError');
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(ROOT_DELETE_DENY);
  }, TIMEOUT);

  it('an ordinary command still gets an empty (continue) response', () => {
    const res = viaHooksJson('pre-command', project, bashEvent(project, 'ls -la'));
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('');
  }, TIMEOUT);
});

describe.skipIf(process.platform === 'win32')('Codex hooks in a git repository (unchanged)', () => {
  it('a session in a subdirectory still resolves the repository top level', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1671-git-')));
    try {
      execFileSync('git', ['init', '--quiet', repo]);
      mkdirSync(join(repo, '.codex/hooks'), { recursive: true });
      mkdirSync(join(repo, 'src/deep'), { recursive: true });
      copyFileSync(join(REPO_ROOT, '.codex/hooks/aqe-codex-hook.cjs'), join(repo, '.codex/hooks/aqe-codex-hook.cjs'));
      copyFileSync(join(REPO_ROOT, '.claude/hooks/aqe-hook.cjs'), join(repo, '.codex/hooks/aqe-runtime.cjs'));
      const sub = join(repo, 'src/deep');
      const res = viaHooksJson('pre-command', sub, bashEvent(sub, 'rm -rf /'));
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual(ROOT_DELETE_DENY);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, TIMEOUT);
});
