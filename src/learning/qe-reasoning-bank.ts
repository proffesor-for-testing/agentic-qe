/**
 * Agentic QE v3 - QE ReasoningBank
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * QE-specific pattern learning system that extends the concept from
 * claude-flow's ReasoningBank with quality engineering domains.
 *
 * Features:
 * - 8 QE domains for pattern classification
 * - HNSW vector indexing (150x faster search)
 * - Pattern quality scoring with outcome tracking
 * - Short-term to long-term promotion (3+ successful uses)
 * - Domain-specific guidance generation
 * - Agent routing via pattern similarity
 */

import { LoggerFactory } from '../logging/index.js';
import type { Logger } from '../logging/index.js';
import type { MemoryBackend, EventBus } from '../kernel/interfaces.js';

const logger: Logger = LoggerFactory.create('QEReasoningBank');
import type { Result } from '../shared/types/index.js';
import { ok, err } from '../shared/types/index.js';
import { toError, toErrorMessage } from '../shared/error-utils.js';
import {
  QEPattern,
  QEPatternContext,
  QEDomain,
  ProgrammingLanguage,
  TestFramework,
  CreateQEPatternOptions,
  detectQEDomains,
  QE_DOMAIN_LIST,
} from './qe-patterns.js';
import {
  QEGuidance,
  getGuidance,
  getCombinedGuidance,
  generateGuidanceContext,
  checkAntiPatterns,
} from './qe-guidance.js';
import {
  type IPatternStore,
  PatternSearchOptions,
  PatternSearchResult,
  createPatternStore,
} from './pattern-store.js';
import {
  SQLitePatternStore,
  createSQLitePatternStore,
} from './sqlite-persistence.js';
import { getWitnessChain } from '../audit/witness-chain.js';
import type { RvfDualWriter } from '../integrations/ruvector/rvf-dual-writer.js';
import { getActiveEmbeddingSpaceIdentity } from './real-embeddings.js';
import { EmbedderRecovery } from './embedder-recovery.js';
import { backfillEmptyRvfFromSqlite, reconcileRvfWithSqlite, type RvfReconcileResult } from './rvf-reconcile.js';
import { PatternMutationError } from './pattern-mutation-error.js';

// Import extracted modules
import { DEFAULT_QE_REASONING_BANK_CONFIG } from './qe-reasoning-bank-types.js';
import type {
  QEReasoningBankConfig,
  QERoutingRequest,
  QERoutingResult,
  LearningOutcome,
  IQEReasoningBank,
  QEReasoningBankStats,
} from './qe-reasoning-bank-types.js';
import { PRETRAINED_PATTERNS } from './pretrained-patterns.js';
import {
  AGENT_CAPABILITIES,
  calculateAgentScores,
  applyExplorationPolicy,
  resolveExplorationRate,
  deriveTaskType,
  buildRoutingStateKey,
  type QValueLookup,
} from './agent-routing.js';
import { resolveTopologyCriticalFromSharedMincut } from './routing-topology-gate.js';
import { getUnifiedMemory } from '../kernel/unified-memory.js';
import { resizeEmbedding, hashEmbedding } from './embedding-utils.js';
import { maybeEnhanceRoutingWithPatterns } from './pattern-routing-guidance.js';
import { usageOutcomeOf } from './usage-outcome.js';
import {
  checkPatternPromotionWithCoherence,
  promotePattern as promotePatternFn,
  seedCrossDomainPatterns as seedCrossDomainPatternsFn,
  type PromotionDeps,
} from './pattern-promotion.js';

// ============================================================================
// QEReasoningBank Implementation
// ============================================================================

/**
 * QE ReasoningBank - Pattern learning for quality engineering
 *
 * @example
 * ```typescript
 * const bank = new QEReasoningBank(memory);
 * await bank.initialize();
 *
 * // Store a pattern
 * await bank.storePattern({
 *   patternType: 'test-template',
 *   name: 'AAA Unit Test',
 *   description: 'Arrange-Act-Assert pattern for unit tests',
 *   template: { type: 'code', content: '...', variables: [] },
 * });
 *
 * // Route a task
 * const routing = await bank.routeTask({
 *   task: 'Generate unit tests for UserService',
 *   context: { language: 'typescript', framework: 'vitest' },
 * });
 * ```
 */
export class QEReasoningBank implements IQEReasoningBank {
  private readonly config: QEReasoningBankConfig;
  private readonly embeddingProvenance = new WeakMap<number[], string>();
  /**
   * #1187/#1204: whether the embedder works. While it does not, patterns are
   * stored text-only and searched by text; it is retried in the background.
   */
  private readonly embedderRecovery: EmbedderRecovery;
  private patternStore: IPatternStore;
  private initialized = false;
  private sqliteStore: SQLitePatternStore | null = null;
  private rvfDualWriter: RvfDualWriter | null = null;

