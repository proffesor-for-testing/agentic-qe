/**
 * #1585: any writer that rewrites or removes a stored pattern vector must
 * queue the id for RVF re-index, including writers that do not know about
 * the queue (an older release after a downgrade, the dual writer, the RVF
 * migration adapter). The queue schema installs triggers on
 * qe_pattern_embeddings so the database itself records those rewrites.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RVF_REINDEX_QUEUE_TABLE, ensureRvfReindexQueueSchema } from '../../../src/learning/rvf-reindex-queue.js';

const blob = (v: number[]) => Buffer.from(new Float32Array(v).buffer);

function createEmbeddingsTable(db: Database.Database): void {
  db.exec(`CREATE TABLE qe_pattern_embeddings (
    pattern_id TEXT PRIMARY KEY,
    embedding BLOB NOT NULL,
    dimension INTEGER NOT NULL,
    model TEXT DEFAULT 'all-MiniLM-L6-v2',
    space_id TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )`);
}

describe('RVF re-index queue triggers (#1585)', () => {
  let dir: string;
  let db: Database.Database;
  const queued = () => (db.prepare(`SELECT pattern_id FROM ${RVF_REINDEX_QUEUE_TABLE} ORDER BY pattern_id`).all() as Array<{ pattern_id: string }>)
    .map((r) => r.pattern_id);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1585-triggers-'));
    db = new Database(join(dir, 'memory.db'));
    createEmbeddingsTable(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not queue a first vector for an id', () => {
    ensureRvfReindexQueueSchema(db);
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    expect(queued()).toEqual([]);
  });

  it('queues a vector replaced by a writer that does not call enqueue (older release backfill)', () => {
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);
    expect(queued()).toEqual([]);

    // What an older release's backfill-embeddings does: INSERT OR REPLACE, no queue.
    db.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES (?, ?, 2, 'transformer-backfill', ?)`).run('p1', blob([0, 1]), 's1');
    expect(queued()).toEqual(['p1']);
  });

  it('does not queue a rewrite with identical bytes (re-storing a pattern), and still queues a changed vector', () => {
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);

    // SQLitePatternStore.insertEmbedding is INSERT OR REPLACE.
    db.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id)
      VALUES (?, ?, 2, ?)`).run('p1', blob([1, 0]), 's1');
    db.prepare('INSERT OR IGNORE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    db.prepare(`INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)
      ON CONFLICT(pattern_id) DO NOTHING`).run('p1', blob([1, 0]), 's1');
    expect(queued()).toEqual([]);

    db.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id)
      VALUES (?, ?, 2, ?)`).run('p1', blob([0, 1]), 's1');
    expect(queued()).toEqual(['p1']);
  });

  it('replaces the first replace-trigger body (queued any existing id) without seeding again', () => {
    db.prepare(`INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES (?, ?, 2, 'transformer-backfill', 's1')`).run('p1', blob([1, 0]));
    // The schema 489e963b installed: the queue and the unconditional replace trigger.
    db.exec(`CREATE TABLE ${RVF_REINDEX_QUEUE_TABLE} (pattern_id TEXT PRIMARY KEY, queued_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db.exec(`CREATE TRIGGER qe_rvf_reindex_on_replace BEFORE INSERT ON qe_pattern_embeddings
      WHEN EXISTS (SELECT 1 FROM qe_pattern_embeddings WHERE pattern_id = NEW.pattern_id)
      BEGIN INSERT INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id) SELECT NEW.pattern_id
        WHERE NOT EXISTS (SELECT 1 FROM ${RVF_REINDEX_QUEUE_TABLE} WHERE pattern_id = NEW.pattern_id); END`);

    ensureRvfReindexQueueSchema(db);

    const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string }>)
      .map((t) => t.name);
    expect(triggers).not.toContain('qe_rvf_reindex_on_replace');
    expect(triggers).toContain('qe_rvf_reindex_on_replace_v2');
    expect(queued()).toEqual([]);
    db.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES (?, ?, 2, 'transformer-backfill', ?)`).run('p1', blob([1, 0]), 's1');
    expect(queued()).toEqual([]);
  });

  it('queues an UPDATE of the vector, but not a metadata-only UPDATE', () => {
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p2', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);

    db.prepare("UPDATE qe_pattern_embeddings SET model = 'relabelled' WHERE pattern_id = 'p2'").run();
    db.prepare('UPDATE qe_pattern_embeddings SET embedding = embedding WHERE pattern_id = ?').run('p2');
    expect(queued()).toEqual([]);

    db.prepare('UPDATE qe_pattern_embeddings SET embedding = ? WHERE pattern_id = ?').run(blob([0, 1]), 'p1');
    expect(queued()).toEqual(['p1']);
  });

  it('queues a deleted vector so the index drops it', () => {
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);
    db.prepare('DELETE FROM qe_pattern_embeddings WHERE pattern_id = ?').run('p1');
    expect(queued()).toEqual(['p1']);
  });

  it('a second rewrite of an id already queued does not fail, whatever the conflict clause', () => {
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);
    db.prepare('UPDATE qe_pattern_embeddings SET embedding = ? WHERE pattern_id = ?').run(blob([0, 1]), 'p1');
    expect(() => db.prepare('UPDATE OR ABORT qe_pattern_embeddings SET embedding = ? WHERE pattern_id = ?').run(blob([1, 1]), 'p1'))
      .not.toThrow();
    expect(() => db.prepare(`INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id)
      VALUES (?, ?, 2, ?)`).run('p1', blob([0.5, 0.5]), 's1')).not.toThrow();
    expect(queued()).toEqual(['p1']);
  });

  it('a store from the release that added the queue (table, no triggers) queues its backfilled rows once', () => {
    // State left by #1583: the queue exists and was drained, then a downgraded
    // release re-embedded p1 (model tag 'transformer-backfill') without queueing.
    db.exec(`CREATE TABLE ${RVF_REINDEX_QUEUE_TABLE} (pattern_id TEXT PRIMARY KEY, queued_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db.prepare(`INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES (?, ?, 2, 'transformer-backfill', 's1')`).run('p1', blob([0, 1]));
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p2', blob([1, 0]), 's1');

    ensureRvfReindexQueueSchema(db);
    expect(queued()).toEqual(['p1']);

    db.prepare(`DELETE FROM ${RVF_REINDEX_QUEUE_TABLE}`).run();
    ensureRvfReindexQueueSchema(db);
    expect(queued()).toEqual([]);
  });

  it('installs the triggers once qe_pattern_embeddings exists, even if the queue came first', () => {
    db.exec('DROP TABLE qe_pattern_embeddings');
    ensureRvfReindexQueueSchema(db);
    createEmbeddingsTable(db);
    db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run('p1', blob([1, 0]), 's1');
    ensureRvfReindexQueueSchema(db);
    db.prepare('UPDATE qe_pattern_embeddings SET embedding = ? WHERE pattern_id = ?').run(blob([0, 1]), 'p1');
    expect(queued()).toEqual(['p1']);
  });
});
