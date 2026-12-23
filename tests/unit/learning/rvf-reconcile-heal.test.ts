/**
 * #1188 follow-up: an RVF index filled by the old unfiltered backfill holds
 * vectors from another embedding space. Reconcile only added missing ids, so
 * those vectors stayed, also after `aqe learning backfill-embeddings`
 * relabelled the SQLite rows to the active space. The next reconcile must
 * heal the index without deleting patterns.rvf.
 *
 * Real SQLite store and (when the native binding is present) a real RVF file
 * in a temp dir; only the embedder is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIM = 384;
const ACTIVE = 'active-space';
const FOREIGN_VEC = Array.from({ length: DIM }, (_, i) => Math.cos(i * 0.37));
const ACTIVE_VEC = Array.from({ length: DIM }, (_, i) => Math.sin(i * 0.05 + 1));
const REEMBEDDED_VEC = Array.from({ length: DIM }, (_, i) => Math.sin(i * 0.21 + 2));

vi.mock('../../../src/learning/real-embeddings.js', () => ({
  computeBatchEmbeddings: vi.fn(async (texts: string[]) => texts.map(() => REEMBEDDED_VEC)),
  getEmbeddingDimension: () => DIM,
  isUsingEndpoint: () => false,
  getActiveEmbeddingSpaceIdentity: () => ({ spaceId: ACTIVE }),
}));

import { createSQLitePatternStore, type SQLitePatternStore } from '../../../src/learning/sqlite-persistence.js';
import { RVF_REINDEX_QUEUE_TABLE } from '../../../src/learning/rvf-reindex-queue.js';
import { backfillEmptyRvfFromSqlite } from '../../../src/learning/rvf-reconcile.js';
import { reconcileRvfWithSqlite } from '../../../src/learning/rvf-reconcile.js';
import { createRvfStore, isRvfNativeAvailable, type RvfNativeAdapter } from '../../../src/integrations/ruvector/rvf-native-adapter.js';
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

describe.runIf(isRvfNativeAvailable())('RVF index polluted by the old backfill heals on reconcile (#1188)', () => {
  let dir: string;
  let dbPath: string;
  let store: SQLitePatternStore;
  let rvf: RvfNativeAdapter;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1188-heal-'));
    dbPath = join(dir, 'memory.db');
    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    store.storePattern(pattern('A1'), ACTIVE_VEC, ACTIVE);
    store.storePattern(pattern('F1'), FOREIGN_VEC, 'other-model-space');
    // What a previous release's unfiltered backfill left behind: both ids indexed.
    rvf = createRvfStore(join(dir, 'patterns.rvf'), DIM);
    rvf.ingest([
      { id: 'A1', vector: new Float32Array(ACTIVE_VEC) },
      { id: 'F1', vector: new Float32Array(FOREIGN_VEC) },
    ]);
  });

  afterEach(() => {
    try { rvf.close(); } catch { /* already closed */ }
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const reconcile = () => reconcileRvfWithSqlite(rvf, store, ACTIVE, 1000);
  const topHit = (v: number[]) => rvf.search(new Float32Array(v), 1)[0];

  it('before backfill-embeddings: the foreign vector leaves the index', () => {
    expect(topHit(FOREIGN_VEC)).toMatchObject({ id: 'F1', distance: expect.closeTo(0, 3) });

    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 1, replaced: 0, missing: 0 });

    expect(rvf.has('F1')).toBe(false);
    expect(rvf.has('A1')).toBe(true);
    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 0, replaced: 0, missing: 0, ingested: 0 });
  });

  it('after backfill-embeddings: the relabelled id is replaced with its new vector', async () => {
    const backfill = await store.backfillEmbeddings();
    expect(backfill.processed).toBe(1);

    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 0, replaced: 1, missing: 1, ingested: 1 });

    expect(topHit(REEMBEDDED_VEC)).toMatchObject({ id: 'F1', distance: expect.closeTo(0, 3) });
    expect(topHit(FOREIGN_VEC)?.distance ?? Infinity).toBeGreaterThan(0.01);
    // The queue is drained: the next start does nothing.
    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 0, replaced: 0, missing: 0, ingested: 0 });
  });

  it('after a backfill by an earlier release (no queue yet): the first start queues and replaces it', async () => {
    store.close();
    const raw = new Database(dbPath);
    // A store no queue-aware release opened: neither the queue nor its triggers (#1585).
    for (const t of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'qe_rvf_reindex_%'").all() as Array<{ name: string }>) {
      raw.exec(`DROP TRIGGER ${t.name}`);
    }
    raw.exec(`DROP TABLE ${RVF_REINDEX_QUEUE_TABLE}`);
    const blob = Buffer.from(new Float32Array(REEMBEDDED_VEC).buffer);
    raw.prepare("UPDATE qe_pattern_embeddings SET embedding = ?, model = 'transformer-backfill', space_id = ? WHERE pattern_id = 'F1'")
      .run(blob, ACTIVE);
    raw.close();

    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    expect(store.getRvfReindexQueue(10)).toEqual(['F1']);

    expect(reconcile()).toMatchObject({ replaced: 1, ingested: 1 });
    expect(topHit(REEMBEDDED_VEC)).toMatchObject({ id: 'F1', distance: expect.closeTo(0, 3) });
    expect(store.getRvfReindexQueue(10)).toEqual([]);

    // Re-opening does not queue the backfilled rows again.
    store.close();
    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    expect(store.getRvfReindexQueue(10)).toEqual([]);
  });

  it('after a downgrade: a release that does not queue rewrites an indexed vector; the next start replaces it (#1585)', async () => {
    store.close();
    // The older release writes the SQLite vector and knows nothing of the queue.
    const raw = new Database(dbPath);
    raw.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES ('A1', ?, ?, 'all-MiniLM-L6-v2', ?)`).run(Buffer.from(new Float32Array(REEMBEDDED_VEC).buffer), DIM, ACTIVE);
    raw.close();

    store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    expect(store.getRvfReindexQueue(10)).toEqual(['A1']);

    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 1, replaced: 1, ingested: 1 });
    expect(topHit(REEMBEDDED_VEC)).toMatchObject({ id: 'A1', distance: expect.closeTo(0, 3) });
    expect(store.getRvfReindexQueue(10)).toEqual([]);
  });

  it('an empty-index refill drains the queue for the ids it ingested', async () => {
    const backfill = await store.backfillEmbeddings();
    expect(backfill.processed).toBe(1);
    expect(store.getRvfReindexQueue(10)).toEqual(['F1']);
    rvf.close();
    rmSync(join(dir, 'patterns.rvf'), { force: true });
    rmSync(join(dir, 'patterns.rvf.idmap.json'), { force: true });
    rvf = createRvfStore(join(dir, 'patterns.rvf'), DIM);

    expect(backfillEmptyRvfFromSqlite(rvf, store, ACTIVE, 1000)).toMatchObject({ requested: 2, accepted: 2 });

    expect(store.getRvfReindexQueue(10)).toEqual([]);
    expect(reconcile()).toMatchObject({ purgedOutsideSpace: 0, replaced: 0, missing: 0, ingested: 0 });
  });
});
