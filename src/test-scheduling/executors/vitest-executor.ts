/**
 * Vitest Phase Executor
 *
 * A REAL test executor that actually runs tests using Vitest.
 * No simulation. No fake data. Real test execution.
 */

import { execFile, spawn, type ChildProcess } from 'child_process';
import type {
  TestPhase,
  PhaseResult,
  TestResult,
  PhaseExecutor,
} from '../interfaces';
import type { FlakyTestTracker } from '../flaky-tracking/flaky-tracker';
import { safeJsonParse } from '../../shared/safe-json.js';
import { getTestRunnerExecutionError } from '../../shared/test-runner-verdict.js';
import { createVitestJsonReport } from '../../shared/vitest-json-report.js';
import { runnerFilePath } from '../../shared/test-runner-args.js';
import { npmCliInvocation } from '../../shared/npm-cli-invocation.js';
import { findPackageBin } from '../../coordination/handlers/coverage-runner.js';
import {
  commandLineTooLongError,
  noMatchingFilesMessage,
  resolvePhaseFiles,
} from './phase-files.js';

// ============================================================================
// Types
// ============================================================================

export interface VitestConfig {
  /**
   * Launcher that receives `vitest run ...` (e.g. 'npx'). Default: the
   * project's installed vitest (node_modules), never a download (#1681).
   */
  vitestPath?: string;

  /** Working directory for test execution */
  cwd?: string;

  /** Environment variables */
  env?: Record<string, string>;

  /** Coverage reporter (default: json) */
  coverageReporter?: 'json' | 'lcov' | 'text' | 'html';

  /** Output directory for coverage */
  coverageDir?: string;

  /** Extra CLI arguments */
  extraArgs?: string[];

  /**
   * FlakyTracker instance for historical flakiness detection.
   * NOTE: Vitest JSON reporter doesn't include retry data, so flakiness
   * is detected historically by tracking pass/fail patterns over time.
   */
  flakyTracker?: FlakyTestTracker;

  /** Grace period before forcefully stopping a test process tree. */
  terminationGraceMs?: number;
}

interface ActiveCommand {
  terminate(reason: Error): Promise<void>;
}

interface VitestJsonResult {
  numTotalTestSuites: number;
  numPassedTestSuites: number;
  numFailedTestSuites: number;
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  success: boolean;
  startTime: number;
  testResults: VitestTestFile[];
  /** Istanbul map included by Vitest's JSON reporter when coverage is collected. */
  coverageMap?: Record<string, VitestFileCoverage>;
}

interface VitestFileCoverage {
  statementMap: Record<string, { start: { line: number } }>;
  s: Record<string, number>;
}

interface VitestTestFile {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  startTime: number;
  endTime: number;
  assertionResults: VitestAssertion[];
}

interface VitestAssertion {
  ancestorTitles: string[];
  fullName: string;
  status: 'passed' | 'failed' | 'skipped';
  title: string;
  duration: number;
  failureMessages: string[];
}

// ============================================================================
// Vitest Executor Implementation
// ============================================================================

export class VitestPhaseExecutor implements PhaseExecutor {
  private currentCommand: ActiveCommand | null = null;

  constructor(private readonly config: VitestConfig = {}) {}

  // --------------------------------------------------------------------------
  // PhaseExecutor Interface
  // --------------------------------------------------------------------------

  async execute(phase: TestPhase, testFiles?: string[]): Promise<PhaseResult> {
    const startTime = Date.now();

    try {
      const cwd = this.config.cwd || process.cwd();
      // #1681: a missing runner is reported first; it stops every phase.
      this.vitestInvocation(['vitest']);
      // #1694: Vitest reads positional arguments as file-name filters, not
      // globs. Expand the phase's globs here and hand Vitest the files.
      const files = testFiles && testFiles.length > 0
        ? testFiles
        : await resolvePhaseFiles(phase.testPatterns, cwd);
      if (files.length === 0) {
        return this.createNoMatchingFilesResult(phase, cwd, Date.now() - startTime);
      }
      const args = this.buildArgs(phase, files);
      const tooLong = commandLineTooLongError(args, files.length);
      if (tooLong) throw new Error(tooLong);
      const result = await this.runVitest(args, phase.timeoutMs);
      const endTime = Date.now();

      return await this.parseResult(phase, result, endTime - startTime);
    } catch (error) {
      const endTime = Date.now();
      return this.createErrorResult(phase, error as Error, endTime - startTime);
    }
  }

