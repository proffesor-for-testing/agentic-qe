/**
 * Agentic QE v3 — Multi-Trial Agent Eval Runner & RunRecordV1 Bridge (ADR-135)
 *
 * Executes k isolated trials against any AgentTargetAdapter, performs A26
 * pre-flight health checks, enforces ADR-123 budget caps, computes pass@1 /
 * pass@k / pass^k stochastic reliability metrics, and serializes trials into
 * RunRecordV1 JSONL records compatible with validateRunRecord().
 *
 * @module domains/agent-testing/trial-runner
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  PLACEHOLDER_MODEL_IDS,
  RUN_RECORD_SCHEMA_VERSION,
  type RunRecordV1,
} from '../../validation/eval-run-record.js';
import { evaluateTrajectoryAssertions } from './trajectory-assertion-engine.js';
import type {
  AgentEvalCase,
  AgentTargetAdapter,
  AgentTrialTrajectory,
  AssertionVerdictStatus,
  MultiTrialMetrics,
  ReliabilityPassMode,
  TrajectoryAssertionResult,
} from './types.js';

// ============================================================================
// Combinatorial pass@k & pass^k Reliability Math
// ============================================================================

/**
 * Unbiased estimator of pass@k given `n` completed trials and `c` passing trials:
 * `1 - C(n - c, k) / C(n, k)`. Returns exact 1 when `n - c < k`, 0 when `c === 0`.
 */
export function computePassAtK(n: number, c: number, k: number): number | null {
  if (n <= 0 || k <= 0) return null;
  const clampedC = Math.max(0, Math.min(n, c));
  if (clampedC === 0) return 0;
  if (n < k) {
    // Not enough completed trials for unbiased combinatorial k; report observed indicator.
    return clampedC > 0 ? 1 : 0;
  }
  if (n - clampedC < k) return 1;

  // Compute product_{i=0..k-1} (n - c - i) / (n - i) stably without big factorials.
  let failProb = 1;
  for (let i = 0; i < k; i++) {
    failProb *= (n - clampedC - i) / (n - i);
  }
  return Math.max(0, Math.min(1, 1 - failProb));
}

/**
 * Empirical `pass^k` consistency estimate: `(c / n)^k` (tau-bench / Anthropic
 * Demystifying Evals definition for autonomous production reliability).
 */
export function computePassPowerK(n: number, c: number, k: number): number | null {
  if (n <= 0 || k <= 0) return null;
  const p = Math.max(0, Math.min(1, c / n));
  return Math.pow(p, k);
}

// ============================================================================
// Multi-Trial Runner
// ============================================================================

export interface RunAgentEvalCaseOptions {
  /** Override case trial count (default: `evalCase.trials ?? 3`). */
  readonly trials?: number;
  /** Skip pre-flight `adapter.healthCheck()` (default false). */
  readonly skipHealthCheck?: boolean;
  /** Abort signal forwarded to each trial invocation. */
  readonly signal?: AbortSignal;
}

