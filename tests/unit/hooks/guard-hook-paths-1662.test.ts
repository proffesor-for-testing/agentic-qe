/**
 * #1662: the file guardian through Claude Code's REAL hook path.
 *
 * Claude Code sends the Write/Edit/MultiEdit call as JSON on stdin and never
 * sets $TOOL_INPUT_file_path, so the installed `guard --file
 * "$TOOL_INPUT_file_path"` gets an empty --file. These tests run the built CLI
 * (dist/cli/bundle.js) through the installed shim (.claude/hooks/aqe-hook.cjs)
 * with the exact settings.json command `aqe init` writes. Only paths are
 * checked: no file is created or read.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const BUNDLE = join(REPO_ROOT, 'dist/cli/bundle.js');
const SHIM = join(REPO_ROOT, '.claude/hooks/aqe-hook.cjs');
const TIMEOUT = 60_000;

const NO_DECISION = { hookSpecificOutput: { hookEventName: 'PreToolUse' } };

/** A settings.json PreToolUse hook command from an `aqe init` template. */
function installedGuardHook(file: string): string {
  const source = readFileSync(join(REPO_ROOT, file), 'utf8');
  const match = source.match(/command: '(node "\$\{CLAUDE_PROJECT_DIR:-\.\}\/\.claude\/hooks\/aqe-hook\.cjs" guard [^']*)'/);
  if (!match) throw new Error(`guard hook not found in ${file}`);
  return match[1];
}

let project = '';

function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A developer's AQE_* settings (strict modes, project root) must not leak in.
    if (!key.startsWith('AQE_') && key !== 'TOOL_INPUT_file_path') env[key] = value;
  }
  return {
    ...env,
    CLAUDE_PROJECT_DIR: project,
    AQE_HOOK_BUNDLE: BUNDLE,
    AQE_HOOK_TIMEOUT_MS: '30000',
    ...extra,
  };
}

function claudeEvent(toolName: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 's1',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: project,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_1662',
  });
}

function claudeHook(input: string, env: Record<string, string> = {}, template = 'src/init/phases/07-hooks.ts'): Record<string, unknown> {
  const stdout = execFileSync('sh', ['-c', installedGuardHook(template)], {
    cwd: project,
    env: hostEnv(env),
    input,
    encoding: 'utf8',
    timeout: TIMEOUT,
  });
  return JSON.parse(stdout);
}

const edit = (file: string) => claudeEvent('Edit', { file_path: join(project, file), old_string: 'a', new_string: 'b' });
const write = (file: string) => claudeEvent('Write', { file_path: join(project, file), content: 'x' });
const multiEdit = (file: string) => claudeEvent('MultiEdit', {
  file_path: join(project, file),
  edits: [{ old_string: 'a', new_string: 'b' }],
});

beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1662-')));
  execFileSync('git', ['init', '--quiet', project]);
  mkdirSync(join(project, '.claude/hooks'), { recursive: true });
  copyFileSync(SHIM, join(project, '.claude/hooks/aqe-hook.cjs'));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('Claude Code: settings.json guard command, event on stdin', () => {
  it('both init templates install the same guard command with an empty --file', () => {
    expect(installedGuardHook('src/init/phases/07-hooks.ts')).toContain('guard --file "$TOOL_INPUT_file_path" --json');
    expect(installedGuardHook('src/init/init-wizard-hooks.ts')).toBe(installedGuardHook('src/init/phases/07-hooks.ts'));
  });

  it.each([
    ['Edit', edit],
    ['Write', write],
    ['MultiEdit', multiEdit],
  ])('denies a %s of .agentic-qe/memory.db read from the stdin event', (_tool, event) => {
    expect(claudeHook(event('.agentic-qe/memory.db'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `Protected file: AQE memory database must not be directly edited (${join(project, '.agentic-qe/memory.db')})`,
      },
    });
  }, TIMEOUT);

  it.each(['.agentic-qe/memory.db-wal', '.agentic-qe/memory.db-shm'])('denies an Edit of %s', (file) => {
    expect(claudeHook(edit(file)).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('warns, without deciding, about <project>/.env by default', () => {
    const out = claudeHook(edit('.env'));
    expect(out.hookSpecificOutput).not.toHaveProperty('permissionDecision');
    expect(out.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      additionalContext: `Warnings for ${join(project, '.env')}: Environment file may contain secrets (set AQE_STRICT_FILE_GUARD=1 to block)`,
    });
  }, TIMEOUT);

  it('denies a Write of .env.local with AQE_STRICT_FILE_GUARD=1', () => {
    expect(claudeHook(write('.env.local'), { AQE_STRICT_FILE_GUARD: '1' }).hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Protected file: Environment file may contain secrets (${join(project, '.env.local')})`,
    });
  }, TIMEOUT);

  it('returns no decision and no warning for .env.example, even when strict', () => {
    expect(claudeHook(write('.env.example'), { AQE_STRICT_FILE_GUARD: '1' })).toEqual(NO_DECISION);
  }, TIMEOUT);

  it('warns about node_modules by default and denies it when strict', () => {
    expect(claudeHook(edit('node_modules/x/index.js')).hookSpecificOutput).toMatchObject({
      additionalContext: expect.stringContaining('node_modules is managed by the package manager'),
    });
    expect(claudeHook(edit('node_modules/x/index.js'), { AQE_STRICT_FILE_GUARD: '1' }).hookSpecificOutput)
      .toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('only warns about package-lock.json, even when strict', () => {
    const out = claudeHook(edit('package-lock.json'), { AQE_STRICT_FILE_GUARD: '1' });
    expect(out.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      additionalContext: `Warnings for ${join(project, 'package-lock.json')}: Lock files are generated by the package manager`,
    });
  }, TIMEOUT);

  it('returns no permission decision (not "allow") for an ordinary file', () => {
    expect(claudeHook(edit('src/app.ts'))).toEqual(NO_DECISION);
    expect(claudeHook(write('notenv.txt'), { AQE_STRICT_FILE_GUARD: '1' })).toEqual(NO_DECISION);
  }, TIMEOUT);

  it('reads notebook_path when there is no file_path', () => {
    const event = claudeEvent('NotebookEdit', { notebook_path: join(project, '.agentic-qe/memory.db'), new_source: 'x' });
    expect(claudeHook(event).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('fails open with no decision on an unparseable or empty event', () => {
    expect(claudeHook('{not json')).toEqual(NO_DECISION);
    expect(claudeHook('')).toEqual(NO_DECISION);
  }, TIMEOUT);
});

describe('manual invocation: --file still works and wins over stdin', () => {
  function guard(args: string[], input = '', env: Record<string, string> = {}): Record<string, unknown> {
    const stdout = execFileSync(process.execPath, [join(project, '.claude/hooks/aqe-hook.cjs'), 'guard', ...args, '--json'], {
      cwd: project, env: hostEnv(env), input, encoding: 'utf8', timeout: TIMEOUT,
    });
    return JSON.parse(stdout);
  }

  it('denies the file given as a flag', () => {
    expect(guard(['--file', '.agentic-qe/memory.db']).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('the flag wins over the stdin event', () => {
    expect(guard(['--file', 'src/app.ts'], edit('.agentic-qe/memory.db'))).toEqual(NO_DECISION);
  }, TIMEOUT);

  it('an unexpanded $TOOL_INPUT_file_path placeholder falls back to stdin', () => {
    expect(guard(['--file', '$TOOL_INPUT_file_path'], edit('.agentic-qe/memory.db')).hookSpecificOutput)
      .toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);
});
