/**
 * Agentic QE v3 - Result Saver
 * Language/framework-aware result persistence (ADR-036)
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { TaskType } from './queen-coordinator';
import { safeJsonParse } from '../shared/safe-json.js';
import { getProjectStorePath } from '../kernel/project-root.js';
import type { SecurityScanEvidence } from '../domains/security-compliance/scan-evidence.js';
import type { SecurityCoverage } from '../domains/security-compliance/interfaces.js';
import { resultForSaver } from './result-saver-adapters.js';

/** Cap on the sanitized stem of a generated test file name (see generatedTestFilename). */
const MAX_GENERATED_STEM_LENGTH = 100;

// ============================================================================
// Types
// ============================================================================

interface SecurityReportFinding {
  type?: string;
  title?: string;
  severity: string;
  file?: string;
  line?: number;
  location?: { file: string; line?: number };
  description?: string;
}

interface SecurityReportData {
  vulnerabilities: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  topVulnerabilities: Array<{ type: string; severity: string; file: string; line: number }>;
  findings?: readonly SecurityReportFinding[];
  recommendations: string[];
  evidence?: SecurityScanEvidence;
  coverage?: SecurityCoverage;
  limitations?: readonly string[];
  analysisDepth?: string;
}

function securityReportExecution(data: SecurityReportData): string {
  return data.evidence?.completeness === 'complete' ? 'completed'
    : data.evidence?.completeness === 'partial' ? 'partial'
    : data.evidence ? 'unavailable' : 'unverified';
}

/** Shape of an assess-quality result as persisted to the quality report. */
interface QualityReportData {
  qualityScore?: number;
  passed: boolean;
  metrics: Record<string, number>;
  recommendations: string[];
  /** #996: 'insufficient-evidence' when a requested metric was unmeasured. */
  evidenceStatus?: string;
  unmeasured?: string[];
  /** #996: false when only static analysis ran (no quality gate). */
  gateEvaluated?: boolean;
  /** #1021 round 2b: metrics a subset score was computed from. */
  scoreBasis?: string[];
  /** The score over `scoreBasis` when `qualityScore` is -1 (insufficient evidence). */
  subsetScore?: number;
}

export interface SaveOptions {
  /** Target language for test generation */
  language?: string;
  /** Target framework */
  framework?: string;
  /** Output directory override */
  outputDir?: string;
  /** Include secondary formats */
  includeSecondary?: boolean;
  /** Custom filename prefix */
  filenamePrefix?: string;
}

export interface SavedFile {
  path: string;
  format: string;
  size: number;
  checksum: string;
}

export interface SavedResult {
  taskId: string;
  taskType: TaskType;
  timestamp: Date;
  files: SavedFile[];
  summary: Record<string, unknown>;
}

export interface ResultIndex {
  version: string;
  created: string;
  updated: string;
  results: IndexEntry[];
  trends: Record<string, TrendData>;
}

export interface IndexEntry {
  id: string;
  type: string;
  timestamp: string;
  files: string[];
  summary: Record<string, unknown>;
}

export interface TrendData {
  improving: boolean;
  delta: number;
}

// ============================================================================
// Test File Patterns by Language/Framework
// ============================================================================

const TEST_FILE_PATTERNS: Record<string, Record<string, string>> = {
  typescript: {
    jest: '.test.ts',
    vitest: '.test.ts',
    mocha: '.spec.ts',
    default: '.test.ts',
  },
  javascript: {
    jest: '.test.js',
    vitest: '.test.js',
    mocha: '.spec.js',
    default: '.test.js',
  },
  python: {
    pytest: 'test_',
    unittest: '_test',
    default: 'test_',
  },
  java: {
    junit: 'Test.java',
    testng: 'Test.java',
    default: 'Test.java',
  },
  go: {
    testing: '_test.go',
    default: '_test.go',
  },
  rust: {
    cargo: '_test.rs',
    default: '_test.rs',
  },
  ruby: {
    rspec: '_spec.rb',
    minitest: '_test.rb',
    default: '_spec.rb',
  },
  php: {
    phpunit: 'Test.php',
    pest: '.test.php',
    default: 'Test.php',
  },
  csharp: {
    xunit: 'Tests.cs',
    nunit: 'Tests.cs',
    mstest: 'Tests.cs',
    default: 'Tests.cs',
  },
  kotlin: {
    junit: 'Test.kt',
    kotest: 'Spec.kt',
    default: 'Test.kt',
  },
  swift: {
    xctest: 'Tests.swift',
    default: 'Tests.swift',
  },
};

