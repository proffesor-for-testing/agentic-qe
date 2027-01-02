/**
 * Agentic QE v3 - Code Intelligence Coordinator
 * Orchestrates the code intelligence workflow across services
 *
 * V3 Integration:
 * - QEGNNEmbeddingIndex: Code graph embeddings with HNSW for fast similarity search
 * - QESONA: Learns and adapts code patterns for improved intelligence
 */

import { resolveProjectRootFromPaths } from './project-root-resolver.js';
import { nothingIndexedError, validateIndexPaths } from './index-path-guard';
import { findProjectRoot } from '../../kernel/project-root.js';
import { LoggerFactory } from '../../logging/index.js';
import { v4 as uuidv4 } from 'uuid';
import { Result, err, DomainEvent } from '../../shared/types';
import { toError } from '../../shared/error-utils.js';
import {
  EventBus,
  MemoryBackend,
  AgentCoordinator,
  AgentSpawnConfig,
} from '../../kernel/interfaces';
import type { HybridRouter } from '../../shared/llm/router/hybrid-router.js';
import {
  CodeIntelligenceEvents,
  KnowledgeGraphUpdatedPayload,
  ImpactAnalysisPayload,
  createEvent,
} from '../../shared/events/domain-events';
import {
  C4DiagramResult,
  C4DiagramRequest,
} from '../../shared/c4-model';
import {
  ProductFactorsBridgeService,
  IProductFactorsBridge,
} from './services/product-factors-bridge';
import { createKnowledgeGraphRelationshipResolver } from './services/c4-model/kg-relationships';
import {
  CodeIntelligenceAPI,
  IndexRequest,
  IndexResult,
  SearchRequest,
  SearchResults,
  ImpactRequest,
  ImpactAnalysis,
  DependencyRequest,
  DependencyMap,
  KGQueryRequest,
  KGQueryResult,
} from './interfaces';
import {
  KnowledgeGraphService,
  IKnowledgeGraphService,
} from './services/knowledge-graph';
import {
  SemanticAnalyzerService,
  ISemanticAnalyzerService,
} from './services/semantic-analyzer';
import {
  ImpactAnalyzerService,
  IImpactAnalyzerService,
} from './services/impact-analyzer';
import { FileReader } from '../../shared/io';

// V3 Integration: @ruvector wrappers
import {
  QEGNNEmbeddingIndex,
  QEGNNIndexFactory,
  initGNN,
  isGNNAvailable,
} from '../../integrations/ruvector/wrappers';

// Embeddings types
import type {
  EmbeddingNamespace,
} from '../../integrations/embeddings/base/types';

// V3 Integration: SONA for code pattern learning (persistent patterns)
import {
  PersistentSONAEngine,
  createPersistentSONAEngine,
} from '../../integrations/ruvector/sona-persistence.js';
import { type QEPatternType } from '../../integrations/ruvector/wrappers';

// V3 Integration: RL Suite interfaces
import type { RLState, RLAction } from '../../integrations/rl-suite/interfaces';

// V3 Integration: MetricCollector for real code metrics (Phase 5)
import {
  createMetricCollector,
  type IMetricCollectorService,
  type ProjectMetrics,
} from './services/metric-collector/index.js';

// V3 Integration: Hypergraph Engine for code intelligence (GOAP Action 7)
import {
  HypergraphEngine,
  createHypergraphEngine,
  type BuildResult as HypergraphBuildResult,
  type CodeIndexResult,
} from '../../integrations/ruvector/hypergraph-engine.js';
import { type HypergraphNode } from '../../integrations/ruvector/hypergraph-schema.js';

// V3 Integration: MinCut Awareness (ADR-047) - only import types needed beyond base
import type { QueenMinCutBridge } from '../../coordination/mincut/queen-integration';
import type { WeakVertex } from '../../coordination/mincut/interfaces';
import type { ConsensusStats } from '../../coordination/mixins/consensus-enabled-domain';
import type { DomainName } from '../../shared/types';

// CQ-002: Base domain coordinator
import {
  BaseDomainCoordinator,
  type BaseDomainCoordinatorConfig,
} from '../base-domain-coordinator.js';




// CQ-004: Extracted modules
import * as GNNHelpers from './coordinator-gnn.js';
import * as HypergraphHelpers from './coordinator-hypergraph.js';
import * as ConsensusHelpers from './coordinator-consensus.js';

/**
 * Interface for the code intelligence coordinator
 */
export interface ICodeIntelligenceCoordinator extends CodeIntelligenceAPI {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  getActiveWorkflows(): WorkflowStatus[];

  /**
   * Generate C4 architecture diagrams for a project
   * @param projectPath - Path to the project root
   * @param options - Optional C4 diagram generation options
   */
  generateC4Diagrams(
    projectPath: string,
    options?: Partial<C4DiagramRequest>
  ): Promise<Result<C4DiagramResult, Error>>;

  /**
   * Get the Product Factors Bridge for cross-domain access
   */
  getProductFactorsBridge(): IProductFactorsBridge;

  /**
   * V3: Collect real project metrics using actual tooling (Phase 5)
   * Uses cloc/tokei for LOC, vitest/jest/cargo/pytest for tests
   * @param projectPath - Path to the project root
   */
  collectProjectMetrics(projectPath: string): Promise<Result<ProjectMetrics, Error>>;

  /**
   * #1224: make indexed files searchable by `search()`. Indexing paths that
   * only fill the knowledge graph (MCP code_index) call this so a later search
   * reads the same project.
   */
  indexForSearch(paths: string[]): Promise<SearchIndexSummary>;

  /**
   * #1666: rebuild the code hypergraph (and its synthesized test coverage) from
   * indexed files, as `index()` does. Indexing paths that only fill the
   * knowledge graph (MCP code_index) call this so `code_impact` finds the same
   * hypergraph candidates whichever entry point built the index.
   */
  rebuildHypergraph(paths: string[]): Promise<HypergraphRebuildSummary>;

  /**
   * V3: Find untested functions using hypergraph analysis (GOAP Action 7)
   * Returns functions that have no test coverage based on the code knowledge graph.
   */
  findUntestedFunctions(): Promise<Result<HypergraphNode[], Error>>;

  /**
   * V3: Find impacted tests using hypergraph traversal (GOAP Action 7)
   * Returns tests that should be run based on changed files.
   * @param changedFiles - Array of file paths that have changed
   */
  findImpactedTestsFromHypergraph(changedFiles: string[]): Promise<Result<HypergraphNode[], Error>>;

  /**
   * V3: Find coverage gaps using hypergraph analysis (GOAP Action 7)
   * Returns functions with low test coverage.
   * @param maxCoverage - Maximum coverage percentage to consider as a gap (default: 50)
   */
  findCoverageGapsFromHypergraph(maxCoverage?: number): Promise<Result<HypergraphNode[], Error>>;

