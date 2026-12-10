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
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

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

  it('waits for another process that holds the write lock, then writes and queues (#1188 review)', async () => {
    mocks.vector = new Array(384).fill(0.1);
    await ensurePatternEmbedding(db as never, 'p1', 'Pattern p1', 'fixture', []);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    const dbPath = join(dir, 'memory.db');

    // A second process takes the write lock, holds it ~1s, then commits.
    const sqlitePath = createRequire(import.meta.url).resolve('better-sqlite3');
    const holder = spawn(process.execPath, ['-e', `
      const D = require(${JSON.stringify(sqlitePath)});
      const d = new D(${JSON.stringify(dbPath)});
      d.pragma('busy_timeout = 5000');
      d.exec('BEGIN IMMEDIATE');
      d.exec("UPDATE qe_patterns SET description = 'touched by holder' WHERE id = 'p1'");
      process.stdout.write('locked\\n');
      const t = Date.now(); while (Date.now() - t < 1000) {}
      d.exec('COMMIT'); d.close();`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise<number | null>((resolve) => holder.on('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('locked')) resolve(); });
      holder.on('exit', () => reject(new Error('holder exited before locking')));
    });

    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    try {
      mocks.vector = new Array(384).fill(0.3);
      await ensurePatternEmbedding(db as never, 'p1', 'Pattern p1', 'changed under contention', []);
      expect(debug).not.toHaveBeenCalled();
    } finally {
      debug.mockRestore();
    }
    expect(await exited).toBe(0);

    const row = db.prepare('SELECT embedding FROM qe_pattern_embeddings WHERE pattern_id = ?').get('p1') as { embedding: Buffer };
    expect(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, 384)[0]).toBeCloseTo(0.3);
    expect(queued()).toEqual(['p1']);
  }, 15_000);
});