  async isReady(): Promise<boolean> {
    try {
      // Check if vitest is available (#1681: installed locally, never downloaded)
      const { command, args } = this.vitestInvocation(['vitest', '--version']);
      const result = await this.runCommand(command, args, 5000);
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  getName(): string {
    return 'vitest-executor';
  }

  async abort(): Promise<void> {
    await this.currentCommand?.terminate(new Error('Test execution aborted'));
  }

  // --------------------------------------------------------------------------
  // Private Methods
  // --------------------------------------------------------------------------

  private buildArgs(phase: TestPhase, testFiles: string[]): string[] {
    const args = ['vitest', 'run', '--reporter=json'];

    // #909: absolute paths cannot be read as flags when a name starts with '-'.
    const cwd = this.config.cwd || process.cwd();
    args.push(...testFiles.map(file => runnerFilePath(file, cwd)));

    // Parallelism
    if (phase.parallelism > 0) {
      args.push('--pool', 'threads');
      args.push('--maxWorkers', String(phase.parallelism));
    }

    // Fail fast
    if (phase.failFast) {
      args.push('--bail', '1');
    }

    // Coverage
    args.push('--coverage');
    args.push('--coverage.reporter', this.config.coverageReporter || 'json');
    if (this.config.coverageDir) {
      args.push('--coverage.reportsDirectory', this.config.coverageDir);
    }

    // Extra args
    if (this.config.extraArgs) {
      args.push(...this.config.extraArgs);
    }

    return args;
  }

  private async runVitest(args: string[], timeoutMs: number): Promise<VitestJsonResult> {
    // Vitest 5 writes --reporter=json output to a file instead of stdout; an
    // explicit --outputFile gives Vitest 4 and 5 the same contract.
    const report = createVitestJsonReport();
    let document: string;
    let exitCode: number;
    let stderr: string;
    try {
      const { command, args: argv } = this.vitestInvocation([...args, ...report.args]);
      const run = await this.runCommand(command, argv, timeoutMs);
      exitCode = run.exitCode;
      stderr = run.stderr;
      const currentReport = report.read(run.stdout);
      if (currentReport === undefined) {
        throw new Error('The current Vitest JSON report is missing for this phase.');
      }
      document = currentReport;
    } finally {
      report.cleanup();
    }

    // Parse JSON report from Vitest
    let result: VitestJsonResult;
    try {
      const jsonStart = document.indexOf('{');
      const jsonEnd = document.lastIndexOf('}');

      if (jsonStart === -1 || jsonEnd === -1) {
        throw new Error('No JSON output from Vitest');
      }

      const jsonStr = document.slice(jsonStart, jsonEnd + 1);
      result = safeJsonParse(jsonStr);
    } catch {
      // If JSON parsing fails, create a basic result from exit code
      return {
        numTotalTestSuites: 0,
        numPassedTestSuites: 0,
        numFailedTestSuites: 0,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        numPendingTests: 0,
        success: exitCode === 0,
        startTime: Date.now(),
        testResults: [],
      };
    }

    const executionError = getTestRunnerExecutionError(
      'vitest', 'phase', exitCode,
      {
        passed: result.numPassedTests,
        failed: result.numFailedTests,
        skipped: result.numPendingTests,
      },
      stderr, result
    );
    if (executionError) throw executionError;
    return result;
  }

  /**
   * #1681: the command for `args` (npx-style, led by 'vitest'). An explicit
   * vitestPath launcher gets them unchanged; otherwise the project's installed
   * vitest runs with node. A runner that is not installed is reported, never
   * fetched with npx: nothing is run and nothing is downloaded.
   */
  private vitestInvocation(args: string[]): { command: string; args: string[] } {
    if (this.config.vitestPath) return { command: this.config.vitestPath, args };
    const cwd = this.config.cwd || process.cwd();
    const bin = findPackageBin(cwd, 'vitest');
    if (!bin) throw new Error(vitestNotInstalledMessage(cwd));
    return { command: bin, args: args[0] === 'vitest' ? args.slice(1) : args };
  }

  private runCommand(
    command: string,
    args: string[],
    timeoutMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.currentCommand) {
      return Promise.reject(new Error('Test executor already has an active process'));
    }

    // shell: false prevents argument injection. On Windows `npx` is npx.cmd,
    // which Node refuses to start without a shell (EINVAL, CVE-2024-27980), so
    // run the npx CLI bundled next to node.exe instead (#872). A JS vitestPath
    // is not executable on Windows either, so it always runs via this node.
    const invocation = command === 'npx'
      ? npmCliInvocation('npx')
      : /\.[cm]?js$/i.test(command)
        ? [process.execPath, [command]] as [string, string[]]
        : [command, []] as [string, string[]];
    if (!invocation) {
      return Promise.reject(new Error(
        'Cannot run npx on Windows without a shell: node_modules\\npm\\bin\\npx-cli.js was not '
        + 'found next to node.exe. Set vitestPath to Vitest\'s JS entry '
        + '(node_modules/vitest/vitest.mjs), which is run with node.'));
    }
    const [executable, leadingArgs] = invocation;
    // A fresh POSIX process group lets cancellation reach npx, Vitest, and the
    // workers it started.
    const child = spawn(executable, [...leadingArgs, ...args], {
      cwd: this.config.cwd || process.cwd(),
      env: { ...process.env, ...this.config.env },
      shell: false,
      detached: process.platform !== 'win32',
    });
    // Detached workers do not receive the terminal's SIGINT. The CLI may
    // exit synchronously from its signal handler, so kill this owned group
    // synchronously while the command is active.
    const stopOnExit = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    };
    if (process.platform !== 'win32') process.once('exit', stopOnExit);
    let stdout = '';
    let stderr = '';
    let exitCode = 1;
    let terminalError: Error | undefined;
    let terminationError: unknown;
    let termination: Promise<void> | undefined;
    let rejectTermination!: (error: unknown) => void;
    const terminationFailed = new Promise<never>((_, reject) => { rejectTermination = reject; });
    child.stdout?.on('data', data => { stdout += data.toString(); });
    child.stderr?.on('data', data => { stderr += data.toString(); });

    const closed = new Promise<void>((resolve, reject) => {
      child.once('close', code => { exitCode = code ?? 1; resolve(); });
      child.once('error', reject);
    });
    const active: ActiveCommand = {
      terminate: (reason) => {
        terminalError ??= reason;
        termination ??= this.terminateProcessTree(child, closed).catch(error => {
          terminationError = error;
          rejectTermination(error);
          throw error;
        });
        return termination;
      },
    };
    this.currentCommand = active;
    const timeout = setTimeout(() => {
      void active.terminate(new Error(`Test execution timed out after ${timeoutMs}ms`)).catch(() => {});
    }, timeoutMs);

    return (async () => {
      try {
        // A failed kill must settle the phase even if the child never closes.
        await Promise.race([closed, terminationFailed]);
        if (termination) await termination;
        if (terminalError) throw terminalError;
        return { stdout, stderr, exitCode };
      } finally {
        clearTimeout(timeout);
        if (process.platform !== 'win32') process.removeListener('exit', stopOnExit);
        // A failed kill leaves an unknown survivor. Keep this executor closed
        // to new work rather than replacing the only handle to that tree.
        if (this.currentCommand === active && !terminationError) this.currentCommand = null;
      }
    })();
  }

