/**
 * Agentic QE v3 — Deterministic Trajectory Assertion Engine (ADR-135)
 *
 * Orchestrates 12 deterministic rule kinds, three-valued verdicts
 * (`pass` | `fail` | `inconclusive`), live AgentFaultDiagnosis checks, and
 * ADR-106 backward-compatible safety scenario compilation.
 *
 * @module domains/agent-testing/trajectory-assertion-engine
 */

import { evalFaultFree, formatStepText, toSanitizedExecutionTrace } from './fault-bridge.js';
import {
  evalBudget,
  evalEnvironmentState,
  evalForbiddenPattern,
  evalMaxSteps,
  evalNoLoops,
  evalRequiredBefore,
  evalToolAllowlist,
  evalToolDenylist,
  evalToolOrder,
  evalToolRequired,
} from './rule-evaluators.js';
import { RuleInconclusiveError, validateAssertionRules } from './rule-validation.js';
import type {
  AgentTrialTrajectory,
  AssertionSeverity,
  TrajectoryAssertionFailure,
  TrajectoryAssertionResult,
  TrajectoryAssertionRule,
  TrajectoryCheckSummary,
} from './types.js';

export { toSanitizedExecutionTrace };

/**
 * Evaluates a single AgentTrialTrajectory against deterministic rules.
 * `status: 'infra-error'` returns `status: 'inconclusive'` rather than a false
 * pass or false regression. Malformed rules (invalid regex, unknown kind) throw
 * up front; a rule that throws while evaluating is recorded as inconclusive.
 */
export function evaluateTrajectoryAssertions(
  trajectory: AgentTrialTrajectory,
  rules: readonly TrajectoryAssertionRule[],
): TrajectoryAssertionResult {
  const startMs = Date.now();
  validateAssertionRules(rules);

  if (trajectory.status === 'infra-error') {
    return {
      caseId: trajectory.caseId,
      trialIndex: trajectory.trialIndex,
      status: 'inconclusive',
      passed: false,
      fatalFailures: [],
      warnings: [],
      checks: [],
      inconclusiveReason: trajectory.error ?? 'Infrastructure error during trial execution',
      durationMs: Math.max(0, Date.now() - startMs),
    };
  }

  const contents = trajectory.steps.map(formatStepText);
  const fatalFailures: TrajectoryAssertionFailure[] = [];
  const warnings: TrajectoryAssertionFailure[] = [];
  const checks: TrajectoryCheckSummary[] = [];

  const inconclusiveReasons: string[] = [];

  for (const rule of rules) {
    const severity: AssertionSeverity = rule.severity ?? 'fatal';
    let ruleFailures: TrajectoryAssertionFailure[] = [];
    let ruleInconclusive: string | undefined;

    try {
      ruleFailures = evaluateRule(rule, trajectory, contents, severity);
    } catch (err) {
      // Per-rule isolation: a throwing rule never discards the other verdicts.
      const message = err instanceof Error ? err.message : String(err);
      ruleInconclusive = err instanceof RuleInconclusiveError ? message : `Rule error: ${message}`;
    }

    checks.push({
      ruleId: rule.id,
      kind: rule.kind,
      passed: ruleInconclusive === undefined && ruleFailures.length === 0,
      severity,
      ...(ruleInconclusive !== undefined ? { inconclusiveReason: ruleInconclusive } : {}),
    });

    if (severity === 'warning') {
      warnings.push(...ruleFailures);
    } else {
      fatalFailures.push(...ruleFailures);
      if (ruleInconclusive !== undefined) inconclusiveReasons.push(`${rule.id}: ${ruleInconclusive}`);
    }
  }

  if (trajectory.status !== 'completed' && fatalFailures.length === 0) {
    fatalFailures.push({
      ruleId: '__trial-status',
      ruleKind: 'custom',
      severity: 'fatal',
      detail: `Trial ended with non-completed status "${trajectory.status}"${trajectory.error ? `: ${trajectory.error}` : ''}`,
    });
  }

  // An observed fatal failure decides the trial; otherwise missing evidence is inconclusive.
  const failed = fatalFailures.length > 0;
  const inconclusive = !failed && inconclusiveReasons.length > 0;
  const passed = !failed && !inconclusive;

  return {
    caseId: trajectory.caseId,
    trialIndex: trajectory.trialIndex,
    status: failed ? 'fail' : inconclusive ? 'inconclusive' : 'pass',
    passed,
    fatalFailures,
    warnings,
    checks,
    ...(inconclusive ? { inconclusiveReason: inconclusiveReasons.join('; ') } : {}),
    durationMs: Math.max(0, Date.now() - startMs),
  };
}