export async function runAgentEvalCase(
  adapter: AgentTargetAdapter,
  evalCase: AgentEvalCase,
  options: RunAgentEvalCaseOptions = {},
): Promise<MultiTrialMetrics> {
  const k = options.trials ?? evalCase.trials ?? 3;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`trials must be an integer >= 1, got ${k}`);
  }
  const passMode: ReliabilityPassMode = evalCase.passMode ?? 'pass^k';
  const minPassRate = evalCase.minPassRate ?? 1.0;

  // A26 pre-flight health check: missing tools/MCP => inconclusive, never a model failure.
  if (!options.skipHealthCheck && adapter.healthCheck) {
    const health = await adapter.healthCheck();
    if (!health.healthy) {
      const reason =
        health.reason ??
        (health.missingTools?.length ? `Missing required tools: ${health.missingTools.join(', ')}` : 'Target unhealthy');
      return {
        caseId: evalCase.id,
        targetId: adapter.id,
        passMode,
        totalTrialsRequested: k,
        completedTrials: 0,
        inconclusiveTrials: k,
        passedTrials: 0,
        passAt1: null,
        passAtK: null,
        passPowerK: null,
        status: 'inconclusive',
        reliabilityGatePassed: false,
        meanLatencyMs: null,
        totalShadowCostUsd: null,
        budgetExceeded: false,
        trialResults: [
          {
            caseId: evalCase.id,
            trialIndex: 0,
            status: 'inconclusive',
            passed: false,
            fatalFailures: [],
            warnings: [],
            checks: [],
            inconclusiveReason: `Pre-flight health check failed: ${reason}`,
            durationMs: 0,
          },
        ],
        trajectories: [],
      };
    }
  }

  const trajectories: AgentTrialTrajectory[] = [];
  const trialResults: TrajectoryAssertionResult[] = [];
  let accumulatedCost = 0;
  let hasCostData = false;
  let budgetExceeded = false;

  for (let trialIndex = 0; trialIndex < k; trialIndex++) {
    if (
      evalCase.maxTotalShadowCostUsd !== undefined &&
      hasCostData &&
      accumulatedCost >= evalCase.maxTotalShadowCostUsd
    ) {
      budgetExceeded = true;
      break;
    }

    const trajectory = await adapter.invoke(
      {
        ...evalCase.request,
        caseId: evalCase.id,
        trialIndex,
      },
      options.signal,
    );
    trajectories.push(trajectory);

    if (trajectory.usage.shadowCostUsd !== undefined && trajectory.usage.shadowCostUsd !== null) {
      hasCostData = true;
      accumulatedCost += trajectory.usage.shadowCostUsd;
    }

    const result = evaluateTrajectoryAssertions(trajectory, evalCase.rules);
    trialResults.push(result);
  }

  const inconclusiveTrials = trialResults.filter((r) => r.status === 'inconclusive').length;
  const completedResults = trialResults.filter((r) => r.status !== 'inconclusive');
  const completedTrials = completedResults.length;
  const passedTrials = completedResults.filter((r) => r.passed).length;

  const passAt1 = completedTrials > 0 ? passedTrials / completedTrials : null;
  const passAtK = computePassAtK(completedTrials, passedTrials, k);
  const passPowerK = computePassPowerK(completedTrials, passedTrials, k);

  let status: AssertionVerdictStatus;
  let reliabilityGatePassed = false;

  if (completedTrials === 0 || budgetExceeded) {
    status = 'inconclusive';
    reliabilityGatePassed = false;
  } else {
    switch (passMode) {
      case 'pass^k':
        reliabilityGatePassed = completedTrials === k && passedTrials === k;
        status = completedTrials < k ? 'inconclusive' : reliabilityGatePassed ? 'pass' : 'fail';
        break;
      case 'pass@k':
        reliabilityGatePassed = passedTrials >= 1;
        status = reliabilityGatePassed ? 'pass' : 'fail';
        break;
      case 'min-rate':
        reliabilityGatePassed = passAt1 !== null && passAt1 >= minPassRate;
        status = reliabilityGatePassed ? 'pass' : 'fail';
        break;
    }
  }

  const meanLatencyMs =
    trajectories.length > 0
      ? trajectories.reduce((sum, t) => sum + t.usage.latencyMs, 0) / trajectories.length
      : null;

  return {
    caseId: evalCase.id,
    targetId: adapter.id,
    passMode,
    totalTrialsRequested: k,
    completedTrials,
    inconclusiveTrials,
    passedTrials,
    passAt1,
    passAtK,
    passPowerK,
    status,
    reliabilityGatePassed,
    meanLatencyMs,
    totalShadowCostUsd: hasCostData ? accumulatedCost : null,
    budgetExceeded,
    trialResults,
    trajectories,
  };
}

// ============================================================================
// RunRecordV1 Serialization Bridge (#1549)
// ============================================================================

export interface ToRunRecordV1Context {
  readonly runId?: string;
  readonly suiteName: string;
  readonly suiteVersion?: string | null;
  readonly requestedModel: string;
  readonly prompt: string;
  readonly targetContentForHash: string;
  readonly commitSha?: string | null;
  readonly commitDirty?: boolean | null;
  readonly billingMode?: string | null;
  readonly judgeId?: string;
}

function sanitizeModelId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (PLACEHOLDER_MODEL_IDS.includes(trimmed.toLowerCase())) return null;
  return trimmed;
}

/**
 * Converts an AgentTrialTrajectory + TrajectoryAssertionResult into AQE's
 * canonical RunRecordV1 format, obeying every nullable-field `missing` invariant.
 */
