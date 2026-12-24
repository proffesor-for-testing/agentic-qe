/**
 * #1670: the #1662 file guardian table on Codex and Antigravity edits.
 *
 * Those hosts call `aqe hooks pre-edit` (no --file, the edit on stdin) and
 * never `guard`, so pre-edit applies the table itself. Claude Code runs both
 * `guard` and `pre-edit --file "$TOOL_INPUT_file_path"`; there pre-edit must
 * stay silent so a protected file gets one deny and one set of warnings.
 *
 * These tests run the REAL adapters (both Antigravity copies and the Codex
 * adapter, unmodified), the exact settings.json commands `aqe init` writes,
 * and the built CLI (dist/cli/bundle.js) through the installed shim. A
 * recording runtime between adapter and shim shows what the CLI answered
 * where the adapter drops it (warnings). Only paths are checked: no protected
 * file is created or read.
 *
 * The Antigravity events are sanitized captures from Antigravity CLI 1.5.31
 * (tests/fixtures/hooks/antigravity-1.5.31/edit-write-events.jsonl), with the
 * target path swapped in.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const BUNDLE = join(REPO_ROOT, 'dist/cli/bundle.js');
const SHIM = join(REPO_ROOT, '.claude/hooks/aqe-hook.cjs');
const CODEX_ADAPTER = join(REPO_ROOT, '.codex/hooks/aqe-codex-hook.cjs');
const ANTIGRAVITY_ADAPTERS = [
  '.antigravity/hooks/aqe-antigravity-hook.cjs',
  'plugins/agentic-qe-antigravity/hooks/aqe-antigravity-hook.cjs',
];
const CAPTURES = join(REPO_ROOT, 'tests/fixtures/hooks/antigravity-1.5.31/edit-write-events.jsonl');
const TIMEOUT = 90_000;
const STRICT = { AQE_STRICT_FILE_GUARD: '1' };

/** Runs the real shim, records argv and stdout, and passes stdout on. */
const RECORDER = `'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const input = fs.readFileSync(0);
const res = spawnSync(process.execPath, [process.env.REC_SHIM, ...process.argv.slice(2)], { input, env: process.env, encoding: 'utf8' });
fs.appendFileSync(process.env.REC_OUT, JSON.stringify({ argv: process.argv.slice(2), stdout: res.stdout || '' }) + '\\n');
process.stdout.write(res.stdout || '');
`;

type Tool = 'edit_file' | 'write_file';

interface Capture {
  hookArgvEvent: 'PreToolUse' | 'PostToolUse';
  payload: { toolCall: { name: string; args: Record<string, unknown> } } & Record<string, unknown>;
}

let project = '';
let recordFile = '';
let recorder = '';

const at = (file: string) => join(project, file);
const denyReason = (reason: string, file: string) => `Protected file: ${reason} (${at(file)})`;
const MEMORY_DB = 'AQE memory database must not be directly edited';
const ENV = 'Environment file may contain secrets';

function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A developer's AQE_* settings (strict modes, project root) must not leak in.
    if (!key.startsWith('AQE_') && key !== 'TOOL_INPUT_file_path') env[key] = value;
  }
  return {
    ...env,
    AQE_HOOK_BUNDLE: BUNDLE,
    AQE_HOOK_TIMEOUT_MS: '60000',
    REC_SHIM: join(project, '.claude/hooks/aqe-hook.cjs'),
    REC_OUT: recordFile,
    ...extra,
  };
}

/** A captured PreToolUse event for `tool`, retargeted at `file`. */
function antigravityEvent(tool: Tool, file: string): Capture['payload'] {
  const found = readFileSync(CAPTURES, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line.split('<workspace>').join(project)) as Capture)
    .find((c) => c.hookArgvEvent === 'PreToolUse' && c.payload.toolCall.name === tool);
  if (!found) throw new Error(`no PreToolUse ${tool} capture`);
  found.payload.artifactDirectoryPath = join(project, '.artifacts');
  found.payload.toolCall.args.Path = at(file);
  return found.payload;
}

/** What the CLI printed for the one call the adapter made. */
function cliOutput(): { hookSpecificOutput: Record<string, unknown> } & Record<string, unknown> {
  const calls = existsSync(recordFile)
    ? readFileSync(recordFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; stdout: string })
    : [];
  expect(calls).toHaveLength(1);
  expect(calls[0].argv).toEqual(['pre-edit', '--json']);
  return JSON.parse(calls[0].stdout);
}

beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1670-')));
  execFileSync('git', ['init', '--quiet', project]);
  mkdirSync(join(project, '.claude/hooks'), { recursive: true });
  mkdirSync(join(project, '.codex/hooks'), { recursive: true });
  copyFileSync(SHIM, join(project, '.claude/hooks/aqe-hook.cjs'));
  recorder = join(project, 'recording-runtime.cjs');
  writeFileSync(recorder, RECORDER);
  // The Codex adapter runs <root>/.codex/hooks/aqe-runtime.cjs.
  copyFileSync(recorder, join(project, '.codex/hooks/aqe-runtime.cjs'));
  recordFile = join(project, 'recorded.jsonl');
});

beforeEach(() => {
  rmSync(recordFile, { force: true });
  rmSync(join(project, '.artifacts'), { recursive: true, force: true });
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32').each(ANTIGRAVITY_ADAPTERS)('Antigravity adapter %s', (adapterPath) => {
  function antigravity(tool: Tool, file: string, env: Record<string, string> = {}): unknown {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, adapterPath), 'pre-edit'], {
      cwd: project,
      env: hostEnv({ AQE_ANTIGRAVITY_RUNTIME: recorder, ...env }),
      input: JSON.stringify(antigravityEvent(tool, file)),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return JSON.parse(res.stdout.trim());
  }

  it.each([
    ['edit_file', '.agentic-qe/memory.db'],
    ['write_file', '.agentic-qe/memory.db-wal'],
    ['edit_file', '.agentic-qe/memory.db-shm'],
  ] as const)('denies a captured %s of %s', (tool, file) => {
    const reason = file.endsWith('-wal') ? 'AQE WAL file must not be directly edited'
      : file.endsWith('-shm') ? 'AQE shared memory file must not be directly edited' : MEMORY_DB;
    expect(antigravity(tool, file)).toEqual({ decision: 'deny', reason: denyReason(reason, file) });
  }, TIMEOUT);

  it('allows .env.local by default; the CLI returned a warning, no decision', () => {
    expect(antigravity('write_file', '.env.local')).toEqual({ decision: 'allow' });
    const out = cliOutput().hookSpecificOutput;
    expect(out).not.toHaveProperty('permissionDecision');
    expect(out.additionalContext).toContain(`Warnings for ${at('.env.local')}: ${ENV} (set AQE_STRICT_FILE_GUARD=1 to block)`);
  }, TIMEOUT);

  it('denies .env.local and node_modules with AQE_STRICT_FILE_GUARD=1', () => {
    expect(antigravity('write_file', '.env.local', STRICT)).toEqual({ decision: 'deny', reason: denyReason(ENV, '.env.local') });
    expect(antigravity('edit_file', 'node_modules/x/index.js', STRICT)).toEqual({
      decision: 'deny',
      reason: denyReason('node_modules is managed by the package manager', 'node_modules/x/index.js'),
    });
  }, TIMEOUT);

  it('allows .env.example and package-lock.json even when strict', () => {
    expect(antigravity('write_file', '.env.example', STRICT)).toEqual({ decision: 'allow' });
    rmSync(recordFile, { force: true });
    expect(antigravity('edit_file', 'package-lock.json', STRICT)).toEqual({ decision: 'allow' });
    expect(cliOutput().hookSpecificOutput.additionalContext).toContain('Lock files are generated by the package manager');
  }, TIMEOUT);

  it('an ordinary file (the captured notes.txt) gets no decision and no warning from the CLI', () => {
    expect(antigravity('edit_file', 'notes.txt', STRICT)).toEqual({ decision: 'allow' });
    const out = cliOutput().hookSpecificOutput;
    expect(out).not.toHaveProperty('permissionDecision');
    expect(String(out.additionalContext ?? '')).not.toContain('Warnings for');
  }, TIMEOUT);
});

