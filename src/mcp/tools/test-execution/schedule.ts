/**
 * Test Scheduling MCP Tool
 *
 * Exposes the test-scheduling pipeline (phase scheduler, git-aware selector,
 * flaky tracker) as an MCP tool.
 */

import {
  MCPToolBase,
  MCPToolConfig,
  MCPToolContext,
  MCPToolSchema,
  getMemoryBackend,
} from '../base.js';
import { ToolResult } from '../../types.js';
import { toErrorMessage } from '../../../shared/error-utils.js';
import { getGitRefError } from '../../../shared/git/ref-validation.js';

// ============================================================================
// Types
// ============================================================================

export interface TestScheduleParams {
  cwd?: string;
  gitRef?: string;
  useGitAware?: boolean;
  trackFlaky?: boolean;
  [key: string]: unknown;
}

export interface TestScheduleResult {
  pipelineId: string;
  phases: Array<{
    phaseId: string;
    phaseName: string;
    totalTests: number;
    passed: number;
    failed: number;
    passRate: number;
    durationMs: number;
    /** #1681: why this phase could not run; its counts were not measured. */
    error?: string;
  }>;
  gitAware: {
    enabled: boolean;
    selectedTests: number;
    gitRef?: string;
  };
  flakyTracking: {
    enabled: boolean;
  };
  totalDuration: number;
  ranAllTests: boolean;
  summary: string;
}

/**
 * #1694: phases that ran nothing, split by reason. A phase whose patterns
 * matched no test files is named as such, not as a runner that could not run.
 */
function notRunSummary(notRun: Array<{ phaseName: string; noMatchingFiles?: boolean }>): string {
  const noFiles = notRun.filter(pr => pr.noMatchingFiles);
  const failed = notRun.filter(pr => !pr.noMatchingFiles);
  let summary = '';
  if (failed.length > 0) {
    summary += `; ${failed.length} phase(s) could not run: ${failed.map(pr => pr.phaseName).join(', ')}`;
  }
  if (noFiles.length > 0) {
    summary += `; ${noFiles.length} phase(s) had no matching test files: ${noFiles.map(pr => pr.phaseName).join(', ')}`;
  }
  return summary;
}

// ============================================================================
// Tool Implementation
// ============================================================================

export class TestScheduleTool extends MCPToolBase<TestScheduleParams, TestScheduleResult> {
  readonly config: MCPToolConfig = {
    name: 'qe/tests/schedule',
    description:
      'Schedule and execute tests using phase-based pipeline with git-aware selection and flaky tracking. ' +
      'Runs tests in phases (unit, integration, e2e), selects affected tests from git changes, and tracks flaky tests.',
    domain: 'test-execution',
    schema: this.buildSchema(),
  };

  private buildSchema(): MCPToolSchema {
    return {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Working directory for test execution (defaults to project root)',
        },
        gitRef: {
          type: 'string',
          description: 'Git ref to compare for affected test selection (e.g., "main", "HEAD~3")',
        },
        useGitAware: {
          type: 'boolean',
          description: 'Enable git-aware test selection to only run affected tests',
          default: true,
        },
        trackFlaky: {
          type: 'boolean',
          description: 'Enable flaky test tracking and quarantine',
          default: true,
        },
      },
    };
  }

  async execute(
    params: TestScheduleParams,
    context: MCPToolContext
  ): Promise<ToolResult<TestScheduleResult>> {
    if (params.gitRef !== undefined) {
      const refError = getGitRefError(params.gitRef, 'gitRef');
      if (refError) {
        return { success: false, error: refError };
      }
    }

    try {
      const { runTestPipeline } = await import('../../../test-scheduling/index.js');
      const memory = await getMemoryBackend(context);

      const result = await runTestPipeline({
        cwd: params.cwd || process.cwd(),
        memory,
        baseRef: params.gitRef,
        flakyHistoryPath: params.trackFlaky !== false
          ? '.agentic-qe/flaky-history.json'
          : undefined,
        runAllTests: params.useGitAware === false,
      });

      // #1681: a phase that could not run (runner missing, no report) is not
      // a measured run of zero tests. When no phase ran, nothing was measured.
      const notRun = result.phaseResults.filter(pr => pr.error !== undefined);
      if (result.phaseResults.length === 0 || notRun.length === result.phaseResults.length) {
        return {
          success: false,
          error: notRun.length > 0
            ? `No test phase could run: ${notRun.map(pr => `${pr.phaseName}: ${pr.error}`).join('; ')}`
            : 'No test phase was scheduled, so no tests ran.',
        };
      }

      const totalTests = result.phaseResults.reduce((sum, pr) => sum + pr.totalTests, 0);
      const totalPassed = result.phaseResults.reduce((sum, pr) => sum + pr.passed, 0);
      const totalFailed = result.phaseResults.reduce((sum, pr) => sum + pr.failed, 0);

      return {
        success: true,
        data: {
          pipelineId: context.requestId,
          phases: result.phaseResults.map(pr => ({
            phaseId: pr.phaseId,
            phaseName: pr.phaseName,
            totalTests: pr.totalTests,
            passed: pr.passed,
            failed: pr.failed,
            passRate: pr.passRate,
            durationMs: pr.durationMs,
            ...(pr.error !== undefined ? { error: pr.error } : {}),
          })),
          gitAware: {
            enabled: !result.ranAllTests,
            selectedTests: result.selectedTests.length,
            gitRef: params.gitRef,
          },
          flakyTracking: {
            enabled: params.trackFlaky !== false,
          },
          totalDuration: result.totalDurationMs,
          ranAllTests: result.ranAllTests,
          summary: `Executed ${result.phaseResults.length - notRun.length} phases, ${totalTests} tests (${totalPassed} passed, ${totalFailed} failed) in ${result.totalDurationMs}ms` +
            notRunSummary(notRun),
        },
      };
    } catch (error) {
      return {
        success: false,
        error: toErrorMessage(error),
      };
    }
  }
}
