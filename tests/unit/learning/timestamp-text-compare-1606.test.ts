/**
 * #1606: timestamp columns compared as TEXT against a value in another format.
 *
 * SQLite's datetime('now') text is 'YYYY-MM-DD HH:MM:SS'; JS toISOString() is
 * 'YYYY-MM-DDTHH:MM:SS.sssZ'. Compared as text, 'T' sorts after ' ', so on the
 * cutoff's UTC day every ISO value is "later" than every datetime() value,
 * whatever the clock says. Each test below inserts rows in the format the
 * real writer uses, on the same UTC day as the cutoff, and asserts the row
 * lands on the correct side of the cutoff.
 *
 * Tests whose cutoff is computed in JS pin the clock (Date only). Tests whose
 * cutoff is SQLite's own 'now' use real time; they cannot fail on the old code
 * in the first hours after midnight UTC, when the rows fall on the previous day.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { fakeUnifiedMemoryFactory } = vi.hoisted(() => ({ fakeUnifiedMemoryFactory: vi.fn() }));

vi.mock('../../../src/kernel/unified-memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/kernel/unified-memory.js')>()),
  getUnifiedMemory: () => fakeUnifiedMemoryFactory(),
  findProjectRoot: () => process.cwd(),
}));
vi.mock('../../../src/learning/embed-and-insert-pattern.js', () => ({
  ensurePatternEmbedding: vi.fn(async () => undefined),
}));

import Database from 'better-sqlite3';
import { TrajectoryTracker } from '../../../src/integrations/agentic-flow/reasoning-bank/trajectory-tracker.js';
import { persistTaskOutcome } from '../../../src/cli/commands/hooks-handlers/hooks-dream-learning.js';
import { ExperienceConsolidator } from '../../../src/learning/experience-consolidation.js';
import { PatternLifecycleManager } from '../../../src/learning/pattern-lifecycle.js';
import { SQLitePatternStore, ensurePatternReuseSchema } from '../../../src/learning/sqlite-persistence.js';
import { MetricsTracker } from '../../../src/integrations/agentic-flow/metrics/metrics-tracker.js';
import { MinCutPersistence } from '../../../src/coordination/mincut/mincut-persistence.js';
import {
  DREAM_SCHEMA,
  KV_STORE_SCHEMA,
  MINCUT_SCHEMA,
  QE_PATTERNS_SCHEMA_WITHOUT_FTS,
} from '../../../src/kernel/unified-memory-schemas.js';
import type { UnifiedMemoryManager } from '../../../src/kernel/unified-memory.js';

const CAPTURED_EXPERIENCES_DDL = `
  CREATE TABLE IF NOT EXISTS captured_experiences (
    id TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, domain TEXT NOT NULL DEFAULT '',
    success INTEGER NOT NULL DEFAULT 0, quality REAL NOT NULL DEFAULT 0.5, duration_ms INTEGER NOT NULL DEFAULT 0,
    model_tier INTEGER, routing_json TEXT, steps_json TEXT, result_json TEXT, error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')), completed_at TEXT NOT NULL DEFAULT (datetime('now')),
    source TEXT DEFAULT 'middleware', application_count INTEGER DEFAULT 0, avg_token_savings REAL DEFAULT 0,
    embedding BLOB, embedding_dimension INTEGER, embedding_space_id TEXT, tags TEXT, last_applied_at TEXT,
    consolidated_into TEXT, consolidation_count INTEGER DEFAULT 1, quality_updated_at TEXT,
    reuse_success_count INTEGER DEFAULT 0, reuse_failure_count INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS experience_applications (
    id TEXT PRIMARY KEY, experience_id TEXT NOT NULL, task TEXT NOT NULL, success INTEGER NOT NULL,
    tokens_saved INTEGER DEFAULT 0, feedback TEXT, applied_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS experience_consolidation_log (
    id TEXT PRIMARY KEY, domain TEXT NOT NULL, action TEXT NOT NULL, source_ids TEXT NOT NULL,
    target_id TEXT, details TEXT, created_at TEXT DEFAULT (datetime('now'))
  );
`;

/** Fixed clock for JS-computed cutoffs: midday UTC, far from a day boundary. */
const NOW = new Date('2026-12-18T12:00:00.000Z');

