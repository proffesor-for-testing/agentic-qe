/**
 * Code Intelligence - Hypergraph Integration
 * Extracted from coordinator.ts for CQ-004 (file size reduction)
 *
 * Contains: Hypergraph initialization, untested functions, impacted tests,
 * coverage gaps, build from index, impact enhancement
 */

import { LoggerFactory } from '../../logging/index.js';
import { Result, err } from '../../shared/types';
import { toError } from '../../shared/error-utils.js';
import {
  HypergraphEngine,
  createHypergraphEngine,
  type BuildResult as HypergraphBuildResult,
  type CodeIndexResult,
} from '../../integrations/ruvector/hypergraph-engine.js';
import { type HypergraphNode } from '../../integrations/ruvector/hypergraph-schema.js';
import type { EventBus, MemoryBackend } from '../../kernel/interfaces';
import { createEvent } from '../../shared/events/domain-events';
import type { ImpactRequest, ImpactAnalysis, TestCandidate, TestDiscoveryStatus } from './interfaces';
import { withDiscoverySources } from './services/impact-test-discovery';

/**
 * Initialize V3 Hypergraph Engine for code intelligence
 */
const logger = LoggerFactory.create('code-intelligence/hypergraph');

export async function initializeHypergraph(
  hypergraphDbPath: string | undefined,
  enableGNN: boolean
): Promise<{ engine: HypergraphEngine; db: import('../../shared/sqlite-types.js').SqliteDatabase }> {
  const { openDatabase } = await import('../../shared/safe-db.js');
  const fs = await import('fs');
  const path = await import('path');
  const { findProjectRoot } = await import('../../kernel/unified-memory.js');
  const projectRoot = findProjectRoot();
  // Database-free mode (#534): an ephemeral in-memory hypergraph DB, never the
  // project's .agentic-qe/memory.db.
  const inMemory = process.env.AQE_MEMORY_BACKEND === 'memory';
  const dbPath = inMemory ? ':memory:' : (hypergraphDbPath || path.join(projectRoot, '.agentic-qe', 'memory.db'));

  if (!inMemory) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = openDatabase(dbPath);

  const engine = await createHypergraphEngine({
    db,
    maxTraversalDepth: 10,
    maxQueryResults: 1000,
    enableVectorSearch: enableGNN,
  });

  logger.info(`Hypergraph Engine initialized at ${dbPath}`);
  return { engine, db };
}

/**
 * Find untested functions using hypergraph analysis
 */
export async function findUntestedFunctions(
  hypergraph: HypergraphEngine,
  eventBus: EventBus,
  publishEvents: boolean
): Promise<Result<HypergraphNode[], Error>> {
  try {
    const untestedFunctions = await hypergraph.findUntestedFunctions();

    logger.info(
      `[CodeIntelligence] Found ${untestedFunctions.length} untested functions via hypergraph`
    );

    if (publishEvents) {
      const event = createEvent(
        'code-intelligence.UntestedFunctionsFound',
        'code-intelligence',
        {
          count: untestedFunctions.length,
          functions: untestedFunctions.slice(0, 10).map((f) => ({
            name: f.name,
            file: f.filePath,
            complexity: f.complexity,
          })),
        }
      );
      await eventBus.publish(event);
    }

    return { success: true, value: untestedFunctions };
  } catch (error) {
    const errorObj = toError(error);
    logger.error('Failed to find untested functions:');
    return err(errorObj);
  }
}

/**
 * Find impacted tests using hypergraph traversal
 */
export async function findImpactedTestsFromHypergraph(
  hypergraph: HypergraphEngine,
  changedFiles: string[],
  eventBus: EventBus,
  publishEvents: boolean
): Promise<Result<HypergraphNode[], Error>> {
  if (changedFiles.length === 0) {
    return { success: true, value: [] };
  }

  try {
    const impactedTests = await hypergraph.findImpactedTests(changedFiles);

    logger.info(
      `[CodeIntelligence] Found ${impactedTests.length} impacted tests for ` +
        `${changedFiles.length} changed files via hypergraph`
    );

    if (publishEvents) {
      const event = createEvent(
        'code-intelligence.ImpactedTestsFound',
        'code-intelligence',
        {
          changedFiles,
          testCount: impactedTests.length,
          tests: impactedTests.slice(0, 10).map((t) => ({
            name: t.name,
            file: t.filePath,
          })),
        }
      );
      await eventBus.publish(event);
    }

    return { success: true, value: impactedTests };
  } catch (error) {
    const errorObj = toError(error);
    logger.error('Failed to find impacted tests:');
    return err(errorObj);
  }
}

/**
 * Find coverage gaps using hypergraph analysis
 */
export async function findCoverageGapsFromHypergraph(
  hypergraph: HypergraphEngine,
  maxCoverage: number,
  eventBus: EventBus,
  publishEvents: boolean
): Promise<Result<HypergraphNode[], Error>> {
  try {
    const coverageGaps = await hypergraph.findCoverageGaps(maxCoverage);

    logger.info(
      `[CodeIntelligence] Found ${coverageGaps.length} coverage gaps ` +
        `(functions with <=${maxCoverage}% coverage) via hypergraph`
    );

    if (publishEvents) {
      const event = createEvent(
        'code-intelligence.CoverageGapsFound',
        'code-intelligence',
        {
          maxCoverage,
          gapCount: coverageGaps.length,
          gaps: coverageGaps.slice(0, 10).map((g) => ({
            name: g.name,
            file: g.filePath,
            coverage: g.coverage,
            complexity: g.complexity,
          })),
        }
      );
      await eventBus.publish(event);
    }

    return { success: true, value: coverageGaps };
  } catch (error) {
    const errorObj = toError(error);
    logger.error('Failed to find coverage gaps:');
    return err(errorObj);
  }
}

