/**
 * Shared Brain Export/Import Helpers
 *
 * Common types, merge functions, SQL helpers, and utilities used by both
 * the JSONL brain-exporter and the RVF brain-rvf-exporter modules.
 *
 * This module owns:
 *   - Row type interfaces (PatternRow, QValueRow, DreamInsightRow, WitnessRow)
 *   - Merge result type and merge strategy type
 *   - TABLE_CONFIGS: data-driven list of all 31 exportable tables
 *   - All 4 legacy merge functions + generic mergeGenericRow / mergeAppendOnlyRow
 *   - All SQL insert/update helpers
 *   - Utility functions (sha256, tableExists, queryAll, domainFilter, countRows)
 *   - JSONL I/O helpers (readJsonl, writeJsonl)
 *   - BLOB serialization helpers (serializeRowBlobs, deserializeRowBlobs)
 *   - DDL delegated to brain-table-ddl.ts
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync, openSync, writeSync, closeSync } from 'fs';
import type { SqliteDatabase } from '../../shared/sqlite-types.js';
import { ensureAllBrainTables } from './brain-table-ddl.js';
import { validateTableName } from '../../shared/sql-safety.js';
import { enqueueRvfReindex } from '../../learning/rvf-reindex-queue.js';
import {
  quoteIdentifier, keepKnownColumns, cleanPatternRowText, findPatternByCleanedName,
} from './brain-import-guard.js';

// --- Types ---

export type MergeStrategy = 'latest-wins' | 'highest-confidence' | 'union' | 'skip-conflicts';

export interface MergeResult {
  imported: number;
  skipped: number;
  conflicts: number;
  /** #1643: row keys that are not columns of the target table, left out of the SQL. */
  ignoredColumns?: readonly string[];
  /** #1620: a qe_patterns row whose name or description was cleaned. */
  cleanedText?: boolean;
}

export interface PatternRow {
  id: string;
  pattern_type: string;
  qe_domain: string;
  domain: string;
  name: string;
  description?: string;
  confidence?: number;
  usage_count?: number;
  success_rate?: number;
  quality_score?: number;
  tier?: string;
  template_json?: string;
  context_json?: string;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string;
  successful_uses?: number;
  tokens_used?: number;
  input_tokens?: number;
  output_tokens?: number;
  latency_ms?: number;
  reusable?: number;
  reuse_count?: number;
  average_token_savings?: number;
  total_tokens_saved?: number;
}

export interface QValueRow {
  id: string;
  algorithm: string;
  agent_id: string;
  state_key: string;
  action_key: string;
  q_value: number;
  visits: number;
  last_reward?: number;
  domain?: string;
  created_at?: string;
  updated_at?: string;
}

export interface DreamInsightRow {
  id: string;
  cycle_id: string;
  insight_type: string;
  source_concepts: string;
  description: string;
  novelty_score?: number;
  confidence_score?: number;
  actionable?: number;
  applied?: number;
  suggested_action?: string;
  pattern_id?: string;
  created_at?: string;
}

export interface WitnessRow {
  id: number;
  prev_hash: string;
  action_hash: string;
  action_type: string;
  action_data?: string;
  timestamp: string;
  actor: string;
}

/** Configuration for a table export. Describes how a table maps into the export. */
export interface TableExportConfig {
  readonly tableName: string;
  readonly fileName: string;
  readonly domainColumn?: string;
  /** Columns containing BLOB data that needs Base64 serialization. */
  readonly blobColumns?: readonly string[];
  /** For tables with AUTOINCREMENT PK, specify dedup columns. */
  readonly dedupColumns?: readonly string[];
  /** Preserve an `id` column when a deduplicated table does not use AUTOINCREMENT. */
  readonly preserveId?: boolean;
}

// --- Merge column maps (shared by both JSONL and RVF importers) ---

/** PK column for tables with non-standard PK names. Default is 'id'. */
export const PK_COLUMNS: Record<string, string> = {
  qe_pattern_embeddings: 'pattern_id',
};

