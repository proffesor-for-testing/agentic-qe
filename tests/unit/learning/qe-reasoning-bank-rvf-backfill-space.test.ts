/**
 * Issue #1188: when patterns.rvf is empty at startup,
 * QEReasoningBank.loadPretrainedPatterns() backfills the index from SQLite.
 * It ingested every recent vector, including rows from another embedding
 * space and rows with no recorded space (space_id IS NULL), while
 * reconcileVectorIndex() already kept to the active space (#633, #981).
 *
 * The backfill must ingest only active-space rows, nothing without an active
 * space, and other-space rows must not use up the backfill cap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const embeddingMocks = vi.hoisted(() => ({ identity: null as null | { spaceId: string } }));

vi.mock('../../../src/learning/real-embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/learning/real-embeddings.js')>();
  return { ...actual, getActiveEmbeddingSpaceIdentity: () => embeddingMocks.identity };
});

vi.mock('../../../src/audit/witness-chain.js', () => ({
  getWitnessChain: vi.fn(async () => ({ append: vi.fn() })),
}));

import { QEReasoningBank } from '../../../src/learning/qe-reasoning-bank.js';
import { createSQLitePatternStore } from '../../../src/learning/sqlite-persistence.js';
import type { QEPattern } from '../../../src/learning/qe-patterns.js';

const ACTIVE = 'active-space-id';
const v = Array.from({ length: 384 }, (_, i) => Math.sin(i));

/** The issue's reproduction: a bank whose RVF index is empty. */
function bankWith(sqliteStore: unknown, totalPatterns = 3) {
  const ingested: string[] = [];
  const bank = Object.create(QEReasoningBank.prototype) as QEReasoningBank;
  Object.assign(bank as unknown as Record<string, unknown>, {
    patternStore: {
      getStats: async () => ({ totalPatterns }),
      getAdapter: () => ({
        status: () => ({ totalVectors: 0 }),
        ingest: (vs: Array<{ id: string }>) => {
          ingested.push(...vs.map((x) => x.id));
          return { accepted: vs.length, rejected: 0 };
        },
      }),
    },
    getSqliteStore: () => sqliteStore,
  });
  const load = () => (bank as unknown as { loadPretrainedPatterns(): Promise<void> }).loadPretrainedPatterns();
  return { load, ingested };
}

/** Rows as in the issue; the fake ignores spaceId, like the issue's stub. */
const issueRows = [
  { patternId: 'active-space', embedding: v, spaceId: ACTIVE },
  { patternId: 'other-model-space', embedding: v, spaceId: 'some-other-embedding-space' },
  { patternId: 'unverified-null-space', embedding: v, spaceId: null },
];

