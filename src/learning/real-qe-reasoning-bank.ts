/**
 * Real QE ReasoningBank - Standalone Implementation
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * This implementation:
 * - Standalone implementation (HybridReasoningBank has problematic singleton behavior)
 * - Uses REAL transformer embeddings (@xenova/transformers)
 * - Uses REAL SQLite persistence (better-sqlite3)
 * - Uses REAL HNSW indexing (hnswlib-node)
 *
 * NO fake claims, NO hash-based "embeddings", NO silent fallbacks.
 *
 * NOTE: We don't extend HybridReasoningBank because:
 * 1. It has a bug where Database is not imported (requires globalThis polyfill)
 * 2. It uses SharedMemoryPool singleton that causes repeated re-initialization
 * 3. Standalone implementation gives us full control and better performance
 */
import { v4 as uuidv4 } from 'uuid';
import { LoggerFactory } from '../logging/index.js';
import type { Logger } from '../logging/index.js';
import { toError, toErrorMessage } from '../shared/error-utils.js';
import { maybeEnhanceRoutingWithPatterns } from './pattern-routing-guidance.js';
import { blendFtsScore, DEFAULT_PATTERN_STORE_CONFIG } from './pattern-store.js';
import { EMBEDDING_SPACE_CANARY } from './embedding-space.js';

const logger: Logger = LoggerFactory.create('RealQEReasoningBank');
import {
  computeRealEmbedding,
  isTransformerAvailable,
  getEmbeddingDimension,
  clearEmbeddingCache,
  getActiveEmbeddingSpaceIdentity,
  type EmbeddingConfig,
} from './real-embeddings.js';
import { EmbedderRecovery, probeEmbedder } from './embedder-recovery.js';
import {
  SQLitePatternStore,
  createSQLitePatternStore,
  type SQLitePersistenceConfig,
} from './sqlite-persistence.js';
import {
  QEPattern,
  QEPatternType,
  QEDomain,
  QEPatternContext,
  CreateQEPatternOptions,
  detectQEDomain,
  detectQEDomains,
  mapQEDomainToAQE,
  QE_DOMAIN_LIST,
  shouldPromotePattern,
  type TestFramework,
  type ProgrammingLanguage,
} from './qe-patterns.js';
import {
  QEGuidance,
  getGuidance,
  getCombinedGuidance,
  generateGuidanceContext,
  checkAntiPatterns,
} from './qe-guidance.js';
import { AsymmetricLearningEngine } from './asymmetric-learning.js';
import type { Result } from '../shared/types/index.js';
import { ok, err } from '../shared/types/index.js';
import { CircularBuffer } from '../shared/utils/circular-buffer.js';
import { safeJsonParse } from '../shared/safe-json.js';

// ADR-058: @claude-flow/guidance governance integration
import {
  memoryWriteGateIntegration,
  createMemoryPattern,
  isMemoryWriteGateEnabled,
} from '../governance/index.js';
import { observedTrajectorySql, isLegacyHookDerivedPattern } from './hook-outcome-provenance.js';
import { reconcileRvfWithSqlite, type RvfReconcileTarget } from './rvf-reconcile.js';
import { getSharedRvfAdapter } from '../integrations/ruvector/shared-rvf-adapter.js';
import { isRVFPatternStoreEnabled } from '../integrations/ruvector/feature-flags.js';

// ============================================================================
// Configuration
// ============================================================================

export interface RealQEReasoningBankConfig {
  /** SQLite database configuration */
  sqlite: Partial<SQLitePersistenceConfig>;

  /** Embedding model configuration */
  embeddings: Partial<EmbeddingConfig>;

  /** Enable learning from outcomes */
  enableLearning: boolean;

  /** Enable task routing */
  enableRouting: boolean;

  /** Enable guidance generation */
  enableGuidance: boolean;

  /** HNSW index parameters */
  hnsw: {
    M: number;
    efConstruction: number;
    efSearch: number;
  };

  /** Routing weights */
  routingWeights: {
    similarity: number;
    performance: number;
    capabilities: number;
  };

  /** Coherence energy threshold for pattern promotion (ADR-052) */
  coherenceThreshold?: number;

  /**
   * #1187: after the embedder fails (at startup or at runtime), wait this long
   * before trying it again. Until then pattern search is lexical-only.
   */
  embedderRetryIntervalMs?: number;
}

export const DEFAULT_REAL_CONFIG: RealQEReasoningBankConfig = {
  sqlite: {
    // ADR-046: Now uses unified storage via UnifiedMemoryManager by default
    // dbPath is ignored when useUnified=true (the default)
    dbPath: '.agentic-qe/memory.db', // Legacy fallback path
    walMode: true,
    useUnified: true, // Uses shared .agentic-qe/memory.db
  },
  embeddings: {
    modelName: 'Xenova/all-MiniLM-L6-v2',
    quantized: true,
    enableCache: true,
  },
  enableLearning: true,
  enableRouting: true,
  enableGuidance: true,
  hnsw: {
    M: 16,
    efConstruction: 200,
    efSearch: 100,
  },
  routingWeights: {
    similarity: 0.3,
    performance: 0.4,
    capabilities: 0.3,
  },
  coherenceThreshold: 0.4, // ADR-052: Coherence gate threshold
  embedderRetryIntervalMs: 60_000,
};

// ============================================================================
// Routing Types
// ============================================================================

/** Ranking evidence keeps lexical relevance separate from vector reuse safety. */
export interface RealQEPatternSearchResult {
  pattern: QEPattern;
  score: number;
  similarity: number;
  matchType: 'vector' | 'lexical';
  canReuse: boolean;
}

/**
 * #1022: how pattern search works in this process. Without an embedding
 * runtime the bank stores patterns text-only (vectors pending, filled later by
 * `aqe learning backfill-embeddings`) and searches by SQLite FTS text matching
 * only. No similarity score is computed in that mode. #1187: the same mode
 * applies while an embedder that failed at runtime is unavailable.
 */
export interface PatternSearchStatus {
  mode: 'vector' | 'lexical-only';
  /** Why vector search is unavailable (only for 'lexical-only'). */
  reason?: string;
}

export interface RealQERoutingRequest {
  task: string;
  taskType?: 'test-generation' | 'analysis' | 'debugging' | 'optimization';
  domain?: QEDomain;
  capabilities?: string[];
  context?: Partial<QEPatternContext>;
  /** Append relevant learned patterns to guidance (opt-in for compatibility). */
  includePatternGuidance?: boolean;
}

export interface RealQERoutingResult {
  recommendedAgent: string;
  confidence: number;
  alternatives: Array<{ agent: string; score: number }>;
  domains: QEDomain[];
  patterns: QEPattern[];
  guidance: string[];
  reasoning: string;
  latencyMs: number;
}

export interface LearningOutcome {
  patternId: string;
  success: boolean;
  metrics?: {
    testsPassed?: number;
    testsFailed?: number;
    coverageImprovement?: number;
    executionTimeMs?: number;
  };
  feedback?: string;
}

