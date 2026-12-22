/**
 * Agentic QE v3 - LLM Provider Interfaces
 * ADR-011: LLM Provider System for Quality Engineering
 *
 * Defines core interfaces for multi-provider LLM support with:
 * - Provider abstraction for Claude, OpenAI, and Ollama
 * - Cost tracking and token management
 * - Circuit breaker support for resilience
 * - Response caching
 */

// ============================================================================
// Core Types
// ============================================================================

/**
 * Provider types AQE ships built in. Exhaustive — safe to key a `Record` on.
 *
 * ADR-127: this is the closed half of the provider identity space. Anything
 * that must be exhaustively handled (billing defaults, env-key maps, prompt
 * translation strategies) keys on THIS type, not on `LLMProviderType`.
 */
export type BuiltinProviderType =
  | 'claude'
  | 'claude-code'
  | 'codex'
  | 'openai'
  | 'ollama'
  | 'openrouter'
  | 'bedrock'
  | 'azure-openai'
  | 'gemini'
  | 'cognitum';

/**
 * Supported LLM provider types.
 *
 * ADR-127: open. A downstream integrator may register an additional provider
 * identity (via `registerProvider()` or an `externalProviders` entry in
 * `.agentic-qe/llm-config.json`) so `AQE_LLM_PROVIDER=<their-host>` resolves to
 * a provider they supply, instead of forking this union or misrepresenting
 * their host as an unrelated vendor (issue #628).
 *
 * The `(string & {})` arm keeps editor autocomplete on the built-ins while
 * admitting registered identities. Because this type is no longer exhaustive,
 * a `Record` keyed on it can no longer be checked by the compiler — use
 * `BuiltinProviderType` for those and read through a fallback.
 */
export type LLMProviderType = BuiltinProviderType | (string & {});

/** The built-in provider types, as a runtime array. ADR-127. */
export const BUILTIN_PROVIDER_TYPES: readonly BuiltinProviderType[] = [
  'claude',
  'claude-code',
  'codex',
  'openai',
  'ollama',
  'openrouter',
  'bedrock',
  'azure-openai',
  'gemini',
  'cognitum',
] as const;

/** Type guard: is this one of the provider types AQE ships? */
export function isBuiltinProviderType(type: string): type is BuiltinProviderType {
  return (BUILTIN_PROVIDER_TYPES as readonly string[]).includes(type);
}

/**
 * Message role in a conversation
 */
export type MessageRole = 'system' | 'user' | 'assistant';

/**
 * A single message in a conversation
 */
export interface Message {
  role: MessageRole;
  content: string;
}

/**
 * Token usage information
 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** ADR-088: tokens written to the prompt cache this request (billed ~1.25x input rate) */
  cacheCreationTokens?: number;
  /** ADR-088: tokens served from the prompt cache this request (billed ~0.1x input rate) */
  cacheReadTokens?: number;
}

/**
 * How a provider bills for usage (ADR-123).
 *
 * - `metered-api`: pay-per-token against an API key with no server-side cap
 *   (Anthropic API, OpenAI, OpenRouter, Gemini, Azure, Bedrock). Unbounded
 *   spend — relies on AQE's local enforced budget.
 * - `metered-capped`: pay-per-token but the provider enforces its own hard
 *   spend cap server-side (Cognitum `hardCapUsd`). Worst case: provider pauses.
 * - `subscription`: draws from a Pro/Max plan's shared usage allowance
 *   (claude-code provider). Worst case: hit the plan rate limit and pause.
 * - `local`: on-device compute, no monetary cost (Ollama, ONNX).
 */
export type BillingMode = 'metered-api' | 'metered-capped' | 'subscription' | 'local';

/**
 * Where a request's cost figure came from (ADR-123). Provider-reported
 * receipts (e.g. Cognitum's `x_cognitum.price_usd`) are authoritative and
 * preferred over locally computed price-table estimates.
 */
export type CostSource = 'provider-receipt' | 'local-estimate';

/**
 * Cost information for a request
 */
