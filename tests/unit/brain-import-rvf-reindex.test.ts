/**
 * #1585: a brain import that replaces or removes a pattern vector in
 * qe_pattern_embeddings must queue the pattern id for RVF re-index. The
 * local patterns.rvf index otherwise keeps the old vector under that id,
 * because reconcile only adds ids the index is missing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportBrain, importBrain } from '../../src/integrations/ruvector/brain-exporter.js';
import { ensureTargetTables, mergeGenericRow } from '../../src/integrations/ruvector/brain-shared.js';
import { RVF_REINDEX_QUEUE_TABLE } from '../../src/learning/rvf-reindex-queue.js';

const blob = (v: number[]) => Buffer.from(new Float32Array(v).buffer);
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function queued(db: Database.Database): string[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RVF_REINDEX_QUEUE_TABLE);
  if (!exists) return [];
  return (db.prepare(`SELECT pattern_id FROM ${RVF_REINDEX_QUEUE_TABLE} ORDER BY pattern_id`).all() as Array<{ pattern_id: string }>)
    .map((r) => r.pattern_id);
}

function seedPattern(db: Database.Database, id: string, confidence: number, description: string): void {
  db.prepare(`INSERT INTO qe_patterns(id, name, pattern_type, qe_domain, domain, description, confidence, updated_at)
    VALUES (?, 'Shared', 'test-template', 'test-generation', 'test-generation', ?, ?, '2026-01-01')`).run(id, description, confidence);
}

describe('brain import queues replaced vectors for RVF re-index (#1585)', () => {
  it('queues the id when the incoming pattern wins and its vector replaces the local one', () => {
    const source = new Database(':memory:');
    const target = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-import-')); directories.push(dir);
    try {
      for (const db of [source, target]) ensureTargetTables(db);
      seedPattern(source, 'p1', 0.9, 'same');
      seedPattern(target, 'p1', 0.4, 'same');
      source.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([0, 1]), 's1');
      target.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([1, 0]), 's1');
      const outputPath = join(dir, 'export');
      exportBrain(source, { outputPath, includeVectors: true });

      importBrain(target, outputPath, { mergeStrategy: 'highest-confidence' });

      expect(target.prepare('SELECT embedding FROM qe_pattern_embeddings WHERE pattern_id = ?').get('p1'))
        .toEqual({ embedding: blob([0, 1]) });
      expect(queued(target)).toEqual(['p1']);
    } finally { source.close(); target.close(); }
  });

  it('does not queue when the local pattern wins and its vector is kept', () => {
    const source = new Database(':memory:');
    const target = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-import-')); directories.push(dir);
    try {
      for (const db of [source, target]) ensureTargetTables(db);
      seedPattern(source, 'p1', 0.2, 'same');
      seedPattern(target, 'p1', 0.8, 'same');
      source.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([0, 1]), 's1');
      target.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([1, 0]), 's1');
      const outputPath = join(dir, 'export');
      exportBrain(source, { outputPath, includeVectors: true });

      importBrain(target, outputPath, { mergeStrategy: 'highest-confidence' });

      expect(target.prepare('SELECT embedding FROM qe_pattern_embeddings WHERE pattern_id = ?').get('p1'))
        .toEqual({ embedding: blob([1, 0]) });
      expect(queued(target)).toEqual([]);
    } finally { source.close(); target.close(); }
  });

  it('queues the id when changed content deletes the local vector', () => {
    const db = new Database(':memory:');
    try {
      ensureTargetTables(db);
      seedPattern(db, 'target', 0.4, 'old content');
      db.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('target', blob([1, 0]), 's1');
      const incoming = { id: 'source', name: 'Shared', pattern_type: 'test-template', qe_domain: 'test-generation',
        description: 'new content', confidence: 0.9 };

      mergeGenericRow(db, 'qe_patterns', incoming, 'id', 'highest-confidence', undefined, 'confidence', new Map(), new Map());

      expect(db.prepare('SELECT COUNT(*) AS n FROM qe_pattern_embeddings').get()).toEqual({ n: 0 });
      expect(queued(db)).toEqual(['target']);
    } finally { db.close(); }
  });

  it('queues the id when an embedding row is replaced outside a pattern merge (generic strategy)', () => {
    const db = new Database(':memory:');
    try {
      ensureTargetTables(db);
      seedPattern(db, 'p1', 0.4, 'same');
      db.prepare("INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id, created_at) VALUES (?, ?, 2, ?, '2026-01-01')")
        .run('p1', blob([1, 0]), 's1');
      const row = { pattern_id: 'p1', embedding: blob([0, 1]), dimension: 2, space_id: 's1', created_at: '2026-06-01' };

      mergeGenericRow(db, 'qe_pattern_embeddings', row, 'pattern_id', 'latest-wins', 'created_at');

      expect(db.prepare('SELECT embedding FROM qe_pattern_embeddings').get()).toEqual({ embedding: blob([0, 1]) });
      expect(queued(db)).toEqual(['p1']);
    } finally { db.close(); }
  });

  it('a dry run queues nothing', () => {
    const source = new Database(':memory:');
    const target = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-import-')); directories.push(dir);
    try {
      for (const db of [source, target]) ensureTargetTables(db);
      seedPattern(source, 'p1', 0.9, 'same');
      seedPattern(target, 'p1', 0.4, 'same');
      source.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([0, 1]), 's1');
      target.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
        .run('p1', blob([1, 0]), 's1');
      const outputPath = join(dir, 'export');
      exportBrain(source, { outputPath, includeVectors: true });

      importBrain(target, outputPath, { mergeStrategy: 'highest-confidence', dryRun: true });

      expect(queued(target)).toEqual([]);
    } finally { source.close(); target.close(); }
  });
});