// ============================================================================
// Result Saver Implementation
// ============================================================================

export class ResultSaver {
  private readonly baseDir: string;
  private readonly resultsDir: string;

  /**
   * @param baseDir Store directory. Defaults to the resolved project's
   * `.agentic-qe` (review of #1026 N2: a cwd-relative default wrote
   * `<tmp>/.agentic-qe/results` when run from a shared dir).
   */
  constructor(baseDir: string = getProjectStorePath()) {
    this.baseDir = baseDir;
    this.resultsDir = path.join(baseDir, 'results');
  }

  /**
   * Save task result in appropriate format(s)
   */
  async save(
    taskId: string,
    taskType: TaskType,
    taskResult: unknown,
    options: SaveOptions = {}
  ): Promise<SavedResult> {
    // #1125: concrete handler types are saved by their abstract type's saver.
    const { saveType, report: result } = resultForSaver(taskType, taskResult);
    const timestamp = new Date();
    const files: SavedFile[] = [];

    // Database-free mode (#534): do not write .agentic-qe/results/* to disk.
    if (process.env.AQE_MEMORY_BACKEND === 'memory') {
      return { taskId, taskType, timestamp, files, summary: this.extractSummary(saveType, result) };
    }

    // Ensure directories exist
    await this.ensureDirectories(taskType);

    // Get timestamp string for filenames
    // #1007: millisecond timestamp plus a per-save suffix. Names to the second
    // let two saves in the same second overwrite each other. Report, manifest
    // and data files are created exclusively (see writeNewFile), so even a
    // reused custom prefix never replaces an earlier result. Generated test
    // files are the exception: one file per test name (see replaceFile).
    const tsStr = this.formatTimestamp(timestamp);
    const prefix = options.filenamePrefix || `${tsStr}_${this.uniqueSuffix(taskId)}`;

    // Save based on task type
    switch (saveType) {
      case 'generate-tests':
        files.push(...await this.saveTestGeneration(result, prefix, options));
        break;
      case 'analyze-coverage':
        files.push(...await this.saveCoverage(result, prefix, options));
        break;
      case 'scan-security':
        files.push(...await this.saveSecurityScan(result, prefix, options));
        break;
      case 'assess-quality':
        files.push(...await this.saveQualityAssessment(result, prefix, options));
        break;
      case 'index-code':
        files.push(...await this.saveCodeIndex(result, prefix, options));
        break;
      case 'predict-defects':
        files.push(...await this.saveDefectPrediction(result, prefix, options));
        break;
      case 'validate-contracts':
        files.push(...await this.saveContractValidation(result, prefix, options));
        break;
      case 'test-accessibility':
        files.push(...await this.saveAccessibilityTest(result, prefix, options));
        break;
      case 'run-chaos':
        files.push(...await this.saveChaosTest(result, prefix, options));
        break;
      default:
        // Generic JSON save for unknown types
        files.push(...await this.saveGeneric(saveType, result, prefix));
    }

    // Update index
    const summary = this.extractSummary(saveType, result);
    await this.updateIndex(taskId, taskType, timestamp, files, summary);

    return {
      taskId,
      taskType,
      timestamp,
      files,
      summary,
    };
  }

  // ==========================================================================
  // Task-Specific Savers
  // ==========================================================================

