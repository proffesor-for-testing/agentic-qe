/**
 * Shared types for extracted task handlers.
 *
 * Handlers receive a TaskHandlerContext that exposes the minimal surface
 * of DomainTaskExecutor needed to register and implement handlers.
 */

import type { Result } from '../../shared/types';
import type { MemoryBackend } from '../../kernel/interfaces.js';
import type { QueenTask, TaskType } from '../queen-coordinator';

import type { CoverageAnalyzerService } from '../../domains/coverage-analysis';
import type { SecurityScannerService } from '../../domains/security-compliance';
import type { TestGeneratorService } from '../../domains/test-generation';
import type { KnowledgeGraphService } from '../../domains/code-intelligence';
import type { ICodeIntelligenceCoordinator } from '../../domains/code-intelligence/coordinator';
import type { QualityAnalyzerService } from '../../domains/quality-assessment';

/** The coordinator surface the MCP index-code handler needs (#999, #1224, #1666). */
export type ProjectMetricsCollector = Pick<ICodeIntelligenceCoordinator, 'collectProjectMetrics' | 'indexForSearch' | 'rebuildHypergraph'>;

/** Signature of a single task handler */
export type InstanceTaskHandler = (task: QueenTask) => Promise<Result<unknown, Error>>;

/**
 * Minimal interface that handler registration functions use to interact
 * with DomainTaskExecutor. This avoids a circular import on the class itself.
 */
export interface TaskHandlerContext {
  /** Register a handler for a given task type */
  registerHandler(type: TaskType, handler: InstanceTaskHandler): void;

  /** Initialized kernel memory, including canonical measured quality evidence. */
  readonly memory: MemoryBackend;

  /** Lazy service getters */
  getCoverageAnalyzer(): CoverageAnalyzerService;
  getSecurityScanner(): SecurityScannerService;
  /**
   * Async (#567): resolves the ADR-043 LLM router before constructing the
   * service. Pass `useLLM: false` to get a router-free generator (deterministic
   * templates only) for callers that set `aiEnhancement: false`.
   */
  getTestGenerator(useLLM?: boolean): Promise<TestGeneratorService>;
  getKnowledgeGraph(): KnowledgeGraphService;
  /**
   * #999 MCP-CLI parity: the code-intelligence coordinator, whose
   * collectProjectMetrics step `aqe code index` runs. Resolves to undefined when
   * the domain is unavailable. Optional so lightweight contexts can omit it.
   */
  getCodeIntelligenceCoordinator?(): Promise<ProjectMetricsCollector | undefined>;
  getQualityAnalyzer(): QualityAnalyzerService;
  /** The domain execution owner also records run evidence and lifecycle events. */
  getTestExecutionAPI?(): Promise<import('../../domains/test-execution/interfaces').ITestExecutionAPI | undefined>;

  /** Executor configuration */
  readonly config: {
    defaultLanguage: string;
    defaultFramework: string;
  };
}