/** An instant as JS writers store it. */
const iso = (msAgo: number, now = Date.now()): string => new Date(now - msAgo).toISOString();
/** An instant as SQLite datetime('now') stores it. */
const sqlText = (msAgo: number, now = Date.now()): string =>
  new Date(now - msAgo).toISOString().replace('T', ' ').slice(0, 19);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('#1606 timestamp comparisons across text formats', () => {
  let tmpDir: string;
  let db: Database.Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1606-'));
    db = new Database(':memory:');
    db.exec(`${KV_STORE_SCHEMA}\n${QE_PATTERNS_SCHEMA_WITHOUT_FTS}\n${DREAM_SCHEMA}\n${MINCUT_SCHEMA}\n${CAPTURED_EXPERIENCES_DDL}`);
    fakeUnifiedMemoryFactory.mockReturnValue({
      isInitialized: () => true,
      initialize: async () => undefined,
      getDatabase: () => db,
      getDbPath: () => path.join(tmpDir, 'memory.db'),
      writeWhenUnlocked: async <T>(fn: () => T) => fn(),
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pinClock = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  };

  describe('TrajectoryTracker (qe_trajectories: ISO from the tracker, datetime() text from hooks)', () => {
    const insertTrajectory = (id: string, startedAt: string, endedAt: string | null, success: number | null) => {
      db.prepare(`INSERT INTO qe_trajectories (id, task, started_at, ended_at, success) VALUES (?, 'task', ?, ?, ?)`)
        .run(id, startedAt, endedAt, success);
    };
    const row = (id: string) =>
      db.prepare(`SELECT success, feedback FROM qe_trajectories WHERE id = ?`).get(id) as
        { success: number | null; feedback: string | null } | undefined;

    it('auto-closes an ISO orphan started 3 hours ago, keeps a 10-minute-old one open', async () => {
      insertTrajectory('orphan-iso', iso(3 * HOUR), null, null);
      insertTrajectory('live-iso', iso(10 * 60_000), null, null);

      const tracker = new TrajectoryTracker();
      await tracker.initialize();

      expect(row('orphan-iso')).toMatchObject({ success: 0 });
      expect(row('orphan-iso')!.feedback).toMatch(/auto-closed/);
      expect(row('live-iso')).toEqual({ success: null, feedback: null });
      await tracker.dispose();
    });

    it('cleanup() deletes only rows that ended before the cutoff, in either format', async () => {
      const tracker = new TrajectoryTracker();
      await tracker.initialize();
      pinClock();
      const now = NOW.getTime();
      // cutoff = 30 days ago at 12:00 UTC (setDate: local time, within an hour)
      insertTrajectory('text-newer', sqlText(30 * DAY - 6 * HOUR, now), sqlText(30 * DAY - 6 * HOUR, now), 1);
      insertTrajectory('text-older', sqlText(30 * DAY + 6 * HOUR, now), sqlText(30 * DAY + 6 * HOUR, now), 1);
      insertTrajectory('iso-older', iso(30 * DAY + 6 * HOUR, now), iso(30 * DAY + 6 * HOUR, now), 1);

      const deleted = await tracker.cleanup(30);

      expect(deleted).toBe(2);
      expect(row('text-newer')).toBeDefined();
      expect(row('text-older')).toBeUndefined();
      expect(row('iso-older')).toBeUndefined();
      await tracker.dispose();
    });
  });

  describe('persistTaskOutcome sibling stitch (captured_experiences: ISO from the middleware)', () => {
    const insertSibling = (id: string, startedAt: string) => {
      db.prepare(`INSERT INTO captured_experiences (id, task, agent, domain, success, quality, started_at, completed_at, source)
        VALUES (?, 'coder:t-1606', 'coder', 'general', 1, 0.7, ?, ?, 'middleware')`).run(id, startedAt, startedAt);
    };

    it('does not stitch an ISO sibling from 2 hours ago', async () => {
      insertSibling('exp-old-iso', iso(2 * HOUR));

      const result = await persistTaskOutcome({ taskId: 't-1606', agent: 'coder', success: true });

      expect(result.stitchedSiblings).toBe(0);
      const old = db.prepare(`SELECT consolidated_into FROM captured_experiences WHERE id = 'exp-old-iso'`).get() as
        { consolidated_into: string | null };
      expect(old.consolidated_into).toBeNull();
    });

    it('still stitches an ISO sibling from 10 minutes ago', async () => {
      insertSibling('exp-recent-iso', iso(10 * 60_000));

      const result = await persistTaskOutcome({ taskId: 't-1606', agent: 'coder', success: true });

      expect(result.stitchedSiblings).toBe(2);
    });
  });

  describe('ExperienceConsolidator archive phase (started_at cutoff as datetime() text)', () => {
    it('archives an ISO row older than archiveMinAgeDays on the cutoff day', async () => {
      pinClock();
      const now = NOW.getTime();
      const insert = db.prepare(`INSERT INTO captured_experiences (id, task, agent, domain, success, quality, started_at)
        VALUES (?, 'task', 'coder', 'd1606', 0, 0.05, ?)`);
      insert.run('iso-older', iso(30 * DAY + 6 * HOUR, now));
      insert.run('text-newer', sqlText(30 * DAY - 6 * HOUR, now));

      const consolidator = new ExperienceConsolidator();
      await consolidator.initialize(db);
      const result = await consolidator.consolidateDomain('d1606');

      expect(result.archived).toBe(1);
      const states = db.prepare(`SELECT id, consolidated_into FROM captured_experiences ORDER BY id`).all();
      expect(states).toEqual([
        { id: 'iso-older', consolidated_into: 'archived' },
        { id: 'text-newer', consolidated_into: null },
      ]);
    });
  });

  describe('PatternLifecycleManager.getRecentExperiences (started_at >= cutoff)', () => {
    it('leaves out ISO rows older than sinceDays on the cutoff day', () => {
      pinClock();
      const now = NOW.getTime();
      const insert = db.prepare(`INSERT INTO captured_experiences (id, task, agent, domain, success, quality, started_at)
        VALUES (?, 'task', 'coder', ?, 1, 0.9, ?)`);
      for (let i = 0; i < 3; i++) insert.run(`old-${i}`, 'd-old', iso(7 * DAY + 6 * HOUR, now));
      for (let i = 0; i < 3; i++) insert.run(`new-${i}`, 'd-new', iso(7 * DAY - 6 * HOUR, now));

      const manager = new PatternLifecycleManager(db, { promotionMinOccurrences: 3 });
      const domains = manager.getRecentExperiences({ sinceDays: 7, minReward: 0.5 }).map((a) => a.taskType);

      expect(domains).toEqual(['d-new']);
    });
  });

  describe('SQLitePatternStore.getPatternReuseStats (qe_pattern_reuse.created_at datetime() text)', () => {
    it('counts rows newer than the cutoff on the cutoff day', async () => {
      const store = new SQLitePatternStore({ useUnified: false, dbPath: path.join(tmpDir, 'patterns.db') });
      await store.initialize();
      const pdb = store.getDatabase()!;
      ensurePatternReuseSchema(pdb);
      pdb.pragma('foreign_keys = OFF'); // no qe_patterns row needed for the stats
      pinClock();
      const now = NOW.getTime();
      const insert = pdb.prepare(`INSERT INTO qe_pattern_reuse (pattern_id, task_description, similarity_score, was_reused, tokens_saved, created_at)
        VALUES ('p1', 't', 0.9, 1, 10, ?)`);
      insert.run(sqlText(7 * DAY - 6 * HOUR, now));
      insert.run(sqlText(7 * DAY + 6 * HOUR, now));

      const stats = store.getPatternReuseStats(undefined, 7);

      expect(stats.totalSearches).toBe(1);
      expect(stats.topPatterns).toEqual([expect.objectContaining({ patternId: 'p1', reuseCount: 1 })]);
      store.close();
    });
  });

  describe('MetricsTracker (metrics_outcomes.created_at datetime() text)', () => {
    const insertOutcome = (id: string, createdAt: string) => {
      db.prepare(`INSERT INTO metrics_outcomes (id, component, task_id, success, status, duration_ms, created_at)
        VALUES (?, 'router', ?, 1, 'success', 5, ?)`).run(id, id, createdAt);
    };

    it("counts an outcome from 30 minutes ago in the '1h' window", async () => {
      const tracker = new MetricsTracker({ autoCleanup: false });
      await tracker.initialize();
      pinClock();
      const now = NOW.getTime();
      insertOutcome('recent', sqlText(30 * 60_000, now));
      insertOutcome('stale', sqlText(2 * HOUR, now));

      const stats = await tracker.getSuccessRate('router', '1h');

      expect(stats.total).toBe(1);
      await tracker.dispose();
    });

    it('cleanup() keeps outcomes inside the retention window on the cutoff day', async () => {
      const tracker = new MetricsTracker({ autoCleanup: false, retentionDays: 90 });
      await tracker.initialize();
      pinClock();
      const now = NOW.getTime();
      insertOutcome('inside', sqlText(90 * DAY - 6 * HOUR, now));
      insertOutcome('outside', sqlText(90 * DAY + 6 * HOUR, now));

      await tracker.cleanup();

      const ids = db.prepare(`SELECT id FROM metrics_outcomes ORDER BY id`).all();
      expect(ids).toEqual([{ id: 'inside' }]);
      await tracker.dispose();
    });
  });

  describe('MinCutPersistence (mincut_history.timestamp, mincut_healing_actions.created_at: datetime() text)', () => {
    const memory = () => fakeUnifiedMemoryFactory() as UnifiedMemoryManager;
    const insertHistory = (value: number, ts: string) => {
      db.prepare(`INSERT INTO mincut_history (mincut_value, vertex_count, edge_count, timestamp) VALUES (?, 1, 1, ?)`)
        .run(value, ts);
    };

    it('getHistoryStats and getHistory include rows newer than the window start', async () => {
      const persistence = new MinCutPersistence(memory());
      await persistence.initialize();
      pinClock();
      const now = NOW.getTime();
      insertHistory(5, sqlText(30 * 60_000, now));
      insertHistory(9, sqlText(2 * HOUR, now));

      const stats = await persistence.getHistoryStats(HOUR);
      const history = await persistence.getHistory({ since: new Date(now - HOUR) });

      expect(stats.count).toBe(1);
      expect(stats.min).toBe(5);
      expect(history.map((h) => h.value)).toEqual([5]);
    });

    it('getHealingSuccessRate counts actions inside the window', async () => {
      const persistence = new MinCutPersistence(memory());
      await persistence.initialize();
      pinClock();
      const now = NOW.getTime();
      db.prepare(`INSERT INTO mincut_healing_actions (id, action_type, action_params_json, success, mincut_before, mincut_after, improvement, duration_ms, created_at)
        VALUES ('h1', 'reinforce', '{}', 1, 1, 2, 1, 5, ?)`).run(sqlText(HOUR, now));

      const rate = await persistence.getHealingSuccessRate(2 * HOUR);

      expect(rate.total).toBe(1);
      expect(rate.successful).toBe(1);
    });

    it('cleanup() keeps history newer than historyMaxAge on the cutoff day', async () => {
      const persistence = new MinCutPersistence(memory());
      await persistence.initialize();
      pinClock();
      const now = NOW.getTime();
      insertHistory(1, sqlText(7 * DAY - 6 * HOUR, now));
      insertHistory(2, sqlText(7 * DAY + 6 * HOUR, now));

      await persistence.cleanup();

      const values = db.prepare(`SELECT mincut_value FROM mincut_history`).all();
      expect(values).toEqual([{ mincut_value: 1 }]);
    });
  });
});
