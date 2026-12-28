/**
 * Storage state for aqe_health (#1728).
 *
 * aqe_health used to read HNSW, RVF and pattern state through paths that are
 * only populated after other code lazily initializes them, so the first call
 * from a fresh MCP server reported a populated project as empty
 * (`vectorCount: 0`, no `rvf`, `loadedPatterns: 0`).
 *
 * Every reader here reports the real value from state that is already open,
 * or `null` plus a reason when the value cannot be read without side effects.
 * None of them creates, migrates or writes a database or an RVF file, starts
 * the RVF dual-writer, or warms up an embedding runtime: brain.rvf is only
 * ever opened read-only, and memory.db is only read through a connection the
 * process already holds.
 *
 * @module mcp/handlers/health-storage-state
 */

import { existsSync } from 'node:fs';
import type { QEKernel } from '../../kernel/interfaces';
import { getOpenUnifiedMemoryDatabase } from '../../kernel/unified-memory.js';
import { toErrorMessage } from '../../shared/error-utils.js';

export interface HnswHealth {
  /** The kernel's HNSW setting (not an environment flag). */
  enabled: boolean;
  /** Rows in the unified-memory `vectors` table; null when it cannot be read. */
  vectorCount: number | null;
}

export interface RvfHealth {
  /**
   * `dual-write` (or the writer's other mode) once the writer is running;
   * `not-initialized` before this process has started it; `sqlite-only`
   * when it was turned off or degraded; `disabled` in database-free mode;
   * `unavailable` when the native binding cannot load.
   */
  mode: string;
  /** Whether this process has started the shared RVF dual-writer. */
  initialized: boolean;
  /** Vectors in brain.rvf; null when it cannot be read. */
  vectorCount: number | null;
  /** SQLite/RVF divergences; null until the writer runs its check. */
  divergences: number | null;
  /** Whether promotion is safe; null until the writer runs its check. */
  promotionSafe: boolean | null;
  /** Why the writer is not active, when it is not. */
  reason?: string;
}

export interface PatternCoverage {
  total: number;
  withoutEmbeddings: number;
  sampleGhostIds: string[];
}

/** A value plus, when it is null, the reason it is unknown. */
export interface Known<T> {
  value: T | null;
  reason?: string;
}

export interface StorageHealth {
  hnsw: HnswHealth;
  rvf: RvfHealth;
  ghostPatterns: PatternCoverage | null;
  loadedPatterns: number | null;
  /** Field path -> why that field is null. Absent when every value is known. */
  unknown?: Record<string, string>;
}

type VectorStatsSource = { getVectorStats?: () => Promise<{ vectorCount: number } | null> };

/** HNSW state from the kernel's own config and its memory backend's vector store. */
export async function readHnswHealth(kernel: QEKernel | null): Promise<{ hnsw: HnswHealth; reason?: string }> {
  if (!kernel) {
    return { hnsw: { enabled: false, vectorCount: null }, reason: 'fleet is not initialized' };
  }
  const enabled = kernel.getConfig().hnswEnabled === true;
  const memory = kernel.memory as unknown as VectorStatsSource;
  if (typeof memory.getVectorStats !== 'function') {
    return {
      hnsw: { enabled, vectorCount: null },
      reason: 'the kernel memory backend keeps no vector table (in-memory backend)',
    };
  }
  try {
    const stats = await memory.getVectorStats();
    if (!stats) {
      return { hnsw: { enabled, vectorCount: null }, reason: 'unified memory is not initialized' };
    }
    return { hnsw: { enabled, vectorCount: stats.vectorCount } };
  } catch (err) {
    return { hnsw: { enabled, vectorCount: null }, reason: `vector count failed: ${toErrorMessage(err)}` };
  }
}

function rvfOff(mode: string, reason: string, initialized = false): RvfHealth {
  return { mode, initialized, vectorCount: null, divergences: null, promotionSafe: null, reason };
}

/**
 * RVF state. A running writer is reported live. Before this process has
 * started it, brain.rvf is opened read-only to count its vectors; the writer
 * itself is never started from here (that would create brain.rvf, take its
 * write lock and resolve an embedding runtime, see #754/#852).
 */