  /**
   * Lazy getter for SQLitePatternStore — persists pattern usage/promotion
   * to the qe_patterns table (same DB as UnifiedMemory).
   */
  private getSqliteStore(): SQLitePatternStore {
    if (!this.sqliteStore) {
      this.sqliteStore = createSQLitePatternStore();
      // initialize() is sync-safe when useUnified=true (already open)
      // but we call it defensively; it no-ops if already initialized
      this.sqliteStore.initialize().catch((e) => {
        logger.warn('SQLitePatternStore init failed', { error: toErrorMessage(e) });
      });
    }
    return this.sqliteStore;
  }

  /**
   * Set the RVF dual-writer at runtime (Phase 3 vector replication).
   * When set, pattern writes will be replicated to the RVF store best-effort.
   */
  setRvfDualWriter(writer: RvfDualWriter): void {
    this.rvfDualWriter = writer;
  }

  // Statistics
  private stats = {
    routingRequests: 0,
    totalRoutingConfidence: 0,
    learningOutcomes: 0,
    measuredOutcomes: 0,
    successfulOutcomes: 0,
  };

  constructor(
    private readonly memory: MemoryBackend,
    private readonly eventBus?: EventBus,
    config: Partial<QEReasoningBankConfig> = {},
    private readonly coherenceService?: import('../integrations/coherence/coherence-service.js').ICoherenceService
  ) {
    this.config = { ...DEFAULT_QE_REASONING_BANK_CONFIG, ...config };
    this.embedderRecovery = new EmbedderRecovery({
      retryIntervalMs: this.config.embedderRetryIntervalMs,
      onRecovered: () => logger.info('Embedder available again: patterns are stored and searched with vectors'),
      onRetryFailed: (error) => logger.debug('Embedder still unavailable', { error: toErrorMessage(error) }),
    });
    if (config.rvfDualWriter) {
      this.rvfDualWriter = config.rvfDualWriter;
    }
    this.patternStore = createPatternStore(memory, {
      embeddingDimension: this.config.embeddingDimension,
      ...config.patternStore,
    });
  }

  /**
   * Initialize the reasoning bank.
   *
   * `options.signal` bounds the init: every step calls
   * `signal.throwIfAborted()` before starting work, so a caller-side
   * timeout that aborts the signal causes initialize() to reject promptly
   * instead of leaking writes past the timeout (issue #478).
   */
  async initialize(options?: { signal?: AbortSignal }): Promise<void> {
    if (this.initialized) return;

    const signal = options?.signal;
    signal?.throwIfAborted();

    await this.patternStore.initialize();
    signal?.throwIfAborted();

    // Wire SQLitePatternStore into PatternStore for delete/promote persistence
    try {
      const store = this.getSqliteStore();
      await store.initialize();
      this.patternStore.setSqliteStore?.(store);
    } catch (e) {
      logger.warn('Failed to wire SQLitePatternStore into PatternStore', { error: toErrorMessage(e) });
    }
    signal?.throwIfAborted();

    // Mark initialized BEFORE seeding patterns. Pattern seeding goes through
    // storePattern(), which ensure-inits via `if (!this.initialized) await
    // this.initialize()`. The core stores (patternStore + SQLite) are already up
    // at this point, so the bank is functionally ready — setting the flag here
    // stops storePattern() from recursively re-entering initialize(). With the
    // flag set only AFTER seeding, that re-entry recursed without bound and hung
    // every MCP domain tool on a fresh install the first time patterns were
    // seeded (CPU spin via async self-recursion).
    this.initialized = true;

    // Load any pre-trained patterns
    await this.loadPretrainedPatterns(signal);
    signal?.throwIfAborted();

    // Run cross-domain transfer ONCE per DB lifetime (not every init)
    // IMPORTANT: Set the flag BEFORE the transfer so that even if the transfer
    // times out (hooks.ts has a 10s timeout on initialize()), the flag persists
    // and we don't re-run on every session, causing unbounded DB growth.
    try {
      const SEED_FLAG_KEY = 'reasoning-bank:cross-domain-seeded';
      const alreadySeeded = await this.memory.get<boolean>(SEED_FLAG_KEY);
      if (!alreadySeeded) {
        // Set flag FIRST to prevent re-runs if transfer times out or process exits
        await this.memory.set(SEED_FLAG_KEY, true);
        await this.seedCrossDomainPatterns(signal);
      } else {
        const stats = await this.patternStore.getStats();
        logger.info('Cross-domain transfer already complete', { totalPatterns: stats.totalPatterns });
      }
    } catch (error) {
      // Re-throw abort errors so the caller sees the cancellation;
      // swallow other errors per the existing non-fatal contract.
      if (signal?.aborted) throw error;
      logger.warn('Cross-domain seeding failed (non-fatal)', { error });
    }

    logger.info('Initialized');
  }

