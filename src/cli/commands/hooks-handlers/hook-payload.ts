/**
 * Claude Code hook payloads: observed outcomes and task identity (#1507)
 *
 * The hooks `aqe init` installs pass `--from-hook-payload`; the CLI then reads
 * the hook event JSON Claude Code writes to stdin (through
 * `readStdinJsonEvent`, which never blocks: TTY, empty or closed stdin and a
 * 500 ms timeout all return '') and derives `--outcome` from it only where the
 * result is really observable. Anything else is unobserved and records
 * nothing (#1493/#1501). A payload NEVER defaults to success.
 *
 * Claude Code events (https://code.claude.com/docs/en/hooks):
 *  - PostToolUse runs only after a tool call that completed successfully. Its
 *    payload carries `tool_name`, `tool_input`, `tool_response` and
 *    `tool_use_id`.
 *  - PostToolUseFailure runs after a failed call (a Bash command with a
 *    non-zero exit, an Edit whose old_string did not match, a rejected
 *    call). It carries `tool_name`, `tool_input`, `error` and, for an abort,
 *    `is_interrupt: true`; there is no `tool_response`.
 *
 * What counts as observed (see {@link deriveHookOutcome}):
 *  - any tool family below, PostToolUseFailure without `is_interrupt`: failure.
 *    With `is_interrupt` it is a user abort, not a result: unobserved.
 *  - any tool family, PostToolUse whose `tool_response` reports an error
 *    (`is_error`/`isError` true, `success` false, a non-empty `error`, or a
 *    Task/Agent `status` of failed/error): failure.
 *  - Bash, PostToolUse: a numeric `exit_code`/`exitCode` decides when present
 *    (Claude Code sends none today). Otherwise `interrupted: false` with a
 *    string `stdout` is a command that ran to completion and that Claude
 *    Code judged successful: success. `interrupted: true` (timeout or abort)
 *    and a `backgroundTaskId` (still running) are unobserved.
 *  - Edit/Write/MultiEdit/NotebookEdit, PostToolUse: a `tool_response` with
 *    the written `filePath` is an applied edit: success.
 *  - Task/Agent: only an explicit error (above) is observed. A completed or
 *    launched agent says nothing about whether its work succeeded.
 *  - every other tool or event, and no/invalid payload: unobserved.
 *
 * An explicit `--outcome` always wins over the payload.
 */

import { resolveObservedHookOutcome } from '../../../routing/routing-outcomes-migration.js';

export type HookPayloadOutcome = 'success' | 'failure' | null;

/** The fields of a Claude Code hook event the post-* hooks use. */
export interface HookPayload {
  readonly hookEventName: string | null;
  readonly toolName: string | null;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly toolResponse: unknown;
  /** Per tool call id; the PreToolUse and PostToolUse events of a call share it. */
  readonly toolUseId: string | null;
  /** PostToolUseFailure `error`. */
  readonly error: string | null;
  /** PostToolUseFailure `is_interrupt`. */
  readonly isInterrupt: boolean;
}

export interface DerivedHookOutcome {
  readonly outcome: HookPayloadOutcome;
  /** Why: which payload fields decided it, or why nothing was observed. */
  readonly basis: string;
}

/** Longest tool_use_id accepted; Claude Code ids are ~30 characters. */
const MAX_TOOL_USE_ID_LENGTH = 200;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TASK_TOOLS = new Set(['Task', 'Agent']);
const FAILED_TASK_STATUSES = new Set(['failed', 'error', 'errored']);

type ToolFamily = 'bash' | 'edit' | 'task' | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function toolFamily(toolName: string | null): ToolFamily {
  if (toolName === 'Bash') return 'bash';
  if (toolName && EDIT_TOOLS.has(toolName)) return 'edit';
  if (toolName && TASK_TOOLS.has(toolName)) return 'task';
  return null;
}

/**
 * Parse a hook event from stdin text. Returns null for empty text, text that
 * is not a JSON object (a leading BOM is allowed), or invalid JSON. Never
 * throws.
 */
export function parseHookPayload(raw: string | null | undefined): HookPayload | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text.startsWith('{')) return null;
  let event: unknown;
  try {
    event = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(event)) return null;
  const toolUseId = nonEmptyString(event.tool_use_id);
  return {
    hookEventName: nonEmptyString(event.hook_event_name),
    toolName: nonEmptyString(event.tool_name),
    toolInput: isRecord(event.tool_input) ? event.tool_input : {},
    toolResponse: event.tool_response,
    toolUseId: toolUseId && toolUseId.length <= MAX_TOOL_USE_ID_LENGTH ? toolUseId : null,
    error: nonEmptyString(event.error),
    isInterrupt: event.is_interrupt === true,
  };
}

