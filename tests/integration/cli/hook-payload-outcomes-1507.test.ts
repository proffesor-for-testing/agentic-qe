/**
 * #1507 end to end with the built CLI (`dist/cli/bundle.js`, run
 * `npm run build` first) in a fresh `aqe init --auto` project.
 *
 * The installed hooks pass `--from-hook-payload`, and the CLI derives the
 * observed outcome from the Claude Code hook event JSON on stdin: real
 * PostToolUse / PostToolUseFailure payloads for Bash and Edit record their
 * success or failure; a payload with no observable result records nothing.
 * Task bridge entries are keyed by tool_use_id, so two parallel tasks with
 * the same description each credit their own entry.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli', 'bundle.js');
const ENV_DROP = ['LOG_LEVEL', 'AQE_LOG_LEVEL', 'AQE_VERBOSE', 'AQE_PROJECT_ROOT', 'DEBUG'];
const PROMPT = 'Write unit tests for the parser module';

let projectDir: string;
let homeDir: string;

function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  // Hermetic: no AQE_* setting from the caller's shell (e.g. AQE_MEMORY_PATH)
  // may point the CLI at another store; it uses the temp project's.
  for (const key of Object.keys(e)) if (ENV_DROP.includes(key) || key.startsWith('AQE_')) delete e[key];
  return e;
}

const parseJson = (stdout: string): Record<string, unknown> => JSON.parse(stdout.slice(stdout.indexOf('{')));

/** Run `aqe hooks <name> ... --json` with `payload` on stdin. */
function hook(name: string, payload: unknown, ...args: string[]): Record<string, unknown> {
  const res = spawnSync(process.execPath, [CLI_PATH, 'hooks', name, ...args, '--json'], {
    cwd: projectDir, encoding: 'utf-8', env: env(), timeout: 90_000,
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  expect(res.status, res.stderr).toBe(0);
  return parseJson(res.stdout);
}

/** The same, asynchronously, so several hooks can run at once. */
function hookAsync(name: string, payload: unknown, ...args: string[]): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI_PATH, 'hooks', name, ...args, '--json'], { cwd: projectDir, env: env() });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done(parseJson(out)) : fail(new Error(`exit ${code}: ${out}`))));
    child.stdin.end(JSON.stringify(payload));
  });
}

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(projectDir, '.agentic-qe', 'memory.db'));
  try { return fn(db); } finally { db.close(); }
}
const all = (sql: string, ...params: unknown[]) => withDb((db) => db.prepare(sql).all(...params));
const hookExperiences = () => all(
  `SELECT source, success, task FROM captured_experiences WHERE agent = 'cli-hook' ORDER BY rowid`,
);
const testOutcomes = () => all(`SELECT generated_by, passed FROM test_outcomes ORDER BY rowid`);
const bridges = () => (all(`SELECT key FROM kv_store WHERE namespace = 'task-bridge' ORDER BY key`) as Array<{ key: string }>)
  .map((r) => r.key);
const usage = (id: string) => withDb((db) => db.prepare(
  `SELECT usage_count, successful_uses FROM qe_patterns WHERE id = ?`,
).get(id));

function seedPattern(id: string): void {
  withDb((db) => db.prepare(`
    INSERT INTO qe_patterns (id, pattern_type, qe_domain, domain, name, description, confidence,
      usage_count, successful_uses, success_rate, quality_score, tier, template_json, context_json)
    VALUES (?, 'workflow', 'test-generation', 'test-generation', ?, 'seeded', 0.7, 2, 2, 1.0, 0.7,
      'short-term', '{}', '{"tags":["seeded"]}')
  `).run(id, id));
}

/** Point a bridge entry pre-task wrote at one seeded pattern. */
function setBridgePattern(key: string, patternId: string): void {
  withDb((db) => {
    const row = db.prepare(`SELECT value FROM kv_store WHERE namespace = 'task-bridge' AND key = ?`).get(key) as
      { value: string } | undefined;
    expect(row, `bridge ${key}`).toBeDefined();
    const value = { ...JSON.parse(row!.value), selectedPatternIds: [patternId] };
    db.prepare(`UPDATE kv_store SET value = ? WHERE namespace = 'task-bridge' AND key = ?`)
      .run(JSON.stringify(value), key);
  });
}

const base = (fields: Record<string, unknown>) => ({
  session_id: 'sess-1507', transcript_path: '/tmp/t.jsonl', cwd: projectDir, permission_mode: 'default', ...fields,
});
const bashOk = (command: string, id: string) => base({
  hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command },
  tool_response: { stdout: 'ok\n', stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
});
const bashFailed = (command: string, id: string) => base({
  hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: id, tool_input: { command },
  error: 'Exit code 1\nFAIL tests/a.test.ts',
});
const editOk = (file: string, id: string) => base({
  hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: id,
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { filePath: file, oldString: 'a', newString: 'b', structuredPatch: [], userModified: false, replaceAll: false },
});
const editFailed = (file: string, id: string) => base({
  hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_use_id: id,
  tool_input: { file_path: file, old_string: 'zz', new_string: 'b' }, error: 'String to replace not found in file.',
});
const agentPre = (id: string) => base({
  hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: id,
  tool_input: { description: 'tests', prompt: PROMPT, subagent_type: 'qe-test-architect' },
});

