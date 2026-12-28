/**
 * SQLite Persistence Layer for QE ReasoningBank
 * ADR-021: QE ReasoningBank for Pattern Learning
 * ADR-046: Unified Persistence (uses UnifiedMemoryManager when available)
 *
 * Uses better-sqlite3 for real, performant SQLite persistence.
 * Features:
 * - ACID transactions
 * - Prepared statements for performance
 * - BLOB storage for embeddings
 * - JSON storage for pattern data
 * - Unified storage via UnifiedMemoryManager (ADR-046)
 */

import type { SqliteDatabase as DatabaseType, SqliteStatement as Statement } from '../shared/sqlite-types.js';
import { openDatabase } from '../shared/safe-db.js';
import { v4 as uuidv4 } from 'uuid';
import { safeJsonParse } from '../shared/safe-json.js';
import { toErrorMessage } from '../shared/error-utils.js';
import type { QEPattern, QEDomain, QEPatternType } from './qe-patterns.js';
import { getUnifiedMemory, type UnifiedMemoryManager } from '../kernel/unified-memory.js';
import { QE_PATTERNS_FTS_SCHEMA } from '../kernel/unified-memory-schemas.js';
import { ensurePatternFtsInSync } from '../kernel/pattern-fts-self-heal.js';
import {
  computeBatchEmbeddings,
  getEmbeddingDimension,
  isUsingEndpoint,
  getActiveEmbeddingSpaceIdentity,
} from './real-embeddings.js';
import {
  EMBEDDING_SPACE_CANARY,
  inspectEmbeddingSpaceRows,
  type EmbeddingSpaceDiagnostics,
} from './embedding-space.js';
import { recordPatternUsage } from './pattern-usage-recorder.js';
import { MEASURED_USAGE_SQL, USAGE_RUN_SQL } from './usage-outcome.js';
import { OBSERVED_ROUTING_OUTCOME_SQL } from '../routing/routing-outcomes-migration.js';
import { legacyHookUsageColumnsSql } from './hook-outcome-provenance.js';
import { RVF_REINDEX_QUEUE_TABLE, ensureRvfReindexQueueSchema } from './rvf-reindex-queue.js';
export { RVF_REINDEX_QUEUE_TABLE, ensureRvfReindexQueueSchema } from './rvf-reindex-queue.js';

/**
 * SQLite persistence configuration
 */
export interface SQLitePersistenceConfig {
  /** Database file path (ignored when useUnified=true) */
  dbPath: string;

  /** Enable WAL mode for better concurrency (ignored when useUnified=true) */
  walMode: boolean;

  /** Memory-mapped I/O size in bytes (ignored when useUnified=true) */
  mmapSize: number;

  /** Cache size in pages (-ve = KB) (ignored when useUnified=true) */
  cacheSize: number;

  /** Enable foreign keys (ignored when useUnified=true) */
  foreignKeys: boolean;

  /**
   * Use UnifiedMemoryManager instead of separate database (ADR-046)
   * When true, uses shared .agentic-qe/memory.db
   * When false, creates separate .agentic-qe/memory.db (legacy)
   * @default true
   */
  useUnified: boolean;
}

export const DEFAULT_SQLITE_CONFIG: SQLitePersistenceConfig = {
  // LEGACY: Ignored when useUnified=true (the default). All data goes to memory.db
  dbPath: '.agentic-qe/memory.db',
  walMode: true,
  mmapSize: 256 * 1024 * 1024, // 256MB
  cacheSize: -64000, // 64MB
  foreignKeys: true,
  useUnified: true, // ADR-046: Use unified storage (memory.db) by default
};

/**
 * Database row structure for pattern queries
 */
export interface PatternRow {
  id: string;
  pattern_type: string;
  qe_domain: string;
  domain: string;
  name: string;
  description: string;
  confidence: number;
  usage_count: number;
  success_rate: number;
  quality_score: number;
  tier: string;
  template_json: string;
  context_json: string;
  created_at: string;
  last_used_at: string | null;
  successful_uses: number;
  // Embedding fields (from JOIN)
  embedding?: Buffer;
  dimension?: number;
  // Token tracking fields (ADR-042)
  tokens_used?: number;
  input_tokens?: number;
  output_tokens?: number;
  latency_ms?: number;
  reusable?: number;
  reuse_count?: number;
  average_token_savings?: number;
  total_tokens_saved?: number;
  // #1501: legacy hook fan-out usage (read-time subquery columns)
  legacy_hook_uses?: number;
  legacy_hook_successes?: number;
}

/** A qe_patterns row as a QEPattern (also used by read-only readers, #1422). */
export function patternFromRow(row: PatternRow): QEPattern {
  let embedding: number[] | undefined;
  if (row.embedding) {
    embedding = Array.from(
      new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.dimension)
    );
  }

  return {
    id: row.id,
    patternType: row.pattern_type as QEPatternType,
    qeDomain: row.qe_domain as QEDomain,
    domain: row.domain as import('../shared/types/index.js').DomainName,
    name: row.name,
    description: row.description,
    confidence: row.confidence,
    usageCount: row.usage_count,
    successRate: row.success_rate,
    qualityScore: row.quality_score,
    tier: row.tier as 'short-term' | 'long-term',
    template: safeJsonParse(row.template_json || '{}'),
    context: safeJsonParse(row.context_json || '{}'),
    createdAt: new Date(row.created_at),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : new Date(row.created_at),
    successfulUses: row.successful_uses,
    embedding,
    // Token tracking fields (ADR-042)
    tokensUsed: row.tokens_used,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    latencyMs: row.latency_ms,
    reusable: row.reusable === 1,
    reuseCount: row.reuse_count || 0,
    averageTokenSavings: row.average_token_savings || 0,
    totalTokensSaved: row.total_tokens_saved,
    // #1501: promotion leaves legacy hook fan-out uses out
    ...((row.legacy_hook_uses ?? 0) > 0
      ? { legacyHookUsage: { uses: row.legacy_hook_uses ?? 0, successes: row.legacy_hook_successes ?? 0 } }
      : {}),
  };
}

/**
 * Database row structure for embedding queries
 */
interface EmbeddingRow {
  pattern_id: string;
  embedding: Buffer;
  dimension: number;
  space_id: string | null;
}

/**
 * Database row structure for statistics queries
 */
interface CountRow {
  count: number;
}

interface DomainCountRow {
  qe_domain: string;
  count: number;
}

interface TierCountRow {
  tier: string;
  count: number;
}

/**
 * Hash-based embedding generation (no ONNX dependency).
 * Deterministic: same text always produces the same embedding.
 * FALLBACK ONLY — real embeddings use all-MiniLM-L6-v2 via computeBatchEmbeddings().
 * Kept for environments where ONNX/@xenova/transformers is unavailable.
 */
export function hashEmbedding(text: string, dimension: number = 384): number[] {
  const embedding = new Array(dimension).fill(0);
  const normalized = text.toLowerCase().trim();

  // Multiple hash passes for better distribution
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < normalized.length; i++) {
      const charCode = normalized.charCodeAt(i);
      const idx = (charCode * (i + 1) * (pass + 1)) % dimension;
      embedding[idx] += Math.sin(charCode * (pass + 1)) / (i + 1);
    }
  }

  // Normalize to unit vector
  const magnitude = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
  if (magnitude > 0) {
    for (let i = 0; i < dimension; i++) {
      embedding[i] /= magnitude;
    }
  }

  return embedding;
}

/**
 * Lowercased letter/digit tokens with diacritics removed, approximating the
 * FTS5 unicode61 tokenizer so query terms and stored text compare alike.
 */