/** A `tool_response` that itself reports a failure, or null. */
function responseErrorBasis(response: unknown, family: ToolFamily): string | null {
  if (!isRecord(response)) return null;
  if (response.is_error === true || response.isError === true) return 'tool_response.is_error';
  if (response.success === false) return 'tool_response.success=false';
  if (nonEmptyString(response.error)) return 'tool_response.error';
  if (family === 'task' && typeof response.status === 'string'
    && FAILED_TASK_STATUSES.has(response.status.toLowerCase())) {
    return `tool_response.status=${response.status}`;
  }
  return null;
}

function bashOutcome(response: unknown): DerivedHookOutcome {
  if (!isRecord(response)) return { outcome: null, basis: 'bash-no-tool-response' };
  const exit = typeof response.exit_code === 'number' ? response.exit_code
    : typeof response.exitCode === 'number' ? response.exitCode : null;
  if (exit !== null && Number.isFinite(exit)) {
    return { outcome: exit === 0 ? 'success' : 'failure', basis: `tool_response.exit_code=${exit}` };
  }
  if (response.interrupted === true) return { outcome: null, basis: 'bash-interrupted' };
  if (nonEmptyString(response.backgroundTaskId)) return { outcome: null, basis: 'bash-backgrounded' };
  if (response.interrupted === false && typeof response.stdout === 'string') {
    return { outcome: 'success', basis: 'post-tool-use-bash-completed' };
  }
  return { outcome: null, basis: 'bash-no-result-fields' };
}

function editOutcome(response: unknown): DerivedHookOutcome {
  if (isRecord(response) && (nonEmptyString(response.filePath) || nonEmptyString(response.file_path))) {
    return { outcome: 'success', basis: 'post-tool-use-edit-applied' };
  }
  return { outcome: null, basis: 'edit-no-file-path' };
}

/**
 * The observed outcome of a hook event (see the module comment for the
 * mapping). Never returns success without positive evidence.
 */
export function deriveHookOutcome(payload: HookPayload | null): DerivedHookOutcome {
  if (!payload) return { outcome: null, basis: 'no-payload' };
  const family = toolFamily(payload.toolName);
  if (!family) return { outcome: null, basis: `tool-not-observable:${payload.toolName ?? 'none'}` };

  if (payload.hookEventName === 'PostToolUseFailure') {
    if (payload.isInterrupt) return { outcome: null, basis: 'post-tool-use-failure-interrupt' };
    return { outcome: 'failure', basis: 'post-tool-use-failure' };
  }
  if (payload.hookEventName !== 'PostToolUse') {
    return { outcome: null, basis: `event-not-observable:${payload.hookEventName ?? 'none'}` };
  }

  const errorBasis = responseErrorBasis(payload.toolResponse, family);
  if (errorBasis) return { outcome: 'failure', basis: errorBasis };
  if (family === 'bash') return bashOutcome(payload.toolResponse);
  if (family === 'edit') return editOutcome(payload.toolResponse);
  return { outcome: null, basis: 'task-success-not-observable' };
}

export interface ResolvedHookOutcome {
  readonly observed: HookPayloadOutcome;
  readonly basis: string;
}

/**
 * The outcome a post-* hook records: an explicit `--outcome` first, then,
 * with `--from-hook-payload`, the payload's observed outcome. Throws for an
 * invalid `--outcome`, like resolveObservedHookOutcome.
 */
export function resolveHookOutcome(
  options: { outcome?: unknown; fromHookPayload?: unknown },
  payload: HookPayload | null,
): ResolvedHookOutcome {
  const explicit = resolveObservedHookOutcome(options);
  if (explicit !== null) return { observed: explicit, basis: 'outcome-flag' };
  if (!options.fromHookPayload) return { observed: null, basis: 'no-outcome-flag' };
  const derived = deriveHookOutcome(payload);
  return { observed: derived.outcome, basis: derived.basis };
}

/** A string field of `tool_input`, or ''. */
export function payloadInputString(payload: HookPayload | null, ...keys: string[]): string {
  if (!payload) return '';
  for (const key of keys) {
    const value = nonEmptyString(payload.toolInput[key]);
    if (value) return value;
  }
  return '';
}