  /**
   * V3: Build hypergraph from latest index result (GOAP Action 7)
   * Populates the hypergraph with code entities and relationships.
   * @param indexResult - Code index result to build from
   */
  buildHypergraphFromIndex(indexResult: CodeIndexResult): Promise<Result<HypergraphBuildResult, Error>>;

  /**
   * V3: Check if hypergraph is enabled and initialized
   */
  isHypergraphEnabled(): boolean;

  // MinCut integration methods (ADR-047)
  setMinCutBridge(bridge: QueenMinCutBridge): void;
  isTopologyHealthy(): boolean;
  getDomainWeakVertices(): WeakVertex[];
  isDomainWeakPoint(): boolean;
  getTopologyBasedRouting(targetDomains: DomainName[]): DomainName[];
  // Consensus integration methods (MM-001)
  isConsensusAvailable(): boolean;
  getConsensusStats(): ConsensusStats | undefined;
  verifyCodePatternDetection(
    pattern: { id: string; name: string; type: string; location: string },
    confidence: number
  ): Promise<boolean>;
  verifyImpactAnalysis(
    impact: { changedFiles: string[]; riskLevel: string; impactedTests: string[] },
    confidence: number
  ): Promise<boolean>;
  verifyDependencyMapping(
    dependency: { source: string; targets: string[]; type: string },
    confidence: number
  ): Promise<boolean>;
}

/**
 * Workflow status tracking
 */
export interface WorkflowStatus {
  id: string;
  type: 'index' | 'search' | 'impact' | 'dependency' | 'query';
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: Date;
  completedAt?: Date;
  agentIds: string[];
  progress: number;
  error?: string;
}

/**
 * Coordinator configuration
 */
/**
 * CQ-002: Extends BaseDomainCoordinatorConfig — removes duplicate fields
 */
export interface CoordinatorConfig extends BaseDomainCoordinatorConfig {
  enableIncrementalIndex: boolean;
  // V3: Enable GNN and SONA integrations
  enableGNN: boolean;
  enableSONA: boolean;
  // V3: Enable MetricCollector for real code metrics (Phase 5)
  enableMetricCollector: boolean;
  // V3: Enable Hypergraph for intelligent code analysis (GOAP Action 7)
  enableHypergraph: boolean;
  // V3: Optional database path for hypergraph persistence
  hypergraphDbPath?: string;
}

const DEFAULT_CONFIG: CoordinatorConfig = {
  maxConcurrentWorkflows: 5,
  defaultTimeout: 120000, // 2 minutes
  publishEvents: true,
  enableIncrementalIndex: true,
  enableGNN: true,
  enableSONA: true,
  // V3: MetricCollector enabled by default for real code metrics
  enableMetricCollector: true,
  // V3: Hypergraph enabled by default for intelligent code analysis (GOAP Action 7)
  enableHypergraph: true,
  // MinCut integration defaults (ADR-047)
  enableMinCutAwareness: true,
  topologyHealthThreshold: 0.5,
  pauseOnCriticalTopology: false,
  // Consensus integration defaults (MM-001)
  enableConsensus: true,
  consensusThreshold: 0.7,
  consensusStrategy: 'weighted',
  consensusMinModels: 2,
};

/**
 * Code Intelligence Coordinator
 * Orchestrates code intelligence workflows and coordinates with agents
 */
type CodeIntelligenceWorkflowType = 'index' | 'search' | 'impact' | 'dependency' | 'query';

/**
 * CQ-002: Extends BaseDomainCoordinator
 */
const logger = LoggerFactory.create('code-intelligence');

/**
 * #1230: after this many files in a row fail to embed, an index run stops
 * asking the embedding model and stores the remaining files as text only.
 * Each failed embed costs the client's retries and backoff (about 3s), which
 * would otherwise dominate a large run while the model is down.
 */
const MAX_CONSECUTIVE_EMBED_FAILURES = 3;

/** #1224: what an index run made searchable. */
export interface SearchIndexSummary {
  searchable: number;
  warnings: string[];
}

/** #1666: what a hypergraph rebuild did. Never throws: the hypergraph is supplementary. */
export interface HypergraphRebuildSummary {
  /** 'disabled': no hypergraph engine; 'empty': no file yielded code to build from. */
  status: 'rebuilt' | 'disabled' | 'empty' | 'failed';
  files: number;
  warnings: string[];
}

