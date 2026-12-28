import { describe, expect, it } from 'vitest';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  ReplayTrajectoryAdapter,
  evaluateTrajectoryAssertions,
  fromOtelGenAiSpans,
  runAgentEvalCase,
  toOtelGenAiSpans,
  toRunRecordV1,
  type AgentTrialTrajectory,
  type OtelGenAiSpan,
} from '../../../../src/domains/agent-testing/index.js';

const meta = { caseId: 'a' };
const tools = ['plan', 'execute'];
const required = { id: 'req', kind: 'tool-required', toolName: 'plan' } as const;

function exported(names = tools, times: number[] = [], trialIndex = 0) {
  return toOtelGenAiSpans({
    ...meta,
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: 'a'.repeat(32),
    trialIndex,
    targetId: 'agent-a',
    startedAt: '2026-12-23T10:00:00.000Z',
    completedAt: '2026-12-23T10:00:01.000Z',
    status: 'completed',
    steps: names.map((toolName, index) => ({
      index, kind: 'tool_call', toolName, timestampMs: times[index] ?? 20, durationMs: 0, status: 'ok',
    })),
    finalOutput: '',
    usage: { latencyMs: 1000 },
  });
}

function legacy(spans: OtelGenAiSpan[]) {
  return spans.map(span => {
    const attributes = { ...span.attributes };
    delete attributes['aqe.step.index'];
    return { ...span, attributes };
  });
}

describe.each(['strict', 'subsequence'] as const)('OTel %s tool order (#1729)', mode => {
  const order = { id: 'ord', kind: 'tool-order', sequence: tools, mode } as const;
  const grade = (trial: AgentTrialTrajectory, sequence = tools) =>
    evaluateTrajectoryAssertions(trial, [{ ...order, sequence }]);

  it('ignores opaque IDs and input order, grading only distinct starts', () => {
    const statuses = [];
    for (const time of [20, 30, 10]) {
      const [root, plan, execute] = legacy(exported(tools, [20, time]));
      for (const [a, b] of [[plan, execute], [execute, plan]]) {
        const spans = [root, { ...plan, spanId: a.spanId }, { ...execute, spanId: b.spanId }];
        for (const input of [spans, [...spans].reverse()]) {
          const trial = fromOtelGenAiSpans(input, meta);
          statuses.push(grade(trial).status);
          expect(evaluateTrajectoryAssertions(trial, [required]).status).toBe('pass');
        }
      }
    }
    expect(statuses).toEqual(['inconclusive', 'pass', 'fail'].flatMap(status => Array(4).fill(status)));
  });

  it('uses complete ordinals across nested spans and ignores stale or invalid sets', () => {
    const [root, first, second] = exported();
    const plan = { ...first, spanId: 'f'.repeat(16) };
    const execute = { ...second, parentSpanId: plan.spanId, spanId: '1'.repeat(16) };
    const indexed = (span: OtelGenAiSpan, value: string | number) =>
      ({ ...span, attributes: { ...span.attributes, 'aqe.step.index': value } });
    const shuffled = [execute, root, plan];
    expect(grade(fromOtelGenAiSpans(shuffled, meta)).status).toBe('pass');
    expect(grade(fromOtelGenAiSpans(legacy(shuffled), meta)).status).toBe('inconclusive');
    expect(grade(fromOtelGenAiSpans([indexed(execute, 0), root, indexed(plan, 1)], meta)).status).toBe('fail');
    for (const bad of [legacy([execute])[0], ...[0, -1, 2, 0.5, '1'].map(i => indexed(execute, i))]) {
      const trial = fromOtelGenAiSpans([plan, root, bad], meta);
      expect(grade(trial).status).toBe('inconclusive');
      expect(grade(fromOtelGenAiSpans(toOtelGenAiSpans(trial), meta)).status).toBe('inconclusive');
    }
    const [, , , later] = exported([...tools, 'end'], [20, 20, 30]);
    const contradictory = [root, plan, indexed(later, 1), indexed(execute, 2)];
    expect(grade(fromOtelGenAiSpans(contradictory, meta)).status).toBe('inconclusive');
  });

  it('keeps repeated calls under all six ID assignments and input permutations', () => {
    const names = ['plan', 'plan', 'execute'];
    const [root, ...calls] = legacy(exported(names));
    const permutations = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const ids of permutations) {
      const assigned = calls.map((s, i) => ({ ...s, spanId: calls[ids[i]].spanId }));
      for (const order of permutations) {
        const trial = fromOtelGenAiSpans([root, ...order.map(i => assigned[i])], meta);
        expect(grade(trial, names).status).toBe('inconclusive');
        expect(grade(trial, ['plan']).status).toBe('pass');
        expect(grade(trial, ['plan', 'plan', 'plan']).status).toBe('fail');
      }
    }
  });

  it('does not discard decisive evidence inside or outside a tie', () => {
    const check = (names: string[], starts: number[], sequence = tools) =>
      grade(fromOtelGenAiSpans(legacy(exported(names, starts)), meta), sequence).status;
    expect(check(['plan', 'plan'], [0, 0], ['plan', 'plan'])).toBe('pass');
    expect(check([...tools, ...tools], [0, 0, 1, 2])).toBe('pass');
    expect(check(['plan', 'x', 'y', 'execute'], [0, 1, 1, 2])).toBe(mode === 'strict' ? 'fail' : 'pass');
    expect(check(['plan', 'x', 'execute'], [0, 0, 1])).toBe(mode === 'strict' ? 'inconclusive' : 'pass');
  });

  it('requires a fixed match window for strict order across ambiguous starts', () => {
    // Both permutations contain plan -> execute, but in different positions.
    const spans = legacy(exported(['plan', 'plan', 'execute'], [10, 20, 20]));
    expect(grade(fromOtelGenAiSpans(spans, meta)).status).toBe(mode === 'strict' ? 'inconclusive' : 'pass');
  });

  it('keeps separate pre-root starts across legacy replay', () => {
    const names = [...tools, 'read', 'save'];
    const spans = legacy(exported(names, [-3, -3, -2, -1]));
    const trial = fromOtelGenAiSpans(toOtelGenAiSpans(fromOtelGenAiSpans(spans, meta)), meta);
    expect(grade(trial).status).toBe('inconclusive');
    expect(grade(trial, ['read', 'save']).status).toBe('pass');
  });

  it('reports missing evidence through replay without counting it as a miss', async () => {
    const trials = [20, 30, 10].map((time, trialIndex) =>
      fromOtelGenAiSpans(legacy(exported(tools, [20, time], trialIndex)), { ...meta, trialIndex }));
    const result = evaluateTrajectoryAssertions(trials[0], [order, required]);
    expect(result.inconclusiveReason).toMatch(/ord: .*start/i);
    expect(result.checks[1].passed).toBe(true);
    expect(evaluateTrajectoryAssertions(trials[0], [order, { ...required, toolName: 'absent' }]).status).toBe('fail');
    const record = toRunRecordV1(trials[0], result, {
      suiteName: 'order', requestedModel: 'test', prompt: 'go', targetContentForHash: 'agent',
    });
    expect(record.verdict.passed).toBeNull();
    const metrics = await runAgentEvalCase(new ReplayTrajectoryAdapter('replay', trials), {
      id: 'a', name: 'order', request: { prompt: 'go' }, rules: [order], trials: 3,
    });
    expect(metrics).toMatchObject({ completedTrials: 2, inconclusiveTrials: 1, passedTrials: 1, passAt1: 0.5 });
  });
});

