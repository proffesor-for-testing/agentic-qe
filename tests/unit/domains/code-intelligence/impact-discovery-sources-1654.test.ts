/**
 * #1654: the test discovery status names where candidates came from.
 *
 * `aqe code impact` does not request static discovery by default, but the
 * hypergraph can still add candidates. The status stays `skipped` (static
 * discovery did not run) and `sources`/`summary` say the candidates are
 * hypergraph-only. Metadata only: candidates and risk are unchanged.
 */

import { describe, it, expect, vi } from 'vitest';
import { enhanceImpactWithHypergraph } from '../../../../src/domains/code-intelligence/coordinator-hypergraph';
import {
  describeTestDiscovery,
  withDiscoverySources,
} from '../../../../src/domains/code-intelligence/services/impact-test-discovery';
import type { ImpactAnalysis, TestDiscoveryStatus } from '../../../../src/domains/code-intelligence/interfaces';
import type { HypergraphEngine } from '../../../../src/integrations/ruvector/hypergraph-engine';

const CHANGED = 'src/math.js';
const HYPERGRAPH_TEST = 'src/math.test.js';
const NAME_TEST = 'tests/math.spec.js';

function hypergraphReturning(paths: string[]): HypergraphEngine {
  return {
    findImpactedTests: vi.fn().mockResolvedValue(paths.map((filePath) => ({ name: 'math', filePath }))),
  } as unknown as HypergraphEngine;
}

function baseAnalysis(testDiscovery: TestDiscoveryStatus, impactedTests: string[] = []): ImpactAnalysis {
  return {
    directImpact: [{ file: 'src/calc.js', reason: 'imports', distance: 1, riskScore: 0.4 }],
    transitiveImpact: [],
    impactedTests,
    riskLevel: 'medium',
    recommendations: ['Test coverage of the change is unknown'],
    testCandidates: impactedTests.map((path) => ({ path, reasons: ['name_candidate'] })),
    testDiscovery,
    coverage: { status: 'unknown', reason: 'no execution evidence' },
  };
}

describe('#1654 describeTestDiscovery', () => {
  it.each([
    ['skipped', [], 'skipped (static discovery not requested)'],
    ['skipped', ['hypergraph'], 'static discovery skipped; hypergraph candidates only'],
    ['complete', ['static'], 'complete (static discovery)'],
    ['complete', ['static', 'hypergraph'], 'complete (static discovery and hypergraph)'],
    ['partial', ['static'], 'partial (some static lookups failed)'],
    ['partial', ['static', 'hypergraph'], 'partial (some static lookups failed; hypergraph candidates added)'],
    ['failed', ['static'], 'failed (no static lookup succeeded)'],
    ['failed', ['static', 'hypergraph'], 'static discovery failed; hypergraph candidates only'],
  ] as const)('describes %s with sources %j', (status, sources, expected) => {
    expect(describeTestDiscovery(status, sources)).toBe(expected);
  });

  it('keeps the status, count and errors and de-duplicates sources', () => {
    const status: TestDiscoveryStatus = { status: 'partial', candidateCount: 2, errors: ['lookup failed'] };

    expect(withDiscoverySources(status, ['static', 'hypergraph', 'static'])).toEqual({
      status: 'partial',
      candidateCount: 2,
      errors: ['lookup failed'],
      sources: ['static', 'hypergraph'],
      summary: 'partial (some static lookups failed; hypergraph candidates added)',
    });
  });
});

describe('#1654 hypergraph candidates with static discovery skipped', () => {
  it('reports "static discovery skipped; hypergraph candidates only" and leaves the risk alone', async () => {
    const base = baseAnalysis(withDiscoverySources({ status: 'skipped', candidateCount: 0, errors: [] }, []));

    const enhanced = await enhanceImpactWithHypergraph(hypergraphReturning([HYPERGRAPH_TEST]), { changedFiles: [CHANGED] }, base);

    expect(enhanced.impactedTests).toEqual([HYPERGRAPH_TEST]);
    expect(enhanced.testCandidates).toEqual([{ path: HYPERGRAPH_TEST, reasons: ['hypergraph_candidate'] }]);
    expect(enhanced.testDiscovery).toEqual({
      status: 'skipped',
      candidateCount: 1,
      errors: [],
      sources: ['hypergraph'],
      summary: 'static discovery skipped; hypergraph candidates only',
    });
    expect(enhanced.riskLevel).toBe(base.riskLevel);
    expect(enhanced.coverage).toEqual(base.coverage);
  });

  it('adds hypergraph after static discovery when both ran', async () => {
    const base = baseAnalysis(
      withDiscoverySources({ status: 'complete', candidateCount: 1, errors: [] }, ['static']),
      [NAME_TEST]
    );

    const enhanced = await enhanceImpactWithHypergraph(hypergraphReturning([HYPERGRAPH_TEST]), { changedFiles: [CHANGED] }, base);

    expect(enhanced.testDiscovery).toMatchObject({
      status: 'complete',
      candidateCount: 2,
      sources: ['static', 'hypergraph'],
      summary: 'complete (static discovery and hypergraph)',
    });
    expect(enhanced.riskLevel).toBe(base.riskLevel);
  });

  it('infers the static source for a status built without sources', async () => {
    const base = baseAnalysis({ status: 'complete', candidateCount: 0, errors: [] });

    const enhanced = await enhanceImpactWithHypergraph(hypergraphReturning([HYPERGRAPH_TEST]), { changedFiles: [CHANGED] }, base);

    expect(enhanced.testDiscovery?.sources).toEqual(['static', 'hypergraph']);
  });

  it('does not name the hypergraph when it proposed nothing', async () => {
    const skipped = withDiscoverySources({ status: 'skipped', candidateCount: 0, errors: [] }, []);
    const base = baseAnalysis(skipped);

    const enhanced = await enhanceImpactWithHypergraph(hypergraphReturning([]), { changedFiles: [CHANGED] }, base);

    expect(enhanced.testDiscovery).toEqual(skipped);
    expect(enhanced.riskLevel).toBe(base.riskLevel);
  });
});