/**
 * Pattern promotion blocked event (ADR-052)
 */
export interface PromotionBlockedEvent {
  patternId: string;
  patternName: string;
  reason: 'coherence_violation' | 'insufficient_usage' | 'low_quality';
  energy?: number;
  existingPatternConflicts?: string[];
}

// ============================================================================
// Statistics
// ============================================================================

export interface RealQEReasoningBankStats {
  totalPatterns: number;
  byDomain: Record<QEDomain, number>;
  byTier: Record<string, number>;
  routingRequests: number;
  avgRoutingLatencyMs: number;
  p95RoutingLatencyMs: number;
  learningOutcomes: number;
  patternSuccessRate: number;
  embeddingCacheSize: number;
  transformerAvailable: boolean;
  embeddingDimension: number;
  sqliteDbPath: string;
  /** #1022: whether pattern search uses vectors, or text matching only */
  patternSearch: PatternSearchStatus;
  /** ADR-061: Asymmetric learning metrics */
  asymmetricLearning?: {
    failurePenaltyRatio: string;
    quarantinedPatterns: number;
    rehabilitatedPatterns: number;
    avgConfidenceDelta: number;
  };
}

// ============================================================================
// Real QE ReasoningBank Implementation
// ============================================================================

/**
 * Real QE ReasoningBank - Standalone Implementation
 *
 * Standalone implementation with REAL:
 * - Transformer embeddings (all-MiniLM-L6-v2, 384 dimensions)
 * - SQLite persistence (better-sqlite3 with WAL mode)
 * - HNSW vector indexing (hnswlib-node)
 *
 * Does NOT extend HybridReasoningBank due to upstream bugs and problematic singleton behavior.
 */
export class RealQEReasoningBank {
  private readonly qeConfig: RealQEReasoningBankConfig;
  private sqliteStore: SQLitePatternStore;
  private hnswIndex: HierarchicalNSW | null = null;
  private patternIdMap: Map<number, string> = new Map();
  private initialized = false;
  /**
   * #1690: the project's RVF vector index (patterns.rvf), which the migration
   * consistency check compares with SQLite. Null when this bank has its own
   * private database, RVF is off or unavailable, or there is no embedder.
   */
  private rvfIndex: RvfReconcileTarget | null = null;
  /**
   * #1022/#1187/#1204: whether the embedder works. While it does not, patterns
   * are stored text-only and searched by text; it is retried in the background.
   */
  private readonly embedderRecovery: EmbedderRecovery;

  // Statistics tracking - using CircularBuffer for O(1) operations (ADR memory leak fix)
  private stats = {
    routingRequests: 0,
    totalRoutingLatency: 0,
    learningOutcomes: 0,
    successfulOutcomes: 0,
  };

  // Separate CircularBuffer for routing latencies - prevents O(n) shift() calls
  // and bounds memory to exactly 1000 entries
  private routingLatencies = new CircularBuffer<number>(1000);

  // ADR-061: Asymmetric learning engine
  private readonly asymmetricEngine: AsymmetricLearningEngine;

  // QE Agent capability mapping
  private readonly agentCapabilities: Record<string, {
    domains: QEDomain[];
    capabilities: string[];
    performanceScore: number;
  }> = {
    'qe-test-generator': {
      domains: ['test-generation'],
      capabilities: ['test-generation', 'tdd', 'bdd', 'unit-test', 'integration-test'],
      performanceScore: 0.85,
    },
    'qe-coverage-analyzer': {
      domains: ['coverage-analysis'],
      capabilities: ['coverage-analysis', 'gap-detection', 'risk-scoring'],
      performanceScore: 0.92,
    },
    'qe-coverage-specialist': {
      domains: ['coverage-analysis'],
      capabilities: ['sublinear-analysis', 'branch-coverage', 'mutation-testing'],
      performanceScore: 0.88,
    },
    'qe-test-architect': {
      domains: ['test-generation', 'coverage-analysis'],
      capabilities: ['test-strategy', 'test-pyramid', 'architecture'],
      performanceScore: 0.9,
    },
    'qe-api-contract-validator': {
      domains: ['contract-testing'],
      capabilities: ['contract-testing', 'openapi', 'graphql', 'pact'],
      performanceScore: 0.87,
    },
    'qe-security-auditor': {
      domains: ['security-compliance'],
      capabilities: ['sast', 'dast', 'vulnerability', 'owasp'],
      performanceScore: 0.82,
    },
    'qe-visual-tester': {
      domains: ['visual-accessibility'],
      capabilities: ['screenshot', 'visual-regression', 'percy', 'chromatic'],
      performanceScore: 0.8,
    },
    'qe-a11y-ally': {
      domains: ['visual-accessibility'],
      capabilities: ['wcag', 'aria', 'screen-reader', 'contrast'],
      performanceScore: 0.85,
    },
    'qe-performance-tester': {
      domains: ['chaos-resilience'],
      capabilities: ['load-testing', 'stress-testing', 'k6', 'artillery'],
      performanceScore: 0.83,
    },
    'qe-flaky-investigator': {
      domains: ['test-execution'],
      capabilities: ['flaky-detection', 'test-stability', 'retry'],
      performanceScore: 0.78,
    },
    'qe-chaos-engineer': {
      domains: ['chaos-resilience'],
      capabilities: ['chaos-testing', 'resilience', 'fault-injection'],
      performanceScore: 0.75,
    },
  };

  constructor(
    config: Partial<RealQEReasoningBankConfig> = {},
    private readonly coherenceService?: import('../integrations/coherence/coherence-service.js').ICoherenceService
  ) {
    this.qeConfig = { ...DEFAULT_REAL_CONFIG, ...config };
    this.sqliteStore = createSQLitePatternStore(this.qeConfig.sqlite);
    this.asymmetricEngine = new AsymmetricLearningEngine();
    this.embedderRecovery = new EmbedderRecovery({
      retryIntervalMs: this.qeConfig.embedderRetryIntervalMs,
      probe: () => this.probeEmbedderForRetry(),
      onRecovered: () => logger.info('Embedder available again: pattern search uses vectors'),
      onRetryFailed: (error) => logger.debug('Embedder still unavailable', { error: toErrorMessage(error) }),
    });
  }