export interface CostInfo {
  inputCost: number;
  outputCost: number;
  totalCost: number;
  currency: 'USD';
  /**
   * ADR-123: provenance of `totalCost`. Absent is treated as
   * `local-estimate` for backward compatibility.
   */
  source?: CostSource;
}

// ============================================================================
// Response Types
// ============================================================================

/**
 * LLM generation response
 */
export interface LLMResponse {
  /** Generated text content */
  content: string;
  /** Model used for generation */
  model: string;
  /** Provider that generated the response */
  provider: LLMProviderType;
  /** Token usage statistics */
  usage: TokenUsage;
  /** Cost of this request */
  cost: CostInfo;
  /** Response generation time in ms */
  latencyMs: number;
  /** Finish reason from the model */
  finishReason: 'stop' | 'length' | 'content_filter' | 'error';
  /** Whether response was served from cache */
  cached: boolean;
  /** Request ID for tracing */
  requestId: string;
  /**
   * Evidence reported by a CLI host (claude-code, codex) beyond the common
   * fields (#1550). Absent for providers that don't run through a host CLI.
   */
  host?: HostRunMetadata;
}

/** A tool call the host reported for one request (#1550). */
export interface HostToolCall {
  /** Tool or item kind, e.g. `command_execution`, `mcp:server/tool`. */
  name: string;
  /** Host-reported status, when given (e.g. `completed`, `failed`). */
  status?: string;
  /** Short description of the call (command line, query), when given. */
  detail?: string;
}

/**
 * What a CLI host told us about a request (#1550). Every nullable field has a
 * matching `*Note` saying why it is missing; nothing here is a placeholder.
 */
export interface HostRunMetadata {
  /** Model the host says served the request, or null when it didn't say. */
  servedModel: string | null;
  /** Where `servedModel` came from. */
  servedModelSource: 'host-output' | 'host-session-log' | 'unavailable';
  servedModelNote?: string;
  /** API-equivalent cost the host reports (not billed on subscription). */
  shadowCostUsd: number | null;
  shadowCostNote?: string;
  /** Whether token counts were reported by the host or estimated locally. */
  tokensSource: 'host-output' | 'estimated';
  /** Raw token counts as the host reported them; null when not reported. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** Explains any null token count, or that the counts are an estimate. */
  tokensNote?: string;
  /** Tool calls the host reported; null when the output format has none. */
  toolCalls: HostToolCall[] | null;
  toolCallsNote?: string;
  /** Host session/thread id, when given. */
  sessionId?: string;
}

/**
 * Embedding response
 */
export interface EmbeddingResponse {
  /** Embedding vector */
  embedding: number[];
  /** Model used */
  model: string;
  /** Provider that generated the embedding */
  provider: LLMProviderType;
  /** Token count for input */
  tokenCount: number;
  /** Generation time in ms */
  latencyMs: number;
  /** Whether response was served from cache */
  cached: boolean;
}

/**
 * Completion response (for code completion use cases)
 */
export interface CompletionResponse {
  /** Completed text */
  completion: string;
  /** Model used */
  model: string;
  /** Provider that generated the completion */
  provider: LLMProviderType;
  /** Token usage */
  usage: TokenUsage;
  /** Generation time in ms */
  latencyMs: number;
  /** Whether response was served from cache */
  cached: boolean;
}

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * Base LLM configuration
 */
export interface LLMConfig {
  /** API key for authentication */
  apiKey?: string;
  /** Base URL for API calls (for self-hosted or proxied setups) */
  baseUrl?: string;
  /** Default model to use */
  model: string;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Temperature for generation (0-2) */
  temperature?: number;
  /** Top-p sampling parameter */
  topP?: number;
  /** Request timeout in ms */
  timeoutMs?: number;
  /** Number of retries on failure */
  maxRetries?: number;
  /** Enable response caching */
  enableCache?: boolean;
  /** Enable circuit breaker */
  enableCircuitBreaker?: boolean;
}

/**
 * Claude-specific configuration
 */
export interface ClaudeConfig extends LLMConfig {
  /** Claude model version */
  model:
    | 'claude-opus-5'
    | 'claude-sonnet-5'
    | 'claude-opus-4-7'
    | 'claude-sonnet-4-6'
    | 'claude-haiku-4-5-20251001'
    | string;
  /** Anthropic API version */
  anthropicVersion?: string;
  /** Maximum thinking tokens for extended thinking */
  maxThinkingTokens?: number;
}

