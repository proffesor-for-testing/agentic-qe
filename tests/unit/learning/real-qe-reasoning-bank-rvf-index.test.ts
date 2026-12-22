/**
 * Issue #1690: RealQEReasoningBank wrote pattern vectors (including the two
 * built-in seed patterns stored on a fresh project) to SQLite only, never to
 * the RVF index (patterns.rvf). migration_check then reported 100%
 * 'missing-in-rvf' divergence on every fresh project, and restarts never
 * repaired it.
 *
 * The bank must dual-write each stored vector to the RVF index after SQLite,
 * reconcile vectors the index lacks at start (repairing existing projects),
 * never duplicate a vector, never delete from the index, and leave RVF alone
 * when it is off, unavailable, or the bank uses a private database.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DIM = 384;
const SPACE_ID = 'test-space-1690';

const mocks = vi.hoisted(() => {
  const vectors = new Map<string, Float32Array>();
  const adapter = {
    ingest: vi.fn((entries: Array<{ id: string; vector: Float32Array | number[] }>) => {
      for (const e of entries) vectors.set(e.id, Float32Array.from(e.vector));
      return { accepted: entries.length, rejected: 0 };
    }),
    has: vi.fn((id: string) => vectors.has(id)),
    delete: vi.fn(),
    search: vi.fn(() => []),
    status: vi.fn(() => ({ totalVectors: vectors.size })),
  };
  return {
    vectors,
    adapter,
    getSharedRvfAdapter: vi.fn((): unknown => adapter),
    rvfPatternStoreEnabled: true,
    dbPath: '',
  };
});

function testVector(text: string): number[] {
  const v = new Array(DIM).fill(0);
  for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % DIM] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

vi.mock('../../../src/learning/real-embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/learning/real-embeddings.js')>();
  return {
    ...actual,
    computeRealEmbedding: vi.fn(async (text: string) => testVector(text)),
    getActiveEmbeddingSpaceIdentity: () => ({ spaceId: SPACE_ID }) as never,
  };
});

vi.mock('../../../src/integrations/ruvector/shared-rvf-adapter.js', () => ({
  getSharedRvfAdapter: mocks.getSharedRvfAdapter,
}));

vi.mock('../../../src/integrations/ruvector/feature-flags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/integrations/ruvector/feature-flags.js')>();
  return { ...actual, isRVFPatternStoreEnabled: () => mocks.rvfPatternStoreEnabled };
});

// The bank under test is configured as the project's unified store (the
// default), but its SQLite file is a private temp database so the test never
// opens a real project memory.db.
vi.mock('../../../src/learning/sqlite-persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/learning/sqlite-persistence.js')>();
  return {
    ...actual,
    createSQLitePatternStore: (config?: object) =>
      actual.createSQLitePatternStore({ ...config, dbPath: mocks.dbPath, useUnified: false }),
  };
});

import { RealQEReasoningBank } from '../../../src/learning/real-qe-reasoning-bank.js';

const PATTERN = {
  patternType: 'test-template' as const,
  name: 'Retry flaky network calls',
  description: 'Wrap flaky network calls in bounded retry with jitter',
  template: { type: 'prompt' as const, content: 'retry', variables: [] },
  context: { tags: ['flaky', 'network'] },
};

const SEED_NAMES = ['AAA Unit Test', 'Risk-Based Coverage'];

describe('RealQEReasoningBank RVF index (#1690)', () => {
  let dir: string;
  let bank: RealQEReasoningBank | undefined;
  const savedEnv = { mode: process.env.AQE_RVF_MODE, backend: process.env.AQE_MEMORY_BACKEND };

  const sqliteStore = (b: RealQEReasoningBank) =>
    (b as unknown as {
      sqliteStore: {
        getPatterns(o: { limit: number }): Array<{ id: string; name: string }>;
        getAllEmbeddings(): Array<{ patternId: string }>;
      };
    }).sqliteStore;

  const start = async (config: ConstructorParameters<typeof RealQEReasoningBank>[0] = {}) => {
    bank = new RealQEReasoningBank(config);
    await bank.initialize();
    return bank;
  };
  const restart = async () => {
    await bank?.dispose();
    return start();
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1690-'));
    mocks.dbPath = path.join(dir, 'memory.db');
    mocks.vectors.clear();
    mocks.rvfPatternStoreEnabled = true;
    mocks.getSharedRvfAdapter.mockClear();
    mocks.getSharedRvfAdapter.mockImplementation(() => mocks.adapter);
    mocks.adapter.ingest.mockClear();
    mocks.adapter.delete.mockClear();
    delete process.env.AQE_RVF_MODE;
    delete process.env.AQE_MEMORY_BACKEND;
  });

  afterEach(async () => {
    await bank?.dispose();
    bank = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedEnv.mode === undefined) delete process.env.AQE_RVF_MODE;
    else process.env.AQE_RVF_MODE = savedEnv.mode;
    if (savedEnv.backend === undefined) delete process.env.AQE_MEMORY_BACKEND;
    else process.env.AQE_MEMORY_BACKEND = savedEnv.backend;
  });

  it('should_writeSeedVectorsToRvf_onFreshProject', async () => {
    const b = await start();

    const seeds = sqliteStore(b).getPatterns({ limit: 100 });
    expect(seeds.map((p) => p.name).sort()).toEqual(SEED_NAMES);
    expect(sqliteStore(b).getAllEmbeddings()).toHaveLength(2);
    expect([...mocks.vectors.keys()].sort()).toEqual(seeds.map((p) => p.id).sort());
  });

  it('should_dualWriteEveryStoredPattern_afterSqlite', async () => {
    const b = await start();

    const result = await b.storeQEPattern(PATTERN);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(mocks.vectors.get(result.value.id)).toEqual(Float32Array.from(result.value.embedding!));
    expect(sqliteStore(b).getAllEmbeddings().map((e) => e.patternId)).toContain(result.value.id);
  });

  it('should_notDuplicateVectors_acrossRestarts', async () => {
    await start();
    const ingestedOnFirstBoot = mocks.adapter.ingest.mock.calls.length;

    await restart();
    await restart();

    expect(mocks.vectors.size).toBe(2);
    expect(mocks.adapter.ingest.mock.calls.length).toBe(ingestedOnFirstBoot);
    expect(sqliteStore(bank!).getPatterns({ limit: 100 })).toHaveLength(2);
  });

  it('should_reconcileVectorsMissingFromRvf_atNextStart', async () => {
    // A project seeded by a build without the fix: SQLite has the vectors,
    // the index has none.
    mocks.getSharedRvfAdapter.mockImplementation(() => null);
    await start();
    expect(mocks.vectors.size).toBe(0);

    mocks.getSharedRvfAdapter.mockImplementation(() => mocks.adapter);
    const b = await restart();

    const ids = sqliteStore(b).getPatterns({ limit: 100 }).map((p) => p.id).sort();
    expect([...mocks.vectors.keys()].sort()).toEqual(ids);
    expect(ids).toHaveLength(2);
  });

  it('should_neverDeleteFromRvf_whenReconciling', async () => {
    mocks.vectors.set('foreign-id', new Float32Array(DIM));
    await start();

    expect(mocks.adapter.delete).not.toHaveBeenCalled();
    expect(mocks.vectors.has('foreign-id')).toBe(true);
  });

  it('should_storeInSqlite_when_rvfIngestThrows', async () => {
    mocks.adapter.ingest.mockImplementationOnce(() => {
      throw new Error('rvf write failed');
    });
    const b = await start();

    expect(sqliteStore(b).getPatterns({ limit: 100 })).toHaveLength(2);
    // The failed seed is retried by the start-up reconcile on the next boot.
    await restart();
    expect(mocks.vectors.size).toBe(2);
  });

  it('should_leaveRvfAlone_when_bankUsesPrivateDatabase', async () => {
    await start({ sqlite: { useUnified: false } });

    expect(mocks.getSharedRvfAdapter).not.toHaveBeenCalled();
    expect(mocks.vectors.size).toBe(0);
  });

  it.each([
    ['AQE_RVF_MODE=sqlite-only', () => { process.env.AQE_RVF_MODE = 'sqlite-only'; }],
    ['AQE_MEMORY_BACKEND=memory', () => { process.env.AQE_MEMORY_BACKEND = 'memory'; }],
    ['RVF pattern store disabled', () => { mocks.rvfPatternStoreEnabled = false; }],
  ])('should_leaveRvfAlone_when_%s', async (_label, configure) => {
    configure();
    const b = await start();

    expect(mocks.getSharedRvfAdapter).not.toHaveBeenCalled();
    expect(mocks.vectors.size).toBe(0);
    expect(sqliteStore(b).getPatterns({ limit: 100 })).toHaveLength(2);
  });

  it('should_storeSqliteOnly_when_rvfUnavailable', async () => {
    mocks.getSharedRvfAdapter.mockImplementation(() => null);
    const b = await start();

    const result = await b.storeQEPattern(PATTERN);

    expect(result.success).toBe(true);
    expect(sqliteStore(b).getPatterns({ limit: 100 })).toHaveLength(3);
    expect(mocks.vectors.size).toBe(0);
  });
});