  /**
   * Initialize the QE ReasoningBank
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    const startTime = performance.now();

    // Initialize SQLite persistence
    await this.sqliteStore.initialize();
    logger.info('SQLite persistence initialized');

    // Establish executable provenance before any persisted vectors enter ANN.
    // #1022: without an embedding runtime (no @huggingface/transformers and no
    // AQE_EMBEDDER_ENDPOINT) run text-only instead of failing: no vector is
    // computed, stored or searched (ADR-097: no hash-embedding fallback).
    try {
      await computeRealEmbedding(EMBEDDING_SPACE_CANARY, this.qeConfig.embeddings);
    } catch (error) {
      this.embedderRecovery.markUnavailable(toErrorMessage(error));
      logger.warn(
        'No embedding runtime: patterns are stored without vectors (pending ' +
        '`aqe learning backfill-embeddings`) and searched by text matching only',
        { reason: this.embedderRecovery.unavailableReason }
      );
    }

    if (this.embedderRecovery.unavailableReason === null) {
      // Initialize HNSW index
      await this.initializeHNSW();
      logger.info('HNSW index initialized');

      // Load existing patterns into HNSW
      await this.loadPatternsIntoHNSW();

      this.rvfIndex = this.resolveRvfIndex();
    }

    // Load foundational patterns ONLY if this is a brand-new database (no tables or genuinely empty).
    // CRITICAL: Do NOT overwrite existing data. If patterns were unexpectedly wiped,
    // loading 22 seed patterns would mask the data loss. Log a warning instead.
    const stats = this.sqliteStore.getStats();
    if (stats.totalPatterns === 0) {
      // Check if there's evidence of prior data (embeddings, usage, trajectories exist)
      const hasHistoricalData = this.sqliteStore.hasAnyHistoricalData?.() ?? false;
      if (hasHistoricalData) {
        logger.error(
          'qe_patterns table is EMPTY but historical data exists — possible data loss! ' +
          'Restore from backup instead of loading seed patterns. ' +
          'Skipping foundational pattern load to avoid masking data loss.'
        );
      } else {
        await this.loadFoundationalPatterns();
      }
    }

    // #1690: vectors this bank stored before it wrote to RVF (the built-in
    // seed patterns on every existing project) reach the index at next start.
    this.reconcileRvfIndex();

    this.initialized = true;
    const initTime = performance.now() - startTime;
    logger.info('Fully initialized', { durationMs: Math.round(initTime) });
  }

  /** #1022: whether pattern search uses vectors or text matching only. */
  getPatternSearchStatus(): PatternSearchStatus {
    const reason = this.embedderRecovery.unavailableReason;
    return reason === null ? { mode: 'vector' } : { mode: 'lexical-only', reason };
  }

  /**
   * #1187: embed `text`, or return undefined when the embedder is unavailable.
   * A runtime failure switches this bank to lexical-only (reported by
   * getPatternSearchStatus): callers then store patterns text-only and search
   * by text. The embedder is tried again once `embedderRetryIntervalMs` has
   * passed, so a short outage, at startup or later, does not last until restart.
   * #1204: that retry runs in the background; this call stays text-only.
   */
  private async embedOrUndefined(text: string): Promise<number[] | undefined> {
    if (!this.embedderRecovery.isAvailable()) return undefined;
    try {
      return await computeRealEmbedding(text, this.qeConfig.embeddings);
    } catch (error) {
      const reason = `Embedder failed at runtime: ${toErrorMessage(error)}`;
      if (this.embedderRecovery.markUnavailable(reason)) {
        logger.warn(
          'Embedder failed: patterns are stored without vectors and searched by ' +
          'text matching only until it recovers',
          { reason }
        );
      }
      return undefined;
    }
  }

  /** #1187: the retry probe; vector search needs the HNSW index as well. */
  private async probeEmbedderForRetry(): Promise<void> {
    await probeEmbedder(this.qeConfig.embeddings);
    if (!this.hnswIndex) {
      await this.initializeHNSW();
      await this.loadPatternsIntoHNSW();
    }
  }

  /**
   * Initialize HNSW index for fast similarity search
   */
  private async initializeHNSW(): Promise<void> {
    try {
      // Import hnswlib-node
      // Note: Dynamic import returns { default: { HierarchicalNSW, ... } } structure
      const hnswModule = await import('hnswlib-node');
      // Access through default due to ES module interop
      const hnswDefault = hnswModule.default as unknown as Record<string, unknown> | undefined;
      const HierarchicalNSWCandidate = hnswDefault?.HierarchicalNSW || hnswModule.HierarchicalNSW;

      if (typeof HierarchicalNSWCandidate !== 'function') {
        throw new Error('HierarchicalNSW not found in hnswlib-node module');
      }

      const HierarchicalNSWConstructor = HierarchicalNSWCandidate as new (...args: unknown[]) => HierarchicalNSW;
      const dimension = getEmbeddingDimension();

      // Create HNSW index with metric and dimensions (2 arguments)
      // metric: 'cosine' | 'l2' | 'ip'
      this.hnswIndex = new HierarchicalNSWConstructor('cosine', dimension);
      this.hnswIndex!.initIndex(
        100000, // max elements
        this.qeConfig.hnsw.M,
        this.qeConfig.hnsw.efConstruction
      );
      this.hnswIndex!.setEf(this.qeConfig.hnsw.efSearch);

      logger.info('HNSW initialized', { dimension, M: this.qeConfig.hnsw.M });
    } catch (error) {
      logger.error('HNSW initialization failed', error instanceof Error ? error : undefined);
      throw error; // Don't silently fall back - fail explicitly
    }
  }

  /**
   * Load existing patterns into HNSW index
   */
  private async loadPatternsIntoHNSW(): Promise<void> {
    if (!this.hnswIndex) return;

    const embeddings = this.sqliteStore.getAllEmbeddings();
    const expectedDim = getEmbeddingDimension();
    let loaded = 0;
    let skipped = 0;

    const activeSpaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
    for (const { patternId, embedding, spaceId } of embeddings) {
      // Skip invalid or corrupted embeddings
      if (!activeSpaceId || spaceId !== activeSpaceId || !embedding || !Array.isArray(embedding) || embedding.length !== expectedDim) {
        skipped++;
        continue;
      }

      const index = this.hnswIndex.getCurrentCount();
      this.hnswIndex.addPoint(embedding, index);
      this.patternIdMap.set(index, patternId);
      loaded++;
    }

    if (skipped > 0) {
      logger.warn('Skipped invalid embeddings', { skipped, expectedDim });
    }
    logger.info('Loaded patterns into HNSW index', { count: loaded });
  }

  /**
   * #1690: the shared patterns.rvf index, only when this bank writes the
   * project's unified memory.db (the database the index mirrors). A private
   * database (useUnified: false, e.g. tests) must never feed the project's
   * index. AQE_RVF_MODE=sqlite-only, the in-memory backend and a disabled RVF
   * pattern store all leave RVF untouched.
   */
  private resolveRvfIndex(): RvfReconcileTarget | null {
    if (this.qeConfig.sqlite?.useUnified === false) return null;
    if (process.env.AQE_RVF_MODE === 'sqlite-only') return null;
    if (process.env.AQE_MEMORY_BACKEND === 'memory') return null;
    try {
      if (!isRVFPatternStoreEnabled()) return null;
      const adapter = getSharedRvfAdapter();
      const has = adapter?.has?.bind(adapter);
      if (!adapter || !has) return null;
      // Add-only view: this bank ingests missing vectors and never deletes.
      return { ingest: (entries) => adapter.ingest(entries), has };
    } catch (error) {
      logger.debug('RVF index unavailable; patterns stay SQLite-only', { error: toErrorMessage(error) });
      return null;
    }
  }