/**
 * Build hypergraph from code index result
 */
export async function buildHypergraphFromIndex(
  hypergraph: HypergraphEngine,
  indexResult: CodeIndexResult,
  memory: MemoryBackend,
  eventBus: EventBus,
  publishEvents: boolean
): Promise<Result<HypergraphBuildResult, Error>> {
  try {
    logger.info(
      `[CodeIntelligence] Building hypergraph from ${indexResult.files.length} indexed files`
    );

    const buildResult = await hypergraph.buildFromIndexResult(indexResult);

    logger.info(
      `[CodeIntelligence] Hypergraph built: ` +
        `${buildResult.nodesCreated} nodes created, ` +
        `${buildResult.nodesUpdated} nodes updated, ` +
        `${buildResult.edgesCreated} edges created ` +
        `(${buildResult.durationMs}ms)`
    );

    await memory.set(
      `hypergraph:build:latest`,
      {
        timestamp: new Date().toISOString(),
        ...buildResult,
      },
      { namespace: 'code-intelligence', persist: true }
    );

    if (publishEvents) {
      const event = createEvent(
        'code-intelligence.HypergraphBuilt',
        'code-intelligence',
        {
          nodesCreated: buildResult.nodesCreated,
          nodesUpdated: buildResult.nodesUpdated,
          edgesCreated: buildResult.edgesCreated,
          durationMs: buildResult.durationMs,
          errorCount: buildResult.errors.length,
        }
      );
      await eventBus.publish(event);
    }

    return { success: true, value: buildResult };
  } catch (error) {
    const errorObj = toError(error);
    logger.error('Failed to build hypergraph:');
    return err(errorObj);
  }
}

/**
 * Enhanced impact analysis using hypergraph
 */
export async function enhanceImpactWithHypergraph(
  hypergraph: HypergraphEngine,
  request: ImpactRequest,
  baseAnalysis: ImpactAnalysis
): Promise<ImpactAnalysis> {
  try {
    const hypergraphTests = await hypergraph.findImpactedTests(request.changedFiles);

    const hypergraphPaths = hypergraphTests.map((t) => t.filePath || t.name);
    const allTests = new Set([...baseAnalysis.impactedTests, ...hypergraphPaths]);

    let newRiskLevel = baseAnalysis.riskLevel;
    if (hypergraphTests.length > baseAnalysis.impactedTests.length) {
      const totalImpact =
        baseAnalysis.directImpact.length + baseAnalysis.transitiveImpact.length;
      if (totalImpact > 10 && allTests.size > 20) {
        newRiskLevel = 'critical';
      } else if (totalImpact > 5 && allTests.size > 10) {
        newRiskLevel = 'high';
      }
    }

    const newRecommendations = [...baseAnalysis.recommendations];
    if (hypergraphTests.length > 0) {
      newRecommendations.push(
        `Hypergraph analysis found ${hypergraphTests.length} additional test(s) to run`
      );
    }

    const testCandidates = baseAnalysis.testCandidates
      ? mergeHypergraphCandidates(baseAnalysis.testCandidates, hypergraphPaths)
      : undefined;

    return {
      ...baseAnalysis,
      impactedTests: Array.from(allTests),
      riskLevel: newRiskLevel,
      recommendations: newRecommendations,
      ...(testCandidates ? { testCandidates } : {}),
      ...(baseAnalysis.testDiscovery
        ? { testDiscovery: hypergraphDiscoveryStatus(baseAnalysis.testDiscovery, allTests.size, hypergraphPaths.length > 0) }
        : {}),
    };
  } catch (error) {
    logger.error('Failed to enhance impact with hypergraph:', error instanceof Error ? error : undefined);
    return baseAnalysis;
  }
}

/**
 * Count the merged candidates and, when the hypergraph proposed any, name it
 * as a source (#1654) so a skipped static discovery reads as "hypergraph
 * candidates only" instead of "skipped". The status itself is unchanged.
 */
function hypergraphDiscoveryStatus(
  base: TestDiscoveryStatus,
  candidateCount: number,
  hypergraphProposed: boolean
): TestDiscoveryStatus {
  const counted = { ...base, candidateCount };
  if (!hypergraphProposed) return counted;
  const sources = base.sources ?? (base.status === 'skipped' ? [] : ['static' as const]);
  return withDiscoverySources(counted, [...sources, 'hypergraph']);
}

/**
 * Add hypergraph-linked tests to the candidate list, keeping one entry per path
 * with every reason that proposed it (#1630).
 */
function mergeHypergraphCandidates(
  candidates: TestCandidate[],
  hypergraphPaths: string[]
): TestCandidate[] {
  const merged = new Map(candidates.map((c) => [c.path, { path: c.path, reasons: [...c.reasons] }]));
  for (const path of hypergraphPaths) {
    const existing = merged.get(path);
    if (!existing) {
      merged.set(path, { path, reasons: ['hypergraph_candidate'] });
    } else if (!existing.reasons.includes('hypergraph_candidate')) {
      existing.reasons.push('hypergraph_candidate');
    }
  }
  return Array.from(merged.values());
}
