/**
 * #1630: test discovery must not lower change-impact risk.
 *
 * Candidate tests (dependency or file-name matches) are run suggestions, not
 * evidence that the changed code runs under test. They stay visible with the
 * reasons that proposed them, and a failed lookup stays distinct from a
 * completed search that found nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ImpactAnalyzerService } from '../../../../src/domains/code-intelligence/services/impact-analyzer';
import { KnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph';
import { enhanceImpactWithHypergraph } from '../../../../src/domains/code-intelligence/coordinator-hypergraph';
import type { IKnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph';
import type { DependencyMap, ImpactAnalysis } from '../../../../src/domains/code-intelligence/interfaces';
import type { HypergraphEngine } from '../../../../src/integrations/ruvector/hypergraph-engine';
import type { MemoryBackend } from '../../../../src/kernel/interfaces';
import { ok, err, type Result } from '../../../../src/shared/types';

const CHANGED = 'src/utils/format.ts';
const CONSUMER = 'src/billing/invoice.ts';
const UNRELATED_SAME_NAME = 'tests/legacy/format.test.ts';
const IMPORTING_TEST = 'tests/unit/format.spec.ts';
const KG = 'code-intelligence:kg';

/** In-memory graph double: `incoming` maps a file to the files that import it. */
function graphDouble(incoming: Record<string, string[]>): IKnowledgeGraphService {
  return {
    index: vi.fn(),
    query: vi.fn(),
    getNode: vi.fn(),
    getEdges: vi.fn(),
    clear: vi.fn(),
    mapDependencies: vi.fn(async (request): Promise<Result<DependencyMap, Error>> => {
      const nodes: DependencyMap['nodes'] = [];
      for (const file of request.files) {
        nodes.push({ id: file, path: file, type: 'file', inDegree: (incoming[file] ?? []).length, outDegree: 0 });
        for (const dependent of incoming[file] ?? []) {
          nodes.push({ id: dependent, path: dependent, type: 'file', inDegree: 1, outDegree: 1 });
        }
      }
      return ok({
        nodes,
        edges: [],
        cycles: [],
        metrics: { totalNodes: nodes.length, totalEdges: 0, avgDegree: 0, maxDepth: 1, cyclomaticComplexity: 1 },
      });
    }),
  } as unknown as IKnowledgeGraphService;
}

/**
 * Key-value double with the persistent backend's contract: keys live inside a
 * namespace, and `search` returns keys that `get` reads with the same namespace.
 */
function kvMemory(): MemoryBackend {
  const store = new Map<string, Map<string, unknown>>();
  const ns = (namespace?: string): Map<string, unknown> => {
    const name = namespace ?? 'default';
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name)!;
  };
  return {
    initialize: async () => undefined,
    dispose: async () => undefined,
    set: async (key, value, options) => void ns(options?.namespace).set(key, value),
    get: async <T>(key: string, options?: { namespace?: string }) => ns(options?.namespace).get(key) as T | undefined,
    delete: async (key, options) => ns(options?.namespace).delete(key),
    has: async (key, options) => ns(options?.namespace).has(key),
    search: async (pattern, limit = 100, options) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const regex = new RegExp(`^${escaped}$`);
      return [...ns(options?.namespace).keys()].filter((k) => regex.test(k)).slice(0, limit);
    },
    vectorSearch: async () => [],
    storeVector: async () => undefined,
    count: async (namespace) => ns(namespace).size,
  } as MemoryBackend;
}

/** Memory double whose KG name search returns the given indexed test paths. */
async function memoryWithIndexedFiles(paths: string[]): Promise<MemoryBackend> {
  const memory = kvMemory();
  // The analyzer searches keys like `*format.test*`, so the key keeps the file name.
  for (const p of paths) {
    await memory.set(`${KG}:node:file:${p}`, { properties: { path: p } }, { namespace: KG });
  }
  return memory;
}