export async function readRvfHealth(): Promise<{ rvf: RvfHealth; reason?: string }> {
  if (process.env.AQE_RVF_MODE === 'sqlite-only') {
    return { rvf: rvfOff('sqlite-only', 'turned off by AQE_RVF_MODE=sqlite-only') };
  }
  if (process.env.AQE_MEMORY_BACKEND === 'memory') {
    return { rvf: rvfOff('disabled', 'database-free mode (AQE_MEMORY_BACKEND=memory) keeps no on-disk RVF store') };
  }

  const shared = await import('../../integrations/ruvector/shared-rvf-dual-writer.js');
  const writer = shared.getSharedRvfDualWriterSync();
  if (writer) return readLiveWriter(writer);

  if (shared.getSharedRvfDualWriterInitState() === 'unavailable') {
    return {
      rvf: rvfOff('sqlite-only', 'the RVF dual-writer could not start in this process; writes go to SQLite only', true),
      reason: 'the RVF dual-writer is not running',
    };
  }

  const native = await import('../../integrations/ruvector/rvf-native-adapter.js');
  if (!native.isRvfNativeAvailable()) {
    return { rvf: rvfOff('unavailable', '@ruvector/rvf-node native binding is not available on this platform') };
  }

  const notStarted = 'the RVF dual-writer has not started in this process yet';
  const rvfPath = shared.resolveBrainRvfPath();
  if (!existsSync(rvfPath)) {
    // No file means no vectors: a real 0, not a guess.
    return { rvf: { ...rvfOff('not-initialized', `${notStarted}; brain.rvf does not exist yet`), vectorCount: 0 } };
  }
  let store: { status(): { totalVectors: number }; close(): void } | undefined;
  try {
    store = native.openRvfStoreReadonly(rvfPath);
    const vectorCount = store.status().totalVectors;
    return {
      rvf: { ...rvfOff('not-initialized', `${notStarted}; vectorCount was read read-only from brain.rvf`), vectorCount },
    };
  } catch (err) {
    return {
      rvf: rvfOff('not-initialized', notStarted),
      reason: `brain.rvf could not be read read-only: ${toErrorMessage(err)}`,
    };
  } finally {
    try { store?.close(); } catch { /* read-only handle; nothing to flush */ }
  }
}

type LiveWriter = {
  status(): { mode: string; rvf: { totalVectors: number } | null };
  getDivergenceReport(): { divergences: number };
};

function readLiveWriter(writer: LiveWriter): { rvf: RvfHealth; reason?: string } {
  const status = writer.status();
  const { divergences } = writer.getDivergenceReport();
  const rvf: RvfHealth = {
    mode: status.mode,
    initialized: true,
    vectorCount: status.rvf?.totalVectors ?? null,
    divergences,
    promotionSafe: divergences === 0,
  };
  return status.rvf
    ? { rvf }
    : { rvf, reason: 'the dual-writer is running without an open brain.rvf (SQLite only)' };
}

/**
 * Pattern totals from the SQLite pattern store, read on the connection this
 * process already holds. memory.db is never opened or created from here.
 */
export async function readPatternHealth(): Promise<{ coverage: PatternCoverage | null; reason?: string }> {
  const db = getOpenUnifiedMemoryDatabase();
  if (!db) {
    return { coverage: null, reason: 'memory.db is not open in this process; health does not open or create it' };
  }
  try {
    const { countPatternEmbeddingCoverage } = await import('../../learning/sqlite-persistence.js');
    return { coverage: countPatternEmbeddingCoverage(db) };
  } catch (err) {
    return { coverage: null, reason: `pattern count failed: ${toErrorMessage(err)}` };
  }
}

/** All storage fields of aqe_health, each real or null with a reason. */
export async function readStorageHealth(kernel: QEKernel | null): Promise<StorageHealth> {
  const [hnsw, rvf, patterns] = await Promise.all([
    readHnswHealth(kernel),
    readRvfHealth().catch((err): { rvf: RvfHealth; reason?: string } => ({
      rvf: rvfOff('unknown', 'RVF state could not be read'),
      reason: `RVF state could not be read: ${toErrorMessage(err)}`,
    })),
    readPatternHealth(),
  ]);
  const unknown: Record<string, string> = {};
  if (hnsw.hnsw.vectorCount === null && hnsw.reason) unknown['hnsw.vectorCount'] = hnsw.reason;
  if (rvf.rvf.vectorCount === null) unknown['rvf.vectorCount'] = rvf.reason ?? rvf.rvf.reason ?? 'unknown';
  if (patterns.coverage === null && patterns.reason) {
    unknown.loadedPatterns = patterns.reason;
    unknown.ghostPatterns = patterns.reason;
  }
  return {
    hnsw: hnsw.hnsw,
    rvf: rvf.rvf,
    ghostPatterns: patterns.coverage,
    loadedPatterns: patterns.coverage?.total ?? null,
    ...(Object.keys(unknown).length > 0 ? { unknown } : {}),
  };
}