/**
 * OpenAI-specific configuration
 */
export interface OpenAIConfig extends LLMConfig {
  /** OpenAI model */
  model: 'gpt-4o' | 'gpt-4o-mini' | 'gpt-4-turbo' | 'gpt-3.5-turbo' | string;
  /** Organization ID */
  organization?: string;
  /** Presence penalty (-2 to 2) */
  presencePenalty?: number;
  /** Frequency penalty (-2 to 2) */
  frequencyPenalty?: number;
}

/**
 * Ollama-specific configuration
 */
export interface OllamaConfig extends LLMConfig {
  /** Local model name */
  model: string;
  /** Ollama server URL */
  baseUrl?: string;
  /** Context window size */
  contextLength?: number;
  /** Number of GPU layers to use */
  numGpu?: number;
  /** Keep model loaded in memory */
  keepAlive?: string;
}

/**
 * OpenRouter-specific configuration (ADR-043)
 */
export interface OpenRouterConfig extends LLMConfig {
  /** OpenRouter model ID (e.g., 'anthropic/claude-sonnet-4', 'openai/gpt-4o') */
  model: string;
  /** Site URL for attribution */
  siteUrl?: string;
  /** Site name for attribution */
  siteName?: string;
  /** Fallback models in order of preference */
  fallbacks?: string[];
  /** Provider preferences */
  providerPreferences?: {
    allow?: string[];
    deny?: string[];
    order?: string[];
  };
}

/**
 * Google Gemini-specific configuration (ADR-043)
 */
export interface GeminiConfig extends LLMConfig {
  /** Gemini model (e.g., 'gemini-2.0-flash', 'gemini-1.5-pro') */
  model: string;
  /** Google Cloud project ID */
  projectId?: string;
  /** Google Cloud location */
  location?: string;
  /** Safety settings */
  safetySettings?: Array<{
    category: string;
    threshold: string;
  }>;
  /** Generation config overrides */
  generationConfig?: {
    stopSequences?: string[];
    candidateCount?: number;
  };
}

/**
 * Azure OpenAI-specific configuration (ADR-043)
 */
export interface AzureOpenAIConfig extends LLMConfig {
  /** Azure deployment ID */
  deploymentId: string;
  /** Azure OpenAI resource name */
  resourceName?: string;
  /** Azure API version */
  apiVersion?: string;
  /** Azure endpoint URL (alternative to resourceName) */
  endpoint?: string;
  /** Model name (for reference, actual model determined by deployment) */
  model: string;
}

/**
 * AWS Bedrock-specific configuration (ADR-043)
 */
export interface BedrockConfig extends LLMConfig {
  /** Bedrock model ID */
  model: string;
  /** AWS region */
  region?: string;
  /** AWS access key ID (if not using default credentials) */
  accessKeyId?: string;
  /** AWS secret access key (if not using default credentials) */
  secretAccessKey?: string;
  /** AWS session token (for temporary credentials) */
  sessionToken?: string;
  /** Inference profile ARN (for cross-region inference) */
  inferenceProfileArn?: string;
}

/**
 * Claude Code (subscription) provider configuration (ADR-123).
 * Runs `claude -p` on the user's Pro/Max subscription instead of an API key.
 */
export interface ClaudeCodeConfig extends LLMConfig {
  /** Path to the `claude` binary (default: 'claude' on PATH). */
  binaryPath?: string;
  /** Max concurrent `claude -p` subprocesses. */
  maxConcurrency?: number;
  /** Tools to disallow in the headless session (safety). */
  disallowedTools?: string[];
}

/**
 * Codex CLI (subscription) provider configuration (ADR-123 / ADR-124 M3.5).
 * Runs on the user's ChatGPT subscription by shelling out to `codex exec`,
 * mirroring the claude-code provider. Gives AQE a cross-vendor (GPT-family)
 * engine for provider fallback and qe-court prosecutor/juror diversity.
 */
