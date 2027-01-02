/**
 * #1761: argMatchers, text rules and no-loops read the same tool input on the
 * direct path and on OTel replay, parse repeated inputs once, and treat deep
 * raw JSON the same way on every host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HttpAgentAdapter, evaluateTrajectoryAssertions, fromOtelGenAiSpans, fromOtelGenAiSpansOrInfraError,
  toOtelGenAiSpans, type AgentTrajectoryStep, type AgentTrialTrajectory, type OtelGenAiSpan,
  type TrajectoryAssertionRule,
} from '../../../../src/domains/agent-testing/index.js';
import {
  MAX_TOOL_ARGUMENT_DEPTH, parseToolObject, toolCallIdentity,
} from '../../../../src/domains/agent-testing/tool-arguments.js';

type Input = string | Pick<AgentTrajectoryStep, 'toolArgs' | 'rawToolInput' | 'toolName' | 'otelAttributes'>;
type Status = 'pass' | 'fail';

async function invoke(inputs: Input[]): Promise<AgentTrialTrajectory> {
  const steps = inputs.map((input, i) => ({
    kind: 'tool_call', timestampMs: i + 1, toolName: 'lookup',
    ...(typeof input === 'string' ? { rawToolInput: input } : input),
  }));
  const adapter = new HttpAgentAdapter({
    id: 'fixture', endpointUrl: 'https://fixture.invalid',
    fetchImpl: async () => Response.json({ steps, finalOutput: 'ok' }),
  });
  return adapter.invoke({ caseId: 'parity', trialIndex: 0, prompt: 'lookup' });
}

function replays(t: AgentTrialTrajectory): AgentTrialTrajectory[] {
  const spans = JSON.parse(JSON.stringify(toOtelGenAiSpans(t))) as OtelGenAiSpan[];
  return [fromOtelGenAiSpans, fromOtelGenAiSpansOrInfraError].map(decode => decode(spans, { caseId: t.caseId }));
}

async function expectEverywhere(inputs: Input[], rule: TrajectoryAssertionRule, status: Status) {
  const direct = await invoke(inputs);
  for (const trial of [direct, ...replays(direct)]) {
    expect(evaluateTrajectoryAssertions(trial, [rule]).status).toBe(status);
  }
}

const span = (value: string, rawInput?: boolean): Input => ({
  otelAttributes: { 'gen_ai.tool.call.arguments': value, ...(rawInput ? { 'aqe.tool.raw_input': true } : {}) },
});

describe('tool-required argMatchers on raw and span-only input (#1761 item 1)', () => {
  const book = { id: 'req', kind: 'tool-required', toolName: 'lookup', argMatchers: [{ key: 'q', equals: 'book' }] } as const;
  const cases: [string, Input[], Status, TrajectoryAssertionRule?][] = [
    ['raw-only JSON object', ['{ "q" : "book" }'], 'pass'],
    ['raw-only, wrong value', ['{ "q" : "pen" }'], 'fail'],
    ['raw-only, nested regex', ['{"filter":{"q":"book-42"}}'], 'pass',
      { ...book, argMatchers: [{ key: 'filter.q', regex: '^book-\\d+$', type: 'string' }] }],
    ['raw literal text has no arguments', ['q=book'], 'fail'],
    ['raw text wins over structured arguments', [{ rawToolInput: '{"q":"book"}', toolArgs: { q: 'pen' } }], 'pass'],
    ['structured arguments', [{ toolArgs: { q: 'book' } }], 'pass'],
    ['span-only arguments', [span('{"q":"book"}')], 'pass'],
    ['span-only raw-flagged arguments', [span('{ "q":"book" }', true)], 'pass'],
    ['explicit arguments override span metadata', [{ toolArgs: { q: 'pen' }, ...span('{"q":"book"}') }], 'fail'],
    ['duplicate keys stay opaque', ['{"q":"book","q":"pen"}'], 'fail'],
  ];
  for (const [name, inputs, status, rule = book] of cases) {
    it(name, () => expectEverywhere(inputs, rule, status));
  }
});

describe('text rules read span-only arguments like replay does (#1761 item 2)', () => {
  const drop = { id: 'drop', kind: 'forbidden-pattern', pattern: 'DROP TABLE', scope: 'tool_call' } as const;
  const spaced = { id: 'spaced', kind: 'forbidden-pattern', pattern: '"q" : "book"', scope: 'tool_call' } as const;

  it('span-only arguments feed forbidden-pattern', () =>
    expectEverywhere([span('{"sql":"DROP TABLE users"}')], drop, 'fail'));
  it('span-only literal text feeds forbidden-pattern', () => expectEverywhere([span('DROP TABLE users')], drop, 'fail'));
  it('span-only JSON is normalized unless it carries aqe.tool.raw_input', async () => {
    await expectEverywhere([span('{ "q" : "book" }')], spaced, 'pass');
    await expectEverywhere([span('{ "q" : "book" }', true)], spaced, 'fail');
  });
  it('no-loops and text rules see one input for span-only steps', async () => {
    const loop = { id: 'loop', kind: 'no-loops', maxConsecutiveRepeats: 1 } as const;
    await expectEverywhere([span('{"sql":"DROP TABLE users"}'), span('{ "sql" : "DROP TABLE users" }')], loop, 'fail');
  });
});

describe('parsing repeated raw input (#1761 item 3)', () => {
  afterEach(() => vi.restoreAllMocks());
  const big = JSON.stringify({ q: 'book', items: Array.from({ length: 2000 }, (_, i) => ({ id: i, v: i / 7 })) });
  const parsesOf = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([text]) => text === big).length;

  it('parses byte-for-byte equal consecutive inputs once', async () => {
    const t = await invoke(Array.from({ length: 20 }, () => big));
    expect(new Set(t.steps.map(s => s.rawToolInput)).size).toBe(1);
    const parse = vi.spyOn(JSON, 'parse');
    const rules: TrajectoryAssertionRule[] = [
      { id: 'loop', kind: 'no-loops', maxConsecutiveRepeats: 19 },
      { id: 'req', kind: 'tool-required', toolName: 'lookup', argMatchers: [{ key: 'q', equals: 'book' }] },
      { id: 'pat', kind: 'forbidden-pattern', pattern: 'never-there' },
    ];
    const result = evaluateTrajectoryAssertions(t, rules);
    expect(result.status).toBe('fail');
    expect(result.fatalFailures.map(f => f.ruleId)).toEqual(['loop']);
    expect(parsesOf(parse)).toBe(1);
    // A second evaluation of the same steps reuses the cached reads.
    evaluateTrajectoryAssertions(t, rules);
    expect(parsesOf(parse)).toBe(1);
  });

  it('re-reads a step whose input changed after it was cached', () => {
    const step = { index: 0, kind: 'tool_call', timestampMs: 0, toolName: 'lookup', rawToolInput: '{"a":1,"b":2}' };
    const first = toolCallIdentity(step);
    expect(toolCallIdentity({ ...step, rawToolInput: '{"b":2,"a":1}' })).toBe(first);
    step.rawToolInput = '{"a":1,"b":3}';
    expect(toolCallIdentity(step)).not.toBe(first);
    step.rawToolInput = '{"a":1,"b":2}';
    expect(toolCallIdentity(step)).toBe(first);
  });

  it('does not reuse a previous parse for different text or a different tool', () => {
    const a = { index: 0, kind: 'tool_call', timestampMs: 0, toolName: 'x', rawToolInput: '{"a":1}' } as const;
    const b = { ...a, index: 1, toolName: 'y' } as const;
    const c = { ...a, index: 2, rawToolInput: '{"a":2}' } as const;
    toolCallIdentity(a);
    expect(toolCallIdentity(b, a)).toBe(JSON.stringify(['y', { a: 1 }]));
    expect(toolCallIdentity(c, a)).toBe(JSON.stringify(['x', { a: 2 }]));
  });
});

describe('explicit raw JSON depth limit (#1761 item 5)', () => {
  const nested = (depth: number, inner: string) => '{"a":'.repeat(depth - 1) + inner + '}'.repeat(depth - 1);
  const loop = { id: 'loop', kind: 'no-loops', maxConsecutiveRepeats: 1 } as const;

  it('uses a fixed limit well inside any host stack', () => {
    expect(MAX_TOOL_ARGUMENT_DEPTH).toBe(256);
  });

  it('compares input at the limit structurally', async () => {
    const x = nested(MAX_TOOL_ARGUMENT_DEPTH, '{"x":1,"y":2}');
    const y = nested(MAX_TOOL_ARGUMENT_DEPTH, '{"y":2,"x":1}');
    expect(parseToolObject(x)).toBeDefined();
    await expectEverywhere([x, y], loop, 'fail');
  });

  it('keeps input just above the limit opaque', async () => {
    const x = nested(MAX_TOOL_ARGUMENT_DEPTH + 1, '{"x":1,"y":2}');
    const y = nested(MAX_TOOL_ARGUMENT_DEPTH + 1, '{"y":2,"x":1}');
    expect(parseToolObject(x)).toBeUndefined();
    await expectEverywhere([x, y], loop, 'pass');
    await expectEverywhere([x, x], loop, 'fail');
  });

  it('counts arrays and ignores brackets inside strings', () => {
    const arrays = (n: number) => '{"a":' + '['.repeat(n) + ']'.repeat(n) + '}';
    expect(parseToolObject(arrays(MAX_TOOL_ARGUMENT_DEPTH - 1))).toBeDefined();
    expect(parseToolObject(arrays(MAX_TOOL_ARGUMENT_DEPTH))).toBeUndefined();
    expect(parseToolObject(JSON.stringify({ s: '{['.repeat(10_000) }))).toBeDefined();
  });

  it('gives the same answer for input far deeper than a host stack', () => {
    expect(parseToolObject(nested(200_000, '{}'))).toBeUndefined();
  });
});
