/**
 * #1598: `return this.asyncMethod()` inside `try { } catch` without `await`
 * lets a rejection leave the function without passing through its catch, so
 * callers got a thrown error instead of the function's own error shape.
 * Each case makes the inner async step reject and checks the catch ran.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GOAPStatusTool } from '../../../../src/mcp/tools/planning/goap-status.js';
import { PatternMatcherService } from '../../../../src/domains/test-generation/services/pattern-matcher.js';
import { VitestPhaseExecutor } from '../../../../src/test-scheduling/executors/vitest-executor.js';
import { KnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph.js';
import { CodeIntelligenceIndexProtocol } from '../../../../src/coordination/protocols/code-intelligence-index.js';
import { QCSDRefinementPlugin } from '../../../../src/domains/requirements-validation/qcsd-refinement-plugin.js';
import type { MemoryBackend } from '../../../../src/kernel/interfaces.js';
import type { TestPhase } from '../../../../src/test-scheduling/interfaces.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#1598 goap_status returns its error shape when a status query rejects', () => {
  it.each([
    ['world', 'getWorldState'],
    ['goals', 'getGoals'],
    ['actions', 'getActions'],
    ['plans', 'getPlans'],
    ['execution', 'getExecutionStatus'],
  ] as const)('type=%s (%s rejects)', async (type, method) => {
    vi.spyOn(GOAPStatusTool.prototype as unknown as Record<string, () => Promise<unknown>>, method)
      .mockRejectedValue(new Error(`boom from ${method}`));
    const tool = new GOAPStatusTool();

    const result = await tool.execute({ type } as never, {} as never);

    expect(result).toEqual({ success: false, error: `boom from ${method}` });
  });
});

describe('#1598 PatternMatcherService.matchTestablePatterns returns err() when matching rejects', () => {
  it('wraps a rejection from matchTestablePatternsFromCode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1598-'));
    const file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'export const a = 1;\n');
    try {
      const svc = new PatternMatcherService({} as MemoryBackend, { embedder: {} as never });
      vi.spyOn(svc, 'matchTestablePatternsFromCode').mockRejectedValue(new Error('parse failed'));

      const result = await svc.matchTestablePatterns(file);

      expect(result.success).toBe(false);
      expect((result as { error: Error }).error.message).toBe('parse failed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#1598 VitestPhaseExecutor.execute returns an error result when parsing rejects', () => {
  it('turns a parseResult rejection into a failed PhaseResult', async () => {
    const exec = new VitestPhaseExecutor();
    const internals = exec as unknown as Record<string, (...a: unknown[]) => unknown>;
    vi.spyOn(internals, 'runVitest' as never).mockResolvedValue({} as never);
    vi.spyOn(internals, 'parseResult' as never).mockRejectedValue(new Error('bad json') as never);
    const phase = { id: 'unit', name: 'Unit', testTypes: [], testPatterns: [], thresholds: {} } as unknown as TestPhase;

    const result = await exec.execute(phase, ['a.test.ts']);

    expect(result).toMatchObject({ phaseId: 'unit', success: false, error: 'bad json' });
  });
});

describe('#1598 KnowledgeGraphService.query returns err() when the query rejects', () => {
  it.each([
    ['cypher', 'executeCypherQuery'],
    ['natural-language', 'executeNaturalLanguageQuery'],
  ] as const)('type=%s (%s rejects)', async (type, method) => {
    const kg = new KnowledgeGraphService({} as MemoryBackend);
    vi.spyOn(kg as unknown as Record<string, () => Promise<unknown>>, method)
      .mockRejectedValue(new Error('db locked'));

    const result = await kg.query({ query: 'x', type } as never);

    expect(result.success).toBe(false);
    expect((result as { error: Error }).error.message).toBe('db locked');
  });
});

describe('#1598 CodeIntelligenceIndexProtocol returns err() when the domain API rejects', () => {
  const api = {
    index: () => Promise.reject(new Error('index failed')),
    analyzeImpact: () => Promise.reject(new Error('impact failed')),
    mapDependencies: () => Promise.reject(new Error('deps failed')),
  };
  const kernel = { getDomainAPI: () => api } as never;

  it.each([
    ['updateKnowledgeGraph', 'index failed'],
    ['analyzeImpact', 'impact failed'],
    ['indexDependencies', 'deps failed'],
  ] as const)('%s', async (method, message) => {
    const protocol = new CodeIntelligenceIndexProtocol(kernel);

    const result = await protocol[method](['a.ts']);

    expect(result.success).toBe(false);
    expect((result as { error: Error }).error.message).toBe(message);
  });
});

describe('#1598 QCSDRefinementPlugin stores learnings with err() when persisting rejects', () => {
  it('wraps a persistLearningPattern rejection', async () => {
    const plugin = new QCSDRefinementPlugin({} as MemoryBackend);
    const internals = plugin as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    vi.spyOn(internals, 'persistLearningPattern' as never).mockRejectedValue(new Error('set failed') as never);

    const result = await internals.storeRefinementLearnings(
      { targetId: 't1', report: { id: 'r' } },
      { input: {}, results: {} },
    ) as { success: boolean; error?: Error };

    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('set failed');
  });
});