export interface CodexConfig extends LLMConfig {
  /** Path to the `codex` binary (default: 'codex' on PATH). */
  binaryPath?: string;
  /** Max concurrent `codex exec` subprocesses. */
  maxConcurrency?: number;
}

/**
 * Cognitum provider configuration (ADR-123). OpenAI-compatible gateway with
 * per-request cost receipts and a server-side hard spend cap.
 */
export interface CognitumConfig extends LLMConfig {
  model: 'cognitum-auto' | 'cognitum-low' | 'cognitum-mid' | 'cognitum-high' | string;
}

/**
 * Provider manager configuration
 */
export interface ProviderManagerConfig {
  /** Primary provider to use */
  primary: LLMProviderType;
  /** Fallback providers in order of preference */
  fallbacks: LLMProviderType[];
  /** Load balancing strategy */
  loadBalancing: 'round-robin' | 'least-cost' | 'least-latency' | 'random';
  /** Provider-specific configurations (ADR-043: All 7 providers) */
  providers: {
    claude?: ClaudeConfig;
    'claude-code'?: ClaudeCodeConfig;
    codex?: CodexConfig;
    openai?: OpenAIConfig;
    ollama?: OllamaConfig;
    openrouter?: OpenRouterConfig;
    gemini?: GeminiConfig;
    'azure-openai'?: AzureOpenAIConfig;
    bedrock?: BedrockConfig;
    cognitum?: CognitumConfig;
  };
  /** Global settings */
  global?: {
    /** Max total cost per hour in USD (ADR-123: enforced cross-process) */
    maxCostPerHour?: number;
    /** Max total cost per day in USD (ADR-123: enforced cross-process) */
    maxCostPerDay?: number;
    /**
     * ADR-123: max spend for a single run/process in USD. Set via
     * `--max-budget-usd` or `AQE_MAX_BUDGET_USD`. Enforced against this
     * process's cumulative spend, so it caps one invocation regardless of the
     * shared hourly/daily ledger.
     */
    maxCostPerRun?: number;
    /** Enable cost tracking */
    enableCostTracking?: boolean;
    /** Enable metrics collection */
    enableMetrics?: boolean;
  };
}

// ============================================================================
// Request Types
// ============================================================================

/**
 * Generation request options
 */
export interface GenerateOptions {
  /** Override default model */
  model?: string;
  /** Override temperature */
  temperature?: number;
  /** Override max tokens */
  maxTokens?: number;
  /** System prompt */
  systemPrompt?: string;
  /** Stop sequences */
  stopSequences?: string[];
  /** Request timeout in ms */
  timeoutMs?: number;
  /** Force skip cache */
  skipCache?: boolean;
  /** Force specific provider */
  preferredProvider?: LLMProviderType;
  /** User identifier for tracking */
  userId?: string;
  /** Request metadata */
  metadata?: Record<string, unknown>;
  /**
   * ADR-093: Effort level for agentic reasoning. When unset, the resolver
   * picks the fleet default (`xhigh`). Silently downgraded to `high` if
   * the target model does not support `xhigh`.
   */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * ADR-093: Optional agent identifier for per-agent effort frontmatter lookup.
   */
  agentName?: string;
}

/**
 * Embedding request options
 */
export interface EmbedOptions {
  /** Override default model */
  model?: string;
  /** Request timeout in ms */
  timeoutMs?: number;
  /** Force skip cache */
  skipCache?: boolean;
}

/**
 * Completion request options (for code completion)
 */
export interface CompleteOptions {
  /** Override default model */
  model?: string;
  /** Override temperature (usually low for code) */
  temperature?: number;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Stop sequences (e.g., newlines for single-line completion) */
  stopSequences?: string[];
  /** Force skip cache */
  skipCache?: boolean;
}

// ============================================================================
// Provider Interface
// ============================================================================

/**
 * Abstract LLM provider interface
 * Implementations: ClaudeProvider, OpenAIProvider, OllamaProvider
 */
export interface LLMProvider {
  /** Provider type identifier */
  readonly type: LLMProviderType;

  /** Provider display name */
  readonly name: string;