  /**
   * #1690: ingest one stored vector into the RVF index, after SQLite (the
   * source of truth). Idempotent; an RVF failure never fails the store.
   */
  private indexVectorInRvf(patternId: string, embedding: number[] | undefined): void {
    const index = this.rvfIndex;
    if (!index || !embedding || embedding.length === 0) return;
    if (!getActiveEmbeddingSpaceIdentity()?.spaceId) return;
    try {
      if (index.has?.(patternId)) return;
      index.ingest([{ id: patternId, vector: new Float32Array(embedding) }]);
    } catch (error) {
      logger.warn('RVF index write failed (non-fatal; reconciled at next start)', {
        patternId,
        error: toErrorMessage(error),
      });
    }
  }

  /**
   * #1690: ingest active-space SQLite vectors the RVF index lacks. Idempotent
   * (ids already indexed are skipped) and capped by AQE_RVF_BACKFILL_LIMIT.
   */
  private reconcileRvfIndex(): void {
    const index = this.rvfIndex;
    const spaceId = getActiveEmbeddingSpaceIdentity()?.spaceId;
    if (!index || !spaceId) return;
    try {
      const env = Number(process.env.AQE_RVF_BACKFILL_LIMIT);
      const limit = Number.isFinite(env) && env > 0 ? Math.floor(env) : 1000;
      const result = reconcileRvfWithSqlite(index, this.sqliteStore, spaceId, limit);
      if (result.missing > 0) {
        logger.info('Reconciled RVF index with SQLite vectors', { ...result });
      }
    } catch (error) {
      logger.warn('RVF reconcile failed (non-fatal)', { error: toErrorMessage(error) });
    }
  }

  /**
   * Load foundational QE patterns
   */
  private async loadFoundationalPatterns(): Promise<void> {
    const foundationalPatterns: CreateQEPatternOptions[] = [
      {
        patternType: 'test-template',
        name: 'AAA Unit Test',
        description: 'Arrange-Act-Assert pattern for clear, maintainable unit tests',
        template: {
          type: 'code',
          content: `describe('{{className}}', () => {
  describe('{{methodName}}', () => {
    it('should {{expectedBehavior}}', {{async}} () => {
      // Arrange
      {{arrangeCode}}

      // Act
      {{actCode}}

      // Assert
      {{assertCode}}
    });
  });
});`,
          variables: [
            { name: 'className', type: 'string', required: true },
            { name: 'methodName', type: 'string', required: true },
            { name: 'expectedBehavior', type: 'string', required: true },
          ],
        },
        context: { testType: 'unit', tags: ['unit-test', 'aaa', 'best-practice'] },
      },
      {
        patternType: 'coverage-strategy',
        name: 'Risk-Based Coverage',
        description: 'Prioritize coverage by code risk and complexity',
        template: {
          type: 'prompt',
          content: 'Analyze coverage gaps focusing on critical business logic, error handling, and high-complexity functions.',
          variables: [],
        },
        context: { tags: ['coverage', 'risk-based'] },
      },
    ];

    for (const options of foundationalPatterns) {
      try {
        await this.storeQEPattern(options);
      } catch (error) {
        logger.warn('Failed to load foundational pattern', { name: options.name, error });
      }
    }

    logger.info('Loaded foundational patterns', { count: foundationalPatterns.length });
  }

