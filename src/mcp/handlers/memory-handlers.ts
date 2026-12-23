/**
 * Agentic QE v3 - Memory MCP Handlers
 * Memory storage, retrieval, and query handlers
 *
 * ADR-058: Integrated with MemoryWriteGate for contradiction detection
 * and ComplianceReporter for violation tracking.
 */

import { randomUUID } from 'node:crypto';
import { getFleetState, isFleetInitialized } from './core-handlers';
import {
  ToolResult,
  MemoryStoreParams,
  MemoryStoreResult,
  MemoryRetrieveParams,
  MemoryRetrieveResult,
  MemoryQueryParams,
} from '../types';

// ADR-058: Governance integration for memory writes
import { toErrorMessage } from '../../shared/error-utils.js';
import {
  memoryWriteGateIntegration,
  createMemoryPattern,
  isMemoryWriteGateEnabled,
  isStrictMode,
  complianceReporter,
  isComplianceReporterEnabled,
} from '../../governance/index.js';

// Real transformer embeddings for semantic search (384-dim, matches ExperienceReplay)
import { computeRealEmbedding } from '../../learning/real-embeddings.js';
import type { MemoryBackend, VectorSearchProvenance } from '../../kernel/interfaces.js';

// ============================================================================
// Memory Backend Resolution
// ============================================================================

/**
 * Backend used when no fleet is initialized. The CLI memory subcommands set
 * this so they can run against .agentic-qe/memory.db without booting the
 * kernel, Queen Coordinator, and every domain coordinator.
 */
let standaloneMemory: MemoryBackend | null = null;

/**
 * Register (or clear) a standalone memory backend for the memory handlers.
 * An initialized fleet always takes precedence over it.
 */
export function setStandaloneMemoryBackend(backend: MemoryBackend | null): void {
  standaloneMemory = backend;
}

function getMemoryBackend(): MemoryBackend | null {
  if (isFleetInitialized()) {
    return getFleetState().kernel!.memory;
  }
  return standaloneMemory;
}

// ============================================================================
// Memory Store Handler
// ============================================================================

/**
 * #1683: caller errors for malformed memory_store input, named by parameter,
 * instead of the SQLite or JavaScript error the store would raise.
 */
function memoryStoreInputError(params: MemoryStoreParams): string | undefined {
  const problems: string[] = [];
  if (typeof params.key !== 'string' || params.key.trim() === '') {
    problems.push("'key' is required (non-empty string)");
  }
  if (params.value === undefined) {
    problems.push("'value' is required");
  }
  if (params.namespace !== undefined && typeof params.namespace !== 'string') {
    problems.push("'namespace' must be a string");
  }
  return problems.length > 0 ? `Invalid memory_store params: ${problems.join('; ')}` : undefined;
}