async function analyze(
  memory: MemoryBackend,
  graph: IKnowledgeGraphService,
  changedFiles: string[] = [CHANGED],
  includeTests = true
): Promise<ImpactAnalysis> {
  const service = new ImpactAnalyzerService(memory, graph);
  const result = await service.analyzeImpact({ changedFiles, includeTests });
  if (!result.success) throw result.error;
  return result.value;
}

describe('#1630 impact candidates do not lower risk', () => {
  it('keeps risk and the missing-test advice when an unrelated same-basename test is indexed', async () => {
    const graph = graphDouble({ [CHANGED]: [CONSUMER] });
    const without = await analyze(await memoryWithIndexedFiles([]), graph);
    const withNameHit = await analyze(await memoryWithIndexedFiles([UNRELATED_SAME_NAME]), graph);

    expect(without.riskLevel).toBe('low');
    expect(withNameHit.riskLevel).toBe(without.riskLevel);
    expect(without.recommendations).toContain('No tests found for impacted files - add test coverage');

    expect(withNameHit.impactedTests).toEqual([UNRELATED_SAME_NAME]);
    expect(withNameHit.testCandidates).toEqual([{ path: UNRELATED_SAME_NAME, reasons: ['name_candidate'] }]);
    expect(withNameHit.recommendations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Only file-name matched test candidates found/),
        `Run these 1 tests: ${UNRELATED_SAME_NAME}`,
      ])
    );
    expect(withNameHit.coverage?.status).toBe('unknown');
  });

  it('keeps risk when a test reaches the change through a static import', async () => {
    const memory = await memoryWithIndexedFiles([]);
    const without = await analyze(memory, graphDouble({ [CHANGED]: [CONSUMER] }));
    const withImporter = await analyze(memory, graphDouble({ [CHANGED]: [CONSUMER, IMPORTING_TEST] }));

    expect(withImporter.testCandidates).toContainEqual({ path: IMPORTING_TEST, reasons: ['dependency_candidate'] });
    // The importing test also shows up as a direct dependent, which can only raise the score.
    const order = ['info', 'low', 'medium', 'high', 'critical'];
    expect(order.indexOf(withImporter.riskLevel)).toBeGreaterThanOrEqual(order.indexOf(without.riskLevel));
  });

  it('keeps one entry with every reason when a test is found twice, without changing risk', async () => {
    const sharedTest = 'tests/unit/format.test.ts';
    const graph = graphDouble({ [CHANGED]: [CONSUMER] });
    const graphWithTest = graphDouble({ [CHANGED]: [CONSUMER, sharedTest] });
    const once = await analyze(await memoryWithIndexedFiles([]), graphWithTest);
    const twice = await analyze(await memoryWithIndexedFiles([sharedTest]), graphWithTest);
    const none = await analyze(await memoryWithIndexedFiles([]), graph);

    expect(twice.impactedTests).toEqual([sharedTest]);
    expect(twice.testCandidates).toEqual([{ path: sharedTest, reasons: ['dependency_candidate', 'name_candidate'] }]);
    expect(twice.riskLevel).toBe(once.riskLevel);
    const order = ['info', 'low', 'medium', 'high', 'critical'];
    expect(order.indexOf(twice.riskLevel)).toBeGreaterThanOrEqual(order.indexOf(none.riskLevel));
  });

  it('labels a changed test file as changed_test', async () => {
    const analysis = await analyze(await memoryWithIndexedFiles([]), graphDouble({}), [UNRELATED_SAME_NAME]);

    expect(analysis.testCandidates).toEqual([{ path: UNRELATED_SAME_NAME, reasons: ['changed_test'] }]);
    expect(analysis.testDiscovery).toEqual({
      status: 'complete', candidateCount: 1, errors: [], sources: ['static'], summary: 'complete (static discovery)',
    });
  });

  it('never gives candidate counts coverage credit in calculateRiskLevel', () => {
    const service = new ImpactAnalyzerService(kvMemory(), graphDouble({}));
    const base: ImpactAnalysis = {
      directImpact: [{ file: CONSUMER, reason: 'imports', distance: 1, riskScore: 0.1 }],
      transitiveImpact: [],
      impactedTests: [],
      riskLevel: 'info',
      recommendations: [],
    };

    const levels = [0, 1, 5, 50].map((n) =>
      service.calculateRiskLevel({ ...base, impactedTests: Array.from({ length: n }, (_, i) => `t${i}.test.ts`) })
    );
    expect(new Set(levels)).toEqual(new Set(['low']));
  });
});

