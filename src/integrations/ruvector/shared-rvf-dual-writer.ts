/**
 * Shared RVF Dual-Writer Singleton
 *
 * Provides a lazy-initialized singleton RvfDualWriter for production use.
 * Follows the same pattern as getSharedMemoryBackend() in mcp/tools/base.ts.
 *
 * All QEReasoningBank instances share one RvfDualWriter so that RVF
 * replication is centralized and consistent.
 *
 * Graceful degradation: when @ruvector/rvf-node native binding is
 * unavailable, getSharedRvfDualWriter() returns null and all callers
 * continue with SQLite-only operation.
 */

// All RVF imports are dynamic to avoid pulling native .node files into the bundle.
// Type-only import for RvfDualWriter (erased at runtime).
import type { RvfDualWriter } from './rvf-dual-writer.js';
import type { RvfMigrationAdapter } from '../../persistence/rvf-migration-adapter.js';
import { join as joinPath } from 'node:path';
import { findProjectRoot } from '../../kernel/project-root.js';

// ============================================================================
// Singleton State
// ============================================================================

let sharedDualWriter: RvfDualWriter | null = null;
let sharedMigrationAdapter: RvfMigrationAdapter | null = null;
let initPromise: Promise<RvfDualWriter | null> | null = null;
/** Tracks whether we already attempted init (to avoid retrying on null result) */
let initAttempted = false;

// ============================================================================
// Public API
// ============================================================================

/**
 * Get or create the shared RvfDualWriter singleton.
 *
 * Returns null when:
 * - AQE_RVF_MODE=sqlite-only (operator override)
 * - Native RVF binding is not available on this platform
 * - Unified memory DB handle cannot be obtained
 *
 * The writer is initialized in dual-write mode by default:
 * SQLite stays source of truth, RVF receives best-effort replication.
 */
export async function getSharedRvfDualWriter(): Promise<RvfDualWriter | null> {
  // Return cached result (including null)
  if (initAttempted && !initPromise) {
    return sharedDualWriter;
  }

  // Wait for in-progress initialization
  if (initPromise) {
    return initPromise;
  }

  // Start initialization
  initPromise = (async (): Promise<RvfDualWriter | null> => {
    try {
      // Env override: operator can force sqlite-only
      const rvfMode = process.env.AQE_RVF_MODE;
      if (rvfMode === 'sqlite-only') {
        return null;
      }

      // Database-free mode (#534): no on-disk RVF store (brain.rvf). The unified
      // DB is already in-memory, so there is nothing to dual-write to disk.
      if (process.env.AQE_MEMORY_BACKEND === 'memory') {
        return null;
      }

      // Auto-detect native availability (dynamic import to avoid bundling .node files)
      const { isRvfNativeAvailable } = await import('./rvf-native-adapter.js');
      if (!isRvfNativeAvailable()) {
        return null;
      }

      // Get DB handle from unified memory
      const { getUnifiedMemory } = await import('../../kernel/unified-memory.js');
      const unifiedMemory = getUnifiedMemory();
      const db = unifiedMemory.getDatabase();

      if (!db) {
        return null;
      }

      // Issue #516: anchor brain.rvf to the project root (see resolveBrainRvfPath).
      const rvfPath = resolveBrainRvfPath();

      // Create dual-writer (dynamic import to avoid bundling .node files)
      const { RvfDualWriter: DualWriterClass } = await import('./rvf-dual-writer.js');
      const writer = new DualWriterClass(db, {
        rvfPath,
        mode: 'dual-write',
        dimensions: 384,
      });

      await writer.initialize();
      sharedDualWriter = writer;

      // ADR-072: Initialize migration adapter when stage >= 2
      try {
        const { getRvfMigrationStage } = await import('./feature-flags.js');
        const stage = getRvfMigrationStage();
        if (stage >= 2) {
          const { RvfMigrationAdapter } = await import('../../persistence/rvf-migration-adapter.js');
          const migrationAdapter = new RvfMigrationAdapter({ stage });
          migrationAdapter.setSqliteDb(db);
          // Wire the RVF store from the dual-writer's native adapter
          const { getSharedRvfAdapter } = await import('./shared-rvf-adapter.js');
          const rvfAdapter = getSharedRvfAdapter();
          if (rvfAdapter) {
            // Wrap the native adapter as an RvfStore
            const rvfStore = {
              ingest: (entries: Array<{ id: string; vector: number[] | Float32Array }>) => rvfAdapter.ingest(entries),
              search: (query: number[] | Float32Array, k: number) => rvfAdapter.search(query, k).map(r => ({ id: r.id, score: r.score })),
              delete: (ids: string[]) => rvfAdapter.delete(ids),
              status: () => rvfAdapter.status(),
              close: () => { /* shared adapter — don't close here */ },
            };
            migrationAdapter.setRvfStore(rvfStore);
          }
          sharedMigrationAdapter = migrationAdapter;
          console.log(`[RVF] Migration adapter active at stage ${stage} (${['sqlite-only','hybrid','dual-sqlite','dual-rvf','rvf-primary'][stage]})`);
        }
      } catch {
        // Migration adapter is optional — dual-writer works without it
      }

      return writer;
    } catch (error) {
      // RVF initialization failed — degrade to sqlite-only
      if (process.env.DEBUG || process.env.AQE_VERBOSE) {
        console.debug('[RVF] Dual-writer init failed, degrading to sqlite-only:', error instanceof Error ? error.message : error);
      }
      return null;
    } finally {
      initAttempted = true;
      initPromise = null;
      // Register our reset function with MCP base module for synchronous cleanup.
      // Runs once regardless of success/failure. Dynamic import avoids hard dependency.
      import('../../mcp/tools/base.js')
        .then(({ registerRvfResetFn }) => registerRvfResetFn(resetSharedRvfDualWriter))
        .catch(() => { /* MCP base module not available (CLI context) — skip */ });
    }
  })();

  return initPromise;
}