  /**
   * ADR-123: how this provider bills. Optional for backward compatibility
   * with existing/mock implementations; when absent, callers resolve it from
   * the provider type via `resolveBillingMode()`.
   */
  readonly billingMode?: BillingMode;

  /** Check if provider is available and configured */
  isAvailable(): Promise<boolean>;

  /** Health check with latency measurement */
  healthCheck(): Promise<HealthCheckResult>;

  /**
   * Generate text from a prompt or messages
   * @param input - String prompt or array of messages
   * @param options - Generation options
   */
  generate(
    input: string | Message[],
    options?: GenerateOptions
  ): Promise<LLMResponse>;

  /**
   * Generate embedding for text
   * @param text - Input text to embed
   * @param options - Embedding options
   */
  embed(text: string, options?: EmbedOptions): Promise<EmbeddingResponse>;

  /**
   * Complete a partial text (code completion style)
   * @param prompt - Partial text to complete
   * @param options - Completion options
   */
  complete(
    prompt: string,
    options?: CompleteOptions
  ): Promise<CompletionResponse>;

  /** Get current provider configuration */
  getConfig(): LLMConfig;

  /** Get supported models */
  getSupportedModels(): string[];

  /** Get cost per token for current model */
  getCostPerToken(): { input: number; output: number };

  /** Dispose provider resources */
  dispose(): Promise<void>;
}

/**
 * Health check result
 */
export interface HealthCheckResult {
  /** Whether provider is healthy */
  healthy: boolean;
  /** Latency in ms (if healthy) */
  latencyMs?: number;
  /** Error message (if unhealthy) */
  error?: string;
  /** Available models */
  models?: string[];
  /** Provider status details */
  details?: Record<string, unknown>;
}

// ============================================================================
// Circuit Breaker Types
// ============================================================================

/**
 * Circuit breaker states
 */
export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

/**
 * Circuit breaker configuration
 */
export interface CircuitBreakerConfig {
  /** Number of failures before opening circuit */
  failureThreshold: number;
  /** Time in ms to wait before half-open */
  resetTimeoutMs: number;
  /** Number of successes in half-open before closing */
  halfOpenSuccessThreshold: number;
  /** Time window for failure counting in ms */
  failureWindowMs: number;
  /** Whether to include timeouts as failures */
  includeTimeouts: boolean;
}

/**
 * Circuit breaker statistics
 */
export interface CircuitBreakerStats {
  /** Current state */
  state: CircuitBreakerState;
  /** Total requests */
  totalRequests: number;
  /** Successful requests */
  successCount: number;
  /** Failed requests */
  failureCount: number;
  /** Requests rejected due to open circuit */
  rejectedCount: number;
  /** Last failure time */
  lastFailureTime?: Date;
  /** Last success time */
  lastSuccessTime?: Date;
  /** Time until circuit transitions (for open/half-open) */
  timeUntilTransitionMs?: number;
}

// ============================================================================
// Cost Tracking Types
// ============================================================================

/**
 * Cost tracking period
 */
export type CostPeriod = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'all';

/**
 * Cost summary for a period
 */
export interface CostSummary {
  /** Period type */
  period: CostPeriod;
  /** Start of period */
  periodStart: Date;
  /** End of period */
  periodEnd: Date;
  /** Total cost in USD */
  totalCost: number;
  /** Cost breakdown by provider */
  byProvider: Record<LLMProviderType, number>;
  /** Cost breakdown by model */
  byModel: Record<string, number>;
  /** Total tokens used */
  totalTokens: number;
  /** Total requests */
  totalRequests: number;
}

/**
 * Cost alert configuration
 */
export interface CostAlert {
  /** Alert threshold in USD */
  threshold: number;
  /** Period for threshold */
  period: CostPeriod;
  /** Callback when threshold reached */
  onThreshold: (summary: CostSummary) => void;
  /** Whether alert is currently active */
  active: boolean;
}

// ============================================================================
// Cache Types
// ============================================================================

/**
 * Cache entry structure
 */
export interface CacheEntry<T> {
  /** Cached value */
  value: T;
  /** Creation timestamp */
  createdAt: Date;
  /** Last access timestamp */
  lastAccessedAt: Date;
  /** Access count */
  accessCount: number;
  /** Time-to-live in ms (0 = no expiry) */
  ttlMs: number;
  /** Cache key hash */
  keyHash: string;
}

