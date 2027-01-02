/**
 * Agentic QE v3 - Kernel Interfaces
 * Core interfaces for the microkernel architecture
 */

import {
  DomainName,
  DomainEvent,
  EventHandler,
  Result,
  AgentStatus,
  Disposable,
  Initializable,
  Priority,
} from '../shared/types';

// ============================================================================
// Domain Plugin Interface
// ============================================================================

export interface DomainPlugin extends Initializable, Disposable {
  /** Unique domain identifier */
  readonly name: DomainName;

  /** Domain version */
  readonly version: string;

  /** Domain dependencies */
  readonly dependencies: DomainName[];

  /** Check if domain is ready */
  isReady(): boolean;

  /** Get domain health status */
  getHealth(): DomainHealth;

  /** Handle incoming domain events */
  handleEvent(event: DomainEvent): Promise<void>;

  /** Get domain's public API */
  getAPI<T>(): T;

  /**
   * Execute a task assigned by Queen Coordinator
   * Optional - domains without this method use event-based fallback
   * @param request - Task execution request from Queen
   * @param onComplete - Callback to report completion/failure
   * @returns Result indicating whether task was accepted for execution
   */
  executeTask?(
    request: DomainTaskRequest,
    onComplete: TaskCompletionCallback
  ): Promise<Result<void, Error>>;

  /**
   * Check if domain can handle a specific task type
   * Optional - domains without this method are assumed to handle all assigned tasks
   * @param taskType - The type of task to check
   * @returns true if domain can handle the task type
   */
  canHandleTask?(taskType: string): boolean;

  /**
   * Task types this domain executes through `executeTask` (#1075).
   * Optional - used to tell callers which types a domain accepts.
   */
  getSupportedTaskTypes?(): string[];
}

export interface DomainHealth {
  /**
   * Domain health status:
   * - 'healthy': Active agents processing tasks
   * - 'idle': No agents spawned (normal for ephemeral agent model)
   * - 'degraded': Some agents failing or reduced capacity
   * - 'unhealthy': Critical failures
   */
  status: 'healthy' | 'idle' | 'degraded' | 'unhealthy';
  agents: {
    total: number;
    active: number;
    idle: number;
    failed: number;
  };
  lastActivity?: Date;
  errors: string[];
}

// ============================================================================
// Domain Task Execution Contract (Queen-Domain Integration)
// ============================================================================

/**
 * Task execution request from Queen to Domain
 * Represents a task that the Queen assigns to a domain for execution
 */
export interface DomainTaskRequest {
  /** Unique task identifier */
  readonly taskId: string;
  /** Type of task (e.g., 'execute-tests', 'generate-tests') */
  readonly taskType: string;
  /** Task-specific data */
  readonly payload: Record<string, unknown>;
  /** Task priority level */
  readonly priority: Priority;
  /** Timeout in milliseconds */
  readonly timeout: number;
  /** Correlation ID for tracing */
  readonly correlationId?: string;
  /**
   * #1350: how the domain reads files the task names or finds under a
   * target it names. Set by the submitting process, never from the payload:
   * the MCP task tools pass 'refuse-outside-node-modules'; the CLI leaves it
   * unset, so the operator's own files are read as before ('allow').
   */
  readonly readHardlinks?: import('../shared/io/confined-read.js').HardlinkPolicy;
}

/**
 * Task execution result from Domain to Queen
 * Reported via callback when task completes or fails
 */
export interface DomainTaskResult {
  /** Task identifier */
  readonly taskId: string;
  /** Whether the task succeeded */
  readonly success: boolean;
  /** Result data if successful */
  readonly data?: unknown;
  /** Error message if failed */
  readonly error?: string;
  /** Duration in milliseconds */
  readonly duration: number;
}

/**
 * Callback for domains to report task completion to Queen
 */
export type TaskCompletionCallback = (result: DomainTaskResult) => Promise<void>;

// ============================================================================
// Event Bus Interface
// ============================================================================

export interface EventBus extends Disposable {
  /** Publish an event to all subscribers */
  publish<T>(event: DomainEvent<T>): Promise<void>;

  /** Subscribe to events of a specific type */
  subscribe<T>(eventType: string, handler: EventHandler<T>): Subscription;

