/**
 * #1668: pre-edit and post-edit through the Antigravity and Codex adapters.
 *
 * Neither adapter passes --file: they forward the edit as a hook event on
 * stdin. While --file was a required option, commander rejected every call
 * ("required option '-f, --file <path>' not specified"), the adapters failed
 * open, and the edit hooks never ran on those hosts. These tests run the REAL
 * adapters (both Antigravity copies, unmodified) and the built CLI
 * (dist/cli/bundle.js) through the installed shim. A recording runtime sits
 * between adapter and shim, so the test sees what the CLI answered even where
 * the adapter drops it (post-edit, Codex continue).
 *
 * The Antigravity events are sanitized captures from Antigravity CLI 1.5.31
 * (tests/fixtures/hooks/antigravity-1.5.31/edit-write-events.jsonl).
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
const MISSING_FILE = "required option '-f, --file <path>' not specified";
const TIMEOUT = 90_000;

/** Runs the real shim, records argv and stdout, and passes stdout on. */
const RECORDER = `'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const input = fs.readFileSync(0);
const res = spawnSync(process.execPath, [process.env.REC_SHIM, ...process.argv.slice(2)], { input, env: process.env, encoding: 'utf8' });
fs.appendFileSync(process.env.REC_OUT, JSON.stringify({ argv: process.argv.slice(2), stdout: res.stdout || '' }) + '\\n');
process.stdout.write(res.stdout || '');
`;

interface Capture {
  hookArgvEvent: 'PreToolUse' | 'PostToolUse';
  payload: { toolCall: { name: string; args: { Path: string } } } & Record<string, unknown>;
}

interface Recorded {
  argv: string[];
  stdout: string;
}

let project = '';
let recordFile = '';
let recorder = '';

function hostEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A developer's AQE_* settings (memory path, project root) must not leak in.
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

/** The captured events, with `<workspace>` pointing at the temp project. */
function captures(): Capture[] {
  return readFileSync(CAPTURES, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line.split('<workspace>').join(project)) as Capture);
}

function capture(event: 'PreToolUse' | 'PostToolUse', tool: 'edit_file' | 'write_file'): Capture['payload'] {
  const found = captures().find((c) => c.hookArgvEvent === event && c.payload.toolCall.name === tool);
  if (!found) throw new Error(`no ${event} ${tool} capture`);
  found.payload.artifactDirectoryPath = join(project, '.artifacts');
  return found.payload;
}

function recorded(): Recorded[] {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Recorded);
}

function lastCliOutput(): Record<string, unknown> {
  const calls = recorded();
  expect(calls).toHaveLength(1);
  expect(calls[0].stdout.trim()).not.toBe('');
  return JSON.parse(calls[0].stdout);
}

beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1668-')));
  execFileSync('git', ['init', '--quiet', project]);
  mkdirSync(join(project, '.claude/hooks'), { recursive: true });
  mkdirSync(join(project, '.codex/hooks'), { recursive: true });
  copyFileSync(SHIM, join(project, '.claude/hooks/aqe-hook.cjs'));
  recorder = join(project, 'recording-runtime.cjs');
  writeFileSync(recorder, RECORDER);
  // The Codex adapter runs <root>/.codex/hooks/aqe-runtime.cjs.
  copyFileSync(recorder, join(project, '.codex/hooks/aqe-runtime.cjs'));
  writeFileSync(join(project, 'notes.txt'), 'alpha line\nbeta line\n');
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
  function antigravity(subcommand: string, payload: unknown): string {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, adapterPath), subcommand], {
      cwd: project,
      env: hostEnv({ AQE_ANTIGRAVITY_RUNTIME: recorder }),
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return res.stdout.trim();
  }

  it.each(['edit_file', 'write_file'] as const)('pre-edit runs for a captured %s event (no --file)', (tool) => {
    const payload = capture('PreToolUse', tool);
    expect(JSON.parse(antigravity('pre-edit', payload))).toEqual({ decision: 'allow' });
    expect(recorded()[0].argv).not.toContain('--file');
    expect(lastCliOutput()).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse' },
      file: payload.toolCall.args.Path,
    });
  }, TIMEOUT);

  it.each(['edit_file', 'write_file'] as const)('post-edit records the outcome of a captured %s event', (tool) => {
    const payload = capture('PostToolUse', tool);
    expect(JSON.parse(antigravity('post-edit', payload))).toEqual({});
    expect(recorded()[0].argv).toEqual(['post-edit', '--from-hook-payload', '--json']);
    expect(lastCliOutput()).toMatchObject({
      success: true,
      file: payload.toolCall.args.Path,
      editSuccess: true,
      outcomeObserved: true,
    });
  }, TIMEOUT);
});

