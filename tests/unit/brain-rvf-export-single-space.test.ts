/**
 * #1585: the HNSW index inside an exported brain .rvf must hold vectors from
 * one embedding space only. Rows from other spaces with the same dimension
 * would otherwise be compared with each other by any search of that index.
 * They stay in the kernel (and are restored by import); only the index
 * leaves them out, and the manifest says which space it holds and how many
 * vectors were left out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const active = vi.hoisted(() => ({ spaceId: null as string | null }));
vi.mock('../../src/learning/real-embeddings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/learning/real-embeddings.js')>()),
  getActiveEmbeddingSpaceIdentity: () => (active.spaceId ? { spaceId: active.spaceId } : null),
}));

import { exportBrainToRvf, importBrainFromRvf } from '../../src/integrations/ruvector/brain-rvf-exporter.js';
import { ensureTargetTables } from '../../src/integrations/ruvector/brain-shared.js';
import { isRvfNativeAvailable, openRvfStoreReadonly } from '../../src/integrations/ruvector/rvf-native-adapter.js';

const blob = (v: number[]) => Buffer.from(new Float32Array(v).buffer);
const directories: string[] = [];
afterEach(() => { active.spaceId = null; for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function seed(db: Database.Database, rows: Array<[string, number[], string | null]>): void {
  ensureTargetTables(db);
  for (const [id, vector, space] of rows) {
    db.prepare(`INSERT INTO qe_patterns(id, name, pattern_type, qe_domain, domain, confidence)
      VALUES (?, ?, 'test-template', 'test-generation', 'test-generation', 0.5)`).run(id, `Pattern ${id}`);
    db.prepare('INSERT INTO qe_pattern_embeddings(pattern_id, embedding, dimension, space_id) VALUES (?, ?, 2, ?)')
      .run(id, blob(vector), space);
  }
}

function indexed(path: string): string[] {
  const rvf = openRvfStoreReadonly(path);
  try {
    return ['a1', 'a2', 'a3', 'b1', 'b2', 'n1'].filter((id) => rvf.has(`pe:${id}`));
  } finally { rvf.close(); }
}

describe.skipIf(!isRvfNativeAvailable())('brain RVF export indexes one embedding space (#1585)', () => {
  const rows: Array<[string, number[], string | null]> = [
    ['a1', [1, 0], 'space-a'], ['a2', [0.9, 0.1], 'space-a'], ['a3', [0.8, 0.2], 'space-a'],
    ['b1', [0, 1], 'space-b'], ['b2', [0.1, 0.9], 'space-b'],
    ['n1', [0.5, 0.5], null],
  ];

  it('without a requested space, indexes the space with the most vectors and records the rest', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(db, rows);
      const outputPath = join(dir, 'brain.rvf');
      const manifest = exportBrainToRvf(db, { outputPath, dimension: 2 });

      expect(indexed(outputPath)).toEqual(['a1', 'a2', 'a3']);
      expect(manifest.stats.embeddingCount).toBe(3);
      expect(manifest.stats.embeddingSpaceId).toBe('space-a');
      expect(manifest.stats.embeddingsLeftOutOfIndex).toBe(3);
    } finally { db.close(); }
  });

  it('without a requested space, indexes the active embedding space when it has vectors', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(db, rows);
      active.spaceId = 'space-b';
      const outputPath = join(dir, 'brain.rvf');
      const manifest = exportBrainToRvf(db, { outputPath, dimension: 2 });

      expect(indexed(outputPath)).toEqual(['b1', 'b2']);
      expect(manifest.stats.embeddingSpaceId).toBe('space-b');
      expect(manifest.stats.embeddingsLeftOutOfIndex).toBe(4);
    } finally { db.close(); }
  });

  it('falls back to the space with the most vectors when the active space has none', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(db, rows);
      active.spaceId = 'space-unused';
      const outputPath = join(dir, 'brain.rvf');
      const manifest = exportBrainToRvf(db, { outputPath, dimension: 2 });

      expect(indexed(outputPath)).toEqual(['a1', 'a2', 'a3']);
      expect(manifest.stats.embeddingSpaceId).toBe('space-a');
    } finally { db.close(); }
  });

  it('indexes the requested space', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(db, rows);
      const outputPath = join(dir, 'brain.rvf');
      const manifest = exportBrainToRvf(db, { outputPath, dimension: 2, embeddingSpaceId: 'space-b' });

      expect(indexed(outputPath)).toEqual(['b1', 'b2']);
      expect(manifest.stats.embeddingSpaceId).toBe('space-b');
      expect(manifest.stats.embeddingsLeftOutOfIndex).toBe(4);
    } finally { db.close(); }
  });

  it('a single-space store is indexed whole and reports nothing left out', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(db, rows.filter(([, , space]) => space === 'space-a'));
      const outputPath = join(dir, 'brain.rvf');
      const manifest = exportBrainToRvf(db, { outputPath, dimension: 2 });

      expect(indexed(outputPath)).toEqual(['a1', 'a2', 'a3']);
      expect(manifest.stats.embeddingSpaceId).toBe('space-a');
      expect(manifest.stats.embeddingsLeftOutOfIndex ?? 0).toBe(0);
    } finally { db.close(); }
  });

  it('vectors left out of the index are still restored by import from the kernel', () => {
    const source = new Database(':memory:');
    const target = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1585-export-')); directories.push(dir);
    try {
      seed(source, rows);
      ensureTargetTables(target);
      const outputPath = join(dir, 'brain.rvf');
      exportBrainToRvf(source, { outputPath, dimension: 2 });
      importBrainFromRvf(target, outputPath, { mergeStrategy: 'latest-wins' });
      expect((target.prepare('SELECT pattern_id FROM qe_pattern_embeddings ORDER BY pattern_id').all() as Array<{ pattern_id: string }>)
        .map((r) => r.pattern_id)).toEqual(['a1', 'a2', 'a3', 'b1', 'b2', 'n1']);
    } finally { source.close(); target.close(); }
  });
});
