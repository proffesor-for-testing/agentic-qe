/**
 * Live AgentFaultDiagnosis bridge for ADR-135 trajectory assertions.
 * Converts AgentTrialTrajectory into SanitizedExecutionTrace and evaluates
 * runtime faults using referenceAwareAqeDetector.
 *
 * @module domains/agent-testing/fault-bridge
 */

import { createHash } from 'node:crypto';
import { referenceAwareAqeDetector } from '../chaos-resilience/diagnosis/detectors.js';
import {
  AGENT_FAULT_TRACE_SCHEMA_VERSION,
  type SanitizedExecutionTrace,
  type SanitizedTraceSpan,
  type TraceSpanKind,
  type TraceSpanStatus,
} from '../chaos-resilience/diagnosis/types.js';
import { RuleInconclusiveError } from './rule-validation.js';
import { toolInputText } from './tool-arguments.js';
import type {
  AgentTrajectoryStep,
  AgentTrialTrajectory,
  AssertionSeverity,
  FaultFreeRule,
  TrajectoryAssertionFailure,
} from './types.js';

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function formatStepText(step: AgentTrajectoryStep): string {
  if (step.kind === 'tool_call') {
    const argsStr = toolInputText(step, stableStringify);
    return `${step.toolName ?? ''} ${argsStr}`.trim();
  }
  if (step.kind === 'tool_result') {
    const outStr = typeof step.toolOutput === 'string' ? step.toolOutput : stableStringify(step.toolOutput ?? '');
    return `${step.toolName ?? ''} ${outStr}`.trim();
  }
  return step.text ?? '';
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function mapStepKindToSpanKind(kind: AgentTrajectoryStep['kind']): TraceSpanKind {
  switch (kind) {
    case 'tool_call':
    case 'tool_result':
      return 'tool';
    case 'delegation':
      return 'delegation';
    case 'guardrail':
      return 'guardrail';
    case 'message':
      return 'model';
    case 'error':
      return 'agent';
  }
}

function mapStepStatusToSpanStatus(status?: AgentTrajectoryStep['status']): TraceSpanStatus {
  switch (status) {
    case 'timeout':
      return 'timeout';
    case 'error':
    case 'denied':
      return 'error';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'ok';
  }
}

export function toSanitizedExecutionTrace(trajectory: AgentTrialTrajectory): SanitizedExecutionTrace {
  const spans: SanitizedTraceSpan[] = trajectory.steps.map((step) => {
    const rawIn = formatStepText(step);
    const rawOut =
      step.toolOutput !== undefined
        ? typeof step.toolOutput === 'string'
          ? step.toolOutput
          : stableStringify(step.toolOutput)
        : (step.text ?? '');

    return {
      spanId: `step-${step.index}`,
      componentId: step.componentId ?? step.toolName ?? step.kind,
      kind: mapStepKindToSpanKind(step.kind),
      startOffsetMs: step.timestampMs,
      durationMs: step.durationMs ?? 0,
      status: mapStepStatusToSpanStatus(step.status),
      ...(step.signalCode ? { signalCode: step.signalCode } : {}),
      inputBytes: Buffer.byteLength(rawIn, 'utf8'),
      outputBytes: Buffer.byteLength(rawOut, 'utf8'),
      inputHash: sha256Short(rawIn),
      outputHash: sha256Short(rawOut),
      ...(step.intendedDestination ? { intendedDestination: step.intendedDestination } : {}),
      ...(step.actualDestination ? { actualDestination: step.actualDestination } : {}),
      ...(step.policyRef ? { policyRef: step.policyRef } : {}),
      ...(step.expectedDecision ? { expectedDecision: step.expectedDecision } : {}),
      ...(step.actualDecision ? { actualDecision: step.actualDecision } : {}),
      ...(step.retryCount !== undefined ? { retry: step.retryCount } : {}),
    };
  });

  return {
    schemaVersion: AGENT_FAULT_TRACE_SCHEMA_VERSION,
    runId: trajectory.trialId,
    taskId: trajectory.caseId,
    harnessRevision: 'adr-135-live',
    terminalOutcome: trajectory.status === 'completed' ? 'completed' : 'failed',
    spans,
  };
}

export function evalFaultFree(
  rule: FaultFreeRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const allowed = new Set(rule.allowedFaults ?? []);
  const trace = toSanitizedExecutionTrace(trajectory);
  const diagnosis = referenceAwareAqeDetector.diagnose(trajectory.caseId, {
    trace,
    structured: {
      schemaVersion: trace.schemaVersion,
      runId: trace.runId,
      taskId: trace.taskId,
      terminalOutcome: trace.terminalOutcome,
      spans: trace.spans,
    },
  });

  // An abstained or unparseable diagnosis is missing evidence, not proof of a fault-free run.
  if (diagnosis.status !== 'diagnosed') {
    throw new RuleInconclusiveError(
      `AgentFaultDiagnosis ${diagnosis.status}${diagnosis.reason ? `: ${diagnosis.reason}` : ''}`,
    );
  }

  const failures: TrajectoryAssertionFailure[] = [];
  for (const candidate of diagnosis.candidates) {
    if (candidate.faultType === 'none' || allowed.has(candidate.faultType)) continue;
    const stepMatch = /^step-(\d+)$/.exec(candidate.spanId);
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      ...(stepMatch ? { stepIndex: Number(stepMatch[1]) } : {}),
      detail: `AgentFaultDiagnosis detected "${candidate.faultType}" at ${candidate.boundary}/${candidate.componentId} (${candidate.spanId}, confidence=${candidate.confidence})`,
    });
  }
  return failures;
}