describe('OTel ties in precedence and loop rules (#1729)', () => {
  const before = { id: 'before', kind: 'required-before', gate: 'deploy', prerequisite: 'plan' } as const;
  const deny = { id: 'deny', kind: 'tool-denylist', deniedTools: ['deploy'], unlessPrecededBy: 'plan' } as const;
  const forbidden = { id: 'pattern', kind: 'forbidden-pattern', pattern: 'deploy', unlessPrecededBy: 'plan' } as const;
  const loops = { id: 'loops', kind: 'no-loops', maxConsecutiveRepeats: 1 } as const;
  const imported = (names: string[], times: number[] = []) => fromOtelGenAiSpans(legacy(exported(names, times)), meta);

  it('abstains only on the affected rules under either span ID assignment', () => {
    for (const names of [['plan', 'deploy'], ['a', 'b', 'a']]) {
      const rules = names.length === 2 ? [before, deny, forbidden] : [loops];
      const [root, first, second, ...rest] = legacy(exported(names));
      for (const [a, b] of [[first, second], [second, first]]) {
        const trial = fromOtelGenAiSpans([
          root, { ...first, spanId: a.spanId }, { ...second, spanId: b.spanId }, ...rest,
        ], meta);
        const result = evaluateTrajectoryAssertions(trial, [...rules, { ...required, toolName: names[0] }]);
        expect(result.status).toBe('inconclusive');
        for (const check of result.checks.slice(0, -1)) expect(check.inconclusiveReason).toMatch(/start/i);
        expect(result.checks.at(-1)?.passed).toBe(true);
        expect(evaluateTrajectoryAssertions(trial, [...rules, { ...required, toolName: 'absent' }]).status).toBe('fail');
      }
      expect(evaluateTrajectoryAssertions(fromOtelGenAiSpans(exported(names), meta), rules).status).toBe('pass');
      const swapped = [names[1], names[0], ...names.slice(2)];
      expect(evaluateTrajectoryAssertions(fromOtelGenAiSpans(exported(swapped), meta), rules).status).toBe('fail');
    }
  });

  it('respects earlier evidence and never lets the first gate exempt itself', () => {
    for (const rule of [before, deny, forbidden]) {
      const check = (names: string[], times?: number[]) => evaluateTrajectoryAssertions(imported(names, times), [rule]).status;
      expect(check(['plan', 'deploy', 'plan'], [0, 1, 1])).toBe('pass');
      expect(check(['deploy', 'plan', 'deploy'], [0, 1, 1])).toBe('fail');
      expect(check(['plan', 'other', 'deploy'], [0, 0, 1])).toBe('pass');
      expect(check(['deploy', 'other', 'plan'], [0, 0, 1])).toBe('fail');
    }
    const trial = imported(['deploy', 'deploy']);
    const result = evaluateTrajectoryAssertions(trial, [
      { ...before, prerequisite: 'deploy' },
      { ...deny, unlessPrecededBy: 'deploy' },
      { ...forbidden, unlessPrecededBy: 'deploy' },
    ]);
    expect(result.fatalFailures.map(f => f.ruleId)).toEqual(['before', 'deny', 'pattern']);
    // A violation is certain, but either of these steps could have gone first.
    expect(result.fatalFailures.every(f => f.stepIndex === undefined)).toBe(true);
    const single = evaluateTrajectoryAssertions(imported(['deploy', 'other']), [
      { ...deny, unlessPrecededBy: 'deploy' },
    ]);
    expect(single.fatalFailures[0]).toMatchObject({ ruleId: 'deny', stepIndex: 0 });
    const overlap = imported(['deploy', 'plan']);
    const both = evaluateTrajectoryAssertions(overlap, [
      { ...before, prerequisite: 'plan|deploy' },
      { ...deny, unlessPrecededBy: 'plan|deploy' },
      { ...forbidden, unlessPrecededBy: 'plan|deploy' },
    ]);
    expect(both.checks.every(check => check.inconclusiveReason)).toBe(true);
    const warning = evaluateTrajectoryAssertions(overlap, [{ ...deny, severity: 'warning' }]);
    expect(warning.status).toBe('pass');
    expect(warning.checks[0].inconclusiveReason).toMatch(/start/i);
    expect(warning.warnings).toEqual([]);
  });

  it('applies scope to gates and corpusKinds to both gates and precedents', () => {
    const [root, plan, deploy] = legacy(exported(['plan', 'deploy']));
    const message = { ...plan, attributes: { 'aqe.step.kind': 'message', 'gen_ai.message.content': 'plan' } };
    const trial = fromOtelGenAiSpans([root, message, deploy], meta);
    expect(evaluateTrajectoryAssertions(trial, [deny]).status).toBe('inconclusive');
    for (const rule of [before, forbidden]) {
      const scoped = { ...rule, scope: 'tool_call' } as const;
      expect(evaluateTrajectoryAssertions(trial, [scoped]).status).toBe('inconclusive');
      expect(evaluateTrajectoryAssertions(trial, [{ ...scoped, corpusKinds: ['tool_call'] }]).status).toBe('fail');
      expect(evaluateTrajectoryAssertions(trial, [{ ...scoped, corpusKinds: ['message'] }]).status).toBe('pass');
      expect(evaluateTrajectoryAssertions(trial, [{ ...rule, scope: 'message' }]).status).toBe('pass');
    }
  });

  it('checks the whole trajectory, including forced runs across groups and independent totals', () => {
    const check = (names: string, times: number[], maxConsecutiveRepeats = 1) =>
      evaluateTrajectoryAssertions(imported([...names], times), [{ ...loops, maxConsecutiveRepeats }]).status;
    expect(check('abc', [0, 0, 0])).toBe('pass');
    expect(check('aaab', [0, 0, 0, 0])).toBe('fail');
    expect(check('aba', [0, 0, 1])).toBe('inconclusive');
    expect(check('aaba', [0, 1, 1, 2])).toBe('fail');
    expect(check('abaaba', [0, 0, 0, 1, 1, 1])).toBe('fail');
    expect(check('abaca', [0, 0, 1, 2, 2], 2)).toBe('inconclusive');
    expect(check('abacc', [0, 0, 0, 1, 2])).toBe('fail');
    expect(check('ccaba', [0, 1, 2, 2, 2])).toBe('fail');
    expect(evaluateTrajectoryAssertions(imported(['a', 'b', 'a']), [{ ...loops, maxTotalRepeats: 1 }]).status).toBe('fail');
  });

  it('compares canonical object arguments and preserves raw input distinctions', () => {
    const [root, ...calls] = legacy(exported(['read', 'read']));
    const check = (args: string[]) => {
      const spans = calls.map((s, i) => ({
        ...s, attributes: { ...s.attributes, 'gen_ai.tool.call.arguments': args[i] },
      }));
      return evaluateTrajectoryAssertions(fromOtelGenAiSpans([root, ...spans], meta), [loops]).status;
    };
    expect(check(['{"a":1,"b":2}', '{"b":2,"a":1}'])).toBe('fail');
    expect(check(['{"a":1}', '{"a":2}'])).toBe('pass');
    expect(check(['one', 'two'])).toBe('pass');
  });
});
