/**
 * Agentic QE v3 - Dream Cycle MCP Tool
 *
 * qe/learning/dream - On-demand dream cycles for pattern discovery
 *
 * ADR-046: V2 Feature Integration - Dream Cycles
 *
 * This tool provides on-demand access to the DreamEngine:
 * - Trigger dream cycles to discover novel pattern associations
 * - View pending insights from previous cycles
 * - Apply actionable insights to create new patterns
 * - Check dream cycle history and statistics
 */

import { MCPToolBase, MCPToolConfig, MCPToolContext, MCPToolSchema, getSharedMemoryBackend } from '../base.js';
import { ToolResult } from '../../types.js';
import {
  DreamEngine,
  createDreamEngine,
} from '../../../learning/dream/index.js';
import { assertDreamExecutionAllowed, DreamExecutionDisabledError } from '../../../learning/dream/dream-policy.js';
import { DreamAlreadyRunningError, type DreamCycleResult } from '../../../learning/dream/dream-engine.js';
import { describeDreamRetention } from '../../../learning/learning-retention.js';
import type { DreamInsight } from '../../../learning/dream/insight-generator.js';
import type { DreamCycle } from '../../../learning/dream/types.js';
import { createQEReasoningBank } from '../../../learning/qe-reasoning-bank.js';
import { toErrorMessage } from '../../../shared/error-utils.js';

// ============================================================================
// Types
// ============================================================================

export interface DreamCycleParams {
  /** Action to perform */
  action: 'dream' | 'insights' | 'apply' | 'history' | 'status';

  /** Duration of dream cycle in milliseconds (default: 30000) */
  durationMs?: number;

  /** Minimum patterns required to start dreaming (default: 10) */
  minPatterns?: number;

  /** Insight ID to apply (for 'apply' action) */
  insightId?: string;

  /** Maximum results to return (for 'history' and 'insights') */
  limit?: number;

  /** Load patterns from ReasoningBank before dreaming */
  loadFromReasoningBank?: boolean;

  /** Index signature for Record<string, unknown> compatibility */
  [key: string]: unknown;
}

export interface DreamCycleToolResult {
  action: string;
  success: boolean;
  dreamResult?: DreamResultSummary;
  insights?: InsightSummary[];
  applyResult?: ApplyInsightResult;
  history?: DreamHistorySummary[];
  status?: DreamStatusResult;
  error?: string;
  /** #1581: `DREAM_EXECUTION_DISABLED` when operator policy refused the dream (same code the CLI prints). */
  code?: string;
}

export interface DreamResultSummary {
  cycleId: string;
  status: string;
  durationMs: number;
  conceptsProcessed: number;
  associationsFound: number;
  insightsGenerated: number;
  activationStats: {
    totalIterations: number;
    peakActivation: number;
    nodesActivated: number;
  };
  patternsCreated: number;
  /** #1060: how long the dream's single commit transaction held the write lock, in ms */
  commitDurationMs?: number;
  /**
   * #1239: dream retention after the commit. enabled=false (the default,
   * AQE_DREAM_RETENTION) means nothing was deleted and `steps` say what would be.
   */
  retention?: { enabled: boolean; steps: string[] };
}

export interface InsightSummary {
  id: string;
  type: string;
  description: string;
  noveltyScore: number;
  confidenceScore: number;
  actionable: boolean;
  applied: boolean;
  suggestedAction?: string;
  createdAt: string;
}

export interface ApplyInsightResult {
  insightId: string;
  success: boolean;
  patternId?: string;
  error?: string;
}

export interface DreamHistorySummary {
  id: string;
  startTime: string;
  endTime?: string;
  durationMs?: number;
  status: string;
  conceptsProcessed: number;
  associationsFound: number;
  insightsGenerated: number;
}

export interface DreamStatusResult {
  isDreaming: boolean;
  currentCycle?: DreamHistorySummary;
  totalCycles: number;
  totalInsights: number;
  pendingInsights: number;
  lastDreamTime?: string;
}

// ============================================================================
// Schema
// ============================================================================

