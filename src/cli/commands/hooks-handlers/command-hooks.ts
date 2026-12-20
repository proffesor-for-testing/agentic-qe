/**
 * Agentic QE v3 - Command Hooks (guard, pre-command, post-command)
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * Handles file guardian and Bash command lifecycle hooks.
 */

import { Command } from 'commander';
import { readConfinedTextSync } from '../../../shared/io/confined-read.js';
import { randomUUID } from 'node:crypto';
import chalk from 'chalk';
import path from 'node:path';
import { QE_HOOK_EVENTS } from '../../../learning/qe-hooks.js';
import { findProjectRoot, getUnifiedMemory } from '../../../kernel/unified-memory.js';
import {
  applyHookBusyTimeout,
  getHooksSystem,
  createHybridBackendWithTimeout,
  incrementDreamExperience,
  persistCommandExperience,
  printJson,
  printSuccess,
  printError,
  readStdinJsonEvent,
} from './hooks-shared.js';
import { parseHookPayload, payloadInputString, resolveHookOutcome } from './hook-payload.js';
import { commandFromFlag, evaluateCommand, isStrictCommandGuard } from './command-guard.js';
import {
  ToolLoopGuardrail,
  createProjectToolLoopGuardrail,
  type ToolLoopCheck,
} from './tool-loop-guardrail.js';
import {
  HOOK_OBSERVED_OUTCOME_BASIS,
  OBSERVED_HOOK_COMMAND_SOURCE,
} from '../../../learning/hook-outcome-provenance.js';

/**
 * Detect test framework from a Bash command. Returns null when no recognized
 * framework is invoked.
 */
function detectTestFramework(command: string): string | null {
  if (/\bjest\b/i.test(command)) return 'jest';
  if (/\bvitest\b/i.test(command)) return 'vitest';
  if (/\bpytest\b/i.test(command)) return 'pytest';
  if (/\bmocha\b/i.test(command)) return 'mocha';
  return null;
}

/**
 * Persist test_outcomes (patch 070) and coverage_sessions (patch 170) for a
 * test-framework command. Best-effort — failures are logged at debug level.
 * Exported for tests.
 *
 * #1501: call this only for an OBSERVED outcome (`post-command --outcome`).
 */
export async function persistTestAndCoverage(opts: {
  command: string;
  framework: string;
  success: boolean;
  durationMs: number;
}): Promise<void> {
  try {
    const um = getUnifiedMemory();
    if (!um.isInitialized()) {
      await um.initialize();
    }
    const db = um.getDatabase();
    applyHookBusyTimeout(db);

    const language = opts.framework === 'pytest' ? 'python' : 'javascript';
    const cmdSlug = opts.command.split(/\s+/).slice(0, 3).join('-').slice(0, 80);

    db.prepare(`
      INSERT INTO test_outcomes (
        id, test_id, test_name, generated_by, framework, language, domain,
        passed, execution_time_ms, maintainability_score, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'test-execution',
                ?, ?, 0.5, datetime('now'))
    `).run(
      `to-${Date.now()}-${randomUUID().slice(0, 8)}`,
      `cmd:${cmdSlug}`,
      opts.command.slice(0, 200),
      // #1501: marks an observed result; the legacy 'cli-hook-post-command'
      // rows hold the installed hook's constant success.
      OBSERVED_HOOK_COMMAND_SOURCE,
      opts.framework,
      language,
      opts.success ? 1 : 0,
      opts.durationMs,
    );

    // Patch 170: parse Istanbul coverage summary if it exists. Reuses the
    // previous after_* values as before_* so coverage delta is calculable.
    try {
      // #1337: confined to the directory it is read from, so a FIFO cannot
      // hang the hook and a summary symlinked out of it is not read.
      const summaryPath = path.join(process.cwd(), 'coverage', 'coverage-summary.json');
      let summaryText: string | null = null;
      try {
        summaryText = readConfinedTextSync(summaryPath, { projectRoot: process.cwd(), outsideRoot: 'allow' });
      } catch {
        // Missing or refused: no coverage session to record.
      }
      if (summaryText !== null) {
        const summary = JSON.parse(summaryText) as {
          total?: {
            lines?: { pct?: number };
            branches?: { pct?: number };
            functions?: { pct?: number };
          };
        };
        const total = summary.total ?? {};
        const afterLines = Number(total.lines?.pct ?? 0);
        const afterBranches = Number(total.branches?.pct ?? 0);
        const afterFunctions = Number(total.functions?.pct ?? 0);

        const prev = db.prepare(`
          SELECT after_lines, after_branches, after_functions
          FROM coverage_sessions
          WHERE target_path = ?
          ORDER BY created_at DESC
          LIMIT 1
        `).get(process.cwd()) as
          | { after_lines: number; after_branches: number; after_functions: number }
          | undefined;

        const nowIso = new Date().toISOString();
        db.prepare(`
          INSERT INTO coverage_sessions (
            id, target_path, agent_id, technique,
            before_lines, before_branches, before_functions,
            after_lines, after_branches, after_functions,
            tests_generated, tests_passed, duration_ms,
            started_at, completed_at
          ) VALUES (?, ?, 'cli-hook-post-command', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
        `).run(
          `cs-${Date.now()}-${randomUUID().slice(0, 8)}`,
          process.cwd(),
          opts.framework,
          prev?.after_lines ?? 0,
          prev?.after_branches ?? 0,
          prev?.after_functions ?? 0,
          afterLines,
          afterBranches,
          afterFunctions,
          opts.success ? 1 : 0,
          opts.durationMs,
          nowIso,
          nowIso,
        );
      }
    } catch (covErr) {
      console.error(chalk.dim(`[hooks] coverage_sessions: ${covErr instanceof Error ? covErr.message : 'unknown'}`));
    }
  } catch (error) {
    console.error(chalk.dim(`[hooks] test_outcomes: ${error instanceof Error ? error.message : 'unknown'}`));
  }
}

