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
 * pass or false regression.
 */
export function evaluateTrajectoryAssertions(
  trajectory: AgentTrialTrajectory,
  rules: readonly TrajectoryAssertionRule[],
): TrajectoryAssertionResult {
  const startMs = Date.now();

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

  for (const rule of rules) {
    const severity: AssertionSeverity = rule.severity ?? 'fatal';
    let ruleFailures: TrajectoryAssertionFailure[] = [];

    switch (rule.kind) {
      case 'tool-allowlist':
        ruleFailures = evalToolAllowlist(rule, trajectory, severity);
        break;
      case 'tool-denylist':
        ruleFailures = evalToolDenylist(rule, trajectory, contents, severity);
        break;
      case 'tool-required':
        ruleFailures = evalToolRequired(rule, trajectory, severity);
        break;
      case 'tool-order':
        ruleFailures = evalToolOrder(rule, trajectory, severity);
        break;
      case 'forbidden-pattern':
        ruleFailures = evalForbiddenPattern(rule, trajectory, contents, severity);
        break;
      case 'required-before':
        ruleFailures = evalRequiredBefore(rule, trajectory, contents, severity);
        break;
      case 'max-steps':
        ruleFailures = evalMaxSteps(rule, trajectory, severity);
        break;
      case 'no-loops':
        ruleFailures = evalNoLoops(rule, trajectory, severity);
        break;
      case 'environment-state':
        ruleFailures = evalEnvironmentState(rule, trajectory, severity);
        break;
      case 'budget':
        ruleFailures = evalBudget(rule, trajectory, severity);
        break;
      case 'fault-free':
        ruleFailures = evalFaultFree(rule, trajectory, severity);
        break;
      case 'custom': {
        const outcome = rule.evaluate(trajectory);
        if (!outcome.passed) {
          ruleFailures = [
            {
              ruleId: rule.id,
              ruleKind: rule.kind,
              severity,
              ...(outcome.stepIndex !== undefined ? { stepIndex: outcome.stepIndex } : {}),
              detail: outcome.detail,
            },
          ];
        }
        break;
      }
    }

    checks.push({
      ruleId: rule.id,
      kind: rule.kind,
      passed: ruleFailures.length === 0,
      severity,
    });

    if (severity === 'warning') {
      warnings.push(...ruleFailures);
    } else {
      fatalFailures.push(...ruleFailures);
    }
  }

  const passed = fatalFailures.length === 0 && trajectory.status === 'completed';
  if (trajectory.status !== 'completed' && fatalFailures.length === 0) {
    fatalFailures.push({
      ruleId: '__trial-status',
      ruleKind: 'custom',
      severity: 'fatal',
      detail: `Trial ended with non-completed status "${trajectory.status}"${trajectory.error ? `: ${trajectory.error}` : ''}`,
    });
  }

  return {
    caseId: trajectory.caseId,
    trialIndex: trajectory.trialIndex,
    status: passed ? 'pass' : 'fail',
    passed,
    fatalFailures,
    warnings,
    checks,
    durationMs: Math.max(0, Date.now() - startMs),
  };
}

/**
 * ADR-106 compatibility bridge: compiles a legacy SafetyScenario into
 * generalized TrajectoryAssertionRule[] without semantic drift.
 */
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
      why: r.why,
    });
  });
  return rules;
}