  private async saveTestGeneration(
    result: unknown,
    prefix: string,
    options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const data = result as {
      testsGenerated: number;
      tests: Array<{ name: string; file: string; type: string; testCode?: string; code?: string }>;
      coverageEstimate: number | null;
      patternsUsed: string[];
      scaffolds?: unknown[];
      warning?: string;
    };

    const testDir = path.join(this.resultsDir, 'tests', 'generated');
    await fs.mkdir(testDir, { recursive: true });

    // Save manifest
    const manifestPath = path.join(this.resultsDir, 'tests', `${prefix}_manifest.json`);
    const manifestContent = JSON.stringify({
      generated: new Date().toISOString(),
      testsGenerated: data.testsGenerated,
      // #1370: scaffolds are not tests; say how many came back and why.
      scaffoldCount: data.scaffolds?.length ?? 0,
      ...(data.warning ? { reason: data.warning } : {}),
      coverageEstimate: data.coverageEstimate,
      patternsUsed: data.patternsUsed,
      language: options.language || 'typescript',
      framework: options.framework || 'vitest',
      tests: data.tests,
    }, null, 2);
    files.push(await this.writeNewFile(manifestPath, manifestContent, 'json'));

    // Save individual test files if code is provided
    if (data.tests) {
      for (const test of data.tests) {
        // The test-generation domain returns `testCode`; retain `code` for
        // older callers of ResultSaver that already use that field.
        const code = test.testCode ?? test.code;
        if (code) {
          const ext = this.getTestExtension(options.language || 'typescript', options.framework || 'vitest');
          const testFilename = this.generatedTestFilename(test, ext);
          const testPath = path.join(testDir, testFilename);
          // Review of #1026 N7: a generated test keeps one file per test name
          // (replaced atomically), unlike reports, so numbered copies never
          // pile up for a test runner to collect.
          //
          // One unwritable source file (e.g. a name the filesystem rejects)
          // must not discard the manifest and report, so a per-file failure is
          // skipped; `files` then lists only what is actually on disk.
          try {
            files.push(await this.replaceFile(testPath, code, 'source'));
          } catch (error) {
            console.warn(
              `ResultSaver: could not write generated test ${testFilename}: ${(error as Error).message}`
            );
          }
        }
      }
    }

    // Save markdown report
    const reportPath = path.join(this.resultsDir, 'tests', `${prefix}_report.md`);
    const reportContent = this.generateTestReport(data, options);
    files.push(await this.writeNewFile(reportPath, reportContent, 'markdown'));

    return files;
  }

  private async saveCoverage(
    result: unknown,
    prefix: string,
    options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    // #569: branch/function coverage are nullable — `null` means the metric was
    // never collected, which the report must render as "n/a" rather than crash
    // on (or, worse, print as 0.0%).
    const data = result as {
      lineCoverage: number | null;
      branchCoverage: number | null;
      functionCoverage: number | null;
      statementCoverage: number | null;
      totalFiles: number;
      estimated?: boolean;
      measured?: boolean;
      coverageMethod?: string;
      warning?: string;
      gaps: Array<{ file: string; lines: number[]; risk: string }>;
    };

    const coverageDir = path.join(this.resultsDir, 'coverage');

    // Save JSON
    const jsonPath = path.join(coverageDir, `${prefix}_coverage.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(data, null, 2), 'json'));

    // Save LCOV format — ONLY for genuinely measured coverage.
    //
    // #569/ADR-126: LCOV has nowhere to record provenance. Emitting it for an
    // estimated (or absent) result hands downstream tools a file that is
    // indistinguishable from instrumented output — `null` would serialize as
    // `DA:1,0 / LF:100 / LH:0`, asserting a measured 0% over 100 lines that
    // nothing ever measured. The JSON artifact above keeps the full result with
    // its provenance; the lossy format is simply not written when it would lie.
    if (options.includeSecondary !== false && data.measured === true) {
      const lcovPath = path.join(coverageDir, `${prefix}_coverage.lcov`);
      const lcovContent = this.generateLcov(data);
      files.push(await this.writeNewFile(lcovPath, lcovContent, 'lcov'));
    }

    // Save markdown report
    const reportPath = path.join(coverageDir, `${prefix}_report.md`);
    const reportContent = this.generateCoverageReport(data);
    files.push(await this.writeNewFile(reportPath, reportContent, 'markdown'));

    return files;
  }

  private async saveSecurityScan(
    result: unknown,
    prefix: string,
    options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const data = result as SecurityReportData;

    const securityDir = path.join(this.resultsDir, 'security');

    // Save JSON
    const jsonPath = path.join(securityDir, `${prefix}_scan.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(data, null, 2), 'json'));

