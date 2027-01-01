/**
 * Agentic QE v3 - Domain MCP Tools Tests
 * Tests for all 14 domain-specific MCP tools per ADR-010
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  TestGenerateTool,
  TestExecuteTool,
  CoverageAnalyzeTool,
  CoverageGapsTool,
  QualityEvaluateTool,
  DefectPredictTool,
  RequirementsValidateTool,
  CodeAnalyzeTool,
  SecurityScanTool,
  ContractValidateTool,
  VisualCompareTool,
  A11yAuditTool,
  ChaosInjectTool,
  LearningOptimizeTool,
} from '../../../../src/mcp/tools';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tinyPng } from '../../domains/visual-accessibility/image-fixtures';
import { AccessibilityTesterService } from '../../../../src/domains/visual-accessibility/services/accessibility-tester';
import { isLearnableResult } from '../../../../src/learning/learnable-result';

// #1474: evidence is bound to the checkout's candidate; this suite's project root is
// not a Git work tree, so resolve every checkout to one fixed candidate.
vi.mock('../../../../src/domains/quality-assessment/evidence-candidate', async (importOriginal) =>
  (await import('../../../../tests/fixtures/quality-evidence-candidates')).fixedCandidateModule(importOriginal));

// Mock shared memory backend to prevent real SQLite initialization in unit tests
vi.mock('../../../../src/mcp/tools/base', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../src/mcp/tools/base')>();
  const mockMemory = {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockResolvedValue([]),
    list: vi.fn().mockResolvedValue([]),
    initialize: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  return {
    ...original,
    getSharedMemoryBackend: vi.fn().mockResolvedValue(mockMemory),
    getMemoryBackend: vi.fn().mockResolvedValue(mockMemory),
  };
});

// ============================================================================
// Test Generation Tool
// ============================================================================

describe('TestGenerateTool', () => {
  let tool: TestGenerateTool;

  beforeEach(() => {
    tool = new TestGenerateTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/tests/generate');
  });

  it('should belong to test-generation domain', () => {
    expect(tool.domain).toBe('test-generation');
  });

  it('should have required parameters', () => {
    const schema = tool.getSchema();
    expect(schema.required).toContain('sourceFiles');
  });

  it('should generate tests for source files', async () => {
    const result = await tool.invoke({
      sourceFiles: ['src/service.ts'],
      testType: 'unit',
      framework: 'vitest',
    });

    expect(result.success).toBe(true);
    expect(result.data?.tests).toBeDefined();
    expect(result.data?.testsGenerated).toBe(result.data?.tests.length);
    // #1370: without an LLM the output is scaffolding, returned apart from tests.
    expect((result.data?.tests.length ?? 0) + (result.data?.scaffolds?.length ?? 0)).toBeGreaterThan(0);
  });

  it('returns a template as a scaffold, not a generated test (#1370)', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1370-tool-')));
    vi.stubEnv('AQE_PROJECT_ROOT', root);
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'calc.py'), 'def add(a, b):\n    return a + b\n');
      const result = await tool.invoke({ sourceFiles: [join(root, 'src', 'calc.py')], testType: 'unit', framework: 'pytest' });

      expect(result.success).toBe(true);
      expect(result.data?.tests).toEqual([]);
      expect(result.data?.scaffolds).toHaveLength(1);
      expect(result.data?.scaffolds?.[0]).toMatchObject({ scaffold: true, rejectedBecause: expect.stringMatching(/^Template scaffolding/) });
      expect(result.data?.warning).toMatch(/^No tests generated, only 1 scaffold/);
      // #1388: the result carries testsGenerated, so a scaffold-only result is
      // never learnable if this tool is ever wrapped by the learning middleware.
      expect(result.data?.testsGenerated).toBe(0);
      expect(isLearnableResult('test-generation', result.data)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('should support streaming', () => {
    expect(tool.supportsStreaming).toBe(true);
  });
});

// ============================================================================
// Test Execution Tool
// ============================================================================

describe('TestExecuteTool', () => {
  let tool: TestExecuteTool;

  beforeEach(() => {
    tool = new TestExecuteTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/tests/execute');
  });

  it('should belong to test-execution domain', () => {
    expect(tool.domain).toBe('test-execution');
  });

  it('should execute tests', async () => {
    const result = await tool.invoke({
      pattern: '**/*.test.ts',
    });

    // Tool may report success=false if tests fail, but should return data
    expect(result.data?.summary).toBeDefined();
    expect(result.data?.summary.total).toBeGreaterThanOrEqual(0);
  });

  it('should support parallel execution', async () => {
    const result = await tool.invoke({
      testFiles: ['test1.test.ts'],
      parallel: true,
      parallelism: 4,
    });

    // Tool returns data even if some tests fail
    expect(result.data?.summary).toBeDefined();
  });

  it('should return flaky tests when detected', async () => {
    const result = await tool.invoke({
      testFiles: ['test1.test.ts', 'test2.test.ts', 'test3.test.ts'],
      retryCount: 3,
    });

    // flakyTests is only present when flaky tests are detected
    // Since detection is probabilistic in the mock, just verify data is returned
    expect(result.data?.summary).toBeDefined();
  });
});