  /** Subscribe to all events from a domain */
  subscribeToChannel(domain: DomainName, handler: EventHandler): Subscription;

  /** Get event history (for replay) */
  getHistory(filter?: EventFilter): Promise<DomainEvent[]>;
}

export interface Subscription {
  unsubscribe(): void;
  readonly active: boolean;
}

export interface EventFilter {
  eventTypes?: string[];
  sources?: DomainName[];
  fromTimestamp?: Date;
  toTimestamp?: Date;
  correlationId?: string;
  limit?: number;
}

// ============================================================================
// Agent Coordinator Interface
// ============================================================================

/** How an agent's work ended when it is stopped (#1763). */
export type AgentStopOutcome = 'completed' | 'failed';

export interface AgentCoordinator extends Disposable {
  /** Spawn a new agent */
  spawn(config: AgentSpawnConfig): Promise<Result<string, Error>>;

  /** Get agent status */
  getStatus(agentId: string): AgentStatus | undefined;

  /** List all agents */
  listAgents(filter?: AgentFilter): AgentInfo[];

  /**
   * Stop an agent. `outcome` is the result of the work it ran: 'failed'
   * leaves it in status `failed`, otherwise it ends `completed` (#1763).
   */
  stop(agentId: string, outcome?: AgentStopOutcome): Promise<Result<void, Error>>;

  /** Get current agent count */
  getActiveCount(): number;

  /** Check if can spawn more agents */
  canSpawn(): boolean;
}

// ============================================================================
// ADR-062 Action 5: Progressive Context Loading Types
// ============================================================================

/**
 * Context loading strategy for agent spawn.
 * - 'full': Load all files (default, existing behavior)
 * - 'lazy': Load files on-demand as agents request them
 * - 'predictive': Use keyword matching to predict which files will be needed
 */
export type ContextLoadingStrategy = 'full' | 'lazy' | 'predictive';

/**
 * Configuration for progressive context loading (ADR-062 Action 5).
 * Reduces token usage by ~40% by loading only predicted files at spawn.
 */
export interface ProgressiveContextConfig {
  /** Loading strategy (default: 'full') */
  strategy: ContextLoadingStrategy;
  /** Maximum number of files to load at spawn (default: 10) */
  maxInitialFiles: number;
  /** Keyword similarity threshold for predictive loading (default: 0.7) */
  predictionThreshold: number;
  /** Whether to track file requests for accuracy measurement (default: true) */
  trackFileRequests: boolean;
}

/**
 * Record of a file request made by an agent (ADR-062 Action 5).
 * Used to measure prediction accuracy and improve future predictions.
 */
export interface FileRequestRecord {
  /** Path of the requested file */
  filePath: string;
  /** Timestamp when the file was requested */
  requestedAt: number;
  /** Whether this file was preloaded (predicted correctly) */
  wasPreloaded: boolean;
  /** ID of the agent that requested the file */
  agentId: string;
  /** Task description associated with this agent */
  taskDescription: string;
}

export interface AgentSpawnConfig {
  name: string;
  domain: DomainName;
  type: string;
  capabilities: string[];
  config?: Record<string, unknown>;
  /** ADR-062 Action 5: Progressive context loading configuration */
  progressiveContext?: ProgressiveContextConfig;
}

export interface AgentFilter {
  domain?: DomainName;
  status?: AgentStatus;
  type?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  domain: DomainName;
  type: string;
  status: AgentStatus;
  startedAt?: Date;
}

// ============================================================================
// Plugin Loader Interface
// ============================================================================

export interface PluginLoader {
  /** Load a domain plugin */
  load(domain: DomainName): Promise<DomainPlugin>;

  /** Unload a domain plugin */
  unload(domain: DomainName): Promise<void>;

  /** Check if domain is loaded */
  isLoaded(domain: DomainName): boolean;

  /** Get loaded domains */
  getLoaded(): DomainName[];

  /** Load all domains */
  loadAll(): Promise<void>;
}

// ============================================================================
// Memory Backend Interface
// ============================================================================

export interface MemoryBackend extends Initializable, Disposable {
  /** Store a value */
  set<T>(key: string, value: T, options?: StoreOptions): Promise<void>;