export async function handleMemoryStore(
  params: MemoryStoreParams
): Promise<ToolResult<MemoryStoreResult>> {
  const inputError = memoryStoreInputError(params ?? ({} as MemoryStoreParams));
  if (inputError) return { success: false, error: inputError };

  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    const namespace = params.namespace || 'default';
    // Build namespaced key ourselves since get/delete interface doesn't support namespace
    const fullKey = `${namespace}:${params.key}`;

    // ADR-058: MemoryWriteGate check for contradiction detection
    if (isMemoryWriteGateEnabled()) {
      const memoryPattern = createMemoryPattern(
        params.key,
        params.value,
        namespace,
        { tags: params.metadata?.tags as string[] }
      );

      const decision = await memoryWriteGateIntegration.evaluateWrite(memoryPattern);

      if (!decision.allowed) {
        // Record violation with ComplianceReporter
        if (isComplianceReporterEnabled()) {
          complianceReporter.recordViolation({
            type: 'contradiction',
            severity: 'medium',
            gate: 'memoryWriteGate',
            description: `Memory write blocked for key ${params.key}: ${decision.reason}`,
            context: {
              key: params.key,
              namespace,
              reason: decision.reason,
              conflictingPatterns: decision.conflictingPatterns,
            },
          });
        }

        // In strict mode, block the write
        if (isStrictMode()) {
          return {
            success: false,
            error: `Memory write blocked by governance: ${decision.reason}`,
          };
        }

        // In non-strict mode, warn but continue
        console.warn(`[MemoryHandler] Write allowed with warning: ${decision.reason}`);
      }
    }

    await memory.set(fullKey, params.value, {
      ttl: params.ttl,
    });

    // Store vector embedding for semantic search (HNSW)
    // Generate real 384-dim transformer embedding so memory_query semantic:true returns meaningful scores
    let vectorIndex: MemoryStoreResult['vectorIndex'];
    try {
      const textForEmbedding = `${params.key} ${JSON.stringify(params.value)}`;
      const embedding = await computeRealEmbedding(textForEmbedding);
      await memory.storeVector(fullKey, embedding, {
        key: params.key,
        namespace,
        storedAt: Date.now(),
      });
      vectorIndex = { status: 'indexed' };
    } catch {
      // Non-critical — KV store succeeded, vector indexing is best-effort
      const vectorUnavailableMessage =
        'Semantic vector indexing is unavailable for this entry. Configure AQE_EMBEDDER_ENDPOINT ' +
        'for the recommended remote backend. The compatible local @huggingface/transformers@4.2.0 ' +
        'dependency chain currently has unresolved HIGH advisories ' +
        'GHSA-xcpc-8h2w-3j85 and GHSA-f88m-g3jw-g9cj.';
      console.warn(
        `[MemoryHandler] VECTOR_INDEX_UNAVAILABLE: ${vectorUnavailableMessage}`
      );
      vectorIndex = {
        status: 'failed',
        error: {
          code: 'VECTOR_INDEX_UNAVAILABLE',
          message: vectorUnavailableMessage,
        },
      };
    }

    // ADR-058: Register pattern after successful write for future contradiction detection
    if (isMemoryWriteGateEnabled()) {
      memoryWriteGateIntegration.registerPattern(
        createMemoryPattern(params.key, params.value, namespace)
      );
    }

    // Issue N5: HybridMemoryBackend always persists to SQLite when fleet is
    // initialized (checked at function entry). No runtime check needed.
    return {
      success: true,
      data: {
        stored: true,
        key: params.key,
        namespace,
        timestamp: new Date().toISOString(),
        persisted: true,
        vectorIndex,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to store memory: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Memory Retrieve Handler
// ============================================================================

export async function handleMemoryRetrieve(
  params: MemoryRetrieveParams
): Promise<ToolResult<MemoryRetrieveResult>> {
  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    const namespace = params.namespace || 'default';
    const fullKey = `${namespace}:${params.key}`;

    const value = await memory.get(fullKey);

    if (value === undefined) {
      return {
        success: true,
        data: {
          found: false,
          key: params.key,
        },
      };
    }

    const result: MemoryRetrieveResult = {
      found: true,
      key: params.key,
      value,
      timestamp: new Date().toISOString(),
    };

    // Add metadata if requested
    if (params.includeMetadata) {
      // Would need to store metadata separately to retrieve it
      result.metadata = {};
    }

    return {
      success: true,
      data: result,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to retrieve memory: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Memory Query Handler
// ============================================================================

interface MemoryQueryResult {
  entries: Array<{
    key: string;
    namespace: string;
    score?: number;
    timestamp?: string;
  }>;
  /** Matching candidates fetched, including the look-ahead; not a corpus-wide count. */
  total: number;
  hasMore: boolean;
  searchType: 'pattern' | 'semantic';
  searchProvenance?: VectorSearchProvenance;
}

/**
 * Detect if a query string looks like natural language (for auto-upgrade to semantic search).
 * Natural language queries contain spaces and no glob wildcards.
 */
function isNaturalLanguageQuery(pattern: string): boolean {
  return pattern.includes(' ') && !pattern.includes('*') && !pattern.includes('?');
}

export async function handleMemoryQuery(
  params: MemoryQueryParams
): Promise<ToolResult<MemoryQueryResult>> {
  // #1683: a non-string pattern or namespace is the caller's error, named here
  // rather than surfacing as a JavaScript error from the matcher.
  for (const field of ['pattern', 'namespace'] as const) {
    if (params?.[field] !== undefined && typeof params[field] !== 'string') {
      return { success: false, error: `Invalid memory_query params: '${field}' must be a string` };
    }
  }

  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    const namespace = params.namespace || 'default';
    const limit = params.limit ?? 100;
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0 ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit + offset + 1)) {
      return { success: false, error: 'Memory query limit and offset must be non-negative safe integers with a safe combined page size.' };
    }
    // One extra candidate proves whether another page exists without scanning all memory.
    const fetchLimit = limit + offset + 1;

    // Determine if we should use semantic (HNSW vector) search
    const useSemantic = params.semantic === true ||
      (params.semantic !== false && params.pattern && isNaturalLanguageQuery(params.pattern));

    if (useSemantic && params.pattern) {
      // Use HNSW vector search for semantic queries
      try {
        // Generate real 384-dim transformer embedding for accurate cosine similarity search
        const embedding = await computeRealEmbedding(params.pattern);
        // Semantic queries have the same namespace boundary as pattern queries.
        const keyPrefix = `${namespace}:`;
        const filtered = await memory.vectorSearch(
          embedding,
          fetchLimit,
          keyPrefix
        );

        const paginatedResults = filtered.slice(offset, offset + limit);

        const entries = paginatedResults.map(r => {
          const parts = r.key.split(':');
          return {
            key: parts.length > 1 ? parts.slice(1).join(':') : r.key,
            namespace: parts.length > 1 ? parts[0] : namespace,
            score: r.score,
          };
        });

        return {
          success: true,
          data: {
            entries,
            total: filtered.length,
            hasMore: offset + limit < filtered.length,
            searchType: 'semantic',
            searchProvenance: memory.getVectorSearchProvenance?.(),
          },
        };
      } catch (vectorError) {
        // Fall back to pattern search if vector search fails
        console.error(`[MemoryHandler] Semantic search failed, falling back to pattern: ${toErrorMessage(vectorError)}`);
      }
    }

    // Standard pattern-based search (default path)
    const pattern = params.pattern
      ? `${namespace}:${params.pattern}`
      : `${namespace}:*`;
    const keys = await memory.search(pattern, fetchLimit);

    // Apply pagination
    const paginatedKeys = keys.slice(offset, offset + limit);

    const entries = paginatedKeys.map((key: string) => {
      const parts = key.split(':');
      return {
        key: parts.slice(1).join(':'), // Remove namespace prefix
        namespace: parts[0],
      };
    });

    return {
      success: true,
      data: {
        entries,
        total: keys.length,
        hasMore: offset + limit < keys.length,
        searchType: 'pattern',
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to query memory: ${toErrorMessage(error)}`,
    };
  }
}

// textToSimpleEmbedding removed — replaced by computeRealEmbedding (384-dim transformer)
// from ../../learning/real-embeddings.js for accurate cosine similarity search

// ============================================================================
// Memory Delete Handler
// ============================================================================

interface MemoryDeleteParams {
  key: string;
  namespace?: string;
}

interface MemoryDeleteResult {
  deleted: boolean;
  key: string;
  namespace: string;
}

export async function handleMemoryDelete(
  params: MemoryDeleteParams
): Promise<ToolResult<MemoryDeleteResult>> {
  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    const namespace = params.namespace || 'default';
    const fullKey = `${namespace}:${params.key}`;

    const deleted = await memory.delete(fullKey);

    return {
      success: true,
      data: {
        deleted,
        key: params.key,
        namespace,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to delete memory: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Memory Usage Handler
// ============================================================================

interface MemoryUsageResult {
  entries: number;
  vectors: number;
  namespaces: number;
  size: {
    current: number;
    limit: number;
    unit: string;
  };
}

export async function handleMemoryUsage(): Promise<ToolResult<MemoryUsageResult>> {
  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    // Estimate stats by searching for all keys
    const allKeys = await memory.search('*', 10000);

    // Issue N4: Query real vector count from SQLite instead of hardcoding 0
    let vectorCount = 0;
    let namespaceCount = 1;
    try {
      const backend = memory as import('../../kernel/hybrid-backend').HybridMemoryBackend;
      if (backend.getVectorStats) {
        const stats = await backend.getVectorStats();
        vectorCount = stats?.vectorCount ?? 0;
      }
      // Count distinct namespaces from keys
      const namespaces = new Set(allKeys.map((k: string) => k.split(':')[0]).filter(Boolean));
      namespaceCount = Math.max(1, namespaces.size);
    } catch {
      // Best-effort
    }

    return {
      success: true,
      data: {
        entries: allKeys.length,
        vectors: vectorCount,
        namespaces: namespaceCount,
        size: {
          current: allKeys.length,
          limit: Number.MAX_SAFE_INTEGER,
          unit: 'entries',
        },
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to get memory usage: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Memory Share Handler (Agent-to-Agent)
// ============================================================================

interface MemoryShareParams {
  sourceAgentId: string;
  targetAgentIds: string[];
  knowledgeDomain: string;
  knowledgeContent: Record<string, unknown>;
}

interface MemoryShareResult {
  /** Kept for compatibility: true when the knowledge was stored. */
  shared: boolean;
  /** #1681: the knowledge was written to memory under key/namespace. */
  stored: boolean;
  key: string;
  namespace: string;
  /** #1681: what a share does and does not do (no agent is notified). */
  note: string;
  sourceAgent: string;
  targetAgents: string[];
  domain: string;
}

/** Namespace memory_share writes to; read with memory_retrieve({ key, namespace }). */
const SHARE_NAMESPACE = 'agent-knowledge';

/**
 * #1681: a share needs a source, at least one target, a domain and content.
 * Without content nothing is shared, so the call is refused, not reported as
 * shared. Returns the caller error, or null when the parameters are usable.
 */
function memoryShareInputError(params: Partial<MemoryShareParams> | undefined): string | null {
  const p = params ?? {};
  const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
  if (!nonEmpty(p.sourceAgentId)) return "Missing required parameter 'sourceAgentId' (non-empty string).";
  if (!Array.isArray(p.targetAgentIds) || p.targetAgentIds.length === 0 || !p.targetAgentIds.every(nonEmpty)) {
    return "Missing required parameter 'targetAgentIds' (non-empty array of agent ID strings).";
  }
  if (!nonEmpty(p.knowledgeDomain)) return "Missing required parameter 'knowledgeDomain' (non-empty string).";
  const content = p.knowledgeContent;
  if (typeof content !== 'object' || content === null || Array.isArray(content) || Object.keys(content).length === 0) {
    return "Missing required parameter 'knowledgeContent' (non-empty object): there is nothing to share, so nothing was shared.";
  }
  return null;
}

export async function handleMemoryShare(
  params: MemoryShareParams
): Promise<ToolResult<MemoryShareResult>> {
  const inputError = memoryShareInputError(params);
  if (inputError) {
    return { success: false, error: inputError };
  }

  const memory = getMemoryBackend();
  if (!memory) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  try {
    // Store shared knowledge for each target agent
    // Concurrent agents can publish several findings within the same millisecond.
    const sharedKey = `shared:${params.knowledgeDomain}:${Date.now()}:${randomUUID()}`;
    const sharedContent = {
      source: params.sourceAgentId,
      targets: params.targetAgentIds,
      domain: params.knowledgeDomain,
      content: params.knowledgeContent,
      timestamp: new Date().toISOString(),
    };

    // ADR-058: MemoryWriteGate check for shared knowledge
    if (isMemoryWriteGateEnabled()) {
      const memoryPattern = createMemoryPattern(
        sharedKey,
        sharedContent,
        params.knowledgeDomain,
        { agentId: params.sourceAgentId }
      );

      const decision = await memoryWriteGateIntegration.evaluateWrite(memoryPattern);

      if (!decision.allowed) {
        // Record violation
        if (isComplianceReporterEnabled()) {
          complianceReporter.recordViolation({
            type: 'contradiction',
            severity: 'medium',
            agentId: params.sourceAgentId,
            gate: 'memoryWriteGate',
            description: `Shared knowledge blocked for domain ${params.knowledgeDomain}: ${decision.reason}`,
            context: {
              sourceAgent: params.sourceAgentId,
              targetAgents: params.targetAgentIds,
              domain: params.knowledgeDomain,
              reason: decision.reason,
            },
          });
        }

        if (isStrictMode()) {
          return {
            success: false,
            error: `Knowledge sharing blocked by governance: ${decision.reason}`,
          };
        }
      }
    }

    // #1681: stored the way memory_store stores (`<namespace>:<key>`), so the
    // shared knowledge can be read back with memory_retrieve / memory_query.
    await memory.set(`${SHARE_NAMESPACE}:${sharedKey}`, sharedContent);

    // ADR-058: Register pattern after successful share
    if (isMemoryWriteGateEnabled()) {
      memoryWriteGateIntegration.registerPattern(
        createMemoryPattern(sharedKey, sharedContent, params.knowledgeDomain)
      );
    }

    return {
      success: true,
      data: {
        shared: true,
        stored: true,
        key: sharedKey,
        namespace: SHARE_NAMESPACE,
        note: 'Stored in memory, addressed to the target agent ids. No agent is notified; ' +
          'read it with memory_retrieve({ key, namespace }).',
        sourceAgent: params.sourceAgentId,
        targetAgents: params.targetAgentIds,
        domain: params.knowledgeDomain,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to share memory: ${toErrorMessage(error)}`,
    };
  }
}
