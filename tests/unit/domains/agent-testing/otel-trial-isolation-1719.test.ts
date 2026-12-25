/**
 * Regression tests for #1719: the OTel GenAI importer must import exactly one
 * trial. Spans from another trial or trace, a second root, duplicate IDs or
 * children unreachable from the sole root are rejected before any trajectory
 * rule can credit or fail a trial for work it did not do.
 */

import { describe, it, expect } from 'vitest';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  OtelTrialImportError,
  evaluateTrajectoryAssertions,
  fromOtelGenAiSpans,
  fromOtelGenAiSpansOrInfraError,
  toOtelGenAiSpans,
  toRunRecordV1,
  type AgentTrajectoryStep,
  type AgentTrialTrajectory,
  type FromOtelSpansMetadata,
  type OtelGenAiSpan,
  type OtelTrialImportErrorCode,
  type TrajectoryAssertionRule,
} from '../../../../src/domains/agent-testing/index.js';

const STARTED = '2026-12-23T10:00:00.000Z';
const COMPLETED = '2026-12-23T10:00:01.000Z';
const BASE_MS = Date.parse(STARTED);

function trial(id: string, caseId: string, steps: AgentTrajectoryStep[]): AgentTrialTrajectory {
  return {
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: id.repeat(32),
    caseId,
    trialIndex: 0,
    targetId: `agent-${id}`,
    startedAt: STARTED,
    completedAt: COMPLETED,
    status: 'completed',
    steps,
    finalOutput: '',
    usage: { latencyMs: 1000 },
  };
}

function toolCall(index: number, toolName: string, timestampMs: number): AgentTrajectoryStep {
  return { index, kind: 'tool_call', timestampMs, durationMs: 5, toolName, status: 'ok' };
}

// Trial A: zero steps. Trial B: one `lookup` call at +20ms. Trial C: `preview` call.
const A = toOtelGenAiSpans(trial('a', 'a', []));
const B = toOtelGenAiSpans(trial('b', 'b', [toolCall(0, 'lookup', 20)]));
const C = toOtelGenAiSpans(trial('c', 'c', [toolCall(0, 'preview', 20)]));

const requireLookup: TrajectoryAssertionRule[] = [{ id: 'req-lookup', kind: 'tool-required', toolName: 'lookup' }];
const denyPreview: TrajectoryAssertionRule[] = [{ id: 'deny-preview', kind: 'tool-denylist', deniedTools: ['preview'] }];

function span(overrides: Partial<OtelGenAiSpan> & Pick<OtelGenAiSpan, 'spanId'>): OtelGenAiSpan {
  return {
    traceId: 'a'.repeat(32),
    name: 'execute_tool lookup',
    kind: 'CLIENT',
    startTimeUnixMs: BASE_MS + 20,
    endTimeUnixMs: BASE_MS + 25,
    statusCode: 'OK',
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup' },
    ...overrides,
  };
}

function importCode(spans: readonly OtelGenAiSpan[], meta: FromOtelSpansMetadata = { caseId: 'a' }): OtelTrialImportErrorCode | 'imported' {
  try {
    fromOtelGenAiSpans(spans, meta);
    return 'imported';
  } catch (err) {
    expect(err).toBeInstanceOf(OtelTrialImportError);
    return (err as OtelTrialImportError).code;
  }
}