describe('hook payload outcomes with the built CLI (#1507)', { timeout: 300_000 }, () => {
  beforeAll(() => {
    if (!existsSync(CLI_PATH)) {
      throw new Error(`CLI bundle not found at ${CLI_PATH}. Run \`npm run build\` first.`);
    }
    projectDir = mkdtempSync(join(tmpdir(), 'aqe-1507-'));
    homeDir = mkdtempSync(join(tmpdir(), 'aqe-1507-home-'));
    writeFileSync(join(projectDir, 'package.json'), '{"name":"aqe-1507","version":"1.0.0"}\n');
    const init = spawnSync(process.execPath, [CLI_PATH, 'init', '--auto', '--minimal', '--skip-code-index'], {
      cwd: projectDir, encoding: 'utf-8', env: env(), timeout: 120_000,
    });
    expect(init.status, init.stderr).toBe(0);
    // One observed run creates the lazily-built learning tables.
    hook('post-task', '', '--task-id', 'warmup', '--agent', 'warmup', '--outcome', 'success');
  });

  afterAll(() => {
    // Remove the link to this checkout first, so nothing can reach through it.
    rmSync(join(projectDir, 'node_modules', 'agentic-qe'), { force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('installs the outcome hooks for PostToolUse and PostToolUseFailure, reading the payload', () => {
    const { hooks } = JSON.parse(readFileSync(join(projectDir, '.claude', 'settings.json'), 'utf-8'));
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      const commands = (hooks[event] as Array<{ matcher: string; hooks: Array<{ command: string }> }>)
        .map((g) => `${g.matcher} ${g.hooks[0].command}`);
      expect(commands).toEqual([
        expect.stringMatching(/^\^\(Write\|Edit\|MultiEdit\)\$ .* post-edit .*--from-hook-payload --json$/),
        expect.stringMatching(/^\^Bash\$ .* post-command .*--from-hook-payload --json$/),
        expect.stringMatching(/^\^\(Task\|Agent\)\$ .* post-task .*--from-hook-payload --json$/),
      ]);
    }
    const preTask = (hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string }> }>)
      .find((g) => g.hooks[0].command.includes(' pre-task '));
    expect(preTask?.matcher).toBe('^(Task|Agent)$');
    expect(preTask?.hooks[0].command).toMatch(/--from-hook-payload --json$/);
  });

  it('records nothing for payloads with no observable result', () => {
    const before = { exp: hookExperiences(), outcomes: testOutcomes() };
    const unobserved: Array<[string, unknown]> = [
      ['post-command', base({ ...bashOk('npm test', 'u1'), tool_response: { stdout: '', stderr: '', interrupted: true, isImage: false } })],
      ['post-command', base({ ...bashOk('npm test', 'u2'), tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'b1' } })],
      ['post-command', base({ ...bashFailed('npm test', 'u3'), is_interrupt: true })],
      ['post-command', ''],
      ['post-command', 'not json'],
      ['post-edit', base({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/x.ts' }, tool_response: {} })],
      ['post-edit', base({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/x.ts' } })],
    ];
    for (const [name, payload] of unobserved) {
      // As the installed hooks call them, with an empty $TOOL_INPUT_* argument
      const arg = name === 'post-edit' ? '--file' : '--command';
      expect(hook(name, payload, arg, '', '--from-hook-payload'), JSON.stringify(payload))
        .toMatchObject({ outcomeObserved: false });
    }
    expect(hookExperiences()).toEqual(before.exp);
    expect(testOutcomes()).toEqual(before.outcomes);
  });

  it('records Bash and Edit success and failure from the payload', () => {
    expect(hook('post-command', bashOk('npx vitest run', 'b1'), '--command', '', '--from-hook-payload'))
      .toMatchObject({ command: 'npx vitest run', commandSuccess: true, outcomeBasis: 'post-tool-use-bash-completed', experienceRecorded: true });
    expect(hook('post-command', bashFailed('npx vitest run', 'b2'), '--command', '', '--from-hook-payload'))
      .toMatchObject({ command: 'npx vitest run', commandSuccess: false, outcomeBasis: 'post-tool-use-failure', experienceRecorded: true });
    expect(hook('post-edit', editOk('src/a.ts', 'e1'), '--file', '', '--from-hook-payload'))
      .toMatchObject({ file: 'src/a.ts', editSuccess: true, outcomeBasis: 'post-tool-use-edit-applied' });
    expect(hook('post-edit', editFailed('src/b.ts', 'e2'), '--file', '', '--from-hook-payload'))
      .toMatchObject({ file: 'src/b.ts', editSuccess: false, outcomeBasis: 'post-tool-use-failure' });

    expect(hookExperiences()).toEqual([
      { source: 'cli-hook-post-command-observed', success: 1, task: 'bash: npx vitest run' },
      { source: 'cli-hook-post-command-observed', success: 0, task: 'bash: npx vitest run' },
      { source: 'cli-hook-post-edit-observed', success: 1, task: 'edit: src/a.ts' },
      { source: 'cli-hook-post-edit-observed', success: 0, task: 'edit: src/b.ts' },
    ]);
    expect(testOutcomes()).toEqual([
      { generated_by: 'cli-hook-post-command-observed', passed: 1 },
      { generated_by: 'cli-hook-post-command-observed', passed: 0 },
    ]);
  });

  it('runs the installed hook command through the shim with the payload on stdin', () => {
    // The shim runs the project-local bundle: point it at this build.
    mkdirSync(join(projectDir, 'node_modules'), { recursive: true });
    symlinkSync(REPO_ROOT, join(projectDir, 'node_modules', 'agentic-qe'), 'dir');
    const { hooks } = JSON.parse(readFileSync(join(projectDir, '.claude', 'settings.json'), 'utf-8'));
    const command = (hooks.PostToolUseFailure as Array<{ matcher: string; hooks: Array<{ command: string }> }>)
      .find((g) => g.matcher === '^Bash$')!.hooks[0].command;
    const res = spawnSync('sh', ['-c', command], {
      cwd: projectDir, encoding: 'utf-8', timeout: 90_000,
      env: { ...env(), CLAUDE_PROJECT_DIR: projectDir },
      input: JSON.stringify(bashFailed('npm run lint', 's1')),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(parseJson(res.stdout)).toMatchObject({ command: 'npm run lint', commandSuccess: false, outcomeObserved: true });
    expect(hookExperiences().at(-1)).toEqual({ source: 'cli-hook-post-command-observed', success: 0, task: 'bash: npm run lint' });
  });

  it('keys parallel tasks with the same description by tool_use_id; each credits its own entry', async () => {
    const pre = await Promise.all([
      hookAsync('pre-task', agentPre('toolu_A'), '--description', '', '--from-hook-payload'),
      hookAsync('pre-task', agentPre('toolu_B'), '--description', '', '--from-hook-payload'),
    ]);
    expect(pre.map((p) => p.bridgeKey)).toEqual(['task:use:toolu_A', 'task:use:toolu_B']);
    expect(bridges()).toEqual(['task:use:toolu_A', 'task:use:toolu_B']);

    seedPattern('pat-a');
    seedPattern('pat-b');
    setBridgePattern('task:use:toolu_A', 'pat-a');
    setBridgePattern('task:use:toolu_B', 'pat-b');

    // Both finish at once with the same prompt. A failed (observable in the
    // payload); B completed, which the payload cannot score, so its result
    // is passed explicitly.
    const post = await Promise.all([
      hookAsync('post-task', base({
        hook_event_name: 'PostToolUseFailure', tool_name: 'Agent', tool_use_id: 'toolu_A',
        tool_input: { prompt: PROMPT, subagent_type: 'qe-test-architect' }, error: 'Agent crashed',
      }), '--task-id', '', '--agent', '', '--description', '', '--from-hook-payload'),
      hookAsync('post-task', base({
        hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_B',
        tool_input: { prompt: PROMPT, subagent_type: 'qe-test-architect' },
        tool_response: { status: 'completed', content: [{ type: 'text', text: 'done' }] },
      }), '--task-id', '', '--agent', '', '--description', '', '--from-hook-payload', '--outcome', 'success'),
    ]);
    expect(post[0]).toMatchObject({ taskSuccess: false, outcomeBasis: 'post-tool-use-failure', bridgeKey: 'task:use:toolu_A' });
    expect(post[1]).toMatchObject({ taskSuccess: true, outcomeBasis: 'outcome-flag', bridgeKey: 'task:use:toolu_B' });

    expect(usage('pat-a')).toEqual({ usage_count: 3, successful_uses: 2 });
    expect(usage('pat-b')).toEqual({ usage_count: 3, successful_uses: 3 });
    expect(bridges()).toEqual([]);
  });

  it('a completed Task/Agent payload alone is unobserved and retires only its own entry', async () => {
    await hookAsync('pre-task', agentPre('toolu_C'), '--description', '', '--from-hook-payload');
    await hookAsync('pre-task', agentPre('toolu_D'), '--description', '', '--from-hook-payload');
    const out = hook('post-task', base({
      hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_C',
      tool_input: { prompt: PROMPT }, tool_response: { status: 'completed', content: [] },
    }), '--task-id', '', '--agent', '', '--description', '', '--from-hook-payload');
    expect(out).toMatchObject({ taskSuccess: null, outcomeObserved: false, outcomeBasis: 'task-success-not-observable' });
    expect(bridges()).toEqual(['task:use:toolu_D']);
  });
});