const DREAM_CYCLE_SCHEMA: MCPToolSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['dream', 'insights', 'apply', 'history', 'status'],
      description: 'Action to perform: dream (run cycle), insights (view pending), apply (create pattern), history (view past), status (current state)',
    },
    durationMs: {
      type: 'number',
      description: 'Duration of dream cycle in milliseconds (default: 30000, max: 60000)',
      default: 30000,
    },
    minPatterns: {
      type: 'number',
      description: 'Minimum patterns required to start dreaming (default: 10)',
      default: 10,
    },
    insightId: {
      type: 'string',
      description: 'Insight ID to apply (required for apply action)',
    },
    limit: {
      type: 'number',
      description: 'Maximum results to return (default: 20)',
      default: 20,
    },
    loadFromReasoningBank: {
      type: 'boolean',
      description: 'Load patterns from ReasoningBank before dreaming (default: true)',
      default: true,
    },
  },
  required: ['action'],
};

// ============================================================================
// Tool Implementation
// ============================================================================

export class DreamCycleTool extends MCPToolBase<DreamCycleParams, DreamCycleToolResult> {
  readonly config: MCPToolConfig = {
    name: 'qe/learning/dream',
    description: 'Trigger dream cycles for pattern discovery. Dreams find novel associations between patterns through spreading activation, generating actionable insights.',
    domain: 'learning-optimization',
    schema: DREAM_CYCLE_SCHEMA,
    streaming: false,
    timeout: 120000, // 2 minutes max (dream cycle + overhead)
  };

  private engine: DreamEngine | null = null;
  /** #1060: the one in-flight engine creation, so concurrent calls share it. */
  private enginePending: Promise<DreamEngine> | null = null;

  /**
   * Get or create the DreamEngine instance.
   *
   * #1060: one engine for the tool's lifetime. Duration and the minimum
   * concept count are passed per call to dream(), so a call with different
   * values no longer closes and recreates the engine (which interrupted a
   * dream still running on it).
   */
  private async getEngine(): Promise<DreamEngine> {
    if (this.engine) return this.engine;
    if (!this.enginePending) {
      const create = async (): Promise<DreamEngine> => {
        const engine = createDreamEngine();
        await engine.initialize();
        // A reset while initializing dropped this engine; don't resurrect it.
        if (this.enginePending === pending) this.engine = engine;
        else engine.close().catch(() => {});
        return engine;
      };
      const pending: Promise<DreamEngine> = create();
      this.enginePending = pending;
      const settle = (): void => { if (this.enginePending === pending) this.enginePending = null; };
      pending.then(settle, settle);
    }
    return this.enginePending;
  }

  /**
   * Load patterns from ReasoningBank into the DreamEngine
   *
   * Uses empty string query which triggers the "no query" path in PatternStore,
   * returning all patterns sorted by quality score. The '*' wildcard was broken
   * because it's treated as a literal string match, not a glob pattern.
   */
  private async loadPatternsFromReasoningBank(engine: DreamEngine): Promise<number> {
    try {
      // Get shared memory backend for ReasoningBank
      const memoryBackend = await getSharedMemoryBackend();
      const reasoningBank = createQEReasoningBank(memoryBackend);
      await reasoningBank.initialize();

      // Wire RVF dual-writer (optional, best-effort)
      try {
        const { getSharedRvfDualWriter } = await import('../../../integrations/ruvector/shared-rvf-dual-writer.js');
        const dualWriter = await getSharedRvfDualWriter();
        if (dualWriter) reasoningBank.setRvfDualWriter(dualWriter);
      } catch (e) {
        if (process.env.DEBUG) this.logger.info('RVF wiring skipped', { error: String(e) });
      }

      // Use empty string to get ALL patterns (not '*' which is literal match)
      // Empty query triggers quality-score-based return of all patterns
      const patternsResult = await reasoningBank.searchPatterns('', {
        limit: 100,
        minConfidence: 0.3,
      });

      if (!patternsResult.success || !patternsResult.value.length) {
        this.logger.info('No patterns found in ReasoningBank to load');
        return 0;
      }

      // Convert search results to PatternImportData format
      const importPatterns = patternsResult.value.map((result) => ({
        id: result.pattern.id,
        name: result.pattern.name,
        description: result.pattern.description || `${result.pattern.patternType} pattern`,
        domain: result.pattern.qeDomain || 'learning-optimization',
        patternType: result.pattern.patternType,
        confidence: result.pattern.confidence,
        // A real 0% stays 0%; a pattern never used has no rate (#1142 review).
        successRate: result.pattern.usageCount > 0 ? result.pattern.successRate : undefined,
      }));

      const loaded = await engine.loadPatternsAsConcepts(importPatterns);
      this.logger.info(`Loaded ${loaded} patterns as concepts from ReasoningBank`);
      return loaded;
    } catch (error) {
      this.logger.warn('Failed to load patterns from ReasoningBank', { error: String(error) });
      return 0;
    }
  }

