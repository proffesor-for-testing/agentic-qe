/**
 * #1597: the hook's "another process is dreaming" peek compared the ISO
 * start_time ('2026-12-10T14:48:15.000Z') with datetime('now', '-60 seconds')
 * ('2026-12-10 17:47:15') as text. 'T' sorts after ' ', so any 'running' row
 * from earlier the same UTC day counted as started in the last 60 s, and a
 * crashed cycle blocked hook dreams until midnight.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';

const { state, dreamMock } = vi.hoisted(() => ({
  state: { db: null as unknown },
  dreamMock: vi.fn(async () => ({ cycle: {}, insights: [], activationStats: {}, patternsCreated: 0 })),
}));

vi.mock('../../../../src/kernel/unified-memory.js', () => ({
  getUnifiedMemory: () => ({
    isInitialized: () => true,
    getDatabase: () => state.db,
  }),
}));

vi.mock('../../../../src/learning/dream/index.js', () => ({
  createDreamEngine: vi.fn(() => ({
    initialize: async () => undefined,
    loadPatternsAsConcepts: async () => undefined,
    dream: dreamMock,
    applyInsight: async () => ({ success: true }),
    close: async () => undefined,
  })),
}));

vi.mock('../../../../src/learning/qe-reasoning-bank.js', () => ({
  createQEReasoningBank: vi.fn(() => ({
    initialize: async () => undefined,
    searchPatterns: async () => ({ success: true, value: [] }),
  })),
}));

import { checkAndTriggerDream } from '../../../../src/cli/commands/hooks-handlers/hooks-dream-learning.js';
import type { MemoryBackend } from '../../../../src/kernel/interfaces.js';

function memory(): MemoryBackend {
  const store = new Map<string, unknown>([['dream-scheduler:hook-state', {
    lastDreamTime: new Date(Date.now() - 7_200_000).toISOString(),
    experienceCount: 25,
    sessionStartTime: new Date(Date.now() - 7_200_000).toISOString(),
    totalDreamsThisSession: 0,
  }]]);
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value); },
    delete: async (key: string) => store.delete(key),
    has: async (key: string) => store.has(key),
    search: async () => [],
  } as unknown as MemoryBackend;
}

describe('#1597 hook dream guard compares start_time as time', () => {
  let db: DatabaseType;

  const insertRunning = (id: string, startTime: string) => {
    db.prepare(`INSERT INTO dream_cycles (id, start_time, status) VALUES (?, ?, 'running')`).run(id, startTime);
  };

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE dream_cycles (id TEXT PRIMARY KEY, start_time TEXT, status TEXT)`);
    state.db = db;
    dreamMock.mockClear();
  });

  afterEach(() => {
    db.close();
  });

  it('a running row from 2 minutes ago does not block the dream', async () => {
    // Same UTC day (except in the first 2 minutes after midnight), so the old
    // text comparison counted it as started in the last 60 s.
    insertRunning('crashed', new Date(Date.now() - 120_000).toISOString());

    const result = await checkAndTriggerDream(memory());

    expect(result.reason).not.toBe('already-running');
    expect(dreamMock).toHaveBeenCalledTimes(1);
  });

  it('a running row from 30 s ago still blocks the dream', async () => {
    insertRunning('live', new Date(Date.now() - 30_000).toISOString());

    const result = await checkAndTriggerDream(memory());

    expect(result).toEqual({ triggered: false, reason: 'already-running' });
    expect(dreamMock).not.toHaveBeenCalled();
  });

  it('a running row with a zone offset from 30 s ago still blocks the dream', async () => {
    const recent = Math.floor((Date.now() - 30_000) / 1000) * 1000;
    const shifted = new Date(recent + 5 * 3600_000).toISOString().slice(0, 19);
    insertRunning('offset', `${shifted}+05:00`);

    const result = await checkAndTriggerDream(memory());

    expect(result.reason).toBe('already-running');
  });
});
