/**
 * #1507: the Claude Code hook payload parser and its observed-outcome
 * mapping. A payload never defaults to success; only fields that report a
 * result decide one.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveHookOutcome,
  parseHookPayload,
  payloadInputString,
  resolveHookOutcome,
} from '../../../../src/cli/commands/hooks-handlers/hook-payload.js';
import { taskBridgeKey } from '../../../../src/cli/commands/hooks-handlers/task-hooks.js';

const event = (fields: Record<string, unknown>) => JSON.stringify({
  session_id: 's', transcript_path: '/t', cwd: '/p', ...fields,
});
const outcomeOf = (fields: Record<string, unknown>) => deriveHookOutcome(parseHookPayload(event(fields))).outcome;

const BASH_OK = { stdout: 'ok\n', stderr: '', interrupted: false, isImage: false, noOutputExpected: false };

describe('parseHookPayload', () => {
  it.each([
    ['empty', ''],
    ['whitespace', '  \n'],
    ['not JSON', 'npm test'],
    ['truncated JSON', '{"tool_name":"Bash"'],
    ['a JSON array', '[1,2]'],
    ['a JSON string', '"x"'],
    ['null', 'null'],
  ])('returns null for %s', (_name, raw) => {
    expect(parseHookPayload(raw)).toBeNull();
  });

  it('returns null for a non-string value', () => {
    expect(parseHookPayload(undefined)).toBeNull();
    expect(parseHookPayload(null)).toBeNull();
  });

  it('reads the hook fields, allowing a BOM', () => {
    const p = parseHookPayload('\uFEFF' + event({
      hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' },
      tool_response: BASH_OK, tool_use_id: 'toolu_01',
    }));
    expect(p).toMatchObject({
      hookEventName: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'ls' },
      toolUseId: 'toolu_01', error: null, isInterrupt: false,
    });
    expect(payloadInputString(p, 'command')).toBe('ls');
    expect(payloadInputString(p, 'missing')).toBe('');
    expect(payloadInputString(null, 'command')).toBe('');
  });

  it('drops a non-object tool_input and an empty or oversized tool_use_id', () => {
    expect(parseHookPayload(event({ tool_input: 'x', tool_use_id: '' }))).toMatchObject({ toolInput: {}, toolUseId: null });
    expect(parseHookPayload(event({ tool_use_id: 'x'.repeat(201) }))?.toolUseId).toBeNull();
    expect(parseHookPayload(event({ tool_use_id: 42 }))?.toolUseId).toBeNull();
  });
});

describe('deriveHookOutcome: Bash', () => {
  const post = (tool_response: unknown) => outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response });

  it('a completed PostToolUse command is a success', () => {
    expect(post(BASH_OK)).toBe('success');
    expect(post({ ...BASH_OK, returnCodeInterpretation: 'No matches found' })).toBe('success');
  });

  it('PostToolUseFailure is a failure, unless it was an interrupt', () => {
    expect(outcomeOf({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'Exit code 1' })).toBe('failure');
    expect(outcomeOf({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'x', is_interrupt: true })).toBeNull();
  });

  it('an exit code decides when present', () => {
    expect(post({ ...BASH_OK, exit_code: 0 })).toBe('success');
    expect(post({ ...BASH_OK, exit_code: 2 })).toBe('failure');
    expect(post({ exitCode: 1 })).toBe('failure');
  });

  it('an error in the response is a failure', () => {
    expect(post({ ...BASH_OK, is_error: true })).toBe('failure');
    expect(post({ ...BASH_OK, error: 'boom' })).toBe('failure');
  });

  it('an interrupted, backgrounded or fieldless response is unobserved', () => {
    expect(post({ ...BASH_OK, interrupted: true })).toBeNull();
    expect(post({ ...BASH_OK, backgroundTaskId: 'b1' })).toBeNull();
    expect(post({})).toBeNull();
    expect(post({ stdout: 'x' })).toBeNull();
    expect(post('Exit code 0')).toBeNull();
    expect(post(undefined)).toBeNull();
  });
});

describe('deriveHookOutcome: Edit/Write', () => {
  it('an applied edit is a success', () => {
    for (const tool_name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
      expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name, tool_response: { filePath: '/p/a.ts' } })).toBe('success');
    }
  });

  it('a failed or rejected edit is a failure', () => {
    expect(outcomeOf({ hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', error: 'String to replace not found' })).toBe('failure');
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_response: { filePath: '/p/a', success: false } })).toBe('failure');
  });

  it('a response without the written file is unobserved', () => {
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_response: {} })).toBeNull();
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Edit' })).toBeNull();
  });
});

describe('deriveHookOutcome: Task/Agent', () => {
  it('only an explicit error is observed', () => {
    expect(outcomeOf({ hook_event_name: 'PostToolUseFailure', tool_name: 'Agent', error: 'x' })).toBe('failure');
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Task', tool_response: { status: 'failed' } })).toBe('failure');
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_response: { status: 'completed', content: [] } })).toBeNull();
    expect(outcomeOf({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_response: { status: 'async_launched' } })).toBeNull();
  });
});

describe('deriveHookOutcome: everything else is unobserved', () => {
  it.each([
    ['no payload', null],
    ['another tool', { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: { filePath: '/a' } }],
    ['an MCP tool', { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__x__y', error: 'x' }],
    ['PreToolUse', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }],
    ['no event name', { tool_name: 'Bash', tool_response: BASH_OK }],
    ['no tool name', { hook_event_name: 'PostToolUse', tool_response: BASH_OK }],
  ])('%s', (_name, fields) => {
    const payload = fields === null ? null : parseHookPayload(event(fields));
    expect(deriveHookOutcome(payload).outcome).toBeNull();
  });
});

describe('resolveHookOutcome', () => {
  const failure = parseHookPayload(event({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'x' }));

  it('an explicit --outcome wins', () => {
    expect(resolveHookOutcome({ outcome: 'success', fromHookPayload: true }, failure))
      .toEqual({ observed: 'success', basis: 'outcome-flag' });
  });

  it('reads the payload only with --from-hook-payload', () => {
    expect(resolveHookOutcome({}, failure)).toEqual({ observed: null, basis: 'no-outcome-flag' });
    expect(resolveHookOutcome({ fromHookPayload: true }, failure)).toEqual({ observed: 'failure', basis: 'post-tool-use-failure' });
    expect(resolveHookOutcome({ fromHookPayload: true }, null)).toEqual({ observed: null, basis: 'no-payload' });
  });

  it('still rejects an invalid --outcome', () => {
    expect(() => resolveHookOutcome({ outcome: 'yes', fromHookPayload: true }, failure)).toThrow(/--outcome/);
  });
});

describe('taskBridgeKey', () => {
  it('keys by tool_use_id when present, else by the description hash', () => {
    expect(taskBridgeKey('same prompt', 'toolu_A')).toBe('task:use:toolu_A');
    expect(taskBridgeKey('same prompt', 'toolu_B')).toBe('task:use:toolu_B');
    expect(taskBridgeKey('same prompt')).toMatch(/^task:[0-9a-f]{16}$/);
    expect(taskBridgeKey('same prompt', null)).toBe(taskBridgeKey('same prompt'));
    expect(taskBridgeKey('', 'toolu_A')).toBeNull();
    expect(taskBridgeKey(undefined, 'toolu_A')).toBeNull();
  });
});
