/**
 * Reconcile the derived RVF vector index with authoritative SQLite vectors
 * (#981 review B2).
 *
 * `aqe learning backfill-embeddings` and any other SQLite-only vector write
 * leave patterns.rvf behind. The original re-ingest only ran while the index
 * was empty, so a single pattern learned with an embedder blocked every later
 * backfill from reaching vector search. This pass ingests exactly the vectors
 * that are in SQLite for the active embedding space but not in the index.
 */

import type { RvfNativeAdapter } from '../integrations/ruvector/rvf-native-adapter.js';

export interface RvfReconcileSource {
  /** Pattern ids with a stored vector in `spaceId`; `ordered`: most recently used first. */
  getEmbeddingIdsInSpace(spaceId: string, options?: { ordered?: boolean }): string[];
  /** Stored vectors for `ids`. */
  getEmbeddingsByIds(ids: string[]): Array<{ patternId: string; embedding: number[] }>;
  /** #1188: ids whose stored vector has no recorded space or another space. */
  getEmbeddingIdsOutsideSpace?(spaceId: string): string[];
  /** #1188: up to `limit` ids whose SQLite vector was rewritten after the index took it. */
  getRvfReindexQueue?(limit: number): string[];
  clearRvfReindexQueue?(ids: string[]): void;
}

export type RvfReconcileTarget = Pick<RvfNativeAdapter, 'ingest'> & Partial<Pick<RvfNativeAdapter, 'has' | 'delete'>>;

export interface RvfReconcileResult {
  /** SQLite vectors in the active space that the index did not hold. */
  missing: number;
  ingested: number;
  rejected: number;
  /** True when `missing` exceeded `limit` and the rest waits for a later pass. */
  capped: boolean;
  /**
   * #1188: index entries removed because SQLite records that id with no
   * space or another space. Their vectors leave vector search until
   * `aqe learning backfill-embeddings` re-embeds them.
   */
  purgedOutsideSpace: number;
  /**
   * #1188: index entries removed because their SQLite vector was rewritten
   * (re-index queue); the current vector is re-ingested as missing.
   */
  replaced: number;
}

/**
 * Ingest SQLite vectors (active space only) missing from the RVF index.
 * Idempotent: ids the index already holds are skipped, so repeated runs add
 * nothing. An adapter without `has()` cannot be reconciled safely (ingest is
 * not idempotent), so the pass is skipped.
 */
export function reconcileRvfWithSqlite(
  adapter: RvfReconcileTarget,
  sqlite: RvfReconcileSource,
  activeSpaceId: string,
  limit: number,
): RvfReconcileResult {
  if (typeof adapter.has !== 'function') {
    return { missing: 0, ingested: 0, rejected: 0, capped: false, purgedOutsideSpace: 0, replaced: 0 };
  }
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1000;
  const purged = purgeStaleVectors(adapter, sqlite, activeSpaceId, cap);
  const none: RvfReconcileResult = { missing: 0, ingested: 0, rejected: 0, capped: false, ...purged };

  // Cheap no-op path first: an unordered id scan + has() per id. The ordered
  // (join + sort) query runs only when one pass cannot ingest everything and
  // the most recently used vectors should go first.
  const missing = (ids: string[]) => ids.filter((id) => !adapter.has!(id));
  let missingIds = missing(sqlite.getEmbeddingIdsInSpace(activeSpaceId));
  if (missingIds.length === 0) return none;

  if (missingIds.length > cap) {
    missingIds = missing(sqlite.getEmbeddingIdsInSpace(activeSpaceId, { ordered: true }));
  }
  const batchIds = missingIds.slice(0, cap);
  const vectors = sqlite
    .getEmbeddingsByIds(batchIds)
    .filter(({ embedding }) => embedding && embedding.length > 0)
    .map(({ patternId, embedding }) => ({ id: patternId, vector: new Float32Array(embedding) }));
  const { accepted, rejected } = vectors.length > 0 ? adapter.ingest(vectors) : { accepted: 0, rejected: 0 };
  return { missing: missingIds.length, ingested: accepted, rejected, capped: missingIds.length > cap, ...purged };
}

