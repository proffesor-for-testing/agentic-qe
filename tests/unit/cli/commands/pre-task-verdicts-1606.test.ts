/**
 * #1606: pre-task's "recent verdicts" lookup compared kv_store.created_at,
 * which holds epoch milliseconds (INTEGER), with datetime('now', '-7 days')
 * (TEXT). SQLite orders every INTEGER before every TEXT, so `created_at >
 * <text>` was never true and priorVerdicts was always empty.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import Database from 'better-sqlite3';

const { umMock } = vi.hoisted(() => ({
  umMock: {
    isInitialized: vi.fn().mockReturnValue(true),
    initialize: vi.fn().mockResolvedValue(undefined),
    getDatabase: vi.fn(),
  },
}));

vi.mock('../../../../src/kernel/unified-memory.js', () => ({
  findProjectRoot: vi.fn(() => '/tmp/pre-task-verdicts-1606'),
  getUnifiedMemory: vi.fn(() => umMock),
}));

vi.mock('../../../../src/cli/commands/hooks-handlers/hooks-shared.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../src/cli/commands/hooks-handlers/hooks-shared.js')>();
  return {
    ...actual,
    getHooksSystem: vi.fn().mockResolvedValue({
      hookRegistry: { emit: vi.fn().mockResolvedValue([]) },
      reasoningBank: { routeTask: vi.fn().mockResolvedValue({ success: false }) },
    }),
    createHybridBackendWithTimeout: vi.fn().mockResolvedValue({
      store: vi.fn(), retrieve: vi.fn().mockResolvedValue(null), delete: vi.fn(), close: vi.fn(),
    }),
    incrementDreamExperience: vi.fn().mockResolvedValue(0),
    applyHookBusyTimeout: vi.fn(),
  };
});

import { registerTaskHooks } from '../../../../src/cli/commands/hooks-handlers/task-hooks.js';
import { KV_STORE_SCHEMA } from '../../../../src/kernel/unified-memory-schemas.js';

const DAY = 24 * 3_600_000;

describe('pre-task priorVerdicts reads epoch-ms kv_store rows (#1606)', () => {
  let db: Database.Database;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(KV_STORE_SCHEMA);
    umMock.getDatabase.mockReturnValue(db);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  const preTaskJson = async (): Promise<{ priorVerdicts: Array<{ key: string; summary: string }> }> => {
    const hooks = new Command('hooks');
    registerTaskHooks(hooks);
    await hooks.parseAsync(['pre-task', '--task-id', 't-1606', '--json'], { from: 'user' });
    const out = logSpy.mock.calls.map((c) => String(c[0])).find((s) => s.includes('"priorVerdicts"'));
    expect(out).toBeDefined();
    return JSON.parse(out!);
  };

  it('returns a verdict written now (default created_at) and one from 6 days ago, not one from 8 days ago', async () => {
    const insert = db.prepare(`INSERT INTO kv_store (key, namespace, value, created_at) VALUES (?, 'verdicts', ?, ?)`);
    db.prepare(`INSERT INTO kv_store (key, namespace, value) VALUES ('v-now', 'verdicts', 'pass: fresh')`).run();
    insert.run('v-6d', 'pass: six days', Date.now() - 6 * DAY);
    insert.run('v-8d', 'fail: eight days', Date.now() - 8 * DAY);

    const { priorVerdicts } = await preTaskJson();

    expect(priorVerdicts.map((v) => v.key)).toEqual(['v-now', 'v-6d']);
    expect(priorVerdicts[0].summary).toBe('pass: fresh');
  });
});
