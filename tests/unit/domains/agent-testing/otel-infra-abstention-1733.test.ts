/**
 * Regression tests for #1733: an infrastructure abstention (HTTP 429/5xx from
 * the target's upstream) must stay an abstention after an OpenTelemetry
 * export/import round trip. The root's `aqe.eval.status` is authoritative on
 * AQE exports; generic spans without it keep the legacy span-code mapping, and
 * malformed or contradictory statuses are typed import errors.
 */

import { describe, it, expect } from 'vitest';
import { validateRunRecord } from '../../../../src/validation/eval-run-record.js';
import {
  HttpAgentAdapter,
  OtelTrialImportError,
  evaluateTrajectoryAssertions,
  fromOtelGenAiSpans,
  fromOtelGenAiSpansOrInfraError,
  runAgentEvalCase,
  toOtelGenAiSpans,
  toRunRecordV1,
  type AgentEvalCase,
  type AgentTargetAdapter,
  type AgentTrialTrajectory,
  type FromOtelSpansMetadata,
  type OtelGenAiSpan,
  type ReliabilityPassMode,
  type TrajectoryAssertionRule,
} from '../../../../src/domains/agent-testing/index.js';

type Decoder = (s: readonly OtelGenAiSpan[], m: FromOtelSpansMetadata) => AgentTrialTrajectory;
const DECODERS: ReadonlyArray<readonly [string, Decoder]> = [
  ['fromOtelGenAiSpans', fromOtelGenAiSpans],
  ['fromOtelGenAiSpansOrInfraError', fromOtelGenAiSpansOrInfraError],
];

const rules: TrajectoryAssertionRule[] = [{ kind: 'max-steps', id: 'cap', maxSteps: 3 }];

