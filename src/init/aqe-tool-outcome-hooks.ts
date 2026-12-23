/**
 * The Claude Code hooks that record AQE learning outcomes (#1507), shared by
 * `aqe init` (phases/07-hooks.ts) and the init wizard (init-wizard-hooks.ts).
 *
 * Each command passes `--from-hook-payload`: the CLI reads the hook event
 * JSON on stdin and derives `--outcome` only where the payload observably
 * reports it (src/cli/commands/hooks-handlers/hook-payload.ts). Claude Code
 * runs PostToolUse only after a successful tool call and PostToolUseFailure
 * after a failed one, so the same commands are registered for both events;
 * without PostToolUseFailure a failure would never be seen and only
 * successes would be learned. The `$TOOL_INPUT_*` arguments are kept for
 * hosts that set them; empty, the CLI takes the values from the payload.
 */

const SHIM = 'node "${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/aqe-hook.cjs"';

export const AQE_EDIT_TOOL_MATCHER = '^(Write|Edit|MultiEdit)$';
export const AQE_TASK_TOOL_MATCHER = '^(Task|Agent)$';

export const AQE_PRE_TASK_COMMAND =
  `${SHIM} pre-task --description "$TOOL_INPUT_prompt" --from-hook-payload --json`;
export const AQE_POST_EDIT_COMMAND =
  `${SHIM} post-edit --file "$TOOL_INPUT_file_path" --from-hook-payload --json`;
export const AQE_POST_COMMAND_COMMAND =
  `${SHIM} post-command --command "$TOOL_INPUT_command" --from-hook-payload --json`;
export const AQE_POST_TASK_COMMAND =
  `${SHIM} post-task --task-id "$TOOL_RESULT_agent_id" --agent "$TOOL_INPUT_subagent_type" ` +
  `--description "$TOOL_INPUT_prompt" --from-hook-payload --json`;

interface HookCommand {
  type: 'command';
  command: string;
  timeout: number;
  continueOnError: boolean;
}

interface HookGroup {
  matcher: string;
  hooks: HookCommand[];
}

function group(matcher: string, command: string): HookGroup {
  return { matcher, hooks: [{ type: 'command', command, timeout: 5, continueOnError: true }] };
}

function outcomeGroups(): HookGroup[] {
  return [
    group(AQE_EDIT_TOOL_MATCHER, AQE_POST_EDIT_COMMAND),
    group('^Bash$', AQE_POST_COMMAND_COMMAND),
    group(AQE_TASK_TOOL_MATCHER, AQE_POST_TASK_COMMAND),
  ];
}

/** PreToolUse task routing; its tool_use_id keys the task's bridge entry. */
export function aqePreTaskHookGroup(): HookGroup {
  return group(AQE_TASK_TOOL_MATCHER, AQE_PRE_TASK_COMMAND);
}

/** PostToolUse and PostToolUseFailure outcome hooks (fresh objects per call). */
export function aqeToolOutcomeHooks(): { PostToolUse: HookGroup[]; PostToolUseFailure: HookGroup[] } {
  return { PostToolUse: outcomeGroups(), PostToolUseFailure: outcomeGroups() };
}