  /** Result of the last RVF↔SQLite vector reconcile (#981 review B2). */
  private lastVectorReconcile: RvfReconcileResult | null = null;

  getLastVectorReconcile(): RvfReconcileResult | null {
    return this.lastVectorReconcile;
  }

  /**
   * Ingest SQLite vectors of the active embedding space that the RVF index
   * does not hold yet (#981 review B2). Idempotent and capped per pass by
   * AQE_RVF_BACKFILL_LIMIT (default 1000). Non-fatal.
   */
  reconcileVectorIndex(): RvfReconcileResult | null {
    const adapter = this.patternStore.getAdapter?.();
    const spaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
    if (!adapter || !spaceId) return null;
    try {
      const env = Number(process.env.AQE_RVF_BACKFILL_LIMIT);
      const limit = Number.isFinite(env) && env > 0 ? Math.floor(env) : 1000;
      const result = reconcileRvfWithSqlite(adapter, this.getSqliteStore(), spaceId, limit);
      if (result.purgedOutsideSpace > 0) {
        // #1188: these vectors leave vector search until they are re-embedded.
        logger.warn('Removed vectors from another or unrecorded embedding space from the RVF index; run `aqe learning backfill-embeddings` to re-embed and restore them', { ...result });
      } else if (result.missing > 0 || result.replaced > 0) {
        logger.info('Reconciled RVF index with SQLite vectors', { ...result });
      }
      this.lastVectorReconcile = result;
      return result;
    } catch (err) {
      logger.warn('RVF reconcile failed (non-fatal)', { error: toErrorMessage(err) });
      return null;
    }
  }

  /**
   * Load pre-trained patterns for common QE scenarios
   */
  private async loadPretrainedPatterns(signal?: AbortSignal): Promise<void> {
    // Check if we already have patterns
    signal?.throwIfAborted();
    const stats = await this.patternStore.getStats();
    if (stats.totalPatterns > 0) {
      logger.info('Found existing patterns', { totalPatterns: stats.totalPatterns });
      // Backfill: ingest SQLite embeddings into the HNSW adapter for installations
      // where patterns.rvf was never populated (pre-fix initial seeding path).
      // Uses patternStore.getAdapter() — always available after initialize() —
      // not rvfDualWriter, which is null in the hook invocation path.
      // Guard on totalVectors === 0: adapter.ingest() is not idempotent.
      const adapter = this.patternStore.getAdapter?.();
      if (adapter && (adapter.status()?.totalVectors ?? 0) === 0) {
        try {
          // Cap the backfill to the most-recently-used N embeddings. Prevents
          // a truncated patterns.rvf (e.g. `: > patterns.rvf` for disk
          // recovery) from triggering an unbounded re-ingest of every
          // historical embedding — the path that reproduces "regrew to 59 GB"
          // in the field.
          //
          // Override via AQE_RVF_BACKFILL_LIMIT (default: 1000).
          const limit = (() => {
            const env = process.env.AQE_RVF_BACKFILL_LIMIT;
            const parsed = env ? Number(env) : NaN;
            return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1000;
          })();

          // #1188: active embedding space only, the same rule as
          // reconcileVectorIndex() (#633, #981). Without an active space id
          // nothing is ingested; the index stays empty and the next start
          // tries again.
          const spaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
          const result = backfillEmptyRvfFromSqlite(adapter, this.getSqliteStore(), spaceId, limit);
          if (!result) {
            logger.debug('RVF backfill skipped: no active embedding space');
          } else {
            if (result.requested > 0) {
              logger.info('Backfilled RVF from SQLite', {
                requested: result.requested,
                accepted: result.accepted,
                cap: result.cap,
                truncated: result.truncated,
              });
            }
            if (result.skippedOutsideSpace > 0) {
              logger.info('RVF backfill skipped vectors from another or unrecorded embedding space; run `aqe learning backfill-embeddings` to re-embed them', {
                skipped: result.skippedOutsideSpace,
              });
            }
            if (result.rejected > 0) {
              logger.warn('RVF backfill partially rejected', { accepted: result.accepted, rejected: result.rejected });
            }
          }
        } catch (err) {
          logger.warn('RVF backfill failed (non-fatal)', { error: toErrorMessage(err) });
        }
      } else if (adapter) {
        // #981 review B2: a non-empty index can still lag SQLite, e.g. after
        // `aqe learning backfill-embeddings` filled vectors for patterns that
        // were learned text-only. Ingest exactly the missing active-space ids.
        this.reconcileVectorIndex();
      }
      return;
    }

    // Use storePattern() (not patternStore.create() directly) so that:
    // 1. embeddings are computed via this.embed()
    // 2. patternStore.store() calls adapter.ingest() for each pattern
    for (const options of PRETRAINED_PATTERNS) {
      // Bail before each store() so an aborted init does not keep appending
      // to patterns.rvf (issue #478).
      signal?.throwIfAborted();
      try {
        await this.storePattern(options);
      } catch (error) {
        if (signal?.aborted) throw error;
        logger.warn('Failed to load pattern', { name: options.name, error });
      }
    }

    logger.info('Loaded foundational patterns', { count: PRETRAINED_PATTERNS.length });
  }