/**
 * #1188: an index filled by the old unfiltered backfill keeps vectors from
 * another space, and reconcile never replaces an id the index already holds.
 * Remove (a) held ids that SQLite records outside the active space and (b)
 * held ids queued because their SQLite vector was rewritten. Ids in (b) that
 * are in the active space are then missing and re-ingested by the caller.
 * Cost per start: one id scan of foreign rows, one queue read (normally
 * empty), and a has() lookup per id. Needs `delete()`; skipped otherwise.
 */
function purgeStaleVectors(
  adapter: RvfReconcileTarget,
  sqlite: RvfReconcileSource,
  activeSpaceId: string,
  cap: number,
): { purgedOutsideSpace: number; replaced: number } {
  if (typeof adapter.delete !== 'function' || typeof adapter.has !== 'function') {
    return { purgedOutsideSpace: 0, replaced: 0 };
  }
  const outside = new Set((sqlite.getEmbeddingIdsOutsideSpace?.(activeSpaceId) ?? []).filter((id) => adapter.has!(id)));
  const queued = sqlite.getRvfReindexQueue?.(cap) ?? [];
  const replace = queued.filter((id) => !outside.has(id) && adapter.has!(id));
  const stale = [...outside, ...replace];
  if (stale.length > 0) adapter.delete(stale);
  if (queued.length > 0) sqlite.clearRvfReindexQueue?.(queued);
  return { purgedOutsideSpace: outside.size, replaced: replace.length };
}

/** SQLite reads used by the empty-index backfill (#1188). */
export interface RvfEmptyBackfillSource {
  /** Up to `limit` vectors, most recently used first; only `spaceId` rows when given. */
  getRecentEmbeddings(
    limit: number,
    spaceId?: string,
  ): Array<{ patternId: string; embedding: number[]; spaceId: string | null }>;
  /** Vectors whose space is NULL or differs from `spaceId`. */
  countEmbeddingsOutsideSpace?(spaceId: string): number;
  /** #1188: drop re-index queue entries for ids this refill ingested with their current vector. */
  clearRvfReindexQueue?(ids: string[]): void;
}

export interface RvfEmptyBackfillResult {
  /** Active-space vectors handed to `ingest()`. */
  requested: number;
  accepted: number;
  rejected: number;
  /** Stored vectors left out because their space is unknown (NULL) or not the active one. */
  skippedOutsideSpace: number;
  cap: number;
  /** True when the cap was reached; older active-space vectors wait for reconcile. */
  truncated: boolean;
}

/**
 * Fill an EMPTY RVF index from SQLite with vectors of the active embedding
 * space only (#1188). Same rule as {@link reconcileRvfWithSqlite} (#633,
 * #981): without an active space id nothing is ingested, and rows from
 * another space or with no recorded space never reach the index.
 *
 * The space filter runs in the LIMIT query, so foreign rows cannot use up the
 * cap, and again here in case a source ignores `spaceId`.
 *
 * Returns null when there is no active space id (nothing was read).
 */
export function backfillEmptyRvfFromSqlite(
  adapter: Pick<RvfNativeAdapter, 'ingest'>,
  sqlite: RvfEmptyBackfillSource,
  activeSpaceId: string | null | undefined,
  limit: number,
): RvfEmptyBackfillResult | null {
  if (!activeSpaceId) return null;
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1000;

  const rows = sqlite.getRecentEmbeddings(cap, activeSpaceId);
  let foreignInBatch = 0;
  const vectors: Array<{ id: string; vector: Float32Array }> = [];
  for (const { patternId, embedding, spaceId } of rows) {
    if (spaceId !== activeSpaceId) {
      foreignInBatch++;
      continue;
    }
    if (!embedding || embedding.length === 0) continue;
    vectors.push({
      id: patternId,
      vector: embedding instanceof Float32Array ? embedding : new Float32Array(embedding),
    });
  }

  const skippedOutsideSpace = typeof sqlite.countEmbeddingsOutsideSpace === 'function'
    ? sqlite.countEmbeddingsOutsideSpace(activeSpaceId)
    : foreignInBatch;
  const { accepted, rejected } = vectors.length > 0 ? adapter.ingest(vectors) : { accepted: 0, rejected: 0 };
  // The index now holds the current vectors, so a queued replace would only
  // delete and re-ingest the same vector on the next start.
  if (vectors.length > 0) sqlite.clearRvfReindexQueue?.(vectors.map((v) => v.id));
  return {
    requested: vectors.length,
    accepted,
    rejected,
    skippedOutsideSpace,
    cap,
    truncated: rows.length >= cap,
  };
}