describe.skipIf(process.platform === 'win32')('Codex adapter: .codex/hooks/aqe-codex-hook.cjs', () => {
  function codex(subcommand: string, event: 'PreToolUse' | 'PostToolUse', toolName: string, file: string): string {
    const res = spawnSync(process.execPath, [CODEX_ADAPTER, subcommand], {
      cwd: project,
      env: hostEnv(),
      input: JSON.stringify({
        session_id: 's1',
        turn_id: 't1',
        cwd: project,
        hook_event_name: event,
        model: 'gpt-5',
        tool_name: toolName,
        tool_input: { file_path: file, content: 'x' },
        tool_use_id: 'call_1668',
      }),
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    expect(res.status).toBe(0);
    return res.stdout;
  }

  it.each(['Edit', 'Write'])('pre-edit runs for a %s event (no --file) and continues', (toolName) => {
    const file = join(project, 'notes.txt');
    expect(codex('pre-edit', 'PreToolUse', toolName, file)).toBe('');
    expect(recorded()[0].argv).toEqual(['pre-edit', '--json']);
    expect(lastCliOutput()).toMatchObject({ file });
  }, TIMEOUT);

  it.each(['Edit', 'Write'])('post-edit runs for a %s event (no --file)', (toolName) => {
    const file = join(project, 'hello.txt');
    expect(codex('post-edit', 'PostToolUse', toolName, file)).toBe('');
    expect(recorded()[0].argv).toEqual(['post-edit', '--json']);
    expect(lastCliOutput()).toMatchObject({ success: true, file });
  }, TIMEOUT);
});

describe('CLI: --file is optional, the event on stdin supplies it', () => {
  function cli(args: string[], input: string): { status: number | null; stdout: string; stderr: string } {
    const res = spawnSync(process.execPath, [BUNDLE, 'hooks', ...args], {
      cwd: project, env: hostEnv(), input, encoding: 'utf8', timeout: TIMEOUT,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }
  const event = (file: string) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } });

  it.each(['pre-edit', 'post-edit'])('%s fails with the missing --file error when neither flag nor event has a path', (sub) => {
    const res = cli([sub, '--json'], '{"tool_name":"Edit","tool_input":{}}');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(MISSING_FILE);
  }, TIMEOUT);

  it('pre-edit: an explicit --file wins over the event', () => {
    const res = cli(['pre-edit', '--file', 'src/flag.ts', '--json'], event('/elsewhere/event.ts'));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout.slice(res.stdout.indexOf('{')))).toMatchObject({ file: 'src/flag.ts' });
  }, TIMEOUT);

  it('pre-edit: an unexpanded $TOOL_INPUT_file_path falls back to the event', () => {
    const file = join(project, 'notes.txt');
    const res = cli(['pre-edit', '--file', '$TOOL_INPUT_file_path', '--json'], event(file));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout.slice(res.stdout.indexOf('{')))).toMatchObject({ file });
  }, TIMEOUT);

  it('post-edit: falls back to notebook_path', () => {
    const file = join(project, 'nb.ipynb');
    const res = cli(['post-edit', '--json'], JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: file } }));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout.slice(res.stdout.indexOf('{')))).toMatchObject({ file });
  }, TIMEOUT);
});
