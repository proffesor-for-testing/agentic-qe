import { describe, expect, it } from 'vitest';
import { validateRunRecord } from '../../../../src/validation/eval-run-record.js';
import {
  HttpAgentAdapter, ReplayTrajectoryAdapter, evaluateTrajectoryAssertions,
  fromOtelGenAiSpans, fromOtelGenAiSpansOrInfraError, runAgentEvalCase,
  toOtelGenAiSpans, toRunRecordV1, type AgentTrajectoryStep,
  type AgentTrialTrajectory, type NoLoopsRule, type OtelGenAiSpan,
} from '../../../../src/domains/agent-testing/index.js';

const a = '{"q":"book","page":1}';
const b = '{"q":"book","page":2}';
const reordered = '{"page":1,"q":"book"}';
const spaced = '{ "q" : "book", "page": 1 }';
const consecutive: NoLoopsRule = { id: 'loop', kind: 'no-loops', maxConsecutiveRepeats: 2 };
const total = { ...consecutive, maxTotalRepeats: 2 };
const decoders = [fromOtelGenAiSpans, fromOtelGenAiSpansOrInfraError];

type Input = string | Pick<AgentTrajectoryStep, 'toolArgs' | 'rawToolInput' | 'toolName' | 'otelAttributes'>;

async function invoke(inputs: Input[], tied = false) {
  const steps = inputs.map((input, i) => ({
    kind: 'tool_call', timestampMs: tied ? 1 : i + 1, toolName: 'lookup',
    ...(typeof input === 'string' ? { rawToolInput: input } : input),
  }));
  const adapter = new HttpAgentAdapter({
    id: 'fixture', endpointUrl: 'https://fixture.invalid',
    fetchImpl: async () => Response.json({ steps, finalOutput: 'ok' }),
  });
  return adapter.invoke({ caseId: 'loop', trialIndex: 0, prompt: 'lookup' });
}

function spans(t: AgentTrialTrajectory): OtelGenAiSpan[] {
  return JSON.parse(JSON.stringify(toOtelGenAiSpans(t)));
}

async function check(t: AgentTrialTrajectory, rule: NoLoopsRule, status: 'pass' | 'fail' | 'inconclusive') {
  const result = evaluateTrajectoryAssertions(t, [rule]);
  expect(result.status).toBe(status);
  const record = JSON.parse(JSON.stringify(toRunRecordV1(t, result, {
    suiteName: 'otel-1745', requestedModel: 'm', prompt: 'lookup', targetContentForHash: 'fixture',
  })));
  expect(validateRunRecord(record).valid).toBe(true);
  expect(record.verdict.passed).toBe(status === 'inconclusive' ? null : status === 'pass');
  const gate = await runAgentEvalCase(new ReplayTrajectoryAdapter('replay', [t]), {
    id: t.caseId, name: 'loop', request: { prompt: 'lookup' }, rules: [rule], trials: 1, passMode: 'pass@k',
  });
  expect(gate.status).toBe(status);
  expect(gate.inconclusiveTrials).toBe(status === 'inconclusive' ? 1 : 0);
  if (status !== 'inconclusive') expect(gate.reliabilityGatePassed).toBe(status === 'pass');
}