describe('#1719 OTel importer single-trial contract', () => {
  describe('valid single trials keep their own verdicts', () => {
    it('A alone fails tool-required for lookup', () => {
      const imported = fromOtelGenAiSpans(A, { caseId: 'a' });
      expect(imported.trialId).toBe('a'.repeat(32));
      expect(imported.steps).toHaveLength(0);
      const result = evaluateTrajectoryAssertions(imported, requireLookup);
      expect(result.status).toBe('fail');
      expect(result.passed).toBe(false);
    });

    it('A alone passes a denylist for preview', () => {
      const result = evaluateTrajectoryAssertions(fromOtelGenAiSpans(A, { caseId: 'a' }), denyPreview);
      expect(result.passed).toBe(true);
    });

    it('B passes its own tool-required check', () => {
      const imported = fromOtelGenAiSpans(B, { caseId: 'b' });
      expect(imported.steps.map((s) => s.toolName)).toEqual(['lookup']);
      expect(evaluateTrajectoryAssertions(imported, requireLookup).passed).toBe(true);
    });

    it('shuffled valid nested spans preserve tool counts and verdicts', () => {
      const traceId = 'd'.repeat(32);
      const root = span({
        traceId,
        spanId: 'root',
        name: 'invoke_agent d',
        kind: 'INTERNAL',
        startTimeUnixMs: BASE_MS,
        endTimeUnixMs: BASE_MS + 1000,
        attributes: { 'gen_ai.operation.name': 'invoke_agent', 'aqe.eval.case_id': 'd' },
      });
      const sub = span({
        traceId,
        spanId: 'sub',
        parentSpanId: 'root',
        name: 'invoke_agent helper',
        kind: 'INTERNAL',
        startTimeUnixMs: BASE_MS + 10,
        attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'helper' },
      });
      const l1 = span({ traceId, spanId: 'l1', parentSpanId: 'sub', startTimeUnixMs: BASE_MS + 20 });
      const l2 = span({ traceId, spanId: 'l2', parentSpanId: 'l1', startTimeUnixMs: BASE_MS + 30 });
      const l3 = span({ traceId, spanId: 'l3', parentSpanId: 'root', startTimeUnixMs: BASE_MS + 40 });
      const ordered = [root, sub, l1, l2, l3];
      const shuffled = [l2, l3, sub, root, l1];

      const fromOrdered = fromOtelGenAiSpans(ordered, { caseId: 'd' });
      const fromShuffled = fromOtelGenAiSpans(shuffled, { caseId: 'd' });
      const rules: TrajectoryAssertionRule[] = [
        { id: 'req-lookup-3', kind: 'tool-required', toolName: 'lookup', minCalls: 3, maxCalls: 3 },
        ...denyPreview,
      ];
      for (const imported of [fromOrdered, fromShuffled]) {
        expect(imported.steps.filter((s) => s.toolName === 'lookup')).toHaveLength(3);
        expect(evaluateTrajectoryAssertions(imported, rules).passed).toBe(true);
      }
      expect(fromShuffled.steps.map((s) => s.otelAttributes)).toEqual(fromOrdered.steps.map((s) => s.otelAttributes));
    });

    it('accepts an explicit rootSpanId whose parent lives outside the export', () => {
      const traceId = 'e'.repeat(32);
      const root = span({
        traceId,
        spanId: 'agent-root',
        parentSpanId: 'remote-caller',
        name: 'invoke_agent e',
        kind: 'SERVER',
        startTimeUnixMs: BASE_MS,
        endTimeUnixMs: BASE_MS + 100,
        attributes: { 'gen_ai.operation.name': 'invoke_agent' },
      });
      const child = span({ traceId, spanId: 'c1', parentSpanId: 'agent-root' });
      expect(importCode([root, child], { caseId: 'e' })).toBe('missing-root');
      const imported = fromOtelGenAiSpans([child, root], { caseId: 'e', rootSpanId: 'agent-root' });
      expect(imported.steps.map((s) => s.toolName)).toEqual(['lookup']);
    });
  });

  describe('ambiguous batches are rejected before assertions', () => {
    it.each([
      ['A.concat(B)', () => A.concat(B), 'mixed-trace'],
      ['B.concat(A)', () => B.concat(A), 'mixed-trace'],
      ['A.concat(B[1]) (lone foreign child)', () => A.concat(B[1]), 'mixed-trace'],
      ['A.concat(C) (foreign denied call)', () => A.concat(C), 'mixed-trace'],
    ] as const)('%s', (_label, build, code) => {
      expect(importCode(build())).toBe(code);
    });

    it('rejects a disconnected second root and child that share A trace ID', () => {
      const traceId = 'a'.repeat(32);
      const otherRoot = span({
        traceId,
        spanId: 'other-root',
        name: 'invoke_agent other',
        kind: 'INTERNAL',
        startTimeUnixMs: BASE_MS,
        endTimeUnixMs: BASE_MS + 1000,
        attributes: { 'gen_ai.operation.name': 'invoke_agent' },
      });
      const otherChild = span({ traceId, spanId: 'other-child', parentSpanId: 'other-root' });
      expect(importCode([...A, otherRoot, otherChild])).toBe('multiple-roots');
    });

    it('rejects an unrelated earlier root with equal timestamps', () => {
      const traceId = 'a'.repeat(32);
      const earlier = span({
        traceId,
        spanId: 'earlier-root',
        name: 'invoke_agent unrelated',
        kind: 'INTERNAL',
        startTimeUnixMs: BASE_MS,
        endTimeUnixMs: BASE_MS + 1000,
        attributes: { 'gen_ai.operation.name': 'invoke_agent' },
      });
      // Same start/end as A's root, placed first so "first parentless span" would pick it.
      expect(importCode([earlier, ...A, span({ traceId, spanId: 'x', parentSpanId: 'earlier-root' })])).toBe(
        'multiple-roots',
      );
    });

    it('rejects an orphan child whose parent is not in the export', () => {
      const orphan = span({ spanId: 'orphan', parentSpanId: 'missing-parent' });
      expect(importCode([...A, orphan])).toBe('orphan-span');
    });

    it('rejects duplicate span IDs', () => {
      const dup = span({ spanId: B[1].spanId, parentSpanId: A[0].spanId });
      const dup2 = { ...dup, attributes: { ...dup.attributes, 'gen_ai.tool.name': 'other' } };
      expect(importCode([...A, dup, dup2])).toBe('duplicate-span-id');
      expect(importCode([A[0], A[0]])).toBe('duplicate-span-id');
    });

    it('rejects input with no root span', () => {
      expect(importCode([B[1]])).toBe('missing-root');
    });

    it('rejects a parent cycle detached from the root', () => {
      const x = span({ spanId: 'x', parentSpanId: 'y' });
      const y = span({ spanId: 'y', parentSpanId: 'x' });
      expect(importCode([...A, x, y])).toBe('unreachable-span');
    });

    it('rejects an empty span list and malformed span IDs', () => {
      expect(importCode([])).toBe('empty');
      expect(importCode([span({ spanId: '' })])).toBe('invalid-span');
      expect(importCode([span({ spanId: 'r', traceId: '' })])).toBe('invalid-span');
    });

    it.each([
      ['missing attributes', { attributes: undefined }],
      ['null attributes', { attributes: null }],
      ['array attributes', { attributes: [] }],
      ['NaN start time', { startTimeUnixMs: Number.NaN }],
      ['string end time', { endTimeUnixMs: '5' }],
      ['infinite end time', { endTimeUnixMs: Number.POSITIVE_INFINITY }],
    ])('rejects a span with %s as invalid-span (typed error and infra-error)', (_label, bad) => {
      const malformed = { ...A[0], ...bad } as unknown as OtelGenAiSpan;
      for (const spans of [[malformed], [malformed, ...B.slice(1).map((s) => ({ ...s, traceId: A[0].traceId, parentSpanId: A[0].spanId }))]]) {
        expect(importCode(spans)).toBe('invalid-span');
        const t = fromOtelGenAiSpansOrInfraError(spans, { caseId: 'a' });
        expect(t.status).toBe('infra-error');
        expect(t.error).toMatch(/invalid-span/);
        expect(evaluateTrajectoryAssertions(t, requireLookup).status).toBe('inconclusive');
      }
    });

    it('rejects caseId / trialIndex that contradict AQE root attributes', () => {
      expect(importCode(B, { caseId: 'a' })).toBe('metadata-mismatch');
      expect(importCode(A, { caseId: 'a', trialIndex: 3 })).toBe('metadata-mismatch');
      expect(importCode(A, { caseId: 'a', trialIndex: 0 })).toBe('imported');
    });
  });

  describe('matched cases differing only in one call association', () => {
    // A's root plus one `lookup` call; only the call's traceId/parentSpanId varies.
    const traceA = 'a'.repeat(32);
    const rootA = A[0].spanId;
    const cases: Array<[string, Partial<OtelGenAiSpan>, string]> = [
      ['child of A root', { traceId: traceA, parentSpanId: rootA }, 'pass'],
      ['grandchild via A subtree', { traceId: traceA, parentSpanId: 'mid' }, 'pass'],
      ['foreign trace, A parent', { traceId: 'b'.repeat(32), parentSpanId: rootA }, 'mixed-trace'],
      ['A trace, missing parent', { traceId: traceA, parentSpanId: 'gone' }, 'orphan-span'],
      ['A trace, no parent', { traceId: traceA, parentSpanId: undefined }, 'multiple-roots'],
      ['A trace, parent is itself', { traceId: traceA, parentSpanId: 'call' }, 'unreachable-span'],
    ];

    it.each(cases)('%s -> %s', (_label, assoc, expected) => {
      const mid = span({ traceId: traceA, spanId: 'mid', parentSpanId: rootA, attributes: { 'gen_ai.operation.name': 'chat' } });
      const call = span({ spanId: 'call', ...assoc });
      const spans = [A[0], mid, call];
      let outcome: string;
      try {
        outcome = evaluateTrajectoryAssertions(fromOtelGenAiSpans(spans, { caseId: 'a' }), requireLookup).status;
      } catch (err) {
        expect(err).toBeInstanceOf(OtelTrialImportError);
        outcome = (err as OtelTrialImportError).code;
      }
      expect(outcome).toBe(expected);
      // The tolerant entry point never turns a rejected input into a verdict.
      const tolerant = evaluateTrajectoryAssertions(fromOtelGenAiSpansOrInfraError(spans, { caseId: 'a' }), requireLookup);
      expect(tolerant.status).toBe(expected === 'pass' ? 'pass' : 'inconclusive');
    });
  });

  describe('fromOtelGenAiSpansOrInfraError keeps malformed evidence out of scoring', () => {
    it('returns an infra-error trajectory that evaluates inconclusive with no verdict', () => {
      const t = fromOtelGenAiSpansOrInfraError(A.concat(B), { caseId: 'a' });
      expect(t.status).toBe('infra-error');
      expect(t.steps).toHaveLength(0);
      expect(t.error).toMatch(/mixed-trace/);

      const result = evaluateTrajectoryAssertions(t, requireLookup);
      expect(result.status).toBe('inconclusive');
      expect(result.passed).toBe(false);
      expect(result.fatalFailures).toHaveLength(0);

      const record = toRunRecordV1(t, result, {
        suiteName: 'otel-import',
        requestedModel: 'm',
        prompt: 'p',
        targetContentForHash: 'agent',
      });
      expect(record.verdict.passed).toBeNull();
      expect(record.status).toBe('error');
    });

    it('returns the normal trajectory for a valid single trial', () => {
      const t = fromOtelGenAiSpansOrInfraError(B, { caseId: 'b' });
      expect(t.status).toBe('completed');
      expect(evaluateTrajectoryAssertions(t, requireLookup).passed).toBe(true);
    });
  });
});