  /**
   * Retrieve a value.
   *
   * `options.namespace` lets callers read from a non-default namespace.
   * Without this, a caller that wrote with `set(k, v, {namespace:'foo'})`
   * could not read its own data back — `get` would silently fall through
   * to the default namespace and return undefined (issue #491 Bug 2).
   */
  get<T>(key: string, options?: RetrieveOptions): Promise<T | undefined>;

  /** Delete a value */
  delete(key: string, options?: RetrieveOptions): Promise<boolean>;

  /** Check if key exists */
  has(key: string, options?: RetrieveOptions): Promise<boolean>;

  /** Search by pattern (`options.namespace` mirrors `get`). */
  search(pattern: string, limit?: number, options?: RetrieveOptions): Promise<string[]>;

  /** Vector similarity search (HNSW), optionally scoped by logical key prefix. */
  vectorSearch(embedding: number[], k: number, keyPrefix?: string): Promise<VectorSearchResult[]>;

  /** Describe the index and guarantees used by vectorSearch. */
  getVectorSearchProvenance?(): VectorSearchProvenance;

  /** Store vector embedding */
  storeVector(key: string, embedding: number[], metadata?: unknown): Promise<void>;

  /**
   * Count entries in a namespace
   * @param namespace - The namespace to count entries for
   * @returns The number of entries in the namespace
   */
  count(namespace: string): Promise<number>;

  /**
   * Check if code intelligence index exists
   * Returns true if code-intelligence:kg namespace has entries
   * @returns True if the code intelligence knowledge graph has been indexed
   */
  hasCodeIntelligenceIndex(): Promise<boolean>;
}

export interface VectorSearchProvenance {
  backend: 'in-memory' | 'native-hnsw' | 'progressive-hnsw';
  indexType: 'flat' | 'hnsw';
  approximate: boolean;
  estimatedRecall: number;
  /** Largest K covered by request-independent HNSW traversal breadth. */
  qualifiedMaxK?: number;
}

export interface StoreOptions {
  ttl?: number;
  namespace?: string;
  persist?: boolean;
}

/**
 * Options for memory read operations. Symmetric with `StoreOptions.namespace`
 * so a caller can read back exactly what it wrote into a non-default
 * namespace (issue #491 Bug 2).
 */
export interface RetrieveOptions {
  namespace?: string;
}

export interface VectorSearchResult {
  key: string;
  score: number;
  metadata?: unknown;
}

// ============================================================================
// Kernel Interface
// ============================================================================

export interface QEKernel extends Initializable, Disposable {
  /** Get the event bus */
  readonly eventBus: EventBus;

  /** Get the agent coordinator */
  readonly coordinator: AgentCoordinator;

  /** Get the plugin loader */
  readonly plugins: PluginLoader;

  /** Get the memory backend */
  readonly memory: MemoryBackend;

  /**
   * Get the LLM router (ADR-043). Returns undefined when no provider
   * keys are present in env and the project has no router config — the
   * kernel boots fine without a router; the LLM-enhancement branches
   * in domain services simply stay dark.
   *
   * Type intentionally returned as `unknown` here to avoid a hard
   * dependency from kernel/interfaces.ts on shared/llm/router/. Callers
   * who need the typed HybridRouter import it directly.
   */
  readonly llmRouter?: unknown;

  /** Get a domain's API (synchronous, returns undefined if not loaded) */
  getDomainAPI<T>(domain: DomainName): T | undefined;

  /** Get a domain's API with lazy loading support */
  getDomainAPIAsync?<T>(domain: DomainName): Promise<T | undefined>;

  /** Ensure a domain is loaded */
  ensureDomainLoaded?(domain: DomainName): Promise<boolean>;

  /** Check if a domain is currently loaded */
  isDomainLoaded?(domain: DomainName): boolean;

  /** Get list of loaded domains */
  getLoadedDomains?(): DomainName[];

  /** Get list of enabled but not yet loaded domains */
  getPendingDomains?(): DomainName[];

  /** Get kernel health */
  getHealth(): KernelHealth;

  /** Get kernel configuration */
  getConfig(): KernelConfig;
}

export interface KernelHealth {
  status: 'healthy' | 'degraded' | 'unhealthy';
  uptime: number;
  domains: Record<DomainName, DomainHealth>;
  agents: {
    total: number;
    active: number;
    maxAllowed: number;
  };
  memory: {
    used: number;
    available: number;
  };
}