/** Confidence columns for tables that support highest-confidence merge strategy. */
export const CONFIDENCE_COLUMNS: Record<string, string> = {
  qe_patterns: 'confidence',
  rl_q_values: 'q_value',
  dream_insights: 'confidence_score',
  captured_experiences: 'quality',
  sona_patterns: 'confidence',
};

/** Timestamp columns for tables that support latest-wins merge strategy. */
export const TIMESTAMP_COLUMNS: Record<string, string> = {
  qe_patterns: 'updated_at',
  rl_q_values: 'updated_at',
  sona_patterns: 'updated_at',
  goap_actions: 'updated_at',
  concept_edges: 'updated_at',
};

// --- TABLE_CONFIGS: All 31 exportable tables in FK-aware import order ---

export const TABLE_CONFIGS: readonly TableExportConfig[] = [
  { tableName: 'qe_patterns', fileName: 'patterns.jsonl', domainColumn: 'qe_domain' },
  { tableName: 'rl_q_values', fileName: 'q-values.jsonl', domainColumn: 'domain' },
  { tableName: 'dream_cycles', fileName: 'dream-cycles.jsonl' },
  { tableName: 'dream_insights', fileName: 'dream-insights.jsonl' },
  { tableName: 'witness_chain', fileName: 'witness-chain.jsonl', dedupColumns: ['action_hash', 'timestamp'] },
  { tableName: 'qe_pattern_embeddings', fileName: 'pattern-embeddings.jsonl', blobColumns: ['embedding'] },
  { tableName: 'captured_experiences', fileName: 'captured-experiences.jsonl', domainColumn: 'domain', blobColumns: ['embedding'] },
  { tableName: 'sona_patterns', fileName: 'sona-patterns.jsonl', domainColumn: 'domain', blobColumns: ['state_embedding', 'action_embedding'] },
  { tableName: 'qe_trajectories', fileName: 'trajectories.jsonl', domainColumn: 'domain' },
  { tableName: 'trajectory_steps', fileName: 'trajectory-steps.jsonl' },
  { tableName: 'concept_nodes', fileName: 'concept-nodes.jsonl', blobColumns: ['embedding'] },
  { tableName: 'concept_edges', fileName: 'concept-edges.jsonl' },
  { tableName: 'goap_actions', fileName: 'goap-actions.jsonl', domainColumn: 'qe_domain' },
  { tableName: 'routing_outcomes', fileName: 'routing-outcomes.jsonl' },
  { tableName: 'goap_goals', fileName: 'goap-goals.jsonl', domainColumn: 'qe_domain' },
  { tableName: 'goap_plans', fileName: 'goap-plans.jsonl' },
  { tableName: 'goap_plan_signatures', fileName: 'goap-plan-signatures.jsonl' },
  { tableName: 'qe_pattern_usage', fileName: 'pattern-usage.jsonl', dedupColumns: ['pattern_id', 'created_at'] },
  { tableName: 'pattern_evolution_events', fileName: 'pattern-evolution.jsonl' },
  { tableName: 'pattern_relationships', fileName: 'pattern-relationships.jsonl' },
  { tableName: 'pattern_versions', fileName: 'pattern-versions.jsonl', blobColumns: ['embedding'] },
  { tableName: 'vectors', fileName: 'vectors.jsonl', blobColumns: ['embedding'] },
  { tableName: 'experience_applications', fileName: 'experience-applications.jsonl' },
  { tableName: 'execution_results', fileName: 'execution-results.jsonl' },
  { tableName: 'executed_steps', fileName: 'executed-steps.jsonl' },
  { tableName: 'learning_evidence_manifests', fileName: 'learning-evidence-manifests.jsonl', domainColumn: 'task_family' },
  { tableName: 'learning_evidence_segments', fileName: 'learning-evidence-segments.jsonl', dedupColumns: ['manifest_id', 'id'], preserveId: true },
  { tableName: 'learning_segment_edges', fileName: 'learning-segment-edges.jsonl', dedupColumns: ['manifest_id', 'parent_segment_id', 'child_segment_id', 'edge_kind'], preserveId: true },
  { tableName: 'learning_evidence_admissions', fileName: 'learning-evidence-admissions.jsonl' },
  { tableName: 'pattern_manifest_lineage', fileName: 'pattern-manifest-lineage.jsonl', dedupColumns: ['pattern_id', 'manifest_id', 'use_kind'], preserveId: true },
  { tableName: 'pattern_segment_lineage', fileName: 'pattern-segment-lineage.jsonl', dedupColumns: ['pattern_id', 'manifest_id', 'segment_id', 'use_kind'], preserveId: true },
];

