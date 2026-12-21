/**
 * Agentic QE v3 - Editing Hooks (pre-edit, post-edit)
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * Handles file editing lifecycle hooks for pattern learning.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import path from 'node:path';
import { QE_HOOK_EVENTS } from '../../../learning/qe-hooks.js';
import { findProjectRoot } from '../../../kernel/unified-memory.js';
import {
  getHooksSystem,
  createHybridBackendWithTimeout,
  incrementDreamExperience,
  persistCommandExperience,
  printJson,
  printSuccess,
  printError,
  printGuidance,
  readStdinJsonEvent,
  extractFilePathFromEvent,
} from './hooks-shared.js';
import { parseHookPayload, payloadInputString, resolveHookOutcome } from './hook-payload.js';
import {
  HOOK_OBSERVED_OUTCOME_BASIS,
  OBSERVED_HOOK_EDIT_SOURCE,
} from '../../../learning/hook-outcome-provenance.js';
import { stripUnsafeText } from '../../../shared/security/untrusted-text.js';
import { evaluateFilePath, fileFromFlag, isStrictFileGuard } from './file-guard.js';

/** Commander's message for a missing --file, kept for callers that match it. */
const MISSING_FILE_ERROR = "required option '-f, --file <path>' not specified";

/**
 * The edited file from a hook event on stdin: `tool_input.file_path` (or the
 * older `toolInput`/camelCase shapes), then `notebook_path` (#1668).
 */
function filePathFromEvent(rawEvent: string): string {
  return extractFilePathFromEvent(rawEvent)
    || payloadInputString(parseHookPayload(rawEvent), 'notebook_path');
}

/**
 * Whether pre-edit applies the file guardian (#1670). The Codex and
 * Antigravity adapters call pre-edit with the edit on stdin and no --file,
 * and nothing else guards their edits, so pre-edit does. The Claude Code
 * install always passes --file (empty: Claude Code sends no
 * $TOOL_INPUT_file_path) and runs `guard` as its own PreToolUse hook, so
 * guarding there too would repeat every warning. Keying on --file needs no
 * new flag in installed commands, so a settings.json written by a newer
 * `aqe init` cannot fail on an older CLI. --guard / --no-guard override it.
 */
function shouldGuard(options: { guard?: boolean; file?: unknown }): boolean {
  if (typeof options.guard === 'boolean') return options.guard;
  return options.file === undefined;
}

/** Print the missing --file error the way commander did and fail the command. */
function failMissingFile(): void {
  console.error(`error: ${MISSING_FILE_ERROR}`);
  process.exitCode = 1;
}

/**
 * Register pre-edit and post-edit subcommands on the hooks command.
 */
