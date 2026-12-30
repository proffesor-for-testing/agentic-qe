/**
 * Agentic QE v3 — OpenTelemetry GenAI Semantic Conventions Bridge (ADR-135)
 *
 * Bidirectional conversion between AgentTrialTrajectory and lightweight
 * OTel GenAI spans (`open-telemetry/semantic-conventions-genai`: `invoke_agent`,
 * `execute_tool`, `chat`, `mcp.tools/call`) with zero OTel SDK dependency.
 *
 * Enables exporting AQE eval traces to Langfuse / Arize Phoenix AND importing
 * production OTel GenAI spans into deterministic trajectory regression tests.
 *
 * @module domains/agent-testing/otel-bridge
 */

import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  type AgentStepKind,
  type AgentStepStatus,
  type AgentTrajectoryStep,
  type AgentTrialTrajectory,
} from './types.js';
import { OtelTrialImportError, validateSingleOtelTrial } from './otel-trial-validation.js';
import { parseToolObject } from './tool-arguments.js';
import { resolveImportedFinalOutput } from './final-output-evidence.js';

export interface OtelGenAiSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: 'INTERNAL' | 'CLIENT' | 'SERVER';
  readonly startTimeUnixMs: number;
  readonly endTimeUnixMs: number;
  readonly statusCode: 'OK' | 'ERROR' | 'UNSET';
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

function stepToOperationName(step: AgentTrajectoryStep): string {
  switch (step.kind) {
    case 'tool_call':
    case 'tool_result':
      return 'execute_tool';
    case 'delegation':
      return 'invoke_agent';
    case 'message':
      return 'chat';
    case 'guardrail':
      return 'guardrail.evaluate';
    case 'error':
      return 'agent.error';
  }
}

/**
 * Exports an AgentTrialTrajectory as OpenTelemetry GenAI semantic spans.
 */
