/**
 * #1188: ensurePatternEmbedding() writes qe_pattern_embeddings with INSERT OR
 * REPLACE. When it replaces the vector of an id the RVF index may already
 * hold, it must queue that id so the next reconcile swaps the index copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({ vector: [] as number[] }));

vi.mock('../../../src/learning/real-embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/learning/real-embeddings.js')>();
  return {
    ...actual,
    computeRealEmbedding: vi.fn(async () => mocks.vector),
    getActiveEmbeddingSpaceIdentity: () => ({ spaceId: 'active-space' }),
  };
});

import { ensurePatternEmbedding } from '../../../src/learning/embed-and-insert-pattern.js';
import { RVF_REINDEX_QUEUE_TABLE } from '../../../src/learning/rvf-reindex-queue.js';
import { createSQLitePatternStore } from '../../../src/learning/sqlite-persistence.js';
import type { QEPattern } from '../../../src/learning/qe-patterns.js';

describe('ensurePatternEmbedding queues replaced vectors for RVF re-index (#1188)', () => {
  let dir: string;
  let db: Database.Database;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1188-ensure-'));
    const dbPath = join(dir, 'memory.db');
    const store = createSQLitePatternStore({ dbPath, useUnified: false });
    await store.initialize();
    const at = new Date();
    store.storePattern({
      id: 'p1', patternType: 'test-template', qeDomain: 'test-generation', domain: 'test-generation',
      name: 'Pattern p1', description: 'fixture', confidence: 0.7, usageCount: 0, successRate: 0,
      qualityScore: 0.5, context: { tags: [] }, template: { type: 'code', content: 'noop', variables: [] },
      tier: 'short-term', createdAt: at, lastUsedAt: at, successfulUses: 0, reusable: false,
      reuseCount: 0, averageTokenSavings: 0,
    } as unknown as QEPattern);
    store.close();
    db = new Database(dbPath);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const queued = () => (db.prepare(`SELECT pattern_id FROM ${RVF_REINDEX_QUEUE_TABLE}`).all() as Array<{ pattern_id: string }>)
    .map((r) => r.pattern_id);

  it('does not queue a first embedding, and queues a replacement', async () => {
    mocks.vector = new Array(384).fill(0.1);
    await ensurePatternEmbedding(db as never, 'p1', 'Pattern p1', 'fixture', []);
    expect(queued()).toEqual([]);

    mocks.vector = new Array(384).fill(0.2);
    await ensurePatternEmbedding(db as never, 'p1', 'Pattern p1', 'changed', []);
    expect(queued()).toEqual(['p1']);
    const row = db.prepare('SELECT space_id FROM qe_pattern_embeddings WHERE pattern_id = ?').get('p1') as { space_id: string };
    expect(row.space_id).toBe('active-space');
  });
});