  private async terminateProcessTree(child: ChildProcess, closed: Promise<void>): Promise<void> {
    const pid = child.pid;
    if (!pid) {
      await closed;
      return;
    }

    if (process.platform === 'win32') {
      // taskkill /T follows the descendant tree; killing only npx.cmd leaves
      // its Vitest child running. There is no POSIX-style process group here.
      await new Promise<void>((resolve, reject) => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 2000 }, error => {
          if (error) reject(error);
          else resolve();
        });
      });
      await this.waitForClose(closed, 2000);
      return;
    }

    this.signalGroup(pid, 'SIGTERM');
    const requestedGrace = this.config.terminationGraceMs;
    const graceMs = requestedGrace !== undefined && Number.isFinite(requestedGrace)
      ? Math.max(0, Math.min(requestedGrace, 30_000))
      : 1000;
    if (!await this.waitForGroupExit(pid, graceMs)) {
      this.signalGroup(pid, 'SIGKILL');
      if (!await this.waitForGroupExit(pid, 2000)) {
        throw new Error(`Test process group ${pid} survived SIGKILL`);
      }
    }
    await this.waitForClose(closed, 2000);
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      if (!process.kill(-pid, signal)) throw new Error(`Failed to send ${signal} to test process group ${pid}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  private async waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        process.kill(-pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
        throw error;
      }
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  private async waitForClose(closed: Promise<void>, timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Test process did not close after termination')), timeoutMs);
      closed.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
    });
  }

  private async parseResult(
    phase: TestPhase,
    vitestResult: VitestJsonResult,
    durationMs: number
  ): Promise<PhaseResult> {
    const testResults: TestResult[] = [];

    for (const file of vitestResult.testResults) {
      for (const assertion of file.assertionResults) {
        const testResult: TestResult = {
          file: file.name,
          name: assertion.title,
          suite: assertion.ancestorTitles.join(' > '),
          passed: assertion.status === 'passed',
          durationMs: assertion.duration || 0,
          // NOTE: Vitest JSON reporter doesn't include retry data.
          // Flakiness is detected historically via FlakyTracker.
          retries: 0,
          error: assertion.failureMessages.join('\n') || undefined,
        };
        testResults.push(testResult);
      }
    }

    // Record results in FlakyTracker for historical analysis
    // This builds up flakiness data over multiple runs
    const tracker = this.config.flakyTracker;
    if (tracker) {
      tracker.recordResults(testResults);
    }

    const totalTests = vitestResult.numTotalTests;
    const passed = vitestResult.numPassedTests;
    const failed = vitestResult.numFailedTests;
    const skipped = vitestResult.numPendingTests;

    const passRate = totalTests > 0 ? passed / totalTests : 0;

    // Get flaky tests and ratio from historical tracker data
    let flakyTests: string[] = [];
    let flakyRatio = 0;

    if (tracker) {
      const analysis = tracker.analyze();
      flakyTests = analysis.flakyTests.map((r) => r.testId);
      // Calculate ratio of tests in this run that are known to be flaky
      const runTestIds = new Set(
        testResults.map((r) => `${r.file}:${r.suite}:${r.name}`)
      );
      const flakyInRun = flakyTests.filter((id) => runTestIds.has(id));
      flakyRatio = totalTests > 0 ? flakyInRun.length / totalTests : 0;
    }

    // Coverage belongs to this invocation's owned JSON report, not a shared artifact.
    const coverage = this.getCoverageFromReport(vitestResult);

    const success =
      passRate >= phase.thresholds.minPassRate &&
      flakyRatio <= phase.thresholds.maxFlakyRatio &&
      coverage >= phase.thresholds.minCoverage;

    return {
      phaseId: phase.id,
      phaseName: phase.name,
      success,
      passRate,
      flakyRatio,
      coverage,
      durationMs,
      totalTests,
      passed,
      failed,
      skipped,
      testResults,
      flakyTests,
    };
  }

  private getCoverageFromReport(result: VitestJsonResult): number {
    if (!result.coverageMap) return 0;

    let totalLines = 0;
    let coveredLines = 0;
    for (const file of Object.values(result.coverageMap)) {
      // Istanbul counts each statement's starting line once per file, using
      // the maximum hit count when several statements share that line.
      const lines = new Map<number, number>();
      for (const [id, hits] of Object.entries(file.s)) {
        const line = file.statementMap[id]?.start.line;
        if (line === undefined) continue;
        const previous = lines.get(line);
        if (previous === undefined || previous < hits) lines.set(line, hits);
      }
      totalLines += lines.size;
      coveredLines += [...lines.values()].filter(hits => hits > 0).length;
    }

    // Match Istanbul's summary precision; an empty map supplies no coverage evidence.
    if (totalLines === 0) return 0;
    const percent = Math.floor((100_000 * coveredLines / totalLines) / 10) / 100;
    return percent / 100;
  }

  /** #1694: an honest result for a phase whose patterns selected no files. */
  private createNoMatchingFilesResult(
    phase: TestPhase,
    cwd: string,
    durationMs: number
  ): PhaseResult {
    return {
      ...this.createErrorResult(phase, new Error(noMatchingFilesMessage(phase.testPatterns, cwd)), durationMs),
      noMatchingFiles: true,
    };
  }

  private createErrorResult(
    phase: TestPhase,
    error: Error,
    durationMs: number
  ): PhaseResult {
    return {
      phaseId: phase.id,
      phaseName: phase.name,
      success: false,
      passRate: 0,
      flakyRatio: 0,
      coverage: 0,
      durationMs,
      totalTests: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      testResults: [],
      flakyTests: [],
      error: error.message,
    };
  }
}

/** #1681: why a phase could not run when vitest is not installed locally. */
export function vitestNotInstalledMessage(cwd: string): string {
  return `vitest is not installed in ${cwd} (no node_modules/vitest found); ` +
    'nothing was run and nothing was downloaded. Install vitest in the project to schedule tests.';
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a Vitest executor with configuration
 */
export function createVitestExecutor(config?: VitestConfig): VitestPhaseExecutor {
  return new VitestPhaseExecutor(config);
}