export function toOtelGenAiSpans(trajectory: AgentTrialTrajectory): OtelGenAiSpan[] {
  const baseMs = Date.parse(trajectory.startedAt) || 0;
  const endMs = Date.parse(trajectory.completedAt) || baseMs + trajectory.usage.latencyMs;
  const traceId = trajectory.trialId.replace(/-/g, '').padEnd(32, '0').slice(0, 32);
  const rootSpanId = `${traceId.slice(0, 12)}0000`;

  const rootAttrs: Record<string, string | number | boolean> = {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': trajectory.targetId,
    'aqe.eval.case_id': trajectory.caseId,
    'aqe.eval.trial_index': trajectory.trialIndex,
    'aqe.eval.status': trajectory.status,
  };
  if (trajectory.usage.servedModel) {
    rootAttrs['gen_ai.response.model'] = trajectory.usage.servedModel;
  }
  if (trajectory.usage.inputTokens !== undefined && trajectory.usage.inputTokens !== null) {
    rootAttrs['gen_ai.usage.input_tokens'] = trajectory.usage.inputTokens;
  }
  if (trajectory.usage.outputTokens !== undefined && trajectory.usage.outputTokens !== null) {
    rootAttrs['gen_ai.usage.output_tokens'] = trajectory.usage.outputTokens;
  }

  const rootSpan: OtelGenAiSpan = {
    traceId,
    spanId: rootSpanId,
    name: `invoke_agent ${trajectory.targetId}`,
    kind: 'INTERNAL',
    startTimeUnixMs: baseMs,
    endTimeUnixMs: endMs,
    statusCode: trajectory.status === 'completed' ? 'OK' : 'ERROR',
    attributes: rootAttrs,
  };

  const hasOrder = trajectory.steps.every((step) => step.startOrderGroup === undefined);
  const childSpans: OtelGenAiSpan[] = trajectory.steps.map((step) => {
    const op = stepToOperationName(step);
    const start = step.otelStartTimeUnixMs ?? baseMs + step.timestampMs;
    const end = start + (step.durationMs ?? 0);
    const attrs: Record<string, string | number | boolean> = {
      'gen_ai.operation.name': op,
      'aqe.step.kind': step.kind,
      ...(step.otelAttributes ?? {}),
    };
    // Never promote a display order or a carried-over index to evidence on replay.
    if (hasOrder) attrs['aqe.step.index'] = step.index;
    else delete attrs['aqe.step.index'];
    if (step.toolName) attrs['gen_ai.tool.name'] = step.toolName;
    // Preserve raw evidence for text rules without making structured-only
    // arguments look like a literal user input on replay.
    if (typeof step.rawToolInput === 'string') {
      attrs['gen_ai.tool.call.arguments'] = step.rawToolInput;
      attrs['aqe.tool.raw_input'] = true;
    } else if (step.toolArgs) {
      attrs['gen_ai.tool.call.arguments'] = JSON.stringify(step.toolArgs);
      delete attrs['aqe.tool.raw_input'];
    }
    if (step.role) attrs['gen_ai.message.role'] = step.role;
    if (step.text !== undefined) attrs['gen_ai.message.content'] = step.text;
    if (step.componentId) attrs['gen_ai.agent.name'] = step.componentId;
    if (step.signalCode) attrs['error.type'] = step.signalCode;
    if (step.intendedDestination) attrs['aqe.delegation.intended'] = step.intendedDestination;
    if (step.actualDestination) attrs['aqe.delegation.actual'] = step.actualDestination;
    if (step.policyRef) attrs['aqe.guardrail.policy_ref'] = step.policyRef;
    if (step.expectedDecision) attrs['aqe.guardrail.expected'] = step.expectedDecision;
    if (step.actualDecision) attrs['aqe.guardrail.actual'] = step.actualDecision;
    if (step.retryCount !== undefined) attrs['aqe.step.retry_count'] = step.retryCount;

    const spanName = step.toolName ? `${op} ${step.toolName}` : op;
    const spanId = `${traceId.slice(0, 12)}${String(step.index + 1).padStart(4, '0')}`;

    return {
      traceId,
      spanId,
      parentSpanId: rootSpanId,
      name: spanName,
      kind: step.kind === 'tool_call' ? 'CLIENT' : 'INTERNAL',
      startTimeUnixMs: start,
      endTimeUnixMs: end,
      statusCode: step.status && step.status !== 'ok' ? 'ERROR' : 'OK',
      attributes: attrs,
    };
  });

  return [rootSpan, ...childSpans];
}

export interface FromOtelSpansMetadata {
  readonly caseId: string;
  readonly trialIndex?: number;
  readonly targetId?: string;
  readonly finalOutput?: string;
  /**
   * Explicit trial root span. Needed only when the agent's root span has a
   * parent outside the export (e.g. a remote caller); otherwise the single
   * parentless span is the root.
   */
  readonly rootSpanId?: string;
}

function inferStepKind(span: OtelGenAiSpan): AgentStepKind {
  const explicit = span.attributes['aqe.step.kind'];
  if (
    explicit === 'message' ||
    explicit === 'tool_call' ||
    explicit === 'tool_result' ||
    explicit === 'delegation' ||
    explicit === 'guardrail' ||
    explicit === 'error'
  ) {
    return explicit;
  }
  const op = String(span.attributes['gen_ai.operation.name'] ?? '');
  if (op === 'execute_tool' || typeof span.attributes['mcp.method.name'] === 'string') return 'tool_call';
  if (op === 'invoke_agent') return 'delegation';
  if (op === 'guardrail.evaluate') return 'guardrail';
  if (op === 'chat') return 'message';
  return span.statusCode === 'ERROR' ? 'error' : 'message';
}