/**
 * Get the cached RvfDualWriter synchronously.
 *
 * Returns the instance if already initialized, or null if not yet
 * initialized or if native RVF is unavailable.
 */
export function getSharedRvfDualWriterSync(): RvfDualWriter | null {
  return sharedDualWriter;
}

/** Lifecycle of the shared writer, read without starting initialization. */
export type SharedRvfDualWriterInitState = 'not-initialized' | 'initializing' | 'ready' | 'unavailable';

/**
 * Where the shared writer is in its lazy lifecycle, without triggering it.
 * Health reporters use this to tell "not started yet" apart from "tried and
 * degraded to SQLite-only" (#1728); getSharedRvfDualWriterSync() returns
 * null for both.
 */
export function getSharedRvfDualWriterInitState(): SharedRvfDualWriterInitState {
  if (initPromise) return 'initializing';
  if (sharedDualWriter) return 'ready';
  return initAttempted ? 'unavailable' : 'not-initialized';
}

/**
 * Path of the project's brain.rvf. Issue #516: anchored to the project root
 * rather than the cwd, so a subfolder cwd does not scatter a stray store.
 */
export function resolveBrainRvfPath(): string {
  return joinPath(process.env.AQE_PROJECT_ROOT ?? findProjectRoot(), '.agentic-qe', 'brain.rvf');
}

/**
 * Get the shared RvfMigrationAdapter (ADR-072).
 * Returns null if migration stage < 2 or if initialization has not completed.
 */
export function getSharedMigrationAdapter(): RvfMigrationAdapter | null {
  return sharedMigrationAdapter;
}

/**
 * Reset the shared RvfDualWriter singleton.
 *
 * Closes the RVF store and clears cached state.
 * Used in tests and during shutdown.
 */
export function resetSharedRvfDualWriter(): void {
  if (sharedDualWriter) {
    try {
      sharedDualWriter.close();
    } catch {
      // Ignore close errors during cleanup
    }
    sharedDualWriter = null;
  }
  sharedMigrationAdapter = null;
  initPromise = null;
  initAttempted = false;
}
