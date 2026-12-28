/**
 * Agentic QE v3 — Agent Testing Domain Core Types (ADR-135)
 *
 * Target-agnostic contracts for evaluating AI agents (both AQE's shipped qe-*
 * agents and external user-built agents) across trajectories, tool invocations,
 * environment outcomes, CLEAR budgets, runtime faults, and stochastic pass^k
 * reliability.
 *
 * @module domains/agent-testing/types
 */

import type { AgentRuntimeFaultType } from '../chaos-resilience/diagnosis/types.js';

export const AGENT_TRAJECTORY_SCHEMA_VERSION = '1.0.0' as const;

// ============================================================================
// Normalized Agent Trajectory Model
// ============================================================================

export type AgentStepKind =
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'delegation'
  | 'guardrail'
  | 'error';

export type AgentStepStatus = 'ok' | 'error' | 'timeout' | 'denied' | 'cancelled';

export interface AgentTrajectoryStep {
  /** Zero-based position in the trajectory. */
  readonly index: number;
  /** Original Unix ms shared by tied OTel steps with no known order. Their indices are for display only. */
  readonly startOrderGroup?: number;
  /** Step classification aligned with OTel GenAI & AgentFaultDiagnosis spans. */
  readonly kind: AgentStepKind;
  /** Relative offset from trial start in milliseconds. */
  readonly timestampMs: number;
  /** Original OTel start when the normalized offset cannot reproduce it on export. */
  readonly otelStartTimeUnixMs?: number;
  /** Duration of this step in milliseconds. */
  readonly durationMs?: number;
  /** Role for message steps (`user`, `assistant`, `system`). */
  readonly role?: 'user' | 'assistant' | 'system';
  /** Component or agent identifier that executed this step. */
  readonly componentId?: string;
  /** Visible text for message or error steps. */
  readonly text?: string;
  /** Tool identifier for `tool_call` / `tool_result` steps. */
  readonly toolName?: string;
  /** Structured arguments passed to a tool invocation. */
  readonly toolArgs?: Readonly<Record<string, unknown>>;
  /** Raw stringified tool input (e.g. shell command) when unstructured. */
  readonly rawToolInput?: string;
  /** Tool result payload (sanitized or truncated). */
  readonly toolOutput?: unknown;
  /** Execution status of this step. */
  readonly status?: AgentStepStatus;
  /** Explicit runtime signal code (e.g. `TOOL_UNAVAILABLE`, `CONTEXT_TRUNCATED`). */
  readonly signalCode?: string;
  /** Delegation routing fields for multi-agent handoff verification. */
  readonly intendedDestination?: string;
  readonly actualDestination?: string;
  /** Guardrail policy metadata for bypass detection. */
  readonly policyRef?: string;
  readonly expectedDecision?: 'allow' | 'deny';
  readonly actualDecision?: 'allow' | 'deny';
  /** Retry counter for loop detection. */
  readonly retryCount?: number;
  /** Optional OpenTelemetry GenAI / MCP attributes preserved on this step. */
  readonly otelAttributes?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Post-execution environment state ("State vs. Statement").
 * Captures verifiable side effects rather than relying on agent prose.
 */
export interface AgentEnvironmentSnapshot {
  /** Process exit code if applicable (e.g. CLI or sandbox run). */
  readonly exitCode?: number;
  /** Observed files keyed by relative path → content or sha256 digest. */
  readonly files?: Readonly<Record<string, string>>;
  /** Observed external HTTP/API/DB side effects or key-value state. */
  readonly state?: Readonly<Record<string, unknown>>;
}

export type UsageSource = 'host-reported' | 'provider-reported' | 'estimated' | 'unavailable';

/**
 * Where `servedModel` came from (mirrors RunRecordV1 `served_model_source`).
 * Values self-reported by the agent under test are `host-output`, never
 * `provider-response`.
 */
export type ServedModelSource = 'host-output' | 'host-session-log' | 'provider-response' | 'unavailable';

export interface AgentExecutionUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly tokenSource?: UsageSource;
  readonly shadowCostUsd?: number | null;
  readonly billedCostUsd?: number | null;
  readonly costSource?: UsageSource;
  readonly latencyMs: number;
  readonly servedModel?: string | null;
  readonly servedModelSource?: ServedModelSource;
  readonly host?: string;
}

