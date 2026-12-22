/**
 * #1549 — building and writing eval run records: path safety, null-with-reason
 * for missing data, and end-to-end through ParallelEvalRunner.onTrial.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  KEYWORD_GRADER_JUDGE,
  NO_COMMIT_FILE,
  RunRecordWriter,
  UNRESOLVED_MODEL_DIR,
  buildRunRecord,
  getCommitInfo,
  runRecordPath,
  sanitizePathSegment,
  type RunRecordContext,
} from '../../../src/validation/eval-run-record-writer';
import { validateRunRecord, type RunRecordV1 } from '../../../src/validation/eval-run-record';
import {
  createParallelEvalRunner,
  type EvalTrialEvent,
  type LLMExecutor,
  type TestCaseTask,
} from '../../../src/validation/parallel-eval-runner';
import type { LLMResponse } from '../../../src/shared/llm/interfaces';
import type { SkillValidationLearner } from '../../../src/learning/skill-validation-learner';

const SHA = 'c'.repeat(40);
const ctx: RunRecordContext = {
  runId: 'run-test',
  host: 'claude-code',
  billingMode: 'subscription',
  judge: KEYWORD_GRADER_JUDGE,
  commit: { sha: SHA, dirty: false },
};

const skillPrompt = {
  skillName: 'demo', body: '# Demo\nRules.', instructions: '# Demo\nRules.', truncated: false,
  originalChars: 13, references: [], omittedReferences: [], skippedReferences: [],
};

function task(): TestCaseTask {
  return {
    skillName: 'demo',
    testCaseId: 'tc001',
    testCase: {
      id: 'tc001', description: 'd', category: 'c', priority: 'high',
      input: { prompt: 'p' }, expected_output: { must_contain: ['WCAG'] },
    },
    model: 'sonnet',
    batchId: 0,
    indexInBatch: 0,
    skillPrompt,
    suiteVersion: '1.0.0',
  };
}

function claudeResponse(): LLMResponse {
  return {
    content: 'WCAG answer',
    model: 'claude-sonnet-5-5',
    provider: 'claude-code',
    usage: { promptTokens: 3, completionTokens: 812, totalTokens: 815, cacheCreationTokens: 5120, cacheReadTokens: 640 },
    cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: 'USD', source: 'provider-receipt' },
    latencyMs: 8123,
    finishReason: 'stop',
    cached: false,
    requestId: 'r1',
    host: {
      servedModel: 'claude-sonnet-5-5',
      servedModelSource: 'host-output',
      shadowCostUsd: 0.0421337,
      tokensSource: 'host-output',
      inputTokens: 3,
      outputTokens: 812,
      cacheReadTokens: 640,
      cacheWriteTokens: 5120,
      toolCalls: null,
      toolCallsNote: 'claude -p --output-format json does not list tool calls',
    },
  };
}

function completedEvent(response?: LLMResponse): EvalTrialEvent {
  return {
    task: task(),
    trialIndex: 0,
    prompt: 'full prompt',
    startedAt: new Date('2026-12-21T10:00:00Z'),
    durationMs: 8200,
    execution: { output: 'WCAG answer', tokensUsed: 815, durationMs: 8123, ...(response ? { response } : {}) },
    verdict: {
      passed: true,
      reasoningQuality: 0.6,
      checks: [{ kind: 'must_contain', target: 'WCAG', passed: true }],
    },
  };
}

describe('sanitizePathSegment / runRecordPath', () => {
  it.each([
    ['../../etc', 'etc'],
    ['..', '_fb'],
    ['.hidden', 'hidden'],
    ['claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['us.anthropic.claude/x:y', 'us.anthropic.claude_x_y'],
    ['a\\b', 'a_b'],
    ['', '_fb'],
  ])('should_sanitize_%s', (raw, expected) => {
    expect(sanitizePathSegment(raw, '_fb')).toBe(expected);
  });

  it('should_capSegmentLength', () => {
    expect(sanitizePathSegment('x'.repeat(500), '_fb')).toHaveLength(100);
  });

  it('should_keepHostileInputsInsideTheRoot', () => {
    const root = path.join(os.tmpdir(), 'aqe-rr-root');

    const file = runRecordPath(root, '../../../tmp/evil', '/etc/passwd', '../x');

    expect(path.relative(root, file).startsWith('..')).toBe(false);
    expect(file).toBe(path.join(root, 'tmp_evil', 'etc_passwd', 'x.jsonl'));
  });

  it('should_useExplicitDirNames_when_modelOrCommitIsUnknown', () => {
    const file = runRecordPath('/r', 'demo', null, null);

    expect(file).toBe(path.join('/r', 'demo', UNRESOLVED_MODEL_DIR, `${NO_COMMIT_FILE}.jsonl`));
  });
});

describe('buildRunRecord', () => {
  it('should_buildAValidRecord_fromAClaudeCodeTrial', () => {
    const record = buildRunRecord(completedEvent(claudeResponse()), ctx);

    expect(validateRunRecord(record)).toEqual({ valid: true, errors: [] });
    expect(record).toMatchObject({
      served_model: 'claude-sonnet-5-5',
      served_model_source: 'host-output',
      tokens: { cache_read: 640, cache_write: 5120, source: 'host-reported' },
      cost: { shadow_usd: 0.0421337, billed_usd: 0, source: 'host-reported' },
      latency_ms: 8123,
      suite: { name: 'demo', version: '1.0.0' },
    });
    expect(record.missing).toEqual({ tool_calls: 'claude -p --output-format json does not list tool calls' });
    expect(record.skill_content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.transcript.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('should_giveReasons_when_theHostDidNotReportModelOrCost', () => {
    const resp = claudeResponse();
    resp.host = { ...resp.host!, servedModel: null, servedModelSource: 'unavailable', servedModelNote: 'no thread id', shadowCostUsd: null, shadowCostNote: 'codex reports no cost figure' };

    const record = buildRunRecord(completedEvent(resp), ctx);

    expect(validateRunRecord(record).valid).toBe(true);
    expect(record.served_model).toBeNull();
    expect(record.missing.served_model).toBe('no thread id');
    expect(record.missing['cost.shadow_usd']).toBe('codex reports no cost figure');
  });

  it('should_useTheProviderResponse_when_thereIsNoHost', () => {
    const resp = { ...claudeResponse(), provider: 'claude' as const, host: undefined, cost: { inputCost: 0.01, outputCost: 0.02, totalCost: 0.03, currency: 'USD' as const, source: 'provider-receipt' as const } };

    const record = buildRunRecord(completedEvent(resp), { ...ctx, host: 'claude', billingMode: 'metered-api' });

    expect(validateRunRecord(record).valid).toBe(true);
    expect(record.served_model_source).toBe('provider-response');
    expect(record.tool_calls).toEqual([]);
    expect(record.cost).toEqual({ shadow_usd: 0.03, billed_usd: 0.03, source: 'provider-reported' });
  });

  it('should_recordAFailedTrial_withNullsAndReasons', () => {
    const event: EvalTrialEvent = { task: task(), trialIndex: 1, prompt: 'p', startedAt: new Date(), durationMs: 50, error: 'claude -p timed out' };

    const record = buildRunRecord(event, ctx);

    expect(validateRunRecord(record)).toEqual({ valid: true, errors: [] });
    expect(record.status).toBe('error');
    expect(record.trial_index).toBe(1);
    expect(record.verdict.passed).toBeNull();
    expect(record.missing['verdict.passed']).toBe('trial failed before grading');
    expect(record.transcript.messages).toHaveLength(1);
  });

  it('should_flagAResponseServedFromTheProviderCache', () => {
    const record = buildRunRecord(completedEvent({ ...claudeResponse(), cached: true }), ctx);

    expect(record.transcript.response_cached).toBe(true);
  });

  it('should_recordWhyTheCommitIsUnknown', () => {
    const record = buildRunRecord(completedEvent(claudeResponse()), { ...ctx, commit: { sha: null, dirty: null, reason: 'not a git checkout' } });

    expect(validateRunRecord(record).valid).toBe(true);
    expect(record.missing['commit.sha']).toBe('not a git checkout');
  });
});

describe('getCommitInfo', () => {
  it('should_returnNullsWithAReason_outsideAGitCheckout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-rr-nogit-'));
    try {
      const info = getCommitInfo(dir);
      // A temp dir can sit inside a checkout on some machines; only assert shape then.
      if (info.sha === null) expect(info.reason).toBeTruthy();
      else expect(info.sha).toMatch(/^[0-9a-f]{40}/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RunRecordWriter', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-rr-writer-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('should_appendOneValidJsonLinePerTrial_atSuiteModelShaPath', () => {
    const writer = new RunRecordWriter(root, ctx);

    writer.write(completedEvent(claudeResponse()));
    writer.write({ ...completedEvent(claudeResponse()), trialIndex: 1 });

    const file = path.join(root, 'demo', 'claude-sonnet-5-5', `${SHA}.jsonl`);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(validateRunRecord(JSON.parse(line)).valid).toBe(true);
    expect(writer.written.get(file)).toBe(2);
    expect(writer.failures).toEqual([]);
  });

  it('should_notWriteAnInvalidRecord_and_reportWhy', () => {
    const writer = new RunRecordWriter(root, ctx);
    const event = completedEvent(claudeResponse());
    event.task.model = 'unknown';

    expect(writer.write(event)).toBeNull();
    expect(writer.failures[0]).toMatch(/placeholder/);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('ParallelEvalRunner.onTrial → RunRecordWriter', () => {
  let tmp: string;
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('should_writeARecordForEveryAttempt_includingRetries', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-rr-runner-'));
    const skills = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(skills, 'demo', 'evals'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'demo', 'SKILL.md'), '---\nname: demo\n---\n# Demo\nRules.\n');
    fs.writeFileSync(
      path.join(skills, 'demo', 'evals', 'demo.yaml'),
      JSON.stringify({
        skill: 'demo', version: '2.1.0', description: 'd', models_to_test: ['sonnet'],
        test_cases: [task().testCase],
        success_criteria: { pass_rate: 0.5, critical_pass_rate: 0.5 },
      })
    );
    let calls = 0;
    const executor: LLMExecutor = {
      async execute() {
        calls++;
        const response = claudeResponse();
        if (calls === 1) response.content = 'no keyword here';
        return { output: response.content, tokensUsed: 815, durationMs: 10, response };
      },
    };
    const learner = { recordValidationOutcome: async () => undefined } as unknown as SkillValidationLearner;
    const runner = createParallelEvalRunner(learner, { skillsDir: skills, maxWorkers: 1, retryFailedTests: true }, executor);
    const writer = new RunRecordWriter(path.join(tmp, 'eval-results'), ctx);
    runner.onTrial((trial) => writer.write(trial));

    await runner.runEvalParallel('demo', 'sonnet');

    const file = path.join(tmp, 'eval-results', 'demo', 'claude-sonnet-5-5', `${SHA}.jsonl`);
    const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as RunRecordV1);
    expect(records.map((r) => [r.trial_index, r.verdict.passed])).toEqual([[0, false], [1, true]]);
    expect(records[0].suite.version).toBe('2.1.0');
    expect(records[0].verdict.checks).toContainEqual({ kind: 'must_contain', target: 'WCAG', passed: false });
    expect(writer.failures).toEqual([]);
  });

  it('should_finishTheEval_when_theTrialListenerThrows', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-rr-runner-'));
    const skills = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(skills, 'demo', 'evals'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'demo', 'SKILL.md'), '# Demo\nRules.\n');
    fs.writeFileSync(
      path.join(skills, 'demo', 'evals', 'demo.yaml'),
      JSON.stringify({
        skill: 'demo', version: '1', description: 'd', models_to_test: ['sonnet'],
        test_cases: [task().testCase], success_criteria: { pass_rate: 0.5, critical_pass_rate: 0.5 },
      })
    );
    const executor: LLMExecutor = {
      async execute() {
        return { output: 'WCAG', tokensUsed: 1, durationMs: 1 };
      },
    };
    const learner = { recordValidationOutcome: async () => undefined } as unknown as SkillValidationLearner;
    const runner = createParallelEvalRunner(learner, { skillsDir: skills, maxWorkers: 1, retryFailedTests: false }, executor);
    runner.onTrial(() => {
      throw new Error('disk full');
    });

    const result = await runner.runEvalParallel('demo', 'sonnet');

    expect(result.totalTests).toBe(1);
    expect(result.testResults[0].error).toBeUndefined();
  });
});