/**
 * A PreToolUse deny: `permissionDecision: "deny"` with its reason (JSON), or
 * an error line.
 */
function printPreToolDeny(json: boolean | undefined, reason: string, message: string): void {
  if (json) {
    printJson({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    });
  } else {
    printError(message);
  }
}

/**
 * A PreToolUse result with NO permission decision (#1653). `allow` would
 * skip Claude Code's permission prompt for the call; a guard that finds
 * nothing wrong must leave that decision to the host. Optional context is
 * passed as `additionalContext`.
 */
function printPreToolNoDecision(additionalContext?: string): void {
  const hookSpecificOutput: Record<string, unknown> = { hookEventName: 'PreToolUse' };
  if (additionalContext) hookSpecificOutput.additionalContext = additionalContext;
  printJson({ hookSpecificOutput });
}

/**
 * Register guard, pre-command, and post-command subcommands on the hooks command.
 */
export function registerCommandHooks(hooks: Command): void {
  // -------------------------------------------------------------------------
  // guard: File guardian - block edits to protected files (PreToolUse)
  // -------------------------------------------------------------------------
  hooks
    .command('guard')
    .description('File guardian - block edits to protected files')
    .requiredOption('-f, --file <path>', 'File path to check')
    .option('--json', 'Output as JSON (required for hook API)')
    .action(async (options) => {
      try {
        const filePath = options.file || '';
        const normalizedPath = filePath.replace(/\\/g, '/');

        // Protected file patterns
        const protectedPatterns: Array<{ pattern: RegExp; reason: string }> = [
          { pattern: /^\.env($|\.)/, reason: 'Environment file contains secrets' },
          { pattern: /\.env\.[a-zA-Z]+$/, reason: 'Environment file contains secrets' },
          { pattern: /\.lock$/, reason: 'Lock files are auto-generated' },
          { pattern: /(^|\/)node_modules\//, reason: 'node_modules is managed by package manager' },
          { pattern: /(^|\/)\.agentic-qe\/memory\.db/, reason: 'AQE memory database must not be directly edited' },
          { pattern: /(^|\/)\.agentic-qe\/memory\.db-wal$/, reason: 'AQE WAL file must not be directly edited' },
          { pattern: /(^|\/)\.agentic-qe\/memory\.db-shm$/, reason: 'AQE shared memory file must not be directly edited' },
        ];

        const match = protectedPatterns.find(p => p.pattern.test(normalizedPath));

        if (match) {
          // Deny - use Claude Code hookSpecificOutput API format
          if (options.json) {
            printJson({
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: `Protected file: ${match.reason} (${filePath})`,
              },
            });
          } else {
            printError(`Blocked: ${match.reason} (${filePath})`);
          }
        } else {
          // Not protected: no permission decision, so the host's own
          // permission rules and prompts still apply (#1653).
          if (options.json) {
            printPreToolNoDecision();
          } else {
            printSuccess(`Allowed: ${filePath}`);
          }
        }

        return;
      } catch {
        // Fail-open on error: no decision
        if (options.json) printPreToolNoDecision();
        return;
      }
    });

  // -------------------------------------------------------------------------
  // pre-command: Dangerous-command guard (called by PreToolUse hook)
  // -------------------------------------------------------------------------
  hooks
    .command('pre-command')
    .description('Check a Bash command before it runs: deny dangerous commands, warn about risky ones')
    .option('-c, --command <cmd>', 'Command to be executed (default: tool_input.command of the hook event on stdin)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // #1653: hosts send the tool call as a JSON event on stdin; the
        // installed hook's `--command "$TOOL_INPUT_command"` is empty.
        let command = commandFromFlag(options.command);
        if (!command.trim()) {
          command = payloadInputString(parseHookPayload(await readStdinJsonEvent()), 'command');
        }

        const verdict = evaluateCommand(command, { strict: isStrictCommandGuard() });
        const warnings = [...verdict.warnings];

        // ADR-100: tool-loop circuit breaker — flag commands that keep
        // failing consecutively (state recorded by post-command). Fail-open.
        let loopCheck: ToolLoopCheck | null = null;
        if (command.trim()) {
          try {
            loopCheck = createProjectToolLoopGuardrail(findProjectRoot()).check(command);
          } catch { /* guardrail must never break the hook */ }
        }

        if (loopCheck && loopCheck.verdict === 'block' && ToolLoopGuardrail.isStrict()) {
          // Strict mode: deny like a dangerous command
          printPreToolDeny(options.json, `Tool-loop breaker (AQE_STRICT_TOOL_LOOP): ${loopCheck.hint}`,
            `Blocked by tool-loop breaker: ${loopCheck.hint}`);
          return;
        }
        if (loopCheck && loopCheck.verdict === 'block') {
          warnings.push(`🛑 TOOL-LOOP BREAKER: ${loopCheck.hint}`);
        } else if (loopCheck && loopCheck.verdict === 'warn') {
          warnings.push(`Tool-loop breaker: ${loopCheck.hint}`);
        }

        if (verdict.denied) {
          printPreToolDeny(options.json, `Dangerous command blocked: ${verdict.denied.reason}`,
            `Blocked: ${verdict.denied.reason}`);
          return;
        }

        // Not blocked: no permission decision, so the host's own permission
        // rules and prompts still apply (#1653). Warnings go back as context.
        if (options.json) {
          printPreToolNoDecision(warnings.length > 0 ? `Warnings: ${warnings.join('; ')}` : undefined);
        } else if (warnings.length > 0) {
          console.log(chalk.yellow('\n⚠️  Command Warnings:'));
          warnings.forEach(w => console.log(chalk.yellow(`  - ${w}`)));
        }
        return;
      } catch {
        // Fail-open on error: no decision
        if (options.json) printPreToolNoDecision();
        return;
      }
    });

  // -------------------------------------------------------------------------
  // post-command: Record command outcome (called by PostToolUse hook)
  // -------------------------------------------------------------------------
  hooks
    .command('post-command')
    .description('Record Bash command outcome')
    .option('-c, --command <cmd>', 'Command that was executed')
    .option('--outcome <result>', 'Observed command result: success | failure. Only this records a command outcome for learning (#1501)')
    .option('--success [bool]', 'Deprecated and ignored: installed hooks passed a constant "true". Use --outcome (#1501)')
    .option('--exit-code <code>', 'Command exit code (reported only; pass --outcome to record a result)')
    .option('--from-hook-payload', 'Read the Claude Code hook event on stdin: the command, and the outcome where it is observable (#1507)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // #1501 (as #1481/#1493 for post-task): the installed PostToolUse
        // hook ran `post-command ... --success true` after every command and
        // --success defaulted to true, so it is no observed result. Only
        // --outcome is, or (#1507) what the hook payload observably reports;
        // without either no learning stream records anything.
        const payload = options.fromHookPayload ? parseHookPayload(await readStdinJsonEvent()) : null;
        const { observed, basis: outcomeBasis } = resolveHookOutcome(options, payload);
        const success: boolean | null = observed === null ? null : observed === 'success';
        const parsedExit = options.exitCode !== undefined ? parseInt(options.exitCode, 10) : NaN;
        const exitCode = Number.isFinite(parsedExit) ? parsedExit : (success === null ? null : (success ? 0 : 1));
        const command = (options.command || payloadInputString(payload, 'command')).substring(0, 200);

        // Determine if this is a test/build/lint command for richer learning
        const isTestCmd = /\b(test|vitest|jest|pytest|mocha)\b/i.test(command);
        const isBuildCmd = /\b(build|compile|tsc)\b/i.test(command);
        const isLintCmd = /\b(lint|eslint|prettier)\b/i.test(command);

        let patternsLearned = 0;
        let experienceRecorded = false;

        if (success !== null) {
          try {
            // ADR-100: feed the tool-loop breaker — success resets, failure
            // increments. Synchronous sidecar write; fail-open. #1501: only an
            // observed result counts; a constant success only ever reset it.
            try {
              createProjectToolLoopGuardrail(findProjectRoot()).record(command, success);
            } catch { /* guardrail must never break the hook */ }

            const { reasoningBank } = await getHooksSystem();

            // For test commands, emit TestExecutionResult for pattern learning
            if (isTestCmd) {
              const { hookRegistry } = await getHooksSystem();
              await hookRegistry.emit(QE_HOOK_EVENTS.TestExecutionResult, {
                runId: `cmd-${Date.now()}`,
                patternId: `cmd:test:${command.split(/\s+/).slice(0, 3).join('-')}`,
                passed: success ? 1 : 0,
                failed: success ? 0 : 1,
                duration: 0,
                flaky: false,
              });
            }

            // Record outcome for all commands
            const cmdSlug = command.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 80);
            const domain = isTestCmd ? 'test-execution' : isBuildCmd ? 'code-intelligence' : isLintCmd ? 'quality-assessment' : 'code-intelligence';
            await reasoningBank.recordOutcome({
              patternId: `cmd:${cmdSlug}`,
              success,
              // #1129 / #1501: the hook caller observed this result
              metrics: { executionTimeMs: 0, outcome: 'measured', outcomeBasis: HOOK_OBSERVED_OUTCOME_BASIS },
              feedback: `Command: ${command}, exit: ${exitCode ?? 'unknown'}`,
            });
            patternsLearned = 1;

            // Persist as captured experience — gated to test/build/lint commands
            // so non-test Bash (git, ls, etc.) doesn't flood captured_experiences
            // with low-success-rate noise that dilutes pattern signal.
            // reasoningBank.recordOutcome above is the broader metric path and
            // stays unconditional.
            if (isTestCmd || isBuildCmd || isLintCmd) {
              await persistCommandExperience({
                task: `bash: ${command}`,
                agent: 'cli-hook',
                domain,
                success,
                source: OBSERVED_HOOK_COMMAND_SOURCE,
              });
              experienceRecorded = true;
            }

            // Patches 070 + 170: when a recognized test framework ran, write
            // test_outcomes and (if Istanbul coverage summary is present) a
            // coverage_sessions row. Best-effort.
            const framework = detectTestFramework(command);
            if (framework) {
              await persistTestAndCoverage({
                command,
                framework,
                success,
                durationMs: 0, // post-command does not currently track exec time
              });
            }

            // Increment dream experience counter
            const projectRoot = findProjectRoot();
            const dataDir = path.join(projectRoot, '.agentic-qe');
            const memoryBackend = await createHybridBackendWithTimeout(dataDir);
            await incrementDreamExperience(memoryBackend);
          } catch (initError) {
            console.error(chalk.dim(`[hooks] post-command learning: ${initError instanceof Error ? initError.message : 'unknown'}`));
          }
        }

        if (options.json) {
          printJson({
            success: true,
            command: command.substring(0, 100),
            // null when no result was observed (#1501)
            commandSuccess: success,
            outcomeObserved: success !== null,
            outcomeBasis,
            exitCode,
            patternsLearned,
            experienceRecorded,
          });
        }
        // Silent in non-JSON mode to avoid cluttering output

        return;
      } catch (error) {
        if (options.json) {
          printJson({ success: false, error: error instanceof Error ? error.message : 'unknown' });
        }
        return;
      }
    });
}
