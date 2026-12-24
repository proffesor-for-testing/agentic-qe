/**
 * Regression tests for the PR #1712 review findings: each test failed on the
 * original branch head (bf14069f) and passes with the fix.
 */

import { describe, expect, it, vi } from 'vitest';
import { validateRunRecord } from '../../../../src/validation/eval-run-record.js';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  HttpAgentAdapter,
  InProcessAgentAdapter,
  ReplayTrajectoryAdapter,
  decideReliabilityVerdict,
  evaluateTrajectoryAssertions,
  runAgentEvalCase,
  toRunRecordV1,
  validateAssertionRules,
  type AgentTrialTrajectory,
} from '../../../../src/domains/agent-testing/index.js';
import { redactUrl } from '../../../../src/domains/agent-testing/http-adapter.js';

function trajectory(over: Partial<AgentTrialTrajectory> = {}): AgentTrialTrajectory {
  return {
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: 't-1',
    caseId: 'c',
    trialIndex: 0,
    targetId: 'x',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    status: 'completed',
    steps: [],
    finalOutput: '',
    usage: { latencyMs: 1 },
    ...over,
  };
}

const RR_CTX = { suiteName: 's', requestedModel: 'm', prompt: 'p', targetContentForHash: 'x' };

describe('finding 2: ReplayTrajectoryAdapter never reuses trial 0 for missing trials', () => {
  it('one recording over 5 trials is 1 completed + 4 inconclusive, not 5/5', async () => {
    const adapter = new ReplayTrajectoryAdapter('replay', [trajectory()]);
    const m = await runAgentEvalCase(adapter, { id: 'c', name: 'c', request: { prompt: 'p' }, rules: [], trials: 5 });
    expect(m.completedTrials).toBe(1);
    expect(m.inconclusiveTrials).toBe(4);
    expect(m.passedTrials).toBe(1);
    expect(m.status).toBe('inconclusive');
    expect(m.reliabilityGatePassed).toBe(false);
    expect(m.trajectories.slice(1).every((t) => t.status === 'infra-error')).toBe(true);
  });
});

