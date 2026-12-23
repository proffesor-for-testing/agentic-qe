/**
 * #1550 — read served model, token usage (incl. cache) and shadow cost from
 * the claude-code and codex host outputs.
 *
 * Fixtures (tests/fixtures/eval-hosts/, no live calls were made):
 * - claude-code-result.json: field names/nesting copied from a real
 *   `claude -p --output-format json` result (Claude Code 2.1.x); values replaced.
 * - codex-exec-live-0.179.0.jsonl: stdout of one live `codex exec --json` run
 *   (codex-cli 0.179.0, ChatGPT subscription, 2026-12-22); only the thread id
 *   is replaced.
 * - codex-session-rollout.jsonl: the session log of that same run, cut down to
 *   the line types AQE reads; ids replaced, other fields dropped.
 * - codex-exec-events-tools.jsonl: synthetic stream in the live format, adding
 *   command_execution and mcp_tool_call items (the live run used no tools).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
  ClaudeCodeProvider,
  parseClaudeCodeResult,
  type ClaudeCodeResult,
} from '../../../../../src/shared/llm/providers/claude-code';
import { CodexProvider } from '../../../../../src/shared/llm/providers/codex';
import {
  buildCodexResult,
  parseCodexExecEvents,
  parseCodexSessionLog,
  readCodexSession,
} from '../../../../../src/shared/llm/providers/codex-exec-output';

const FIXTURES = path.resolve(__dirname, '../../../../fixtures/eval-hosts');
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const THREAD_ID = '01a2ffff-0000-7000-8000-00000000c0de';

describe('parseClaudeCodeResult', () => {
  const data = JSON.parse(fixture('claude-code-result.json')) as ClaudeCodeResult;

  it('should_reportTheModelWithMostOutput_when_modelUsageListsSeveral', () => {
    const parsed = parseClaudeCodeResult(data, 'sonnet');

    expect(parsed.model).toBe('claude-sonnet-5-5');
    expect(parsed.host.servedModel).toBe('claude-sonnet-5-5');
    expect(parsed.host.servedModelSource).toBe('host-output');
  });

  it('should_keepTotalCostUsdAsShadowCost', () => {
    const parsed = parseClaudeCodeResult(data, 'sonnet');

    expect(parsed.host.shadowCostUsd).toBe(0.0421337);
  });

  it('should_reportCacheReadAndWriteTokens', () => {
    const { host, usage } = parseClaudeCodeResult(data, 'sonnet');

    expect(host).toMatchObject({
      tokensSource: 'host-output',
      inputTokens: 3,
      outputTokens: 812,
      cacheReadTokens: 640,
      cacheWriteTokens: 5120,
    });
    expect(usage.cacheReadTokens).toBe(640);
    expect(usage.cacheCreationTokens).toBe(5120);
  });

  it('should_leaveFieldsNullWithANote_when_theResultLacksThem', () => {
    const parsed = parseClaudeCodeResult({ type: 'result', result: 'x' }, 'sonnet');

    expect(parsed.model).toBe('sonnet');
    expect(parsed.host.servedModel).toBeNull();
    expect(parsed.host.servedModelNote).toMatch(/modelUsage/);
    expect(parsed.host.shadowCostUsd).toBeNull();
    expect(parsed.host.shadowCostNote).toMatch(/total_cost_usd/);
    expect(parsed.host.cacheWriteTokens).toBeNull();
    expect(parsed.host.tokensNote).toMatch(/cache_creation_input_tokens/);
    expect(parsed.host.toolCalls).toBeNull();
    expect(parsed.host.toolCallsNote).toBeTruthy();
  });
});

describe('ClaudeCodeProvider.generate with recorded output', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1550-claude-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('should_returnHostMetadata_and_keepBilledCostAtZero', async () => {
    const bin = path.join(dir, 'fake-claude.sh');
    fs.writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ncat '${path.join(FIXTURES, 'claude-code-result.json')}'\n`, { mode: 0o755 });
    const provider = new ClaudeCodeProvider({ binaryPath: bin, timeoutMs: 10000 });

    const res = await provider.generate('hello', { model: 'sonnet' });

    expect(res.model).toBe('claude-sonnet-5-5');
    expect(res.cost.totalCost).toBe(0);
    expect(res.host?.shadowCostUsd).toBe(0.0421337);
    expect(res.host?.sessionId).toBe('00000000-0000-4000-8000-000000000001');
  });
});

describe('parseCodexExecEvents', () => {
  it('should_readThreadIdAndEveryUsageField_fromALiveCapture', () => {
    const events = parseCodexExecEvents(fixture('codex-exec-live-0.179.0.jsonl'));

    expect(events.threadId).toBe(THREAD_ID);
    expect(events.usage).toEqual({
      inputTokens: 22326,
      cachedInputTokens: 11648,
      cacheWriteInputTokens: 0,
      outputTokens: 5,
    });
    expect(events.toolCalls).toEqual([]);
    expect(events.errors).toEqual([]);
    expect(events.unparsedLines).toBe(0);
  });

  it('should_readToolCalls_fromCommandAndMcpItems', () => {
    const events = parseCodexExecEvents(fixture('codex-exec-events-tools.jsonl'));

    expect(events.threadId).toBe(THREAD_ID);
    expect(events.usage).toEqual({
      inputTokens: 21450,
      cachedInputTokens: 19200,
      cacheWriteInputTokens: 0,
      outputTokens: 388,
    });
    expect(events.toolCalls).toEqual([
      { name: 'command_execution', status: 'completed', detail: 'cat form.html' },
      { name: 'mcp:agentic-qe/fleet_status', status: 'completed' },
    ]);
    expect(events.unparsedLines).toBe(0);
  });

  it('should_skipNonJsonLines_and_collectTurnFailures', () => {
    const events = parseCodexExecEvents(
      'Reading prompt from stdin...\n{"type":"turn.failed","error":{"message":"usage limit reached"}}\n'
    );

    expect(events.unparsedLines).toBe(1);
    expect(events.errors).toEqual(['usage limit reached']);
    expect(events.usage).toBeNull();
  });
});

describe('readCodexSession', () => {
  let home: string;
  const started = new Date(2026, 11, 17, 13, 20, 0); // local time, as Codex names day folders
  const dayDir = () => path.join(home, 'sessions', '2026', '12', '17');

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1550-codex-home-'));
    fs.mkdirSync(dayDir(), { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('should_readModelAndCacheWrite_fromThePlainSessionLog', () => {
    fs.writeFileSync(path.join(dayDir(), `rollout-2026-12-17T13-20-00-${THREAD_ID}.jsonl`), fixture('codex-session-rollout.jsonl'));

    const session = readCodexSession(THREAD_ID, [started], home);

    expect(session?.model).toBe('gpt-6.1-sol');
    expect(session?.usage?.cacheWriteInputTokens).toBe(0);
    expect(session?.usage?.cachedInputTokens).toBe(11648);
  });

  it('should_readACompressedSessionLog', () => {
    const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    if (!zstd) return; // Node without zstd: plain-log path covers the logic.
    fs.writeFileSync(
      path.join(dayDir(), `rollout-2026-12-17T13-20-00-${THREAD_ID}.jsonl.zst`),
      zstd(Buffer.from(fixture('codex-session-rollout.jsonl')))
    );

    expect(readCodexSession(THREAD_ID, [started], home)?.model).toBe('gpt-6.1-sol');
  });

  it('should_refuseAThreadIdThatIsNotAUuid', () => {
    expect(readCodexSession('../../etc/passwd', [started], home)).toBeNull();
  });

  it('should_returnNull_when_noLogMatches', () => {
    expect(readCodexSession(THREAD_ID, [started], home)).toBeNull();
  });

  it('should_takeTheLastModel_when_theSessionLogNamesSeveral', () => {
    const text = [
      '{"type":"turn_context","payload":{"model":"gpt-6-luna"}}',
      '{"type":"token_usage_record","payload":{"model":"gpt-6.3-astra"}}',
    ].join('\n');

    expect(parseCodexSessionLog(text).model).toBe('gpt-6.3-astra');
  });
});

describe('buildCodexResult', () => {
  const events = parseCodexExecEvents(fixture('codex-exec-live-0.179.0.jsonl'));
  const session = { ...parseCodexSessionLog(fixture('codex-session-rollout.jsonl')), path: '/x' };

  it('should_reportServedModelFromTheSessionLog_notCodexDefault', () => {
    const r = buildCodexResult(events, session, null, 'prompt', 'answer');

    expect(r.model).toBe('gpt-6.1-sol');
    expect(r.host.servedModel).toBe('gpt-6.1-sol');
    expect(r.host.servedModelSource).toBe('host-session-log');
  });

  it('should_useHostTokenCounts_notTheCharEstimate', () => {
    const r = buildCodexResult(events, session, null, 'p'.repeat(4000), 'answer');

    expect(r.host.tokensSource).toBe('host-output');
    expect(r.usage.promptTokens).toBe(22326);
    expect(r.usage.completionTokens).toBe(5);
    expect(r.host.cacheReadTokens).toBe(11648);
    expect(r.host.cacheWriteTokens).toBe(0);
    expect(r.host.tokensNote).toBeUndefined();
    expect(r.host.toolCalls).toEqual([]);
  });

  it('should_noteAMissingCacheWriteCount_when_anOlderCodexOmitsIt', () => {
    const older = parseCodexExecEvents(
      '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":2}}'
    );

    const r = buildCodexResult(older, null, null, 'p', 'a');

    expect(r.host.cacheWriteTokens).toBeNull();
    expect(r.host.tokensNote).toMatch(/cache_write_input_tokens/);
  });

  it('should_reportNoShadowCost_withAReason', () => {
    const r = buildCodexResult(events, session, null, 'p', 'a');

    expect(r.host.shadowCostUsd).toBeNull();
    expect(r.host.shadowCostNote).toBeTruthy();
  });

  it('should_fallBackToALabelledEstimate_when_theHostReportsNoUsage', () => {
    const r = buildCodexResult(parseCodexExecEvents(''), null, null, 'p'.repeat(400), 'a'.repeat(40));

    expect(r.host.tokensSource).toBe('estimated');
    expect(r.usage.promptTokens).toBe(100);
    expect(r.host.cacheReadTokens).toBeNull();
    expect(r.host.tokensNote).toMatch(/estimate/);
    expect(r.host.servedModel).toBeNull();
    expect(r.host.servedModelNote).toMatch(/thread id/);
    expect(r.model).toBe('codex-default');
  });

  it('should_reportTheRequestedModel_butNotClaimItWasServed_when_noSessionLog', () => {
    const r = buildCodexResult(events, null, 'gpt-6-sol', 'p', 'a');

    expect(r.model).toBe('gpt-6-sol');
    expect(r.host.servedModel).toBeNull();
    expect(r.host.servedModelNote).toMatch(/not found/);
  });
});

describe('CodexProvider.generate with recorded output', () => {
  let dir: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1550-codex-'));
    prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should_passJson_and_readUsageAndModelFromHostOutput', async () => {
    // Session log in today's folder, as a real run would leave it.
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const day = path.join(dir, 'home', 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-x-${THREAD_ID}.jsonl`), fixture('codex-session-rollout.jsonl'));
    const argsFile = path.join(dir, 'args.txt');
    const bin = path.join(dir, 'fake-codex.sh');
    fs.writeFileSync(
      bin,
      [
        '#!/bin/sh',
        `echo "$@" > '${argsFile}'`,
        'out=""',
        'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done',
        'cat > /dev/null',
        'printf "%s" "Fixture answer" > "$out"',
        `cat '${path.join(FIXTURES, 'codex-exec-live-0.179.0.jsonl')}'`,
      ].join('\n'),
      { mode: 0o755 }
    );
    const provider = new CodexProvider({ binaryPath: bin, timeoutMs: 10000 });

    const res = await provider.generate('hello');

    expect(fs.readFileSync(argsFile, 'utf8')).toContain('--json');
    expect(res.content).toBe('Fixture answer');
    expect(res.model).toBe('gpt-6.1-sol');
    expect(res.usage.promptTokens).toBe(22326);
    expect(res.host?.tokensSource).toBe('host-output');
    expect(res.cost.totalCost).toBe(0);
  });
});
