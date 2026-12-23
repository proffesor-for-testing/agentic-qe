/**
 * #981 review B2: `aqe learning backfill-embeddings` writes vectors only to
 * SQLite (qe_pattern_embeddings). The RVF re-ingest ran only while
 * patterns.rvf was EMPTY, so once one pattern had been learned with an
 * embedder, every backfilled pattern stayed lexical-only.
 *
 * reconcileRvfWithSqlite ingests exactly the SQLite vectors in the active
 * embedding space that the RVF index does not hold yet.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backfillEmptyRvfFromSqlite, reconcileRvfWithSqlite } from '../../../src/learning/rvf-reconcile.js';
import {
  createRvfStore,
  isRvfNativeAvailable,
} from '../../../src/integrations/ruvector/rvf-native-adapter.js';

const vec = (seed: number, dim = 8) => Array.from({ length: dim }, (_, i) => Math.sin(seed + i));

function fakeSqlite(rows: Array<{ patternId: string; spaceId: string | null; embedding: number[] }>) {
  return {
    getEmbeddingIdsInSpace: vi.fn((space: string, _options?: { ordered?: boolean }) => rows.filter((r) => r.spaceId === space).map((r) => r.patternId)),
    getEmbeddingsByIds: vi.fn((ids: string[]) =>
      rows.filter((r) => ids.includes(r.patternId)).map(({ patternId, embedding }) => ({ patternId, embedding })),
    ),
  };
}

describe('reconcileRvfWithSqlite (#981 review B2)', () => {
  it('ingests only the active-space vectors the RVF index is missing', () => {
    const held = new Set(['already']);
    const adapter = {
      has: vi.fn((id: string) => held.has(id)),
      ingest: vi.fn((entries: Array<{ id: string }>) => ({ accepted: entries.length, rejected: 0 })),
    };
    const sqlite = fakeSqlite([
      { patternId: 'already', spaceId: 'space-a', embedding: vec(1) },
      { patternId: 'backfilled-1', spaceId: 'space-a', embedding: vec(2) },
      { patternId: 'backfilled-2', spaceId: 'space-a', embedding: vec(3) },
      { patternId: 'other-space', spaceId: 'space-b', embedding: vec(4) },
    ]);

    const result = reconcileRvfWithSqlite(adapter, sqlite, 'space-a', 1000);

    expect(result).toEqual({ missing: 2, ingested: 2, rejected: 0, capped: false, purgedOutsideSpace: 0, replaced: 0 });
    const ingested = adapter.ingest.mock.calls[0][0] as Array<{ id: string; vector: Float32Array }>;
    expect(ingested.map((e) => e.id)).toEqual(['backfilled-1', 'backfilled-2']);
    expect(ingested[0].vector).toBeInstanceOf(Float32Array);
  });

  it('is a no-op when the index already holds every vector (idempotent), using only the cheap unordered scan', () => {
    const adapter = { has: () => true, ingest: vi.fn() };
    const sqlite = fakeSqlite([{ patternId: 'a', spaceId: 's', embedding: vec(1) }]);
    expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toEqual({ missing: 0, ingested: 0, rejected: 0, capped: false, purgedOutsideSpace: 0, replaced: 0 });
    expect(adapter.ingest).not.toHaveBeenCalled();
    // round 2b: the join + ORDER BY query is not run on the per-open no-op path
    expect(sqlite.getEmbeddingIdsInSpace).toHaveBeenCalledTimes(1);
    expect(sqlite.getEmbeddingIdsInSpace.mock.calls[0][1]).toBeUndefined();
    expect(sqlite.getEmbeddingsByIds).not.toHaveBeenCalled();
  });

  it('caps one pass to `limit` vectors', () => {
    const adapter = { has: () => false, ingest: vi.fn((e: unknown[]) => ({ accepted: e.length, rejected: 0 })) };
    const rows = Array.from({ length: 5 }, (_, i) => ({ patternId: `p${i}`, spaceId: 's', embedding: vec(i) }));
    const sqlite = fakeSqlite(rows);
    const result = reconcileRvfWithSqlite(adapter, sqlite, 's', 2);
    expect(result).toEqual({ missing: 5, ingested: 2, rejected: 0, capped: true, purgedOutsideSpace: 0, replaced: 0 });
    // Only when a pass is capped does it ask for most-recently-used order.
    expect(sqlite.getEmbeddingIdsInSpace).toHaveBeenLastCalledWith('s', { ordered: true });
  });

  it('removes held ids that SQLite records outside the active space (#1188)', () => {
    const held = new Set(['active', 'foreign-held']);
    const adapter = {
      has: vi.fn((id: string) => held.has(id)),
      delete: vi.fn((ids: string[]) => { ids.forEach((id) => held.delete(id)); return ids.length; }),
      ingest: vi.fn(),
    };
    const sqlite = {
      ...fakeSqlite([{ patternId: 'active', spaceId: 's', embedding: vec(1) }]),
      getEmbeddingIdsOutsideSpace: () => ['foreign-held', 'foreign-not-held', 'null-space-not-held'],
    };
    expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toEqual({ missing: 0, ingested: 0, rejected: 0, capped: false, purgedOutsideSpace: 1, replaced: 0 });
    expect(adapter.delete).toHaveBeenCalledWith(['foreign-held']);
    expect(adapter.ingest).not.toHaveBeenCalled();
  });

  it('replaces held ids queued for re-index and clears the queue (#1188)', () => {
    const held = new Set(['relabelled', 'untouched']);
    const adapter = {
      has: vi.fn((id: string) => held.has(id)),
      delete: vi.fn((ids: string[]) => { ids.forEach((id) => held.delete(id)); return ids.length; }),
      ingest: vi.fn((entries: Array<{ id: string }>) => ({ accepted: entries.length, rejected: 0 })),
    };
    const clearRvfReindexQueue = vi.fn();
    const sqlite = {
      ...fakeSqlite([
        { patternId: 'relabelled', spaceId: 's', embedding: vec(1) },
        { patternId: 'untouched', spaceId: 's', embedding: vec(2) },
      ]),
      getRvfReindexQueue: vi.fn(() => ['relabelled', 'queued-not-held']),
      clearRvfReindexQueue,
    };
    expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toEqual({ missing: 1, ingested: 1, rejected: 0, capped: false, purgedOutsideSpace: 0, replaced: 1 });
    expect(adapter.delete).toHaveBeenCalledWith(['relabelled']);
    expect(adapter.ingest.mock.calls[0][0].map((e: { id: string }) => e.id)).toEqual(['relabelled']);
    expect(sqlite.getRvfReindexQueue).toHaveBeenCalledWith(1000);
    expect(clearRvfReindexQueue).toHaveBeenCalledWith(['relabelled', 'queued-not-held']);
  });

  it('does not purge through an adapter without delete()', () => {
    const adapter = { has: () => true, ingest: vi.fn() };
    const sqlite = { ...fakeSqlite([]), getEmbeddingIdsOutsideSpace: vi.fn(() => ['x']), clearRvfReindexQueue: vi.fn() };
    expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toMatchObject({ purgedOutsideSpace: 0, replaced: 0 });
    expect(sqlite.getEmbeddingIdsOutsideSpace).not.toHaveBeenCalled();
    expect(sqlite.clearRvfReindexQueue).not.toHaveBeenCalled();
  });

  it('does nothing without a has() probe (cannot tell what the index holds)', () => {
    const adapter = { ingest: vi.fn() };
    const result = reconcileRvfWithSqlite(adapter, fakeSqlite([{ patternId: 'a', spaceId: 's', embedding: vec(1) }]), 's', 1000);
    expect(result).toEqual({ missing: 0, ingested: 0, rejected: 0, capped: false, purgedOutsideSpace: 0, replaced: 0 });
    expect(adapter.ingest).not.toHaveBeenCalled();
  });

  describe.runIf(isRvfNativeAvailable())('against a real RVF file', () => {
    const dirs: string[] = [];
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

    it('a non-empty index gains the backfilled vectors, and a second pass adds nothing', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aqe-b2-rvf-'));
      dirs.push(dir);
      const adapter = createRvfStore(join(dir, 'patterns.rvf'), 8);
      try {
        adapter.ingest([{ id: 'learned-with-embedder', vector: new Float32Array(vec(9)) }]);
        expect(adapter.status().totalVectors).toBe(1);
        const sqlite = fakeSqlite([
          { patternId: 'learned-with-embedder', spaceId: 's', embedding: vec(9) },
          ...Array.from({ length: 4 }, (_, i) => ({ patternId: `text-only-${i}`, spaceId: 's', embedding: vec(i) })),
        ]);

        expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toMatchObject({ missing: 4, ingested: 4 });
        expect(adapter.status().totalVectors).toBe(5);
        expect(adapter.search(vec(2), 1)[0]?.id).toBe('text-only-2');

        expect(reconcileRvfWithSqlite(adapter, sqlite, 's', 1000)).toMatchObject({ missing: 0, ingested: 0 });
        expect(adapter.status().totalVectors).toBe(5);
      } finally {
        adapter.close();
      }
      expect(existsSync(join(dir, 'patterns.rvf'))).toBe(true);
    });
  });
});

describe('backfillEmptyRvfFromSqlite (#1188)', () => {
  const rows = [
    { patternId: 'active', spaceId: 'space-a', embedding: vec(1) },
    { patternId: 'other-space', spaceId: 'space-b', embedding: vec(2) },
    { patternId: 'null-space', spaceId: null, embedding: vec(3) },
    { patternId: 'active-empty', spaceId: 'space-a', embedding: [] as number[] },
  ];
  const ingestingAdapter = () => ({
    ingest: vi.fn((entries: Array<{ id: string }>) => ({ accepted: entries.length, rejected: 0 })),
  });

  it('ingests only non-empty active-space vectors, even from a source that ignores spaceId', () => {
    const adapter = ingestingAdapter();
    const result = backfillEmptyRvfFromSqlite(adapter, { getRecentEmbeddings: () => rows }, 'space-a', 1000);
    expect(adapter.ingest.mock.calls[0][0].map((e: { id: string }) => e.id)).toEqual(['active']);
    expect(result).toEqual({ requested: 1, accepted: 1, rejected: 0, skippedOutsideSpace: 2, cap: 1000, truncated: false });
  });

  it('passes the space and cap to the LIMIT query and reports the store-wide skipped count', () => {
    const adapter = ingestingAdapter();
    const getRecentEmbeddings = vi.fn(() => [rows[0]]);
    const result = backfillEmptyRvfFromSqlite(
      adapter,
      { getRecentEmbeddings, countEmbeddingsOutsideSpace: () => 42 },
      'space-a',
      1,
    );
    expect(getRecentEmbeddings).toHaveBeenCalledWith(1, 'space-a');
    expect(result).toMatchObject({ requested: 1, skippedOutsideSpace: 42, truncated: true });
  });

  it.each([null, undefined, ''])('reads and ingests nothing without an active space id (%s)', (space) => {
    const adapter = ingestingAdapter();
    const getRecentEmbeddings = vi.fn(() => rows);
    expect(backfillEmptyRvfFromSqlite(adapter, { getRecentEmbeddings }, space, 1000)).toBeNull();
    expect(getRecentEmbeddings).not.toHaveBeenCalled();
    expect(adapter.ingest).not.toHaveBeenCalled();
  });

  it('clears re-index queue entries for the ids it ingested', () => {
    const adapter = ingestingAdapter();
    const clearRvfReindexQueue = vi.fn();
    backfillEmptyRvfFromSqlite(adapter, { getRecentEmbeddings: () => rows, clearRvfReindexQueue }, 'space-a', 1000);
    expect(clearRvfReindexQueue).toHaveBeenCalledWith(['active']);
  });

  it('does not call ingest when no active-space vector exists', () => {
    const adapter = ingestingAdapter();
    const result = backfillEmptyRvfFromSqlite(adapter, { getRecentEmbeddings: () => rows.slice(1, 3) }, 'space-a', 1000);
    expect(adapter.ingest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ requested: 0, accepted: 0, skippedOutsideSpace: 2 });
  });
});