// --- Derived BLOB column map (from TABLE_CONFIGS) ---

/** Maps table names to their BLOB columns. Derived from TABLE_CONFIGS for convenience. */
export const TABLE_BLOB_COLUMNS: Record<string, readonly string[]> = Object.fromEntries(
  TABLE_CONFIGS
    .filter(c => c.blobColumns && c.blobColumns.length > 0)
    .map(c => [c.tableName, c.blobColumns!])
);

// --- BLOB Serialization ---

/** Serialize BLOB columns to Base64 `_col_b64` keys, removing original BLOB. */
export function serializeRowBlobs(
  row: Record<string, unknown>, blobColumns: readonly string[]
): Record<string, unknown> {
  const result = { ...row };
  for (const col of blobColumns) {
    if (result[col] instanceof Buffer) {
      result[`_${col}_b64`] = (result[col] as Buffer).toString('base64');
      delete result[col];
    }
  }
  return result;
}

/** Deserialize Base64 `_col_b64` keys back to Buffer, restoring column name. */
export function deserializeRowBlobs(
  row: Record<string, unknown>, blobColumns: readonly string[]
): Record<string, unknown> {
  const result = { ...row };
  for (const col of blobColumns) {
    const b64Key = `_${col}_b64`;
    if (typeof result[b64Key] === 'string') {
      result[col] = Buffer.from(result[b64Key] as string, 'base64');
      delete result[b64Key];
    }
  }
  return result;
}

// --- Utility functions ---

export function sha256(data: string): string {
  return createHash('sha256').update(data, 'utf-8').digest('hex');
}

