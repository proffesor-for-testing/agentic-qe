/**
 * Agentic QE v3 — Agent Testing Domain Internal Barrel (ADR-135 Phase 0)
 *
 * Kept internal until ADR-135 is accepted and Phase 1 wires the public
 * `agentic-qe/agent-eval` subpath export and `AgentTesting` namespace.
 *
 * @module domains/agent-testing
 */

export {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  type AgentEnvironmentSnapshot,
  type AgentEvalCase,
  type AgentExecutionUsage,
  type AgentInvocationRequest,
  type AgentStepKind,
  type AgentStepStatus,
  type AgentTargetAdapter,
  type AgentTargetCapabilities,
  type AgentTargetHealth,
  type AgentTargetKind,
  type AgentTrajectoryStep,
  type AgentTrialStatus,
  type AgentTrialTrajectory,
  type AssertionSeverity,
  type AssertionVerdictStatus,
  type BaseAssertionRule,
  type BudgetRule,
  type CustomAssertionOutcome,
  type CustomAssertionRule,
  type FinalOutputEvidence,
  type FinalOutputSource,
  type EnvironmentStateRule,
  type FaultFreeRule,
  type ForbiddenPatternRule,
  type MaxStepsRule,
  type MultiTrialMetrics,
  type NoLoopsRule,
  type ReliabilityPassMode,
  type RequiredBeforeRule,
  type ToolAllowlistRule,
  type ToolArgMatcher,
  type ToolDenylistRule,
  type ToolOrderRule,
  type ToolRequiredRule,
  type TrajectoryAssertionFailure,
  type TrajectoryAssertionResult,
  type TrajectoryAssertionRule,
  type TrajectoryCheckSummary,
  type ServedModelSource,
  type StepCorpusKinds,
  type UsageSource,
} from './types.js';

export { RuleInconclusiveError, validateAssertionRules } from './rule-validation.js';
export { requireFinalOutput, resolveImportedFinalOutput } from './final-output-evidence.js';

export {
  AgentAdapterRegistry,
  HttpAgentAdapter,
  InProcessAgentAdapter,
  ReplayTrajectoryAdapter,
  type HttpAgentAdapterConfig,
  type HttpAgentResponseBody,
  type InProcessAgentAdapterConfig,
  type InProcessAgentHandler,
  type InProcessAgentOutput,
} from './adapters.js';

export {
  compileAdr106ScenarioToRules,
  evaluateTrajectoryAssertions,
  toSanitizedExecutionTrace,
  type Adr106SafetyScenarioLike,
} from './trajectory-assertion-engine.js';

export {
  computePassAtK,
  computePassPowerK,
  decideReliabilityVerdict,
  runAgentEvalCase,
  toRunRecordV1,
  type ReliabilityVerdictInput,
  type RunAgentEvalCaseOptions,
  type ToRunRecordV1Context,
} from './trial-runner.js';

export {
  fromOtelGenAiSpans,
  fromOtelGenAiSpansOrInfraError,
  toOtelGenAiSpans,
  type FromOtelSpansMetadata,
  type OtelGenAiSpan,
} from './otel-bridge.js';

export {
  OtelTrialImportError,
  validateSingleOtelTrial,
  type OtelTrialImportErrorCode,
  type SingleTrialExpectations,
  type ValidatedOtelTrial,
} from './otel-trial-validation.js';
