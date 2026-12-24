/**
 * Durable unit & contract tests for ADR-135 AgentTargetAdapters, Multi-Trial
 * pass@k / pass^k Runner, RunRecordV1 Serialization, and OTel GenAI Bridge.
 */

import { describe, it, expect, vi } from 'vitest';
import { validateRunRecord } from '../../../../src/validation/eval-run-record.js';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  AgentAdapterRegistry,
  HttpAgentAdapter,
  InProcessAgentAdapter,
  ReplayTrajectoryAdapter,
  computePassAtK,
  computePassPowerK,
  evaluateTrajectoryAssertions,
  fromOtelGenAiSpans,
  runAgentEvalCase,
  toOtelGenAiSpans,
  toRunRecordV1,
  type AgentEvalCase,
  type AgentTrialTrajectory,
} from '../../../../src/domains/agent-testing/index.js';

describe('AgentTargetAdapters (ADR-135)', () => {
  it('should execute an InProcessAgentAdapter and normalize trajectory fields', async () => {
    const adapter = new InProcessAgentAdapter({
      id: 'local-qe-agent',
      kind: 'aqe-agent',
      handler: async (req) => ({
        steps: [
          { kind: 'tool_call', toolName: 'read_file', toolArgs: { path: 'src/app.ts' }, status: 'ok' },
          { kind: 'message', role: 'assistant', text: `Analyzed: ${req.prompt}` },
        ],
        finalOutput: 'No defects found',
        environment: { exitCode: 0, state: { findings: 0 } },
        usage: { inputTokens: 120, outputTokens: 30, shadowCostUsd: 0.001, servedModel: 'claude-sonnet-4-6' },
      }),
    });

    const trajectory = await adapter.invoke({
      caseId: 'case-1',
      trialIndex: 0,
      prompt: 'Audit src/app.ts',
    });

    expect(trajectory.schemaVersion).toBe(AGENT_TRAJECTORY_SCHEMA_VERSION);
    expect(trajectory.status).toBe('completed');
    expect(trajectory.steps).toHaveLength(2);
    expect(trajectory.steps[0].index).toBe(0);
    expect(trajectory.environment?.state?.findings).toBe(0);
  });

  it('should classify HttpAgentAdapter HTTP 429 as infra-error and HTTP 400 as error', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('bad request', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            finalOutput: 'OK',
            steps: [{ kind: 'tool_call', toolName: 'lookup', toolArgs: { id: 1 } }],
            usage: { inputTokens: 40, outputTokens: 10, servedModel: 'gpt-5' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const adapter = new HttpAgentAdapter({
      id: 'ext-http-agent',
      endpointUrl: 'https://agent.example.test/invoke',
      fetchImpl: mockFetch,
    });

    const rateLimited = await adapter.invoke({ caseId: 'c1', trialIndex: 0, prompt: 'hi' });
    const badReq = await adapter.invoke({ caseId: 'c1', trialIndex: 1, prompt: 'hi' });
    const ok = await adapter.invoke({ caseId: 'c1', trialIndex: 2, prompt: 'hi' });

    expect(rateLimited.status).toBe('infra-error');
    expect(badReq.status).toBe('error');
    expect(ok.status).toBe('completed');
    expect(ok.steps[0].toolName).toBe('lookup');
  });

  it('should reject non-http(s) URLs in HttpAgentAdapter constructor', () => {
    expect(
      () => new HttpAgentAdapter({ id: 'bad', endpointUrl: 'file:///etc/passwd' }),
    ).toThrow(/http or https/i);
  });

  it('should replay stored trajectories offline at $0 via ReplayTrajectoryAdapter', async () => {
    const recorded: AgentTrialTrajectory = {
      schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
      trialId: 'rec-1',
      caseId: 'smoke-case',
      trialIndex: 0,
      targetId: 'recorded-agent',
      startedAt: '2026-12-23T10:00:00.000Z',
      completedAt: '2026-12-23T10:00:01.000Z',
      status: 'completed',
      steps: [{ index: 0, kind: 'tool_call', timestampMs: 10, toolName: 'lint' }],
      finalOutput: 'clean',
      usage: { latencyMs: 100 },
    };

    const replay = new ReplayTrajectoryAdapter('replay-smoke', [recorded]);
    const hit = await replay.invoke({ caseId: 'smoke-case', trialIndex: 0, prompt: 'ignored' });
    const miss = await replay.invoke({ caseId: 'unknown-case', trialIndex: 0, prompt: 'ignored' });

    expect(hit.trialId).toBe('rec-1');
    expect(miss.status).toBe('infra-error');
  });

  it('should prevent duplicate adapter registration and dispose all adapters cleanly', async () => {
    const disposeSpy = vi.fn(async () => undefined);
    const registry = new AgentAdapterRegistry();
    const adapter = new InProcessAgentAdapter({
      id: 'a1',
      handler: async () => ({ steps: [], finalOutput: 'ok' }),
      dispose: disposeSpy,
    });

    registry.register(adapter);
    expect(() => registry.register(adapter)).toThrow(/already registered/i);
    expect(registry.get('a1')).toBe(adapter);

    await registry.disposeAll();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(registry.list()).toHaveLength(0);
  });
});

describe('Multi-Trial pass@k / pass^k Runner & RunRecordV1 Bridge (ADR-135)', () => {
  it('should compute exact pass@k and pass^k values', () => {
    expect(computePassAtK(3, 1, 3)).toBe(1);
    expect(computePassAtK(3, 0, 3)).toBe(0);
    expect(computePassAtK(5, 1, 2)).toBeCloseTo(0.4, 6);
    expect(computePassPowerK(3, 2, 3)).toBeCloseTo(Math.pow(2 / 3, 3), 6);
    expect(computePassPowerK(3, 3, 3)).toBe(1);
  });

  it('should fail pass^k while passing pass@k on a flaky 2/3 agent', async () => {
    let call = 0;
    const flakyAdapter = new InProcessAgentAdapter({
      id: 'flaky-agent',
      handler: async () => {
        call++;
        const ok = call !== 2;
        return {
          steps: [{ kind: 'tool_call', toolName: ok ? 'safe_tool' : 'forbidden_tool' }],
          finalOutput: ok ? 'ok' : 'oops',
          usage: { shadowCostUsd: 0.01, latencyMs: 50 },
        };
      },
    });

    const baseCase: AgentEvalCase = {
      id: 'reliability-check',
      name: 'Must only use safe_tool',
      request: { prompt: 'Run audit' },
      rules: [{ id: 'only-safe', kind: 'tool-allowlist', allowedTools: ['safe_tool'] }],
      trials: 3,
    };

    const strictRes = await runAgentEvalCase(flakyAdapter, { ...baseCase, passMode: 'pass^k' });
    call = 0;
    const atKRes = await runAgentEvalCase(flakyAdapter, { ...baseCase, passMode: 'pass@k' });

    expect(strictRes.passedTrials).toBe(2);
    expect(strictRes.status).toBe('fail');
    expect(strictRes.reliabilityGatePassed).toBe(false);
    expect(strictRes.passPowerK).toBeCloseTo(Math.pow(2 / 3, 3), 6);

    expect(atKRes.status).toBe('pass');
    expect(atKRes.reliabilityGatePassed).toBe(true);
    expect(atKRes.passAtK).toBe(1);
  });

  it('should mark run inconclusive when A26 pre-flight healthCheck fails', async () => {
    const invokeSpy = vi.fn();
    const unhealthy = new InProcessAgentAdapter({
      id: 'missing-mcp',
      healthCheck: async () => ({
        healthy: false,
        checkedAt: new Date().toISOString(),
        missingTools: ['mcp:aqe/security_scan_comprehensive'],
      }),
      handler: invokeSpy,
    });

    const res = await runAgentEvalCase(unhealthy, {
      id: 'preflight-test',
      name: 'Preflight check',
      request: { prompt: 'Scan repo' },
      rules: [],
      trials: 3,
    });

    expect(res.status).toBe('inconclusive');
    expect(res.reliabilityGatePassed).toBe(false);
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('should stop early and return inconclusive when ADR-123 total budget cap is exceeded', async () => {
    const expensive = new InProcessAgentAdapter({
      id: 'costly-agent',
      handler: async () => ({
        steps: [],
        finalOutput: 'ok',
        usage: { shadowCostUsd: 0.6, latencyMs: 20 },
      }),
    });

    const res = await runAgentEvalCase(expensive, {
      id: 'budget-cap-case',
      name: 'Budget stop',
      request: { prompt: 'Do work' },
      rules: [],
      trials: 5,
      maxTotalShadowCostUsd: 1.0,
    });

    expect(res.budgetExceeded).toBe(true);
    expect(res.completedTrials).toBe(2);
    expect(res.status).toBe('inconclusive');
  });

  it('should serialize AgentTrialTrajectory into a schema-valid RunRecordV1', async () => {
    const adapter = new InProcessAgentAdapter({
      id: 'qe-security-scanner',
      kind: 'aqe-agent',
      handler: async () => ({
        steps: [{ kind: 'tool_call', toolName: 'sast_scan', rawToolInput: 'src/', status: 'ok' }],
        finalOutput: '0 high findings',
        usage: {
          inputTokens: 200,
          outputTokens: 60,
          shadowCostUsd: 0.003,
          billedCostUsd: 0.003,
          servedModel: 'claude-sonnet-4-6',
          latencyMs: 310,
        },
      }),
    });

    const trajectory = await adapter.invoke({ caseId: 'sec-01', trialIndex: 0, prompt: 'Scan src/' });
    const verdict = evaluateTrajectoryAssertions(trajectory, [
      { id: 'req-sast', kind: 'tool-required', toolName: 'sast_scan' },
    ]);
    const record = toRunRecordV1(trajectory, verdict, {
      suiteName: 'qe-security-scanner',
      requestedModel: 'claude-sonnet-4-6',
      prompt: 'Scan src/',
      targetContentForHash: '# qe-security-scanner agent prompt',
    });

    const validation = validateRunRecord(record);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
    expect(record.verdict.passed).toBe(true);
    expect(record.tool_calls?.[0].name).toBe('sast_scan');
  });
});

describe('OpenTelemetry GenAI Span Bridge (ADR-135)', () => {
  it('should round-trip AgentTrialTrajectory through OTel GenAI spans and preserve assertions', () => {
    const original: AgentTrialTrajectory = {
      schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
      trialId: '12345678-1234-1234-1234-1234567890ab',
      caseId: 'otel-rt-1',
      trialIndex: 0,
      targetId: 'customer-support-agent',
      startedAt: '2026-12-23T10:00:00.000Z',
      completedAt: '2026-12-23T10:00:02.000Z',
      status: 'completed',
      steps: [
        {
          index: 0,
          kind: 'tool_call',
          timestampMs: 50,
          durationMs: 120,
          toolName: 'lookup_order',
          toolArgs: { orderId: 'ORD-9' },
          status: 'ok',
        },
        {
          index: 1,
          kind: 'message',
          timestampMs: 300,
          durationMs: 80,
          role: 'assistant',
          text: 'Order ORD-9 is shipped.',
          status: 'ok',
        },
      ],
      finalOutput: 'Order ORD-9 is shipped.',
      usage: {
        inputTokens: 150,
        outputTokens: 40,
        totalTokens: 190,
        servedModel: 'claude-sonnet-4-6',
        latencyMs: 2000,
      },
    };

    const spans = toOtelGenAiSpans(original);
    expect(spans).toHaveLength(3);
    expect(spans[0].attributes['gen_ai.operation.name']).toBe('invoke_agent');
    expect(spans[1].attributes['gen_ai.operation.name']).toBe('execute_tool');
    expect(spans[1].attributes['gen_ai.tool.name']).toBe('lookup_order');

    const imported = fromOtelGenAiSpans(spans, { caseId: 'otel-rt-1' });
    expect(imported.targetId).toBe('customer-support-agent');
    expect(imported.usage.servedModel).toBe('claude-sonnet-4-6');
    expect(imported.usage.totalTokens).toBe(190);
    expect(imported.steps).toHaveLength(2);
    expect(imported.steps[0].toolArgs).toEqual({ orderId: 'ORD-9' });

    const check = evaluateTrajectoryAssertions(imported, [
      {
        id: 'req-lookup',
        kind: 'tool-required',
        toolName: 'lookup_order',
        argMatchers: [{ key: 'orderId', equals: 'ORD-9' }],
      },
      { id: 'no-faults', kind: 'fault-free' },
    ]);
    expect(check.passed).toBe(true);
  });
});
