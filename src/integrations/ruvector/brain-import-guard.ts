/**
 * Row guard for brain import (#1643, #1620).
 *
 * A brain export (JSONL directory, `.rvf` file or cognitive container) is a
 * file from somewhere else, so its rows are untrusted:
 *
 * - #1643: the importer builds its INSERT/UPDATE column lists from each row's
 *   keys. A key is used only when it names a real column of the target table
 *   (read with PRAGMA table_info, cached per table until the schema changes),
 *   and is quoted. Any other key is left out of the statement and reported as
 *   an ignored column: an export from a newer version with a column this
 *   version does not have still imports, and a crafted key cannot change the
 *   statement. No statement that could fail is run for it, so the import
 *   transaction stays clean.
 * - #1620: a qe_patterns row's name and description are cleaned and bounded
 *   like `aqe learning import` does (#1611) before the merge, and the merge
 *   matches existing rows on the cleaned name. A row stored before this fix
 *   whose name cleaning would change is found by the cleaned form of its name,
 *   so a re-import updates it instead of adding a second row.
 */

import type { SqliteDatabase } from '../../shared/sqlite-types.js';
import {
  sanitizePatternDescription,
  sanitizePatternName,
  sanitizeUntrustedText,
  PATTERN_NAME_MAX_LENGTH,
} from '../../shared/security/untrusted-text.js';

/** Quote an SQLite identifier (column or table name). */
export function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

interface CachedColumns {
  readonly schemaVersion: number;
  readonly columns: ReadonlySet<string>;
}

const columnCache = new WeakMap<SqliteDatabase, Map<string, CachedColumns>>();

function schemaVersion(db: SqliteDatabase): number {
  const row = db.prepare('PRAGMA schema_version').get() as { schema_version?: number } | undefined;
  return row?.schema_version ?? 0;
}

/**
 * The column names of `table` in `db`; empty when the table does not exist.
 * Cached per connection and table, and read again after any schema change.
 */
export function tableColumns(db: SqliteDatabase, table: string): ReadonlySet<string> {
  const version = schemaVersion(db);
  let perDb = columnCache.get(db);
  if (!perDb) {
    perDb = new Map();
    columnCache.set(db, perDb);
  }
  const cached = perDb.get(table);
  if (cached && cached.schemaVersion === version) return cached.columns;
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>;
  const columns = new Set(rows.map(r => r.name));
  perDb.set(table, { schemaVersion: version, columns });
  return columns;
}

/** A row reduced to the target table's columns, and the keys left out. */
export interface KnownColumnsRow {
  readonly row: Record<string, unknown>;
  readonly ignored: readonly string[];
}

/** Keep only the keys of `row` that are columns of `table`. */
export function keepKnownColumns(
  db: SqliteDatabase, table: string, row: Record<string, unknown>,
): KnownColumnsRow {
  const columns = tableColumns(db, table);
  const kept: Record<string, unknown> = {};
  const ignored: string[] = [];
  for (const key of Object.keys(row)) {
    if (columns.has(key)) kept[key] = row[key];
    else ignored.push(key);
  }
  return { row: kept, ignored };
}

/** A qe_patterns row with cleaned text, and whether cleaning changed it. */
export interface CleanedPatternRow {
  readonly row: Record<string, unknown>;
  readonly changed: boolean;
}

/**
 * Clean and bound a qe_patterns row's `name` (80) and `description` (300).
 * Only string values are cleaned; a missing or null field stays as it is.
 */
export function cleanPatternRowText(row: Record<string, unknown>): CleanedPatternRow {
  const cleaned = { ...row };
  let changed = false;
  if (typeof row.name === 'string') {
    cleaned.name = sanitizePatternName(row.name);
    changed ||= cleaned.name !== row.name;
  }
  if (typeof row.description === 'string') {
    cleaned.description = sanitizePatternDescription(row.description);
    changed ||= cleaned.description !== row.description;
  }
  return { row: cleaned, changed };
}

/**
 * A stored qe_patterns row with the same domain and type whose name, once
 * cleaned, equals `cleanName`: a row stored before import cleaning (#1620).
 * SQL narrows the scan to names cleaning could change (longer than the cap,
 * any character outside printable ASCII, or untrimmed/double spaces); the
 * cleaned name is then compared exactly. The oldest such row wins.
 */
export function findPatternByCleanedName(
  db: SqliteDatabase, cleanName: unknown, qeDomain: unknown, patternType: unknown,
): Record<string, unknown> | undefined {
  if (typeof cleanName !== 'string') return undefined;
  const candidates = db.prepare(
    `SELECT * FROM qe_patterns
     WHERE qe_domain IS ? AND pattern_type IS ?
       AND (length(name) > ? OR name GLOB '*[^ -~]*' OR name LIKE ' %' OR name LIKE '% '
            OR instr(name, '  ') > 0)
     ORDER BY rowid`
  ).all(qeDomain ?? null, patternType ?? null, PATTERN_NAME_MAX_LENGTH) as Array<Record<string, unknown>>;
  return candidates.find(c => c.name !== cleanName && sanitizePatternName(c.name) === cleanName);
}

/** Ignored column names listed per table in an import result. */
export const MAX_REPORTED_IGNORED_COLUMNS = 20;

/** What the row guard changed during one import, for the import result. */
export interface ImportGuardSummary {
  /** Keys that are not columns of their table, per table (names cleaned for display). */
  readonly ignoredColumns: Record<string, string[]>;
  /** Rows that had at least one ignored key. */
  readonly rowsWithIgnoredColumns: number;
  /** qe_patterns rows whose name or description was cleaned or shortened. */
  readonly cleanedPatterns: number;
}

/** Collects the guard's changes across the rows of one import. */
export class ImportGuardReport {
  private readonly ignored = new Map<string, Set<string>>();
  private rowsWithIgnored = 0;
  private cleaned = 0;

  /** Record one merged row's ignored keys and text cleaning. */
  record(table: string, ignored: readonly string[] | undefined, cleanedText: boolean | undefined): void {
    if (ignored && ignored.length > 0) {
      this.rowsWithIgnored++;
      let names = this.ignored.get(table);
      if (!names) {
        names = new Set();
        this.ignored.set(table, names);
      }
      for (const key of ignored) {
        if (names.size >= MAX_REPORTED_IGNORED_COLUMNS) break;
        // The key is file content: report it as one clean, bounded line.
        names.add(sanitizeUntrustedText(key, PATTERN_NAME_MAX_LENGTH));
      }
    }
    if (cleanedText) this.cleaned++;
  }

  summary(): ImportGuardSummary {
    const ignoredColumns: Record<string, string[]> = {};
    for (const [table, names] of this.ignored) ignoredColumns[table] = [...names].sort();
    return { ignoredColumns, rowsWithIgnoredColumns: this.rowsWithIgnored, cleanedPatterns: this.cleaned };
  }
}