describe('#1630 discovery status', () => {
  it('reports a completed zero-candidate search as complete', async () => {
    const analysis = await analyze(await memoryWithIndexedFiles([]), graphDouble({ [CHANGED]: [CONSUMER] }));

    expect(analysis.impactedTests).toEqual([]);
    expect(analysis.testDiscovery).toEqual({
      status: 'complete', candidateCount: 0, errors: [], sources: ['static'], summary: 'complete (static discovery)',
    });
  });

  it('reports a discovery failure as failed, not as zero candidates', async () => {
    const graph = graphDouble({ [CHANGED]: [CONSUMER] });
    const memory = await memoryWithIndexedFiles([]);
    const analyzer = new ImpactAnalyzerService(memory, graph);
    // Direct impact still works; only test discovery lookups fail.
    vi.mocked(graph.mapDependencies).mockImplementation(async (request) =>
      request.depth === 3 ? err(new Error('graph unavailable')) : ok({
        nodes: [{ id: CONSUMER, path: CONSUMER, type: 'file', inDegree: 1, outDegree: 1 }],
        edges: [], cycles: [],
        metrics: { totalNodes: 1, totalEdges: 0, avgDegree: 0, maxDepth: 1, cyclomaticComplexity: 1 },
      })
    );
    vi.spyOn(memory, 'search').mockRejectedValue(new Error('search index locked'));

    const result = await analyzer.analyzeImpact({ changedFiles: [CHANGED], includeTests: true });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.impactedTests).toEqual([]);
    expect(result.value.testDiscovery?.status).toBe('failed');
    expect(result.value.testDiscovery?.errors).toEqual([
      `dependency lookup failed for ${CHANGED}: graph unavailable`,
      `name lookup failed for ${CHANGED}: search index locked`,
    ]);
    expect(result.value.recommendations).toContain(
      'Test discovery failed - candidate tests may be missing; consider running the full test suite'
    );
    expect(result.value.recommendations).not.toContain('No tests found for impacted files - add test coverage');

    const direct = await analyzer.getImpactedTests([CHANGED]);
    expect(direct.success).toBe(false);
  });

  it('reports partial discovery when only some lookups fail and keeps the candidates found', async () => {
    const graph = graphDouble({});
    vi.mocked(graph.mapDependencies).mockResolvedValue(err(new Error('graph unavailable')));
    const analysis = await analyze(await memoryWithIndexedFiles([UNRELATED_SAME_NAME]), graph);

    expect(analysis.testDiscovery?.status).toBe('partial');
    expect(analysis.testDiscovery?.candidateCount).toBe(1);
    expect(analysis.impactedTests).toEqual([UNRELATED_SAME_NAME]);
    // #1665: the failed dependency read is reported first, then the discovery status.
    expect(analysis.dependencyAnalysis?.status).toBe('failed');
    expect(analysis.recommendations[1]).toMatch(/^Test discovery was incomplete/);
  });

  it('reports skipped discovery when tests are not requested', async () => {
    const analysis = await analyze(await memoryWithIndexedFiles([UNRELATED_SAME_NAME]), graphDouble({}), [CHANGED], false);

    expect(analysis.impactedTests).toEqual([]);
    expect(analysis.testDiscovery).toEqual({
      status: 'skipped', candidateCount: 0, errors: [], sources: [], summary: 'skipped (static discovery not requested)',
    });
  });
});