/**
 * Cache configuration
 */
export interface LLMCacheConfig {
  /** Maximum number of entries */
  maxSize: number;
  /** Default TTL in ms (0 = no expiry) */
  defaultTtlMs: number;
  /** Enable LRU eviction */
  enableLRU: boolean;
  /** Cache generation responses */
  cacheGenerations: boolean;
  /** Cache embedding responses */
  cacheEmbeddings: boolean;
  /** Cache completion responses */
  cacheCompletions: boolean;
}

/**
 * Cache statistics
 */
export interface LLMCacheStats {
  /** Current number of entries */
  size: number;
  /** Maximum size */
  maxSize: number;
  /** Cache hit count */
  hits: number;
  /** Cache miss count */
  misses: number;
  /** Hit rate (0-1) */
  hitRate: number;
  /** Total evictions */
  evictions: number;
  /** Memory usage estimate in bytes */
  memoryUsageBytes: number;
}

// ============================================================================
// Provider Manager Types
// ============================================================================

/**
 * Provider selection result
 */
export interface ProviderSelection {
  /** Selected provider */
  provider: LLMProvider;
  /** Reason for selection */
  reason:
    | 'primary'
    | 'fallback'
    | 'load-balance'
    | 'cost-optimization'
    | 'latency-optimization';
  /** Selection metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Provider metrics
 */
export interface ProviderMetrics {
  /** Provider type */
  provider: LLMProviderType;
  /** Total requests */
  totalRequests: number;
  /** Successful requests */
  successCount: number;
  /** Failed requests */
  failureCount: number;
  /** Average latency in ms */
  avgLatencyMs: number;
  /** P95 latency in ms */
  p95LatencyMs: number;
  /** P99 latency in ms */
  p99LatencyMs: number;
  /** Total cost */
  totalCost: number;
  /** Total tokens */
  totalTokens: number;
  /** Circuit breaker state */
  circuitState: CircuitBreakerState;
}

// ============================================================================
// Error Types
// ============================================================================

/**
 * LLM-specific error codes
 */
export type LLMErrorCode =
  | 'API_KEY_INVALID'
  | 'API_KEY_MISSING'
  | 'RATE_LIMITED'
  | 'CONTEXT_LENGTH_EXCEEDED'
  | 'CONTENT_FILTERED'
  | 'MODEL_NOT_FOUND'
  | 'PROVIDER_UNAVAILABLE'
  | 'CIRCUIT_OPEN'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'COST_LIMIT_EXCEEDED'
  /** ADR-127: a provider registration or its produced instance was malformed. */
  | 'INVALID_REGISTRATION'
  /**
   * ADR-127: this provider has no embeddings endpoint. Distinct from a
   * failure — the caller should fall back to another provider rather than
   * retry, and must never receive a fabricated vector.
   */
  | 'EMBEDDING_UNSUPPORTED'
  | 'UNKNOWN';

/**
 * LLM error with rich context
 */
export interface LLMError extends Error {
  /** Error code */
  code: LLMErrorCode;
  /** Provider that caused the error */
  provider?: LLMProviderType;
  /** Model that caused the error */
  model?: string;
  /** Whether error is retryable */
  retryable: boolean;
  /** Suggested retry after time in ms */
  retryAfterMs?: number;
  /** Original error */
  cause?: Error;
}

/**
 * Create an LLM error
 */
export function createLLMError(
  message: string,
  code: LLMErrorCode,
  options?: {
    provider?: LLMProviderType;
    model?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    cause?: Error;
  }
): LLMError {
  const error = new Error(message) as LLMError;
  error.name = 'LLMError';
  error.code = code;
  error.provider = options?.provider;
  error.model = options?.model;
  error.retryable = options?.retryable ?? false;
  error.retryAfterMs = options?.retryAfterMs;
  error.cause = options?.cause;
  return error;
}

/**
 * Type guard for LLM errors
 */
export function isLLMError(error: unknown): error is LLMError {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof (error as LLMError).code === 'string'
  );
}