describe.skipIf(process.platform === 'win32')('Codex adapter: .codex/hooks/aqe-codex-hook.cjs', () => {
  function codex(toolName: 'Edit' | 'Write', file: string, env: Record<string, string> = {}): string {
    const res = spawnSync(process.execPath, [CODEX_ADAPTER, 'pre-edit'], {
      cwd: project,
      env: hostEnv(env),
      input: JSON.stringify({
        session_id: 's1',
        turn_id: 't1',
        cwd: project,
        hook_event_name: 'PreToolUse',
        model: 'gpt-5',
        tool_name: toolName,
        tool_input: toolName === 'Edit'
          ? { file_path: at(file), old_string: 'a', new_string: 'b' }
          : { file_path: at(file), content: 'x' },
        tool_use_id: 'call_1670',
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return res.stdout;
  }

  const codexDeny = (reason: string, file: string) => ({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denyReason(reason, file),
    },
  });

  it.each(['Edit', 'Write'] as const)('denies a %s of .agentic-qe/memory.db with a reason', (toolName) => {
    expect(JSON.parse(codex(toolName, '.agentic-qe/memory.db'))).toEqual(codexDeny(MEMORY_DB, '.agentic-qe/memory.db'));
  }, TIMEOUT);

  it.each(['Edit', 'Write'] as const)('continues on a %s of .env.local by default; the CLI warned', (toolName) => {
    expect(codex(toolName, '.env.local')).toBe('');
    expect(cliOutput().hookSpecificOutput.additionalContext).toContain(`Warnings for ${at('.env.local')}: ${ENV}`);
  }, TIMEOUT);

  it.each(['Edit', 'Write'] as const)('denies a %s of .env.local with AQE_STRICT_FILE_GUARD=1', (toolName) => {
    expect(JSON.parse(codex(toolName, '.env.local', STRICT))).toEqual(codexDeny(ENV, '.env.local'));
  }, TIMEOUT);

  it('continues (never "allow") on an ordinary file and on a lock file, even when strict', () => {
    expect(codex('Edit', 'src/app.ts', STRICT)).toBe('');
    rmSync(recordFile, { force: true });
    expect(codex('Write', 'yarn.lock', STRICT)).toBe('');
    expect(cliOutput().hookSpecificOutput).not.toHaveProperty('permissionDecision');
  }, TIMEOUT);
});

describe.skipIf(process.platform === 'win32')('Claude Code: installed guard + pre-edit commands, event on stdin', () => {
  /** A settings.json PreToolUse hook command from an `aqe init` template. */
  function installedHook(sub: 'guard' | 'pre-edit', template = 'src/init/phases/07-hooks.ts'): string {
    const source = readFileSync(join(REPO_ROOT, template), 'utf8');
    const re = new RegExp(`command: '(node "\\$\\{CLAUDE_PROJECT_DIR:-\\.\\}/\\.claude/hooks/aqe-hook\\.cjs" ${sub} [^']*)'`);
    const match = source.match(re);
    if (!match) throw new Error(`${sub} hook not found in ${template}`);
    return match[1];
  }

  function claudeHook(sub: 'guard' | 'pre-edit', file: string, env: Record<string, string> = {}): { hookSpecificOutput: Record<string, unknown> } {
    const stdout = execFileSync('sh', ['-c', installedHook(sub)], {
      cwd: project,
      env: hostEnv({ CLAUDE_PROJECT_DIR: project, ...env }),
      input: JSON.stringify({
        session_id: 's1',
        transcript_path: '/tmp/transcript.jsonl',
        cwd: project,
        permission_mode: 'default',
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: at(file), old_string: 'a', new_string: 'b' },
        tool_use_id: 'toolu_1670',
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    return JSON.parse(stdout.slice(stdout.indexOf('{')));
  }

  it('both init templates still install pre-edit with --file and no guard flag', () => {
    expect(installedHook('pre-edit')).toContain('pre-edit --file "$TOOL_INPUT_file_path" --json');
    expect(installedHook('pre-edit', 'src/init/init-wizard-hooks.ts')).toBe(installedHook('pre-edit'));
  });

  it('memory.db: guard denies once; pre-edit adds no second deny', () => {
    expect(claudeHook('guard', '.agentic-qe/memory.db').hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    const pre = claudeHook('pre-edit', '.agentic-qe/memory.db').hookSpecificOutput;
    expect(pre).not.toHaveProperty('permissionDecision');
    expect(String(pre.additionalContext ?? '')).not.toContain('Protected file');
  }, TIMEOUT);

  it('.env.local: guard warns once; pre-edit repeats no warning, strict or not', () => {
    expect(claudeHook('guard', '.env.local').hookSpecificOutput.additionalContext).toContain('Warnings for');
    for (const env of [{}, STRICT]) {
      const pre = claudeHook('pre-edit', '.env.local', env).hookSpecificOutput;
      expect(pre).not.toHaveProperty('permissionDecision');
      expect(String(pre.additionalContext ?? '')).not.toContain('Warnings for');
    }
    expect(claudeHook('guard', '.env.local', STRICT).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);
});

describe('CLI: --guard / --no-guard override the default', () => {
  function preEdit(args: string[], file: string): Record<string, unknown> {
    const res = spawnSync(process.execPath, [BUNDLE, 'hooks', 'pre-edit', ...args, '--json'], {
      cwd: project,
      env: hostEnv(),
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: at(file) } }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return JSON.parse(res.stdout.slice(res.stdout.indexOf('{'))).hookSpecificOutput;
  }

  it('--guard applies the table even with --file', () => {
    expect(preEdit(['--guard', '--file', at('.agentic-qe/memory.db')], 'x')).toMatchObject({ permissionDecision: 'deny' });
  }, TIMEOUT);

  it('--no-guard skips it without --file', () => {
    expect(preEdit(['--no-guard'], '.agentic-qe/memory.db')).not.toHaveProperty('permissionDecision');
  }, TIMEOUT);
});