  /**
   * Seed cross-domain patterns by transferring generalizable patterns
   * from populated domains to their related domains.
   *
   * Uses the domain compatibility matrix to determine which domains
   * are related and applies a relevance decay to transferred patterns.
   */
  async seedCrossDomainPatterns(signal?: AbortSignal): Promise<{ transferred: number; skipped: number }> {
    if (!this.initialized) {
      await this.initialize({ signal });
    }

    return seedCrossDomainPatternsFn({
      searchPatterns: this.searchPatterns.bind(this),
      storePattern: this.storePattern.bind(this) as unknown as (options: Record<string, unknown>) => Promise<Result<QEPattern>>,
      patternStore: this.patternStore,
      signal,
    });
  }

  /**
   * Store a new pattern
   */
  async storePattern(options: CreateQEPatternOptions): Promise<Result<QEPattern>> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.config.enableLearning) {
      return err(new Error('Pattern learning is disabled'));
    }

    // Generate embedding if not provided
    if (!options.embedding) {
      const embedding = await this.embedForPatterns(
        `${options.name} ${options.description} ${options.context?.tags?.join(' ') || ''}`
      );
      // #981: with no embedding runtime, embed() returns a hash-fallback vector
      // that has no embedding-space provenance, and the pattern store refuses
      // to persist it (VECTOR_SPACE_UNVERIFIED), losing the pattern. Store it
      // text-only instead, as search already does for such vectors; the vector
      // is filled later by `aqe learning backfill-embeddings`.
      const hasProvenance = embedding !== null && (this.embeddingProvenance.has(embedding)
        || Boolean(getActiveEmbeddingSpaceIdentity()?.spaceId));
      if (hasProvenance) {
        options = { ...options, embedding };
      } else {
        logger.debug('No embedding runtime provenance; storing pattern without a vector', { name: options.name });
      }
    }

    const result = await this.patternStore.create(options);

    // A pending-index error still proves the authoritative SQLite mutation
    // committed. Resolve that committed row for witness and replication side
    // effects, while returning the original typed partial disposition.
    let committedPattern: QEPattern | null = result.success ? result.value : null;
    if (
      !result.success &&
      result.error instanceof PatternMutationError &&
      result.error.disposition === 'COMMITTED_PENDING_INDEX'
    ) {
      try {
        committedPattern = await this.patternStore.get(result.error.patternId);
      } catch (error) {
        logger.warn('Committed pattern lookup failed', {
          patternId: result.error.patternId,
          error: toErrorMessage(error),
        });
      }
    }

    // ADR-070: Record pattern creation in witness chain
    if (committedPattern) {
      const sideEffectPattern = committedPattern;
      getWitnessChain().then(wc => wc.appendWhenUnlocked('PATTERN_CREATE', { patternId: sideEffectPattern.id, domain: sideEffectPattern.qeDomain, confidence: sideEffectPattern.confidence, name: sideEffectPattern.name }, 'reasoning-bank')).catch((e) => { logger.warn('Witness chain PATTERN_CREATE failed', { error: toErrorMessage(e) }); });

      // Phase 3: Best-effort RVF dual-write for vector replication
      if (this.rvfDualWriter && sideEffectPattern.embedding && sideEffectPattern.embedding.length > 0) {
        try {
          this.rvfDualWriter.writePattern(sideEffectPattern.id, sideEffectPattern.embedding);
        } catch (rvfErr) {
          logger.warn('RVF dual-write failed (non-fatal)', { patternId: sideEffectPattern.id, error: toErrorMessage(rvfErr) });
        }
      }
    }

    return result;
  }

  /**
   * Search for patterns
   *
   * Empty string queries return all patterns sorted by quality score.
   * Non-empty string queries use HNSW vector similarity search.
   * Array queries (pre-computed embeddings) use HNSW directly.
   */
  async searchPatterns(
    query: string | number[],
    options?: PatternSearchOptions
  ): Promise<Result<PatternSearchResult[]>> {
    if (!this.initialized) {
      await this.initialize();
    }

    // Generate embedding for text query
    let searchQuery: string | number[] = query;
    let useVectorSearch = true;

    if (typeof query === 'string') {
      if (query.trim() === '') {
        // Empty query = return all patterns sorted by quality score
        // Skip vector search (zero vector produces meaningless results)
        useVectorSearch = false;
        searchQuery = '';
      } else {
        const embedding = await this.embedForPatterns(query);
        // Hash fallback and resized vectors do not belong to the active provider.
        // Keep their text searchable without claiming semantic comparability.
        searchQuery = embedding && this.embeddingProvenance.has(embedding) ? embedding : query;
        useVectorSearch = Array.isArray(searchQuery);
      }
    }

    return this.patternStore.search(searchQuery, {
      ...options,
      // #653: keep the text so FTS5 hybrid scoring still runs on the vector path
      textQuery: typeof query === 'string' && query.trim() ? query : options?.textQuery,
      useVectorSearch,
      embeddingSpaceId: typeof query === 'string'
        ? (Array.isArray(searchQuery) ? this.embeddingProvenance.get(searchQuery) : undefined)
        : options?.embeddingSpaceId,
    });
  }

  /**
   * Get pattern by ID
   */
  async getPattern(id: string): Promise<QEPattern | null> {
    if (!this.initialized) {
      await this.initialize();
    }

    return this.patternStore.get(id);
  }

  /**
   * Record pattern usage outcome
   */
  async recordOutcome(outcome: LearningOutcome): Promise<Result<void>> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.config.enableLearning) {
      return ok(undefined);
    }

    // Single writer (#486 Gap B): patternStore.recordUsage() persists to SQLite
    // itself (updates qe_patterns row AND inserts qe_pattern_usage) when a
    // SQLitePatternStore is wired via setSqliteStore(). A second explicit
    // SQLite write here previously double-counted every outcome — two
    // qe_pattern_usage rows and a +2 usage_count for one recordOutcome() call.
    const result = await this.patternStore.recordUsage(
      outcome.patternId,
      outcome.success,
      outcome.metrics as Record<string, unknown> | undefined,
      outcome.feedback
    );

    if (result.success) {
      this.stats.learningOutcomes++;
      // #1129: only a measured outcome counts toward the success rate.
      const measured = usageOutcomeOf(outcome.metrics as Record<string, unknown> | undefined) === 'measured';
      if (measured) {
        this.stats.measuredOutcomes++;
        if (outcome.success) this.stats.successfulOutcomes++;
      }

      // ADR-070: Record pattern update in witness chain
      getWitnessChain().then(wc => wc.appendWhenUnlocked('PATTERN_UPDATE', { patternId: outcome.patternId, success: outcome.success }, 'reasoning-bank')).catch((e) => { logger.warn('Witness chain PATTERN_UPDATE failed', { error: toErrorMessage(e) }); });

      // Check if pattern should be promoted (with coherence gate)
      const pattern = await this.getPattern(outcome.patternId);
      const deps = this.getPromotionDeps();
      if (pattern && await checkPatternPromotionWithCoherence(pattern, deps)) {
        await promotePatternFn(outcome.patternId, deps);
        logger.info('Pattern promoted to long-term', { name: pattern.name });
      }
    }

    return result;
  }

  /**
   * Explicitly promote a stored pattern to long-term memory.
   * Eligibility is decided by the caller; persistence, audit, and events use
   * the same path as automatic promotion.
   */
  async promotePattern(patternId: string): Promise<Result<void>> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!await this.getPattern(patternId)) {
      return err(new Error(`Pattern not found: ${patternId}`));
    }
    return promotePatternFn(patternId, this.getPromotionDeps());
  }

  /**
   * Get promotion dependencies for the extracted promotion module
   */
  private getPromotionDeps(): PromotionDeps {
    return {
      patternStore: this.patternStore,
      coherenceService: this.coherenceService,
      eventBus: this.eventBus,
      coherenceThreshold: this.config.coherenceThreshold || 0.4,
      getSqliteStore: this.getSqliteStore.bind(this),
      rvfDualWriter: this.rvfDualWriter,
      searchPatterns: this.searchPatterns.bind(this),
      getPattern: this.getPattern.bind(this),
    };
  }

  /**
   * Route a task to optimal agent
   */
  async routeTask(request: QERoutingRequest): Promise<Result<QERoutingResult>> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.config.enableRouting) {
      return err(new Error('Task routing is disabled'));
    }

    this.stats.routingRequests++;

    try {
      // 1. Detect domains from task description
      const detectedDomains = request.domain
        ? [request.domain]
        : detectQEDomains(request.task);

      if (detectedDomains.length === 0) {
        detectedDomains.push('test-generation'); // Default
      }

      // 2. Search for similar patterns
      const embedding = await this.embedForPatterns(request.task);
      const embeddingSpaceId = embedding ? this.embeddingProvenance.get(embedding) : undefined;
      const patternResults = await this.patternStore.search(embedding && embeddingSpaceId ? embedding : request.task, {
        limit: this.config.maxRoutingCandidates,
        domain: detectedDomains[0],
        useVectorSearch: Boolean(embeddingSpaceId),
        textQuery: request.task,
        embeddingSpaceId,
      });

      const patterns = patternResults.success
        ? patternResults.value.map((r) => r.pattern)
        : [];

      // 3. Build agent-to-pattern-count map for scoring
      const agentDomainPatternCounts = new Map<string, number>();
      for (const [agentType, profile] of Object.entries(AGENT_CAPABILITIES)) {
        const count = patterns.filter((p) =>
          profile.domains.includes(p.qeDomain)
        ).length;
        if (count > 0) {
          agentDomainPatternCounts.set(agentType, count);
        }
      }

      // ADR-095: build the Q-value lookup closure from the task's state_key.
      // The state_key MUST match what `updateHookRouterQValue` writes from
      // post-task — buildRoutingStateKey enforces that.
      // ADR-096 (issue #499): state_key dropped `complexityBucket` — the
      // length-keyed bucket fragmented identical tasks across cells so
      // QWEIGHT_RAMP_VISITS=20 was never reached. 3-dim key now.
      const stateKey = buildRoutingStateKey({
        taskType: deriveTaskType(request.task),
        priority: 'normal',
        domain: detectedDomains[0],
      });
      const qValueLookup = this.buildQValueLookup(stateKey);

      // 4. Calculate agent scores (now Q-blended when lookup available)
      const agentScores = calculateAgentScores(
        detectedDomains,
        request.capabilities,
        agentDomainPatternCounts,
        this.config.routingWeights,
        AGENT_CAPABILITIES,
        request.context?.language,
        qValueLookup,
      );

      // ADR-095: ε-greedy exploration with mincut safety gate.
      // The exploration is best-effort — failures fall through to greedy.
      // Topology check uses `resolveTopologyCriticalFromSharedMincut` —
      // see that module for the empty-graph regression context.
      let safetyMultiplier = 1.0;
      try {
        const topologyCritical = resolveTopologyCriticalFromSharedMincut();
        const rateInfo = resolveExplorationRate({
          envOverride: process.env.AQE_ROUTER_EXPLORATION_RATE,
          topologyCritical,
        });
        safetyMultiplier = rateInfo.safetyMultiplier;
        applyExplorationPolicy(agentScores, rateInfo.epsilon);
      } catch {
        // Exploration failures are non-fatal; greedy order stands.
      }

      const recommended = agentScores[0];
      const alternatives = agentScores.slice(1, 4);

      // Generate guidance
      const guidance: string[] = [];
      if (this.config.enableGuidance && detectedDomains.length > 0) {
        const domainGuidance = getCombinedGuidance(detectedDomains[0], {
          framework: request.context?.framework,
          language: request.context?.language,
          includeAntiPatterns: true,
        });
        guidance.push(...domainGuidance.slice(0, 5));
      }

      // Update stats
      this.stats.totalRoutingConfidence += recommended.score;

      // ADR-095 telemetry: average qWeight across the scored agents — a
      // proxy for Q-table maturity. Operators can correlate this with
      // routing_outcomes.quality_score over time to see if learning helps.
      const totalQWeight = agentScores.reduce((acc, a) => acc + (a.qWeight ?? 0), 0);
      const avgQWeight = agentScores.length > 0 ? totalQWeight / agentScores.length : 0;

      const result: QERoutingResult = {
        recommendedAgent: recommended.agent,
        confidence: recommended.score,
        alternatives: alternatives.map((a) => ({ agent: a.agent, score: a.score })),
        domains: detectedDomains,
        patterns,
        guidance,
        reasoning: recommended.reasoning.join('; '),
        exploration: recommended.exploration === true,
        criticality: safetyMultiplier,
        qWeight: avgQWeight,
      };

      return ok(maybeEnhanceRoutingWithPatterns(
        request.includePatternGuidance,
        result,
        patternResults.success ? patternResults.value : [],
      ));
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * ADR-095: Build a per-agent Q-value lookup closure for the current
   * routing decision. The closure executes a prepared-statement query
   * against `rl_q_values` for each agent considered.
   *
   * Returns a no-op lookup when the unified memory backend is unavailable
   * (e.g. during early boot or in tests that don't initialize SQLite).
   * The no-op causes `calculateAgentScores` to fall back to pure-static
   * scoring — identical to pre-ADR-095 behavior.
   */
  private buildQValueLookup(stateKey: string): QValueLookup {
    try {
      const um = getUnifiedMemory();
      if (!um.isInitialized()) return () => undefined;
      const db = um.getDatabase();
      // Verify the Q-table exists; many CLI commands run without ever
      // initializing the schema and the SELECT below would throw.
      const tableExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rl_q_values'")
        .get();
      if (!tableExists) return () => undefined;

      const stmt = db.prepare(`
        SELECT q_value, visits FROM rl_q_values
         WHERE algorithm = 'q-learning'
           AND agent_id = 'aqe-hook-router'
           AND state_key = ?
           AND action_key = ?
      `);

      return (agentType: string) => {
        try {
          const row = stmt.get(stateKey, agentType) as
            | { q_value: number; visits: number }
            | undefined;
          if (!row) return undefined;
          return { qValue: row.q_value, visits: row.visits };
        } catch {
          return undefined;
        }
      };
    } catch {
      return () => undefined;
    }
  }

  /**
   * Get guidance for a domain
   */
  getGuidance(domain: QEDomain, _context?: Partial<QEPatternContext>): QEGuidance {
    return getGuidance(domain);
  }

  /**
   * Generate guidance context for Claude
   */
  generateContext(
    domain: QEDomain,
    context?: { framework?: TestFramework; language?: ProgrammingLanguage }
  ): string {
    return generateGuidanceContext(domain, context || {});
  }

  /**
   * Check for anti-patterns
   */
  checkAntiPatterns(domain: QEDomain, content: string) {
    return checkAntiPatterns(domain, content);
  }

  /**
   * Generate embedding for text
   *
   * Uses ONNX transformer embeddings when available, with hash-based fallback
   * for ARM64 or when transformers module cannot be loaded.
   */
  async embed(text: string): Promise<number[]> {
    // Try ONNX / endpoint embeddings if enabled
    if (this.config.useONNXEmbeddings) {
      try {
        const { computeRealEmbedding } = await import('./real-embeddings.js');
        const embedding = await computeRealEmbedding(text);
        // Resize to configured dimension if needed (384 -> 128)
        if (embedding.length !== this.config.embeddingDimension) {
          return resizeEmbedding(embedding, this.config.embeddingDimension);
        }
        const spaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
        if (spaceId) this.embeddingProvenance.set(embedding, spaceId);
        return embedding;
      } catch (error) {
        // ADR-097: if the external embedder endpoint is configured, we MUST NOT
        // silently fall back to hash embeddings — they would poison the HNSW
        // index by mixing non-comparable vectors. Propagate the throw so the
        // caller can decide (retry, skip the write, etc).
        const { isUsingEndpoint } = await import('./real-embeddings.js');
        if (isUsingEndpoint()) {
          throw error;
        }
        // In-process ARM64 ONNX compatibility issue or module not available —
        // fall through to hash-based embedding (existing pre-ADR-097 behavior).
        if (process.env.DEBUG) {
          logger.warn('ONNX embeddings unavailable, using hash fallback', {
            error: toErrorMessage(error),
          });
        }
      }
    }

    // Hash-based fallback (always works, including ARM64)
    return hashEmbedding(text, this.config.embeddingDimension);
  }

  /**
   * #1187: embed for pattern store, search and routing, or null when the
   * embedder endpoint fails at runtime. Callers then store the pattern
   * text-only and search by text, as they do without an embedding runtime.
   * ADR-097 still holds: no hash vector stands in for an endpoint vector.
   * #1204: after a failure the embedder is not called again until a
   * background retry, due `embedderRetryIntervalMs` later, finds it working.
   */
  private async embedForPatterns(text: string): Promise<number[] | null> {
    if (!this.embedderRecovery.isAvailable()) return null;
    try {
      return await this.embed(text);
    } catch (error) {
      const reason = toErrorMessage(error);
      const message = 'Embedder failed: storing and searching patterns by text only';
      if (this.embedderRecovery.markUnavailable(reason)) {
        logger.warn(message, { error: reason });
      } else {
        logger.debug(message, { error: reason });
      }
      return null;
    }
  }

  /**
   * #1204: why the embedder failed, while patterns are stored and searched
   * by text only because of that failure; null while it works or was never
   * needed. A missing embedding runtime with no endpoint configured is not a
   * failure: there embed() returns a hash vector, which is stored text-only.
   */
  getEmbedderFailure(): string | null {
    return this.embedderRecovery.unavailableReason;
  }

  /**
   * Get statistics
   */
  async getStats(): Promise<QEReasoningBankStats> {
    if (!this.initialized) {
      await this.initialize();
    }

    const patternStoreStats = await this.patternStore.getStats();

    const byDomain: Record<QEDomain, number> = {} as Record<QEDomain, number>;
    for (const domain of QE_DOMAIN_LIST) {
      byDomain[domain] = patternStoreStats.byDomain[domain] || 0;
    }

    // DB fallback (#454): in-memory `this.stats` is reset on every process
    // start, but every hook invocation spawns a fresh node. Without a DB
    // fallback, `aqe hooks stats` always reports zeros even when historical
    // routing_outcomes / qe_pattern_usage rows exist.
    //
    // routing_outcomes / qe_pattern_usage are written synchronously on every
    // recordOutcome()/routeTask() call, so the DB aggregate is always a
    // superset of (>=) the in-memory counters for this process. Previously
    // this only consulted the DB when the in-memory counter was exactly
    // zero, which made reported totals regress the moment in-memory ticked
    // past zero mid-session — a cold-start call would correctly report the
    // historical DB total, then the very next call after one recordOutcome()
    // would drop to reporting just "1" instead of "historical total + 1".
    // Taking the max keeps the number monotonic while still tolerating a
    // failed/unavailable DB aggregate (falls back to in-memory).
    let routingRequests = this.stats.routingRequests;
    let avgRoutingConfidence =
      this.stats.routingRequests > 0
        ? this.stats.totalRoutingConfidence / this.stats.routingRequests
        : 0;
    let learningOutcomes = this.stats.learningOutcomes;
    // In process each recorded outcome is its own run; the DB groups by runId.
    let measuredOutcomes = this.stats.measuredOutcomes;
    let unmeasuredOutcomes = this.stats.learningOutcomes - this.stats.measuredOutcomes;
    let successfulOutcomes = this.stats.successfulOutcomes;

    try {
      const agg = this.getSqliteStore().getAggregateOutcomeStats();
      if (agg.routingRequests > routingRequests) {
        routingRequests = agg.routingRequests;
        avgRoutingConfidence = agg.avgRoutingConfidence;
      }
      if (agg.learningOutcomes > learningOutcomes) {
        learningOutcomes = agg.learningOutcomes;
        measuredOutcomes = agg.measuredOutcomes;
        unmeasuredOutcomes = agg.unmeasuredOutcomes;
        successfulOutcomes = agg.successfulOutcomes;
      }
    } catch {
      // best-effort — never let stats reporting crash the host
    }

    // #1129: the rate is over measured outcomes only. A usage row that only
    // records a completed call says nothing about whether the result was
    // good, so with none measured there is no rate to report.
    const patternSuccessRate = measuredOutcomes > 0 ? successfulOutcomes / measuredOutcomes : null;

    return {
      totalPatterns: patternStoreStats.totalPatterns,
      byDomain,
      routingRequests,
      avgRoutingConfidence,
      learningOutcomes,
      measuredOutcomes,
      unmeasuredOutcomes,
      patternSuccessRate,
      ...(patternSuccessRate === null ? { evidenceStatus: 'insufficient-evidence' as const } : {}),
      patternStoreStats,
    };
  }

  /**
   * Dispose the reasoning bank
   */
  async dispose(): Promise<void> {
    await this.patternStore.dispose();
    if (this.sqliteStore) {
      this.sqliteStore.close();
      this.sqliteStore = null;
    }
    if (this.rvfDualWriter) {
      try { this.rvfDualWriter.close(); } catch { /* ignore */ }
      this.rvfDualWriter = null;
    }
    this.initialized = false;
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a new QEReasoningBank instance
 */
export function createQEReasoningBank(
  memory: MemoryBackend,
  eventBus?: EventBus,
  config?: Partial<QEReasoningBankConfig>,
  coherenceService?: import('../integrations/coherence/coherence-service.js').ICoherenceService
): QEReasoningBank {
  return new QEReasoningBank(memory, eventBus, config, coherenceService);
}

// ============================================================================
// Re-exports from extracted modules
// ============================================================================

// Re-export all types/interfaces/constants so existing import paths work unchanged
export { DEFAULT_QE_REASONING_BANK_CONFIG } from './qe-reasoning-bank-types.js';

export type {
  QEReasoningBankConfig,
  QERoutingRequest,
  QERoutingResult,
  LearningOutcome,
  PromotionBlockedEvent,
  IQEReasoningBank,
  QEReasoningBankStats,
} from './qe-reasoning-bank-types.js';

export { PRETRAINED_PATTERNS } from './pretrained-patterns.js';

export {
  AGENT_CAPABILITIES,
  RELATED_DOMAINS,
  calculateAgentScores,
} from './agent-routing.js';

export type {
  AgentCapabilityProfile,
  ScoredAgent,
  RoutingWeights,
} from './agent-routing.js';

// ============================================================================
// Convenience Exports (preserved from original)
// ============================================================================

export {
  detectQEDomain,
  detectQEDomains,
  mapQEDomainToAQE,
  applyPatternTemplate,
} from './qe-patterns.js';

export type {
  QEPattern,
  QEPatternType,
  QEDomain,
  QEPatternContext,
  ProgrammingLanguage,
  TestFramework,
  CreateQEPatternOptions,
} from './qe-patterns.js';

export {
  getGuidance,
  getCombinedGuidance,
  generateGuidanceContext,
} from './qe-guidance.js';

export type { QEGuidance } from './qe-guidance.js';