function ftsTokens(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * #1388: the upsert replaces context_json, but keeps an existing curation
 * marker (a person imported or stored the pattern) when the incoming context
 * has none and the template is unchanged, so a later automatic store of the
 * same content cannot silently uncurate it. Changed content drops the marker
 * and must earn its trust again. (SET expressions read the row's old values.)
 */
const UPSERT_CONTEXT_SQL = `CASE
  WHEN json_valid(qe_patterns.context_json) AND json_extract(qe_patterns.context_json, '$.curation') IS NOT NULL
   AND qe_patterns.template_json IS excluded.template_json
   AND json_valid(excluded.context_json) AND json_extract(excluded.context_json, '$.curation') IS NULL
  THEN json_set(excluded.context_json, '$.curation', json_extract(qe_patterns.context_json, '$.curation'))
  ELSE excluded.context_json END`;

/** #1585: warn once per process when the re-index queue schema is deferred (several stores may open). */
let rvfQueueDeferralWarned = false;

/**
 * SQLite-based pattern persistence
 */
export class SQLitePatternStore {
  private db: DatabaseType | null = null;
  private readonly config: SQLitePersistenceConfig;
  private prepared: Map<string, Statement> = new Map();
  private initialized = false;
  private unifiedMemory: UnifiedMemoryManager | null = null;

  constructor(config: Partial<SQLitePersistenceConfig> = {}) {
    this.config = { ...DEFAULT_SQLITE_CONFIG, ...config };
  }

  /** Expose the underlying database for cross-module schema extensions (R8 citations, R3 deltas) */
  getDatabase(): DatabaseType | null {
    return this.db;
  }

  /**
   * Run a write through the shared connection's writeWhenUnlocked queue
   * (#1274), so a locked memory.db does not freeze the MCP server's event
   * loop. On a private connection (useUnified: false) the write runs now.
   */
  writeWhenUnlocked<T>(fn: () => T): Promise<T> {
    return this.unifiedMemory
      ? this.unifiedMemory.writeWhenUnlocked(fn)
      : new Promise<T>((resolve) => resolve(fn()));
  }

  /**
   * Initialize the database
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      if (this.config.useUnified) {
        // ADR-046: Use unified storage via UnifiedMemoryManager
        this.unifiedMemory = getUnifiedMemory();
        await this.unifiedMemory.initialize();
        this.db = this.unifiedMemory.getDatabase();
        // Schema is already created by UnifiedMemoryManager (v4 migration)
        console.log(`[SQLitePatternStore] Using unified storage: ${this.unifiedMemory.getDbPath()}`);
      } else {
        // Legacy: Create separate database
        const path = await import('path');
        const fs = await import('fs');
        const dir = path.dirname(this.config.dbPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }

        // Open database (openDatabase sets WAL + busy_timeout)
        this.db = openDatabase(this.config.dbPath);

        // Configure for performance
        this.db.pragma(`mmap_size = ${this.config.mmapSize}`);
        this.db.pragma(`cache_size = ${this.config.cacheSize}`);
        if (this.config.foreignKeys) {
          this.db.pragma('foreign_keys = ON');
        }

        // Unified mode heals on UnifiedMemoryManager open; legacy DBs get the
        // same repair. Runs BEFORE createSchema so a missing trigger is still
        // observable (createSchema would silently recreate it without
        // rebuilding the drifted index). No-op on a fresh DB.
        ensurePatternFtsInSync(this.db, { logPrefix: '[SQLitePatternStore]' });

        // Create schema (only for legacy mode)
        this.createSchema();
        console.log(`[SQLitePatternStore] Initialized (legacy): ${this.config.dbPath}`);
      }

      // Run deduplication migration (one-time, idempotent)
      this.deduplicatePatterns();

      // Legacy rows remain NULL/unverified; only new writes receive provenance.
      this.ensureEmbeddingSpaceSchema();

      // Prepare statements
      this.prepareStatements();

      this.initialized = true;
    } catch (error) {
      throw new Error(`Failed to initialize SQLite: ${toErrorMessage(error)}`);
    }
  }

  /**
   * Create database schema
   */
  private createSchema(): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.exec(`
      -- QE Patterns table
      CREATE TABLE IF NOT EXISTS qe_patterns (
        id TEXT PRIMARY KEY,
        pattern_type TEXT NOT NULL,
        qe_domain TEXT NOT NULL,
        domain TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        confidence REAL DEFAULT 0.5,
        usage_count INTEGER DEFAULT 0,
        success_rate REAL DEFAULT 0.0,
        quality_score REAL DEFAULT 0.0,
        tier TEXT DEFAULT 'short-term',
        template_json TEXT,
        context_json TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        last_used_at TEXT,
        successful_uses INTEGER DEFAULT 0
      );

      -- Pattern embeddings table (BLOB storage for vectors)
      CREATE TABLE IF NOT EXISTS qe_pattern_embeddings (
        pattern_id TEXT PRIMARY KEY,
        embedding BLOB NOT NULL,
        dimension INTEGER NOT NULL,
        model TEXT DEFAULT 'all-MiniLM-L6-v2',
        space_id TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (pattern_id) REFERENCES qe_patterns(id) ON DELETE CASCADE
      );

      -- Pattern usage history
      CREATE TABLE IF NOT EXISTS qe_pattern_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern_id TEXT NOT NULL,
        success INTEGER NOT NULL,
        metrics_json TEXT,
        feedback TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );

      -- Learning trajectories
      CREATE TABLE IF NOT EXISTS qe_trajectories (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        agent TEXT,
        domain TEXT,
        started_at TEXT DEFAULT (datetime('now')),
        ended_at TEXT,
        success INTEGER,
        steps_json TEXT,
        metadata_json TEXT
      );

      -- Pattern reuse tracking (ADR Phase 5.4)
      CREATE TABLE IF NOT EXISTS qe_pattern_reuse (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern_id TEXT NOT NULL,
        task_description TEXT NOT NULL,
        similarity_score REAL NOT NULL,
        was_reused INTEGER DEFAULT 0,
        tokens_saved INTEGER DEFAULT 0,
        routing_context_json TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (pattern_id) REFERENCES qe_patterns(id) ON DELETE CASCADE
      );

      -- Agent co-execution tracking (Issue #342 Item 3)
      CREATE TABLE IF NOT EXISTS qe_agent_co_execution (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_a TEXT NOT NULL,
        agent_b TEXT NOT NULL,
        domain TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 0,
        task_description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_co_exec_agents
        ON qe_agent_co_execution(agent_a, agent_b);
      CREATE INDEX IF NOT EXISTS idx_co_exec_domain
        ON qe_agent_co_execution(domain);

      -- Unique constraint to prevent duplicate patterns
      CREATE UNIQUE INDEX IF NOT EXISTS idx_patterns_unique_name_domain_type
        ON qe_patterns(name, qe_domain, pattern_type);

      -- FTS5 full-text search index + sync triggers (shared DDL)
      ${QE_PATTERNS_FTS_SCHEMA}

      -- Indexes for performance
      CREATE INDEX IF NOT EXISTS idx_patterns_domain ON qe_patterns(qe_domain);
      CREATE INDEX IF NOT EXISTS idx_patterns_type ON qe_patterns(pattern_type);
      CREATE INDEX IF NOT EXISTS idx_patterns_tier ON qe_patterns(tier);
      CREATE INDEX IF NOT EXISTS idx_patterns_quality ON qe_patterns(quality_score DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_pattern ON qe_pattern_usage(pattern_id);
      CREATE INDEX IF NOT EXISTS idx_trajectories_domain ON qe_trajectories(domain);
      CREATE INDEX IF NOT EXISTS idx_pattern_reuse_pattern ON qe_pattern_reuse(pattern_id);
      CREATE INDEX IF NOT EXISTS idx_pattern_reuse_created ON qe_pattern_reuse(created_at);
    `);
  }

  /**
   * Deduplicate existing patterns (one-time migration).
   * Keeps the row with the highest quality_score for each (name, qe_domain, pattern_type) triple.
   */
  private deduplicatePatterns(): void {
    if (!this.db) return;
    deduplicateQePatterns(this.db);
  }

  /**
   * Prepare commonly used statements
   */
  private ensureEmbeddingSpaceSchema(): void {
    if (!this.db) throw new Error('Database not initialized');
    ensurePatternEmbeddingSpaceSchema(this.db);
    // #1585: installing the queue and its triggers is a write (the MCP server
    // runs it in its startup step). Here it may meet a lock held past
    // busy_timeout, or a read-only database file; neither may fail the
    // pattern store. Retried on the next start. Until then the queue reads
    // as empty, and a vector rewrite by a
    // writer that relies on the triggers is not queued (as before #1585).
    try {
      ensureRvfReindexQueueSchema(this.db);
    } catch (error) {
      if (!rvfQueueDeferralWarned) {
        rvfQueueDeferralWarned = true;
        console.warn(`[SQLitePatternStore] RVF re-index queue schema deferred to a later start: ${toErrorMessage(error)}`);
      }
    }
  }

  private hasRvfReindexQueue(): boolean {
    return this.db?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(RVF_REINDEX_QUEUE_TABLE) !== undefined;
  }

  private prepareStatements(): void {
    if (!this.db) throw new Error('Database not initialized');

    // Two insert statements to handle both conflict types:
    // 1. Primary key conflict (same id) — update metadata only, preserve stats
    // 2. Unique index conflict (same name+domain+type, different id) — update metadata only
    this.prepared.set('insertPattern', this.db.prepare(`
      INSERT INTO qe_patterns (
        id, pattern_type, qe_domain, domain, name, description,
        confidence, tier, template_json, context_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        confidence = excluded.confidence,
        tier = excluded.tier,
        template_json = excluded.template_json,
        context_json = ${UPSERT_CONTEXT_SQL},
        updated_at = datetime('now')
      ON CONFLICT(name, qe_domain, pattern_type) DO UPDATE SET
        confidence = excluded.confidence,
        tier = excluded.tier,
        template_json = excluded.template_json,
        context_json = ${UPSERT_CONTEXT_SQL},
        updated_at = datetime('now')
    `));

    this.prepared.set('insertEmbedding', this.db.prepare(`
      INSERT OR REPLACE INTO qe_pattern_embeddings (pattern_id, embedding, dimension, model, space_id)
      VALUES (?, ?, ?, ?, ?)
    `));

    this.prepared.set('getPattern', this.db.prepare(`
      SELECT * FROM qe_patterns WHERE id = ?
    `));

    this.prepared.set('getPatternWithEmbedding', this.db.prepare(`
      SELECT p.*, e.embedding, e.dimension, e.space_id, ${legacyHookUsageColumnsSql('p')}
      FROM qe_patterns p
      LEFT JOIN qe_pattern_embeddings e ON p.id = e.pattern_id
      WHERE p.id = ?
    `));

    this.prepared.set('updatePattern', this.db.prepare(`
      UPDATE qe_patterns SET
        usage_count = usage_count + 1,
        successful_uses = successful_uses + ?,
        success_rate = CAST(successful_uses + ? AS REAL) / CAST(usage_count + 1 AS REAL),
        quality_score = ?,
        last_used_at = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ?
    `));

    this.prepared.set('promotePattern', this.db.prepare(`
      UPDATE qe_patterns SET tier = 'long-term', updated_at = datetime('now')
      WHERE id = ?
    `));

    this.prepared.set('insertUsage', this.db.prepare(`
      INSERT INTO qe_pattern_usage (pattern_id, success, metrics_json, feedback)
      VALUES (?, ?, ?, ?)
    `));

    this.prepared.set('getAllPatterns', this.db.prepare(`
      SELECT p.*, ${legacyHookUsageColumnsSql('p')} FROM qe_patterns p ORDER BY p.quality_score DESC LIMIT ?
    `));

    this.prepared.set('getPatternsByDomain', this.db.prepare(`
      SELECT p.*, ${legacyHookUsageColumnsSql('p')} FROM qe_patterns p WHERE p.qe_domain = ? ORDER BY p.quality_score DESC LIMIT ?
    `));

    this.prepared.set('getAllEmbeddings', this.db.prepare(`
      SELECT pattern_id, embedding, dimension, space_id FROM qe_pattern_embeddings
    `));

    // Recent-first variant used by the RVF backfill path. Order by
    // qe_patterns.last_used_at (then created_at) so the bounded backfill keeps
    // the most actively-used patterns when the cap is hit.
    this.prepared.set('getRecentEmbeddings', this.db.prepare(`
      SELECT e.pattern_id, e.embedding, e.dimension, e.space_id
        FROM qe_pattern_embeddings e
        LEFT JOIN qe_patterns p ON p.id = e.pattern_id
       ORDER BY COALESCE(p.last_used_at, p.created_at, e.created_at) DESC
       LIMIT ?
    `));

    // #1188: same, one embedding space only, so other-space and NULL-space
    // rows do not use up the backfill cap.
    this.prepared.set('getRecentEmbeddingsInSpace', this.db.prepare(`
      SELECT e.pattern_id, e.embedding, e.dimension, e.space_id
        FROM qe_pattern_embeddings e
        LEFT JOIN qe_patterns p ON p.id = e.pattern_id
       WHERE e.space_id = ?
       ORDER BY COALESCE(p.last_used_at, p.created_at, e.created_at) DESC
       LIMIT ?
    `));

    this.prepared.set('countPatterns', this.db.prepare(`
      SELECT COUNT(*) as count FROM qe_patterns
    `));

    this.prepared.set('countByDomain', this.db.prepare(`
      SELECT qe_domain, COUNT(*) as count FROM qe_patterns GROUP BY qe_domain
    `));
  }

  /**
   * Store a pattern
   */
  storePattern(pattern: QEPattern, embedding?: number[], embeddingSpaceId?: string): string {
    if (!this.db) throw new Error('Database not initialized');

    const id = pattern.id || uuidv4();
    const insertPattern = this.prepared.get('insertPattern');
    const insertEmbedding = this.prepared.get('insertEmbedding');

    if (!insertPattern || !insertEmbedding) {
      throw new Error('Prepared statements not ready');
    }

    let actualId = id;

    // Use transaction for atomicity
    const transaction = this.db.transaction(() => {
      insertPattern.run(
        id,
        pattern.patternType,
        pattern.qeDomain,
        pattern.domain,
        pattern.name,
        pattern.description || '',
        pattern.confidence,
        pattern.tier || 'short-term',
        JSON.stringify(pattern.template),
        JSON.stringify(pattern.context)
      );

      // #447: ON CONFLICT(name, qe_domain, pattern_type) preserves the
      // existing row's id instead of `id`. Resolve the actual id BEFORE
      // inserting the embedding — qe_pattern_embeddings.pattern_id has a
      // FOREIGN KEY on qe_patterns(id), so inserting under the discarded
      // `id` (no such row) throws "FOREIGN KEY constraint failed".
      const actualRow = this.db!
        .prepare('SELECT id FROM qe_patterns WHERE name = ? AND qe_domain = ? AND pattern_type = ?')
        .get(pattern.name, pattern.qeDomain ?? '', pattern.patternType ?? '') as { id: string } | undefined;
      actualId = actualRow ? actualRow.id : id;

      if (embedding) {
        const spaceId = embeddingSpaceId ?? getActiveEmbeddingSpaceIdentity()?.spaceId;
        if (!spaceId) {
          throw new Error('VECTOR_SPACE_UNVERIFIED: refusing to persist an embedding without runtime provenance');
        }
        // Store embedding as BLOB (Float32Array)
        const buffer = Buffer.from(new Float32Array(embedding).buffer);
        insertEmbedding.run(actualId, buffer, embedding.length, 'all-MiniLM-L6-v2', spaceId);
      }
    });

    transaction();

    return actualId;
  }

  /**
   * Get a pattern by ID
   */
  getPattern(id: string): QEPattern | null {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.prepared.get('getPatternWithEmbedding');
    if (!stmt) throw new Error('Prepared statement not ready');

    const row = stmt.get(id) as PatternRow | undefined;
    if (!row) return null;

    return this.rowToPattern(row);
  }

  /**
   * Get all patterns with optional domain filter
   */
  getPatterns(options: { domain?: QEDomain; limit?: number } = {}): QEPattern[] {
    if (!this.db) throw new Error('Database not initialized');

    const limit = options.limit || 1000;
    let stmt: Statement;
    let rows: PatternRow[];

    if (options.domain) {
      stmt = this.prepared.get('getPatternsByDomain')!;
      rows = stmt.all(options.domain, limit) as PatternRow[];
    } else {
      stmt = this.prepared.get('getAllPatterns')!;
      rows = stmt.all(limit) as PatternRow[];
    }

    return rows.map(row => this.rowToPattern(row));
  }

  /**
   * FTS5 full-text search for patterns.
   * Returns pattern IDs with BM25 relevance scores. `phrase` marks hits that
   * also contain the whole query as a phrase (near-duplicate evidence).
   * `coverage` is the fraction of distinct query terms the hit contains: an
   * absolute measure, unlike `ftsScore`, which is relative to the best hit.
   */
  searchFTS(query: string, limit: number = 20): Array<{ id: string; ftsScore: number; phrase: boolean; coverage: number }> {
    if (!this.db) throw new Error('Database not initialized');
    if (!query.trim()) return [];

    // #653: match any query term (BM25 ranks docs matching more/rarer terms
    // higher). A whole-query phrase almost never matched sentence-style task
    // queries. Terms are letters/digits only, quoted, so FTS5 syntax can't leak in.
    const terms = [...new Set(ftsTokens(query))]
      .filter(term => term.length >= 2)
      .slice(0, 32);
    if (terms.length === 0) return [];
    const sanitized = terms.map(term => `"${term}"`).join(' OR ');

    const start = performance.now();
    try {
      const rows = this.db.prepare(`
        SELECT p.id, rank AS fts_score, p.name, p.description, p.pattern_type, p.qe_domain
        FROM qe_patterns_fts fts
        JOIN qe_patterns p ON p.rowid = fts.rowid
        WHERE qe_patterns_fts MATCH ?
        ORDER BY rank
        LIMIT ?
      `).all(sanitized, limit) as Array<{
        id: string; fts_score: number; name: string | null; description: string | null;
        pattern_type: string | null; qe_domain: string | null;
      }>;

      const elapsed = performance.now() - start;
      if (elapsed > 50) {
        console.warn(`[FTS5] searchFTS took ${elapsed.toFixed(1)}ms (results=${rows.length})`);
      }
      this._lastFtsLatencyMs = elapsed;

      // FTS5 rank is negative (lower = better), normalize to 0..1
      // Use Math.max(maxScore, 1.0) to prevent single-result inflation:
      // without this, a single FTS5 result always normalizes to 1.0
      const maxAbsScore = Math.max(...rows.map(r => Math.abs(r.fts_score)), 1.0);
      const phraseIds = rows.length > 0 ? this.searchFTSPhraseIds(query, limit) : new Set<string>();
      return rows.map(r => {
        const docTerms = new Set(ftsTokens(
          [r.name, r.description, r.pattern_type, r.qe_domain].filter(Boolean).join(' '),
        ));
        const matched = terms.filter(term => docTerms.has(term)).length;
        return {
          id: r.id,
          ftsScore: Math.abs(r.fts_score) / maxAbsScore,
          phrase: phraseIds.has(r.id),
          coverage: matched / terms.length,
        };
      });
    } catch {
      // FTS5 table may not exist yet (unified DB migrated before schema update)
      return [];
    }
  }

  /** IDs whose FTS5 text contains the whole query as one phrase. */
  private searchFTSPhraseIds(query: string, limit: number): Set<string> {
    // Whole query quoted as one phrase, internal quotes escaped (FTS5 syntax-safe)
    const phrase = '"' + query.replace(/"/g, '""') + '"';
    try {
      const rows = this.db!.prepare(`
        SELECT p.id FROM qe_patterns_fts fts
        JOIN qe_patterns p ON p.rowid = fts.rowid
        WHERE qe_patterns_fts MATCH ?
        LIMIT ?
      `).all(phrase, limit) as Array<{ id: string }>;
      return new Set(rows.map(r => r.id));
    } catch {
      return new Set();
    }
  }

  /** Last FTS5 search latency in ms, for instrumentation */
  private _lastFtsLatencyMs = 0;
  get lastFtsLatencyMs(): number { return this._lastFtsLatencyMs; }

  /**
   * Ghost pattern check: find patterns in SQLite that have no embeddings.
   * Used by aqe_health to detect data integrity issues.
   */
  getGhostPatternCount(): { total: number; withoutEmbeddings: number; sampleGhostIds: string[] } {
    if (!this.db) throw new Error('Database not initialized');
    return countPatternEmbeddingCoverage(this.db);
  }

  /**
   * Get all embeddings for HNSW indexing
   */
  getAllEmbeddings(): Array<{ patternId: string; embedding: number[]; spaceId: string | null }> {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.prepared.get('getAllEmbeddings');
    if (!stmt) throw new Error('Prepared statement not ready');

    const rows = stmt.all() as EmbeddingRow[];
    return rows.map(row => ({
      patternId: row.pattern_id,
      embedding: Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.dimension)),
      spaceId: row.space_id,
    }));
  }

  /**
   * Pattern ids that have a stored vector in `spaceId` (#981 review B2: find
   * vectors the RVF index is missing). Unordered by default, which is a plain
   * indexed scan; `ordered` returns most recently used first (join + sort),
   * which the reconcile only needs when more ids are missing than one pass ingests.
   */
  getEmbeddingIdsInSpace(spaceId: string, options: { ordered?: boolean } = {}): string[] {
    if (!this.db) throw new Error('Database not initialized');
    const sql = options.ordered
      ? `SELECT e.pattern_id
           FROM qe_pattern_embeddings e
           LEFT JOIN qe_patterns p ON p.id = e.pattern_id
          WHERE e.space_id = ?
          ORDER BY COALESCE(p.last_used_at, p.created_at, e.created_at) DESC`
      : 'SELECT pattern_id FROM qe_pattern_embeddings WHERE space_id = ?';
    const rows = this.db.prepare(sql).all(spaceId) as Array<{ pattern_id: string }>;
    return rows.map(row => row.pattern_id);
  }

  /** Stored vectors for the given pattern ids (#981 review B2). */
  getEmbeddingsByIds(ids: string[]): Array<{ patternId: string; embedding: number[] }> {
    if (!this.db) throw new Error('Database not initialized');
    const out: Array<{ patternId: string; embedding: number[] }> = [];
    const stmt = this.db.prepare(
      'SELECT pattern_id, embedding, dimension, space_id FROM qe_pattern_embeddings WHERE pattern_id = ?',
    );
    for (const id of ids) {
      const row = stmt.get(id) as EmbeddingRow | undefined;
      if (!row) continue;
      out.push({
        patternId: row.pattern_id,
        embedding: Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.dimension)),
      });
    }
    return out;
  }

  /**
   * Get up to `limit` embeddings, most-recently-used first.
   *
   * Used by the RVF backfill path so an operator-truncated patterns.rvf does
   * not trigger an unbounded re-ingest of every historical embedding (which
   * is what reproduces the "regrew to 59 GB" pathology after `: > patterns.rvf`).
   *
   * With `spaceId`, only rows recorded in that embedding space are returned
   * (#1188), and the limit applies after that filter.
   */
  getRecentEmbeddings(limit: number, spaceId?: string): Array<{ patternId: string; embedding: number[]; spaceId: string | null }> {
    if (!this.db) throw new Error('Database not initialized');
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1000;

    const stmt = this.prepared.get(spaceId ? 'getRecentEmbeddingsInSpace' : 'getRecentEmbeddings');
    if (!stmt) throw new Error('Prepared statement not ready');

    const rows = (spaceId ? stmt.all(spaceId, cap) : stmt.all(cap)) as EmbeddingRow[];
    return rows.map(row => ({
      patternId: row.pattern_id,
      embedding: Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.dimension)),
      spaceId: row.space_id,
    }));
  }

  /**
   * Stored vectors with no recorded space or a space other than `spaceId` that
   * `backfillEmbeddings()` would re-embed (#1188): same filter, so bench rows
   * and vectors without a pattern row are not counted.
   */
  countEmbeddingsOutsideSpace(spaceId: string): number {
    if (!this.db) throw new Error('Database not initialized');
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM qe_pattern_embeddings e
        JOIN qe_patterns p ON p.id = e.pattern_id
       WHERE (e.space_id IS NULL OR e.space_id <> ?) AND p.id NOT LIKE 'bench-%'
    `).get(spaceId) as { count: number };
    return row.count;
  }

  /** Pattern ids whose stored vector has no recorded space or another space (#1188). */
  getEmbeddingIdsOutsideSpace(spaceId: string): string[] {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db.prepare(
      'SELECT pattern_id FROM qe_pattern_embeddings WHERE space_id IS NULL OR space_id <> ?',
    ).all(spaceId) as Array<{ pattern_id: string }>;
    return rows.map(row => row.pattern_id);
  }

  /** Up to `limit` ids whose SQLite vector was rewritten after the RVF index took it (#1188). */
  getRvfReindexQueue(limit: number): string[] {
    if (!this.db) throw new Error('Database not initialized');
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1000;
    if (!this.hasRvfReindexQueue()) return [];
    const rows = this.db.prepare(
      `SELECT pattern_id FROM ${RVF_REINDEX_QUEUE_TABLE} ORDER BY queued_at, pattern_id LIMIT ?`,
    ).all(cap) as Array<{ pattern_id: string }>;
    return rows.map(row => row.pattern_id);
  }

  clearRvfReindexQueue(ids: string[]): void {
    if (!this.db || ids.length === 0 || !this.hasRvfReindexQueue()) return;
    const stmt = this.db.prepare(`DELETE FROM ${RVF_REINDEX_QUEUE_TABLE} WHERE pattern_id = ?`);
    this.db.transaction(() => { for (const id of ids) stmt.run(id); })();
  }

  getEmbeddingSpaceDiagnostics(activeSpaceId = getActiveEmbeddingSpaceIdentity()?.spaceId ?? null): EmbeddingSpaceDiagnostics {
    if (!this.db) throw new Error('Database not initialized');
    const rows = this.db.prepare('SELECT space_id AS spaceId FROM qe_pattern_embeddings').all() as Array<{ spaceId: string | null }>;
    return inspectEmbeddingSpaceRows(rows, activeSpaceId);
  }

  /**
   * Record pattern usage.
   *
   * Delegates to {@link recordPatternUsage} so the hook path
   * (hooks-dream-learning.ts) and the canonical pattern-store path share a
   * single writer — #486 Gap B. Preserves the previous throw-on-missing
   * contract by checking the helper's `updated` flag.
   */
  recordUsage(
    patternId: string,
    success: boolean,
    metrics?: Record<string, unknown>,
    feedback?: string,
  ): void {
    if (!this.db) throw new Error('Database not initialized');

    const result = recordPatternUsage(this.db, {
      patternId,
      success,
      metrics,
      feedback,
    });

    if (!result.updated) {
      throw new Error(`Pattern not found: ${patternId}`);
    }
  }

  /**
   * Delete a pattern and its related data (embedding, usage history)
   */
  deletePattern(patternId: string): void {
    if (!this.db) throw new Error('Database not initialized');

    const transaction = this.db.transaction(() => {
      this.db!.prepare('DELETE FROM qe_pattern_embeddings WHERE pattern_id = ?').run(patternId);
      this.db!.prepare('DELETE FROM qe_pattern_usage WHERE pattern_id = ?').run(patternId);
      this.db!.prepare('DELETE FROM qe_patterns WHERE id = ?').run(patternId);
    });

    transaction();
  }

  /**
   * Promote pattern to long-term tier
   */
  promotePattern(patternId: string): void {
    if (!this.db) throw new Error('Database not initialized');

    const stmt = this.prepared.get('promotePattern');
    if (!stmt) throw new Error('Prepared statement not ready');

    stmt.run(patternId);
  }

  /**
   * Get statistics
   */
  getStats(): {
    totalPatterns: number;
    byDomain: Record<string, number>;
    byTier: Record<string, number>;
  } {
    if (!this.db) throw new Error('Database not initialized');

    const countStmt = this.prepared.get('countPatterns');
    const domainStmt = this.prepared.get('countByDomain');

    if (!countStmt || !domainStmt) {
      throw new Error('Prepared statements not ready');
    }

    const total = (countStmt.get() as CountRow).count;
    const domainRows = domainStmt.all() as DomainCountRow[];

    const byDomain: Record<string, number> = {};
    for (const row of domainRows) {
      byDomain[row.qe_domain] = row.count;
    }

    // Get tier counts
    const tierRows = this.db.prepare(`
      SELECT tier, COUNT(*) as count FROM qe_patterns GROUP BY tier
    `).all() as TierCountRow[];

    const byTier: Record<string, number> = {};
    for (const row of tierRows) {
      byTier[row.tier] = row.count;
    }

    return { totalPatterns: total, byDomain, byTier };
  }

  /**
   * Aggregate outcome counters used by QEReasoningBank.getStats() as a fallback
   * when the in-memory `this.stats` object is zero — every hook subprocess
   * starts with a fresh counter, so without this fallback observability is
   * always blank (#454).
   *
   * routing_outcomes and qe_pattern_usage live in the same unified memory.db
   * as qe_patterns. avgConfidence/avgSuccessRate return 0 when the source
   * tables are empty rather than NaN.
   *
   * #1129: measuredOutcomes and successfulOutcomes count measured runs (rows
   * tagged outcome 'measured', grouped by runId); unmeasuredOutcomes counts
   * every other usage row. learningOutcomes stays the total row count.
   */
  getAggregateOutcomeStats(): {
    routingRequests: number;
    avgRoutingConfidence: number;
    successfulRoutings: number;
    learningOutcomes: number;
    measuredOutcomes: number;
    unmeasuredOutcomes: number;
    successfulOutcomes: number;
    avgPatternSuccessRate: number;
  } {
    const empty = {
      routingRequests: 0,
      avgRoutingConfidence: 0,
      successfulRoutings: 0,
      learningOutcomes: 0,
      measuredOutcomes: 0,
      unmeasuredOutcomes: 0,
      successfulOutcomes: 0,
      avgPatternSuccessRate: 0,
    };
    if (!this.db) return empty;
    const safeGet = <T>(sql: string): T | undefined => {
      try {
        return this.db!.prepare(sql).get() as T | undefined;
      } catch {
        return undefined;
      }
    };

    // routing_outcomes carries (success, quality_score) per closed turn.
    // Open sentinels (quality_score = -1) and swept stale sentinels carry no
    // observed outcome, nor do hook rows closed by the constant --success true;
    // the closed count, quality average and success count skip them (#1481).
    const routing = safeGet<{
      total: number;
      closed: number;
      avg_q: number | null;
      succ: number;
    }>(`
      SELECT
        COUNT(*) AS total,
        COUNT(CASE WHEN ${OBSERVED_ROUTING_OUTCOME_SQL} THEN 1 END) AS closed,
        AVG(CASE WHEN ${OBSERVED_ROUTING_OUTCOME_SQL} THEN quality_score END) AS avg_q,
        COALESCE(SUM(CASE WHEN success = 1 AND ${OBSERVED_ROUTING_OUTCOME_SQL} THEN 1 ELSE 0 END), 0) AS succ
      FROM routing_outcomes
    `);

    const usage = safeGet<{ total: number; measuredRows: number; measured: number; succ: number }>(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(measured), 0) AS measuredRows,
        COUNT(DISTINCT CASE WHEN measured = 1 THEN run END) AS measured,
        COUNT(DISTINCT CASE WHEN measured = 1 AND success = 1 THEN run END) AS succ
      FROM (
        SELECT success, ${MEASURED_USAGE_SQL} AS measured, ${USAGE_RUN_SQL} AS run
        FROM qe_pattern_usage
      )
    `);

    const patternAvg = safeGet<{ avg_sr: number | null }>(`
      SELECT AVG(success_rate) AS avg_sr
      FROM qe_patterns
      WHERE usage_count > 0
    `);

    return {
      routingRequests: routing?.total ?? 0,
      avgRoutingConfidence: routing?.avg_q ?? 0,
      successfulRoutings: routing?.succ ?? 0,
      learningOutcomes: usage?.total ?? 0,
      measuredOutcomes: usage?.measured ?? 0,
      unmeasuredOutcomes: (usage?.total ?? 0) - (usage?.measuredRows ?? 0),
      successfulOutcomes: usage?.succ ?? 0,
      avgPatternSuccessRate: patternAvg?.avg_sr ?? 0,
    };
  }

  /**
   * Check if there's any historical data (embeddings, usage, trajectories)
   * even if qe_patterns is empty. Used to detect data loss vs fresh database.
   */
  hasAnyHistoricalData(): boolean {
    if (!this.db) return false;
    try {
      const checks = [
        "SELECT COUNT(*) as cnt FROM qe_pattern_embeddings",
        "SELECT COUNT(*) as cnt FROM qe_pattern_usage",
        "SELECT COUNT(*) as cnt FROM qe_trajectories",
      ];
      for (const sql of checks) {
        try {
          const row = this.db.prepare(sql).get() as { cnt: number } | undefined;
          if (row && row.cnt > 0) return true;
        } catch { /* table may not exist */ }
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Convert database row to QEPattern
   */
  private rowToPattern(row: PatternRow): QEPattern {
    return patternFromRow(row);
  }

  /**
   * Update pattern fields (for feedback loop)
   */
  updatePattern(patternId: string, updates: Partial<{
    usageCount: number;
    successfulUses: number;
    successRate: number;
    qualityScore: number;
    confidence: number;
    tier: 'short-term' | 'working' | 'long-term';
  }>): void {
    if (!this.db) throw new Error('Database not initialized');

    const setClauses: string[] = [];
    const values: (string | number)[] = [];

    if (updates.usageCount !== undefined) {
      setClauses.push('usage_count = ?');
      values.push(updates.usageCount);
    }
    if (updates.successfulUses !== undefined) {
      setClauses.push('successful_uses = ?');
      values.push(updates.successfulUses);
    }
    if (updates.successRate !== undefined) {
      setClauses.push('success_rate = ?');
      values.push(updates.successRate);
    }
    if (updates.qualityScore !== undefined) {
      setClauses.push('quality_score = ?');
      values.push(updates.qualityScore);
    }
    if (updates.confidence !== undefined) {
      setClauses.push('confidence = ?');
      values.push(updates.confidence);
    }
    if (updates.tier !== undefined) {
      setClauses.push('tier = ?');
      values.push(updates.tier);
    }

    if (setClauses.length === 0) return;

    setClauses.push("updated_at = datetime('now')");
    values.push(patternId);

    const sql = `UPDATE qe_patterns SET ${setClauses.join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...values);
  }

  /**
   * Store embedding for an existing pattern
   */
  storePatternEmbedding(patternId: string, embedding: number[], embeddingSpaceId?: string): void {
    if (!this.db) throw new Error('Database not initialized');

    const insertEmbedding = this.prepared.get('insertEmbedding');
    if (!insertEmbedding) {
      throw new Error('Prepared statements not ready');
    }

    // Convert embedding to Buffer for storage
    const buffer = Buffer.from(new Float32Array(embedding).buffer);

    const spaceId = embeddingSpaceId ?? getActiveEmbeddingSpaceIdentity()?.spaceId;
    if (!spaceId) {
      throw new Error('VECTOR_SPACE_UNVERIFIED: refusing to persist an embedding without runtime provenance');
    }
    insertEmbedding.run(
      patternId,
      buffer,
      embedding.length,
      'all-MiniLM-L6-v2',
      spaceId,
    );
  }

  /**
   * Record pattern reuse for metrics tracking (Phase 5.4)
   *
   * @param patternId - Pattern that was considered for reuse
   * @param taskDescription - Task that triggered the pattern search
   * @param similarityScore - Similarity score between task and pattern
   * @param wasReused - Whether the pattern was actually reused
   * @param tokensSaved - Estimated tokens saved if reused
   * @param routingContext - Additional routing context
   */
  recordPatternReuse(
    patternId: string,
    taskDescription: string,
    similarityScore: number,
    wasReused: boolean = false,
    tokensSaved: number = 0,
    routingContext?: Record<string, unknown>
  ): void {
    if (!this.db) throw new Error('Database not initialized');

    try {
      // Ensure the table exists (migration-safe)
      ensurePatternReuseSchema(this.db);

      const stmt = this.db.prepare(`
        INSERT INTO qe_pattern_reuse (
          pattern_id, task_description, similarity_score, was_reused, tokens_saved, routing_context_json
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      stmt.run(
        patternId,
        taskDescription.slice(0, 1000), // Truncate long descriptions
        similarityScore,
        wasReused ? 1 : 0,
        tokensSaved,
        routingContext ? JSON.stringify(routingContext) : null
      );
    } catch (error) {
      // Non-critical - don't fail if metrics tracking fails
      console.debug(
        '[SQLitePatternStore] Failed to record pattern reuse:',
        toErrorMessage(error)
      );
    }
  }

  /**
   * Get pattern reuse statistics (Phase 5.4)
   *
   * @param patternId - Optional: filter by specific pattern
   * @param days - Number of days to look back (default: 7)
   * @returns Reuse statistics
   */
  getPatternReuseStats(patternId?: string, days: number = 7): {
    totalSearches: number;
    totalReused: number;
    reuseRate: number;
    totalTokensSaved: number;
    avgSimilarity: number;
    topPatterns: Array<{ patternId: string; reuseCount: number; avgSimilarity: number }>;
  } {
    if (!this.db) throw new Error('Database not initialized');

    try {
      // Check if table exists
      const tableExists = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='qe_pattern_reuse'
      `).get();

      if (!tableExists) {
        return {
          totalSearches: 0,
          totalReused: 0,
          reuseRate: 0,
          totalTokensSaved: 0,
          avgSimilarity: 0,
          topPatterns: [],
        };
      }

      // #1606: created_at is SQLite datetime('now') text; the SQL wraps this
      // ISO cutoff in datetime() so both sides compare in one format.
      const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

      // Base query with optional pattern filter
      const whereClause = patternId
        ? `WHERE pattern_id = ? AND created_at >= datetime(?)`
        : `WHERE created_at >= datetime(?)`;
      const params = patternId ? [patternId, cutoffDate] : [cutoffDate];

      // Get aggregate stats
      const statsRow = this.db.prepare(`
        SELECT
          COUNT(*) as total_searches,
          SUM(CASE WHEN was_reused = 1 THEN 1 ELSE 0 END) as total_reused,
          SUM(tokens_saved) as total_tokens_saved,
          AVG(similarity_score) as avg_similarity
        FROM qe_pattern_reuse
        ${whereClause}
      `).get(...params) as {
        total_searches: number;
        total_reused: number;
        total_tokens_saved: number;
        avg_similarity: number;
      };

      // Get top patterns by reuse count
      const topPatterns = this.db.prepare(`
        SELECT
          pattern_id,
          COUNT(*) as reuse_count,
          AVG(similarity_score) as avg_similarity
        FROM qe_pattern_reuse
        WHERE created_at >= datetime(?)
        GROUP BY pattern_id
        ORDER BY reuse_count DESC
        LIMIT 10
      `).all(cutoffDate) as Array<{
        pattern_id: string;
        reuse_count: number;
        avg_similarity: number;
      }>;

      return {
        totalSearches: statsRow.total_searches || 0,
        totalReused: statsRow.total_reused || 0,
        reuseRate: statsRow.total_searches > 0
          ? (statsRow.total_reused || 0) / statsRow.total_searches
          : 0,
        totalTokensSaved: statsRow.total_tokens_saved || 0,
        avgSimilarity: statsRow.avg_similarity || 0,
        topPatterns: topPatterns.map(p => ({
          patternId: p.pattern_id,
          reuseCount: p.reuse_count,
          avgSimilarity: p.avg_similarity,
        })),
      };
    } catch (error) {
      console.debug(
        '[SQLitePatternStore] Failed to get reuse stats:',
        toErrorMessage(error)
      );
      return {
        totalSearches: 0,
        totalReused: 0,
        reuseRate: 0,
        totalTokensSaved: 0,
        avgSimilarity: 0,
        topPatterns: [],
      };
    }
  }

  /**
   * Backfill embeddings for patterns that don't have them.
   * Uses real all-MiniLM-L6-v2 transformer embeddings via @huggingface/transformers
   * or the configured external endpoint. Refuses hash proxies because mixing
   * embedding spaces makes semantic retrieval results invalid.
   * Skips bench/test patterns (id LIKE 'bench-%').
   *
   * @param batchSize - Patterns per inference batch (default: 32, matches model batch size)
   * @returns Stats about the backfill operation
   */
  async backfillEmbeddings(batchSize: number = 32): Promise<{
    processed: number;
    skipped: number;
    errors: number;
    alreadyHad: number;
    method: 'transformer' | 'hash-fallback';
  }> {
    if (!this.db) throw new Error('Database not initialized');

    const dimension = getEmbeddingDimension(); // 384

    // Initialize the executable identity before choosing repair candidates.
    // The canary is cached by the embedding layer and is never persisted.
    await computeBatchEmbeddings([EMBEDDING_SPACE_CANARY]);
    const activeSpaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
    if (!activeSpaceId) {
      throw new Error('VECTOR_SPACE_UNVERIFIED: backfill embedder has no runtime provenance');
    }

    // Repair absent, legacy/unverified, and mismatched embeddings.
    const patternsWithout = this.db.prepare(`
      SELECT p.id, p.name, p.description, p.pattern_type, p.qe_domain
      FROM qe_patterns p
      LEFT JOIN qe_pattern_embeddings e ON e.pattern_id = p.id
      WHERE (e.pattern_id IS NULL OR e.space_id IS NULL OR e.space_id <> ?)
        AND p.id NOT LIKE 'bench-%'
      ORDER BY p.quality_score DESC
    `).all(activeSpaceId) as Array<{
      id: string;
      name: string;
      description: string;
      pattern_type: string;
      qe_domain: string;
    }>;

    const alreadyHad = this.db.prepare(`
      SELECT COUNT(*) as c FROM qe_pattern_embeddings
    `).get() as { c: number };

    if (patternsWithout.length === 0) {
      console.log(`[SQLitePatternStore] Backfill: all patterns already have embeddings (${alreadyHad.c} total)`);
      return { processed: 0, skipped: 0, errors: 0, alreadyHad: alreadyHad.c, method: 'transformer' };
    }

    console.log(`[SQLitePatternStore] Backfill: ${patternsWithout.length} patterns need embeddings (${alreadyHad.c} already have)`);

    const insertEmbedding = this.prepared.get('insertEmbedding');
    if (!insertEmbedding) {
      throw new Error('Prepared statements not ready');
    }

    let processed = 0;
    let skipped = 0;
    let errors = 0;
    const method: 'transformer' | 'hash-fallback' = 'transformer';

    // Process in batches: compute embeddings async, then insert in sync transaction
    for (let i = 0; i < patternsWithout.length; i += batchSize) {
      const batch = patternsWithout.slice(i, i + batchSize);

      // Build text for each pattern in the batch
      const textsWithIds: Array<{ id: string; text: string }> = [];
      for (const pattern of batch) {
        const text = [
          pattern.name,
          pattern.description,
          pattern.pattern_type,
          pattern.qe_domain,
        ].filter(Boolean).join(' ');

        if (!text.trim()) {
          skipped++;
          continue;
        }
        textsWithIds.push({ id: pattern.id, text });
      }

      if (textsWithIds.length === 0) continue;

      // Compute real embeddings via all-MiniLM-L6-v2 (async ONNX inference) or
      // the ADR-097 endpoint. We MUST NOT silently fall back to hash embeddings
      // when the endpoint is configured — mixing hash and transformer vectors in
      // the same HNSW index poisons it (vectors are not comparable). When the
      // endpoint is active we propagate the failure: a future backfill will
      // retry; the existing hash-fallback path is preserved only for the
      // in-process transformer-load failure case.
      let embeddings: number[][];
      try {
        embeddings = await computeBatchEmbeddings(textsWithIds.map(t => t.text));
      } catch (e) {
        if (isUsingEndpoint()) {
          // Endpoint failed (or breaker open). Skip this batch entirely — do NOT
          // poison the index. Re-throw so caller knows the run was incomplete.
          throw new Error(
            `[SQLitePatternStore] external embedder endpoint failed during backfill; ` +
              `aborting to protect HNSW index. Original error: ${toErrorMessage(e)}`
          );
        }
        throw new Error(
          `[SQLitePatternStore] semantic embedding unavailable; refusing to write hash proxies. ` +
            `Install @huggingface/transformers or configure AQE_EMBEDDER_ENDPOINT. ` +
            `Original error: ${toErrorMessage(e)}`
        );
      }

      // Insert computed embeddings in a sync transaction
      const embeddingTag = method === 'transformer' ? 'transformer-backfill' : 'hash-backfill';
      // #1188: the RVF index may still hold the old vector under this id;
      // reconcile only adds missing ids, so queue a replace. The schema may
      // have been deferred at initialize (#1585).
      ensureRvfReindexQueueSchema(this.db!);
      const queueReindex = this.db!.prepare(
        `INSERT OR IGNORE INTO ${RVF_REINDEX_QUEUE_TABLE} (pattern_id) VALUES (?)`,
      );
      const insertBatch = this.db!.transaction(() => {
        for (let j = 0; j < textsWithIds.length; j++) {
          try {
            const embedding = embeddings[j];
            if (!embedding || embedding.length !== dimension) {
              errors++;
              continue;
            }
            const buffer = Buffer.from(new Float32Array(embedding).buffer);
            insertEmbedding.run(textsWithIds[j].id, buffer, dimension, embeddingTag, activeSpaceId);
            queueReindex.run(textsWithIds[j].id);
            processed++;
          } catch (e) {
            errors++;
            if (errors <= 3) {
              console.warn(`[SQLitePatternStore] Backfill error for ${textsWithIds[j].id}:`, toErrorMessage(e));
            }
          }
        }
      });

      insertBatch();

      const progress = Math.min(i + batchSize, patternsWithout.length);
      if (progress % 100 === 0 || progress >= patternsWithout.length) {
        console.log(`[SQLitePatternStore] Backfill progress: ${progress}/${patternsWithout.length}`);
      }
    }

    console.log(`[SQLitePatternStore] Backfill complete (${method}): ${processed} processed, ${skipped} skipped, ${errors} errors`);
    return { processed, skipped, errors, alreadyHad: alreadyHad.c, method };
  }

  /**
   * Close the database
   */
  close(): void {
    if (this.db) {
      // Only close if NOT using unified storage (we don't own the connection)
      if (!this.unifiedMemory) {
        this.db.close();
        console.log('[SQLitePatternStore] Database closed');
      } else {
        console.log('[SQLitePatternStore] Detached from unified storage (not closing shared connection)');
      }
      this.db = null;
      this.unifiedMemory = null;
      this.initialized = false;
      this.prepared.clear();
    }
  }

  /**
   * Run raw SQL (for migrations, testing)
   */
  exec(sql: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.exec(sql);
  }

  /**
   * Get the underlying database (for advanced operations)
   */
  getDb(): DatabaseType {
    if (!this.db) throw new Error('Database not initialized');
    return this.db;
  }
}

/**
 * Create a SQLite pattern store
 */
export function createSQLitePatternStore(
  config: Partial<SQLitePersistenceConfig> = {}
): SQLitePatternStore {
  return new SQLitePatternStore(config);
}

/**
 * Deduplicate qe_patterns and add its unique (name, qe_domain, pattern_type)
 * index (#1356: exported so the MCP server runs it once at startup on the shared
 * connection, kernel/startup-schema.ts). One-time and idempotent: returns at once
 * when the index exists. Returns false when it failed (the error is logged at
 * debug level, as before), true otherwise.
 */
export function deduplicateQePatterns(db: DatabaseType): boolean {
  try {
    // Check if unique index already exists (migration already done)
    const indexExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='index' AND name='idx_patterns_unique_name_domain_type'`
    ).get();

    if (indexExists) return true; // Already deduplicated

    const dupeCount = (db.prepare(`
      SELECT COUNT(*) as cnt FROM (
        SELECT name, qe_domain, pattern_type, COUNT(*) as c
        FROM qe_patterns GROUP BY name, qe_domain, pattern_type HAVING c > 1
      )
    `).get() as { cnt: number })?.cnt || 0;

    if (dupeCount > 0) {
      // Count how many rows will be deleted BEFORE deleting
      const totalBefore = (db.prepare('SELECT COUNT(*) as cnt FROM qe_patterns').get() as { cnt: number })?.cnt || 0;
      const keepCount = (db.prepare(`
        SELECT COUNT(*) as cnt FROM (
          SELECT MIN(rowid) FROM qe_patterns GROUP BY name, qe_domain, pattern_type
        )
      `).get() as { cnt: number })?.cnt || 0;
      const deleteCount = totalBefore - keepCount;

      // Safety: refuse to delete more than 10% of patterns in one dedup pass
      if (deleteCount > totalBefore * 0.10) {
        console.warn(`[SQLitePatternStore] SKIPPING dedup: would delete ${deleteCount}/${totalBefore} patterns (>${Math.round(totalBefore * 0.10)} safety limit). Investigate manually.`);
      } else {
        db.exec(`
          DELETE FROM qe_patterns WHERE rowid NOT IN (
            SELECT MIN(rowid) FROM qe_patterns
            GROUP BY name, qe_domain, pattern_type
          )
        `);
        console.log(`[SQLitePatternStore] Deduplicated: removed ${deleteCount} duplicates from ${totalBefore} patterns (${keepCount} kept)`);
      }
    }

    // Create unique index to prevent future duplicates
    db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_patterns_unique_name_domain_type
          ON qe_patterns(name, qe_domain, pattern_type)
      `);
    return true;
  } catch (e) {
    console.debug('[SQLitePatternStore] Deduplication migration:', toErrorMessage(e));
    return false;
  }
}

/**
 * Schema for embedding-space provenance: qe_pattern_embeddings.space_id and its
 * index (#1356). Idempotent; a no-op while qe_pattern_embeddings does not exist.
 * The MCP server runs it once at startup on the shared connection
 * (kernel/startup-schema.ts); SQLitePatternStore still runs it, and RvfDualWriter's
 * constructor runs the same DDL, both then no-ops.
 */
export function ensurePatternEmbeddingSpaceSchema(db: DatabaseType): void {
  const columns = db.prepare("PRAGMA table_info('qe_pattern_embeddings')").all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  if (!columns.some((column) => column.name === 'space_id')) {
    db.exec('ALTER TABLE qe_pattern_embeddings ADD COLUMN space_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_qe_pattern_embeddings_space ON qe_pattern_embeddings(space_id)');
}

/**
 * Schema for pattern reuse tracking: qe_pattern_reuse (#1356). Idempotent: the
 * MCP server runs it once at startup on the shared connection
 * (kernel/startup-schema.ts); recordPatternReuse still runs it, where it is
 * then a no-op.
 */
export function ensurePatternReuseSchema(db: DatabaseType): void {
  db.exec(`
        CREATE TABLE IF NOT EXISTS qe_pattern_reuse (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pattern_id TEXT NOT NULL,
          task_description TEXT NOT NULL,
          similarity_score REAL NOT NULL,
          was_reused INTEGER DEFAULT 0,
          tokens_saved INTEGER DEFAULT 0,
          routing_context_json TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_pattern_reuse_pattern ON qe_pattern_reuse(pattern_id);
        CREATE INDEX IF NOT EXISTS idx_pattern_reuse_created ON qe_pattern_reuse(created_at);
      `);
}

/**
 * Pattern totals and embedding coverage, read with plain SELECTs on an
 * already-open connection (benchmark ids excluded). Shared by
 * SQLitePatternStore and aqe_health, which must not open a store (#1728).
 */
export function countPatternEmbeddingCoverage(
  db: DatabaseType,
): { total: number; withoutEmbeddings: number; sampleGhostIds: string[] } {
  const total = (db.prepare(
    `SELECT COUNT(*) as c FROM qe_patterns WHERE id NOT LIKE 'bench-%'`
  ).get() as { c: number }).c;

  const ghostCount = (db.prepare(`
    SELECT COUNT(*) as c FROM qe_patterns p
    WHERE p.id NOT LIKE 'bench-%'
      AND p.id NOT IN (SELECT pattern_id FROM qe_pattern_embeddings)
  `).get() as { c: number }).c;

  // Sample up to 10 ghost IDs for diagnostics
  const sampleGhosts = db.prepare(`
    SELECT p.id FROM qe_patterns p
    WHERE p.id NOT LIKE 'bench-%'
      AND p.id NOT IN (SELECT pattern_id FROM qe_pattern_embeddings)
    LIMIT 10
  `).all() as Array<{ id: string }>;

  return {
    total,
    withoutEmbeddings: ghostCount,
    sampleGhostIds: sampleGhosts.map(g => g.id),
  };
}