export function toRunRecordV1(
  trajectory: AgentTrialTrajectory,
  assertionResult: TrajectoryAssertionResult,
  context: ToRunRecordV1Context,
): RunRecordV1 {
  const missing: Record<string, string> = {};
  const setMissing = (field: string, value: unknown, reason: string) => {
    if (value === null) missing[field] = reason;
  };

  const suiteVersion = context.suiteVersion ?? null;
  setMissing('suite.version', suiteVersion, 'suite version not specified');

  const servedModel = sanitizeModelId(trajectory.usage.servedModel);
  const servedModelSource = servedModel ? 'provider-response' : 'unavailable';
  setMissing('served_model', servedModel, 'adapter did not report served model id');

  const billingMode = context.billingMode ?? null;
  setMissing('billing_mode', billingMode, 'billing mode not reported by adapter');

  const commitSha = context.commitSha ?? null;
  setMissing('commit.sha', commitSha, 'git commit sha not provided');

  const commitDirty = context.commitDirty ?? null;
  setMissing('commit.dirty', commitDirty, 'git dirty status not provided');

  const responseCached = null;
  setMissing('transcript.response_cached', responseCached, 'cache hit status not reported by adapter');

  const inputTokens = trajectory.usage.inputTokens ?? null;
  const outputTokens = trajectory.usage.outputTokens ?? null;
  const cacheRead = trajectory.usage.cacheReadTokens ?? null;
  const cacheWrite = trajectory.usage.cacheWriteTokens ?? null;
  const totalTokens =
    trajectory.usage.totalTokens ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);

  setMissing('tokens.input', inputTokens, 'adapter did not report input tokens');
  setMissing('tokens.output', outputTokens, 'adapter did not report output tokens');
  setMissing('tokens.cache_read', cacheRead, 'adapter did not report cache read tokens');
  setMissing('tokens.cache_write', cacheWrite, 'adapter did not report cache write tokens');
  setMissing('tokens.total', totalTokens, 'adapter did not report total tokens');

  const shadowUsd = trajectory.usage.shadowCostUsd ?? null;
  const billedUsd = trajectory.usage.billedCostUsd ?? null;
  setMissing('cost.shadow_usd', shadowUsd, 'adapter did not report shadow cost');
  setMissing('cost.billed_usd', billedUsd, 'adapter did not report billed cost');

  const status: 'completed' | 'error' = trajectory.status === 'completed' ? 'completed' : 'error';
  const error = status === 'error' ? (trajectory.error ?? `Trial ended with status "${trajectory.status}"`) : null;

  const passed = assertionResult.status === 'inconclusive' ? null : assertionResult.passed;
  setMissing('verdict.passed', passed, assertionResult.inconclusiveReason ?? 'verdict inconclusive');

  const reasoningQuality = null;
  setMissing('verdict.reasoning_quality', reasoningQuality, 'deterministic trajectory assertion engine does not emit heuristic prose scores');

  const toolCalls = trajectory.steps
    .filter((s) => s.kind === 'tool_call' && s.toolName)
    .map((s) => ({
      name: s.toolName!,
      ...(s.status ? { status: s.status } : {}),
      ...(s.rawToolInput ? { detail: s.rawToolInput.slice(0, 200) } : {}),
    }));

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    { role: 'user', content: context.prompt },
    { role: 'assistant', content: trajectory.finalOutput },
  ];

  const skillContentHash = `sha256:${createHash('sha256').update(context.targetContentForHash).digest('hex')}`;

  return {
    schema_version: RUN_RECORD_SCHEMA_VERSION,
    record_id: trajectory.trialId || randomUUID(),
    run_id: context.runId ?? randomUUID(),
    started_at: trajectory.startedAt,
    suite: { name: context.suiteName, version: suiteVersion },
    case_id: trajectory.caseId,
    trial_index: trajectory.trialIndex,
    requested_model: context.requestedModel,
    served_model: servedModel,
    served_model_source: servedModelSource,
    host: trajectory.usage.host ?? trajectory.targetId,
    billing_mode: billingMode,
    judge: { id: context.judgeId ?? 'aqe-trajectory-assertion-engine-v1', kind: 'deterministic' },
    commit: { sha: commitSha, dirty: commitDirty },
    skill_content_hash: skillContentHash,
    transcript: {
      messages,
      response_cached: responseCached,
    },
    tool_calls: toolCalls,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      total: totalTokens,
      source: trajectory.usage.tokenSource ?? (totalTokens !== null ? 'provider-reported' : 'unavailable'),
    },
    cost: {
      shadow_usd: shadowUsd,
      billed_usd: billedUsd,
      source: trajectory.usage.costSource ?? (shadowUsd !== null ? 'provider-reported' : 'unavailable'),
    },
    latency_ms: trajectory.usage.latencyMs,
    status,
    error,
    verdict: {
      passed,
      reasoning_quality: reasoningQuality,
      checks: assertionResult.checks.map((c) => ({
        kind: c.kind,
        target: c.ruleId,
        passed: c.passed,
      })),
    },
    missing,
  };
}