  /**
   * Execute the tool
   */
  async execute(params: DreamCycleParams, context: MCPToolContext): Promise<ToolResult<DreamCycleToolResult>> {
    const { action } = params;

    try {
      switch (action) {
        // #1581/#1587: every case is awaited, so a rejection from any action
        // reaches the catch below and fails with { action, error } (and the
        // policy code), not the bridge's generic error.
        case 'dream':
          return await this.runDreamCycle(params, context);

        case 'insights':
          return await this.getPendingInsights(params, context);

        case 'apply':
          return await this.applyInsight(params, context);

        case 'history':
          return await this.getDreamHistory(params, context);

        case 'status':
          return await this.getDreamStatus(params, context);

        default:
          return {
            success: false,
            error: `Unknown action: ${action}`,
            data: { action, success: false, error: `Unknown action: ${action}` },
          };
      }
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      const code = error instanceof DreamExecutionDisabledError ? error.code : undefined;
      return {
        success: false,
        error: errorMessage,
        data: { action, success: false, error: errorMessage, ...(code ? { code } : {}) },
      };
    }
  }

  /**
   * Run a dream cycle
   */
  private async runDreamCycle(
    params: DreamCycleParams,
    context: MCPToolContext
  ): Promise<ToolResult<DreamCycleToolResult>> {
    const durationMs = Math.min(params.durationMs || 30000, 60000);
    const minPatterns = params.minPatterns || 10;
    const loadFromRB = params.loadFromReasoningBank !== false;

    // #1581: AQE_DREAM_EXECUTION=disabled refuses before the engine opens the
    // database or loads concepts, so nothing is written.
    assertDreamExecutionAllowed();

    this.logger.info(`Starting dream cycle (${durationMs}ms, min: ${minPatterns} patterns)`);

    const engine = await this.getEngine();
    // #1060: a concurrent dream is refused with a clear error, not queued.
    const running = engine.getCurrentCycle();
    if (running) {
      throw new DreamAlreadyRunningError(running.id);
    }

    // Load patterns from ReasoningBank if requested
    if (loadFromRB) {
      const loaded = await this.loadPatternsFromReasoningBank(engine);
      this.logger.info(`Loaded ${loaded} patterns from ReasoningBank`);
    }

    // Run the dream cycle
    const result: DreamCycleResult = await engine.dream(durationMs, { minConceptsRequired: minPatterns });

    const dreamResult: DreamResultSummary = {
      cycleId: result.cycle.id,
      status: result.cycle.status,
      durationMs: result.cycle.durationMs || 0,
      conceptsProcessed: result.cycle.conceptsProcessed,
      associationsFound: result.cycle.associationsFound,
      insightsGenerated: result.cycle.insightsGenerated,
      activationStats: result.activationStats,
      patternsCreated: result.patternsCreated,
      commitDurationMs: result.commitDurationMs,
      retention: result.retention
        ? { enabled: result.retention.enabled, steps: describeDreamRetention(result.retention) }
        : undefined,
    };

    const insights: InsightSummary[] = result.insights.map((i: DreamInsight) => ({
      id: i.id,
      type: i.type,
      description: i.description,
      noveltyScore: i.noveltyScore,
      confidenceScore: i.confidenceScore,
      actionable: i.actionable,
      applied: i.applied || false,
      suggestedAction: i.suggestedAction,
      createdAt: i.createdAt?.toISOString() || new Date().toISOString(),
    }));

    this.logger.info(
      `Dream cycle complete: ${result.cycle.insightsGenerated} insights, ` +
        `${result.cycle.associationsFound} associations found`
    );

    return {
      success: true,
      data: {
        action: 'dream',
        success: true,
        dreamResult,
        insights,
      },
    };
  }

  /**
   * Get pending insights
   */
  private async getPendingInsights(
    params: DreamCycleParams,
    context: MCPToolContext
  ): Promise<ToolResult<DreamCycleToolResult>> {
    const limit = params.limit || 20;

    const engine = await this.getEngine();
    const pending = await engine.getPendingInsights(limit);

    const insights: InsightSummary[] = pending.map((i: DreamInsight) => ({
      id: i.id,
      type: i.type,
      description: i.description,
      noveltyScore: i.noveltyScore,
      confidenceScore: i.confidenceScore,
      actionable: i.actionable,
      applied: i.applied || false,
      suggestedAction: i.suggestedAction,
      createdAt: i.createdAt?.toISOString() || new Date().toISOString(),
    }));

    return {
      success: true,
      data: {
        action: 'insights',
        success: true,
        insights,
      },
    };
  }