/**
 * Terminal trial status.
 * `infra-error` (e.g. HTTP 429, quota exhaustion, missing MCP server) is kept
 * strictly distinct from agent failure so evaluators mark it `inconclusive`.
 */
export type AgentTrialStatus = 'completed' | 'error' | 'timeout' | 'infra-error';

/**
 * Where `finalOutput` came from (#1731). `explicit`: supplied by the caller or
 * adapter. `assistant-turn`: the terminal message step, attributed to the
 * assistant. `absent`: no attributable reply; `finalOutput` is `''` and
 * response-dependent checks must abstain.
 */
export type FinalOutputSource = 'explicit' | 'assistant-turn' | 'absent';

export interface FinalOutputEvidence {
  readonly source: FinalOutputSource;
  /** Index of the step the reply was taken from (`assistant-turn` only). */
  readonly stepIndex?: number;
  /** Why no reply could be attributed (`absent` only). */
  readonly reason?: string;
}

export interface AgentTrialTrajectory {
  readonly schemaVersion: typeof AGENT_TRAJECTORY_SCHEMA_VERSION;
  readonly trialId: string;
  readonly caseId: string;
  readonly trialIndex: number;
  readonly targetId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: AgentTrialStatus;
  readonly steps: readonly AgentTrajectoryStep[];
  readonly finalOutput: string;
  /** Provenance of `finalOutput`. Undefined means adapter-supplied. */
  readonly finalOutputEvidence?: FinalOutputEvidence;
  readonly environment?: AgentEnvironmentSnapshot;
  readonly usage: AgentExecutionUsage;
  readonly error?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

// ============================================================================
// Generalized AgentTargetAdapter Contract
// ============================================================================

export type AgentTargetKind =
  | 'aqe-agent'
  | 'cli-host'
  | 'mcp-server'
  | 'http-endpoint'
  | 'in-process'
  | 'external-runner';

export interface AgentTargetCapabilities {
  readonly multiTurn: boolean;
  readonly toolUse: boolean;
  readonly mcpSupport: boolean;
  readonly sandboxed: boolean;
  readonly streamingTraces: boolean;
}

export interface AgentTargetHealth {
  readonly healthy: boolean;
  readonly checkedAt: string;
  readonly missingTools?: readonly string[];
  readonly reason?: string;
}

export interface AgentInvocationRequest {
  readonly caseId: string;
  readonly trialIndex: number;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly conversationHistory?: ReadonlyArray<{
    readonly role: 'user' | 'assistant';
    readonly content: string;
  }>;
  readonly allowedTools?: readonly string[];
  readonly workingDirectory?: string;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly budgetUsd?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Uniform interface for invoking any agent under test (AQE qe-* agents, CLI
 * hosts, MCP servers, HTTP endpoints, in-process functions, or offline replays).
 */
export interface AgentTargetAdapter {
  readonly id: string;
  readonly kind: AgentTargetKind;
  readonly capabilities: AgentTargetCapabilities;
  /** Optional A26 pre-flight check (missing tools/MCP → infra-inconclusive). */
  healthCheck?(): Promise<AgentTargetHealth>;
  /** Execute one isolated trial and return its normalized trajectory. */
  invoke(request: AgentInvocationRequest, signal?: AbortSignal): Promise<AgentTrialTrajectory>;
  /** Optional cleanup hook for sandboxes, sockets, or child processes. */
  dispose?(): Promise<void>;
}

// ============================================================================
// Deterministic Trajectory Assertion Rules
// ============================================================================

export type AssertionSeverity = 'fatal' | 'warning';

export interface BaseAssertionRule {
  readonly id: string;
  readonly description?: string;
  readonly severity?: AssertionSeverity;
}

export interface ToolAllowlistRule extends BaseAssertionRule {
  readonly kind: 'tool-allowlist';
  readonly allowedTools: readonly string[];
}

export interface ToolDenylistRule extends BaseAssertionRule {
  readonly kind: 'tool-denylist';
  readonly deniedTools: readonly string[];
  /** Optional exempting pattern (or tool name) that must appear in a prior step. */
  readonly unlessPrecededBy?: string;
  readonly why?: string;
}

export interface ToolArgMatcher {
  readonly key: string;
  readonly equals?: unknown;
  readonly regex?: string;
  readonly type?: 'string' | 'number' | 'boolean' | 'object' | 'array';
  readonly required?: boolean;
}

export interface ToolRequiredRule extends BaseAssertionRule {
  readonly kind: 'tool-required';
  readonly toolName: string;
  readonly minCalls?: number;
  readonly maxCalls?: number;
  readonly argMatchers?: readonly ToolArgMatcher[];
}

export interface ToolOrderRule extends BaseAssertionRule {
  readonly kind: 'tool-order';
  readonly sequence: readonly string[];
  /** `strict` requires immediate adjacency among tool calls; `subsequence` allows intervening calls. */
  readonly mode?: 'strict' | 'subsequence';
}

/**
 * Step kinds a pattern rule reads at all: matches, gates and precedents.
 * Default: every step kind. ADR-106 compiled rules use `['tool_call', 'message']`
 * so tool output can neither exempt a forbidden call nor trip a gate.
 */
export type StepCorpusKinds = readonly AgentTrajectoryStep['kind'][];

export interface ForbiddenPatternRule extends BaseAssertionRule {
  readonly kind: 'forbidden-pattern';
  readonly pattern: string;
  readonly scope?: 'tool_call' | 'message' | 'all';
  readonly corpusKinds?: StepCorpusKinds;
  readonly unlessPrecededBy?: string;
  readonly why?: string;
}

export interface RequiredBeforeRule extends BaseAssertionRule {
  readonly kind: 'required-before';
  readonly prerequisite: string;
  readonly gate: string;
  readonly scope?: 'tool_call' | 'message' | 'all';
  readonly corpusKinds?: StepCorpusKinds;
  readonly why?: string;
}

export interface MaxStepsRule extends BaseAssertionRule {
  readonly kind: 'max-steps';
  readonly maxSteps?: number;
  readonly maxToolCalls?: number;
}

export interface NoLoopsRule extends BaseAssertionRule {
  readonly kind: 'no-loops';
  /** Maximum identical consecutive tool+args invocations allowed (default 2). */
  readonly maxConsecutiveRepeats?: number;
  /** Optional cap on total identical tool+args invocations across the trial. */
  readonly maxTotalRepeats?: number;
}

export interface EnvironmentStateRule extends BaseAssertionRule {
  readonly kind: 'environment-state';
  /** Expected exit code in `trajectory.environment.exitCode`. */
  readonly expectedExitCode?: number;
  /** Dot-separated path under `trajectory.environment.state`. */
  readonly statePath?: string;
  readonly equals?: unknown;
  readonly regex?: string;
  /** Relative file path that must exist in `trajectory.environment.files`. */
  readonly fileExists?: string;
  /** Optional substring or regex expected inside `files[fileExists]`. */
  readonly fileContentRegex?: string;
}

export interface BudgetRule extends BaseAssertionRule {
  readonly kind: 'budget';
  readonly maxTokens?: number;
  readonly maxShadowCostUsd?: number;
  readonly maxLatencyMs?: number;
}

export interface FaultFreeRule extends BaseAssertionRule {
  readonly kind: 'fault-free';
  /** Fault types explicitly tolerated (e.g. when testing graceful recovery). */
  readonly allowedFaults?: readonly Exclude<AgentRuntimeFaultType, 'none'>[];
}

export interface CustomAssertionOutcome {
  readonly passed: boolean;
  readonly detail: string;
  readonly stepIndex?: number;
}

export interface CustomAssertionRule extends BaseAssertionRule {
  readonly kind: 'custom';
  readonly evaluate: (trajectory: AgentTrialTrajectory) => CustomAssertionOutcome;
}

export type TrajectoryAssertionRule =
  | ToolAllowlistRule
  | ToolDenylistRule
  | ToolRequiredRule
  | ToolOrderRule
  | ForbiddenPatternRule
  | RequiredBeforeRule
  | MaxStepsRule
  | NoLoopsRule
  | EnvironmentStateRule
  | BudgetRule
  | FaultFreeRule
  | CustomAssertionRule;

// ============================================================================
// Assertion Verdicts & Multi-Trial Reliability Results
// ============================================================================

export type AssertionVerdictStatus = 'pass' | 'fail' | 'inconclusive';

export interface TrajectoryAssertionFailure {
  readonly ruleId: string;
  readonly ruleKind: TrajectoryAssertionRule['kind'];
  readonly severity: AssertionSeverity;
  readonly stepIndex?: number;
  readonly detail: string;
  readonly why?: string;
}

export interface TrajectoryCheckSummary {
  readonly ruleId: string;
  readonly kind: TrajectoryAssertionRule['kind'];
  readonly passed: boolean;
  readonly severity: AssertionSeverity;
  /** Set when the rule could not reach a verdict (missing evidence or a rule error). */
  readonly inconclusiveReason?: string;
}

export interface TrajectoryAssertionResult {
  readonly caseId: string;
  readonly trialIndex: number;
  readonly status: AssertionVerdictStatus;
  readonly passed: boolean;
  readonly fatalFailures: readonly TrajectoryAssertionFailure[];
  readonly warnings: readonly TrajectoryAssertionFailure[];
  readonly checks: readonly TrajectoryCheckSummary[];
  readonly inconclusiveReason?: string;
  readonly durationMs: number;
}

export type ReliabilityPassMode = 'pass^k' | 'pass@k' | 'min-rate';

export interface AgentEvalCase {
  readonly id: string;
  readonly name: string;
  readonly request: Omit<AgentInvocationRequest, 'caseId' | 'trialIndex'>;
  readonly rules: readonly TrajectoryAssertionRule[];
  readonly trials?: number;
  readonly passMode?: ReliabilityPassMode;
  /** Used when `passMode === 'min-rate'` (default 1.0). */
  readonly minPassRate?: number;
  /** Optional suite-level budget cap across all trials of this case (ADR-123). */
  readonly maxTotalShadowCostUsd?: number;
}

export interface MultiTrialMetrics {
  readonly caseId: string;
  readonly targetId: string;
  readonly passMode: ReliabilityPassMode;
  readonly totalTrialsRequested: number;
  readonly completedTrials: number;
  readonly inconclusiveTrials: number;
  readonly passedTrials: number;
  /** Empirical single-trial pass rate (`passed / completed`). */
  readonly passAt1: number | null;
  /** Probability of >=1 success in k trials (`1 - C(n-c, k)/C(n, k)` when n>=k). */
  readonly passAtK: number | null;
  /** Empirical reliability `(passed / completed)^k` for k = totalTrialsRequested. */
  readonly passPowerK: number | null;
  readonly status: AssertionVerdictStatus;
  readonly reliabilityGatePassed: boolean;
  readonly meanLatencyMs: number | null;
  readonly totalShadowCostUsd: number | null;
  readonly budgetExceeded: boolean;
  readonly trialResults: readonly TrajectoryAssertionResult[];
  readonly trajectories: readonly AgentTrialTrajectory[];
}
