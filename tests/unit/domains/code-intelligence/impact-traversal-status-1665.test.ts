/**
 * #1665: impact analysis reports a failed dependency read instead of
 * returning the same success payload as an empty graph. A partial traversal
 * keeps the files it observed, lists the reads that failed, and does not claim
 * low risk. A depth cutoff is scope, not a failure.
 */

import { describe, it, expect, vi } from 'vitest';
import { ImpactAnalyzerService } from '../../../../src/domains/code-intelligence/services/impact-analyzer';
import { KnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph';
import { enhanceImpactWithHypergraph } from '../../../../src/domains/code-intelligence/coordinator-hypergraph';
import type { IKnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph';
import type { DependencyMap, ImpactAnalysis } from '../../../../src/domains/code-intelligence/interfaces';
import type { HypergraphEngine } from '../../../../src/integrations/ruvector/hypergraph-engine';
import type { MemoryBackend } from '../../../../src/kernel/interfaces';
import { ok, err, type Result } from '../../../../src/shared/types';

const CHANGED = 'src/core/changed.ts';
const OTHER = 'src/util/other.ts';
const HUB = 'src/core/hub.ts';
const CONSUMERS = Array.from({ length: 20 }, (_, i) => `src/api/consumer-${i}.ts`);

type Incoming = Record<string, string[] | Error>;

/** Graph double: `incoming` maps a file to its dependents, or to the error its read returns. */
function graph(incoming: Incoming): IKnowledgeGraphService {
  return {
    mapDependencies: vi.fn(async ({ files }): Promise<Result<DependencyMap, Error>> => {
      const entry = incoming[files[0]] ?? [];
      if (entry instanceof Error) return err(entry);
      const nodes = [files[0], ...entry].map((path) => ({ id: path, path, type: 'file' as const, inDegree: 1, outDegree: 1 }));
      return ok({ nodes, edges: [], cycles: [], metrics: { totalNodes: nodes.length, totalEdges: 0, avgDegree: 0, maxDepth: 1, cyclomaticComplexity: 1 } });
    }),
  } as unknown as IKnowledgeGraphService;
}

function recordingMemory(): MemoryBackend & { writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    set: async (_key: string, value: unknown) => void writes.push(value),
    get: async () => undefined,
    search: async () => [],
    delete: async () => true,
    has: async () => false,
  } as unknown as MemoryBackend & { writes: unknown[] };
}

async function analyze(g: IKnowledgeGraphService, changedFiles = [CHANGED], depth?: number, memory = recordingMemory()) {
  const result = await new ImpactAnalyzerService(memory, g).analyzeImpact({ changedFiles, includeTests: false, depth });
  if (!result.success) throw result.error;
  return result.value;
}

const fullGraph: Incoming = { [CHANGED]: [HUB], [HUB]: CONSUMERS };

describe('#1665 empty graph versus failed read', () => {
  it('reports a successful empty read as complete, with low risk and no warning', async () => {
    const analysis = await analyze(graph({}));

    expect(analysis.dependencyAnalysis).toMatchObject({ status: 'complete', lookups: 1, failedLookups: 0, failures: [] });
    expect(analysis.dependencyAnalysis?.observedRiskLevel).toBeUndefined();
    expect(analysis.riskLevel).toBe('low');
    expect(analysis.recommendations).toEqual([]);
  });

  it('reports a failed root read as failed, lists the path, and does not claim low risk', async () => {
    const memory = recordingMemory();
    const analysis = await analyze(graph({ [CHANGED]: new Error('SQLITE_BUSY: database\n is locked') }), [CHANGED], undefined, memory);

    expect(analysis.directImpact).toEqual([]);
    expect(analysis.dependencyAnalysis).toMatchObject({
      status: 'failed',
      lookups: 1,
      failedLookups: 1,
      failures: [{ path: CHANGED, phase: 'direct', distance: 0, error: 'SQLITE_BUSY: database is locked' }],
      observedRiskLevel: 'low',
      summary: 'failed: all 1 dependency read(s) failed; dependents are unknown',
    });
    expect(analysis.riskLevel).toBe('medium');
    expect(analysis.recommendations[0]).toMatch(/^Dependency traversal failed: 1 of 1 dependency read\(s\) failed \(src\/core\/changed\.ts\)/);
    // History keeps the distinction.
    expect(memory.writes).toHaveLength(1);
    expect((memory.writes[0] as { analysis: ImpactAnalysis }).analysis.dependencyAnalysis?.status).toBe('failed');
  });
});

describe('#1665 partial traversal', () => {
  it('keeps the other root of a changeset when one root read fails', async () => {
    const analysis = await analyze(graph({ [CHANGED]: new Error('locked'), [OTHER]: ['src/util/user.ts'] }), [CHANGED, OTHER]);

    expect(analysis.directImpact.map((f) => f.file)).toEqual(['src/util/user.ts']);
    expect(analysis.dependencyAnalysis).toMatchObject({
      status: 'partial', failedLookups: 1, failures: [{ path: CHANGED, phase: 'direct', distance: 0 }],
    });
    expect(analysis.riskLevel).toBe('medium');
  });

  it('keeps the direct dependent and records the frontier when a transitive read fails', async () => {
    const complete = await analyze(graph(fullGraph));
    const failedFrontier = await analyze(graph({ [CHANGED]: [HUB], [HUB]: new Error('read failed') }));

    expect(complete.transitiveImpact).toHaveLength(20);
    expect(complete.riskLevel).toBe('high');
    expect(complete.dependencyAnalysis?.status).toBe('complete');

    expect(failedFrontier.directImpact.map((f) => f.file)).toEqual([HUB]);
    expect(failedFrontier.transitiveImpact).toEqual([]);
    expect(failedFrontier.dependencyAnalysis).toMatchObject({
      status: 'partial',
      lookups: 2,
      failures: [{ path: HUB, phase: 'transitive', distance: 1, error: 'read failed' }],
      observedRiskLevel: 'low',
    });
    expect(failedFrontier.riskLevel).toBe('medium');
    expect(failedFrontier.recommendations[0]).toMatch(/^Dependency traversal was incomplete: 1 of 2 .*\(observed: low\) are provisional/);
  });

  it('never lowers a risk above medium', async () => {
    const analysis = await analyze(graph({ ...fullGraph, [CONSUMERS[0]]: new Error('read failed') }));

    expect(analysis.dependencyAnalysis?.status).toBe('partial');
    expect(analysis.dependencyAnalysis?.observedRiskLevel).toBe('high');
    expect(analysis.riskLevel).toBe('high');
  });

  it('bounds the reported failures and their messages', async () => {
    const incoming: Incoming = { [CHANGED]: CONSUMERS };
    for (const consumer of CONSUMERS) incoming[consumer] = new Error('x'.repeat(1000));
    const analysis = await analyze(graph(incoming));

    expect(analysis.dependencyAnalysis?.failedLookups).toBe(20);
    expect(analysis.dependencyAnalysis?.failures).toHaveLength(10);
    expect(analysis.dependencyAnalysis?.failures[0].error).toHaveLength(200);
    expect(analysis.recommendations[0]).toContain(', ...)');
  });

  it('records a thrown read like an error result', async () => {
    const g = graph({});
    vi.mocked(g.mapDependencies).mockRejectedValueOnce(new Error('boom'));
    const analysis = await analyze(g);

    expect(analysis.dependencyAnalysis?.failures).toEqual([{ path: CHANGED, phase: 'direct', distance: 0, error: 'boom' }]);
  });

  it('re-reads on a repeat lookup instead of keeping the earlier failure', async () => {
    const g = graph(fullGraph);
    vi.mocked(g.mapDependencies).mockResolvedValueOnce(err(new Error('transient')));
    const service = new ImpactAnalyzerService(recordingMemory(), g);

    const first = await service.analyzeImpact({ changedFiles: [CHANGED] , includeTests: false });
    const second = await service.analyzeImpact({ changedFiles: [CHANGED], includeTests: false });

    expect(first.success && first.value.dependencyAnalysis?.status).toBe('failed');
    expect(second.success && second.value.dependencyAnalysis?.status).toBe('complete');
    expect(second.success && second.value.transitiveImpact).toHaveLength(20);
  });
});

describe('#1665 records stored before the status existed', () => {
  it('gives no traversal verdict for an analysis without dependencyAnalysis', async () => {
    const { dependencyAnalysis: _omitted, ...older } = await analyze(graph({}));
    const service = new ImpactAnalyzerService(recordingMemory(), graph({}));

    expect(service.getRecommendations(older).some((r) => r.startsWith('Dependency traversal'))).toBe(false);
    expect(service.calculateRiskLevel(older)).toBe('low');
  });
});

describe('#1665 depth cutoff is scope', () => {
  it.each([
    [1, 0, 1],
    [2, 20, 20],
    [5, 20, 0],
  ])('depth %i: %i transitive files, %i not expanded, no failure', async (depth, transitive, limited) => {
    const analysis = await analyze(graph(fullGraph), [CHANGED], depth);

    expect(analysis.transitiveImpact).toHaveLength(transitive);
    expect(analysis.dependencyAnalysis).toMatchObject({
      status: 'complete', failedLookups: 0, maxDepth: depth, depthLimitedFiles: limited,
    });
    expect(analysis.recommendations.some((r) => r.startsWith('Dependency traversal'))).toBe(false);
  });
});

describe('#1665 hypergraph enrichment keeps the traversal status', () => {
  it('adds candidates and leaves the failed read visible', async () => {
    const base = await analyze(graph({ [CHANGED]: new Error('locked') }));
    const hypergraph = {
      findImpactedTests: vi.fn().mockResolvedValue([{ name: 't', filePath: 'src/core/changed.test.ts' }]),
    } as unknown as HypergraphEngine;

    const enhanced = await enhanceImpactWithHypergraph(hypergraph, { changedFiles: [CHANGED] }, base);

    expect(enhanced.impactedTests).toEqual(['src/core/changed.test.ts']);
    expect(enhanced.dependencyAnalysis).toEqual(base.dependencyAnalysis);
    expect(enhanced.riskLevel).toBe('medium');
  });
});

describe('#1665 real knowledge graph read failure', () => {
  function kgMemory(failReads: boolean): MemoryBackend {
    return {
      set: async () => undefined,
      get: async () => undefined,
      search: failReads ? async () => { throw new Error('storage unavailable'); } : async () => [],
      delete: async () => true,
      has: async () => false,
    } as unknown as MemoryBackend;
  }

  it('tells an empty index from a failed storage read', async () => {
    const empty = await analyze(new KnowledgeGraphService(kgMemory(false)));
    const failed = await analyze(new KnowledgeGraphService(kgMemory(true)));

    expect(empty.dependencyAnalysis?.status).toBe('complete');
    expect(empty.riskLevel).toBe('low');
    expect(failed.dependencyAnalysis).toMatchObject({
      status: 'failed', failures: [{ path: CHANGED, error: 'storage unavailable' }],
    });
    expect(failed.riskLevel).toBe('medium');
  });
});