describe('#1630 hypergraph enhancement', () => {
  it('adds hypergraph tests as candidates with their own reason', async () => {
    const base = await analyze(await memoryWithIndexedFiles([UNRELATED_SAME_NAME]), graphDouble({}));
    const hypergraph = {
      findImpactedTests: vi.fn().mockResolvedValue([
        { name: 'format', filePath: UNRELATED_SAME_NAME },
        { name: 'invoice', filePath: 'tests/unit/invoice.test.ts' },
      ]),
    } as unknown as HypergraphEngine;

    const enhanced = await enhanceImpactWithHypergraph(hypergraph, { changedFiles: [CHANGED] }, base);

    expect(enhanced.testCandidates).toEqual([
      { path: UNRELATED_SAME_NAME, reasons: ['name_candidate', 'hypergraph_candidate'] },
      { path: 'tests/unit/invoice.test.ts', reasons: ['hypergraph_candidate'] },
    ]);
    expect(enhanced.testDiscovery?.candidateCount).toBe(2);
    expect(enhanced.riskLevel).toBe(base.riskLevel);
  });
});

/**
 * Pinned TypeScript fixture indexed by the real knowledge graph: an unrelated
 * same-name test, an importing test that never takes the negative branch, and
 * one that does. Static discovery cannot tell them apart, so none of them may
 * change the risk level; all stay visible as candidates.
 */
describe('#1630 real knowledge graph fixture', () => {
  const cwd = process.cwd();
  let project: string;

  const files: Record<string, string> = {
    'src/utils/format.ts':
      'export function formatAmount(value: number): string {\n' +
      '  if (value < 0) {\n    return `(${Math.abs(value).toFixed(2)})`;\n  }\n' +
      '  return value.toFixed(2);\n}\n',
    'src/billing/invoice.ts':
      "import { formatAmount } from '../utils/format';\n" +
      'export function renderInvoiceTotal(total: number): string {\n  return `Total: ${formatAmount(total)}`;\n}\n',
    'tests/legacy/format.test.ts':
      "import { it, expect } from 'vitest';\nit('pads months', () => { expect(String(3).padStart(2, '0')).toBe('03'); });\n",
    'tests/unit/format.test.ts':
      "import { it, expect } from 'vitest';\nimport { formatAmount } from '../../src/utils/format';\n" +
      "it('formats positives', () => { expect(formatAmount(2)).toBe('2.00'); });\n",
    'tests/branch/format_test.ts':
      "import { it, expect } from 'vitest';\nimport { formatAmount } from '../../src/utils/format';\n" +
      "it('wraps negatives', () => { expect(formatAmount(-2)).toBe('(2.00)'); });\n",
  };
  const TESTS = ['tests/legacy/format.test.ts', 'tests/unit/format.test.ts', 'tests/branch/format_test.ts'];

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1630-')));
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
      fs.writeFileSync(path.join(project, rel), body);
    }
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(project, { recursive: true, force: true });
  });

  async function analyzeIndexed(indexed: string[]): Promise<ImpactAnalysis> {
    const memory = kvMemory();
    const graph = new KnowledgeGraphService(memory, {
      projectRoot: project,
      enableVectorEmbeddings: false,
      enableLLMExtraction: false,
    });
    const indexResult = await graph.index({ paths: indexed.map((rel) => path.join(project, rel)) });
    expect(indexResult.success).toBe(true);
    return analyze(memory, graph, [path.join(project, CHANGED)]);
  }

  it('gives the same risk with or without the three candidate tests and lists all of them', async () => {
    const sources = ['src/utils/format.ts', 'src/billing/invoice.ts'];
    const without = await analyzeIndexed(sources);
    const withTests = await analyzeIndexed([...sources, ...TESTS]);

    expect(withTests.riskLevel).toBe(without.riskLevel);
    expect(withTests.coverage?.status).toBe('unknown');
    expect(withTests.testDiscovery?.status).toBe('complete');
    expect([...withTests.impactedTests].sort()).toEqual(TESTS.map((rel) => path.join(project, rel)).sort());
    for (const candidate of withTests.testCandidates ?? []) {
      expect(candidate.reasons.length).toBeGreaterThan(0);
    }
  });
});
