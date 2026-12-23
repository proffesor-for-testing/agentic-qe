/**
 * #1585 review (F4): installing the RVF re-index queue and its triggers is a
 * write. On the first start after an upgrade it runs inside
 * SQLitePatternStore.initialize(); when another process holds the write lock
 * past busy_timeout, that must not fail the whole pattern store. The schema
 * is deferred to a later start, and the queue reads as empty meanwhile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSQLitePatternStore, type SQLitePatternStore } from '../../../src/learning/sqlite-persistence.js';
import { RVF_REINDEX_QUEUE_TABLE } from '../../../src/learning/rvf-reindex-queue.js';
import type { QEPattern } from '../../../src/learning/qe-patterns.js';

function pattern(id: string): QEPattern {
  const at = new Date();
  return {
    id, patternType: 'test-template', qeDomain: 'test-generation', domain: 'test-generation',
    name: `Pattern ${id}`, description: `fixture ${id}`, confidence: 0.7, usageCount: 1, successRate: 1,
    qualityScore: 0.7, context: { tags: [] }, template: { type: 'code', content: 'noop', variables: [] },
    tier: 'short-term', createdAt: at, lastUsedAt: at, successfulUses: 0, reusable: false,
    reuseCount: 0, averageTokenSavings: 0,
  } as unknown as QEPattern;
}

describe('re-index queue schema under a held write lock (#1585 F4)', () => {
  let dir: string;
  let dbPath: string;
  let holder: Database.Database | null = null;
  let store: SQLitePatternStore | null = null;

  const schemaObjects = () => {
    const raw = new Database(dbPath, { readonly: true });
    try {
      return (raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'qe_rvf_reindex%' ORDER BY name").all() as Array<{ name: string }>)
        .map((r) => r.name);
    } finally { raw.close(); }
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1585-locked-'));
    dbPath = join(dir, 'memory.db');
    const seed = createSQLitePatternStore({ dbPath, useUnified: false });
    await seed.initialize();
    seed.storePattern(pattern('p1'), new Array(8).fill(0.1), 'space-a');
    seed.close();
    // A store from before the queue: neither the table nor its triggers.
    const raw = new Database(dbPath);
    for (const t of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'qe_rvf_reindex_%'").all() as Array<{ name: string }>) {
      raw.exec(`DROP TRIGGER ${t.name}`);
    }
    raw.exec(`DROP TABLE ${RVF_REINDEX_QUEUE_TABLE}`);
    raw.close();
  });

  afterEach(() => {
    try { store?.close(); } catch { /* closed */ }
    store = null;
    if (holder) { holder.exec('ROLLBACK'); holder.close(); holder = null; }
    vi.restoreAllMocks();
    chmodSync(dbPath, 0o644);
    rmSync(dir, { recursive: true, force: true });
  });

  it('initialize() succeeds, the queue reads empty, and the next start installs the schema', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    holder = new Database(dbPath);
    holder.pragma('busy_timeout = 0');
    holder.exec('BEGIN IMMEDIATE');

    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await expect(store.initialize()).resolves.toBeUndefined();
    expect(store.getRvfReindexQueue(10)).toEqual([]);
    expect(() => store!.clearRvfReindexQueue(['p1'])).not.toThrow();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('re-index queue'))).toBe(true);

    holder.exec('ROLLBACK');
    holder.close();
    holder = null;
    expect(store.getPattern('p1')).toBeTruthy();
    store.close();

    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    expect(schemaObjects()).toEqual([
      'qe_rvf_reindex_on_delete', 'qe_rvf_reindex_on_replace_v2', 'qe_rvf_reindex_on_update', RVF_REINDEX_QUEUE_TABLE,
    ]);
  }, 30_000);

  // chmod does not stop root, so the file would still be writable there.
  it.skipIf(process.getuid?.() === 0)('a read-only database: stores open, nothing is written, and the deferral is warned once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chmodSync(dbPath, 0o444);
    // A fresh module: the warn-once flag is per process.
    vi.resetModules();
    const fresh = await import('../../../src/learning/sqlite-persistence.js');

    const stores = [fresh.createSQLitePatternStore({ dbPath, useUnified: false }), fresh.createSQLitePatternStore({ dbPath, useUnified: false })];
    try {
      for (const s of stores) await expect(s.initialize()).resolves.toBeUndefined();
      expect(stores[0].getPattern('p1')).toBeTruthy();
      expect(stores[0].getRvfReindexQueue(10)).toEqual([]);
    } finally {
      for (const s of stores) s.close();
    }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('re-index queue'))).toHaveLength(1);
    expect(schemaObjects()).toEqual([]);
  }, 30_000);
});
