/**
 * #1422: patterns for `aqe learning export`, `export-full` and the import
 * duplicate checks, read from memory.db without writing to it.
 *
 * These commands used to start the learning system, which on a database it
 * had not seen yet loads pre-trained patterns and runs cross-domain seeding:
 * an export of a fresh project wrote 70 patterns. A read-only connection
 * returns the same set the empty-query search did (every pattern, up to the
 * limit, optionally of one domain).
 */
import { existsSync } from 'node:fs';
import { openDatabase } from '../../shared/safe-db.js';
import { patternFromRow, type PatternRow } from '../../learning/sqlite-persistence.js';
import type { QEDomain, QEPattern } from '../../learning/qe-patterns.js';
import { sanitizePatternName } from '../../shared/security/untrusted-text.js';

type QEPatternTier = 'short-term' | 'long-term';

export const EXPORT_PATTERN_LIMIT = 10000;

export function readPatternsReadOnly(dbPath: string, domain?: string, limit = EXPORT_PATTERN_LIMIT): QEPattern[] {
  if (!existsSync(dbPath)) return [];
  const db = openDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'qe_patterns'").get();
    if (!table) return [];
    const rows = (domain
      ? db.prepare('SELECT * FROM qe_patterns WHERE qe_domain = ? ORDER BY quality_score DESC LIMIT ?').all(domain, limit)
      : db.prepare('SELECT * FROM qe_patterns ORDER BY quality_score DESC LIMIT ?').all(limit)) as PatternRow[];
    // The pattern cache the export used to read kept only these two tiers.
    return rows.map(patternFromRow).map(p => ({ ...p, tier: tierOf(p.tier) }));
  } finally {
    db.close();
  }
}

function tierOf(tier: unknown): QEPatternTier {
  return tier === 'long-term' ? 'long-term' : 'short-term';
}

/**
 * #1421: the exported domain, when it is a domain name. Import passes it to
 * storePattern; without it the domain was re-derived from the pattern type, so
 * a round trip stored the pattern again in another domain. Stored domains are
 * not only the QE domain list (agent and hook paths write e.g. `general`).
 */
export function importedDomain(value: unknown): QEDomain | undefined {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value as QEDomain : undefined;
}

/**
 * The lowest confidence PatternStore and RvfPatternStore accept (their
 * default `minConfidence`). An update sends the existing row's confidence
 * through that check, so a row that decayed below it is raised to it;
 * otherwise the import would skip the row.
 */
export const MIN_STORE_CONFIDENCE = 0.3;

/** The columns an import needs to match a stored row (the upsert key, tier and confidence). */
export interface StoredPatternKey {
  name: string;
  qeDomain: string;
  patternType: string;
  tier: unknown;
  confidence: number;
}

/**
 * #1421: every stored row's key, without the export's row limit: a row the
 * import does not see would be stored as new, and the upsert would reset its
 * tier and confidence.
 */
export function readImportTargets(dbPath: string): ImportTargets {
  if (!existsSync(dbPath)) return new ImportTargets([]);
  const db = openDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'qe_patterns'").get();
    if (!table) return new ImportTargets([]);
    // A column an older schema lacks reads as NULL (tier and confidence then fall back).
    const present = new Set((db.prepare('PRAGMA table_info(qe_patterns)').all() as Array<{ name: string }>).map(c => c.name));
    const column = (name: string, as: string) => `${present.has(name) ? name : 'NULL'} AS ${as}`;
    const rows = db.prepare(`SELECT ${[
      column('name', 'name'), column('qe_domain', 'qeDomain'), column('pattern_type', 'patternType'),
      column('tier', 'tier'), column('confidence', 'confidence'),
    ].join(', ')} FROM qe_patterns`).all() as StoredPatternKey[];
    return new ImportTargets(rows);
  } finally {
    db.close();
  }
}

/** What storePattern needs so an imported pattern updates the row it matches. */
export interface ImportTarget {
  qeDomain?: QEDomain;
  /** A row with the same name, domain and type exists: the import updates it. */
  exists: boolean;
  /** The existing row's tier and confidence, kept on update (the upsert would reset them). */
  tier?: QEPatternTier;
  confidence?: number;
  /**
   * #1620: set when the matched row's stored name differs from the (cleaned)
   * imported name: a row stored before import cleaning (#1611). Storing under
   * this name updates that row instead of adding a second one.
   */
  storedName?: string;
}

/**
 * #1421: the rows an import updates. Keyed like the qe_patterns upsert
 * (name, qe_domain, pattern_type). A file without a domain (older exports)
 * matches the one existing row with that name and type, if there is exactly one.
 *
 * #1620: imported names are cleaned (#1611), so a row stored before that with
 * a name cleaning changes is also found by its cleaned name, when no row has
 * the cleaned name itself.
 */
export class ImportTargets {
  private readonly byKey = new Map<string, StoredPatternKey>();
  private readonly byNameType = new Map<string, StoredPatternKey[]>();
  private readonly byCleanKey = new Map<string, StoredPatternKey>();
  private readonly byCleanNameType = new Map<string, StoredPatternKey[]>();

  constructor(existing: StoredPatternKey[]) {
    for (const p of existing) {
      this.byKey.set(key(p.name, p.qeDomain, p.patternType), p);
      const nameType = key(p.name, '', p.patternType);
      this.byNameType.set(nameType, [...(this.byNameType.get(nameType) ?? []), p]);
      const clean = typeof p.name === 'string' ? sanitizePatternName(p.name) : p.name;
      if (clean === p.name) continue;
      // The oldest row (first read) wins when several clean to the same key.
      const cleanKey = key(clean, p.qeDomain, p.patternType);
      if (!this.byCleanKey.has(cleanKey)) this.byCleanKey.set(cleanKey, p);
      const cleanNameType = key(clean, '', p.patternType);
      this.byCleanNameType.set(cleanNameType, [...(this.byCleanNameType.get(cleanNameType) ?? []), p]);
    }
  }

  /** How many stored rows the import can match. */
  get size(): number {
    return this.byKey.size;
  }

  resolve(name: unknown, patternType: unknown, exportedDomain: unknown): ImportTarget {
    const domain = importedDomain(exportedDomain);
    const match = domain
      ? this.byKey.get(key(name, domain, patternType)) ?? this.byCleanKey.get(key(name, domain, patternType))
      : singleOrNone(this.byNameType.get(key(name, '', patternType)))
        ?? singleOrNone(this.byCleanNameType.get(key(name, '', patternType)));
    if (!match) return { qeDomain: domain, exists: false };
    const confidence = typeof match.confidence === 'number' && Number.isFinite(match.confidence)
      ? Math.max(match.confidence, MIN_STORE_CONFIDENCE) : undefined;
    const found: ImportTarget = { qeDomain: match.qeDomain as QEDomain, exists: true, tier: tierOf(match.tier), confidence };
    if (match.name !== name) found.storedName = match.name;
    return found;
  }
}

function key(name: unknown, domain: unknown, patternType: unknown): string {
  return JSON.stringify([name, domain, patternType]);
}

function singleOrNone<T>(items: T[] | undefined): T | undefined {
  return items && items.length === 1 ? items[0] : undefined;
}