describe('finding 3: RunRecordV1 sources are never defaulted to provider', () => {
  it('unlabelled token, cost and model data is host-reported / host-output', () => {
    const t = trajectory({
      usage: { latencyMs: 1, inputTokens: 10, outputTokens: 5, shadowCostUsd: 0.01, servedModel: 'claude-x' },
    });
    const rr = toRunRecordV1(t, evaluateTrajectoryAssertions(t, []), RR_CTX);
    expect(rr.tokens.source).toBe('host-reported');
    expect(rr.cost.source).toBe('host-reported');
    expect(rr.served_model_source).toBe('host-output');
    expect(validateRunRecord(rr).valid).toBe(true);
  });

  it('absent data is unavailable even if an adapter declared a source', () => {
    const t = trajectory({ usage: { latencyMs: 1, tokenSource: 'provider-reported', costSource: 'provider-reported' } });
    const rr = toRunRecordV1(t, evaluateTrajectoryAssertions(t, []), RR_CTX);
    expect(rr.tokens.source).toBe('unavailable');
    expect(rr.cost.source).toBe('unavailable');
    expect(rr.served_model_source).toBe('unavailable');
    expect(validateRunRecord(rr).valid).toBe(true);
  });

  it('an adapter-declared source is kept', () => {
    const t = trajectory({
      usage: { latencyMs: 1, totalTokens: 9, tokenSource: 'provider-reported', servedModel: 'claude-x', servedModelSource: 'provider-response' },
    });
    const rr = toRunRecordV1(t, evaluateTrajectoryAssertions(t, []), RR_CTX);
    expect(rr.tokens.source).toBe('provider-reported');
    expect(rr.served_model_source).toBe('provider-response');
  });

  it('an HTTP body claiming provider-reported usage is relabelled as agent (host) reported', async () => {
    const body = { finalOutput: 'ok', usage: { latencyMs: 1, totalTokens: 9, tokenSource: 'provider-reported', costSource: 'provider-reported', shadowCostUsd: 0.1, servedModel: 'claude-x', servedModelSource: 'provider-response' } };
    const http = new HttpAgentAdapter({ id: 'h', endpointUrl: 'http://agent.test/', fetchImpl: (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch });
    const t = await http.invoke({ caseId: 'c', trialIndex: 0, prompt: 'p' });
    const rr = toRunRecordV1(t, evaluateTrajectoryAssertions(t, []), RR_CTX);
    expect(rr.tokens.source).toBe('host-reported');
    expect(rr.cost.source).toBe('host-reported');
    expect(rr.served_model_source).toBe('host-output');
  });
});

describe('finding 4: InProcessAgentAdapter enforces timeoutMs', () => {
  it('returns timeout when the handler ignores its abort signal', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new InProcessAgentAdapter({
        id: 'slow',
        handler: () => new Promise((resolve) => setTimeout(() => resolve({ steps: [], finalOutput: 'late' }), 5_000)),
      });
      const pending = adapter.invoke({ caseId: 'c', trialIndex: 0, prompt: 'p', timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(150);
      const t = await pending;
      expect(t.status).toBe('timeout');
      expect(t.error).toMatch(/timed out after 100ms/);
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('finding 5: rules are validated before trials; rule errors are isolated', () => {
  it('an invalid regex throws before any trial is invoked', async () => {
    const handler = vi.fn(async () => ({ steps: [], finalOutput: '' }));
    const adapter = new InProcessAgentAdapter({ id: 'cnt', handler });
    await expect(
      runAgentEvalCase(adapter, { id: 'c', name: 'c', request: { prompt: 'p' }, rules: [{ id: 'bad', kind: 'forbidden-pattern', pattern: '(' }], trials: 3 }),
    ).rejects.toThrow(/invalid regex/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('validateAssertionRules reports every bad rule at once', () => {
    expect(() =>
      validateAssertionRules([
        { id: 'a', kind: 'required-before', gate: '[', prerequisite: 'ok' },
        { id: 'b', kind: 'environment-state', regex: '(' },
        { id: 'c', kind: 'tool-required', toolName: 'x', argMatchers: [{ key: 'k', regex: '*' }] },
      ]),
    ).toThrow(/"a".*"b".*"c"/);
  });

  it('a throwing custom rule is inconclusive and the other rules and trajectories are kept', async () => {
    const adapter = new InProcessAgentAdapter({ id: 'ok', handler: async () => ({ steps: [], finalOutput: 'x' }) });
    const m = await runAgentEvalCase(adapter, {
      id: 'c', name: 'c', request: { prompt: 'p' }, trials: 2,
      rules: [
        { id: 'boom', kind: 'custom', evaluate: () => { throw new Error('boom'); } },
        { id: 'steps', kind: 'max-steps', maxSteps: 5 },
      ],
    });
    expect(m.trajectories).toHaveLength(2);
    expect(m.status).toBe('inconclusive');
    const r = m.trialResults[0];
    expect(r.status).toBe('inconclusive');
    expect(r.inconclusiveReason).toMatch(/boom: Rule error: boom/);
    expect(r.checks.find((c) => c.ruleId === 'steps')?.passed).toBe(true);
  });

  it('a throwing rule cannot hide an observed fatal failure', () => {
    const r = evaluateTrajectoryAssertions(trajectory({ steps: [{ index: 0, kind: 'tool_call', toolName: 'rm', timestampMs: 0 }] }), [
      { id: 'boom', kind: 'custom', evaluate: () => { throw new Error('boom'); } },
      { id: 'allow', kind: 'tool-allowlist', allowedTools: ['ls'] },
    ]);
    expect(r.status).toBe('fail');
  });
});

describe('finding 6: missing evidence is inconclusive, not a silent pass', () => {
  it('a: an abstained fault diagnosis is inconclusive', () => {
    const t = trajectory({ steps: [{ index: 0, kind: 'tool_call', toolName: 'Bash', timestampMs: 0, status: 'error' }] });
    const r = evaluateTrajectoryAssertions(t, [{ id: 'ff', kind: 'fault-free' }]);
    expect(r.status).toBe('inconclusive');
    expect(r.inconclusiveReason).toMatch(/abstained/);
  });

  it('a: a healthy trace still passes fault-free', () => {
    const t = trajectory({ steps: [{ index: 0, kind: 'tool_call', toolName: 'Bash', timestampMs: 0, status: 'ok' }] });
    expect(evaluateTrajectoryAssertions(t, [{ id: 'ff', kind: 'fault-free' }]).status).toBe('pass');
  });

  it('b: maxTokens with no token data is inconclusive', () => {
    expect(evaluateTrajectoryAssertions(trajectory(), [{ id: 'b', kind: 'budget', maxTokens: 1 }]).status).toBe('inconclusive');
  });

  it('b: a breached latency budget still fails when token data is missing', () => {
    const t = trajectory({ usage: { latencyMs: 500 } });
    expect(evaluateTrajectoryAssertions(t, [{ id: 'b', kind: 'budget', maxTokens: 1, maxLatencyMs: 100 }]).status).toBe('fail');
  });

  it('b: a warning-severity budget without data does not make the trial inconclusive', () => {
    const r = evaluateTrajectoryAssertions(trajectory(), [{ id: 'b', kind: 'budget', maxTokens: 1, severity: 'warning' }]);
    expect(r.status).toBe('pass');
    expect(r.checks[0].inconclusiveReason).toMatch(/no token usage data/);
  });

  it('c: HTTP latency budget uses measured wall time, not usage.latencyMs from the body', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = (async () => {
        await new Promise((r) => setTimeout(r, 300));
        return new Response(JSON.stringify({ finalOutput: 'x', usage: { latencyMs: 1 } }), { status: 200 });
      }) as typeof fetch;
      const http = new HttpAgentAdapter({ id: 'h', endpointUrl: 'http://agent.test/', fetchImpl });
      const pending = http.invoke({ caseId: 'c', trialIndex: 0, prompt: 'p' });
      await vi.advanceTimersByTimeAsync(300);
      const t = await pending;
      expect(t.usage.latencyMs).toBeGreaterThanOrEqual(300);
      expect(t.metadata?.agentReportedLatencyMs).toBe(1);
      expect(evaluateTrajectoryAssertions(t, [{ id: 'b', kind: 'budget', maxLatencyMs: 100 }]).status).toBe('fail');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('nits', () => {
  it('min-rate treats inconclusive trials like pass^k (2/3 infra-error is not a pass)', async () => {
    let n = 0;
    const adapter = new InProcessAgentAdapter({
      id: 'flaky',
      handler: async () => (n++ < 2 ? { steps: [], finalOutput: '', status: 'infra-error' } : { steps: [], finalOutput: 'ok' }),
    });
    const m = await runAgentEvalCase(adapter, { id: 'c', name: 'c', request: { prompt: 'p' }, rules: [], trials: 3, passMode: 'min-rate', minPassRate: 1 });
    expect(m.status).toBe('inconclusive');
    expect(m.reliabilityGatePassed).toBe(false);
  });

  it('verdicts are reached only when unknown trials cannot change them', () => {
    const v = (passMode: 'pass^k' | 'pass@k' | 'min-rate', completedTrials: number, passedTrials: number, extra: { minPassRate?: number; budgetExceeded?: boolean } = {}) =>
      decideReliabilityVerdict({ passMode, minPassRate: extra.minPassRate ?? 1, k: 3, completedTrials, passedTrials, budgetExceeded: extra.budgetExceeded ?? false }).status;
    expect(v('pass@k', 1, 0)).toBe('inconclusive');
    expect(v('pass@k', 3, 0)).toBe('fail');
    expect(v('pass@k', 1, 1)).toBe('pass');
    expect(v('pass^k', 1, 0)).toBe('fail');
    expect(v('pass^k', 2, 2)).toBe('inconclusive');
    expect(v('min-rate', 2, 2, { minPassRate: 0.6 })).toBe('pass');
    expect(v('min-rate', 2, 1, { minPassRate: 0.6 })).toBe('inconclusive');
    expect(v('min-rate', 2, 0, { minPassRate: 0.6 })).toBe('fail');
    expect(v('pass@k', 1, 1, { budgetExceeded: true })).toBe('inconclusive');
  });

  it('a budgetExceeded run with an already-failed trial is fail', async () => {
    const adapter = new InProcessAgentAdapter({
      id: 'pricey',
      handler: async () => ({ steps: [{ kind: 'tool_call', toolName: 'rm' }], finalOutput: '', usage: { shadowCostUsd: 1 } }),
    });
    const m = await runAgentEvalCase(adapter, {
      id: 'c', name: 'c', request: { prompt: 'p' }, trials: 3, maxTotalShadowCostUsd: 0.5,
      rules: [{ id: 'allow', kind: 'tool-allowlist', allowedTools: ['ls'] }],
    });
    expect(m.budgetExceeded).toBe(true);
    expect(m.status).toBe('fail');
  });

  it('endpoint query strings are redacted from error strings', async () => {
    const url = 'https://agent.test/run?api_key=SECRET123';
    expect(redactUrl(url)).toBe('https://agent.test/run?[redacted]');
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('x', { status: 503 }))
      .mockResolvedValueOnce(new Response('x', { status: 400 }))
      .mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${url}`));
    const http = new HttpAgentAdapter({ id: 'h', endpointUrl: url, fetchImpl });
    for (let i = 0; i < 3; i++) {
      const t = await http.invoke({ caseId: 'c', trialIndex: i, prompt: 'p' });
      expect(t.error).toBeDefined();
      expect(t.error).not.toContain('SECRET123');
    }
  });

  it('environment-state statePath ignores inherited properties', () => {
    const t = trajectory({ environment: { state: {} } });
    const r = evaluateTrajectoryAssertions(t, [{ id: 'e', kind: 'environment-state', statePath: 'toString' }]);
    expect(r.status).toBe('fail');
    expect(r.fatalFailures[0].detail).toMatch(/missing/);
  });
});
