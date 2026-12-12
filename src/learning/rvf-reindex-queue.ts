/**
 * RVF re-index queue (#1188, #1585).
 *
 * SQLite holds the authoritative pattern vectors; patterns.rvf is a derived
 * index. Reconcile only adds ids the index is missing, so a writer that
 * replaces or removes the SQLite vector of an id the index already holds must
 * queue that id here. The next reconcile deletes the index copy and
 * re-ingests the current vector (if there still is one).
 *
 * #1585: triggers on qe_pattern_embeddings queue every such rewrite, so
 * writers that do not call {@link enqueueRvfReindex} are covered too: an
 * older release after a downgrade, the dual writer, the migration adapter.
 */

import type { SqliteDatabase } from '../shared/sqlite-types.js';

export const RVF_REINDEX_QUEUE_TABLE = 'qe_rvf_reindex_queue';

const EMBEDDINGS_TABLE = 'qe_pattern_embeddings';

/** Model tags `backfill-embeddings` writes; the rows a release without the triggers may have rewritten. */
const BACKFILL_MODELS = "('transformer-backfill', 'hash-backfill')";

// Each trigger adds the id only when it is not queued yet, so it never meets
// a conflict: an outer statement's conflict clause (OR ABORT, OR FAIL, ...)
// overrides one inside a trigger body, which could turn a duplicate into an
// error for the writer.
const queueId = (expr: string) =>
  `INSERT INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id) SELECT ${expr}
     WHERE NOT EXISTS (SELECT 1 FROM ${RVF_REINDEX_QUEUE_TABLE} WHERE pattern_id = ${expr});`;

// #1585 review: the replace trigger queues only a different vector, so
// INSERT OR REPLACE of identical bytes (SQLitePatternStore re-storing a
// pattern) adds no delete + re-ingest. Its first body queued any existing id;
// that version is dropped and replaced. Bump the suffix when a body changes.
const TRIGGERS: ReadonlyArray<readonly [name: string, sql: string]> = [
  // BEFORE INSERT still sees the row INSERT OR REPLACE is about to replace.
  ['qe_rvf_reindex_on_replace_v2', `CREATE TRIGGER IF NOT EXISTS qe_rvf_reindex_on_replace_v2
    BEFORE INSERT ON ${EMBEDDINGS_TABLE}
    WHEN EXISTS (SELECT 1 FROM ${EMBEDDINGS_TABLE}
                  WHERE pattern_id = NEW.pattern_id AND embedding IS NOT NEW.embedding)
    BEGIN ${queueId('NEW.pattern_id')} END`],
  ['qe_rvf_reindex_on_update', `CREATE TRIGGER IF NOT EXISTS qe_rvf_reindex_on_update
    AFTER UPDATE OF pattern_id, embedding ON ${EMBEDDINGS_TABLE}
    WHEN OLD.embedding IS NOT NEW.embedding OR OLD.pattern_id IS NOT NEW.pattern_id
    BEGIN ${queueId('OLD.pattern_id')} ${queueId('NEW.pattern_id')} END`],
  ['qe_rvf_reindex_on_delete', `CREATE TRIGGER IF NOT EXISTS qe_rvf_reindex_on_delete
    AFTER DELETE ON ${EMBEDDINGS_TABLE}
    BEGIN ${queueId('OLD.pattern_id')} END`],
];

/** Earlier versions of the triggers above, dropped when the current ones are installed. */
const RETIRED_TRIGGERS: readonly string[] = ['qe_rvf_reindex_on_replace'];

function objectExists(db: SqliteDatabase, type: 'table' | 'trigger', name: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) !== undefined;
}

function isSchemaComplete(db: SqliteDatabase): boolean {
  if (!objectExists(db, 'table', RVF_REINDEX_QUEUE_TABLE)) return false;
  if (!objectExists(db, 'table', EMBEDDINGS_TABLE)) return true;
  return TRIGGERS.every(([name]) => objectExists(db, 'trigger', name))
    && !RETIRED_TRIGGERS.some((name) => objectExists(db, 'trigger', name));
}

/**
 * Create the queue table and, when qe_pattern_embeddings exists, its
 * triggers. When the triggers are first installed, rows `backfill-embeddings`
 * wrote are queued once: a release without the triggers (an earlier one, or
 * one run after a downgrade) may have rewritten them without queueing, and
 * their index copy may be the vector from before. Idempotent.
 */
export function ensureRvfReindexQueueSchema(db: SqliteDatabase): void {
  if (isSchemaComplete(db)) return;
  // IMMEDIATE: take the write lock before re-checking, so two processes
  // cannot both seed, and a concurrent writer makes this wait, not fail.
  db.transaction(() => {
    if (isSchemaComplete(db)) return;
    db.exec(`CREATE TABLE IF NOT EXISTS ${RVF_REINDEX_QUEUE_TABLE} (
      pattern_id TEXT PRIMARY KEY,
      queued_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    if (!objectExists(db, 'table', EMBEDDINGS_TABLE)) return;
    // Seed only when no version of the triggers was installed: a store that
    // had an earlier version recorded every rewrite already.
    const hadTriggers = [...TRIGGERS.map(([name]) => name), ...RETIRED_TRIGGERS]
      .some((name) => objectExists(db, 'trigger', name));
    if (!hadTriggers) {
      db.exec(`INSERT OR IGNORE INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id)
        SELECT pattern_id FROM ${EMBEDDINGS_TABLE} WHERE model IN ${BACKFILL_MODELS}`);
    }
    for (const name of RETIRED_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    for (const [, sql] of TRIGGERS) db.exec(sql);
  }).immediate();
}

/** Queue `patternId` for replacement in the RVF index. Creates the table if needed. */
export function enqueueRvfReindex(db: SqliteDatabase, patternId: string): void {
  ensureRvfReindexQueueSchema(db);
  db.prepare(`INSERT OR IGNORE INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id) VALUES (?)`).run(patternId);
}
