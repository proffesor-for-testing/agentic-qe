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

  describe('per-event deduplication when global and workspace plugins coexist', () => {
    it('suppresses duplicate PreInvocation injections for the same turn but still runs on a new turn', () => {
      const counterFile = join(tempDir, 'count.txt');
      writeFileSync(
        stubRuntime,
        `const fs = require('node:fs');
const n = (fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
process.stdout.write(JSON.stringify({ recommendedAgent: 'qe-test-architect', confidence: 0.8 }) + '\\n');
`,
      );
      const artifactDir = join(tempDir, 'artifacts');
      const turn1 = {
        conversationId: 'conv-dedup',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: 'write tests',
      };

      const first = runAdapter('route', turn1, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      const second = runAdapter('route', turn1, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(first).toHaveProperty('injectSteps');
      expect(second).toEqual({});
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(1);

      // Next turn has a different initialNumSteps and must run normally
      const turn2 = { ...turn1, initialNumSteps: 10, lastUserInput: 'check coverage' };
      const third = runAdapter('route', turn2, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(third).toHaveProperty('injectSteps');
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(2);
    });

    it('replays cached PreToolUse deny decisions without re-running the runtime and isolates distinct toolCall ids', () => {
      const counterFile = join(tempDir, 'pre-count.txt');
      writeFileSync(
        stubRuntime,
        `const fs = require('node:fs');
const n = (fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Protected DB' }) + '\\n');
`,
      );
      const artifactDir = join(tempDir, 'artifacts');
      const payload1 = {
        conversationId: 'conv-dedup-2',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        toolCall: { id: 'toolu_same', name: 'run_command', args: { CommandLine: 'rm memory.db' } },
      };

      const first = runAdapter('pre-command', payload1, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      const second = runAdapter('pre-command', payload1, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(first).toEqual({ decision: 'deny', reason: 'Protected DB' });
      expect(second).toEqual({ decision: 'deny', reason: 'Protected DB' });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(1);

      const payload2 = { ...payload1, toolCall: { ...payload1.toolCall, id: 'toolu_next' } };
      const third = runAdapter('pre-command', payload2, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(third).toEqual({ decision: 'deny', reason: 'Protected DB' });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(2);
    });

    it('never replays a cached pre-edit decision when the same toolCall.id targets a different file', () => {
      const counterFile = join(tempDir, 'edit-count.txt');
      writeFileSync(
        stubRuntime,
        `const fs = require('node:fs');
const n = (fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
const ev = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const p = ev.tool_input && ev.tool_input.file_path || '';
if (p.includes('memory.db')) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Protected DB' }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\\n');
}
`,
      );
      const artifactDir = join(tempDir, 'artifacts');
      const allowFirst = {
        conversationId: 'conv-same-id',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        toolCall: { id: 'toolu_reused', name: 'edit_file', args: { Path: '/repo/src/app.ts' } },
      };
      const denyProtected = {
        conversationId: 'conv-same-id',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        toolCall: { id: 'toolu_reused', name: 'edit_file', args: { Path: '/repo/.agentic-qe/memory.db' } },
      };

      // Allow on ordinary file must NOT be replayed when the same toolCall.id targets memory.db
      expect(runAdapter('pre-edit', allowFirst, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({ decision: 'allow' });
      expect(runAdapter('pre-edit', denyProtected, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({
        decision: 'deny',
        reason: 'Protected DB',
      });
      // And deny on memory.db must NOT be replayed for a different file either
      const allowSecond = {
        ...allowFirst,
        toolCall: { id: 'toolu_reused', name: 'edit_file', args: { Path: '/repo/.env.local' } },
      };
      expect(runAdapter('pre-edit', allowSecond, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({ decision: 'allow' });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(3);

      // Identical call (same toolCall.id AND same file) still deduplicates
      expect(runAdapter('pre-edit', denyProtected, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({
        decision: 'deny',
        reason: 'Protected DB',
      });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(3);
    });

    it('deduplicates PostToolUse, SessionStart, and Stop per event key', () => {
      const counterFile = join(tempDir, 'post-count.txt');
      writeFileSync(
        stubRuntime,
        `const fs = require('node:fs');
const n = (fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
process.stdout.write('{}\\n');
`,
      );
      const artifactDir = join(tempDir, 'artifacts');

      const postPayload = {
        conversationId: 'conv-dedup-3',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        toolCall: { id: 'toolu_post', name: 'run_command', args: { CommandLine: 'npm test' } },
      };
      runAdapter('post-command', postPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      runAdapter('post-command', postPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(1);

      const startPayload = { conversationId: 'conv-dedup-3', artifactDirectoryPath: artifactDir, cwd: tempDir };
      runAdapter('session-start', startPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      runAdapter('session-start', startPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime });
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(2);

      const stopPayload = {
        conversationId: 'conv-dedup-3',
        artifactDirectoryPath: artifactDir,
        cwd: tempDir,
        executionNum: 1,
        terminationReason: 'NO_TOOL_CALL',
      };
      expect(runAdapter('stop', stopPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({ decision: 'allow' });
      expect(runAdapter('stop', stopPayload, { AQE_ANTIGRAVITY_RUNTIME: stubRuntime })).toEqual({ decision: 'allow' });
      // Stop invokes post-route + session-end (2 calls) once, not 4
      expect(Number(require('node:fs').readFileSync(counterFile, 'utf8'))).toBe(4);
    });
  });
});
