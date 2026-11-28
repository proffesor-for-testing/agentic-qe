/**
 * #1498: read-only CLI commands leave a project that was never initialized
 * unchanged, a `--no-database` project stays database-free, and commands that
 * do real work still set the project up. Runs the BUILT CLI, since the store
 * was created by startup and auto-init paths, not by the command bodies.
 *
 * Skipped when dist/cli/bundle.js has not been built.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BUNDLE = resolve(__dirname, '../../../dist/cli/bundle.js');
const NOT_INITIALIZED = 'AQE system not initialized in this directory.';

let home: string;

function runCli(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, timeout = 90_000) {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', HOME: home, ...extraEnv };
  for (const key of ['AQE_PROJECT_ROOT', 'AQE_STORAGE_PATH', 'AQE_MEMORY_PATH', 'AQE_MEMORY_BACKEND', 'AQE_WORKERS_ENABLED']) {
    if (!(key in extraEnv)) delete env[key];
  }
  return spawnSync(process.execPath, [BUNDLE, ...args], { cwd, env, encoding: 'utf-8', timeout });
}

function storeEntries(project: string): string[] {
  const dir = join(project, '.agentic-qe');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function initNoDatabase(project: string) {
  const init = runCli(project, [
    'init', '--auto', '--no-database', '--minimal', '--skip-patterns', '--skip-code-index',
    '--no-browser-engine', '--no-statusline',
  ], {}, 300_000);
  expect(init.status, init.stdout + init.stderr).toBe(0);
}

// Every row of the #1498 table, plus the other read-only subcommands guarded.
const READ_ONLY_COMMANDS: string[][] = [
  ['agent', 'list'], ['domain', 'list'], ['domain', 'health', 'test-generation'],
  ['task', 'list'], ['task', 'status', 't1'], ['workflow', 'list'], ['workflow', 'status', 'e1'],
  ['fleet', 'status'], ['hypergraph', 'stats'], ['hypergraph', 'untested'],
  ['learning', 'stats'], ['learning', 'dashboard'], ['hooks', 'stats'], ['hooks', 'list'],
  ['memory', 'list'], ['memory', 'get', '--key', 'a'], ['memory', 'search', '--query', 'a'],
];

describe.skipIf(!existsSync(BUNDLE))('built CLI read-only commands create no store (#1498)', () => {
  let project: string;

  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'aqe-1498-home-')); });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'aqe-1498-'));
    spawnSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, 'package.json'), '{"name":"x"}');
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it.each(READ_ONLY_COMMANDS.map((args) => [args.join(' '), args]))(
    'aqe %s exits 1 with "not initialized" and creates no .agentic-qe',
    (_label, args) => {
      const result = runCli(project, args as string[]);

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain(NOT_INITIALIZED);
      expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
    }, 120_000);

  it.each([['task', 'list'], ['fleet', 'status']])('aqe %s %s --format json reports "not initialized" as JSON', (...args) => {
    const result = runCli(project, [...args, '--format', 'json']);

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: false, error: NOT_INITIALIZED });
    expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
  }, 120_000);

  it('aqe token-usage reports without creating a store', () => {
    const result = runCli(project, ['token-usage']);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Token Usage Summary');
    expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
  }, 120_000);

  it.each([['agent', 'list'], ['memory', 'list'], ['fleet', 'status']])(
    'aqe %s %s runs in an explicit database-free process (AQE_MEMORY_BACKEND=memory) and creates no .agentic-qe',
    (...args) => {
      const result = runCli(project, args, { AQE_MEMORY_BACKEND: 'memory' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
    }, 120_000);

  it('aqe memory store still sets up the store (a write)', () => {
    const result = runCli(project, ['memory', 'store', '--key', 'a', '--value', 'b']);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(storeEntries(project)).toContain('memory.db');
  }, 120_000);

  it('a --no-database project stays database-free for status and list commands', () => {
    initNoDatabase(project);
    const before = storeEntries(project);
    expect(before).not.toContain('memory.db');
    expect(readFileSync(join(project, '.agentic-qe', 'config.yaml'), 'utf-8')).toMatch(/^memory:\n {2}backend: "memory"$/m);

    for (const args of [['status'], ['agent', 'list']]) {
      const result = runCli(project, args);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }

    expect(storeEntries(project)).toEqual(before);
  }, 420_000);

  it('a --no-database project from before config.yaml recorded the choice stays database-free', () => {
    initNoDatabase(project);
    const configPath = join(project, '.agentic-qe', 'config.yaml');
    const legacy = readFileSync(configPath, 'utf-8').replace(/^# Persistence chosen[\s\S]*$/m, '');
    writeFileSync(configPath, legacy);
    const before = storeEntries(project);

    const result = runCli(project, ['status']);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(storeEntries(project)).toEqual(before);
  }, 420_000);
});
