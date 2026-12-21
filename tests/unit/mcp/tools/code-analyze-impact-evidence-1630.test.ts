/**
 * #1630: the MCP impact action forwards candidate reasons, discovery status and
 * coverage status, and reports a failed analysis as failed discovery rather
 * than as a completed search with no tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CodeAnalyzeTool } from '../../../../src/mcp/tools/code-intelligence/analyze';
import type { ImpactAnalysis } from '../../../../src/domains/code-intelligence/interfaces';
import { ok, err } from '../../../../src/shared/types';

const NAME_HIT = 'tests/legacy/format.test.ts';

function toolWithAnalyzer(analyzeImpact: ReturnType<typeof vi.fn>): CodeAnalyzeTool {
  const tool = new CodeAnalyzeTool();
  // Inject the service the tool would otherwise build from the shared memory backend.
  (tool as unknown as { impactAnalyzer: unknown }).impactAnalyzer = { analyzeImpact };
  return tool;
}

describe('CodeAnalyzeTool impact evidence (#1630)', () => {
  // #1663: changed files must lie inside the project; the suite's project root
  // is a temp dir, so name the repository as the project here.
  beforeEach(() => { vi.stubEnv('AQE_PROJECT_ROOT', process.cwd()); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('forwards candidate reasons, discovery status and coverage status', async () => {
    const analysis: ImpactAnalysis = {
      directImpact: [],
      transitiveImpact: [],
      impactedTests: [NAME_HIT],
      riskLevel: 'low',
      recommendations: [`Run these 1 tests: ${NAME_HIT}`],
      testCandidates: [{ path: NAME_HIT, reasons: ['name_candidate'] }],
      testDiscovery: { status: 'complete', candidateCount: 1, errors: [] },
      coverage: { status: 'unknown', reason: 'No test execution evidence is available.' },
    };
    const tool = toolWithAnalyzer(vi.fn().mockResolvedValue(ok(analysis)));

    const result = await tool.invoke({ action: 'impact', changedFiles: ['src/utils/format.ts'] });

    expect(result.success).toBe(true);
    expect(result.data?.impactResult).toEqual({
      directImpact: [],
      transitiveImpact: [],
      impactedTests: [NAME_HIT],
      riskLevel: 'low',
      recommendations: [`Run these 1 tests: ${NAME_HIT}`],
      testCandidates: [{ path: NAME_HIT, reasons: ['name_candidate'] }],
      testDiscovery: { status: 'complete', candidateCount: 1, errors: [] },
      coverage: { status: 'unknown', reason: 'No test execution evidence is available.' },
    });
  });

  it('reports a failed analysis as failed discovery with unknown coverage', async () => {
    const tool = toolWithAnalyzer(vi.fn().mockResolvedValue(err(new Error('graph unavailable'))));

    const result = await tool.invoke({ action: 'impact', changedFiles: ['src/utils/format.ts'] });

    const impact = result.data?.impactResult;
    expect(impact?.impactedTests).toEqual([]);
    expect(impact?.testDiscovery?.status).toBe('failed');
    expect(impact?.testDiscovery?.errors[0]).toMatch(/^Impact analysis failed: graph unavailable/);
    expect(impact?.coverage?.status).toBe('unknown');
  });

  it('reports a thrown analysis error as failed discovery', async () => {
    const tool = toolWithAnalyzer(vi.fn().mockRejectedValue(new Error('boom')));

    const result = await tool.invoke({ action: 'impact', changedFiles: ['src/utils/format.ts'] });

    expect(result.data?.impactResult?.testDiscovery).toMatchObject({ status: 'failed', candidateCount: 0 });
  });
});
