/**
 * #1651 end to end: synthetic Antigravity PostToolUse payloads through the
 * shipped adapter (`.antigravity/hooks/aqe-antigravity-hook.cjs`) into the
 * built CLI's real `hooks post-command --from-hook-payload` path, in a fresh
 * `aqe init --auto` temp project with its own store (run `npm run build`
 * first).
 *
 * An explicit native error is an observed failure: it is learned and feeds
 * the tool-loop breaker. Every blank-error result (exit 0 or 7 text, no
 * result, pending text, stdout that looks like an exit header, a replaced
 * result) is unobserved: no experience is recorded and the breaker keeps its
 * failure count instead of being reset by a fabricated success.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  ANTIGRAVITY_POST_TOOL_FIXTURES,
  antigravityPostToolPayload,
} from '../../fixtures/antigravity-post-tool-1651.js';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli', 'bundle.js');
const ADAPTER_PATH = join(REPO_ROOT, '.antigravity', 'hooks', 'aqe-antigravity-hook.cjs');
const ENV_DROP = ['LOG_LEVEL', 'AQE_LOG_LEVEL', 'AQE_VERBOSE', 'AQE_PROJECT_ROOT', 'DEBUG'];

let projectDir: string;
let homeDir: string;
let workDir: string;
let shimPath: string;
let cliLog: string;

function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  // Hermetic: no AQE_* setting from the caller's shell may point the CLI at
  // another store; it uses the temp project's.
  for (const key of Object.keys(e)) if (ENV_DROP.includes(key) || key.startsWith('AQE_')) delete e[key];
  return e;
}

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(projectDir, '.agentic-qe', 'memory.db'), { readonly: true });
  try { return fn(db); } finally { db.close(); }
}
const hookExperiences = () => withDb((db) => db.prepare(
  `SELECT source, success, task FROM captured_experiences WHERE agent = 'cli-hook' ORDER BY rowid`,
).all());

function breakerFailures(command: string): number {
  const statePath = join(projectDir, '.agentic-qe', 'tool-loop-state.json');
  if (!existsSync(statePath)) return 0;
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, { consecutiveFailures: number }>;
  return state[command]?.consecutiveFailures ?? 0;
}

/**
 * Run the shipped adapter as Antigravity would; the runtime shim forwards to
 * the built CLI and keeps its JSON reply (the adapter answers Antigravity
 * with `{}` for PostToolUse).
 */
function runAdapter(native: Record<string, unknown>): { adapterOut: unknown; cli: Record<string, unknown> } {
  rmSync(cliLog, { force: true });
  const res = spawnSync(process.execPath, [ADAPTER_PATH, 'post-command'], {
    cwd: projectDir,
    encoding: 'utf-8',
    input: JSON.stringify(native),
    env: { ...env(), AQE_ANTIGRAVITY_RUNTIME: shimPath, AQE_ANTIGRAVITY_HOOK_TIMEOUT_MS: '90000' },
    timeout: 120_000,
  });
  expect(res.status, res.stderr).toBe(0);
  const out = readFileSync(cliLog, 'utf8');
  return { adapterOut: JSON.parse(res.stdout.trim()), cli: JSON.parse(out.slice(out.indexOf('{'))) };
}

describe('Antigravity PostToolUse outcomes through the real post-command path (#1651)', { timeout: 300_000 }, () => {
  beforeAll(() => {
    if (!existsSync(CLI_PATH)) {
      throw new Error(`CLI bundle not found at ${CLI_PATH}. Run \`npm run build\` first.`);
    }
    projectDir = mkdtempSync(join(tmpdir(), 'aqe-1651-'));
    homeDir = mkdtempSync(join(tmpdir(), 'aqe-1651-home-'));
    workDir = mkdtempSync(join(tmpdir(), 'aqe-1651-shim-'));
    shimPath = join(workDir, 'runtime-shim.cjs');
    cliLog = join(workDir, 'cli-out.json');
    writeFileSync(join(projectDir, 'package.json'), '{"name":"aqe-1651","version":"1.0.0"}\n');
    // `node shim <subcommand> [...args] --json` -> `node bundle.js hooks <subcommand> ...`
    writeFileSync(shimPath, `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('AQE_')) delete env[k];
const res = spawnSync(process.execPath, [${JSON.stringify(CLI_PATH)}, 'hooks', ...process.argv.slice(2)], {
  input: fs.readFileSync(0, 'utf8'), encoding: 'utf8', env, cwd: process.cwd(),
});
fs.writeFileSync(${JSON.stringify(cliLog)}, res.stdout || '');
process.stdout.write(res.stdout || '');
process.exit(res.status ?? 1);
`);
    const init = spawnSync(process.execPath, [CLI_PATH, 'init', '--auto', '--minimal', '--skip-code-index'], {
      cwd: projectDir, encoding: 'utf-8', env: env(), timeout: 120_000,
    });
    expect(init.status, init.stderr).toBe(0);
    // One observed run creates the lazily-built learning tables.
    const warm = spawnSync(process.execPath, [CLI_PATH, 'hooks', 'post-task', '--task-id', 'warmup', '--agent', 'warmup', '--outcome', 'success', '--json'], {
      cwd: projectDir, encoding: 'utf-8', env: env(), timeout: 90_000, input: '',
    });
    expect(warm.status, warm.stderr).toBe(0);
  });

  afterAll(() => {
    rmSync(join(projectDir, 'node_modules', 'agentic-qe'), { force: true });
    for (const dir of [projectDir, homeDir, workDir]) rmSync(dir, { recursive: true, force: true });
  });

  it('records an explicit native error as an observed failure that feeds the loop breaker', () => {
    const failing = ANTIGRAVITY_POST_TOOL_FIXTURES.find((f) => f.after === 'failure')!;
    for (let i = 1; i <= 3; i++) {
      const { adapterOut, cli } = runAdapter(antigravityPostToolPayload(failing, projectDir));
      expect(adapterOut).toEqual({});
      expect(cli).toMatchObject({
        command: 'npm test', commandSuccess: false, outcomeObserved: true, outcomeBasis: 'post-tool-use-failure',
      });
      expect(breakerFailures('npm test')).toBe(i);
    }
    expect(hookExperiences()).toEqual(Array.from({ length: 3 }, () => (
      { source: 'cli-hook-post-command-observed', success: 0, task: 'bash: npm test' }
    )));
  });

  it.each(ANTIGRAVITY_POST_TOOL_FIXTURES.filter((f) => f.after === null).map((f) => [f.name, f] as const))(
    'records no outcome and keeps the breaker count for: %s',
    (_name, fixture) => {
      const native = antigravityPostToolPayload(fixture, projectDir);
      const command = (native.toolCall as { args: { CommandLine: string } }).args.CommandLine;
      const before = { exp: hookExperiences(), failures: breakerFailures('npm test') };
      expect(before.failures).toBe(3);

      const { adapterOut, cli } = runAdapter(native);

      expect(adapterOut).toEqual({});
      expect(cli).toMatchObject({
        command, commandSuccess: null, outcomeObserved: false, outcomeBasis: 'bash-no-tool-response',
        patternsLearned: 0, experienceRecorded: false,
      });
      expect(hookExperiences()).toEqual(before.exp);
      expect(breakerFailures('npm test')).toBe(3);
    },
  );
});
