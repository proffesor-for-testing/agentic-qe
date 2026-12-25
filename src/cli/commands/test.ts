/**
 * Agentic QE v3 - Test Command
 *
 * Provides test generation and execution shortcuts.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import type { CLIContext } from '../handlers/interfaces.js';
import { filterTestFilesForFramework, walkSourceFiles } from '../utils/file-discovery.js';
import { type OutputFormat, toJSON, toJUnit, testRunToMarkdown, type TestRunSummary } from '../utils/ci-output.js';
import { documentOnlyStdout } from '../utils/document-stdout.js';
import { testGenerationNoSourcesDocument, testRunNoTestsDocument } from '../utils/no-data-documents.js';
import { writeTestRunEvidence } from '../../domains/quality-assessment/quality-evidence.js';
import { validateBehaviorExamples } from '../../domains/test-generation/services/behavior-example-validation.js';
import { describeGateRejection, partitionByQualityGate } from '../../domains/test-generation/gates/gate-verdict.js';
import { findProjectRoot } from '../../kernel/project-root.js';
import { writeGeneratedTestFile } from '../utils/generated-test-writer.js';
import { DEFAULT_TEST_RETRY_COUNT } from '../../domains/test-execution/services/retry-outcome.js';
import { requireRunProjectRoot, requireTestRunTargets } from '../../shared/test-runner-project.js';

export function createTestCommand(
  context: CLIContext,
  cleanupAndExit: (code: number) => Promise<never>,
  ensureInitialized: () => Promise<boolean>
): Command {
  const testCmd = new Command('test')
    .description('Test generation, execution, scheduling, and load testing')
    .argument('<action>', 'Action (generate|execute|schedule|load)')
    .argument('[target]', 'Target file or directory')
    .option('--behavior-examples <path>', 'JSON specification examples for a single source file')
    .option('-f, --framework <framework>', 'Test framework (execute: defaults to each project\'s jest/vitest config; Python files run with pytest)', 'vitest')
    .option('--project-root <dir>', 'execute action: run every test file from this directory inside the project (for example a monorepo package); the target is then relative to it. Default: each file runs from its nearest directory with a vitest/jest config')
    .option('-t, --type <type>', 'Test type (unit|integration|e2e)', 'unit')
    .option('-F, --format <format>', 'Output format (text|json|junit|markdown)', 'text')
    .option('-o, --output <path>', 'Write output to file')
    .option('--no-save', 'generate action: print the generated test code instead of writing test files beside the source (#925)')
    .option('--force', 'generate action: overwrite existing test files instead of skipping them')
    .option('--git-ref <ref>', 'Git ref for schedule action (e.g., main, HEAD~3)')
    .option('--no-git-aware', 'Disable git-aware test selection (schedule action)')
    .option('--no-flaky', 'Disable flaky test tracking (schedule action)')
    .option('--agents <count>', 'Target agent count for load action', '10')
    .option('--profile <profile>', 'Workload profile for load action (light|medium|heavy)', 'medium')
    .option('--duration <ms>', 'Duration in ms for load action', '30000')
    .option('--real', 'Use real agents instead of mock (load action, requires fleet_init)')
    .action(async (action: string, target: string, options) => {
      // #1704: with a document format, stdout carries exactly one document;
      // progress lines go to stderr until it is written.
      const docFormat = options.format as OutputFormat;
      const out = documentOnlyStdout(docFormat !== 'text');
      const failJson = (error: string, extra: Record<string, unknown> = {}): void => {
        if (docFormat === 'json' && !out.emitted) out.emit(toJSON({ success: false, error, ...extra }), options.output);
      };
      if (!await ensureInitialized()) {
        failJson('AQE could not initialize; run `aqe init` in this project');
        out.restore();
        return;
      }

      try {
        if (action === 'generate') {
          console.log(chalk.blue(`\n Generating tests for ${target || 'current directory'}...\n`));

          const testGenAPI = await context.kernel!.getDomainAPIAsync!<{
            generateTests(request: { sourceFiles: string[]; testType: string; framework: string; coverageTarget?: number; behaviorExamples?: import('../../domains/test-generation/interfaces.js').BehaviorExample[] }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          }>('test-generation');

          if (!testGenAPI) {
            console.log(chalk.red('Test generation domain not available'));
            failJson('Test generation domain not available');
            process.exitCode = 1;
            return;
          }

          const path = await import('path');
          const targetPath = path.resolve(target || '.');

          // Fix #280: Use shared file discovery supporting all languages
          const sourceFiles = walkSourceFiles(targetPath, { includeTests: false });

          if (sourceFiles.length === 0) {
            // #1704: the same honest no-data document as `aqe coverage -F json`.
            const noData = testGenerationNoSourcesDocument(targetPath);
            if (docFormat === 'json') {
              out.emit(toJSON(noData), options.output);
            } else if (docFormat === 'markdown') {
              out.emit(`# Test Generation Report\n\n- **Tests Generated**: 0\n- **Warning**: ${noData.warning}\n`, options.output);
            } else {
              console.log(chalk.yellow('No source files found'));
            }
            return;
          }

          console.log(chalk.gray(`  Found ${sourceFiles.length} source files\n`));

          let behaviorExamples;
          if (options.behaviorExamples) {
            if (sourceFiles.length !== 1) throw new Error('--behavior-examples requires exactly one source file');
            const fs = await import('node:fs/promises');
            // Same boundary validator as the MCP tools (#795): a malformed
            // fixture file fails here with a non-zero exit.
            behaviorExamples = validateBehaviorExamples(JSON.parse(await fs.readFile(options.behaviorExamples, 'utf8')));
          }
          const result = await testGenAPI.generateTests({
            behaviorExamples,
            sourceFiles,
            testType: options.type as 'unit' | 'integration' | 'e2e',
            framework: options.framework as 'jest' | 'vitest',
            coverageTarget: 80,
          });

          if (result.success && result.value) {
            const generated = result.value as { tests: Array<{ name: string; sourceFile: string; testFile: string; testCode?: string; assertions: number; qualityGateResult?: { passed: boolean; score: number; issues?: Array<{ description?: string }> } }>; coverageEstimate: number | null; patternsUsed: string[] };
            const format = options.format as OutputFormat;
            // Full quality gate. #1371: it judges each language's assertion and
            // import forms (pytest, Go, JUnit/Kotlin, TS aliases and index
            // imports); test_generate_enhanced counts by the narrower
            // isUnexecutableScaffold and reports the gate's verdict as qualityGate.
            const { rejected } = partitionByQualityGate(generated.tests);
            if (rejected.length > 0) {
              const details = rejected.map(test => `${test.sourceFile}: ${describeGateRejection(test)}`);
              console.error(chalk.red(`Generation rejected ${rejected.length} invalid or unvalidated test artifact(s):`));
              for (const detail of details) console.error(chalk.red(`  - ${detail}`));
              failJson(`Generation rejected ${rejected.length} invalid or unvalidated test artifact(s)`, { rejected: details });
              await cleanupAndExit(1);
            }

            if (format === 'json') {
              out.emit(toJSON(generated), options.output);
            } else if (format === 'markdown') {
              const md = `# Test Generation Report\n\n` +
                `- **Tests Generated**: ${generated.tests.length}\n` +
                `- **Coverage Estimate**: ${generated.coverageEstimate == null ? 'Unmeasured' : generated.coverageEstimate + '%'}\n` +
                `- **Patterns Used**: ${generated.patternsUsed.join(', ') || 'none'}\n\n` +
                `## Tests\n\n` +
                generated.tests.map(t => `- **${t.name}** (${t.assertions} assertions) — \`${t.sourceFile}\``).join('\n') + '\n';
              out.emit(md, options.output);
            } else {
              // Default text output
              console.log(chalk.green(`Generated ${generated.tests.length} tests\n`));
              console.log(chalk.cyan('  Tests:'));
              // #925/#936: every generated test is handled, with or without
              // --no-save. A cap here used to drop tests past the 10th
              // without writing or printing them.
              const noSave = options.save === false;
              // Files may only be written inside the project that owns the target.
              const fs = await import('fs');
              const projectRoot = findProjectRoot(fs.statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath));
              let written = 0;
              let skipped = 0;
              for (const test of generated.tests) {
                console.log(`    ${chalk.white(test.name)}`);
                console.log(chalk.gray(`      Source: ${path.basename(test.sourceFile)}`));
                console.log(chalk.gray(`      Assertions: ${test.assertions}`));
                if (test.testCode) {
                  if (noSave) {
                    console.log(chalk.gray(`      Would be written to: ${test.testFile} (not written, --no-save)`));
                    console.log(`      ----- ${path.basename(test.testFile)} -----`);
                    console.log(test.testCode);
                    console.log(`      ----- end ${path.basename(test.testFile)} -----`);
                    continue;
                  }
                  console.log(chalk.gray(`      Test File: ${test.testFile}`));

                  // Bug #295 fix: Write generated test code to disk, but never
                  // outside the project or over an existing file without --force.
                  const outcome = writeGeneratedTestFile(test.testFile, test.testCode, { projectRoot, force: options.force === true });
                  if (outcome.status === 'written') {
                    console.log(chalk.green(`      Written to: ${outcome.path}`));
                    written++;
                  } else if (outcome.status === 'exists') {
                    console.log(chalk.yellow(`      ${outcome.path} exists, skipped (use --force to overwrite)`));
                    skipped++;
                  } else {
                    console.log(chalk.red(`      ${outcome.path} is outside the project root ${projectRoot}, skipped (not written)`));
                    skipped++;
                  }
                }
              }
              if (!noSave) {
                const skippedNote = skipped > 0 ? ` (${skipped} skipped)` : '';
                console.log(chalk.gray(`\n  Wrote ${written} of ${generated.tests.length} generated test files${skippedNote}.`));
              }
              console.log(`\n  Coverage Estimate: ${chalk.yellow(generated.coverageEstimate == null ? 'Unmeasured' : generated.coverageEstimate + '%')}`);
              if (generated.patternsUsed.length > 0) {
                console.log(`  Patterns Used: ${chalk.cyan(generated.patternsUsed.join(', '))}`);
              }
              if (options.save === false) {
                console.log(chalk.gray('  --no-save: no generated test files were written.'));
              }
            }
          } else {
            // A rejected generation (including fixtures the domain refuses,
            // e.g. an unknown export) must not exit 0 (#795).
            console.error(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            failJson(result.error?.message || 'Unknown error');
            await cleanupAndExit(1);
          }

        } else if (action === 'execute') {
          console.log(chalk.blue(`\n Executing tests in ${target || 'current directory'}...\n`));

          const testExecAPI = await context.kernel!.getDomainAPIAsync!<{
            runTests(request: { testFiles: string[]; framework?: string; parallel?: boolean; retryCount?: number; projectRoot?: string }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          }>('test-execution');

          if (!testExecAPI) {
            console.log(chalk.red('Test execution domain not available'));
            failJson('Test execution domain not available');
            process.exitCode = 1;
            return;
          }

          // #1272: the same projectRoot check as MCP test_execute_parallel.
          let projectRoot: string | undefined;
          if (options.projectRoot !== undefined) {
            const checked = await requireRunProjectRoot('test execute', options.projectRoot);
            if (!checked.success) {
              console.error(chalk.red(`Failed: ${checked.error.message}`));
              failJson(checked.error.message);
              return cleanupAndExit(1);
            }
            projectRoot = checked.value;
          }

          const path = await import('path');
          const targetPath = path.resolve(projectRoot ?? '.', target || '.');

          // Fix #280: Use shared file discovery supporting all languages
          const discoveredTestFiles = walkSourceFiles(targetPath, { testsOnly: true });
          let testFiles = filterTestFilesForFramework(discoveredTestFiles, options.framework);

          if (testFiles.length === 0) {
            if (docFormat === 'json') out.emit(toJSON(testRunNoTestsDocument(targetPath)), options.output);
            else console.log(chalk.yellow('No test files found'));
            return;
          }
          if (projectRoot) {
            const confined = await requireTestRunTargets('test execute', testFiles, projectRoot);
            if (!confined.success) {
              console.error(chalk.red(`Failed: ${confined.error.message}`));
              failJson(confined.error.message);
              return cleanupAndExit(1);
            }
            testFiles = confined.value.testFiles;
          }

          console.log(chalk.gray(`  Found ${testFiles.length} test files\n`));

          const result = await testExecAPI.runTests({
            testFiles,
            // #1272: only an explicit --framework overrides the project's config.
            framework: testCmd.getOptionValueSource('framework') === 'default' ? undefined : options.framework,
            parallel: true,
            ...(projectRoot ? { projectRoot } : {}),
            // #1170: the same default as MCP test_execute_parallel.
            retryCount: DEFAULT_TEST_RETRY_COUNT,
          });

          if (result.success && result.value) {
            const run = result.value as TestRunSummary;
            const format = options.format as OutputFormat;
            const total = run.passed + run.failed + run.skipped;
            await context.kernel!.memory.set('test-run:latest', {
              passed: run.passed,
              failed: run.failed,
              skipped: run.skipped,
              duration: run.duration,
              measuredAt: new Date().toISOString(),
            }, { namespace: 'test-execution', persist: true });
            // #1027 NB1: the shared run-scoped writer (same as test_execute_parallel),
            // stamped with this run's id so it pairs with the run's own coverage.
            await writeTestRunEvidence(context.kernel!.memory, {
              runId: run.runId, passed: run.passed, failed: run.failed, skipped: run.skipped,
            }, { source: 'aqe test execute' });

            if (format === 'json') {
              out.emit(toJSON(run), options.output);
            } else if (format === 'junit') {
              out.emit(toJUnit(run), options.output);
            } else if (format === 'markdown') {
              out.emit(testRunToMarkdown(run), options.output);
            } else {
              // Default text output
              console.log(chalk.green(`Test run complete`));
              console.log(`\n  Results:`);
              console.log(`    Total: ${chalk.white(total)}`);
              console.log(`    Passed: ${chalk.green(run.passed)}` +
                (run.flaky ? ` (${chalk.yellow(run.flaky)} flaky: passed on a retry)` : ''));
              console.log(`    Failed: ${chalk.red(run.failed)}`);
              console.log(`    Skipped: ${chalk.yellow(run.skipped)}`);
              console.log(`    Duration: ${chalk.cyan(run.duration + 'ms')}`);
              if (run.retries) {
                const unmatched = run.retries.tests.filter(t => t.unmatched).length;
                console.log(`    Retries: ${chalk.white(run.retries.totalRetries)} run, ` +
                  `${chalk.green(run.retries.nowPassing)} now passing, ${chalk.red(run.retries.stillFailing)} still failing` +
                  (unmatched > 0 ? `, ${chalk.yellow(unmatched)} matched no test` : ''));
              }
            }

            // Exit codes: 1 = failures, 2 = >20% skipped, 0 = all good
            if (run.failed > 0) {
              await cleanupAndExit(1);
            }
            if (total > 0 && run.skipped / total > 0.2) {
              await cleanupAndExit(2);
            }
          } else {
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            await cleanupAndExit(1);
          }
        } else if (action === 'schedule') {
          const format = options.format as OutputFormat;
          if (format === 'text') {
            console.log(chalk.blue(`\n Running test schedule pipeline...\n`));
          }

          const { TestScheduleTool } = await import('../../mcp/tools/test-execution/schedule.js');
          const tool = new TestScheduleTool();
          const result = await tool.invoke({
            cwd: target || process.cwd(),
            gitRef: options.gitRef,
            useGitAware: options.gitAware !== false,
            trackFlaky: options.flaky !== false,
          });

          if (result.success && result.data) {
            const data = result.data;
            if (format === 'json') {
              out.emit(toJSON(data), options.output);
            } else {
              console.log(chalk.green(` Schedule complete\n`));
              console.log(`  Phases: ${chalk.white(data.phases.length)}`);
              for (const phase of data.phases) {
                const passColor = phase.failed === 0 ? chalk.green : chalk.red;
                console.log(`    ${chalk.cyan(phase.phaseName)}: ${passColor(`${phase.passed}/${phase.totalTests} passed`)} (${phase.durationMs}ms)`);
              }
              console.log(`\n  Git-aware: ${data.gitAware.enabled ? chalk.green(`yes (${data.gitAware.selectedTests} selected)`) : chalk.gray('disabled')}`);
              console.log(`  Duration: ${chalk.cyan(data.totalDuration + 'ms')}`);
              console.log(`\n  ${data.summary}`);
            }
          } else {
            // #1681: a schedule where no phase ran is a failure in every format.
            if (format === 'json') {
              out.emit(toJSON({ success: false, error: result.error || 'Unknown error' }), options.output);
            } else {
              console.log(chalk.red(`Failed: ${result.error || 'Unknown error'}`));
            }
            await cleanupAndExit(1);
          }

        } else if (action === 'load') {
          const format = options.format as OutputFormat;
          const agents = parseInt(options.agents, 10) || 10;
          const duration = parseInt(options.duration, 10) || 30000;
          const profile = options.profile as 'light' | 'medium' | 'heavy';
          const mockMode = !options.real;

          if (format === 'text') {
            console.log(chalk.blue(`\n Running load test: ${agents} agents, ${profile} profile, ${duration}ms${mockMode ? ' (mock)' : ' (real)'}...\n`));
          }

          const { LoadTestTool } = await import('../../mcp/tools/test-execution/load-test.js');
          const tool = new LoadTestTool();
          const result = await tool.invoke({
            targetAgents: agents,
            profile,
            durationMs: duration,
            mockMode,
          });

          if (result.success && result.data) {
            const data = result.data;
            if (format === 'json') {
              out.emit(toJSON(data), options.output);
            } else {
              const statusColor = data.passed ? chalk.green : chalk.red;
              console.log(statusColor(` Load test ${data.passed ? 'PASSED' : 'FAILED'}\n`));
              console.log(`  Profile: ${chalk.cyan(data.profile)} (${data.mockMode ? 'mock' : 'real'})`);
              console.log(`  Agents: ${chalk.white(data.targetAgents)}`);
              console.log(`  Duration: ${chalk.cyan(data.duration + 'ms')}`);
              console.log(`  Bottlenecks: ${data.bottleneckCount > 0 ? chalk.red(data.bottleneckCount) : chalk.green('none')}`);
              if (data.report.hasCritical) {
                console.log(chalk.red(`  CRITICAL bottlenecks detected!`));
              }
              console.log(`\n  ${data.summary}`);
            }

            if (!data.passed) {
              await cleanupAndExit(1);
            }
          } else {
            console.log(chalk.red(`Failed: ${result.error || 'Unknown error'}`));
          }

        } else {
          console.log(chalk.red(`\nUnknown action: ${action}. Use: generate, execute, schedule, or load\n`));
          await cleanupAndExit(1);
        }

        if (!out.emitted) console.log('');
        await cleanupAndExit(0);

      } catch (error) {
        console.error(chalk.red('\nFailed:'), error);
        failJson(error instanceof Error ? error.message : String(error));
        await cleanupAndExit(1);
      } finally {
        out.restore();
      }
    });

  return testCmd;
}