export interface KernelConfig {
  maxConcurrentAgents: number;
  memoryBackend: 'sqlite' | 'agentdb' | 'hybrid' | 'memory';
  hnswEnabled: boolean;
  lazyLoading: boolean;
  enabledDomains: DomainName[];
  /** Data directory for persistent storage (default: .agentic-qe relative to project root) */
  dataDir?: string;
  /**
   * Whether to start the CapturedExperienceBridge during initialize().
   * The bridge drains hook-fired captured_experiences rows into eventBus
   * domain events. When `true` (default), kernel.initialize() force-loads
   * all enabled domain plugins before starting the bridge so their
   * subscribeToEvents() handlers are wired before the bridge publishes
   * (issue #482 — without this, the bridge's immediate drain publishes
   * to a kernel with zero subscribers and the events are silently lost).
   *
   * Long-lived processes (MCP server, daemon) want this true.
   * Short-lived CLI commands that don't need event-driven domain reactions
   * can set false to skip the plugin-load cost.
   */
  enableExperienceBridge?: boolean;

  /**
   * Whether to start the DreamScheduler during initialize() (ADR-094).
   * When true (default), dream cycles run inside the long-lived kernel
   * process instead of hook subprocesses. Hook subprocesses keep only
   * `incrementDreamExperience` — the kernel-side scheduler is the
   * authoritative trigger.
   *
   * Long-lived processes (MCP server, daemon) want this true.
   * Short-lived CLI commands that complete in <1s can set false to skip
   * DreamEngine init cost.
   *
   * #1581: the scheduler never starts while AQE_DREAM_SCHEDULER_ENABLED is
   * off or AQE_DREAM_EXECUTION disables dreams, even when this is true.
   */
  enableDreamScheduler?: boolean;

  /**
   * LLM router configuration (ADR-043). Controls whether the kernel
   * boots a HybridRouter and injects it into domain plugins so the
   * isLLMAnalysisAvailable() branches in 14 services actually fire.
   *
   * - `enabled: 'auto'` (default): build a router iff at least one
   *   provider API key is present in env, OR the project's
   *   .agentic-qe/llm-config.json explicitly enables a provider.
   * - `enabled: true`: always try to build a router; if no provider is
   *   available, log a warning and continue without one.
   * - `enabled: false`: skip the router entirely. Use this to revert to
   *   the pre-wiring behavior (deterministic-only scanners).
   *
   * `configOverride` is merged on top of the disk + env config (highest
   * precedence) — useful for tests.
   */
  llmRouter?: {
    enabled?: 'auto' | true | false;
    configOverride?: Partial<import('../shared/llm/router/types').RouterConfig>;
    /**
     * Inject a pre-built ProviderManager (for tests). When supplied,
     * config-store loading is skipped and the provided manager is used
     * directly. Typed as unknown to avoid the dependency.
     */
    providerManager?: unknown;
  };
}

// ============================================================================
// ADR-060: Semantic Anti-Drift Protocol
// ============================================================================

/**
 * Event middleware interface for anti-drift and other event processing (ADR-060)
 */
export interface EventMiddleware {
  /** Middleware name for identification */
  readonly name: string;
  /** Priority — lower runs first */
  readonly priority: number;
  /** Process event before publish (can modify or reject) */
  onEmit?(event: DomainEvent): Promise<DomainEvent | null>;
  /** Process event after receive (can modify or reject) */
  onReceive?(event: DomainEvent): Promise<DomainEvent | null>;
}

/**
 * Configuration for anti-drift middleware (ADR-060)
 */
export interface AntiDriftConfig {
  /** Drift threshold per event type (default: 0.05) */
  readonly thresholds: Record<string, number>;
  /** Whether to block events that drift too much */
  readonly blockOnDrift: boolean;
  /** Maximum history entries for drift tracking */
  readonly maxHistorySize: number;
}

/**
 * Drift check result from anti-drift middleware (ADR-060)
 */
export interface DriftCheckResult {
  readonly eventType: string;
  readonly driftScore: number;
  readonly threshold: number;
  readonly passed: boolean;
  readonly hopCount: number;
  readonly checkedAt: number;
}
