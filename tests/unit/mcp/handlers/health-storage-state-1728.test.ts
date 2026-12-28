/**
 * #1728: aqe_health storage fields on a fresh process.
 *
 * Each reader must report the real value from state that is already open, or
 * null plus a reason, and never start the RVF dual-writer or open/create a
 * store. brain.rvf is only read read-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QE_PATTERNS_SCHEMA } from '../../../../src/kernel/unified-memory-schemas.js';
import type { QEKernel } from '../../../../src/kernel/interfaces.js';

const h = vi.hoisted(() => ({
  openDb: null as unknown,
  writer: null as unknown,
  initState: 'not-initialized' as string,
  rvfPath: '',
  getSharedRvfDualWriter: vi.fn(),
}));

vi.mock('../../../../src/kernel/unified-memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/kernel/unified-memory.js')>()),
  getOpenUnifiedMemoryDatabase: () => h.openDb,
}));

vi.mock('../../../../src/integrations/ruvector/shared-rvf-dual-writer.js', () => ({
  getSharedRvfDualWriterSync: () => h.writer,
  getSharedRvfDualWriterInitState: () => h.initState,
  resolveBrainRvfPath: () => h.rvfPath,
  getSharedRvfDualWriter: h.getSharedRvfDualWriter,
}));

const { readHnswHealth, readPatternHealth, readRvfHealth, readStorageHealth } = await import(
  '../../../../src/mcp/handlers/health-storage-state.js'
);
const { isRvfNativeAvailable } = await import('../../../../src/integrations/ruvector/rvf-native-adapter.js');

function kernelWith(memory: object, hnswEnabled = true): QEKernel {
  return { memory, getConfig: () => ({ hnswEnabled }) } as unknown as QEKernel;
}

function patternDb(patterns: number, withEmbeddings: number): Database.Database {
  const db = new Database(':memory:');
  db.exec(QE_PATTERNS_SCHEMA);
  const insert = db.prepare(
    "INSERT INTO qe_patterns (id, pattern_type, qe_domain, domain, name) VALUES (?, 'test-template', 'test-generation', 'test-generation', ?)",
  );
  const embed = db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension) VALUES (?, ?, 4)');
  const vec = Buffer.from(new Float32Array(4).buffer);
  db.transaction(() => {
    for (let i = 0; i < patterns; i++) {
      insert.run(`p-${i}`, `pattern ${i}`);
      if (i < withEmbeddings) embed.run(`p-${i}`, vec);
    }
  })();
  return db;
}

let dir: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aqe-health-1728-'));
  h.openDb = null;
  h.writer = null;
  h.initState = 'not-initialized';
  h.rvfPath = join(dir, 'brain.rvf');
  h.getSharedRvfDualWriter.mockReset();
  delete process.env.AQE_RVF_MODE;
  delete process.env.AQE_MEMORY_BACKEND;
  delete process.env.AQE_V3_HNSW_ENABLED;
});

afterEach(() => {
  (h.openDb as Database.Database | null)?.close();
  process.env = { ...savedEnv };
  rmSync(dir, { recursive: true, force: true });
});

describe('readHnswHealth (#1728)', () => {
  it('reports the unified-memory vector count and the kernel HNSW setting, without the env flag', async () => {
    const getVectorStats = vi.fn(async () => ({ vectorCount: 145, indexSize: 0 }));
    const result = await readHnswHealth(kernelWith({ getVectorStats }));
    expect(result).toEqual({ hnsw: { enabled: true, vectorCount: 145 } });
    expect(getVectorStats).toHaveBeenCalledOnce();
  });

  it('follows the kernel config when HNSW is off', async () => {
    const result = await readHnswHealth(kernelWith({ getVectorStats: async () => ({ vectorCount: 3 }) }, false));
    expect(result.hnsw).toEqual({ enabled: false, vectorCount: 3 });
  });

  it('reports null with a reason, not 0, for a backend without a vector table', async () => {
    const result = await readHnswHealth(kernelWith({ count: async () => 0 }));
    expect(result.hnsw).toEqual({ enabled: true, vectorCount: null });
    expect(result.reason).toMatch(/no vector table/);
  });

  it('reports null with a reason when unified memory is not initialized', async () => {
    const result = await readHnswHealth(kernelWith({ getVectorStats: async () => null }));
    expect(result.hnsw.vectorCount).toBeNull();
    expect(result.reason).toMatch(/not initialized/);
  });

  it('reports null with the error when the count fails', async () => {
    const result = await readHnswHealth(kernelWith({ getVectorStats: async () => { throw new Error('SQLITE_BUSY'); } }));
    expect(result.hnsw.vectorCount).toBeNull();
    expect(result.reason).toContain('SQLITE_BUSY');
  });

  it('reports null with a reason when the fleet is not initialized', async () => {
    const result = await readHnswHealth(null);
    expect(result.hnsw).toEqual({ enabled: false, vectorCount: null });
    expect(result.reason).toMatch(/fleet is not initialized/);
  });
});

describe('readPatternHealth (#1728)', () => {
  it('counts every stored pattern, past the old 1000-row KV search cap', async () => {
    h.openDb = patternDb(1200, 1195);
    const { coverage } = await readPatternHealth();
    expect(coverage?.total).toBe(1200);
    expect(coverage?.withoutEmbeddings).toBe(5);
    expect(coverage?.sampleGhostIds).toHaveLength(5);
  });

  it('reports null with a reason, and opens nothing, when memory.db is not open', async () => {
    const result = await readPatternHealth();
    expect(result.coverage).toBeNull();
    expect(result.reason).toMatch(/not open in this process/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('reports null with the error when the pattern tables are missing', async () => {
    h.openDb = new Database(':memory:');
    const result = await readPatternHealth();
    expect(result.coverage).toBeNull();
    expect(result.reason).toMatch(/qe_patterns/);
  });
});

describe('readRvfHealth (#1728)', () => {
  it('reports the deliberate sqlite-only opt-out explicitly', async () => {
    process.env.AQE_RVF_MODE = 'sqlite-only';
    const { rvf } = await readRvfHealth();
    expect(rvf).toMatchObject({ mode: 'sqlite-only', initialized: false, vectorCount: null });
    expect(rvf.reason).toMatch(/AQE_RVF_MODE=sqlite-only/);
  });

  it('reports database-free mode explicitly', async () => {
    process.env.AQE_MEMORY_BACKEND = 'memory';
    const { rvf } = await readRvfHealth();
    expect(rvf).toMatchObject({ mode: 'disabled', initialized: false, vectorCount: null });
  });

  it('reports a running writer live', async () => {
    h.writer = {
      status: () => ({ mode: 'dual-write', rvf: { totalVectors: 293 } }),
      getDivergenceReport: () => ({ divergences: 0 }),
    };
    const { rvf, reason } = await readRvfHealth();
    expect(rvf).toEqual({ mode: 'dual-write', initialized: true, vectorCount: 293, divergences: 0, promotionSafe: true });
    expect(reason).toBeUndefined();
  });

  it('reports null, not 0, when the running writer has no open brain.rvf', async () => {
    h.writer = {
      status: () => ({ mode: 'dual-write', rvf: null }),
      getDivergenceReport: () => ({ divergences: 1 }),
    };
    const { rvf, reason } = await readRvfHealth();
    expect(rvf).toMatchObject({ initialized: true, vectorCount: null, divergences: 1, promotionSafe: false });
    expect(reason).toMatch(/without an open brain.rvf/);
  });

  it('reports a writer that tried and degraded as sqlite-only', async () => {
    h.initState = 'unavailable';
    const { rvf } = await readRvfHealth();
    expect(rvf).toMatchObject({ mode: 'sqlite-only', initialized: true, vectorCount: null });
  });

  it('never starts the dual-writer itself', async () => {
    await readRvfHealth();
    expect(h.getSharedRvfDualWriter).not.toHaveBeenCalled();
  });

  describe.skipIf(!isRvfNativeAvailable())('with the native binding', () => {
    it('reports 0 for an absent brain.rvf and does not create it', async () => {
      const { rvf } = await readRvfHealth();
      expect(rvf).toMatchObject({ mode: 'not-initialized', initialized: false, vectorCount: 0, divergences: null, promotionSafe: null });
      expect(existsSync(h.rvfPath)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    });

    it('reads the vector count of an existing brain.rvf read-only, before the writer starts', async () => {
      const { createRvfStore } = await import('../../../../src/integrations/ruvector/rvf-native-adapter.js');
      const seed = createRvfStore(h.rvfPath, 4);
      seed.ingest(Array.from({ length: 7 }, (_, i) => ({ id: `v-${i}`, vector: [i + 1, 1, 1, 1] })));
      seed.close();
      const before = { files: readdirSync(dir).sort(), mtime: statSync(h.rvfPath).mtimeMs };

      const { rvf } = await readRvfHealth();

      expect(rvf).toMatchObject({ mode: 'not-initialized', initialized: false, vectorCount: 7 });
      expect(readdirSync(dir).sort()).toEqual(before.files);
      expect(statSync(h.rvfPath).mtimeMs).toBe(before.mtime);
    });

    it('reports null with the error for an unreadable brain.rvf, and leaves it alone', async () => {
      writeFileSync(h.rvfPath, 'not an rvf file');
      const { rvf, reason } = await readRvfHealth();
      expect(rvf.vectorCount).toBeNull();
      expect(reason).toMatch(/could not be read read-only/);
      expect(readdirSync(dir)).toEqual(['brain.rvf']);
    });
  });
});

describe('readStorageHealth (#1728)', () => {
  it('uses one pattern count for loadedPatterns and ghostPatterns', async () => {
    h.openDb = patternDb(293, 293);
    process.env.AQE_RVF_MODE = 'sqlite-only';
    const health = await readStorageHealth(kernelWith({ getVectorStats: async () => ({ vectorCount: 145 }) }));
    expect(health.loadedPatterns).toBe(293);
    expect(health.ghostPatterns?.total).toBe(293);
    expect(health.hnsw).toEqual({ enabled: true, vectorCount: 145 });
    expect(health.unknown).toEqual({ 'rvf.vectorCount': 'turned off by AQE_RVF_MODE=sqlite-only' });
  });

  it('explains every null field and invents no counts', async () => {
    process.env.AQE_MEMORY_BACKEND = 'memory';
    const health = await readStorageHealth(kernelWith({ count: async () => 0 }));
    expect(health.hnsw.vectorCount).toBeNull();
    expect(health.loadedPatterns).toBeNull();
    expect(health.ghostPatterns).toBeNull();
    expect(Object.keys(health.unknown ?? {}).sort()).toEqual(
      ['ghostPatterns', 'hnsw.vectorCount', 'loadedPatterns', 'rvf.vectorCount'],
    );
  });
});