  /**
   * Store a QE pattern with REAL embeddings
   * ADR-058: Integrates with MemoryWriteGate for contradiction detection
   */
  async storeQEPattern(options: CreateQEPatternOptions): Promise<Result<QEPattern>> {
    // Require explicit initialization - don't auto-initialize to avoid memory issues

    try {
      // Generate REAL embedding using transformer model. #1022/#1187: without
      // a working embedder the pattern is stored text-only (vector pending).
      const textToEmbed = `${options.name} ${options.description || ''} ${options.context?.tags?.join(' ') || ''}`;
      const embedding = await this.embedOrUndefined(textToEmbed);

      // Detect QE domain
      const qeDomain = detectQEDomain(textToEmbed) || 'test-generation';

      // ADR-058: Check MemoryWriteGate for contradictions before storing
      if (isMemoryWriteGateEnabled()) {
        try {
          const memoryPattern = createMemoryPattern(
            options.name,
            {
              description: options.description,
              template: options.template,
              patternType: options.patternType,
            },
            mapQEDomainToAQE(qeDomain),
            {
              tags: options.context?.tags,
            }
          );

          const decision = await memoryWriteGateIntegration.evaluateWrite(memoryPattern);

          if (!decision.allowed) {
            logger.warn('Pattern blocked by MemoryWriteGate', {
              name: options.name,
              reason: decision.reason,
              conflicts: decision.conflictingPatterns?.join(', ') || 'none',
            });

            // In non-strict mode, log and continue; in strict mode, reject
            if (decision.reason?.includes('strict')) {
              return err(new Error(`Pattern blocked by governance: ${decision.reason}`));
            }
            // Non-strict: warn but allow (governance logs the violation)
          }
        } catch (govError) {
          // Non-fatal: log but continue if governance check fails
          logger.warn('MemoryWriteGate check error (continuing)', { error: govError });
        }
      }

      // Generate pattern ID
      const patternId = uuidv4();

      // Create pattern object
      const pattern: QEPattern = {
        id: patternId,
        patternType: options.patternType,
        qeDomain,
        domain: mapQEDomainToAQE(qeDomain),
        name: options.name,
        description: options.description || '',
        confidence: 0.5,
        usageCount: 0,
        successRate: 0,
        qualityScore: 0,
        tier: 'short-term',
        template: options.template as QEPattern['template'],
        context: { tags: [], ...options.context } as QEPatternContext,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        successfulUses: 0,
        embedding,
        // Token tracking fields (ADR-042)
        reusable: false,
        reuseCount: 0,
        averageTokenSavings: 0,
      };

      // Store in SQLite (queued, #1283)
      await this.persist(() => this.sqliteStore.storePattern(pattern, embedding));

      // #1690: dual-write the vector to the RVF index (SQLite first).
      this.indexVectorInRvf(patternId, embedding);

      // Add to HNSW index
      if (this.hnswIndex && embedding) {
        const index = this.hnswIndex.getCurrentCount();
        this.hnswIndex.addPoint(embedding, index);
        this.patternIdMap.set(index, patternId);
      }

      // ADR-058: Register pattern with MemoryWriteGate for future contradiction detection
      if (isMemoryWriteGateEnabled()) {
        try {
          memoryWriteGateIntegration.registerPattern({
            key: patternId,
            value: {
              name: pattern.name,
              description: pattern.description,
              patternType: pattern.patternType,
            },
            domain: pattern.domain,
          });
        } catch (regError) {
          // Non-fatal: registration failure doesn't affect storage
          logger.warn('Pattern registration with MemoryWriteGate failed', { error: regError });
        }
      }

      return ok(pattern);
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Search patterns using REAL vector similarity (HNSW)
   */
  async searchQEPatterns(
    query: string,
    options: { limit?: number; domain?: QEDomain; minSimilarity?: number } = {}
  ): Promise<Result<RealQEPatternSearchResult[]>> {
    // Require explicit initialization - don't auto-initialize to avoid memory issues

    const startTime = performance.now();

    try {
      const limit = options.limit || 10;
      const patterns: RealQEPatternSearchResult[] = [];

      // #1022/#1187: without a working embedder only the lexical (FTS) branch
      // below runs; its hits are labelled matchType 'lexical'.
      const queryEmbedding = await this.embedOrUndefined(query);
      if (queryEmbedding) {
        if (!this.hnswIndex) {
          return err(new Error('HNSW index not available'));
        }
        this.collectVectorMatches(queryEmbedding, limit, options, patterns);
      }

      const existing = new Map(patterns.map(hit => [hit.pattern.id, hit]));
      for (const lexical of this.sqliteStore.searchFTS(query, limit * 2)) {
        const vector = existing.get(lexical.id);
        if (vector) {
          vector.score = blendFtsScore(vector.score, lexical.ftsScore * lexical.coverage);
          continue;
        }
        // A vector threshold requires measured vector evidence. A rejected
        // vector must never re-enter through the lexical-only branch.
        if (options.minSimilarity !== undefined) continue;
        const pattern = this.sqliteStore.getPattern(lexical.id);
        if (!pattern || (options.domain && pattern.qeDomain !== options.domain)) continue;
        // #1501: its stats are the hooks' constant successes
        if (isLegacyHookDerivedPattern(pattern)) continue;
        patterns.push({ pattern, score: 0.5 * lexical.ftsScore * lexical.coverage,
          similarity: 0, matchType: 'lexical', canReuse: false });
      }
      patterns.sort((a, b) => b.score - a.score);

      const searchTime = performance.now() - startTime;
      if (searchTime > 10) {
        logger.warn('Slow search', { searchTimeMs: Number(searchTime.toFixed(1)) });
      }

      return ok(patterns.slice(0, limit));
    } catch (error) {
      return err(toError(error));
    }
  }

  /** Append HNSW vector matches for the query embedding to `patterns`. */
  private collectVectorMatches(
    queryEmbedding: number[],
    limit: number,
    options: { domain?: QEDomain; minSimilarity?: number },
    patterns: RealQEPatternSearchResult[]
  ): void {
    // Search HNSW index
    const results = this.hnswIndex!.searchKnn(queryEmbedding, limit * 2); // Get extra for filtering

    for (let i = 0; i < results.neighbors.length; i++) {
      const hnswIndex = results.neighbors[i];
      const distance = results.distances[i];
      const similarity = 1 - distance; // Convert distance to similarity

      if (options.minSimilarity !== undefined && similarity < options.minSimilarity) {
        continue;
      }

      const patternId = this.patternIdMap.get(hnswIndex);
      if (!patternId) continue;

      const pattern = this.sqliteStore.getPattern(patternId);
      if (!pattern) continue;

      // #1501: a pattern consolidated from legacy hook experiences ranks on
      // the hooks' constant successes and carries no other content.
      if (isLegacyHookDerivedPattern(pattern)) continue;

      // Filter by domain if specified
      if (options.domain && pattern.qeDomain !== options.domain) {
        continue;
      }

      const reuse = DEFAULT_PATTERN_STORE_CONFIG.reuseOptimization;
      const ageDays = (Date.now() - new Date(pattern.lastUsedAt).getTime()) / 86_400_000;
      patterns.push({ pattern, similarity, score: similarity, matchType: 'vector',
        canReuse: Boolean(pattern.reusable && similarity >= reuse.minSimilarityForReuse
          && pattern.successRate >= reuse.minSuccessRateForReuse && ageDays <= reuse.maxAgeForReuse),
      });
    }
  }

  /**
   * Route a task to optimal agent
   */
  async routeTask(request: RealQERoutingRequest): Promise<Result<RealQERoutingResult>> {
    // Require explicit initialization - don't auto-initialize to avoid memory issues

    const startTime = performance.now();
    this.stats.routingRequests++;

    try {
      // Detect domains
      const detectedDomains = request.domain
        ? [request.domain]
        : detectQEDomains(request.task);

      if (detectedDomains.length === 0) {
        detectedDomains.push('test-generation');
      }

      // Search for similar patterns
      const searchResult = await this.searchQEPatterns(request.task, {
        limit: 10,
        domain: detectedDomains[0],
      });

      const patterns = searchResult.success ? searchResult.value.map(r => r.pattern) : [];

      // Calculate agent scores
      const agentScores: Array<{ agent: string; score: number; reasoning: string[] }> = [];

      for (const [agentType, profile] of Object.entries(this.agentCapabilities)) {
        let score = 0;
        const reasoning: string[] = [];

        // Domain match
        const domainMatch = detectedDomains.filter(d => profile.domains.includes(d)).length;
        const domainScore = domainMatch > 0 ? (domainMatch / detectedDomains.length) * 0.4 : 0;
        score += domainScore * this.qeConfig.routingWeights.similarity;
        if (domainScore > 0) reasoning.push(`Domain: ${(domainScore * 100).toFixed(0)}%`);

        // Capability match
        if (request.capabilities && request.capabilities.length > 0) {
          const capMatch = request.capabilities.filter(c =>
            profile.capabilities.some(pc => pc.toLowerCase().includes(c.toLowerCase()))
          ).length;
          const capScore = capMatch > 0 ? (capMatch / request.capabilities.length) * 0.3 : 0;
          score += capScore * this.qeConfig.routingWeights.capabilities;
          if (capScore > 0) reasoning.push(`Caps: ${(capScore * 100).toFixed(0)}%`);
        } else {
          score += 0.15 * this.qeConfig.routingWeights.capabilities;
        }

        // Performance
        score += profile.performanceScore * 0.3 * this.qeConfig.routingWeights.performance;
        reasoning.push(`Perf: ${(profile.performanceScore * 100).toFixed(0)}%`);

        agentScores.push({ agent: agentType, score, reasoning });
      }

      agentScores.sort((a, b) => b.score - a.score);

      const recommended = agentScores[0];
      const alternatives = agentScores.slice(1, 4);

      // Generate guidance
      const guidance: string[] = [];
      if (this.qeConfig.enableGuidance && detectedDomains.length > 0) {
        const domainGuidance = getCombinedGuidance(detectedDomains[0], {
          framework: request.context?.framework,
          language: request.context?.language,
          includeAntiPatterns: true,
        });
        guidance.push(...domainGuidance.slice(0, 5));
      }

      const latencyMs = performance.now() - startTime;
      this.stats.totalRoutingLatency += latencyMs;
      // CircularBuffer handles bounded size automatically - O(1) operation
      this.routingLatencies.push(latencyMs);

      const result: RealQERoutingResult = {
        recommendedAgent: recommended.agent,
        confidence: recommended.score,
        alternatives: alternatives.map(a => ({ agent: a.agent, score: a.score })),
        domains: detectedDomains,
        patterns,
        guidance,
        reasoning: recommended.reasoning.join('; '),
        latencyMs,
      };

      return ok(maybeEnhanceRoutingWithPatterns(
        request.includePatternGuidance,
        result,
        searchResult.success ? searchResult.value : [],
      ));
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Record pattern usage outcome
   */
  async recordOutcome(outcome: LearningOutcome): Promise<Result<void>> {
    // Require explicit initialization - don't auto-initialize to avoid memory issues

    if (!this.qeConfig.enableLearning) {
      return ok(undefined);
    }

    try {
      // #1283: writes go through the shared connection's write queue, so a
      // locked memory.db does not freeze the MCP server during the tool call.
      await this.persist(() => this.sqliteStore.recordUsage(
        outcome.patternId,
        outcome.success,
        outcome.metrics,
        outcome.feedback
      ));

      this.stats.learningOutcomes++;
      if (outcome.success) {
        this.stats.successfulOutcomes++;
      }

      // ADR-061: Apply asymmetric confidence update (10:1 failure penalty).
      // Read and update in one queued unit, so the update uses the current confidence.
      const pattern = await this.persist(() => {
        const current = this.sqliteStore.getPattern(outcome.patternId);
        if (!current) return current;
        const domain = current.qeDomain;
        const newConfidence = this.asymmetricEngine.computeConfidenceUpdate(
          current.confidence,
          outcome.success ? 'success' : 'failure',
          domain
        );

        // Check for quarantine
        const quarantineDecision = this.asymmetricEngine.shouldQuarantine(newConfidence, domain);
        if (quarantineDecision.shouldQuarantine) {
          logger.info('Pattern quarantined (asymmetric drop)', { name: current.name });
        }

        // Apply the asymmetric confidence update
        this.sqliteStore.updatePattern(outcome.patternId, {
          confidence: newConfidence,
        });
        return current;
      });
      if (pattern) {
        // Check if pattern should be promoted (with coherence gate)
        if (await this.checkPatternPromotionWithCoherence(pattern)) {
          await this.persist(() => this.sqliteStore.promotePattern(outcome.patternId));
          logger.info('Pattern promoted to long-term', { name: pattern.name });
        }
      }

      return ok(undefined);
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Check if a pattern should be promoted with coherence gate (ADR-052)
   *
   * This method implements a two-stage promotion check:
   * 1. Basic criteria (usage and quality) - cheap to check
   * 2. Coherence criteria (only if basic passes) - expensive, requires coherence service
   *
   * @param pattern - Pattern to evaluate for promotion
   * @returns true if pattern should be promoted, false otherwise
   */
  private async checkPatternPromotionWithCoherence(pattern: QEPattern): Promise<boolean> {
    // 1. Check basic criteria first (cheap)
    const basicCheck = shouldPromotePattern(pattern);
    if (!basicCheck.meetsUsageCriteria || !basicCheck.meetsQualityCriteria) {
      return false;
    }

    // 2. Check coherence with existing long-term patterns (expensive, only if basic passes)
    if (this.coherenceService && this.coherenceService.isInitialized()) {
      const longTermPatterns = await this.getLongTermPatterns();

      // Create coherence check with candidate pattern added to long-term set
      const allPatterns = [...longTermPatterns, pattern];
      const coherenceNodes = allPatterns.map(p => ({
        id: p.id,
        embedding: p.embedding || [],
        weight: p.confidence,
        metadata: { name: p.name, domain: p.qeDomain },
      }));

      const coherenceResult = await this.coherenceService.checkCoherence(coherenceNodes);

      if (coherenceResult.energy >= (this.qeConfig.coherenceThreshold || 0.4)) {
        // Promotion blocked due to coherence violation
        // Note: RealQEReasoningBank doesn't have eventBus, so we just log
        logger.info('Pattern promotion blocked due to coherence violation', {
          name: pattern.name,
          energy: coherenceResult.energy,
        });

        if (coherenceResult.contradictions && coherenceResult.contradictions.length > 0) {
          logger.info('Conflicts with existing patterns', {
            conflictingNodeIds: coherenceResult.contradictions.map(c => c.nodeIds).flat(),
          });
        }

        return false;
      }
    }

    return true;
  }

  /**
   * Get all long-term patterns for coherence checking
   *
   * @returns Array of long-term patterns
   */
  private async getLongTermPatterns(): Promise<QEPattern[]> {
    // Use SQLite getPatterns method with tier filter
    const patterns = this.sqliteStore.getPatterns({ limit: 1000 });
    return patterns.filter(p => p.tier === 'long-term');
  }

  /**
   * Check if pattern should be promoted to long-term
   */
  private shouldPromote(pattern: QEPattern): boolean {
    return (
      pattern.tier === 'short-term' &&
      pattern.successfulUses >= 3 &&
      pattern.successRate >= 0.7 &&
      pattern.confidence >= 0.6
    );
  }

  /**
   * Get QE guidance for a domain
   */
  getQEGuidance(domain: QEDomain): QEGuidance {
    return getGuidance(domain);
  }

  /**
   * Generate guidance context
   */
  generateQEContext(
    domain: QEDomain,
    context?: { framework?: string; language?: string }
  ): string {
    return generateGuidanceContext(domain, (context || {}) as { framework?: TestFramework; language?: ProgrammingLanguage });
  }

  /**
   * Check for anti-patterns
   */
  checkQEAntiPatterns(domain: QEDomain, content: string) {
    return checkAntiPatterns(domain, content);
  }

  /**
   * Get REAL statistics with REAL metrics
   */
  async getQEStats(): Promise<RealQEReasoningBankStats> {
    // Require explicit initialization - don't auto-initialize to avoid memory issues

    const sqliteStats = this.sqliteStore.getStats();

    // Calculate P95 latency using CircularBuffer's percentile method
    const p95Latency = this.routingLatencies.percentile(95) || 0;

    const byDomain: Record<QEDomain, number> = {} as Record<QEDomain, number>;
    for (const domain of QE_DOMAIN_LIST) {
      byDomain[domain] = sqliteStats.byDomain[domain] || 0;
    }

    return {
      totalPatterns: sqliteStats.totalPatterns,
      byDomain,
      byTier: sqliteStats.byTier,
      routingRequests: this.stats.routingRequests,
      avgRoutingLatencyMs: this.stats.routingRequests > 0
        ? this.stats.totalRoutingLatency / this.stats.routingRequests
        : 0,
      p95RoutingLatencyMs: p95Latency,
      learningOutcomes: this.stats.learningOutcomes,
      patternSuccessRate: this.stats.learningOutcomes > 0
        ? this.stats.successfulOutcomes / this.stats.learningOutcomes
        : 0,
      embeddingCacheSize: 0, // Would need to track this in real-embeddings
      transformerAvailable: isTransformerAvailable(),
      patternSearch: this.getPatternSearchStatus(),
      embeddingDimension: getEmbeddingDimension(),
      sqliteDbPath: this.qeConfig.sqlite.dbPath || '.agentic-qe/memory.db',
      // ADR-061: Asymmetric learning stats
      asymmetricLearning: {
        failurePenaltyRatio: '10:1',
        quarantinedPatterns: this.sqliteStore.getPatterns({ limit: 10000 })
          .filter(p => p.quarantined === true).length,
        rehabilitatedPatterns: this.sqliteStore.getPatterns({ limit: 10000 })
          .filter(p => p.quarantined === false && p.quarantinedAt).length,
        avgConfidenceDelta: this.stats.learningOutcomes > 0
          ? (this.stats.successfulOutcomes / this.stats.learningOutcomes) - 0.5
          : 0,
      },
    };
  }

  // ============================================================================
  // ADR-062: Loop Detection Pattern Storage
  // ============================================================================

  /**
   * Store a loop pattern as an anti-pattern for fleet learning.
   *
   * Records the tool call loop signature so that future agents can
   * be steered away from the same repetitive pattern.
   *
   * @param pattern - Loop pattern data to store
   * @returns Success indicator with optional pattern ID
   */
  async storeLoopPattern(pattern: {
    toolCallSignature: string;
    agentId: string;
    taskType: string;
    steeringUsed: string;
    resolved: boolean;
  }): Promise<{ success: boolean; patternId?: string; error?: string }> {
    try {
      const result = await this.storeQEPattern({
        patternType: 'anti-pattern' as QEPatternType,
        name: `loop-detection:${pattern.toolCallSignature}`,
        description: `Tool call loop detected for agent ${pattern.agentId} during ${pattern.taskType}. Steering: ${pattern.steeringUsed}. Resolved: ${pattern.resolved}`,
        template: {
          type: 'prompt',
          content: pattern.steeringUsed,
          variables: [],
        },
        context: {
          tags: ['anti-pattern', 'loop-detection', 'learning-optimization', pattern.taskType],
        },
      });

      if (result.success) {
        return { success: true, patternId: result.value.id };
      }

      return { success: false, error: result.error?.message ?? 'Unknown error' };
    } catch (error) {
      return {
        success: false,
        error: toErrorMessage(error),
      };
    }
  }

  // ============================================================================
  // Feedback Loop Methods (ADR-023)
  // ============================================================================

  /**
   * Record a pattern outcome for feedback learning
   */
  async recordPatternOutcome(
    patternId: string,
    success: boolean,
    qualityScore: number
  ): Promise<void> {
    // Read and update in one queued unit (#1283), so concurrent outcomes
    // cannot both build on the same old counts.
    await this.persist(() => {
      const pattern = this.sqliteStore.getPattern(patternId);
      if (!pattern) return;

      // Calculate updated metrics (pattern properties are readonly, so we compute new values)
      const newUsageCount = pattern.usageCount + 1;
      const newSuccessfulUses = success ? pattern.successfulUses + 1 : pattern.successfulUses;

      // Update success rate (rolling average)
      const newSuccessRate = newSuccessfulUses / newUsageCount;

      // Update quality score (exponential moving average)
      const alpha = 0.3; // Weight for new observation
      const newQualityScore = (1 - alpha) * pattern.qualityScore + alpha * qualityScore;

      // Update confidence
      const newConfidence = Math.min(1.0, 0.5 + (newUsageCount * 0.05) + (newSuccessRate * 0.3));

      // Persist updates
      this.sqliteStore.updatePattern(patternId, {
        usageCount: newUsageCount,
        successfulUses: newSuccessfulUses,
        successRate: newSuccessRate,
        qualityScore: newQualityScore,
        confidence: newConfidence,
      });
    });
  }

  /**
   * Check if a pattern should be promoted
   */
  async checkPatternPromotion(
    patternId: string,
    successCount: number,
    successRate: number,
    avgQuality: number
  ): Promise<boolean> {
    const pattern = this.sqliteStore.getPattern(patternId);
    if (!pattern) return false;

    // Promotion criteria
    if (pattern.tier === 'short-term') {
      return successCount >= 3 && successRate >= 0.6 && avgQuality >= 0.5;
    } else if (pattern.tier === 'long-term') {
      // Long-term patterns need higher thresholds to indicate they should be kept
      return successCount >= 10 && successRate >= 0.75 && avgQuality >= 0.7;
    }

    return false;
  }

  /**
   * Promote a pattern to the next tier
   */
  async promotePattern(patternId: string): Promise<void> {
    await this.persist(() => this.sqliteStore.promotePattern(patternId));
  }

  /**
   * Demote a pattern to a lower tier
   */
  async demotePattern(patternId: string): Promise<void> {
    type TierLevel = 'short-term' | 'working' | 'long-term';
    const tierOrder: TierLevel[] = ['short-term', 'working', 'long-term'];

    // Read and update in one queued unit (#1283).
    const demoted = await this.persist(() => {
      const pattern = this.sqliteStore.getPattern(patternId);
      if (!pattern) return null;
      const currentIndex = tierOrder.indexOf(pattern.tier);
      if (currentIndex <= 0) return null;
      const newTier = tierOrder[currentIndex - 1];
      this.sqliteStore.updatePattern(patternId, { tier: newTier });
      return { name: pattern.name, newTier };
    });
    if (demoted) {
      logger.info('Pattern demoted', demoted);
    }
  }

  // ============================================================================
  // Memory Management (ADR Memory Leak Fixes)
  // ============================================================================

  /**
   * Clean up stale patternIdMap entries that reference deleted patterns.
   * Call this periodically to prevent memory leaks from deleted patterns.
   *
   * Note: HNSW doesn't support true deletion, but we can at least clean
   * the patternIdMap to prevent it from growing unbounded.
   *
   * @returns Number of stale entries removed
   */
  cleanupPatternIdMap(): number {
    if (!this.initialized) return 0;

    let cleaned = 0;

    // Get all valid pattern IDs from SQLite storage
    const allPatterns = this.sqliteStore.getPatterns({ limit: 100000 });
    const validPatternIds = new Set(allPatterns.map(p => p.id));

    // Remove entries that reference non-existent patterns
    for (const [hnswIdx, patternId] of Array.from(this.patternIdMap.entries())) {
      if (!validPatternIds.has(patternId)) {
        this.patternIdMap.delete(hnswIdx);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      logger.info('Cleaned stale patternIdMap entries', { count: cleaned });
    }

    return cleaned;
  }

  /**
   * Remove a pattern from the HNSW index mapping.
   * Note: HNSW doesn't support true deletion, so we just remove from mapping.
   * The orphaned HNSW entry will be ignored in search results.
   *
   * @param patternId - Pattern ID to remove from mapping
   * @returns true if found and removed, false otherwise
   */
  removePatternFromHNSW(patternId: string): boolean {
    for (const [hnswIdx, id] of Array.from(this.patternIdMap.entries())) {
      if (id === patternId) {
        this.patternIdMap.delete(hnswIdx);
        logger.info('Removed pattern from HNSW mapping', { patternId });
        return true;
      }
    }
    return false;
  }

  /**
   * Get memory usage statistics for monitoring
   */
  getMemoryStats(): {
    patternIdMapSize: number;
    routingLatenciesSize: number;
    hnswIndexCount: number;
  } {
    return {
      patternIdMapSize: this.patternIdMap.size,
      routingLatenciesSize: this.routingLatencies.length,
      hnswIndexCount: this.hnswIndex?.getCurrentCount() ?? 0,
    };
  }

  // ============================================================================
  // Trajectory & Experience Integration (ADR-051)
  // ============================================================================

  /**
   * Store a trajectory in SQLite for cross-session learning
   *
   * @param trajectory - Trajectory data to store
   * @returns Trajectory ID
   */
  async storeTrajectory(trajectory: {
    id: string;
    task: string;
    agent?: string;
    domain?: QEDomain;
    steps: Array<{
      action: string;
      outcome: 'success' | 'failure' | 'partial' | 'skipped';
      quality?: number;
      durationMs?: number;
    }>;
    success: boolean;
    metrics?: {
      totalDurationMs?: number;
      averageQuality?: number;
    };
  }): Promise<string> {
    const db = this.sqliteStore.getDb();

    await this.persist(() => db.prepare(`
      INSERT OR REPLACE INTO qe_trajectories (
        id, task, agent, domain, started_at, ended_at, success, steps_json, metadata_json
      ) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'), ?, ?, ?)
    `).run(
      trajectory.id,
      trajectory.task,
      trajectory.agent ?? null,
      trajectory.domain ?? null,
      trajectory.success ? 1 : 0,
      JSON.stringify(trajectory.steps),
      JSON.stringify(trajectory.metrics ?? {})
    ));

    return trajectory.id;
  }

  /**
   * Get trajectories by domain for experience replay
   *
   * @param domain - QE domain to filter by
   * @param limit - Maximum number of trajectories
   * @returns Array of trajectories
   */
  async getTrajectories(
    domain?: QEDomain,
    limit: number = 50
  ): Promise<Array<{
    id: string;
    task: string;
    agent?: string;
    domain?: QEDomain;
    success: boolean;
    steps: unknown[];
    metrics?: unknown;
  }>> {
    const db = this.sqliteStore.getDb();

    // #1493: leave out post-task rows written from the hooks' constant success.
    let sql = `SELECT * FROM qe_trajectories WHERE ${observedTrajectorySql(db)}`;
    const params: unknown[] = [];

    if (domain) {
      sql += ' AND domain = ?';
      params.push(domain);
    }

    sql += ' ORDER BY ended_at DESC LIMIT ?';
    params.push(limit);

    /** Database row structure for qe_trajectories table */
    interface TrajectoryRow {
      id: string;
      task: string;
      agent: string | null;
      domain: string | null;
      success: number;
      steps_json: string | null;
      metadata_json: string | null;
    }

    const rows = db.prepare(sql).all(...params) as TrajectoryRow[];

    return rows.map(row => ({
      id: row.id,
      task: row.task,
      agent: row.agent ?? undefined,
      domain: row.domain as QEDomain | undefined,
      success: row.success === 1,
      steps: safeJsonParse<unknown[]>(row.steps_json || '[]'),
      metrics: row.metadata_json ? safeJsonParse<Record<string, unknown>>(row.metadata_json) : undefined,
    }));
  }

  /**
   * Link a pattern to a trajectory for traceability
   *
   * @param patternId - Pattern ID
   * @param trajectoryId - Trajectory ID
   */
  async linkPatternToTrajectory(patternId: string, trajectoryId: string): Promise<void> {
    const db = this.sqliteStore.getDb();

    // Store relationship in metadata (read and update in one queued unit, #1283)
    await this.persist(() => {
      const pattern = this.sqliteStore.getPattern(patternId);
      if (pattern) {
        const context = { ...pattern.context, sourceTrajectoryId: trajectoryId };
        db.prepare(`
          UPDATE qe_patterns SET context_json = ?, updated_at = datetime('now') WHERE id = ?
        `).run(JSON.stringify(context), patternId);
      }
    });
  }

  /**
   * Run a SQLite write through the shared connection's write queue (#1283),
   * so a locked memory.db does not freeze the MCP server's event loop.
   */
  private persist<T>(fn: () => T): Promise<T> {
    // Test doubles of the store may not implement the queue.
    return typeof (this.sqliteStore as Partial<SQLitePatternStore>).writeWhenUnlocked === 'function'
      ? this.sqliteStore.writeWhenUnlocked(fn)
      : new Promise<T>((resolve) => resolve(fn()));
  }

  /**
   * Get the enhanced ReasoningBank adapter for full agentic-flow integration
   *
   * This method returns an adapter that provides:
   * - Trajectory tracking
   * - Experience replay
   * - Pattern evolution
   *
   * Use this for the most complete learning capabilities.
   */
  async getEnhancedAdapter(): Promise<{
    message: string;
    importPath: string;
  }> {
    return {
      message: 'Use EnhancedReasoningBankAdapter for full agentic-flow integration',
      importPath: '../integrations/agentic-flow/reasoning-bank/index.js',
    };
  }

  /**
   * Dispose and cleanup all resources
   */
  async dispose(): Promise<void> {
    this.sqliteStore.close();
    clearEmbeddingCache();
    this.hnswIndex = null;
    this.patternIdMap.clear();
    this.routingLatencies.clear();
    this.stats.routingRequests = 0;
    this.stats.totalRoutingLatency = 0;
    this.stats.learningOutcomes = 0;
    this.stats.successfulOutcomes = 0;
    this.initialized = false;
    logger.info('Disposed');
  }

  /**
   * Alias for dispose() for consistency with other components
   */
  async destroy(): Promise<void> {
    return this.dispose();
  }
}

// Type definition for HNSW (hnswlib-node)
interface HierarchicalNSW {
  initIndex(maxElements: number, M: number, efConstruction: number): void;
  setEf(ef: number): void;
  addPoint(point: number[], label: number): void;
  searchKnn(query: number[], k: number): { neighbors: number[]; distances: number[] };
  getCurrentCount(): number;
}

/**
 * Create a Real QE ReasoningBank
 */
export function createRealQEReasoningBank(
  config: Partial<RealQEReasoningBankConfig> = {},
  coherenceService?: import('../integrations/coherence/coherence-service.js').ICoherenceService
): RealQEReasoningBank {
  return new RealQEReasoningBank(config, coherenceService);
}