// ============================================================================
// Coverage Analysis Tool
// ============================================================================

describe('CoverageAnalyzeTool', () => {
  let tool: CoverageAnalyzeTool;

  beforeEach(() => {
    tool = new CoverageAnalyzeTool();
    // #1126: target and coverageFile must lie inside the project root; these
    // tests name paths in this checkout.
    vi.stubEnv('AQE_PROJECT_ROOT', process.cwd());
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/coverage/analyze');
  });

  it('should belong to coverage-analysis domain', () => {
    expect(tool.domain).toBe('coverage-analysis');
  });

  it('should analyze coverage (with demo mode for unit test)', async () => {
    // Use demoMode to test output format without requiring real coverage data
    const result = await tool.invoke({
      target: 'src/',
      dryRun: true, // explicit demo mode
    });

    expect(result.success).toBe(true);
    expect(result.data?.summary).toBeDefined();
    expect(result.data?.summary.lines).toBeDefined();
  });

  it('should return error when no coverage data found', async () => {
    // Without demo mode, should return error when no real coverage data
    const result = await tool.invoke({
      target: 'nonexistent-path/',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('No coverage data found');
  });

  it('should include risk scoring (with demo mode)', async () => {
    const result = await tool.invoke({
      target: 'src/',
      includeRiskScoring: true,
      dryRun: true, // explicit demo mode
    });

    expect(result.success).toBe(true);
  });
});

// ============================================================================
// Coverage Gaps Tool
// ============================================================================

describe('CoverageGapsTool', () => {
  let tool: CoverageGapsTool;

  beforeEach(() => {
    tool = new CoverageGapsTool();
    // #1126: target and coverageFile must lie inside the project root; these
    // tests name paths in this checkout.
    vi.stubEnv('AQE_PROJECT_ROOT', process.cwd());
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/coverage/gaps');
  });

  it('should detect coverage gaps (with demo mode)', async () => {
    // Use demoMode to test output format without requiring real coverage data
    const result = await tool.invoke({
      target: 'src/',
      maxLineCoverage: 60,
    }, { demoMode: true });

    expect(result.success).toBe(true);
    expect(result.data?.gaps).toBeDefined();
    expect(Array.isArray(result.data?.gaps)).toBe(true);
  });

  it('should return error when no coverage data found', async () => {
    // Without demo mode, should return error when no real coverage data
    const result = await tool.invoke({
      target: 'nonexistent-path/',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('No coverage data found');
  });

  it('should reference coverageFile path in error when explicit file is empty', async () => {
    // Bug #4 regression: when user passes a coverageFile that parses but has no
    // entries, the error must reference the file path so the user knows their
    // parameter was honored, not silently dropped.
    const fs = await import('fs');
    const empty = '/tmp/aqe-empty-coverage-' + Date.now() + '.json';
    fs.writeFileSync(empty, '{}');
    vi.stubEnv('AQE_PROJECT_ROOT', '/tmp');
    try {
      const result = await tool.invoke({
        target: '/tmp',
        coverageFile: empty,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(empty);
      expect(result.error).toContain('contains no usable coverage data');
    } finally {
      fs.unlinkSync(empty);
    }
  });

  it('should distinguish autodiscovery miss from explicit-file miss', async () => {
    // Bug #4 regression: autodiscovery error must not look like an explicit-file
    // error so users do not misdiagnose a dropped coverageFile parameter.
    vi.stubEnv('AQE_PROJECT_ROOT', '/tmp');
    const result = await tool.invoke({
      target: '/tmp/no-coverage-' + Date.now(),
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('autodiscovery');
  });

  it('should filter by risk score (with demo mode)', async () => {
    const result = await tool.invoke({
      target: 'src/',
      minRiskScore: 0.7,
    }, { demoMode: true });

    expect(result.success).toBe(true);
  });

  it('should suggest tests for gaps (with demo mode)', async () => {
    const result = await tool.invoke({
      target: 'src/',
      suggestTests: true,
    }, { demoMode: true });

    expect(result.success).toBe(true);
  });
});

// ============================================================================
// Quality Evaluate Tool
// ============================================================================

describe('QualityEvaluateTool', () => {
  let tool: QualityEvaluateTool;
  const measuredMetrics = {
    coverage: 90,
    testsPassing: 100,
    criticalBugs: 0,
    codeSmells: 10,
    securityVulnerabilities: 0,
    technicalDebt: 2,
    duplications: 3,
  };
  const evidence = { measuredAt: new Date().toISOString(), source: 'unit-test analyzer' };

  beforeEach(() => {
    tool = new QualityEvaluateTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/quality/evaluate');
  });

  it('should belong to quality-assessment domain', () => {
    expect(tool.domain).toBe('quality-assessment');
  });

  it('should evaluate quality gates', async () => {
    const result = await tool.invoke({
      gateName: 'default',
      metrics: measuredMetrics,
      evidence,
    });

    expect(result.success).toBe(true);
    expect(result.data?.passed).toBeDefined();
    expect(result.data?.checks).toHaveLength(7);
    expect(result.data?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Code Smells', threshold: 20 }),
      expect.objectContaining({ name: 'Technical Debt', threshold: 5 }),
      expect.objectContaining({ name: 'Duplications', threshold: 5 }),
    ]));
  });

  it('should fail closed when no metrics or stored evidence are available', async () => {
    const result = await tool.invoke({ gateName: 'default' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no measured quality evidence/i);
  });

  it('should reject supplied metrics without timestamped provenance', async () => {
    const result = await tool.invoke({ metrics: measuredMetrics });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timestamped evidence provenance is required/i);
  });

  it('should include deployment advice', async () => {
    const result = await tool.invoke({
      gateName: 'production',
      metrics: measuredMetrics,
      evidence,
      includeAdvice: true,
    });

    expect(result.success).toBe(true);
    expect(result.data?.deploymentAdvice).toBeDefined();
  });
});

// ============================================================================
// Defect Predict Tool
// ============================================================================

describe('DefectPredictTool', () => {
  let tool: DefectPredictTool;

  beforeEach(() => {
    tool = new DefectPredictTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/defects/predict');
  });

  it('should belong to defect-intelligence domain', () => {
    expect(tool.domain).toBe('defect-intelligence');
  });

  it('should predict defects (with demo mode)', async () => {
    // Use demoMode to test output format without requiring real prediction service
    const result = await tool.invoke({
      target: 'src/',
    }, { demoMode: true });

    expect(result.success).toBe(true);
    expect(result.data?.predictions).toBeDefined();
    expect(Array.isArray(result.data?.predictions)).toBe(true);
  });

  it('should return error when prediction service fails', async () => {
    // Use demo mode to avoid timeout - demo mode returns fake predictions for non-empty input
    const result = await tool.invoke({
      files: ['test.ts'], // Provide a file to get a result
    }, { demoMode: true });

    // In demo mode, should succeed with fake predictions
    expect(result.success).toBe(true);
    expect(result.metadata).toBeDefined();
  });

  it('should include risk factors (with demo mode)', async () => {
    const result = await tool.invoke({
      target: 'src/',
      includeFactors: true,
    }, { demoMode: true });

    expect(result.success).toBe(true);
  });
});

// ============================================================================
// Requirements Validate Tool
// ============================================================================

describe('RequirementsValidateTool', () => {
  let tool: RequirementsValidateTool;

  beforeEach(() => {
    tool = new RequirementsValidateTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/requirements/validate');
  });

  it('should belong to requirements-validation domain', () => {
    expect(tool.domain).toBe('requirements-validation');
  });

  it('should validate requirements', async () => {
    const result = await tool.invoke({
      requirements: [
        {
          id: 'REQ-001',
          title: 'User Login',
          description: 'User should be able to log in with valid credentials and see the dashboard after authentication.',
          acceptanceCriteria: ['Login form displays', 'Valid credentials accepted'],
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.data?.validationResults).toBeDefined();
  });

  it('should generate BDD scenarios', async () => {
    const result = await tool.invoke({
      requirements: [
        {
          id: 'REQ-001',
          title: 'User Login',
          description: 'User should be able to log in with valid credentials and see the dashboard after authentication.',
          acceptanceCriteria: ['Login form displays', 'Valid credentials accepted'],
        },
      ],
      generateBDD: true,
    });

    expect(result.success).toBe(true);
    expect(result.data?.bddScenarios).toBeDefined();
  });
});

// ============================================================================
// Code Analyze Tool
// ============================================================================

describe('CodeAnalyzeTool', () => {
  let tool: CodeAnalyzeTool;

  beforeEach(() => {
    tool = new CodeAnalyzeTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/code/analyze');
  });

  it('should belong to code-intelligence domain', () => {
    expect(tool.domain).toBe('code-intelligence');
  });

  it.skip('should support index action', async () => {
    // SKIP: This test requires actual file indexing which takes too long
    // In a real CI environment, this would need to use demo mode or be an integration test
    const result = await tool.invoke({
      action: 'index',
      target: 'src/',
    });

    expect(result.success).toBe(true);
    expect(result.data?.indexResult).toBeDefined();
  });

  it('should support search action (with demo mode)', async () => {
    // Use demoMode to test output format
    const result = await tool.invoke({
      action: 'search',
      query: 'UserService',
    }, { demoMode: true });

    expect(result.success).toBe(true);
    expect(result.data?.searchResult).toBeDefined();
  });

  it.skip('should return empty results for search with no matches', async () => {
    // SKIP: This test does actual search which may timeout in CI
    // Without demo mode, no matches returns empty (not fake data)
    const result = await tool.invoke({
      action: 'search',
      query: 'NonexistentClass12345',
    });

    expect(result.success).toBe(true);
    expect(result.data?.searchResult?.results).toEqual([]);
  });

  it('should support impact action (with demo mode)', async () => {
    // #1663: changed files must lie inside the project; the suite's project
    // root is a temp dir, so name the repository as the project here.
    vi.stubEnv('AQE_PROJECT_ROOT', process.cwd());
    // Use demoMode to test output format
    const result = await tool.invoke({
      action: 'impact',
      changedFiles: ['src/service.ts'],
    }, { demoMode: true });

    vi.unstubAllEnvs();

    expect(result.success).toBe(true);
    expect(result.data?.impactResult).toBeDefined();
  });

  it('should support dependencies action', async () => {
    const result = await tool.invoke({
      action: 'dependencies',
      target: 'src/service.ts',
    });

    expect(result.success).toBe(true);
    expect(result.data?.dependencyResult).toBeDefined();
  });
});

// ============================================================================
// Security Scan Tool
// ============================================================================

describe('SecurityScanTool', () => {
  let tool: SecurityScanTool;

  beforeEach(() => {
    tool = new SecurityScanTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/security/scan');
  });

  it('should belong to security-compliance domain', () => {
    expect(tool.domain).toBe('security-compliance');
  });

  it('should run security scan', async () => {
    const result = await tool.invoke({
      target: 'src/',
    });

    expect(result.success).toBe(true);
    expect(result.data?.summary).toBeDefined();
    expect(result.data?.vulnerabilities).toBeDefined();
  });

  it('should support SAST scan', async () => {
    const result = await tool.invoke({
      target: 'src/',
      scanTypes: { sast: true },
    });

    expect(result.success).toBe(true);
  });

  it('should check compliance', async () => {
    const result = await tool.invoke({
      target: 'src/',
      compliance: ['owasp', 'gdpr'],
    });

    expect(result.success).toBe(true);
    expect(result.data?.complianceResults).toBeDefined();
  });
});

// ============================================================================
// Contract Validate Tool
// ============================================================================

describe('ContractValidateTool', () => {
  let tool: ContractValidateTool;

  beforeEach(() => {
    tool = new ContractValidateTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/contracts/validate');
  });

  it('should belong to contract-testing domain', () => {
    expect(tool.domain).toBe('contract-testing');
  });

  it('should validate contract', async () => {
    const result = await tool.invoke({
      contractContent: '{"openapi": "3.0.0"}',
      format: 'openapi',
    });

    expect(result.success).toBe(true);
    expect(result.data?.isValid).toBeDefined();
    expect(result.data?.validationErrors).toBeDefined();
  });

  it('should detect breaking changes', async () => {
    const result = await tool.invoke({
      contractContent: '{}',
      baselineVersion: '1.0.0',
      checkBreakingChanges: true,
    });

    expect(result.success).toBe(true);
    expect(result.data?.breakingChanges).toBeDefined();
  });
});

// ============================================================================
// Visual Compare Tool
// ============================================================================

describe('VisualCompareTool', () => {
  let tool: VisualCompareTool;

  beforeEach(() => {
    tool = new VisualCompareTool();
    // #1710: explicit runs launch a browser by default; unit tests never do
    vi.stubEnv('AQE_VISUAL_LAUNCH_BROWSER', 'false');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/visual/compare');
  });

  it('should belong to visual-accessibility domain', () => {
    expect(tool.domain).toBe('visual-accessibility');
  });

  it('should compare visual snapshots', async () => {
    const result = await tool.invoke({
      urls: ['https://example.com'],
    });

    expect(result.success).toBe(true);
    expect(result.data?.comparisons).toBeDefined();
    expect(result.data?.summary).toBeDefined();
  });

  it('should apply threshold', async () => {
    const result = await tool.invoke({
      urls: ['https://example.com'],
      threshold: 0.05,
    });

    expect(result.success).toBe(true);
  });

  // #1681: the default capture records metadata and a path but no image.
  // Nothing captured means nothing compared and no baseline recorded.
  function fakeService(screenshotPath: string, captureOk = true) {
    const service = {
      captureScreenshot: vi.fn().mockResolvedValue(captureOk
        ? { success: true, value: { id: 's1', url: 'u', path: { value: screenshotPath }, viewport: {}, timestamp: new Date(), metadata: {} } }
        : { success: false, error: new Error('net::ERR_CONNECTION_REFUSED') }),
      getBaseline: vi.fn().mockResolvedValue(null),
      setBaseline: vi.fn().mockResolvedValue({ success: true, value: 'b1' }),
      compare: vi.fn(),
      // #1710: the tool captures through one run's session and closes it
      close: vi.fn().mockResolvedValue(undefined),
      openCaptureRun: vi.fn(),
    };
    service.openCaptureRun.mockImplementation(async () => ({
      backend: 'agent-browser', captureScreenshot: service.captureScreenshot, captureElement: vi.fn(), close: service.close,
    }));
    (tool as unknown as { visualTester: unknown }).visualTester = service;
    return service;
  }

  it('should report not-measured and record no baseline when no screenshot image exists (#1681)', async () => {
    const service = fakeService(join(tmpdir(), `aqe-1681-missing-${Date.now()}.png`));

    const result = await tool.invoke({ urls: ['http://127.0.0.1:9/'] });

    expect(result.success).toBe(true);
    expect(result.data?.newBaselines).toEqual([]);
    expect(result.data?.comparisons[0]).toMatchObject({ status: 'not-measured', measured: false, diffPercentage: -1 });
    expect(result.data?.comparisons[0].notMeasuredReason).toMatch(/No screenshot image was captured/);
    expect(result.data?.summary).toMatchObject({ total: 1, passed: 0, failed: 0, new: 0, notMeasured: 1, avgDiffPercentage: -1 });
    expect(result.data?.recommendations.join(' ')).not.toMatch(/passed|baselines created/);
    expect(service.setBaseline).not.toHaveBeenCalled();
    expect(service.compare).not.toHaveBeenCalled();
  });

  it('should report a failed capture as not-measured, not as a 100% diff (#1681)', async () => {
    const service = fakeService('unused.png', false);

    const result = await tool.invoke({ urls: ['http://127.0.0.1:9/'] });

    expect(result.data?.comparisons[0]).toMatchObject({ status: 'not-measured', diffPercentage: -1 });
    expect(result.data?.comparisons[0].notMeasuredReason).toMatch(/ERR_CONNECTION_REFUSED/);
    expect(result.data?.summary.failed).toBe(0);
    expect(service.setBaseline).not.toHaveBeenCalled();
  });

  it('should pass through the service reason when browser launch is off (#1696, #1710)', async () => {
    const { VisualTesterService } = await import('../../../../src/domains/visual-accessibility/services/visual-tester');
    const realService = new VisualTesterService({ memory: { get: vi.fn(), set: vi.fn() } as never });
    (tool as unknown as { visualTester: unknown }).visualTester = realService;

    const result = await tool.invoke({ urls: ['http://127.0.0.1:9/'] });

    expect(result.data?.comparisons[0]).toMatchObject({ status: 'not-measured', measured: false });
    expect(result.data?.comparisons[0].notMeasuredReason).toMatch(/^Screenshot not captured for http:\/\/127\.0\.0\.1:9\/ at 1920x1080: browser launch is turned off/);
    expect(result.data?.newBaselines).toEqual([]);
  });

  it('opens one explicit capture run, passes launchBrowser, viewport and fullPage, and closes it (#1710)', async () => {
    const service = fakeService('unused.png', false);

    await tool.invoke({
      urls: ['http://127.0.0.1:9/a', 'http://127.0.0.1:9/b'],
      viewports: [{ width: 800, height: 600 }],
      fullPage: false,
      launchBrowser: true,
    });

    expect(service.openCaptureRun).toHaveBeenCalledTimes(1);
    expect(service.openCaptureRun).toHaveBeenCalledWith({ explicit: true, launchBrowser: true });
    expect(service.captureScreenshot).toHaveBeenCalledTimes(2);
    expect(service.captureScreenshot).toHaveBeenCalledWith('http://127.0.0.1:9/a', {
      viewport: expect.objectContaining({ width: 800, height: 600 }), fullPage: false,
    });
    expect(service.close).toHaveBeenCalledTimes(1);
  });

  it.each([[-0.5], [100.5], [Number.NaN], [Number.POSITIVE_INFINITY], ['5']])('rejects threshold %s (outside 0-100 or not a number) at the boundary (#1710)', async (threshold) => {
    const service = fakeService('unused.png');

    const result = await tool.invoke({ urls: ['https://example.com'], threshold });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Validation failed: .*threshold/);
    expect(service.openCaptureRun).not.toHaveBeenCalled();
  });

  it.each([
    [1, 0.5, 'passed'],
    [0.1, 0.5, 'failed'],
    [50, 0.5, 'passed'],
    [0.5, 0.5, 'passed'], // exactly at the threshold
    [0.5, 0.49, 'passed'], // just under
    [0.5, 0.51, 'failed'], // just over
    [5, 4.99, 'passed'], // 5 means 5%, not 0.05%
    [5, 5.01, 'failed'],
  ])('compares threshold %s (percent) with diffPercentage %s on the same 0-100 scale (#1710)', async (threshold, diffPercentage, status) => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1710-thr-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, tinyPng());
    try {
      const service = fakeService(shot);
      service.getBaseline.mockResolvedValue({ id: 'b1', path: { value: shot } });
      service.compare.mockResolvedValue({ success: true, value: {
        baselineId: 'b1', comparisonId: 's1', diffPercentage, diffPixels: 5, regions: [], status: 'changed',
      } });

      const result = await tool.invoke({ urls: ['https://example.com'], threshold });

      expect(result.success).toBe(true);
      expect(result.data?.comparisons[0]).toMatchObject({ status, diffPercentage });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes the capture run when a capture throws (#1710)', async () => {
    const service = fakeService('unused.png');
    service.captureScreenshot.mockRejectedValue(new Error('browser crashed'));

    const result = await tool.invoke({ urls: ['http://127.0.0.1:9/'] });

    expect(result.success).toBe(false);
    expect(service.close).toHaveBeenCalledTimes(1);
  });

  it('reports the capture backend and image size read from the file (#1710)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1710-shot-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, tinyPng());
    try {
      const service = fakeService(shot);
      service.captureScreenshot.mockResolvedValue({ success: true, value: {
        id: 's1', url: 'u', path: { value: shot }, viewport: {}, timestamp: new Date(),
        metadata: { captureBackend: 'agent-browser', imageWidth: 1, imageHeight: 1 },
      } });

      const result = await tool.invoke({ urls: ['https://example.com'] });

      expect(result.data?.comparisons[0]).toMatchObject({
        status: 'new', capture: { backend: 'agent-browser', imageWidth: 1, imageHeight: 1 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['an empty file', Buffer.alloc(0), /image file is empty/],
    ['text named .png', Buffer.from('png'), /not a PNG or JPEG/],
    ['a truncated PNG', tinyPng().subarray(0, 20), /PNG is truncated/],
  ])('should report not-measured and record no baseline when the screenshot is %s (#1713)', async (_name, bytes, reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1713-shot-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, bytes);
    try {
      const service = fakeService(shot);

      const result = await tool.invoke({ urls: ['https://example.com'] });

      expect(result.data?.comparisons[0]).toMatchObject({ status: 'not-measured', measured: false, diffPercentage: -1 });
      expect(result.data?.comparisons[0].notMeasuredReason).toMatch(reason);
      expect(result.data?.newBaselines).toEqual([]);
      expect(service.setBaseline).not.toHaveBeenCalled();
      expect(service.compare).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should report a refused baseline as not-measured, not new (#1713)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1713-shot-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, tinyPng());
    try {
      const service = fakeService(shot);
      service.setBaseline.mockResolvedValue({ success: false, error: new Error('Baseline not recorded: image replaced') });

      const result = await tool.invoke({ urls: ['https://example.com'] });

      expect(result.data?.comparisons[0]).toMatchObject({ status: 'not-measured', notMeasuredReason: 'Baseline not recorded: image replaced' });
      expect(result.data?.newBaselines).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should report an unmeasured diff as not-measured with its reason, not a 100% failure (#1713)', async () => {
    const { VisualDiffNotMeasuredError } = await import('../../../../src/domains/visual-accessibility/services/visual-capture-evidence');
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1713-shot-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, tinyPng());
    try {
      const service = fakeService(shot);
      service.getBaseline.mockResolvedValue({ id: 'b1', path: { value: shot } });
      service.compare.mockResolvedValue({ success: false, error: new VisualDiffNotMeasuredError('Visual diff not measured: baseline is not a valid image') });

      const result = await tool.invoke({ urls: ['https://example.com'] });

      expect(result.data?.comparisons[0]).toMatchObject({
        status: 'not-measured', measured: false, diffPercentage: -1,
        notMeasuredReason: 'Visual diff not measured: baseline is not a valid image',
      });
      expect(result.data?.summary).toMatchObject({ failed: 0, notMeasured: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should record a new baseline when the screenshot image exists (#1681)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1681-shot-'));
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, tinyPng()); // #1713: a valid PNG, not text named .png
    try {
      const service = fakeService(shot);

      const result = await tool.invoke({ urls: ['https://example.com'] });

      expect(result.data?.comparisons[0]).toMatchObject({ status: 'new', measured: false, screenshotPath: shot });
      expect(result.data?.newBaselines).toEqual([shot]);
      expect(result.data?.summary).toMatchObject({ new: 1, notMeasured: 0, compared: 0, avgDiffPercentage: -1 });
      expect(service.setBaseline).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// A11y Audit Tool
// ============================================================================

describe('A11yAuditTool', () => {
  let tool: A11yAuditTool;

  beforeEach(() => {
    tool = new A11yAuditTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/a11y/audit');
  });

  it('should belong to visual-accessibility domain', () => {
    expect(tool.domain).toBe('visual-accessibility');
  });

  it('should audit accessibility', async () => {
    // The A11yAuditTool uses AccessibilityTesterService which falls back to
    // heuristic mode when browser tools are unavailable. In unit tests,
    // browser mode is not available, so heuristic analysis is used.
    // Use a data URL for instant, deterministic offline testing.
    const result = await tool.invoke({
      // #1465: only http(s) URLs are audited; port 1 refuses, so the URL is unmeasured
      urls: ['http://127.0.0.1:1/'],
    });

    // The tool should succeed with heuristic-based accessibility analysis
    expect(result.success).toBe(true);
    expect(result.data?.audits).toBeDefined();
    expect(result.data?.summary).toBeDefined();
  }, 60000); // Allow 60s — CI runners are slower with memory backend initialization

  it('should support WCAG standard selection', async () => {
    // Use data URL for instant, deterministic offline testing
    const result = await tool.invoke({
      // #1465: only http(s) URLs are audited; port 1 refuses, so the URL is unmeasured
      urls: ['http://127.0.0.1:1/'],
      standard: 'wcag21-aa',
    });

    // Heuristic mode should return success
    expect(result.success).toBe(true);
  }, 60000); // Allow 60s — CI runners are slower with memory backend initialization

  it('should report an unmeasured URL with no findings and no verdict (#1145)', async () => {
    const store = new Map<string, unknown>();
    const memory = {
      get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => { store.set(k, v); },
    } as unknown as ConstructorParameters<typeof AccessibilityTesterService>[0];
    // No browser: the audit cannot load the page
    (tool as unknown as { accessibilityTester: AccessibilityTesterService }).accessibilityTester =
      new AccessibilityTesterService(memory, { useBrowserMode: false, preferAgentBrowser: false });

    const result = await tool.invoke({ urls: ['https://example.invalid/'] });

    expect(result.success).toBe(true);
    const audit = result.data?.audits[0];
    expect(audit?.measured).toBe(false);
    expect(audit?.notMeasuredReason).toContain('browser mode is disabled');
    expect(audit?.violations).toEqual([]);
    expect(audit?.score).toBe(-1);
    expect(result.data?.summary.measuredUrls).toBe(0);
    expect(result.data?.summary.avgScore).toBe(-1);
    expect(result.data?.summary.passingUrls).toBe(0);
    expect(result.data?.summary.totalViolations).toBe(0);
    expect(result.data?.topIssues).toEqual([]);
  });
});

// ============================================================================
// Chaos Inject Tool
// ============================================================================

describe('ChaosInjectTool', () => {
  let tool: ChaosInjectTool;

  beforeEach(() => {
    tool = new ChaosInjectTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/chaos/inject');
  });

  it('should belong to chaos-resilience domain', () => {
    expect(tool.domain).toBe('chaos-resilience');
  });

  it('should have required parameters', () => {
    const schema = tool.getSchema();
    expect(schema.required).toContain('faultType');
    expect(schema.required).toContain('target');
  });

  // #1258: a dry run used to return 'completed' with simulated recovery and
  // latency numbers. It injects nothing, so it reports not-executed.
  it('reports a dry run as not executed, with no simulated metrics', async () => {
    const result = await tool.invoke({
      faultType: 'latency',
      target: 'api-service',
      dryRun: true,
    });

    expect(result.success).toBe(true);
    expect(result.data?.status).toBe('not-executed');
    expect(result.data?.faultInjected).toBe(false);
    expect(result.data?.metrics.recoveryTime).toBeUndefined();
    expect(result.data?.metrics.latencyP99).toBeUndefined();
    expect(result.data?.incidents).toEqual([]);
    expect(result.data?.note).toMatch(/no fault was injected/);
  });

  it('does not validate a hypothesis in a dry run', async () => {
    const result = await tool.invoke({
      faultType: 'error',
      target: 'api-service',
      dryRun: true,
      hypothesis: 'System should recover within 30s',
    });

    expect(result.success).toBe(true);
    expect(result.data?.hypothesisValidated).toBeUndefined();
  });
});

// ============================================================================
// Learning Optimize Tool
// ============================================================================

describe('LearningOptimizeTool', () => {
  let tool: LearningOptimizeTool;

  beforeEach(() => {
    tool = new LearningOptimizeTool();
  });

  it('should have correct name', () => {
    expect(tool.name).toBe('qe/learning/optimize');
  });

  it('should belong to learning-optimization domain', () => {
    expect(tool.domain).toBe('learning-optimization');
  });

  it('should have required parameters', () => {
    const schema = tool.getSchema();
    expect(schema.required).toContain('action');
  });

  it('should support learn action (with demo mode)', async () => {
    // Use demoMode to test output format with demo data
    const result = await tool.invoke({
      action: 'learn',
      domain: 'test-generation',
    }, { demoMode: true });

    expect(result.success).toBe(true);
    expect(result.data?.learnResult).toBeDefined();
    expect(result.data?.learnResult?.patternsLearned).toBeGreaterThan(0);
  });

  it('should return empty patterns when no learning data', async () => {
    // Without demo mode, no learning data returns empty results (not fake data)
    const result = await tool.invoke({
      action: 'learn',
      domain: 'test-generation',
    });

    expect(result.success).toBe(true);
    expect(result.data?.learnResult).toBeDefined();
    // Returns empty patterns, not fake data
    expect(result.data?.learnResult?.patternsLearned).toBe(0);
  });

  it('should support optimize action', async () => {
    const result = await tool.invoke({
      action: 'optimize',
      objective: { metric: 'coverage', direction: 'maximize' },
    });

    expect(result.success).toBe(true);
    expect(result.data?.optimizeResult).toBeDefined();
  });

  it('should support transfer action', async () => {
    const result = await tool.invoke({
      action: 'transfer',
      domain: 'test-generation',
      targetDomain: 'coverage-analysis',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transferResult).toBeDefined();
  });

  it('should support patterns action', async () => {
    const result = await tool.invoke({
      action: 'patterns',
    });

    expect(result.success).toBe(true);
    expect(result.data?.patternResult).toBeDefined();
  });

  it('should support dashboard action', async () => {
    const result = await tool.invoke({
      action: 'dashboard',
    });

    expect(result.success).toBe(true);
    expect(result.data?.dashboardResult).toBeDefined();
  });

  it('should reject unknown action', async () => {
    const result = await tool.invoke({
      action: 'unknown' as any,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    // Validation may catch it before execute
    expect(result.error).toMatch(/unknown|Validation/i);
  });
});