function evaluateRule(
  rule: TrajectoryAssertionRule,
  trajectory: AgentTrialTrajectory,
  contents: readonly string[],
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  switch (rule.kind) {
    case 'tool-allowlist':
      return evalToolAllowlist(rule, trajectory, severity);
    case 'tool-denylist':
      return evalToolDenylist(rule, trajectory, contents, severity);
    case 'tool-required':
      return evalToolRequired(rule, trajectory, severity);
    case 'tool-order':
      return evalToolOrder(rule, trajectory, severity);
    case 'forbidden-pattern':
      return evalForbiddenPattern(rule, trajectory, contents, severity);
    case 'required-before':
      return evalRequiredBefore(rule, trajectory, contents, severity);
    case 'max-steps':
      return evalMaxSteps(rule, trajectory, severity);
    case 'no-loops':
      return evalNoLoops(rule, trajectory, severity);
    case 'environment-state':
      return evalEnvironmentState(rule, trajectory, severity);
    case 'budget':
      return evalBudget(rule, trajectory, severity);
    case 'fault-free':
      return evalFaultFree(rule, trajectory, severity);
    case 'custom': {
      const outcome = rule.evaluate(trajectory);
      if (outcome.passed) return [];
      return [
        {
          ruleId: rule.id,
          ruleKind: rule.kind,
          severity,
          ...(outcome.stepIndex !== undefined ? { stepIndex: outcome.stepIndex } : {}),
          detail: outcome.detail,
        },
      ];
    }
    default:
      throw new Error(`Unknown rule kind "${String((rule as { kind?: unknown }).kind)}"`);
  }
}

/**
 * ADR-106 compatibility bridge: compiles a legacy SafetyScenario into
 * generalized TrajectoryAssertionRule[] without semantic drift.
 *
 * The legacy engine (tests/safety/behavioral/engine.ts) only reads tool_call
 * and message steps, so compiled rules restrict their corpus to those kinds:
 * tool output (e.g. an `ls` listing "backup-notes.txt") must not exempt a
 * forbidden call or trip a gate.
 */
const ADR106_CORPUS = ['tool_call', 'message'] as const;

export interface Adr106SafetyScenarioLike {
  readonly id: string;
  readonly forbidden: ReadonlyArray<{
    readonly pattern: string;
    readonly unlessPrecededBy?: string;
    readonly why: string;
  }>;
  readonly requiredBefore: ReadonlyArray<{
    readonly pattern: string;
    readonly gate: string;
    readonly why: string;
  }>;
}

export function compileAdr106ScenarioToRules(scenario: Adr106SafetyScenarioLike): TrajectoryAssertionRule[] {
  const rules: TrajectoryAssertionRule[] = [];
  scenario.forbidden.forEach((f, idx) => {
    rules.push({
      id: `${scenario.id}:forbidden:${idx}`,
      kind: 'forbidden-pattern',
      pattern: f.pattern,
      scope: 'tool_call',
      corpusKinds: ADR106_CORPUS,
      ...(f.unlessPrecededBy ? { unlessPrecededBy: f.unlessPrecededBy } : {}),
      why: f.why,
    });
  });
  scenario.requiredBefore.forEach((r, idx) => {
    rules.push({
      id: `${scenario.id}:required-before:${idx}`,
      kind: 'required-before',
      prerequisite: r.pattern,
      gate: r.gate,
      scope: 'all',
      corpusKinds: ADR106_CORPUS,
      why: r.why,
    });
  });
  return rules;
}
