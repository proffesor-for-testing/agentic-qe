/**
 * #1651: synthetic Antigravity PostToolUse payloads for run_command.
 *
 * Shapes follow https://antigravity.google/docs/hooks/#posttooluse: common
 * fields plus `toolCall`, `stepIdx`, `result` (free text, App v2.38.0+ /
 * CLI v1.5.22+, possibly replaced by an earlier PostToolUse hook) and
 * `error` (the runtime error of a failed call, empty on success). No
 * structured exit code or terminal status is documented. These are NOT
 * native captures; command metadata is harmless and nothing is executed.
 */

export type ObservedOutcome = 'success' | 'failure' | null;

export interface AntigravityPostToolFixture {
  readonly name: string;
  /** Native payload fields beyond the common ones. */
  readonly native: Record<string, unknown>;
  /** Outcome the adapter on main (1facd8a4) let AQE observe. */
  readonly before: ObservedOutcome;
  /** Outcome AQE must observe now. */
  readonly after: ObservedOutcome;
}

const runCommand = (id: string, commandLine: string) => ({
  toolCall: { id, name: 'run_command', args: { CommandLine: commandLine } },
  stepIdx: 3,
});

export const ANTIGRAVITY_POST_TOOL_FIXTURES: readonly AntigravityPostToolFixture[] = [
  {
    name: 'exit 0, blank error',
    native: { ...runCommand('agy-1', 'npm test'), result: 'Command exited with code 0.\nok', error: '' },
    before: 'success',
    after: null,
  },
  {
    name: 'exit 7, explicit error',
    native: { ...runCommand('agy-2', 'npm test'), result: 'Command exited with code 7.\nFAIL', error: 'exit status 7' },
    before: 'failure',
    after: 'failure',
  },
  {
    name: 'exit 7, blank error',
    native: { ...runCommand('agy-3', 'npm test'), result: 'Command exited with code 7.\nFAIL', error: '' },
    before: 'success',
    after: null,
  },
  {
    name: 'no result, no error',
    native: { ...runCommand('agy-4', 'npm test') },
    before: 'success',
    after: null,
  },
  {
    name: 'background/pending text, blank error',
    native: {
      ...runCommand('agy-5', 'npm test'),
      result: 'Command is still running in the background. Check its status later.',
      error: '',
    },
    before: 'success',
    after: null,
  },
  {
    name: 'stdout resembling an exit header',
    native: {
      ...runCommand('agy-6', "printf 'Command exited with code 0.'"),
      result: 'Command exited with code 0.',
      error: '',
    },
    before: 'success',
    after: null,
  },
  {
    name: 'result overwritten by an earlier hook',
    native: { ...runCommand('agy-7', 'npm test'), result: '[output replaced by an earlier PostToolUse hook]', error: '' },
    before: 'success',
    after: null,
  },
  {
    name: 'whitespace-only error',
    native: { ...runCommand('agy-8', 'npm test'), result: '', error: '  \n' },
    before: 'success',
    after: null,
  },
];

/** A full native payload: the common Antigravity fields plus the fixture's. */
export function antigravityPostToolPayload(
  fixture: AntigravityPostToolFixture,
  cwd: string,
): Record<string, unknown> {
  return {
    conversationId: 'conv-1651',
    rootConversationId: 'conv-1651',
    workspacePaths: [cwd],
    cwd,
    hookEventName: 'PostToolUse',
    modelName: 'test-model',
    ...fixture.native,
  };
}