export function registerEditingHooks(hooks: Command): void {
  // -------------------------------------------------------------------------
  // pre-edit: Get guidance before editing a file
  // -------------------------------------------------------------------------
  hooks
    .command('pre-edit')
    .description('Get context and guidance before editing a file')
    .option('-f, --file <path>', 'File path to edit (default: tool_input.file_path of the hook event on stdin)')
    .option('-o, --operation <type>', 'Operation type: create, update, delete, refactor', 'update')
    .option('--guard', 'Apply the file guardian (default when --file is not given, as the Codex and Antigravity adapters call it)')
    .option('--no-guard', 'Skip the file guardian (default when --file is given: Claude Code runs `guard` as its own hook)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const guard = shouldGuard(options);
        // #1668: the Antigravity and Codex adapters pass the edit as a hook
        // event on stdin, without --file; Claude Code passes an empty one.
        let filePath = fileFromFlag(options.file);
        if (!filePath) filePath = filePathFromEvent(await readStdinJsonEvent());
        if (!filePath) {
          failMissingFile();
          return;
        }
        options.file = filePath;

        // #1670: the #1662 table, for hosts whose edits only reach pre-edit.
        const verdict = guard
          ? evaluateFilePath(filePath, { projectRoot: findProjectRoot(), cwd: process.cwd(), strict: isStrictFileGuard() })
          : { denied: null, warnings: [] as string[] };
        if (verdict.denied) {
          // Same deny shape as `guard` and `pre-command`; the adapters map it.
          if (options.json) {
            printJson({
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: `Protected file: ${verdict.denied.reason} (${filePath})`,
              },
            });
          } else {
            printError(`Blocked: ${verdict.denied.reason} (${filePath})`);
          }
          return;
        }
        const warning = verdict.warnings.length > 0
          ? `Warnings for ${filePath}: ${verdict.warnings.join('; ')}`
          : '';

        const { hookRegistry } = await getHooksSystem();

        const results = await hookRegistry.emit(QE_HOOK_EVENTS.PreTestGeneration, {
          targetFile: options.file,
          testType: 'unit',
          operation: options.operation,
        });

        const result = results[0] || { success: true, guidance: [], routing: null };

        if (options.json) {
          // Build additionalContext for Claude from guidance
          const guidanceLines = result.guidance || [];
          const agentHint = result.routing?.recommendedAgent
            ? `Recommended agent: ${result.routing.recommendedAgent} (${(result.routing.confidence * 100).toFixed(0)}% confidence).`
            : '';
          // #1611: guidance can carry learned-pattern hints; keep each line
          // a single clean line before it enters the model's context.
          const contextStr = [
            warning,
            agentHint,
            ...guidanceLines.map((g: unknown) => stripUnsafeText(g)),
          ].filter(Boolean).join(' ');

          printJson({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              additionalContext: contextStr || undefined,
            },
            file: options.file,
            operation: options.operation,
            patterns: result.routing?.patterns?.length || 0,
          });
        } else {
          console.log(chalk.bold('\n📝 Pre-Edit Analysis'));
          console.log(chalk.dim(`  File: ${options.file}`));
          console.log(chalk.dim(`  Operation: ${options.operation}`));
          if (warning) console.log(chalk.yellow(`  ⚠️  ${warning}`));

          if (result.routing) {
            console.log(chalk.bold('\n🎯 Recommended Agent:'), chalk.cyan(result.routing.recommendedAgent));
            console.log(chalk.dim(`  Confidence: ${(result.routing.confidence * 100).toFixed(1)}%`));
          }

          console.log(chalk.bold('\n💡 Guidance:'));
          printGuidance(result.guidance || []);
        }
        return;
      } catch (error) {
        printError(`pre-edit failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });

  // -------------------------------------------------------------------------
  // post-edit: Record editing outcome for learning
  // -------------------------------------------------------------------------
  hooks
    .command('post-edit')
    .description('Record editing outcome for pattern learning')
    .option('-f, --file <path>', 'File path that was edited (default: tool_input.file_path of the hook event on stdin)')
    .option('--outcome <result>', 'Observed edit result: success | failure. Only this records an edit outcome for learning (#1501)')
    .option('--success', 'Deprecated and ignored: installed hooks passed it after every edit. Use --outcome (#1501)')
    .option('--failure', 'Deprecated and ignored: use --outcome failure (#1501)')
    .option('--pattern-id <id>', 'Pattern ID that was applied')
    .option('--from-hook-payload', 'Read the Claude Code hook event on stdin: the file, and the outcome where it is observable (#1507)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // `--file` falls back to the Claude Code hook event JSON on stdin.
        // PostToolUse events carry `tool_input.file_path` (and older shapes use
        // `toolInput.file_path`) — without this fallback, $TOOL_INPUT_file_path
        // expansion silently produces `--file ""` and every captured experience
        // ends up tagged `edit: ` with no file path (#453). stdin is read
        // once, for both uses.
        // #1668: `--file` is optional, so the Antigravity and Codex
        // adapters (which pass none) reach this code at all.
        let filePath = fileFromFlag(options.file);
        let rawEvent = '';
        if (options.fromHookPayload || !filePath) {
          try {
            rawEvent = (await readStdinJsonEvent()) || '';
          } catch {
            // best-effort — never crash the hook host
          }
        }
        if (!filePath) filePath = filePathFromEvent(rawEvent);
        if (!filePath) {
          failMissingFile();
          return;
        }
        const payload = options.fromHookPayload ? parseHookPayload(rawEvent) : null;

        // #1501 (as #1481/#1493 for post-task): the installed PostToolUse
        // hook ran `post-edit ... --success` after every edit, whatever
        // happened, so neither --success nor --failure is an observed result.
        // Only --outcome is, or (#1507) what the hook payload observably
        // reports; without either no learning stream records anything.
        const { observed, basis: outcomeBasis } = resolveHookOutcome(options, payload);
        const success: boolean | null = observed === null ? null : observed === 'success';

        // Generate synthetic patternId from file path if none provided.
        const fileName = filePath.split('/').pop() || 'unknown';
        const isTestFile = /\.(test|spec)\.(ts|js|tsx|jsx)$/.test(fileName);
        const domain = isTestFile ? 'test-generation' : 'code-intelligence';
        const syntheticPatternId = options.patternId || `edit:${domain}:${fileName}`;

        let patternsLearned = 0;
        if (success !== null) {
          patternsLearned = await recordObservedEdit({ filePath, domain, syntheticPatternId, success });
        }

        if (options.json) {
          printJson({
            success: true,
            file: filePath,
            // null when no result was observed (#1501)
            editSuccess: success,
            outcomeObserved: success !== null,
            outcomeBasis,
            patternsLearned,
            dreamTriggered: false,
            // #1581: 'disabled-by-policy' while automatic dreams are off
            dreamReason: (await import('../../../learning/dream/dream-policy.js')).hookDreamReason(),
          });
        } else if (success === null) {
          printSuccess(`Edit outcome not observed for ${filePath || '(unknown file)'}: nothing recorded`);
          console.log(chalk.dim('  Pass --outcome success|failure (or --from-hook-payload) to record one'));
        } else {
          printSuccess(`Recorded edit outcome for ${filePath || '(unknown file)'}`);
          if (patternsLearned) {
            console.log(chalk.green(`  Patterns learned: ${patternsLearned}`));
          }
        }
        return;
      } catch (error) {
        printError(`post-edit failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

/**
 * Feed an OBSERVED edit outcome (`post-edit --outcome`) into the learning
 * streams (#1501): PostTestGeneration handlers, ReasoningBank pattern
 * outcomes, captured_experiences and the dream counter. Every step is
 * best-effort. Returns the patterns learned.
 */
async function recordObservedEdit(opts: {
  filePath: string;
  domain: string;
  syntheticPatternId: string;
  success: boolean;
}): Promise<number> {
  const { filePath, domain, syntheticPatternId, success } = opts;
  const { hookRegistry, reasoningBank } = await getHooksSystem();

  const results = await hookRegistry.emit(QE_HOOK_EVENTS.PostTestGeneration, {
    targetFile: filePath,
    success,
    patternId: syntheticPatternId,
    generatedTests: null,
    testCount: 0,
  });
  const result = results[0] || { success: true, patternsLearned: 0 };

  // Also explicitly call recordOutcome so qe_pattern_usage gets a row
  try {
    await reasoningBank.recordOutcome({
      patternId: syntheticPatternId,
      success,
      // #1129 / #1501: the hook caller observed this result
      metrics: { executionTimeMs: 0, outcome: 'measured', outcomeBasis: HOOK_OBSERVED_OUTCOME_BASIS },
      feedback: `Edit ${success ? 'succeeded' : 'failed'}: ${filePath}`,
    });
  } catch {
    // best-effort
  }

  // Persist as captured experience
  try {
    await persistCommandExperience({
      task: `edit: ${filePath}`,
      agent: 'cli-hook',
      domain,
      success,
      source: OBSERVED_HOOK_EDIT_SOURCE,
    });
  } catch {
    // best-effort
  }

  // ADR-094: post-edit bumps the experience counter but DOES NOT
  // trigger dream cycles inline. Dream cycles run in the long-lived
  // kernel (see QEKernelImpl._dreamScheduler) so the 10-second SQLite
  // write transaction doesn't block other writers from this short-lived
  // hook subprocess. The JSON output retains dreamTriggered/dreamReason
  // so existing operator scripts don't break — dreamReason now reads
  // 'deferred-to-kernel' to signal where the actual cycle runs.
  try {
    const projectRoot = findProjectRoot();
    const dataDir = path.join(projectRoot, '.agentic-qe');
    const memoryBackend = await createHybridBackendWithTimeout(dataDir);
    await incrementDreamExperience(memoryBackend);
  } catch {
    // best-effort
  }

  return result.patternsLearned || 0;
}