describe('QEReasoningBank empty-index RVF backfill keeps to the active embedding space (#1188)', () => {
  beforeEach(() => { embeddingMocks.identity = null; });

  it('ingests the active-space row', async () => {
    embeddingMocks.identity = { spaceId: ACTIVE };
    const { load, ingested } = bankWith({ getRecentEmbeddings: () => issueRows });
    await load();
    expect(ingested).toContain('active-space');
  });

  it('skips the other-space row and the row with no recorded space', async () => {
    embeddingMocks.identity = { spaceId: ACTIVE };
    const { load, ingested } = bankWith({ getRecentEmbeddings: () => issueRows });
    await load();
    expect(ingested).toEqual(['active-space']);
  });

  it('ingests nothing and reads nothing when there is no active embedding space', async () => {
    const getRecentEmbeddings = vi.fn(() => issueRows);
    const { load, ingested } = bankWith({ getRecentEmbeddings });
    await load();
    expect(ingested).toEqual([]);
    expect(getRecentEmbeddings).not.toHaveBeenCalled();
  });

  it('asks SQLite for active-space rows only, under the configured cap', async () => {
    embeddingMocks.identity = { spaceId: ACTIVE };
    const getRecentEmbeddings = vi.fn(() => issueRows);
    const { load } = bankWith({ getRecentEmbeddings });
    await load();
    expect(getRecentEmbeddings).toHaveBeenCalledWith(1000, ACTIVE);
  });

  it('warns with the remedy when reconcile removes vectors from another or unrecorded space', async () => {
    embeddingMocks.identity = { spaceId: ACTIVE };
    const held = new Set(['active-space', 'unverified-null-space']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bank = Object.create(QEReasoningBank.prototype) as QEReasoningBank;
    Object.assign(bank as unknown as Record<string, unknown>, {
      patternStore: {
        getStats: async () => ({ totalPatterns: 3 }),
        getAdapter: () => ({
          status: () => ({ totalVectors: held.size }),
          has: (id: string) => held.has(id),
          delete: (ids: string[]) => { ids.forEach((id) => held.delete(id)); return ids.length; },
          ingest: vi.fn(),
        }),
      },
      getSqliteStore: () => ({
        getEmbeddingIdsInSpace: () => ['active-space'],
        getEmbeddingsByIds: () => [],
        getEmbeddingIdsOutsideSpace: () => ['other-model-space', 'unverified-null-space'],
      }),
    });
    try {
      await (bank as unknown as { loadPretrainedPatterns(): Promise<void> }).loadPretrainedPatterns();
      expect(held.has('unverified-null-space')).toBe(false);
      expect(bank.getLastVectorReconcile()).toMatchObject({ purgedOutsideSpace: 1, replaced: 0 });
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('aqe learning backfill-embeddings');
      expect(warned).toContain('"purgedOutsideSpace":1');
    } finally {
      warn.mockRestore();
    }
  });

  describe('against a real SQLite store', () => {
    let dir: string;
    const savedLimit = process.env.AQE_RVF_BACKFILL_LIMIT;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1188-')); });
    afterEach(() => {
      if (savedLimit === undefined) delete process.env.AQE_RVF_BACKFILL_LIMIT;
      else process.env.AQE_RVF_BACKFILL_LIMIT = savedLimit;
      rmSync(dir, { recursive: true, force: true });
    });

    function pattern(id: string): QEPattern {
      const at = new Date();
      return {
        id, patternType: 'test-template', qeDomain: 'test-generation', domain: 'test-generation',
        name: `Pattern ${id}`, description: 'fixture', confidence: 0.7, usageCount: 1, successRate: 1,
        qualityScore: 0.7, context: { tags: [] }, template: { type: 'code', content: 'noop', variables: [] },
        tier: 'short-term', createdAt: at, lastUsedAt: at, successfulUses: 0, reusable: false,
        reuseCount: 0, averageTokenSavings: 0,
      } as unknown as QEPattern;
    }

    it('still ingests an older active-space row when more than `limit` newer rows are foreign', async () => {
      const dbPath = join(dir, 'memory.db');
      new Database(dbPath).close();
      const store = createSQLitePatternStore({ dbPath, useUnified: false });
      await store.initialize();
      store.storePattern(pattern('active-old'), v, ACTIVE);
      for (let i = 0; i < 5; i++) store.storePattern(pattern(`foreign-${i}`), v, 'some-other-embedding-space');
      for (let i = 0; i < 5; i++) store.storePattern(pattern(`null-${i}`), v, ACTIVE);

      const raw = new Database(dbPath);
      raw.prepare("UPDATE qe_pattern_embeddings SET space_id = NULL WHERE pattern_id LIKE 'null-%'").run();
      raw.prepare("UPDATE qe_patterns SET last_used_at = '2020-01-01T00:00:00Z' WHERE id = 'active-old'").run();
      raw.prepare("UPDATE qe_patterns SET last_used_at = '2026-12-01T00:00:00Z' WHERE id <> 'active-old'").run();
      raw.close();

      process.env.AQE_RVF_BACKFILL_LIMIT = '3';
      embeddingMocks.identity = { spaceId: ACTIVE };
      const { load, ingested } = bankWith(store, 11);
      await load();

      expect(ingested).toEqual(['active-old']);
      expect(store.countEmbeddingsOutsideSpace(ACTIVE)).toBe(10);
      store.close();
    });
  });
});