export class CodeIntelligenceCoordinator
  extends BaseDomainCoordinator<CoordinatorConfig, CodeIntelligenceWorkflowType>
  implements ICodeIntelligenceCoordinator
{
  private readonly knowledgeGraph: IKnowledgeGraphService;
  private readonly semanticAnalyzer: ISemanticAnalyzerService;
  private readonly impactAnalyzer: IImpactAnalyzerService;
  private readonly fileReader: FileReader;

  // V3: GNN and SONA integrations
  private gnnIndex?: QEGNNEmbeddingIndex;
  private sonaEngine?: PersistentSONAEngine;
  private rlInitialized = false;

  // V3: MetricCollector for real code metrics (Phase 5)
  private metricCollector?: IMetricCollectorService;

  // V3: Hypergraph Engine for intelligent code analysis (GOAP Action 7)
  private hypergraph?: HypergraphEngine;
  private hypergraphDb?: import('../../shared/sqlite-types.js').SqliteDatabase;
  /** False when hypergraphDb is the shared memory.db connection, which dispose() must not close. */
  private ownsHypergraphDb = true;

  // V3: Product Factors Bridge for cross-domain C4 access
  private productFactorsBridge: ProductFactorsBridgeService;

  constructor(
    eventBus: EventBus,
    private readonly memory: MemoryBackend,
    private readonly agentCoordinator: AgentCoordinator,
    config: Partial<CoordinatorConfig> = {},
    llmRouter?: HybridRouter
  ) {
    const fullConfig: CoordinatorConfig = { ...DEFAULT_CONFIG, ...config };

    super(eventBus, 'code-intelligence', fullConfig, {
      verifyFindingTypes: ['code-pattern-detection', 'impact-analysis', 'dependency-mapping'],
    });

    // ADR-043 wiring.
    this.knowledgeGraph = new KnowledgeGraphService({ memory, llmRouter });
    this.semanticAnalyzer = new SemanticAnalyzerService(memory);
    this.impactAnalyzer = new ImpactAnalyzerService(memory, this.knowledgeGraph);
    // #1096: confine reads (semantic index, GNN) to the project root by
    // realpath, as the knowledge graph does.
    this.fileReader = new FileReader({ projectRoot: findProjectRoot() });

    // Initialize Product Factors Bridge.
    // ADR-112 C2: inject a KG-backed relationship resolver so C4 component
    // diagrams use REAL import/call edges (not the naming heuristic).
    this.productFactorsBridge = new ProductFactorsBridgeService(eventBus, memory, {
      publishEvents: this.config.publishEvents,
      relationshipResolver: createKnowledgeGraphRelationshipResolver(
        (projectPath) => new KnowledgeGraphService({ memory, llmRouter }, { basePath: projectPath }),
      ),
    });
  }

  // ==========================================================================
  // BaseDomainCoordinator Template Methods
  // ==========================================================================

  /**
   * Initialize the coordinator
   * CQ-002: Domain-specific initialization
   */
  protected async onInitialize(): Promise<void> {
    // Subscribe to relevant events
    this.subscribeToEvents();

    // Load any persisted workflow state
    await this.loadWorkflowState();

    // V3: Initialize GNN and SONA integrations
    if (this.config.enableGNN || this.config.enableSONA) {
      await this.initializeRLIntegrations();
    }

    // V3: Initialize MetricCollector for real code metrics (Phase 5)
    if (this.config.enableMetricCollector) {
      this.metricCollector = createMetricCollector({
        enableCache: true,
        cacheTTL: 300000, // 5 minutes
      });
      logger.info('MetricCollector initialized for real code metrics');
    }

    // V3: Initialize Hypergraph Engine for intelligent code analysis (GOAP Action 7)
    if (this.config.enableHypergraph) {
      await this.initializeHypergraph();
    }

    // V3: Initialize Product Factors Bridge
    await this.productFactorsBridge.initialize();
  }

  /**
   * Initialize V3 Hypergraph Engine for code intelligence (GOAP Action 7)
   */
  private async initializeHypergraph(): Promise<void> {
    try {
      // Import better-sqlite3 dynamically to avoid issues in environments where it's not available
      const { openDatabase } = await import('../../shared/safe-db.js');

      // Use configured path or default — resolve relative to project root
      // to prevent creating shadow .agentic-qe directories in subdirectories
      const fs = await import('fs');
      const path = await import('path');
      const { findProjectRoot } = await import('../../kernel/unified-memory.js');
      const projectRoot = findProjectRoot();
      // Database-free mode (#534): ephemeral in-memory hypergraph DB, never the
      // project's .agentic-qe/memory.db.
      const inMemory = process.env.AQE_MEMORY_BACKEND === 'memory';
      const dbPath = inMemory ? ':memory:' : (this.config.hypergraphDbPath || path.join(projectRoot, '.agentic-qe', 'memory.db'));

      // Ensure directory exists
      if (!inMemory) {
        const dir = path.dirname(dbPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      }

      // Create database connection. #1356: on the project's memory.db reuse
      // the shared connection, so hypergraph writes join its write queue and
      // a database locked by another process no longer freezes the event
      // loop for the busy_timeout. A custom hypergraphDbPath keeps its own.
      const { isUnqueuedFallback, queuedConnectionFor } = await import('../../shared/sqlite-write-queue.js');
      const shared = inMemory ? undefined : queuedConnectionFor<import('../../shared/sqlite-types.js').SqliteDatabase>(dbPath);
      this.hypergraphDb = shared ?? openDatabase(dbPath);
      this.ownsHypergraphDb = !shared;
      if (!shared && !inMemory && isUnqueuedFallback(dbPath)) {
        logger.debug('memory.db shared connection not registered yet; hypergraph uses a private, unqueued connection', { dbPath });
      }

      // Create hypergraph engine
      this.hypergraph = await createHypergraphEngine({
        db: this.hypergraphDb,
        maxTraversalDepth: 10,
        maxQueryResults: 1000,
        enableVectorSearch: this.config.enableGNN,
      });

      logger.info(`Hypergraph Engine initialized at ${dbPath}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.warn(`Hypergraph Engine initialization failed (feature degraded): ${msg}`);
      // Don't throw - hypergraph is optional, coordinator should still work
      this.hypergraph = undefined;
      this.hypergraphDb = undefined;

      // Publish degradation event so health checks can surface it
      if (this.config.publishEvents) {
        const event = createEvent(
          'code-intelligence.HypergraphDegraded',
          'code-intelligence',
          { reason: msg }
        );
        this.eventBus.publish(event).catch(() => {});
      }
    }
  }

  /**
   * Initialize V3 GNN and SONA integrations
   */
  private async initializeRLIntegrations(): Promise<void> {
    try {
      // Initialize GNN for code graph embeddings
      if (this.config.enableGNN && !isGNNAvailable()) {
        // #1756: @ruvector/gnn is an optional native dependency. Without it,
        // GNN code-graph embeddings are off; the coordinator still starts.
        logger.warn('@ruvector/gnn native module unavailable, continuing without GNN code-graph embeddings');
      } else if (this.config.enableGNN) {
        initGNN(); // Initialize @ruvector/gnn
        this.gnnIndex = QEGNNIndexFactory.getInstance('code-intelligence', {
          M: 16,
          efConstruction: 200,
          efSearch: 50,
          dimension: 384,
          metric: 'cosine',
        });
        this.gnnIndex.initializeIndex('code' as EmbeddingNamespace);
        this.gnnIndex.initializeIndex('test' as EmbeddingNamespace);
      }

      // Initialize SONA for code pattern learning (persistent patterns)
      if (this.config.enableSONA) {
        try {
          this.sonaEngine = await createPersistentSONAEngine({
            domain: 'code-intelligence',
            loadOnInit: true,
            autoSaveInterval: 60000,
            maxPatterns: 10000,
            minConfidence: 0.6,
          });
          logger.info('PersistentSONAEngine initialized for code pattern learning');
        } catch (error) {
          logger.error('Failed to initialize PersistentSONAEngine:', error instanceof Error ? error : undefined);
          // Continue without SONA - it's optional
          this.sonaEngine = undefined;
        }
      }

      this.rlInitialized = true;
    } catch (error) {
      logger.error('Failed to initialize RL integrations:', error instanceof Error ? error : undefined);
      throw error;
    }
  }

  /**
   * Dispose and cleanup
   * CQ-002: Domain-specific disposal
   */
  protected async onDispose(): Promise<void> {
    // Save workflow state
    await this.saveWorkflowState();

    // Clean up GNN index
    if (this.gnnIndex) {
      QEGNNIndexFactory.closeInstance('code-intelligence');
    }

    // V3: Clean up SONA engine (persistent patterns)
    if (this.sonaEngine) {
      try {
        await this.sonaEngine.close();
        this.sonaEngine = undefined;
      } catch (error) {
        logger.error('Error closing SONA engine:', error instanceof Error ? error : undefined);
      }
    }

    // V3: Clean up Hypergraph Engine (GOAP Action 7)
    if (this.hypergraphDb) {
      try {
        // The shared connection belongs to UnifiedMemoryManager.
        if (this.ownsHypergraphDb) this.hypergraphDb.close();
      } catch (error) {
        logger.error('Error closing hypergraph database:', error instanceof Error ? error : undefined);
      }
      this.hypergraphDb = undefined;
      this.ownsHypergraphDb = true;
    }
    this.hypergraph = undefined;

    // Dispose Product Factors Bridge
    await this.productFactorsBridge.dispose();
  }

  /**
   * Get active workflow statuses (typed override)
   */
  override getActiveWorkflows(): WorkflowStatus[] {
    return super.getActiveWorkflows() as WorkflowStatus[];
  }

  // ============================================================================
  // CodeIntelligenceAPI Implementation
  // ============================================================================

  /**
   * Index codebase into Knowledge Graph
   */
  async index(request: IndexRequest): Promise<Result<IndexResult, Error>> {
    // #1096: reject a malformed path list before any work starts. The size
    // cap is enforced where callers hand in lists (task_submit, task_orchestrate,
    // `aqe task submit`); `aqe code index` passes the files it discovered.
    const validPaths = validateIndexPaths(request.paths, 'paths', 'Invalid index payload', Number.POSITIVE_INFINITY);
    if (!validPaths.success) {
      return validPaths;
    }

    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'index');

      // ADR-047: Check topology health before expensive operations
      if (this.config.enableMinCutAwareness && !this.isTopologyHealthy()) {
        logger.warn(`Topology degraded, using conservative strategy`);
        // Continue with reduced parallelism when topology is unhealthy
      }

      // ADR-047: Check if operations should be paused due to critical topology
      if (this.minCutMixin.shouldPauseOperations()) {
        return err(new Error('Indexing paused: topology is in critical state'));
      }

      // Check if we can spawn agents
      if (!this.agentCoordinator.canSpawn()) {
        return err(new Error('Agent limit reached, cannot spawn indexing agents'));
      }

      // Spawn indexer agent
      const agentResult = await this.spawnIndexerAgent(workflowId, request);
      if (!agentResult.success) {
        this.failWorkflow(workflowId, agentResult.error.message);
        return err(agentResult.error);
      }

      this.addAgentToWorkflow(workflowId, agentResult.value);
      this.updateWorkflowProgress(workflowId, 10);

      // Perform indexing
      const result = await this.knowledgeGraph.index(request);

      // #1096: paths were requested but none was indexed - fail rather than
      // report success, naming what was skipped and why.
      if (result.success && result.value.filesIndexed === 0 && request.paths.length > 0) {
        const failure = nothingIndexedError(request.paths.length, result.value.skipped ?? [], result.value.errors);
        this.failWorkflow(workflowId, failure.message);
        await this.agentCoordinator.stop(agentResult.value);
        return err(failure);
      }

      if (result.success) {
        this.updateWorkflowProgress(workflowId, 40);

        // #1096: the follow-up steps read file content too, so they only see
        // the files the knowledge graph actually indexed.
        const notIndexed = new Set([
          ...(result.value.skipped ?? []).map((s) => s.path),
          ...result.value.errors.map((e) => e.file),
        ]);
        const indexedPaths = request.paths.filter((p) => !notIndexed.has(p));

        // V3: Index code embeddings in GNN
        if (this.config.enableGNN && this.gnnIndex && indexedPaths.length > 0) {
          await this.indexCodeEmbeddings(indexedPaths);
        }

        this.updateWorkflowProgress(workflowId, 60);

        // V3: Collect real project metrics using actual tooling (Phase 5)
        if (this.config.enableMetricCollector && this.metricCollector && indexedPaths.length > 0) {
          // Determine project root from the caller's target (or the indexed paths)
          const projectPath = this.getProjectRootFromPaths(indexedPaths, request.target);
          if (projectPath) {
            await this.collectProjectMetrics(projectPath);
          } else {
            logger.debug('Skipping project metrics: no project root resolved (filesystem root or no paths)');
          }
        }

        this.updateWorkflowProgress(workflowId, 70);

        // Index content for search
        if (indexedPaths.length > 0) {
          const searchIndex = await this.indexForSearch(indexedPaths);
          if (searchIndex.warnings.length > 0) {
            result.value.warnings = [...(result.value.warnings ?? []), ...searchIndex.warnings];
          }
        }

        this.updateWorkflowProgress(workflowId, 85);

        // V3: Rebuild hypergraph from indexed files (keeps hypergraph in sync with KG)
        if (indexedPaths.length > 0) {
          await this.rebuildHypergraph(indexedPaths);
        }

        this.updateWorkflowProgress(workflowId, 100);
        this.completeWorkflow(workflowId);

        // Publish events
        if (this.config.publishEvents) {
          await this.publishKnowledgeGraphUpdated(result.value);
        }
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      // Stop the agent
      await this.agentCoordinator.stop(agentResult.value);

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  /**
   * Semantic code search
   */
  async search(request: SearchRequest): Promise<Result<SearchResults, Error>> {
    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'search');

      // Spawn search agent for complex queries
      const agentResult = await this.spawnSearchAgent(workflowId, request);
      if (agentResult.success) {
        this.addAgentToWorkflow(workflowId, agentResult.value);
      }

      // V3: Use SONA to adapt search patterns
      if (this.config.enableSONA && this.sonaEngine) {
        const pattern = await this.adaptSearchPattern(request);
        if (pattern.success && pattern.pattern) {
          logger.info(`Adapted search pattern with ${pattern.similarity.toFixed(3)} similarity`);
        }
      }

      // Perform search. #1224: GNN feature-hash neighbours are not merged in;
      // they do not depend on the query and carried no file name or snippet.
      const result = await this.semanticAnalyzer.search(request);

      if (result.success) {
        this.completeWorkflow(workflowId);

        // Publish events
        if (this.config.publishEvents) {
          await this.publishSemanticSearchCompleted(request, result.value);
        }
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      // Stop agent if spawned
      if (agentResult.success) {
        await this.agentCoordinator.stop(agentResult.value);
      }

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  /**
   * Analyze change impact
   */
  async analyzeImpact(request: ImpactRequest): Promise<Result<ImpactAnalysis, Error>> {
    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'impact');

      // ADR-047: Check topology health before expensive operations
      if (this.config.enableMinCutAwareness && !this.isTopologyHealthy()) {
        logger.warn(`Topology degraded, using conservative impact analysis`);
      }

      // ADR-047: Check if operations should be paused due to critical topology
      if (this.minCutMixin.shouldPauseOperations()) {
        return err(new Error('Impact analysis paused: topology is in critical state'));
      }

      // Spawn impact analyzer agent
      const agentResult = await this.spawnImpactAnalyzerAgent(workflowId, request);
      if (!agentResult.success) {
        this.failWorkflow(workflowId, agentResult.error.message);
        return err(agentResult.error);
      }

      this.addAgentToWorkflow(workflowId, agentResult.value);
      this.updateWorkflowProgress(workflowId, 20);

      // V3: Use GNN to enhance impact analysis with semantic similarity
      if (this.config.enableGNN && this.gnnIndex) {
        await this.enhanceImpactAnalysisWithGNN(request);
      }

      // Perform impact analysis
      const result = await this.impactAnalyzer.analyzeImpact(request);

      if (result.success) {
        this.updateWorkflowProgress(workflowId, 80);

        // V3: Enhance impact analysis with hypergraph (GOAP Action 7)
        let enhancedAnalysis = result.value;
        if (this.config.enableHypergraph && this.hypergraph) {
          enhancedAnalysis = await this.enhanceImpactWithHypergraph(request, result.value);
        }

        this.updateWorkflowProgress(workflowId, 100);
        this.completeWorkflow(workflowId);

        // V3: Store impact pattern in SONA
        if (this.config.enableSONA && this.sonaEngine) {
          await this.storeImpactPattern(request, enhancedAnalysis);
        }

        // Publish events
        if (this.config.publishEvents) {
          await this.publishImpactAnalysisCompleted(request, enhancedAnalysis);
        }

        // Return enhanced analysis
        return { success: true, value: enhancedAnalysis };
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      // Stop the agent
      await this.agentCoordinator.stop(agentResult.value);

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  /**
   * Map dependencies
   */
  async mapDependencies(
    request: DependencyRequest
  ): Promise<Result<DependencyMap, Error>> {
    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'dependency');

      // Perform dependency mapping
      const result = await this.knowledgeGraph.mapDependencies(request);

      if (result.success) {
        this.completeWorkflow(workflowId);
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  /**
   * Query Knowledge Graph
   */
  async queryKG(request: KGQueryRequest): Promise<Result<KGQueryResult, Error>> {
    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'query');

      // Perform query
      const result = await this.knowledgeGraph.query(request);

      if (result.success) {
        this.completeWorkflow(workflowId);
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  // ============================================================================
  // V3: GNN Integration for Code Graph Embeddings
  // ============================================================================

  /**
   * Index code embeddings in GNN for fast similarity search
   */
  private async indexCodeEmbeddings(paths: string[]): Promise<void> {
    if (!this.gnnIndex || !this.rlInitialized) return;
    await GNNHelpers.indexCodeEmbeddings(this.gnnIndex, this.fileReader, paths);
  }

  private async enhanceImpactAnalysisWithGNN(request: ImpactRequest): Promise<void> {
    if (!this.gnnIndex || !this.rlInitialized) return;
    await GNNHelpers.enhanceImpactAnalysisWithGNN(this.gnnIndex, this.fileReader, request);
  }

  // ============================================================================
  // V3: SONA Integration for Code Pattern Learning
  // ============================================================================

  /**
   * Adapt search pattern using SONA
   */
  private async adaptSearchPattern(
    request: SearchRequest
  ): Promise<{ success: boolean; pattern: unknown; similarity: number }> {
    if (!this.sonaEngine || !this.rlInitialized) {
      return { success: false, pattern: null, similarity: 0 };
    }

    try {
      // Get language filter from filters array if present (field='language', value=<lang>)
      const languageFilter = Array.isArray(request.filters)
        ? (request.filters.find(f => f.field === 'language')?.value as string | undefined)
        : undefined;

      const state: RLState = {
        id: `search-${request.type}`,
        features: [
          request.query.length,
          request.type === 'semantic' ? 1 : 0,
          request.type === 'exact' ? 1 : 0, // Changed from 'structural' which doesn't exist
          languageFilter === 'typescript' ? 1 : 0,
          languageFilter === 'javascript' ? 1 : 0,
        ],
      };

      const result = await this.sonaEngine.adaptPattern(
        state,
        'coverage-optimization' as QEPatternType,
        'code-intelligence'
      );

      return {
        success: result.success,
        pattern: result.pattern,
        similarity: result.similarity,
      };
    } catch (error) {
      logger.error('Failed to adapt search pattern:', error instanceof Error ? error : undefined);
      return { success: false, pattern: null, similarity: 0 };
    }
  }

  /**
   * Store impact analysis pattern in SONA
   */
  private async storeImpactPattern(
    request: ImpactRequest,
    analysis: ImpactAnalysis
  ): Promise<void> {
    if (!this.sonaEngine || !this.rlInitialized) {
      return;
    }

    try {
      const state: RLState = {
        id: `impact-${request.changedFiles.join(',')}`,
        features: [
          request.changedFiles.length,
          request.depth || 1,
          analysis.directImpact.length,
          analysis.transitiveImpact.length,
          analysis.impactedTests.length,
          analysis.riskLevel === 'high' ? 1 : analysis.riskLevel === 'medium' ? 0.5 : 0,
        ],
      };

      const action: RLAction = {
        type: 'analyze-impact',
        value: analysis.riskLevel,
      };

      const outcome = {
        reward: analysis.riskLevel === 'high' ? 0.8 : analysis.riskLevel === 'medium' ? 0.5 : 0.3,
        success: analysis.impactedTests.length > 0,
        quality: (analysis.directImpact.length + analysis.transitiveImpact.length) / 100,
      };

      const pattern = this.sonaEngine.createPattern(
        state,
        action,
        outcome,
        'coverage-optimization' as QEPatternType,
        'code-intelligence',
        {
          changedFiles: request.changedFiles,
          impactCount: analysis.directImpact.length + analysis.transitiveImpact.length,
          testImpactCount: analysis.impactedTests.length,
        }
      );

      logger.info(`Stored impact pattern ${pattern.id}`);
    } catch (error) {
      logger.error('Failed to store impact pattern:', error instanceof Error ? error : undefined);
    }
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  private hashCode(str: string): number {
    return GNNHelpers.hashCode(str);
  }

  // ============================================================================
  // Agent Spawning Methods
  // ============================================================================

  private async spawnIndexerAgent(
    workflowId: string,
    request: IndexRequest
  ): Promise<Result<string, Error>> {
    const config: AgentSpawnConfig = {
      name: `kg-indexer-${workflowId.slice(0, 8)}`,
      domain: 'code-intelligence',
      type: 'analyzer',
      capabilities: ['indexing', 'ast-parsing', 'graph-building'],
      config: {
        workflowId,
        paths: request.paths,
        incremental: request.incremental,
      },
    };

    return this.agentCoordinator.spawn(config);
  }

  private async spawnSearchAgent(
    workflowId: string,
    request: SearchRequest
  ): Promise<Result<string, Error>> {
    const config: AgentSpawnConfig = {
      name: `semantic-search-${workflowId.slice(0, 8)}`,
      domain: 'code-intelligence',
      type: 'analyzer',
      capabilities: ['semantic-search', 'vector-similarity', request.type],
      config: {
        workflowId,
        query: request.query,
        type: request.type,
      },
    };

    return this.agentCoordinator.spawn(config);
  }

  private async spawnImpactAnalyzerAgent(
    workflowId: string,
    request: ImpactRequest
  ): Promise<Result<string, Error>> {
    const config: AgentSpawnConfig = {
      name: `impact-analyzer-${workflowId.slice(0, 8)}`,
      domain: 'code-intelligence',
      type: 'analyzer',
      capabilities: ['impact-analysis', 'dependency-traversal', 'risk-assessment'],
      config: {
        workflowId,
        changedFiles: request.changedFiles,
        depth: request.depth,
      },
    };

    return this.agentCoordinator.spawn(config);
  }

  // ============================================================================
  // Event Publishing Methods
  // ============================================================================

  private async publishKnowledgeGraphUpdated(result: IndexResult): Promise<void> {
    const payload: KnowledgeGraphUpdatedPayload = {
      nodes: result.nodesCreated,
      edges: result.edgesCreated,
      filesIndexed: result.filesIndexed,
      duration: result.duration,
    };

    const event = createEvent(
      CodeIntelligenceEvents.KnowledgeGraphUpdated,
      'code-intelligence',
      payload
    );

    await this.eventBus.publish(event);
  }

  private async publishImpactAnalysisCompleted(
    request: ImpactRequest,
    analysis: ImpactAnalysis
  ): Promise<void> {
    const payload: ImpactAnalysisPayload = {
      analysisId: uuidv4(),
      changedFiles: request.changedFiles,
      impactedFiles: [
        ...analysis.directImpact.map((i) => i.file),
        ...analysis.transitiveImpact.map((i) => i.file),
      ],
      impactedTests: analysis.impactedTests,
      riskLevel: analysis.riskLevel,
    };

    const event = createEvent(
      CodeIntelligenceEvents.ImpactAnalysisCompleted,
      'code-intelligence',
      payload
    );

    await this.eventBus.publish(event);
  }

  private async publishSemanticSearchCompleted(
    request: SearchRequest,
    results: SearchResults
  ): Promise<void> {
    const event = createEvent(
      CodeIntelligenceEvents.SemanticSearchCompleted,
      'code-intelligence',
      {
        query: request.query,
        type: request.type,
        resultCount: results.total,
        searchTime: results.searchTime,
      }
    );

    await this.eventBus.publish(event);
  }

  // ============================================================================
  // Event Handling
  // ============================================================================

  protected subscribeToEvents(): void {
    // Subscribe to test execution events for impact correlation
    this.eventBus.subscribe(
      'test-execution.TestRunCompleted',
      this.handleTestRunCompleted.bind(this)
    );

    // Subscribe to code change events
    this.eventBus.subscribe(
      'source-control.FilesChanged',
      this.handleFilesChanged.bind(this)
    );
  }

  private async handleTestRunCompleted(event: DomainEvent): Promise<void> {
    // Correlate test results with impact analysis
    const payload = event.payload as {
      runId: string;
      passed: number;
      failed: number;
    };

    // Store for analysis
    await this.memory.set(
      `code-intelligence:test-correlation:${payload.runId}`,
      payload,
      { namespace: 'code-intelligence', ttl: 86400 } // 24 hours
    );
  }

  private async handleFilesChanged(event: DomainEvent): Promise<void> {
    // Auto-trigger incremental indexing if enabled
    if (!this.config.enableIncrementalIndex) return;

    const payload = event.payload as { files: string[] };
    if (payload.files && payload.files.length > 0) {
      // Queue incremental index
      await this.memory.set(
        `code-intelligence:pending-index:${Date.now()}`,
        { files: payload.files, timestamp: new Date().toISOString() },
        { namespace: 'code-intelligence', ttl: 3600 } // 1 hour
      );
    }
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * #1666: rebuild the hypergraph from the given indexed files, then synthesize
   * its test-coverage shape. Non-fatal: failures are logged and reported as
   * warnings, since the hypergraph is supplementary to the core index.
   */
  async rebuildHypergraph(paths: string[]): Promise<HypergraphRebuildSummary> {
    if (!this.config.enableHypergraph || !this.hypergraph) return { status: 'disabled', files: 0, warnings: [] };
    try {
      const codeIndexResult = await this.buildCodeIndexResultFromPaths(paths);
      if (codeIndexResult.files.length === 0) return { status: 'empty', files: 0, warnings: [] };
      await this.hypergraph.buildFromIndexResult(codeIndexResult);
      logger.info(`Hypergraph rebuilt from ${codeIndexResult.files.length} indexed files`);
      const files = codeIndexResult.files.length;

      // Synthesize test-coverage shape so findUntestedFunctions /
      // findImpactedTests have data to read. buildFromIndexResult only writes
      // file/entity nodes, `contains` edges and `imports` edges, none of which
      // match the `type='test'` + `type='covers'` filters those queries need.
      // The synthesizer re-tags test-shaped file nodes and writes covers edges
      // from each test file to the functions in the source files it imports.
      // (Issue #439 / Jordi P220 follow-up.)
      try {
        const synth = await this.hypergraph.synthesizeTestCoverage();
        if (synth.testsTagged > 0 || synth.coversCreated > 0) {
          logger.info(`Test coverage synthesized: tests_tagged=${synth.testsTagged} covers_created=${synth.coversCreated}`);
        }
      } catch (synthError) {
        // Non-fatal: the nodes/edges remain useful for module-dependency queries.
        const message = `Test coverage synthesis skipped: ${toError(synthError).message}`;
        logger.warn(message);
        return { status: 'rebuilt', files, warnings: [message] };
      }
      return { status: 'rebuilt', files, warnings: [] };
    } catch (hgError) {
      const message = `Hypergraph rebuild skipped: ${toError(hgError).message}`;
      logger.warn(message);
      return { status: 'failed', files: 0, warnings: [message] };
    }
  }

  /**
   * #1230: makes every given file searchable, one file at a time (only one
   * file's content is held at once), with no per-run file cap.
   */
  async indexForSearch(paths: string[]): Promise<SearchIndexSummary> {
    let searchable = 0;
    let withVector = 0;
    let embedFailures = 0;
    let consecutiveEmbedFailures = 0;
    let lastEmbedFailure: string | undefined;
    let notEmbedded = 0;

    for (const path of paths) {
      try {
        // Read actual file content
        const result = await this.fileReader.readFile(path);
        if (!result.success || !result.value) continue;

        const embed = consecutiveEmbedFailures < MAX_CONSECUTIVE_EMBED_FAILURES;
        const indexed = await this.semanticAnalyzer.indexCode(path, result.value, { embed });
        if (!indexed.success) continue;
        searchable++;

        if (indexed.value.vector) {
          withVector++;
          consecutiveEmbedFailures = 0;
        } else if (indexed.value.vectorFailure !== undefined) {
          embedFailures++;
          consecutiveEmbedFailures++;
          lastEmbedFailure = indexed.value.vectorFailure;
        } else if (!embed) {
          notEmbedded++;
        }
      } catch {
        // Continue on error - file may not exist or be unreadable
      }
    }

    // #1224: say when search will not see every indexed file.
    const warnings: string[] = [];
    if (searchable < paths.length) {
      warnings.push(
        `Search covers ${searchable} of ${paths.length} indexed files; ` +
        'the other files could not be added to the search index, so code in them is not found by search.',
      );
    }
    // #1231: say which files a semantic search can only match by text.
    if (embedFailures > 0) {
      warnings.push(
        `The embedding model failed for ${embedFailures} file(s) (${lastEmbedFailure})` +
        (notEmbedded > 0
          ? `, so it was not asked for the remaining ${notEmbedded} file(s) of this run`
          : '') +
        `. ${searchable - withVector} of ${searchable} searchable files have no vector; ` +
        'semantic search matches them by text only. Re-index when the model is available.',
      );
    }
    return { searchable, warnings };
  }

  // ============================================================================
  // State Persistence
  // ============================================================================

  private async loadWorkflowState(): Promise<void> {
    const savedState = await this.memory.get<WorkflowStatus[]>(
      'code-intelligence:coordinator:workflows'
    );

    if (savedState) {
      for (const workflow of savedState) {
        if (workflow.status === 'running') {
          workflow.status = 'failed';
          workflow.error = 'Coordinator restarted';
          workflow.completedAt = new Date();
        }
        this.workflows.set(workflow.id, workflow);
      }
    }
  }

  private async saveWorkflowState(): Promise<void> {
    const workflows = Array.from(this.workflows.values());
    await this.memory.set(
      'code-intelligence:coordinator:workflows',
      workflows,
      { namespace: 'code-intelligence', persist: true }
    );
  }

  // ============================================================================
  // C4 Diagram Generation (Cross-Domain Integration)
  // ============================================================================

  /**
   * Generate C4 architecture diagrams for a project
   *
   * This method provides C4 diagram generation capabilities that can be used by:
   * - The code-intelligence domain internally
   * - The requirements-validation domain (product-factors-assessor)
   * - Any other domain that needs C4 diagrams
   *
   * @param projectPath - Path to the project root directory
   * @param options - Optional configuration for diagram generation
   * @returns C4DiagramResult with diagrams and analysis metadata
   */
  async generateC4Diagrams(
    projectPath: string,
    options?: Partial<C4DiagramRequest>
  ): Promise<Result<C4DiagramResult, Error>> {
    const workflowId = uuidv4();

    try {
      this.startWorkflow(workflowId, 'query'); // Using 'query' type for C4 generation

      // Build the full request
      const request: C4DiagramRequest = {
        projectPath,
        detectExternalSystems: options?.detectExternalSystems ?? true,
        analyzeComponents: options?.analyzeComponents ?? true,
        analyzeCoupling: options?.analyzeCoupling ?? true,
        includeContext: options?.includeContext ?? true,
        includeContainer: options?.includeContainer ?? true,
        includeComponent: options?.includeComponent ?? true,
        includeDependency: options?.includeDependency ?? false,
        excludePatterns: options?.excludePatterns,
      };

      this.updateWorkflowProgress(workflowId, 20);

      // Delegate to the Product Factors Bridge
      const result = await this.productFactorsBridge.requestC4Diagrams(request);

      if (result.success) {
        this.updateWorkflowProgress(workflowId, 80);

        // Store in memory for cross-domain access
        await this.storeC4DiagramsInMemory(projectPath, result.value);

        this.updateWorkflowProgress(workflowId, 100);
        this.completeWorkflow(workflowId);

        // The bridge already publishes the event, but we can add correlation here
        logger.info(
          `[CodeIntelligenceCoordinator] C4 diagrams generated for ${projectPath}: ` +
            `${result.value.components.length} components, ` +
            `${result.value.externalSystems.length} external systems`
        );
      } else {
        this.failWorkflow(workflowId, result.error.message);
      }

      return result;
    } catch (error) {
      const errorObj = toError(error);
      this.failWorkflow(workflowId, errorObj.message);
      return err(errorObj);
    }
  }

  /**
   * Get the Product Factors Bridge for cross-domain access
   *
   * This allows other domains (like requirements-validation) to directly
   * access C4 diagram capabilities without going through the coordinator.
   */
  getProductFactorsBridge(): IProductFactorsBridge {
    return this.productFactorsBridge;
  }

  /**
   * Store C4 diagrams in memory for cross-domain access
   */
  private async storeC4DiagramsInMemory(
    projectPath: string,
    result: C4DiagramResult
  ): Promise<void> {
    const key = `c4-diagrams:latest:${this.hashCode(projectPath)}`;

    // ttl is in SECONDS, not ms (unified-memory.ts:607) — these were
    // 3600000, making cache entries live ~41.6 days instead of 1 hour.
    await this.memory.set(key, result, {
      namespace: 'code-intelligence',
      persist: true,
      ttl: 3600, // 1 hour
    });

    // Also store components and external systems separately for quick access
    await this.memory.set(
      `c4-components:${this.hashCode(projectPath)}`,
      result.components,
      { namespace: 'code-intelligence', ttl: 3600 }
    );

    await this.memory.set(
      `c4-external-systems:${this.hashCode(projectPath)}`,
      result.externalSystems,
      { namespace: 'code-intelligence', ttl: 3600 }
    );
  }

  // ============================================================================
  // V3 Integration: MetricCollector for Real Code Metrics (Phase 5)
  // ============================================================================

  /**
   * Collect real project metrics using actual tooling
   *
   * Uses MetricCollector service which runs:
   * - cloc/tokei for accurate LOC counting
   * - vitest/jest/cargo/pytest/go for test counting
   * - Pattern analysis for code quality indicators
   *
   * This replaces estimates with ACTUAL counts from real tooling.
   *
   * @param projectPath - Path to the project root
   * @returns ProjectMetrics with LOC, test counts, and patterns
   */
  async collectProjectMetrics(
    projectPath: string
  ): Promise<Result<ProjectMetrics, Error>> {
    if (!this.config.enableMetricCollector || !this.metricCollector) {
      return err(new Error('MetricCollector is not enabled'));
    }

    try {
      logger.info(`Collecting real metrics for ${projectPath}`);

      // Collect all metrics using actual tooling
      const metrics = await this.metricCollector.collectAll(projectPath);

      // Fix #281: Log tool source; node-native is accurate, only legacy 'fallback' is approximate
      const toolsLabel = metrics.toolsUsed.length > 0
        ? metrics.toolsUsed.join(', ')
        : metrics.loc.source === 'node-native' ? 'node-native' : 'fallback';

      logger.info(
        `[CodeIntelligence] Real metrics collected: ` +
          `${metrics.loc.total} LOC, ${metrics.tests.total} tests, ` +
          `tools: ${toolsLabel}`
      );

      if (metrics.loc.source === 'node-native') {
        logger.info(
          `[CodeIntelligence] Using Node.js-native line counter (no cloc/tokei needed)`
        );
      }

      // Store metrics in memory for cross-domain access
      await this.storeProjectMetricsInMemory(projectPath, metrics);

      // Publish event
      if (this.config.publishEvents) {
        const event = createEvent(
          'code-intelligence.MetricsCollected',
          'code-intelligence',
          {
            projectPath,
            loc: metrics.loc.total,
            tests: metrics.tests.total,
            toolsUsed: metrics.toolsUsed,
          }
        );
        await this.eventBus.publish(event);
      }

      return { success: true, value: metrics };
    } catch (error) {
      const errorObj = toError(error);
      logger.error('Failed to collect metrics:');
      return err(errorObj);
    }
  }

  /**
   * Store project metrics in memory for cross-domain access
   */
  private async storeProjectMetricsInMemory(
    projectPath: string,
    metrics: ProjectMetrics
  ): Promise<void> {
    const key = `project-metrics:latest:${this.hashCode(projectPath)}`;

    // ttl is in SECONDS, not ms (unified-memory.ts:607) — these were
    // 300000, making entries live ~3.47 days instead of 5 minutes.
    await this.memory.set(key, metrics, {
      namespace: 'code-intelligence',
      persist: true,
      ttl: 300, // 5 minutes (metrics can change frequently)
    });

    // Store LOC and test counts separately for quick access
    await this.memory.set(
      `loc-metrics:${this.hashCode(projectPath)}`,
      metrics.loc,
      { namespace: 'code-intelligence', ttl: 300 }
    );

    await this.memory.set(
      `test-metrics:${this.hashCode(projectPath)}`,
      metrics.tests,
      { namespace: 'code-intelligence', ttl: 300 }
    );
  }

  /**
   * Get the MetricCollector service for direct access
   */
  getMetricCollector(): IMetricCollectorService | undefined {
    return this.metricCollector;
  }

  /**
   * Determine project root from indexed paths (nearest marker, bottom-up; #994).
   * Relative paths resolve against the process cwd, matching the CLI/MCP callers.
   */
  private getProjectRootFromPaths(paths: string[], target?: string): string | null {
    return resolveProjectRootFromPaths(paths, { target });
  }

  // ============================================================================
  // V3: Hypergraph Integration for Intelligent Code Analysis (GOAP Action 7)
  // ============================================================================

  /**
   * Check if hypergraph is enabled and initialized
   */
  isHypergraphEnabled(): boolean {
    return this.config.enableHypergraph && this.hypergraph !== undefined;
  }

  /**
   * Find untested functions using hypergraph analysis
   *
   * Uses the HypergraphEngine to find functions that have no test coverage
   * based on the 'covers' edge type in the code knowledge graph.
   *
   * @returns Array of HypergraphNode representing untested functions
   */
  async findUntestedFunctions(): Promise<Result<HypergraphNode[], Error>> {
    if (!this.hypergraph) {
      return err(new Error('Hypergraph is not enabled or not initialized'));
    }
    return HypergraphHelpers.findUntestedFunctions(this.hypergraph, this.eventBus, this.config.publishEvents);
  }

  /**
   * Find impacted tests using hypergraph traversal
   *
   * Uses the HypergraphEngine to find tests that cover functions in the changed files.
   * This enables intelligent test selection based on code relationships.
   *
   * @param changedFiles - Array of file paths that have changed
   * @returns Array of HypergraphNode representing impacted tests
   */
  async findImpactedTestsFromHypergraph(
    changedFiles: string[]
  ): Promise<Result<HypergraphNode[], Error>> {
    if (!this.hypergraph) {
      return err(new Error('Hypergraph is not enabled or not initialized'));
    }
    return HypergraphHelpers.findImpactedTestsFromHypergraph(this.hypergraph, changedFiles, this.eventBus, this.config.publishEvents);
  }

  /**
   * Find coverage gaps using hypergraph analysis
   *
   * Uses the HypergraphEngine to find functions with low test coverage.
   * This helps identify areas that need more testing.
   *
   * @param maxCoverage - Maximum coverage percentage to consider as a gap (default: 50)
   * @returns Array of HypergraphNode representing functions with coverage gaps
   */
  async findCoverageGapsFromHypergraph(
    maxCoverage: number = 50
  ): Promise<Result<HypergraphNode[], Error>> {
    if (!this.hypergraph) {
      return err(new Error('Hypergraph is not enabled or not initialized'));
    }
    return HypergraphHelpers.findCoverageGapsFromHypergraph(this.hypergraph, maxCoverage, this.eventBus, this.config.publishEvents);
  }

  /**
   * Build hypergraph from code index result
   *
   * Populates the hypergraph with code entities and relationships from
   * the code indexing result. This creates nodes for files, functions,
   * classes, and modules, along with edges for imports and dependencies.
   *
   * @param indexResult - Code index result containing files and entities
   * @returns Build result with counts of nodes and edges created
   */
  async buildHypergraphFromIndex(
    indexResult: CodeIndexResult
  ): Promise<Result<HypergraphBuildResult, Error>> {
    if (!this.hypergraph) {
      return err(new Error('Hypergraph is not enabled or not initialized'));
    }
    return HypergraphHelpers.buildHypergraphFromIndex(this.hypergraph, indexResult, this.memory, this.eventBus, this.config.publishEvents);
  }

  /**
   * Get the Hypergraph Engine for direct access (advanced usage)
   */
  getHypergraph(): HypergraphEngine | undefined {
    return this.hypergraph;
  }

  /**
   * Enhanced impact analysis using hypergraph when available
   *
   * This extends the base analyzeImpact method by merging hypergraph-based
   * test discovery with the existing impact analysis.
   */
  private async enhanceImpactWithHypergraph(
    request: ImpactRequest,
    baseAnalysis: ImpactAnalysis
  ): Promise<ImpactAnalysis> {
    if (!this.hypergraph) {
      return baseAnalysis;
    }
    return HypergraphHelpers.enhanceImpactWithHypergraph(this.hypergraph, request, baseAnalysis);
  }

  // ============================================================================
  // Hypergraph Helpers
  // ============================================================================

  /**
   * Build a CodeIndexResult from file paths using shared lightweight regex extraction.
   * Used to keep hypergraph in sync when index() is called.
   */
  private async buildCodeIndexResultFromPaths(paths: string[]): Promise<CodeIndexResult> {
    const { extractCodeIndex } = await import('../../shared/code-index-extractor.js');
    return extractCodeIndex(paths);
  }

  // ============================================================================
  // Domain-Specific Consensus Methods (MM-001)
  // ============================================================================

  /**
   * Verify a code pattern detection using multi-model consensus
   * Per MM-001: High-stakes code intelligence decisions require verification
   *
   * @param pattern - The code pattern to verify
   * @param confidence - Initial confidence in the pattern detection
   * @returns true if the pattern is verified or doesn't require consensus
   */
  async verifyCodePatternDetection(
    pattern: { id: string; name: string; type: string; location: string },
    confidence: number
  ): Promise<boolean> {
    return ConsensusHelpers.verifyCodePatternDetection(pattern, confidence, this.consensusMixin, this.domainName);
  }

  async verifyImpactAnalysis(
    impact: { changedFiles: string[]; riskLevel: string; impactedTests: string[] },
    confidence: number
  ): Promise<boolean> {
    return ConsensusHelpers.verifyImpactAnalysis(impact, confidence, this.consensusMixin, this.domainName);
  }

  async verifyDependencyMapping(
    dependency: { source: string; targets: string[]; type: string },
    confidence: number
  ): Promise<boolean> {
    return ConsensusHelpers.verifyDependencyMapping(dependency, confidence, this.consensusMixin, this.domainName);
  }

}
