/**
 * RVF re-index queue (#1188).
 *
 * SQLite holds the authoritative pattern vectors; patterns.rvf is a derived
 * index. Reconcile only adds ids the index is missing, so a writer that
 * replaces the SQLite vector of an id the index already holds must queue that
 * id here. The next reconcile deletes the index copy and re-ingests the
 * current vector.
 */

import type { SqliteDatabase } from '../shared/sqlite-types.js';

export const RVF_REINDEX_QUEUE_TABLE = 'qe_rvf_reindex_queue';

/**
 * Create the queue table. When it is first created, rows an earlier release
 * backfilled are queued once, because their index copy may be the vector from
 * before the backfill (another space or none). Idempotent.
 */
export function ensureRvfReindexQueueSchema(db: SqliteDatabase): void {
  const tableExists = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RVF_REINDEX_QUEUE_TABLE);
  if (tableExists()) return;
  // IMMEDIATE: take the write lock before re-checking, so two processes
  // cannot both seed, and a concurrent writer makes this wait, not fail.
  db.transaction(() => {
    if (tableExists()) return;
    db.exec(`CREATE TABLE IF NOT EXISTS ${RVF_REINDEX_QUEUE_TABLE} (
      pattern_id TEXT PRIMARY KEY,
      queued_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    const hasEmbeddings = db.prepare("PRAGMA table_info('qe_pattern_embeddings')").all().length > 0;
    if (hasEmbeddings) {
      db.exec(`INSERT OR IGNORE INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id)
        SELECT pattern_id FROM qe_pattern_embeddings WHERE model IN ('transformer-backfill', 'hash-backfill')`);
    }
  }).immediate();
}

/** Queue `patternId` for replacement in the RVF index. Creates the table if needed. */
export function enqueueRvfReindex(db: SqliteDatabase, patternId: string): void {
  ensureRvfReindexQueueSchema(db);
  db.prepare(`INSERT OR IGNORE INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id) VALUES (?)`).run(patternId);
}