    // Save SARIF format
    if (options.includeSecondary !== false) {
      const sarifPath = path.join(securityDir, `${prefix}_scan.sarif`);
      const sarifContent = this.generateSarif(data);
      files.push(await this.writeNewFile(sarifPath, sarifContent, 'sarif'));
    }

    // Save markdown report
    const reportPath = path.join(securityDir, `${prefix}_report.md`);
    const reportContent = this.generateSecurityReport(data);
    files.push(await this.writeNewFile(reportPath, reportContent, 'markdown'));

    return files;
  }

  private async saveQualityAssessment(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const data = result as QualityReportData;

    const qualityDir = path.join(this.resultsDir, 'quality');

    // Save JSON
    const jsonPath = path.join(qualityDir, `${prefix}_assessment.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(data, null, 2), 'json'));

    // Save markdown report
    const reportPath = path.join(qualityDir, `${prefix}_report.md`);
    const reportContent = this.generateQualityReport(data);
    files.push(await this.writeNewFile(reportPath, reportContent, 'markdown'));

    return files;
  }

  private async saveCodeIndex(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const data = result as {
      filesIndexed: number;
      nodesCreated: number;
      edgesCreated: number;
      duration: number;
    };

    const indexDir = path.join(this.resultsDir, 'code-index');
    await fs.mkdir(indexDir, { recursive: true });

    // Save JSON
    const jsonPath = path.join(indexDir, `${prefix}_index.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(data, null, 2), 'json'));

    return files;
  }

  private async saveDefectPrediction(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const defectDir = path.join(this.resultsDir, 'defects');
    await fs.mkdir(defectDir, { recursive: true });

    // Save JSON
    const jsonPath = path.join(defectDir, `${prefix}_prediction.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(result, null, 2), 'json'));

    return files;
  }

  private async saveContractValidation(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const contractDir = path.join(this.resultsDir, 'contracts');
    await fs.mkdir(contractDir, { recursive: true });

    // Save JSON
    const jsonPath = path.join(contractDir, `${prefix}_validation.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(result, null, 2), 'json'));

    return files;
  }

  private async saveAccessibilityTest(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const a11yDir = path.join(this.resultsDir, 'accessibility');
    await fs.mkdir(a11yDir, { recursive: true });

    // Save JSON
    const jsonPath = path.join(a11yDir, `${prefix}_test.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(result, null, 2), 'json'));

    return files;
  }

  private async saveChaosTest(
    result: unknown,
    prefix: string,
    _options: SaveOptions
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const chaosDir = path.join(this.resultsDir, 'chaos');
    await fs.mkdir(chaosDir, { recursive: true });

    // Save JSON
    const jsonPath = path.join(chaosDir, `${prefix}_chaos.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(result, null, 2), 'json'));

    return files;
  }

  private async saveGeneric(
    taskType: string,
    result: unknown,
    prefix: string
  ): Promise<SavedFile[]> {
    const files: SavedFile[] = [];
    const genericDir = path.join(this.resultsDir, 'other');
    await fs.mkdir(genericDir, { recursive: true });

    const jsonPath = path.join(genericDir, `${prefix}_${taskType}.json`);
    files.push(await this.writeNewFile(jsonPath, JSON.stringify(result, null, 2), 'json'));

    return files;
  }

  // ==========================================================================
  // Format Generators
  // ==========================================================================

  private generateLcov(data: {
    lineCoverage: number | null;
    totalFiles: number;
  }): string {
    // Simplified LCOV - real implementation would have per-file data
    const line = Math.round(data.lineCoverage ?? 0);
    return `TN:agentic-qe-coverage
SF:summary
DA:1,${line}
LF:100
LH:${line}
end_of_record
`;
  }

  private generateSarif(data: SecurityReportData): string {
    const status = securityReportExecution(data);
    const findings: readonly SecurityReportFinding[] = data.findings ?? data.topVulnerabilities;
    return JSON.stringify({
      $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
      version: '2.1.0',
      runs: [{
        tool: {
          driver: {
            name: 'agentic-qe-v3',
            version: '3.0.0',
            informationUri: 'https://github.com/ruvnet/agentic-qe',
          },
        },
        properties: { securityScan: { status, evidence: data.evidence, coverage: data.coverage,
          limitations: data.limitations, analysisDepth: data.analysisDepth } },
        invocations: [{
          executionSuccessful: data.evidence?.completeness === 'complete',
          ...(data.evidence?.completeness === 'complete' ? {} : {
            toolExecutionNotifications: [{ level: 'warning',
              message: { text: `Security analysis ${status}; findings do not establish complete coverage.` } }],
          }),
        }],
        results: findings.map((v, i) => ({
          ruleId: `VULN-${String(i + 1).padStart(3, '0')}`,
          level: v.severity === 'critical' ? 'error' : v.severity === 'high' ? 'error' : 'warning',
          message: { text: v.type ?? v.title ?? 'Security finding' },
          locations: [{
            physicalLocation: {
              artifactLocation: { uri: v.file ?? v.location?.file ?? '' },
              ...((v.line ?? v.location?.line ?? 0) > 0 ? { region: { startLine: v.line ?? v.location?.line } } : {}),
            },
          }],
        })),
      }],
    }, null, 2);
  }

  private generateTestReport(
    data: {
      testsGenerated: number;
      coverageEstimate: number | null;
      patternsUsed: string[];
      tests: Array<{ name: string; file: string; type: string }>;
      scaffolds?: unknown[];
      warning?: string;
    },
    options: SaveOptions
  ): string {
    return `# Test Generation Report

**Generated:** ${new Date().toISOString()}
**Language:** ${options.language || 'typescript'}
**Framework:** ${options.framework || 'vitest'}

## Summary

| Metric | Value |
|--------|-------|
| Tests Generated | ${data.testsGenerated} |
| Scaffolds (not tests) | ${data.scaffolds?.length ?? 0} |
| Coverage Estimate | ${data.coverageEstimate == null ? 'Unmeasured' : data.coverageEstimate + '%'} |
| Patterns Used | ${data.patternsUsed.length} |
${data.warning ? `\n**Reason:** ${data.warning}\n` : ''}
## Patterns Applied

${data.patternsUsed.map(p => `- ${p}`).join('\n')}

## Generated Tests

${data.tests.map(t => `### ${t.name}
- **File:** ${t.file}
- **Type:** ${t.type}
`).join('\n')}
`;
  }

  private generateCoverageReport(data: {
    lineCoverage: number | null;
    branchCoverage: number | null;
    functionCoverage: number | null;
    statementCoverage: number | null;
    totalFiles: number;
    estimated?: boolean;
    coverageMethod?: string;
    warning?: string;
    gaps: Array<{ file: string; lines: number[]; risk: string }>;
  }): string {
    // #569: a metric that was never collected renders as "not collected", not
    // as a number. Rendering `null` as 0.0% is how "no branch data" became
    // "0% branch coverage" — and the inverse formula made it 100%.
    const metric = (value: number | null): string =>
      value === null ? '_not collected_' : `${value.toFixed(1)}%`;

    const provenanceBanner = data.estimated
      ? `\n> ⚠️ **ESTIMATED — NOT MEASURED.** No instrumentation ran; these figures are a\n` +
        `> static estimate derived from source shape. Do not treat them as coverage\n` +
        `> measurements or act on individual gaps without running real instrumentation.\n` +
        (data.warning ? `>\n> ${data.warning}\n` : '')
      : '';

    return `# Coverage Analysis Report

**Generated:** ${new Date().toISOString()}
**Algorithm:** Sublinear O(log n)
**Method:** ${data.coverageMethod ?? 'unknown'}${provenanceBanner}

## Summary

| Metric | Coverage |
|--------|----------|
| Line Coverage | ${metric(data.lineCoverage)} |
| Branch Coverage | ${metric(data.branchCoverage)} |
| Function Coverage | ${metric(data.functionCoverage)} |
| Statement Coverage | ${metric(data.statementCoverage)} |
| Total Files | ${data.totalFiles} |

## Coverage Gaps

${data.gaps.length === 0 ? 'No significant gaps detected.' : data.gaps.map(g => `### ${g.file}
- **Risk:** ${g.risk}
- **Uncovered Lines:** ${g.lines.join(', ')}
`).join('\n')}
`;
  }

  private generateSecurityReport(data: SecurityReportData): string {
    return `# Security Scan Report

**Generated:** ${new Date().toISOString()}
**Scanner:** Agentic QE v3 Security
**Execution:** ${securityReportExecution(data)}

## Execution receipts

\`\`\`json
${JSON.stringify({ evidence: data.evidence, coverage: data.coverage, limitations: data.limitations,
  analysisDepth: data.analysisDepth }, null, 2)}
\`\`\`

## Summary

| Severity | Count |
|----------|-------|
| Critical | ${data.critical} |
| High | ${data.high} |
| Medium | ${data.medium} |
| Low | ${data.low} |
| **Total** | **${data.vulnerabilities}** |

## Top Vulnerabilities

${data.topVulnerabilities.map(v => `### ${v.type}
- **Severity:** ${v.severity.toUpperCase()}
- **File:** ${v.file}
- **Line:** ${v.line}
`).join('\n')}

## All findings

\`\`\`json
${JSON.stringify(data.findings ?? data.topVulnerabilities, null, 2)}
\`\`\`

## Recommendations

${data.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n')}
`;
  }

  private generateQualityReport(data: QualityReportData): string {
    // #996: unmeasured metrics (-1 sentinel) are not scores, and a static
    // analysis run is not a gate — say both plainly.
    const insufficient = (data.unmeasured?.length ?? 0) > 0 || data.evidenceStatus === 'insufficient-evidence';
    const status = insufficient ? 'INSUFFICIENT EVIDENCE (not passed)' : data.passed ? 'PASSED' : 'FAILED';
    const gateLine = data.gateEvaluated === false
      ? '\n**Quality gate:** Not evaluated (static analysis only)'
      : '';
    const unmeasuredLine = insufficient && data.unmeasured?.length
      ? `\n**Unmeasured:** ${data.unmeasured.join(', ')}`
      : '';
    const noRecommendations = data.gateEvaluated === false
      ? 'No recommendations.'
      : 'No recommendations - all quality gates passed.';
    return `# Quality Assessment Report

**Generated:** ${new Date().toISOString()}
**Status:** ${status}${gateLine}${unmeasuredLine}

## Quality Score

${typeof data.qualityScore !== 'number' ? 'N/A — measured gate uses individual checks.'
  : data.qualityScore < 0 && typeof data.subsetScore === 'number'
    ? `Not computed — unmeasured: ${data.unmeasured?.join(', ') || 'unknown'}.\n`
      + `Subset score over measured metrics: ${data.subsetScore.toFixed(1)} (not a verdict)`
      + (data.scoreBasis?.length ? `\nBased on: ${data.scoreBasis.join(', ')}` : '')
  : data.qualityScore < 0 ? 'Not measured — no requested metric had measured data (#1011).'
  : data.evidenceStatus === 'insufficient-evidence'
    ? `Subset score over measured metrics: ${data.qualityScore.toFixed(1)} (not a verdict)`
      + (data.scoreBasis?.length ? `\nBased on: ${data.scoreBasis.join(', ')}` : '')
  : `**${data.qualityScore.toFixed(1)}** / 100`}

## Metrics

| Metric | Score |
|--------|-------|
${Object.entries(data.metrics).map(([k, v]) => `| ${k} | ${Number.isFinite(v) && v >= 0 ? v.toFixed(1) : 'not measured'} |`).join('\n')}

## Recommendations

${data.recommendations.length === 0 ? noRecommendations : data.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n')}
`;
  }

  // ==========================================================================
  // Utilities
  // ==========================================================================

  private async ensureDirectories(_taskType: TaskType): Promise<void> {
    const dirs = [
      this.resultsDir,
      path.join(this.resultsDir, 'security'),
      path.join(this.resultsDir, 'coverage'),
      path.join(this.resultsDir, 'quality'),
      path.join(this.resultsDir, 'tests'),
      path.join(this.resultsDir, 'tests', 'generated'),
    ];

    for (const dir of dirs) {
      await fs.mkdir(dir, { recursive: true });
    }
  }

  /** `YYYY-MM-DDTHH-MM-SS-mmm` (#1007: milliseconds, not seconds). */
  private formatTimestamp(date: Date): string {
    return date.toISOString().replace(/[:.]/g, '-').slice(0, 23);
  }

  /** Short task-id fragment plus random hex, unique per save. */
  private uniqueSuffix(taskId: string): string {
    const idPart = this.sanitizeFilename(taskId).slice(-12) || 'task';
    return `${idPart}-${randomBytes(3).toString('hex')}`;
  }

  /** Write `filePath` via a temp file and rename, replacing any previous version. */
  private async replaceFile(filePath: string, content: string, format: string): Promise<SavedFile> {
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmpPath, content, { flag: 'wx' });
      await fs.rename(tmpPath, filePath);
    } catch (error) {
      await fs.rm(tmpPath, { force: true });
      throw error;
    }
    return this.createFileEntry(filePath, format);
  }

  /**
   * Create `filePath` exclusively and record it. If the name is taken (a
   * reused custom prefix), write to
   * `name-1.ext`, `name-2.ext`, … instead of replacing the earlier file (#1007).
   */
  private async writeNewFile(filePath: string, content: string, format: string): Promise<SavedFile> {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const dot = base.indexOf('.', 1);
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    for (let attempt = 0; attempt < 1000; attempt++) {
      const candidate = attempt === 0 ? filePath : path.join(dir, `${stem}-${attempt}${ext}`);
      try {
        await fs.writeFile(candidate, content, { flag: 'wx' });
        return await this.createFileEntry(candidate, format);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new Error(`ResultSaver: no free file name for ${filePath}`);
  }

  /**
   * File name for a generated test source: the sanitized name capped at
   * MAX_GENERATED_STEM_LENGTH characters (a long source file name would
   * otherwise exceed the filesystem's 255-byte limit once the temp-file suffix
   * is added) plus a short hash of the source path and full name. The hash keeps
   * `src/one/math.ts` and `src/two/math.ts` (or a truncated long name) from
   * overwriting each other, while the same test still maps to the same file.
   */
  private generatedTestFilename(test: { name: string; file?: string }, ext: string): string {
    const stem = this.sanitizeFilename(test.name).slice(0, MAX_GENERATED_STEM_LENGTH) || 'test';
    const hash = createHash('sha256')
      .update(`${test.file ?? ''}\0${test.name}`)
      .digest('hex')
      .slice(0, 8);
    return `${stem}-${hash}${ext}`;
  }

  private sanitizeFilename(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
  }

  private getTestExtension(language: string, framework: string): string {
    const langPatterns = TEST_FILE_PATTERNS[language.toLowerCase()];
    if (!langPatterns) return '.test.ts';
    return langPatterns[framework.toLowerCase()] || langPatterns.default || '.test.ts';
  }

  private async createFileEntry(filePath: string, format: string): Promise<SavedFile> {
    const content = await fs.readFile(filePath);
    const stats = await fs.stat(filePath);
    const checksum = createHash('sha256').update(content).digest('hex').slice(0, 16);

    return {
      path: filePath,
      format,
      size: stats.size,
      checksum,
    };
  }

  private extractSummary(taskType: TaskType, result: unknown): Record<string, unknown> {
    const data = result as Record<string, unknown>;
    switch (taskType) {
      case 'scan-security':
        return {
          status: securityReportExecution(data as unknown as SecurityReportData),
          vulnerabilities: data.vulnerabilities,
          critical: data.critical,
          high: data.high,
        };
      case 'analyze-coverage':
        return {
          lineCoverage: data.lineCoverage,
          branchCoverage: data.branchCoverage,
        };
      case 'assess-quality':
        return {
          // #1021: -1 means "not measured", and a subset score under insufficient
          // evidence is not a verdict; keep both out of the index and trends.
          ...(typeof data.qualityScore === 'number' && data.qualityScore >= 0
            && data.evidenceStatus !== 'insufficient-evidence' ? { qualityScore: data.qualityScore } : {}),
          passed: data.passed,
          ...(data.evidenceStatus !== undefined ? { evidenceStatus: data.evidenceStatus } : {}),
        };
      case 'generate-tests':
        return {
          testsGenerated: data.testsGenerated,
          coverageEstimate: data.coverageEstimate,
        };
      default:
        return {};
    }
  }

  /**
   * Append to index.json. Concurrent saves read-modify-write the same file, so
   * updates are serialized per index path in this process and the file is
   * replaced atomically, otherwise one save's entry is lost (#1007).
   */
  private updateIndex(
    taskId: string,
    taskType: TaskType,
    timestamp: Date,
    files: SavedFile[],
    summary: Record<string, unknown>
  ): Promise<void> {
    const indexPath = path.resolve(this.resultsDir, 'index.json');
    const previous = indexUpdateQueues.get(indexPath) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.writeIndexEntry(indexPath, taskId, taskType, timestamp, files, summary));
    indexUpdateQueues.set(indexPath, next);
    const settle = (): void => {
      if (indexUpdateQueues.get(indexPath) === next) indexUpdateQueues.delete(indexPath);
    };
    next.then(settle, settle);
    return next;
  }

  private async writeIndexEntry(
    indexPath: string,
    taskId: string,
    taskType: TaskType,
    timestamp: Date,
    files: SavedFile[],
    summary: Record<string, unknown>
  ): Promise<void> {
    let index: ResultIndex;

    try {
      const content = await fs.readFile(indexPath, 'utf-8');
      index = safeJsonParse<ResultIndex>(content);
    } catch {
      index = {
        version: '1.0',
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        results: [],
        trends: {},
      };
    }

    // Add new result
    index.results.push({
      id: taskId,
      type: taskType,
      timestamp: timestamp.toISOString(),
      files: files.map(f => path.relative(this.resultsDir, f.path)),
      summary,
    });

    // Update timestamp
    index.updated = new Date().toISOString();

    // Keep last 100 results
    if (index.results.length > 100) {
      index.results = index.results.slice(-100);
    }

    const tmpPath = `${indexPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(index, null, 2));
    await fs.rename(tmpPath, indexPath);
  }
}

/** Pending index.json updates, keyed by absolute index path (#1007). */
const indexUpdateQueues = new Map<string, Promise<void>>();

// Factory function
export function createResultSaver(baseDir?: string): ResultSaver {
  return new ResultSaver(baseDir);
}