  /**
   * Apply an insight to create a REAL pattern in QEReasoningBank.
   *
   * DreamEngine.applyInsight() is the single implementation (shared with the
   * scheduler's autoApplyInsights) — it creates the real pattern, wires the
   * RVF dual-writer, and updates dream_insights.pattern_id to point at the
   * real row. This handler is a thin wrapper around it.
   */
  private async applyInsight(
    params: DreamCycleParams,
    context: MCPToolContext
  ): Promise<ToolResult<DreamCycleToolResult>> {
    if (!params.insightId) {
      return {
        success: false,
        error: 'insightId is required for apply action',
        data: {
          action: 'apply',
          success: false,
          error: 'insightId is required for apply action',
        },
      };
    }

    try {
      const engine = await this.getEngine();
      const applyResult = await engine.applyInsight(params.insightId);

      if (!applyResult.success) {
        return {
          success: false,
          error: applyResult.error,
          data: {
            action: 'apply',
            success: false,
            error: applyResult.error,
          },
        };
      }

      this.logger.info(
        `Applied insight ${params.insightId} → REAL pattern ${applyResult.patternId} in ReasoningBank`
      );

      return {
        success: true,
        data: {
          action: 'apply',
          success: true,
          applyResult: { insightId: params.insightId, ...applyResult },
        },
      };
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      return {
        success: false,
        error: errorMessage,
        data: {
          action: 'apply',
          success: false,
          error: errorMessage,
        },
      };
    }
  }

  /**
   * Get dream cycle history
   */
  private async getDreamHistory(
    params: DreamCycleParams,
    context: MCPToolContext
  ): Promise<ToolResult<DreamCycleToolResult>> {
    const limit = params.limit || 20;

    const engine = await this.getEngine();
    const cycles = await engine.getDreamHistory(limit);

    const history: DreamHistorySummary[] = cycles.map((c: DreamCycle) => ({
      id: c.id,
      startTime: c.startTime.toISOString(),
      endTime: c.endTime?.toISOString(),
      durationMs: c.durationMs,
      status: c.status,
      conceptsProcessed: c.conceptsProcessed,
      associationsFound: c.associationsFound,
      insightsGenerated: c.insightsGenerated,
    }));

    return {
      success: true,
      data: {
        action: 'history',
        success: true,
        history,
      },
    };
  }

  /**
   * Get dream status
   */
  private async getDreamStatus(
    params: DreamCycleParams,
    context: MCPToolContext
  ): Promise<ToolResult<DreamCycleToolResult>> {
    const engine = await this.getEngine();

    const isDreaming = engine.isDreaming();
    const currentCycle = engine.getCurrentCycle();
    const history = await engine.getDreamHistory(100);
    const pending = await engine.getPendingInsights(100);

    const totalInsights = history.reduce((sum, c) => sum + c.insightsGenerated, 0);
    const lastCycle = history[0];

    const status: DreamStatusResult = {
      isDreaming,
      currentCycle: currentCycle
        ? {
            id: currentCycle.id,
            startTime: currentCycle.startTime.toISOString(),
            endTime: currentCycle.endTime?.toISOString(),
            durationMs: currentCycle.durationMs,
            status: currentCycle.status,
            conceptsProcessed: currentCycle.conceptsProcessed,
            associationsFound: currentCycle.associationsFound,
            insightsGenerated: currentCycle.insightsGenerated,
          }
        : undefined,
      totalCycles: history.length,
      totalInsights,
      pendingInsights: pending.length,
      lastDreamTime: lastCycle?.startTime.toISOString(),
    };

    return {
      success: true,
      data: {
        action: 'status',
        success: true,
        status,
      },
    };
  }

  /**
   * Reset instance cache (for fleet dispose)
   */
  override resetInstanceCache(): void {
    this.enginePending = null;
    if (this.engine) {
      this.engine.close().catch(console.error);
      this.engine = null;
    }
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createDreamCycleTool(): DreamCycleTool {
  return new DreamCycleTool();
}