function httpTarget(status: number): HttpAgentAdapter {
  return new HttpAgentAdapter({
    id: 'tester',
    endpointUrl: 'https://fixture.invalid',
    defaultTimeoutMs: 20,
    fetchImpl: async (_url, init) => {
      if (status === 0) {
        // Never answers: the adapter's own timeout aborts the request.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      return new Response(status === 200 ? JSON.stringify({ finalOutput: 'ok' }) : '{}', { status });
    },
  });
}

async function invoke(status: number, trialIndex = 0): Promise<AgentTrialTrajectory> {
  return httpTarget(status).invoke({ caseId: 'status', trialIndex, prompt: 'question' });
}

function roundTrip(t: AgentTrialTrajectory): OtelGenAiSpan[] {
  return JSON.parse(JSON.stringify(toOtelGenAiSpans(t))) as OtelGenAiSpan[];
}

function record(t: AgentTrialTrajectory) {
  const result = evaluateTrajectoryAssertions(t, rules);
  const rec = JSON.parse(
    JSON.stringify(
      toRunRecordV1(t, result, { suiteName: 'otel-1733', requestedModel: 'm', prompt: 'question', targetContentForHash: 'agent' }),
    ),
  );
  expect(validateRunRecord(rec).valid).toBe(true);
  return { result, rec };
}

describe('#1733 issue reproduction: HTTP 429 survives the OTel round trip', () => {
  it('stays inconclusive through both decoders', async () => {
    const t = await invoke(429);
    const spans = roundTrip(t);
    expect(evaluateTrajectoryAssertions(t, rules).status).toBe('inconclusive');
    expect(spans[0].attributes['aqe.eval.status']).toBe('infra-error');
    for (const [, decode] of DECODERS) {
      const replay = decode(spans, { caseId: t.caseId });
      expect(evaluateTrajectoryAssertions(replay, rules).status).toBe('inconclusive');
    }
  });
});

describe('#1733 transient upstream statuses replay as abstentions', () => {
  for (const code of [429, 502, 503, 504]) {
    for (const [name, decode] of DECODERS) {
      it(`HTTP ${code} via ${name}`, async () => {
        const t = await invoke(code);
        const replay = decode(roundTrip(t), { caseId: t.caseId });
        expect(replay.status).toBe('infra-error');
        const { result, rec } = record(replay);
        expect(result.status).toBe('inconclusive');
        expect(rec.verdict.passed).toBeNull();
        expect(rec.missing['verdict.passed']).toEqual(expect.any(String));
        // The reason is a fixed provenance note, not the adapter's raw diagnostic.
        expect(replay.error).not.toContain('fixture.invalid');
      });
    }
  }
});

describe('#1733 fully observed outcomes keep their verdicts', () => {
  const cases = [
    { name: '200 pass', code: 200, status: 'completed', verdict: 'pass' },
    { name: '400 fail', code: 400, status: 'error', verdict: 'fail' },
    { name: 'timeout fail', code: 0, status: 'timeout', verdict: 'fail' },
  ] as const;
  for (const c of cases) {
    for (const [name, decode] of DECODERS) {
      it(`${c.name} via ${name}`, async () => {
        const t = await invoke(c.code);
        expect(t.status).toBe(c.status);
        const replay = decode(roundTrip(t), { caseId: t.caseId });
        expect(replay.status).toBe(c.status);
        const { result, rec } = record(replay);
        expect(result.status).toBe(c.verdict);
        expect(rec.verdict.passed).toBe(c.verdict === 'pass');
        expect(replay.error).toBeUndefined();
      });
    }
  }
});

function root(statusCode: OtelGenAiSpan['statusCode'], status?: unknown): OtelGenAiSpan {
  const attributes: Record<string, unknown> = { 'gen_ai.operation.name': 'invoke_agent' };
  if (status !== undefined) attributes['aqe.eval.status'] = status;
  return {
    traceId: 'f'.repeat(32),
    spanId: 'root',
    name: 'invoke_agent x',
    kind: 'INTERNAL',
    startTimeUnixMs: 0,
    endTimeUnixMs: 10,
    statusCode,
    attributes: attributes as OtelGenAiSpan['attributes'],
  };
}

describe('#1733 root status resolution', () => {
  it('keeps the legacy span-code mapping when aqe.eval.status is absent', () => {
    expect(fromOtelGenAiSpans([root('ERROR')], { caseId: 'c' }).status).toBe('error');
    expect(fromOtelGenAiSpans([root('OK')], { caseId: 'c' }).status).toBe('completed');
    expect(fromOtelGenAiSpans([root('UNSET')], { caseId: 'c' }).status).toBe('completed');
  });

  it('accepts completed with an UNSET root code', () => {
    expect(fromOtelGenAiSpans([root('UNSET', 'completed')], { caseId: 'c' }).status).toBe('completed');
  });

  it('never invents an abstention from a child span attribute', () => {
    const child: OtelGenAiSpan = {
      ...root('ERROR', 'infra-error'),
      spanId: 'child',
      parentSpanId: 'root',
      attributes: { 'gen_ai.operation.name': 'execute_tool', 'aqe.eval.status': 'infra-error' },
    };
    for (const [, decode] of DECODERS) {
      expect(decode([root('ERROR'), child], { caseId: 'c' }).status).toBe('error');
      expect(decode([root('OK'), child], { caseId: 'c' }).status).toBe('completed');
    }
  });

  const invalid: ReadonlyArray<readonly [string, OtelGenAiSpan]> = [
    ['infra-error with OK', root('OK', 'infra-error')],
    ['infra-error with UNSET', root('UNSET', 'infra-error')],
    ['timeout with OK', root('OK', 'timeout')],
    ['completed with ERROR', root('ERROR', 'completed')],
    ['unknown status string', root('ERROR', 'rate-limited')],
    ['non-string status', root('ERROR', 429)],
    ['boolean status', root('OK', true)],
  ];
  for (const [name, span] of invalid) {
    it(`rejects ${name} as invalid-status; the safe decoder abstains`, () => {
      expect(() => fromOtelGenAiSpans([span], { caseId: 'c' })).toThrow(OtelTrialImportError);
      try {
        fromOtelGenAiSpans([span], { caseId: 'c' });
      } catch (err) {
        expect((err as OtelTrialImportError).code).toBe('invalid-status');
      }
      const safe = fromOtelGenAiSpansOrInfraError([span], { caseId: 'c' });
      expect(safe.status).toBe('infra-error');
      const { result, rec } = record(safe);
      expect(result.status).toBe('inconclusive');
      expect(rec.verdict.passed).toBeNull();
    });
  }

  it('keeps #1719 structural errors ahead of status errors', () => {
    const other: OtelGenAiSpan = { ...root('OK'), traceId: 'e'.repeat(32), spanId: 'other' };
    try {
      fromOtelGenAiSpans([root('OK', 'bogus'), other], { caseId: 'c' });
      expect.unreachable();
    } catch (err) {
      expect((err as OtelTrialImportError).code).toBe('mixed-trace');
    }
  });
});

/** Runs the HTTP adapter, then exports and reimports each trial. */
function replayAdapter(codes: readonly number[], decode: Decoder | null): AgentTargetAdapter {
  return {
    id: 'tester',
    kind: 'http-endpoint',
    capabilities: { multiTurn: false, toolUse: true, mcpSupport: false, sandboxed: false, streamingTraces: false },
    async invoke(request) {
      const t = await httpTarget(codes[request.trialIndex]).invoke(request);
      return decode ? decode(roundTrip(t), { caseId: request.caseId, trialIndex: request.trialIndex }) : t;
    },
  };
}

function evalCase(passMode: ReliabilityPassMode): AgentEvalCase {
  return { id: 'status', name: 'status', request: { prompt: 'question' }, rules, trials: 2, passMode, minPassRate: 1 };
}

const PATHS: ReadonlyArray<readonly [string, Decoder | null]> = [['direct', null], ...DECODERS];

describe('#1733 k=2 runner verdicts match direct and replayed trials', () => {
  const matrix: ReadonlyArray<{ codes: number[]; expect: Record<ReliabilityPassMode, string>; completed: number }> = [
    { codes: [200, 429], expect: { 'pass^k': 'inconclusive', 'min-rate': 'inconclusive', 'pass@k': 'pass' }, completed: 1 },
    { codes: [400, 503], expect: { 'pass^k': 'fail', 'min-rate': 'fail', 'pass@k': 'inconclusive' }, completed: 1 },
    { codes: [200, 400], expect: { 'pass^k': 'fail', 'min-rate': 'fail', 'pass@k': 'pass' }, completed: 2 },
    { codes: [200, 200], expect: { 'pass^k': 'pass', 'min-rate': 'pass', 'pass@k': 'pass' }, completed: 2 },
  ];
  for (const row of matrix) {
    for (const [pathName, decode] of PATHS) {
      for (const mode of ['pass^k', 'min-rate', 'pass@k'] as const) {
        it(`[${row.codes.join(',')}] ${mode} via ${pathName}`, async () => {
          const m = await runAgentEvalCase(replayAdapter(row.codes, decode), evalCase(mode), { skipHealthCheck: true });
          expect(m.status).toBe(row.expect[mode]);
          expect(m.completedTrials).toBe(row.completed);
          expect(m.inconclusiveTrials).toBe(2 - row.completed);
          if (row.codes.join(',') === '200,429') expect(m.passAt1).toBe(1);
        });
      }
    }
  }
});