export function tableExists(db: SqliteDatabase, name: string): boolean {
  const row = db.prepare(
    "SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name) as { cnt: number };
  return row.cnt > 0;
}

export function countRows(
  db: SqliteDatabase, table: string,
  whereClause?: string, params?: unknown[]
): number {
  if (!tableExists(db, table)) return 0;
  const validated = validateTableName(table);
  const sql = `SELECT COUNT(*) as cnt FROM ${validated}${whereClause ? ` WHERE ${whereClause}` : ''}`;
  const stmt = db.prepare(sql);
  const row = (params && params.length > 0 ? stmt.get(...params) : stmt.get()) as { cnt: number };
  return row.cnt;
}

export function queryAll(
  db: SqliteDatabase, table: string,
  whereClause?: string, params?: unknown[]
): unknown[] {
  if (!tableExists(db, table)) return [];
  const validated = validateTableName(table);
  const sql = `SELECT * FROM ${validated}${whereClause ? ` WHERE ${whereClause}` : ''}`;
  const stmt = db.prepare(sql);
  return (params && params.length > 0 ? stmt.all(...params) : stmt.all()) as unknown[];
}

/**
 * Return a synchronous iterator over rows using better-sqlite3's `.iterate()`.
 * Memory-efficient for large tables (e.g., concept_edges with 68K+ rows).
 */
export function* queryIterator(
  db: SqliteDatabase, table: string,
  whereClause?: string, params?: unknown[]
): Generator<unknown> {
  if (!tableExists(db, table)) return;
  const validated = validateTableName(table);
  const sql = `SELECT * FROM ${validated}${whereClause ? ` WHERE ${whereClause}` : ''}`;
  const stmt = db.prepare(sql);
  const iter = params && params.length > 0 ? stmt.iterate(...params) : stmt.iterate();
  for (const row of iter) {
    yield row;
  }
}

/** Build a domain filter for the `qe_domain` column. */
export function domainFilter(domains?: readonly string[]): [string | undefined, string[]] {
  if (!domains || domains.length === 0) return [undefined, []];
  const placeholders = domains.map(() => '?').join(', ');
  return [`qe_domain IN (${placeholders})`, [...domains]];
}

/** Build a domain filter for any named column. */
export function domainFilterForColumn(
  domains: readonly string[] | undefined, columnName: string
): [string | undefined, string[]] {
  if (!domains || domains.length === 0) return [undefined, []];
  const placeholders = domains.map(() => '?').join(', ');
  return [`${columnName} IN (${placeholders})`, [...domains]];
}

// --- JSONL I/O ---

export function writeJsonl(filePath: string, rows: unknown[]): void {
  const lines = rows.map(r => JSON.stringify(r));
  writeFileSync(filePath, lines.join('\n') + (lines.length > 0 ? '\n' : ''), 'utf-8');
}

/**
 * Stream rows to a JSONL file without holding all in memory.
 * Uses synchronous I/O for deterministic completion.
 * Returns the number of rows written.
 */
export function writeJsonlStreaming(
  filePath: string,
  rows: Iterable<unknown>,
  transform?: (row: unknown) => unknown,
): number {
  const fd = openSync(filePath, 'w');
  let count = 0;
  try {
    for (const row of rows) {
      const r = transform ? transform(row) : row;
      writeSync(fd, JSON.stringify(r) + '\n');
      count++;
    }
  } finally {
    closeSync(fd);
  }
  return count;
}

export function readJsonl<T = unknown>(
  filePath: string,
  parser: (line: string) => T = (line) => JSON.parse(line) as T
): T[] {
  if (!existsSync(filePath)) return [];
  const content = readFileSync(filePath, 'utf-8').trim();
  if (content === '') return [];
  return content.split('\n').map(parser);
}

/** Remap relational pattern references without rewriting signed witness payloads. */
export function remapPatternReferences(
  row: Record<string, unknown>, patternIds: ReadonlyMap<string, string>
): Record<string, unknown> {
  const mapped = { ...row };
  for (const column of ['pattern_id', 'source_pattern_id', 'target_pattern_id']) {
    const id = mapped[column];
    if (typeof id === 'string' && patternIds.has(id)) mapped[column] = patternIds.get(id)!;
  }
  return mapped;
}

// --- Generic merge for TEXT PK tables ---

/**
 * Insert a row using its keys as columns. #1643: callers pass a row already
 * reduced to the table's real columns (keepKnownColumns); names are quoted.
 */
function dynamicInsert(db: SqliteDatabase, tableName: string, row: Record<string, unknown>): void {
  const validated = validateTableName(tableName);
  const keys = Object.keys(row);
  if (keys.length === 0) return;
  const cols = keys.map(quoteIdentifier).join(', ');
  const placeholders = keys.map(() => '?').join(', ');
  db.prepare(`INSERT INTO ${validated} (${cols}) VALUES (${placeholders})`).run(
    ...keys.map(k => row[k] ?? null)
  );
}

/**
 * #1585: the local patterns.rvf index may hold the vector an import replaces
 * or removes, and reconcile only adds ids the index is missing, so queue the
 * id for re-index. True when `row` carries a vector other than `existing`'s.
 */
function replacesVector(existing: Record<string, unknown>, row: Record<string, unknown>): boolean {
  if (!Object.hasOwn(row, 'embedding')) return false;
  const before = existing.embedding;
  const after = row.embedding;
  if (Buffer.isBuffer(before) && Buffer.isBuffer(after)) return !before.equals(after);
  return before !== after;
}

/** Update a row by its PK using its other keys (real columns only, #1643), quoted. */
function dynamicUpdate(
  db: SqliteDatabase, tableName: string, row: Record<string, unknown>, idColumn: string
): void {
  const validated = validateTableName(tableName);
  const keys = Object.keys(row).filter(k => k !== idColumn);
  if (keys.length === 0) return;
  const sets = keys.map(k => `${quoteIdentifier(k)} = ?`).join(', ');
  db.prepare(`UPDATE ${validated} SET ${sets} WHERE ${quoteIdentifier(idColumn)} = ?`).run(
    ...keys.map(k => row[k] ?? null), row[idColumn]
  );
}

/**
 * #1643/#1620: reduce an imported row to the table's real columns and, for
 * qe_patterns, clean its text. Returns the row to merge and the result fields
 * that report what was changed.
 */
function guardImportedRow(
  db: SqliteDatabase, tableName: string, row: Record<string, unknown>
): { row: Record<string, unknown>; report: Pick<MergeResult, 'ignoredColumns' | 'cleanedText'> } {
  const known = keepKnownColumns(db, tableName, row);
  const report: Pick<MergeResult, 'ignoredColumns' | 'cleanedText'> = {};
  if (known.ignored.length > 0) report.ignoredColumns = known.ignored;
  if (tableName !== 'qe_patterns') return { row: known.row, report };
  const cleaned = cleanPatternRowText(known.row);
  if (cleaned.changed) report.cleanedText = true;
  return { row: cleaned.row, report };
}

/**
 * Generic merge for tables with a TEXT PRIMARY KEY.
 * Uses strategy-based conflict resolution identical to the pattern-specific merges.
 * Only keys that are columns of the table are written (#1643); qe_patterns
 * text is cleaned and bounded first (#1620).
 */
export function mergeGenericRow(
  db: SqliteDatabase, tableName: string, row: Record<string, unknown>,
  idColumn: string, strategy: MergeStrategy,
  timestampColumn?: string, confidenceColumn?: string,
  patternIds?: Map<string, string>,
  patternWinners?: Map<string, string | null>,
  originalPatternId?: unknown
): MergeResult {
  const guarded = guardImportedRow(db, tableName, row);
  if (Object.keys(guarded.row).length === 0) {
    return { imported: 0, skipped: 1, conflicts: 0, ...guarded.report };
  }
  return {
    ...mergeKnownRow(db, tableName, guarded.row, idColumn, strategy, timestampColumn,
      confidenceColumn, patternIds, patternWinners, originalPatternId),
    ...guarded.report,
  };
}

/** A different qe_patterns row already holds this (name, qe_domain, pattern_type). */
function patternKeyTakenByOther(db: SqliteDatabase, row: Record<string, unknown>, existing: Record<string, unknown>): boolean {
  const key = (column: string) => (Object.hasOwn(row, column) ? row[column] : existing[column]) ?? null;
  return db.prepare(
    'SELECT 1 FROM qe_patterns WHERE name IS ? AND qe_domain IS ? AND pattern_type IS ? AND id IS NOT ? LIMIT 1'
  ).get(key('name'), key('qe_domain'), key('pattern_type'), existing.id ?? null) !== undefined;
}

function mergeKnownRow(
  db: SqliteDatabase, tableName: string, row: Record<string, unknown>,
  idColumn: string, strategy: MergeStrategy,
  timestampColumn?: string, confidenceColumn?: string,
  patternIds?: Map<string, string>,
  patternWinners?: Map<string, string | null>,
  originalPatternId?: unknown
): MergeResult {
  const validated = validateTableName(tableName);
  const incomingId = String(row.id);
  let existing = db.prepare(`SELECT * FROM ${validated} WHERE ${quoteIdentifier(idColumn)} = ?`)
    .get(row[idColumn] ?? null) as Record<string, unknown> | undefined;
  if (!existing && tableName === 'qe_patterns') {
    existing = db.prepare(
      'SELECT * FROM qe_patterns WHERE name = ? AND qe_domain = ? AND pattern_type = ?'
    ).get(row.name ?? null, row.qe_domain ?? null, row.pattern_type ?? null) as Record<string, unknown> | undefined;
    // #1620: a row stored before import cleaning keeps its raw name; match it
    // by the cleaned form so a re-import updates it instead of adding a row.
    existing ??= findPatternByCleanedName(db, row.name, row.qe_domain, row.pattern_type);
  }
  if (existing && tableName === 'qe_patterns') {
    // Keep the destination identity: existing children must remain attached,
    // and incoming children are remapped after all patterns have merged.
    if (typeof row.id === 'string' && typeof existing.id === 'string') {
      patternIds?.set(row.id, existing.id);
    }
    row = { ...row, id: existing.id };
    if (!patternWinners?.has(String(existing.id))) patternWinners?.set(String(existing.id), null);
  }
  if (tableName === 'qe_pattern_embeddings' && patternWinners?.has(String(row.pattern_id))) {
    if (patternWinners.get(String(row.pattern_id)) !== originalPatternId) {
      return { imported: 0, skipped: 1, conflicts: existing ? 1 : 0 };
    }
    if (existing) {
      dynamicUpdate(db, validated, row, idColumn);
      if (replacesVector(existing, row)) enqueueRvfReindex(db, String(row.pattern_id));
    } else dynamicInsert(db, validated, row);
    return { imported: 1, skipped: 0, conflicts: existing ? 1 : 0 };
  }
  if (!existing) {
    if (tableName === 'qe_patterns') patternWinners?.set(String(row.id), incomingId);
    dynamicInsert(db, validated, row);
    return { imported: 1, skipped: 0, conflicts: 0 };
  }
  const replaceExisting = (): void => {
    // #1620: cleaning can turn a name into one another row already holds
    // (unique name/domain/type); keep this row's stored name then, so the
    // update cannot fail the whole import.
    if (tableName === 'qe_patterns' && Object.hasOwn(row, 'name') && row.name !== existing!.name &&
        patternKeyTakenByOther(db, row, existing!)) {
      row = { ...row, name: existing!.name };
    }
    if (tableName === 'qe_patterns' && patternWinners) {
      patternWinners.set(String(row.id), incomingId);
      // An embedding describes pattern content, not its confidence or usage.
      // Keep a valid vector for metadata-only updates when no vector is supplied.
      const contentColumns = ['name', 'description', 'pattern_type', 'qe_domain', 'domain', 'template_json', 'context_json'];
      if (contentColumns.some(column => Object.hasOwn(row, column) && (row[column] ?? null) !== (existing![column] ?? null)) &&
          tableExists(db, 'qe_pattern_embeddings')) {
        const removed = db.prepare('DELETE FROM qe_pattern_embeddings WHERE pattern_id = ?').run(row.id);
        if (removed.changes > 0) enqueueRvfReindex(db, String(row.id));
      }
    }
    dynamicUpdate(db, validated, row, idColumn);
    if (tableName === 'qe_pattern_embeddings' && replacesVector(existing!, row)) {
      enqueueRvfReindex(db, String(row.pattern_id));
    }
  };
  switch (strategy) {
    case 'skip-conflicts':
      return { imported: 0, skipped: 1, conflicts: 1 };
    case 'latest-wins': {
      const ts = timestampColumn || 'created_at';
      const existingTime = (existing[ts] as string) || '';
      const incomingTime = (row[ts] as string) || '';
      if (incomingTime > existingTime) {
        replaceExisting();
        return { imported: 1, skipped: 0, conflicts: 1 };
      }
      return { imported: 0, skipped: 1, conflicts: 1 };
    }
    case 'highest-confidence': {
      const cc = confidenceColumn || 'confidence';
      if (typeof row[cc] === 'number' && typeof existing[cc] === 'number') {
        if ((row[cc] as number) > (existing[cc] as number)) {
          replaceExisting();
          return { imported: 1, skipped: 0, conflicts: 1 };
        }
      }
      return { imported: 0, skipped: 1, conflicts: 1 };
    }
    default:
      return { imported: 0, skipped: 1, conflicts: 1 };
  }
}

/**
 * Merge for append-only tables (AUTOINCREMENT PK).
 * Deduplicates by checking composite columns; inserts if no match found.
 */
export function mergeAppendOnlyRow(
  db: SqliteDatabase, tableName: string,
  row: Record<string, unknown>, dedupColumns: readonly string[], preserveId = false
): MergeResult {
  const validated = validateTableName(tableName);
  // #1643: only the table's real columns reach the SQL.
  const guarded = guardImportedRow(db, validated, row);
  row = guarded.row;
  if (Object.keys(row).length === 0) {
    return { imported: 0, skipped: 1, conflicts: 0, ...guarded.report };
  }
  return { ...mergeAppendOnlyKnownRow(db, validated, row, dedupColumns, preserveId), ...guarded.report };
}

function mergeAppendOnlyKnownRow(
  db: SqliteDatabase, validated: string,
  row: Record<string, unknown>, dedupColumns: readonly string[], preserveId: boolean
): MergeResult {
  const whereParts = dedupColumns.map(c => `${quoteIdentifier(c)} = ?`);
  const params = dedupColumns.map(c => row[c] ?? null);
  const existing = db.prepare(
    `SELECT 1 FROM ${validated} WHERE ${whereParts.join(' AND ')} LIMIT 1`
  ).get(...params);
  if (existing) {
    return { imported: 0, skipped: 1, conflicts: 1 };
  }
  // Strip AUTOINCREMENT id column before insert
  const insertRow = { ...row };
  if (!preserveId) delete insertRow.id;
  dynamicInsert(db, validated, insertRow);
  return { imported: 1, skipped: 0, conflicts: 0 };
}

// --- Legacy typed merge functions (keep for backward compat) ---

export function mergePattern(db: SqliteDatabase, pattern: PatternRow, strategy: MergeStrategy): MergeResult {
  return mergeGenericRow(db, 'qe_patterns', pattern as unknown as Record<string, unknown>,
    'id', strategy, 'updated_at', 'confidence');
}

export function mergeQValue(db: SqliteDatabase, qv: QValueRow, strategy: MergeStrategy): MergeResult {
  return mergeGenericRow(db, 'rl_q_values', qv as unknown as Record<string, unknown>,
    'id', strategy, 'updated_at', 'q_value');
}

export function mergeDreamInsight(db: SqliteDatabase, insight: DreamInsightRow, strategy: MergeStrategy): MergeResult {
  return mergeGenericRow(db, 'dream_insights', insight as unknown as Record<string, unknown>,
    'id', strategy, 'created_at', 'confidence_score');
}

export function mergeWitnessEntry(db: SqliteDatabase, entry: WitnessRow, _strategy: MergeStrategy): MergeResult {
  return mergeAppendOnlyRow(db, 'witness_chain', entry as unknown as Record<string, unknown>,
    ['action_hash', 'timestamp']);
}

// --- SQL Insert/Update helpers (kept for backward compat and tests) ---

export function insertPattern(db: SqliteDatabase, p: PatternRow): void {
  db.prepare(`
    INSERT INTO qe_patterns (
      id, pattern_type, qe_domain, domain, name, description,
      confidence, usage_count, success_rate, quality_score, tier,
      template_json, context_json, created_at, updated_at, last_used_at,
      successful_uses, tokens_used, input_tokens, output_tokens,
      latency_ms, reusable, reuse_count, average_token_savings, total_tokens_saved
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    p.id, p.pattern_type, p.qe_domain, p.domain, p.name, p.description ?? null,
    p.confidence ?? 0.5, p.usage_count ?? 0, p.success_rate ?? 0, p.quality_score ?? 0, p.tier ?? 'short-term',
    p.template_json ?? null, p.context_json ?? null, p.created_at ?? null, p.updated_at ?? null, p.last_used_at ?? null,
    p.successful_uses ?? 0, p.tokens_used ?? null, p.input_tokens ?? null, p.output_tokens ?? null,
    p.latency_ms ?? null, p.reusable ?? 0, p.reuse_count ?? 0, p.average_token_savings ?? 0, p.total_tokens_saved ?? null
  );
}

export function updatePattern(db: SqliteDatabase, p: PatternRow): void {
  db.prepare(`
    UPDATE qe_patterns SET
      pattern_type = ?, qe_domain = ?, domain = ?, name = ?, description = ?,
      confidence = ?, usage_count = ?, success_rate = ?, quality_score = ?, tier = ?,
      template_json = ?, context_json = ?, updated_at = ?, last_used_at = ?,
      successful_uses = ?, tokens_used = ?, input_tokens = ?, output_tokens = ?,
      latency_ms = ?, reusable = ?, reuse_count = ?, average_token_savings = ?, total_tokens_saved = ?
    WHERE id = ?
  `).run(
    p.pattern_type, p.qe_domain, p.domain, p.name, p.description ?? null,
    p.confidence ?? 0.5, p.usage_count ?? 0, p.success_rate ?? 0, p.quality_score ?? 0, p.tier ?? 'short-term',
    p.template_json ?? null, p.context_json ?? null, p.updated_at ?? null, p.last_used_at ?? null,
    p.successful_uses ?? 0, p.tokens_used ?? null, p.input_tokens ?? null, p.output_tokens ?? null,
    p.latency_ms ?? null, p.reusable ?? 0, p.reuse_count ?? 0, p.average_token_savings ?? 0, p.total_tokens_saved ?? null,
    p.id
  );
}

export function insertQValue(db: SqliteDatabase, qv: QValueRow): void {
  db.prepare(`
    INSERT INTO rl_q_values (id, algorithm, agent_id, state_key, action_key, q_value, visits, last_reward, domain, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(qv.id, qv.algorithm, qv.agent_id, qv.state_key, qv.action_key,
    qv.q_value, qv.visits, qv.last_reward ?? null, qv.domain ?? null,
    qv.created_at ?? null, qv.updated_at ?? null);
}

export function updateQValue(db: SqliteDatabase, qv: QValueRow): void {
  db.prepare(`
    UPDATE rl_q_values SET algorithm = ?, agent_id = ?, state_key = ?, action_key = ?,
      q_value = ?, visits = ?, last_reward = ?, domain = ?, updated_at = ?
    WHERE id = ?
  `).run(qv.algorithm, qv.agent_id, qv.state_key, qv.action_key,
    qv.q_value, qv.visits, qv.last_reward ?? null, qv.domain ?? null,
    qv.updated_at ?? null, qv.id);
}

export function insertDreamInsight(db: SqliteDatabase, ins: DreamInsightRow): void {
  db.prepare(`
    INSERT INTO dream_insights (id, cycle_id, insight_type, source_concepts, description,
      novelty_score, confidence_score, actionable, applied, suggested_action, pattern_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ins.id, ins.cycle_id, ins.insight_type, ins.source_concepts, ins.description,
    ins.novelty_score ?? 0.5, ins.confidence_score ?? 0.5, ins.actionable ?? 0, ins.applied ?? 0,
    ins.suggested_action ?? null, ins.pattern_id ?? null, ins.created_at ?? null);
}

export function updateDreamInsight(db: SqliteDatabase, ins: DreamInsightRow): void {
  db.prepare(`
    UPDATE dream_insights SET cycle_id = ?, insight_type = ?, source_concepts = ?, description = ?,
      novelty_score = ?, confidence_score = ?, actionable = ?, applied = ?,
      suggested_action = ?, pattern_id = ?, created_at = ?
    WHERE id = ?
  `).run(ins.cycle_id, ins.insight_type, ins.source_concepts, ins.description,
    ins.novelty_score ?? 0.5, ins.confidence_score ?? 0.5, ins.actionable ?? 0, ins.applied ?? 0,
    ins.suggested_action ?? null, ins.pattern_id ?? null, ins.created_at ?? null, ins.id);
}

export function insertWitnessEntry(db: SqliteDatabase, entry: WitnessRow): void {
  db.prepare(`
    INSERT INTO witness_chain (prev_hash, action_hash, action_type, action_data, timestamp, actor)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(entry.prev_hash, entry.action_hash, entry.action_type,
    entry.action_data ?? null, entry.timestamp, entry.actor);
}

// --- Table creation (delegates to brain-table-ddl.ts) ---

/** Ensure all brain-related tables exist in the target database. */
export function ensureTargetTables(db: SqliteDatabase): void {
  ensureAllBrainTables(db);
}

/** Execute the real importer; dry runs roll back rows and schema, including nested calls. */
export function runImportTransaction(db: SqliteDatabase, dryRun: boolean, importer: () => void): void {
  const rollback = Symbol('brain import dry run');
  const transaction = db.transaction(() => {
    ensureTargetTables(db);
    importer();
    if (dryRun) throw rollback;
  });
  try {
    transaction.immediate();
  } catch (error) {
    if (error !== rollback) throw error;
  }
}
