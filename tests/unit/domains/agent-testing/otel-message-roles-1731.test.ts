/**
 * Regression tests for #1731: the OTel GenAI importer must never record a
 * user, system or roleless message as the agent's reply. Without an explicit
 * `finalOutput`, only an attributable terminal assistant turn counts; anything
 * else is missing evidence, and the run record carries no assistant message.
 *
 * Each case runs the real exporter, both importers, the assertion engine, the
 * run-record serializer, a JSON round trip and the validator, for both span
 * orders.
 */

import { describe, it, expect } from 'vitest';
import { validateRunRecord } from '../../../../src/validation/eval-run-record.js';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  RuleInconclusiveError,
  evaluateTrajectoryAssertions,
  fromOtelGenAiSpans,
  fromOtelGenAiSpansOrInfraError,
  requireFinalOutput,
  toOtelGenAiSpans,
  toRunRecordV1,
  type AgentTrajectoryStep,
  type AgentTrialTrajectory,
  type FromOtelSpansMetadata,
  type OtelGenAiSpan,
  type TrajectoryAssertionRule,
} from '../../../../src/domains/agent-testing/index.js';

const STARTED = '2026-12-23T10:00:00.000Z';
const COMPLETED = '2026-12-23T10:00:01.000Z';

type Role = 'user' | 'assistant' | 'system' | undefined;

