/**
 * #1651: the shipped Antigravity adapter must not fabricate an observed Bash
 * success. Each synthetic native PostToolUse payload runs through both
 * shipped adapter copies as a child process; the JSON forwarded to a stub
 * runtime is then classified by the shared hook-payload resolver.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  deriveHookOutcome,
  parseHookPayload,
} from '../../../src/cli/commands/hooks-handlers/hook-payload.js';
import {
  ANTIGRAVITY_POST_TOOL_FIXTURES,
  antigravityPostToolPayload,
} from '../../fixtures/antigravity-post-tool-1651.js';

const ROOT = resolve(__dirname, '../../..');
const ADAPTERS = [
  '.antigravity/hooks/aqe-antigravity-hook.cjs',
  'plugins/agentic-qe-antigravity/hooks/aqe-antigravity-hook.cjs',
];

let tempDir: string;
let stubRuntime: string;
let capturedFile: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'aqe-agy-1651-'));
  capturedFile = join(tempDir, 'captured.json');
  stubRuntime = join(tempDir, 'stub-runtime.cjs');
  writeFileSync(
    stubRuntime,
    `const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
process.stdout.write('{}\\n');
`,
  );
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

/** Run one adapter copy; return its stdout JSON and the forwarded payload text. */
function forward(adapter: string, native: Record<string, unknown>): { output: unknown; argv: string[]; forwarded: string } {
  rmSync(capturedFile, { force: true });
  const res = spawnSync(process.execPath, [join(ROOT, adapter), 'post-command'], {
    input: JSON.stringify(native),
    encoding: 'utf8',
    env: { ...process.env, AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
  });
  expect(res.status, res.stderr).toBe(0);
  const captured = JSON.parse(readFileSync(capturedFile, 'utf8')) as { argv: string[]; stdin: string };
  return { output: JSON.parse(res.stdout.trim()), argv: captured.argv, forwarded: captured.stdin };
}

describe.each(ADAPTERS)('%s PostToolUse outcome evidence (#1651)', (adapter) => {
  it.each(ANTIGRAVITY_POST_TOOL_FIXTURES.map((f) => [f.name, f] as const))(
    '%s',
    (_name, fixture) => {
      const { output, argv, forwarded } = forward(adapter, antigravityPostToolPayload(fixture, tempDir));

      // The hook's native response shape is unchanged: PostToolUse gets {}.
      expect(output).toEqual({});
      expect(argv).toEqual(['post-command', '--from-hook-payload', '--json']);

      const payload = parseHookPayload(forwarded);
      expect(payload?.toolName).toBe('Bash');
      expect(payload?.toolInput).toEqual({ command: (fixture.native.toolCall as { args: { CommandLine: string } }).args.CommandLine });
      expect(deriveHookOutcome(payload).outcome).toBe(fixture.after);

      // Free-text `result` is neither forwarded nor persisted downstream.
      const sent = JSON.parse(forwarded) as Record<string, unknown>;
      expect(Object.keys(sent)).not.toContain('result');
      const result = fixture.native.result;
      if (typeof result === 'string' && result) {
        expect(JSON.stringify({ ...sent, tool_input: undefined })).not.toContain(result);
      }
    },
  );

  it('forwards an explicit native error as an observed failure, not an interrupt', () => {
    const fixture = ANTIGRAVITY_POST_TOOL_FIXTURES.find((f) => f.after === 'failure')!;
    const payload = parseHookPayload(forward(adapter, antigravityPostToolPayload(fixture, tempDir)).forwarded);
    expect(payload).toMatchObject({ hookEventName: 'PostToolUseFailure', error: 'exit status 7', isInterrupt: false });
    expect(deriveHookOutcome(payload)).toEqual({ outcome: 'failure', basis: 'post-tool-use-failure' });
  });

  it('leaves a blank-error Bash result unobserved with an explicit basis', () => {
    const fixture = ANTIGRAVITY_POST_TOOL_FIXTURES.find((f) => f.name === 'exit 0, blank error')!;
    const payload = parseHookPayload(forward(adapter, antigravityPostToolPayload(fixture, tempDir)).forwarded);
    expect(payload?.hookEventName).toBe('PostToolUse');
    expect(payload?.toolResponse).toBeUndefined();
    expect(deriveHookOutcome(payload)).toEqual({ outcome: null, basis: 'bash-no-tool-response' });
  });
});