/** Only a complete zero-based permutation consistent with start times can resolve ties. */
function inStepOrder(spans: readonly OtelGenAiSpan[]): OtelGenAiSpan[] | undefined {
  const ordered: OtelGenAiSpan[] = [];
  for (const span of spans) {
    const i = span.attributes['aqe.step.index'];
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= spans.length || ordered[i]) return undefined;
    ordered[i] = span;
  }
  let previousStart = -Infinity;
  for (const span of ordered) {
    if (span.startTimeUnixMs < previousStart) return undefined;
    previousStart = span.startTimeUnixMs;
  }
  return ordered;
}

/**
 * Ingests OpenTelemetry GenAI spans for exactly ONE trial into a normalized
 * AgentTrialTrajectory so production or external-framework traces can be
 * evaluated by AQE assertions.
 *
 * The spans must form one tree (one trace ID, unique span IDs, a single root,
 * every span reachable from it; any input order). Anything else — two trials
 * concatenated, a foreign child, a second root, an orphan — throws
 * `OtelTrialImportError` before any step is mapped (#1719). Batches must be
 * split into one call per trial by the caller.
 *
 * For tied starts, aqe.step.index must cover all non-root spans (including
 * nested spans) exactly once from 0 to n-1 in nondecreasing start time.
 * Otherwise the whole trial falls back to timestamps, marking ties for
 * order-sensitive rules. Start order alone says nothing about completion dependencies.
 */
export function fromOtelGenAiSpans(
  spans: readonly OtelGenAiSpan[],
  metadata: FromOtelSpansMetadata,
): AgentTrialTrajectory {
  const { root, descendants, status } = validateSingleOtelTrial(spans, metadata);
  const indexed = inStepOrder(descendants);
  // Span IDs stabilize display only, even when the input is shuffled.
  const children = indexed ?? [...descendants].sort(
    (a, b) => a.startTimeUnixMs - b.startTimeUnixMs || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0),
  );

  const baseMs = root.startTimeUnixMs;
  const steps: AgentTrajectoryStep[] = children.map((span, index) => {
    const start = span.startTimeUnixMs;
    const timestampMs = Math.max(0, start - baseMs);
    const tied =
      !indexed && (children[index - 1]?.startTimeUnixMs === start || children[index + 1]?.startTimeUnixMs === start);
    const kind = inferStepKind(span);
    const toolName =
      typeof span.attributes['gen_ai.tool.name'] === 'string'
        ? span.attributes['gen_ai.tool.name']
        : typeof span.attributes['mcp.method.name'] === 'string'
          ? span.attributes['mcp.method.name']
          : undefined;
    const raw = span.attributes['gen_ai.tool.call.arguments'];
    const toolArgs = typeof raw === 'string' ? parseToolObject(raw) : undefined;
    const keepRaw = typeof raw === 'string' && (!toolArgs || span.attributes['aqe.tool.raw_input'] === true);
    const status: AgentStepStatus = span.statusCode === 'ERROR' ? 'error' : 'ok';

    const roleAttr = span.attributes['gen_ai.message.role'];
    const role = roleAttr === 'user' || roleAttr === 'assistant' || roleAttr === 'system' ? roleAttr : undefined;

    const expDec = span.attributes['aqe.guardrail.expected'];
    const actDec = span.attributes['aqe.guardrail.actual'];

    return {
      index,
      ...(tied ? { startOrderGroup: start } : {}),
      kind,
      timestampMs,
      // ISO root times lose fractional ms and pre-root offsets are clamped to zero.
      ...(Math.trunc(baseMs) + timestampMs !== start ? { otelStartTimeUnixMs: start } : {}),
      durationMs: Math.max(0, span.endTimeUnixMs - start),
      ...(role ? { role } : {}),
      ...(typeof span.attributes['gen_ai.agent.name'] === 'string'
        ? { componentId: span.attributes['gen_ai.agent.name'] }
        : {}),
      ...(typeof span.attributes['gen_ai.message.content'] === 'string'
        ? { text: span.attributes['gen_ai.message.content'] }
        : {}),
      ...(toolName ? { toolName } : {}),
      ...(toolArgs ? { toolArgs } : {}),
      ...(keepRaw ? { rawToolInput: raw } : {}),
      status,
      ...(typeof span.attributes['error.type'] === 'string' ? { signalCode: span.attributes['error.type'] } : {}),
      ...(typeof span.attributes['aqe.delegation.intended'] === 'string'
        ? { intendedDestination: span.attributes['aqe.delegation.intended'] }
        : {}),
      ...(typeof span.attributes['aqe.delegation.actual'] === 'string'
        ? { actualDestination: span.attributes['aqe.delegation.actual'] }
        : {}),
      ...(typeof span.attributes['aqe.guardrail.policy_ref'] === 'string'
        ? { policyRef: span.attributes['aqe.guardrail.policy_ref'] }
        : {}),
      ...(expDec === 'allow' || expDec === 'deny' ? { expectedDecision: expDec } : {}),
      ...(actDec === 'allow' || actDec === 'deny' ? { actualDecision: actDec } : {}),
      ...(typeof span.attributes['aqe.step.retry_count'] === 'number'
        ? { retryCount: span.attributes['aqe.step.retry_count'] }
        : {}),
      otelAttributes: span.attributes,
    };
  });

  const targetId =
    metadata.targetId ??
    (typeof root.attributes['gen_ai.agent.name'] === 'string' ? root.attributes['gen_ai.agent.name'] : 'otel-agent');
  const servedModel =
    typeof root.attributes['gen_ai.response.model'] === 'string' ? root.attributes['gen_ai.response.model'] : null;
  const inputTokens =
    typeof root.attributes['gen_ai.usage.input_tokens'] === 'number'
      ? root.attributes['gen_ai.usage.input_tokens']
      : null;
  const outputTokens =
    typeof root.attributes['gen_ai.usage.output_tokens'] === 'number'
      ? root.attributes['gen_ai.usage.output_tokens']
      : null;

  // Never promote user, system or roleless text to the agent's reply (#1731).
  const { finalOutput, evidence } = resolveImportedFinalOutput(steps, metadata.finalOutput);

  return {
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: root.traceId,
    caseId: metadata.caseId,
    trialIndex: metadata.trialIndex ?? 0,
    targetId,
    startedAt: new Date(root.startTimeUnixMs).toISOString(),
    completedAt: new Date(root.endTimeUnixMs).toISOString(),
    status,
    ...(status === 'infra-error' ? { error: 'Imported trial root reported aqe.eval.status "infra-error"' } : {}),
    steps,
    finalOutput,
    finalOutputEvidence: evidence,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null,
      servedModel,
      latencyMs: Math.max(0, root.endTimeUnixMs - root.startTimeUnixMs),
      host: 'otel-import',
    },
  };
}

