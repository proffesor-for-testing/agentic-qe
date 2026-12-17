/**
 * Test: Antigravity Lifecycle Hook Adapter (.antigravity/hooks/aqe-antigravity-hook.cjs)
 * Verifies strict camelCase protojson contract, invocationNum gating,
 * tool payload translation, and fail-open behavior.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ADAPTER_PATH = resolve('.antigravity/hooks/aqe-antigravity-hook.cjs');

function runAdapter(
  subcommand: string,
  stdinObj: Record<string, unknown>,
  env: Record<string, string> = {},
): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [ADAPTER_PATH, subcommand], {
    input: JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return JSON.parse(stdout.trim());
}

describe('aqe-antigravity-hook.cjs', () => {
  let tempDir: string;
  let stubRuntime: string;
  let capturedFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aqe-agy-hook-'));
    capturedFile = join(tempDir, 'captured.json');
    stubRuntime = join(tempDir, 'stub-runtime.cjs');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeStubRuntime(response: Record<string, unknown>): void {
    writeFileSync(
      stubRuntime,
      `const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin: stdin ? JSON.parse(stdin) : null }));
process.stdout.write(${JSON.stringify(JSON.stringify(response) + '\n')});
`,
    );
  }

  it('PreInvocation gates on invocationNum === 0 and emits strict injectSteps envelope', () => {
    writeStubRuntime({
      recommendedAgent: 'qe-test-architect',
      confidence: 0.92,
      domains: ['test-generation'],
      guidance: ['Use boundary value analysis'],
    });

    // invocationNum === 0 injects routing guidance
    const first = runAdapter(
      'route',
      {
        conversationId: 'conv-1',
        cwd: tempDir,
        invocationNum: 0,
        lastUserInput: 'Generate unit tests for auth service',
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );

    expect(Object.keys(first)).toEqual(['injectSteps']);
    const steps = first.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps[0].systemMessage.systemMessage).toContain('qe-test-architect (92% confidence)');
    expect(steps[0].systemMessage.systemMessage).toContain('Domains: test-generation.');

    // invocationNum > 0 short-circuits to {} without re-injecting
    const followup = runAdapter(
      'route',
      {
        conversationId: 'conv-1',
        cwd: tempDir,
        invocationNum: 2,
        lastUserInput: 'Generate unit tests for auth service',
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(followup).toEqual({});
  });

  it('PreToolUse translates run_command and returns strict allow or deny decisions', () => {
    writeStubRuntime({ decision: 'allow' });
    const allow = runAdapter(
      'pre-command',
      {
        conversationId: 'conv-2',
        cwd: tempDir,
        toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(allow).toEqual({ decision: 'allow' });

    const captured = JSON.parse(require('node:fs').readFileSync(capturedFile, 'utf8'));
    expect(captured.stdin.tool_name).toBe('Bash');
    expect(captured.stdin.tool_input).toEqual({ command: 'npm test' });
    expect(captured.stdin.tool_use_id).toBe('toolu_1');

    writeStubRuntime({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'Protected learning database',
      },
    });
    const deny = runAdapter(
      'pre-command',
      {
        conversationId: 'conv-2',
        cwd: tempDir,
        toolCall: { id: 'toolu_2', name: 'run_command', args: { CommandLine: 'rm .agentic-qe/memory.db' } },
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(deny).toEqual({
      decision: 'deny',
      reason: 'Protected learning database',
    });
  });

  it('PostToolUse translates edit_file success and run_command error with --from-hook-payload', () => {
    writeStubRuntime({});
    const editRes = runAdapter(
      'post-edit',
      {
        conversationId: 'conv-3',
        cwd: tempDir,
        toolCall: { id: 'toolu_3', name: 'edit_file', args: { Path: '/repo/src/a.ts' } },
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(editRes).toEqual({});
    const editCaptured = JSON.parse(require('node:fs').readFileSync(capturedFile, 'utf8'));
    expect(editCaptured.argv).toContain('--from-hook-payload');
    expect(editCaptured.stdin.hook_event_name).toBe('PostToolUse');
    expect(editCaptured.stdin.tool_name).toBe('Edit');
    expect(editCaptured.stdin.tool_response).toEqual({ filePath: '/repo/src/a.ts' });

    const errRes = runAdapter(
      'post-command',
      {
        conversationId: 'conv-3',
        cwd: tempDir,
        toolCall: { id: 'toolu_4', name: 'run_command', args: { CommandLine: 'npm test' } },
        error: 'exit status 1',
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(errRes).toEqual({});
    const errCaptured = JSON.parse(require('node:fs').readFileSync(capturedFile, 'utf8'));
    expect(errCaptured.stdin.hook_event_name).toBe('PostToolUseFailure');
    expect(errCaptured.stdin.error).toBe('exit status 1');
  });

  it('Stop always returns {"decision":"allow"} and never blocks termination', () => {
    writeStubRuntime({});
    const stop = runAdapter(
      'stop',
      {
        conversationId: 'conv-4',
        cwd: tempDir,
        terminationReason: 'NO_TOOL_CALL',
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(stop).toEqual({ decision: 'allow' });
  });

  it('maps a runtime decision of "block" to a strict deny', () => {
    writeStubRuntime({ decision: 'block', reason: 'Blocked by AQE runtime' });
    const out = runAdapter(
      'pre-edit',
      {
        conversationId: 'conv-5',
        cwd: tempDir,
        toolCall: { id: 'toolu_5', name: 'edit_file', args: { Path: '/repo/.agentic-qe/memory.db' } },
      },
      { AQE_ANTIGRAVITY_RUNTIME: stubRuntime },
    );
    expect(out).toEqual({ decision: 'deny', reason: 'Blocked by AQE runtime' });
  });

  // PR #1635 review: a non-object JSON payload used to throw a TypeError
  // (exit 1) instead of failing open.
  describe.each([
    ['null', 'null'],
    ['array', '[1,2,3]'],
    ['number', '42'],
    ['string', '"hello"'],
  ])('fails open on a non-object %s payload', (_label, raw) => {
    it.each([
      ['route', {}],
      ['pre-command', { decision: 'allow' }],
      ['pre-edit', { decision: 'allow' }],
      ['post-command', {}],
      ['session-start', {}],
      ['stop', { decision: 'allow' }],
    ])('%s exits 0 with the fail-open response', (subcommand, expected) => {
      const res = spawnSync(process.execPath, [ADAPTER_PATH, subcommand], {
        input: raw,
        encoding: 'utf8',
        env: { ...process.env, AQE_ANTIGRAVITY_RUNTIME: '/nonexistent-runtime.cjs' },
      });
      expect(res.status).toBe(0);
      expect(res.stderr).not.toMatch(/TypeError/);
      expect(JSON.parse(res.stdout.trim())).toEqual(expected);
    });
  });

  it('fails open when workspace or runtime is unavailable', () => {
    const out = runAdapter(
      'pre-edit',
      { cwd: '/nonexistent-aqe-test-path-xyz' },
      { AQE_ANTIGRAVITY_RUNTIME: '/nonexistent-runtime.cjs' },
    );
    expect(out).toEqual({ decision: 'allow' });
  });
});