function msg(index: number, timestampMs: number, role: Role, text: string | undefined): AgentTrajectoryStep {
  return {
    index,
    kind: 'message',
    timestampMs,
    durationMs: 1,
    status: 'ok',
    ...(role ? { role } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

function tool(index: number, timestampMs: number, toolName: string): AgentTrajectoryStep {
  return { index, kind: 'tool_call', timestampMs, durationMs: 1, toolName, status: 'ok' };
}

function trial(steps: AgentTrajectoryStep[]): AgentTrialTrajectory {
  return {
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: 'f'.repeat(32),
    caseId: 'roles',
    trialIndex: 0,
    targetId: 'agent-under-test',
    startedAt: STARTED,
    completedAt: COMPLETED,
    status: 'completed',
    steps,
    // Not carried by the exporter; import must not depend on it.
    finalOutput: 'answer',
    usage: { latencyMs: 1000 },
  };
}

interface Case {
  readonly name: string;
  readonly steps: AgentTrajectoryStep[];
  readonly explicit?: string;
  /** Expected reply in the record, or null when it must be absent. */
  readonly reply: string | null;
  readonly source: 'explicit' | 'assistant-turn' | 'absent';
}

const CASES: Case[] = [
  // Positive controls: these must keep their answer.
  { name: 'assistant tail', steps: [msg(0, 20, 'assistant', 'answer'), msg(1, 30, 'assistant', 'followup')], reply: 'followup', source: 'assistant-turn' },
  { name: 'single assistant turn', steps: [msg(0, 20, 'user', 'q'), msg(1, 30, 'assistant', 'answer')], reply: 'answer', source: 'assistant-turn' },
  { name: 'repeated assistant turns', steps: [msg(0, 10, 'assistant', 'a1'), msg(1, 20, 'assistant', 'a2'), msg(2, 30, 'assistant', 'a3')], reply: 'a3', source: 'assistant-turn' },
  { name: 'empty assistant after user', steps: [msg(0, 20, 'user', 'followup'), msg(1, 30, 'assistant', '')], reply: '', source: 'assistant-turn' },
  { name: 'tool call after assistant', steps: [msg(0, 20, 'assistant', 'answer'), tool(1, 30, 'lookup')], reply: 'answer', source: 'assistant-turn' },
  { name: 'explicit overrides user tail', steps: [msg(0, 20, 'assistant', 'answer'), msg(1, 30, 'user', 'followup')], explicit: 'final', reply: 'final', source: 'explicit' },
  { name: 'explicit empty overrides assistant', steps: [msg(0, 20, 'assistant', 'answer')], explicit: '', reply: '', source: 'explicit' },
  // Non-assistant tails: never promoted, and the earlier answer is not recycled.
  { name: 'user tail', steps: [msg(0, 20, 'assistant', 'answer'), msg(1, 30, 'user', 'followup')], reply: null, source: 'absent' },
  { name: 'system tail', steps: [msg(0, 20, 'assistant', 'answer'), msg(1, 30, 'system', 'followup')], reply: null, source: 'absent' },
  { name: 'roleless tail', steps: [msg(0, 20, 'assistant', 'answer'), msg(1, 30, undefined, 'followup')], reply: null, source: 'absent' },
  { name: 'user only', steps: [msg(0, 20, 'user', 'followup')], reply: null, source: 'absent' },
  { name: 'system only', steps: [msg(0, 20, 'system', 'followup')], reply: null, source: 'absent' },
  { name: 'assistant tail without content', steps: [msg(0, 20, 'user', 'followup'), msg(1, 30, 'assistant', undefined)], reply: null, source: 'absent' },
  { name: 'no messages', steps: [tool(0, 20, 'lookup')], reply: null, source: 'absent' },
  { name: 'tied terminal turns', steps: [msg(0, 30, 'assistant', 'answer'), msg(1, 30, 'user', 'followup')], reply: null, source: 'absent' },
];

const IMPORTERS = [
  ['strict', fromOtelGenAiSpans],
  ['tolerant', fromOtelGenAiSpansOrInfraError],
] as const;

function importAndRecord(
  spans: readonly OtelGenAiSpan[],
  importer: (s: readonly OtelGenAiSpan[], m: FromOtelSpansMetadata) => AgentTrialTrajectory,
  explicit: string | undefined,
  rules: TrajectoryAssertionRule[] = [],
) {
  const meta: FromOtelSpansMetadata = explicit === undefined ? { caseId: 'roles' } : { caseId: 'roles', finalOutput: explicit };
  const imported = importer(spans, meta);
  const result = evaluateTrajectoryAssertions(imported, rules);
  const record = JSON.parse(
    JSON.stringify(
      toRunRecordV1(imported, result, {
        suiteName: 'otel-roles',
        requestedModel: 'm',
        prompt: 'question',
        targetContentForHash: 'agent',
      }),
    ),
  );
  return { imported, result, record };
}

describe('#1731 OTel import never turns non-assistant text into the reply', () => {
  for (const c of CASES) {
    for (const [importerName, importer] of IMPORTERS) {
      for (const order of ['forward', 'reversed'] as const) {
        it(`${c.name} (${importerName}, ${order})`, () => {
          const exported = toOtelGenAiSpans(trial(c.steps));
          const spans = order === 'forward' ? exported : [...exported].reverse();
          const { imported, record } = importAndRecord(spans, importer, c.explicit);

          expect(validateRunRecord(record).valid).toBe(true);
          expect(imported.finalOutputEvidence?.source).toBe(c.source);

          const userTurn = { role: 'user', content: 'question' };
          if (c.reply === null) {
            expect(imported.finalOutput).toBe('');
            expect(imported.finalOutputEvidence?.reason).toEqual(expect.any(String));
            expect(record.transcript.messages).toEqual([userTurn]);
          } else {
            expect(imported.finalOutput).toBe(c.reply);
            expect(record.transcript.messages).toEqual([userTurn, { role: 'assistant', content: c.reply }]);
          }

          // Roles and content survive the round trip byte for byte, empty text included.
          expect(imported.steps.map((s) => [s.kind, s.role, s.text])).toEqual(
            [...c.steps].sort((a, b) => a.timestampMs - b.timestampMs || a.index - b.index).map((s) => [s.kind, s.role, s.text]),
          );

          // Zero non-assistant text attributed to the assistant (explicit overrides excepted).
          if (c.explicit === undefined) {
            const assistantTexts = new Set(c.steps.filter((s) => s.role === 'assistant').map((s) => s.text));
            for (const m of record.transcript.messages.slice(1)) {
              expect(assistantTexts.has(m.content)).toBe(true);
            }
          }
        });
      }
    }
  }

  it('changes only the reply when the tail role alone is mutated', () => {
    const roles: Role[] = ['assistant', 'user', 'system', undefined];
    const replies = roles.map((role) => {
      const spans = toOtelGenAiSpans(trial([msg(0, 20, 'assistant', 'answer'), msg(1, 30, role, 'followup')]));
      return importAndRecord(spans, fromOtelGenAiSpans, undefined).record.transcript.messages;
    });
    expect(replies[0]).toEqual([{ role: 'user', content: 'question' }, { role: 'assistant', content: 'followup' }]);
    for (const r of replies.slice(1)) expect(r).toEqual([{ role: 'user', content: 'question' }]);
  });

  it('exports explicit empty message content', () => {
    const spans = toOtelGenAiSpans(trial([msg(0, 20, 'assistant', '')]));
    expect(spans[1].attributes['gen_ai.message.content']).toBe('');
    expect(spans[1].attributes['gen_ai.message.role']).toBe('assistant');
  });

  it('a response-dependent rule abstains while an observed tool check keeps its verdict', () => {
    const spans = toOtelGenAiSpans(
      trial([tool(0, 10, 'lookup'), msg(1, 20, 'assistant', 'answer'), msg(2, 30, 'user', 'followup')]),
    );
    const replyRule: TrajectoryAssertionRule = {
      id: 'reply-mentions-answer',
      kind: 'custom',
      evaluate: (t) => ({ passed: requireFinalOutput(t).includes('answer') }),
    };
    const lookupRequired: TrajectoryAssertionRule = { id: 'needs-lookup', kind: 'tool-required', toolName: 'lookup' };
    const previewRequired: TrajectoryAssertionRule = { id: 'needs-preview', kind: 'tool-required', toolName: 'preview' };

    const abstain = importAndRecord(spans, fromOtelGenAiSpans, undefined, [replyRule, lookupRequired]);
    expect(abstain.result.status).toBe('inconclusive');
    expect(abstain.result.checks.find((c) => c.ruleId === 'needs-lookup')?.passed).toBe(true);
    expect(abstain.result.checks.find((c) => c.ruleId === 'reply-mentions-answer')?.inconclusiveReason).toMatch(/final output/i);
    expect(abstain.record.verdict.passed).toBeNull();

    // An observed tool failure still decides the trial.
    const failing = importAndRecord(spans, fromOtelGenAiSpans, undefined, [replyRule, previewRequired]);
    expect(failing.result.status).toBe('fail');
    expect(failing.record.verdict.passed).toBe(false);

    // With an assistant tail the same rule passes (positive control).
    const answered = toOtelGenAiSpans(trial([tool(0, 10, 'lookup'), msg(1, 20, 'assistant', 'answer')]));
    expect(importAndRecord(answered, fromOtelGenAiSpans, undefined, [replyRule, lookupRequired]).result.status).toBe('pass');
  });

  it('requireFinalOutput trusts adapter-supplied output without evidence metadata', () => {
    const t = trial([]);
    expect(requireFinalOutput(t)).toBe('answer');
    expect(() => requireFinalOutput({ ...t, finalOutputEvidence: { source: 'absent', reason: 'x' } })).toThrow(RuleInconclusiveError);
  });

  it('a rejected import records no assistant reply', () => {
    const spans = toOtelGenAiSpans(trial([msg(0, 20, 'assistant', 'answer')]));
    const { imported, record } = importAndRecord([...spans, { ...spans[0], spanId: 'other-root' }], fromOtelGenAiSpansOrInfraError, undefined);
    expect(imported.status).toBe('infra-error');
    expect(imported.finalOutputEvidence?.source).toBe('absent');
    expect(record.transcript.messages).toEqual([{ role: 'user', content: 'question' }]);
    expect(validateRunRecord(record).valid).toBe(true);
  });
});
