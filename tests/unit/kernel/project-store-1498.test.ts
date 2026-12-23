/**
 * #1498: read-only use of an uninitialized project creates no store.
 *
 * - config.yaml records the `aqe init --no-database` choice, and CLI/MCP
 *   processes started without the MCP env stay in-memory for such a project
 *   (also for projects initialized before the choice was recorded).
 * - requireInitializedProject() refuses without writing anything.
 * - Token tracking, startup's optimizer backend and the MCP session journal
 *   never create the project store.
 * - The MCP server's store-building startup waits for fleet_init.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyDatabaseFreeProject, isDatabaseFreeProject, recordedMemoryBackend,
} from '../../../src/kernel/project-store.js';
import { clearProjectRootCache } from '../../../src/kernel/project-root.js';
import { NOT_INITIALIZED_MESSAGE, requireInitializedProject } from '../../../src/cli/helpers/require-initialized.js';
import {
  _resetStoreStartupForTests, deferStoreStartup, isStoreStartupDeferred, runDeferredStoreStartup,
} from '../../../src/mcp/store-startup.js';
import { SessionStore } from '../../../src/mcp/services/session-store.js';
import { bootstrapTokenTracking, getTokenMemoryBackend, shutdownTokenTracking } from '../../../src/init/token-bootstrap.js';

let root: string;
const store = () => join(root, '.agentic-qe');
const writeConfig = (body: string) => {
  mkdirSync(store(), { recursive: true });
  writeFileSync(join(store(), 'config.yaml'), body);
};
const writeSettingsEnv = (env: Record<string, string>) => {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ env }));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aqe-1498-'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'package.json'), '{"name":"x"}');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('AQE_PROJECT_ROOT', '');
  clearProjectRootCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearProjectRootCache();
  rmSync(root, { recursive: true, force: true });
});

describe('database-free project detection (#1498)', () => {
  it('reads the backend aqe init recorded in config.yaml', () => {
    writeConfig('version: "3"\n\n# Persistence chosen by the last aqe init\n# second comment\nmemory:\n  backend: "memory"\n');
    expect(recordedMemoryBackend(root)).toBe('memory');
    expect(isDatabaseFreeProject(root)).toBe(true);
  });

  it('reads a CRLF config.yaml', () => {
    writeConfig('version: "3"\r\nmemory:\r\n  backend: "sqlite"\r\n');
    expect(recordedMemoryBackend(root)).toBe('sqlite');
    expect(isDatabaseFreeProject(root)).toBe(false);
  });

  it('a recorded "sqlite" wins over a stale settings.json env', () => {
    writeConfig('memory:\n  backend: "sqlite"\n');
    writeSettingsEnv({ AQE_MEMORY_BACKEND: 'memory' });
    expect(isDatabaseFreeProject(root)).toBe(false);
  });

  it('treats a legacy --no-database project (no memory: entry, settings env, no memory.db) as database-free', () => {
    writeConfig('version: "3"\n');
    writeSettingsEnv({ AQE_MEMORY_BACKEND: 'memory' });
    expect(recordedMemoryBackend(root)).toBeNull();
    expect(isDatabaseFreeProject(root)).toBe(true);
  });

  it('does not treat a legacy project that has a memory.db as database-free', () => {
    writeConfig('version: "3"\n');
    writeFileSync(join(store(), 'memory.db'), 'x');
    writeSettingsEnv({ AQE_MEMORY_BACKEND: 'memory' });
    expect(isDatabaseFreeProject(root)).toBe(false);
  });

  it('is false for an uninitialized project, even with the settings env', () => {
    writeSettingsEnv({ AQE_MEMORY_BACKEND: 'memory' });
    expect(isDatabaseFreeProject(root)).toBe(false);
  });

  it('applies memory mode and workers off only when no backend was chosen', () => {
    writeConfig('memory:\n  backend: "memory"\n');
    const env: NodeJS.ProcessEnv = {};
    expect(applyDatabaseFreeProject(root, env)).toBe(true);
    expect(env).toEqual({ AQE_MEMORY_BACKEND: 'memory', AQE_WORKERS_ENABLED: 'false' });

    const explicit: NodeJS.ProcessEnv = { AQE_MEMORY_BACKEND: 'sqlite' };
    expect(applyDatabaseFreeProject(root, explicit)).toBe(false);
    expect(explicit).toEqual({ AQE_MEMORY_BACKEND: 'sqlite' });

    const workersOn: NodeJS.ProcessEnv = { AQE_WORKERS_ENABLED: 'true' };
    applyDatabaseFreeProject(root, workersOn);
    expect(workersOn.AQE_WORKERS_ENABLED).toBe('true');
  });
});

describe('requireInitializedProject (#1498)', () => {
  afterEach(() => { process.exitCode = undefined; });

  it('refuses in an uninitialized project, sets exit code 1 and writes nothing', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(requireInitializedProject()).toBe(false);

    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join(' ')).toContain(NOT_INITIALIZED_MESSAGE);
    expect(existsSync(store())).toBe(false);
  });

  it('prints one JSON object on stdout in JSON mode', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(requireInitializedProject({ json: true })).toBe(false);

    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({ success: false, error: NOT_INITIALIZED_MESSAGE });
  });

  it('passes an initialized project', () => {
    writeConfig('version: "3"\n');
    expect(requireInitializedProject()).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('MCP deferred store startup (#1498)', () => {
  afterEach(() => _resetStoreStartupForTests());

  it('runs the held startup once, on the first call', async () => {
    const startup = vi.fn(async () => {});
    deferStoreStartup(startup);
    expect(isStoreStartupDeferred()).toBe(true);

    await runDeferredStoreStartup();
    await runDeferredStoreStartup();

    expect(startup).toHaveBeenCalledTimes(1);
    expect(isStoreStartupDeferred()).toBe(false);
  });

  it('reports a failing startup without throwing', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    deferStoreStartup(async () => { throw new Error('boom'); });

    await expect(runDeferredStoreStartup()).resolves.toBeUndefined();
    expect(write.mock.calls.flat().join('')).toContain('deferred store startup failed: boom');
  });
});

describe('MCP session journal (#1498)', () => {
  const entry = (toolName: string) => ({ timestamp: Date.now(), type: 'tool_call' as const, toolName, params: {}, state: 'running' as const });

  it('creates nothing until the project is initialized, then writes every entry', () => {
    const journal = new SessionStore();
    const sessionId = journal.startSession();
    journal.append(entry('fleet_status'));
    journal.flush();
    expect(existsSync(store())).toBe(false);

    writeConfig('version: "3"\n');
    journal.append(entry('fleet_init'));
    journal.close();

    const lines = readFileSync(join(store(), 'sessions', `${sessionId}.jsonl`), 'utf-8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).toolName)).toEqual(['fleet_status', 'fleet_init']);
    expect(JSON.parse(lines[1]).parentUuid).toBe(JSON.parse(lines[0]).uuid);
  });

  it('closes without writing in a project that stays uninitialized', () => {
    const journal = new SessionStore();
    journal.startSession();
    journal.append(entry('fleet_status'));
    journal.close();
    expect(existsSync(store())).toBe(false);
  });

  it('writes to an explicit directory as before', () => {
    const dir = join(root, 'journal');
    const journal = new SessionStore(dir);
    journal.startSession();
    journal.append(entry('x'));
    journal.close();
    expect(readdirSync(dir)).toHaveLength(1);
  });
});

describe('token tracking with a persistent AQE_MEMORY_BACKEND (#1498)', () => {
  afterEach(async () => { await shutdownTokenTracking(); });

  it('keeps the optimizer backend in memory when the project has no store', async () => {
    vi.stubEnv('AQE_MEMORY_BACKEND', 'sqlite');
    vi.stubEnv('AQE_MEMORY_PATH', '');

    await bootstrapTokenTracking({ enableOptimization: true, enablePersistence: true });

    expect(getTokenMemoryBackend()?.constructor.name).toBe('InMemoryBackend');
    expect(existsSync(store())).toBe(false);
  });
});

describe('requireInitializedProject in database-free mode (#1498)', () => {
  afterEach(() => { process.exitCode = undefined; });

  it('passes read-only commands when AQE_MEMORY_BACKEND=memory, which cannot write a store', () => {
    vi.stubEnv('AQE_MEMORY_BACKEND', 'memory');
    expect(requireInitializedProject()).toBe(true);
  });

  it('still refuses in strict mode (status/health, #1490)', () => {
    vi.stubEnv('AQE_MEMORY_BACKEND', 'memory');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(requireInitializedProject({ strict: true })).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});