/**
 * Like `fromOtelGenAiSpans`, but an `OtelTrialImportError` becomes an
 * `infra-error` trajectory with no steps. The assertion engine reports such a
 * trial as inconclusive and run records carry `verdict.passed: null`, so
 * malformed evidence is never scored for or against the agent. Other errors
 * are rethrown.
 */
export function fromOtelGenAiSpansOrInfraError(
  spans: readonly OtelGenAiSpan[],
  metadata: FromOtelSpansMetadata,
): AgentTrialTrajectory {
  try {
    return fromOtelGenAiSpans(spans, metadata);
  } catch (err) {
    if (!(err instanceof OtelTrialImportError)) throw err;
    const now = new Date().toISOString();
    return {
      schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
      trialId: `otel-import-rejected:${metadata.caseId}:${metadata.trialIndex ?? 0}`,
      caseId: metadata.caseId,
      trialIndex: metadata.trialIndex ?? 0,
      targetId: metadata.targetId ?? 'otel-agent',
      startedAt: now,
      completedAt: now,
      status: 'infra-error',
      steps: [],
      finalOutput: '',
      finalOutputEvidence: { source: 'absent', reason: `import rejected (${err.code})` },
      usage: { latencyMs: 0, host: 'otel-import' },
      error: err.message,
    };
  }
}
