/**
 * #1703: with the RVF pattern store not in use (flag off, AQE_RVF_MODE=
 * sqlite-only or AQE_MEMORY_BACKEND=memory) RealQEReasoningBank writes no
 * vectors to RVF (#1690), so the migration tools must say RVF is not
 * applicable instead of reporting every SQLite vector as missing in RVF, and
 * must never change the stage, even with force.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import { RvfMigrationCoordinator } from '../../../src/persistence/rvf-migration-coordinator.js';
import {
  getRvfPatternStoreDisabledReason,
  isRvfPatternStoreInUse,
} from '../../../src/integrations/ruvector/rvf-pattern-store-mode.js';
import {
  resetRuVectorFeatureFlags,
  setRuVectorFeatureFlags,
} from '../../../src/integrations/ruvector/feature-flags.js';

vi.mock('../../../src/learning/real-embeddings.js', () => ({
  getActiveEmbeddingSpaceIdentity: () => ({ spaceId: 'space-1703' }),
}));

const ENV_KEYS = ['AQE_RVF_MODE', 'AQE_MEMORY_BACKEND'] as const;

/** SQLite with two pattern vectors and an RVF store that has none of them. */
function sqliteWithVectorsAndEmptyRvf(): { db: DatabaseType; rvf: Record<string, unknown> } {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE qe_pattern_embeddings (
    pattern_id TEXT PRIMARY KEY, embedding BLOB NOT NULL, dimension INTEGER NOT NULL,
    model TEXT, space_id TEXT, created_at TEXT)`);
  const insert = db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension, space_id) VALUES (?, ?, ?, ?)');
  for (const id of ['seed-a', 'seed-b']) {
    const vec = new Float32Array(384).fill(id === 'seed-a' ? 0.1 : 0.2);
    insert.run(id, Buffer.from(vec.buffer), 384, 'space-1703');
  }
  const rvf = {
    ingest: vi.fn(),
    search: vi.fn(() => []),
    delete: vi.fn(),
    status: vi.fn(() => ({ totalVectors: 0, totalSegments: 0, fileSizeBytes: 0, epoch: 0, witnessValid: true, witnessEntries: 0, deadSpaceRatio: 0 })),
    close: vi.fn(),
  };
  return { db, rvf };
}

function coordinatorAtStage2(): RvfMigrationCoordinator {
  const { db, rvf } = sqliteWithVectorsAndEmptyRvf();
  const coord = new RvfMigrationCoordinator({ stage: 2 });
  coord.attachSqliteDb(db);
  coord.attachRvfStore(rvf);
  return coord;
}

describe('RVF pattern store mode (#1703)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    resetRuVectorFeatureFlags();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetRuVectorFeatureFlags();
  });

  describe('getRvfPatternStoreDisabledReason', () => {
    it('is null (RVF in use) with the default flags and no overrides', () => {
      expect(getRvfPatternStoreDisabledReason()).toBeNull();
      expect(isRvfPatternStoreInUse()).toBe(true);
    });

    it('names the disabled RVF pattern store flag', () => {
      setRuVectorFeatureFlags({ useRVFPatternStore: false });
      expect(getRvfPatternStoreDisabledReason()).toMatch(/RVF pattern store is disabled.*RUVECTOR_USE_RVF_PATTERN_STORE=false/);
      expect(isRvfPatternStoreInUse()).toBe(false);
    });

    it('names AQE_RVF_MODE=sqlite-only', () => {
      process.env.AQE_RVF_MODE = 'sqlite-only';
      expect(getRvfPatternStoreDisabledReason()).toMatch(/^AQE_RVF_MODE=sqlite-only/);
    });

    it('names the in-memory backend', () => {
      process.env.AQE_MEMORY_BACKEND = 'memory';
      expect(getRvfPatternStoreDisabledReason()).toMatch(/^AQE_MEMORY_BACKEND=memory/);
    });

    it('treats other AQE_RVF_MODE / backend values as RVF in use', () => {
      process.env.AQE_RVF_MODE = 'dual';
      process.env.AQE_MEMORY_BACKEND = 'sqlite';
      expect(getRvfPatternStoreDisabledReason()).toBeNull();
    });
  });

  describe('RvfMigrationCoordinator while RVF is not in use', () => {
    beforeEach(() => setRuVectorFeatureFlags({ useRVFPatternStore: false }));

    it('migration_check reports not-applicable with the reason, not missing-in-rvf divergences', () => {
      const coord = coordinatorAtStage2();

      const result = coord.runConsistencyCheck();

      expect(result).toMatchObject({ status: 'not-applicable', rvfInUse: false });
      expect((result as { reason: string }).reason).toMatch(/RVF pattern store is disabled/);
      expect(result).not.toHaveProperty('divergences');
    });

    it('does not count a not-applicable check toward the stage gate', () => {
      const coord = coordinatorAtStage2();
      coord.runConsistencyCheck();
      coord.runConsistencyCheck();

      const status = coord.getStatus();

      expect(status.consistencyHistory.totalChecks).toBe(0);
      expect(status.consistencyHistory.rollingDivergenceRate).toBe(0);
    });

    it('migration_status reports not-applicable and a gate with no checks', () => {
      const status = coordinatorAtStage2().getStatus();

      expect(status.status).toBe('not-applicable');
      expect(status.rvfInUse).toBe(false);
      expect(status.reason).toMatch(/RVF pattern store is disabled/);
      expect(status.gateEvaluation).toMatchObject({ canPromote: false, currentStage: 2, targetStage: 3, checks: [] });
      expect(status.gateEvaluation.summary).toMatch(/^Not applicable/);
      expect(status.engineStatus.sqliteVectorCount).toBe(2);
    });

    it.each([[false], [true]])('migration_promote (force=%s) never changes the stage', (force) => {
      const coord = coordinatorAtStage2();

      const result = coord.promote(force);

      expect(result).toMatchObject({ promoted: false, previousStage: 2, newStage: 2, status: 'not-applicable', rvfInUse: false });
      expect(result.result.summary).toMatch(/^Not applicable/);
      expect(coord.getStatus().stage).toBe(2);
    });

    it.each([
      ['AQE_RVF_MODE', 'sqlite-only'],
      ['AQE_MEMORY_BACKEND', 'memory'],
    ])('%s=%s is not applicable too', (key, value) => {
      setRuVectorFeatureFlags({ useRVFPatternStore: true });
      process.env[key] = value;

      expect(coordinatorAtStage2().runConsistencyCheck()).toMatchObject({ status: 'not-applicable', reason: expect.stringContaining(`${key}=${value}`) });
    });
  });

  describe('RvfMigrationCoordinator while RVF is in use (unchanged)', () => {
    it('still compares SQLite with RVF and reports real divergences', () => {
      const coord = coordinatorAtStage2();

      const result = coord.runConsistencyCheck();

      expect(result).not.toHaveProperty('status');
      expect(result).toMatchObject({ samplesChecked: 2, divergences: 2, divergenceRate: 1 });
      expect(coord.getStatus().status).toBeUndefined();
      expect(coord.getStatus().consistencyHistory.totalChecks).toBe(1);
    });

    it('a forced promotion still bypasses a failing gate', () => {
      const coord = coordinatorAtStage2();
      coord.runConsistencyCheck();

      const result = coord.promote(true);

      expect(result).toMatchObject({ promoted: true, previousStage: 2, newStage: 3 });
      expect(result).not.toHaveProperty('status');
    });
  });
});