describe('no-loops across HTTP and JSON OTel replay (#1745)', () => {
  const cases: [string, Input[], 'pass' | 'fail', NoLoopsRule?][] = [
    ['key order', [a, reordered, a], 'fail'],
    ['formatting', [a, spaced, a], 'fail'],
    ['different value', [a, b, a], 'pass'],
    ['interleaved', [a, b, reordered, b, spaced], 'pass'],
    ['total', [a, b, reordered, b, spaced], 'fail', total],
    ['nested', [a, reordered, spaced].map(x => '{"args":[' + x + ']}'), 'fail'],
    ['array order', ['{"x":[1,2]}', '{"x":[2,1]}', '{"x":[1,2]}'], 'pass'],
    ['string space', [a, a.replace('book', 'book '), a], 'pass'],
    ['tool name', [a, { toolName: 'other', rawToolInput: a }, a], 'pass'],
    ['literal', ['ls -l', 'ls  -l', 'ls -l'], 'pass'],
    ['structured', [a, reordered, spaced].map(x => ({ toolArgs: JSON.parse(x) })), 'fail'],
    ['mixed', [a, { toolArgs: JSON.parse(reordered) }, spaced], 'fail'],
    ['conflicting evidence', [a, { rawToolInput: reordered, toolArgs: JSON.parse(b) }, a], 'fail'],
    ['duplicate key', ['{"q":2}', '{"q":1,"\\u0071":2}', '{"q":2}'], 'pass'],
    ['rounded integer', ['{"n":9007199254740992}', '{"n":9007199254740993}', '{"n":9007199254740992}'], 'pass'],
    ['decimal rounding', ['{"n":1}', '{"n":1.0000000000000001}', '{"n":1}'], 'pass'],
    ['numeric format', ['{"n":0.1}', '{"n":1.00e-1}', '{"n":0.10}'], 'fail'],
    ['overflow', ['{"n":null}', '{"n":1e400}', '{"n":null}'], 'pass'],
    ['underflow', ['{"n":0}', '{"n":1e-400}', '{"n":0}'], 'pass'],
    ['colon inside a value', ['{"x":"a:b"}', '{ "x":"a:b" }', '{"x":"a:b"}'], 'fail'],
    ['malformed', ['{bad}', '{ bad }', '{bad}'], 'pass'],
    ['tool delimiter', [
      { toolName: 'a::b', rawToolInput: 'c' }, { toolName: 'a', rawToolInput: 'b::c' },
      { toolName: 'a::b', rawToolInput: 'c' },
    ], 'pass'],
    ['span-only arguments', [a, b, a].map(value => ({ otelAttributes: { 'gen_ai.tool.call.arguments': value } })), 'pass'],
    ['explicit arguments override span metadata', [a, {
      toolArgs: JSON.parse(a), otelAttributes: { 'gen_ai.tool.call.arguments': b },
    }, reordered], 'fail'],
    ['empty text', ['', {}, ''], 'pass'],
  ];

  for (const [name, inputs, status, rule = consecutive] of cases) {
    it(name, async () => {
      const t = await invoke(inputs);
      await check(t, rule, status);
      for (const decode of decoders) await check(decode(spans(t), { caseId: t.caseId }), rule, status);
    });
  }

  it('keeps raw evidence separate from object equality and from structured-only inputs', async () => {
    const t = await invoke([spaced, { toolArgs: JSON.parse(a) }, '']);
    const pattern = { id: 'literal', kind: 'forbidden-pattern', pattern: '"q" : "book"' } as const;
    for (const trial of [t, ...decoders.map(decode => decode(spans(t), { caseId: t.caseId }))]) {
      expect(trial.steps[0].rawToolInput).toBe(spaced);
      expect(trial.steps[1].rawToolInput).toBeUndefined();
      expect(trial.steps[2].rawToolInput).toBe('');
      expect(evaluateTrajectoryAssertions(trial, [pattern]).status).toBe('fail');
    }
  });

  it('keeps an unknown order inconclusive only when the order matters', async () => {
    const t = await invoke([a, b, reordered], true);
    const once = { ...consecutive, maxConsecutiveRepeats: 1 };
    const unordered = spans(t);
    for (const span of unordered) delete (span.attributes as Record<string, unknown>)['aqe.step.index'];
    await check(t, once, 'pass');
    for (const decode of decoders) {
      await check(decode(spans(t), { caseId: t.caseId }), once, 'pass');
      const replay = decode(unordered, { caseId: t.caseId });
      await check(replay, once, 'inconclusive');
      await check(replay, { ...once, maxTotalRepeats: 1 }, 'fail');
    }
  });
});
