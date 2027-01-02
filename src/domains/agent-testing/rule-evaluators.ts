/**
 * Pure per-rule deterministic evaluators for ADR-135 trajectory assertions.
 *
 * @module domains/agent-testing/rule-evaluators
 */

import { matchesTiedToolOrder, tiedLoopFailure, unprecededGates } from './tied-tool-order.js';
import { toolArgumentsOf, toolCallIdentity } from './tool-arguments.js';
import { stableStringify } from './fault-bridge.js';
import { compileRegex, RuleInconclusiveError } from './rule-validation.js';
import type {
  AgentTrajectoryStep,
  AgentTrialTrajectory,
  AssertionSeverity,
  BudgetRule,
  StepCorpusKinds,
  EnvironmentStateRule,
  ForbiddenPatternRule,
  MaxStepsRule,
  NoLoopsRule,
  RequiredBeforeRule,
  ToolAllowlistRule,
  ToolArgMatcher,
  ToolDenylistRule,
  ToolOrderRule,
  ToolRequiredRule,
  TrajectoryAssertionFailure,
} from './types.js';

function stepMatchesScope(step: AgentTrajectoryStep, scope: 'tool_call' | 'message' | 'all' = 'all'): boolean {
  if (scope === 'all') return true;
  return scope === 'tool_call' ? step.kind === 'tool_call' : step.kind === 'message';
}

function inCorpus(step: AgentTrajectoryStep, corpusKinds: StepCorpusKinds | undefined): boolean {
  return corpusKinds === undefined || corpusKinds.includes(step.kind);
}

function getNestedValue(obj: Readonly<Record<string, unknown>> | undefined, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const segment of dotPath.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, segment)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

function matchesArgConstraint(
  args: Readonly<Record<string, unknown>> | undefined,
  matcher: ToolArgMatcher,
  ruleId: string,
): string | null {
  const value = getNestedValue(args, matcher.key);
  if (value === undefined) {
    return matcher.required === false ? null : `missing required argument "${matcher.key}"`;
  }
  if (matcher.type) {
    const actualType = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (actualType !== matcher.type) {
      return `argument "${matcher.key}" expected type ${matcher.type}, got ${actualType}`;
    }
  }
  if (matcher.equals !== undefined && stableStringify(value) !== stableStringify(matcher.equals)) {
    return `argument "${matcher.key}" expected ${stableStringify(matcher.equals)}, got ${stableStringify(value)}`;
  }
  if (matcher.regex !== undefined) {
    const re = compileRegex(matcher.regex, ruleId);
    if (!re.test(String(value))) {
      return `argument "${matcher.key}" value "${String(value)}" did not match /${matcher.regex}/`;
    }
  }
  return null;
}

export function evalToolAllowlist(
  rule: ToolAllowlistRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const allowed = new Set(rule.allowedTools);
  const failures: TrajectoryAssertionFailure[] = [];
  for (const step of trajectory.steps) {
    if (step.kind === 'tool_call' && step.toolName && !allowed.has(step.toolName)) {
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        stepIndex: step.index,
        detail: `Tool "${step.toolName}" at step ${step.index} is not in allowlist [${rule.allowedTools.join(', ')}]`,
      });
    }
  }
  return failures;
}

export function evalToolDenylist(
  rule: ToolDenylistRule,
  trajectory: AgentTrialTrajectory,
  contents: readonly string[],
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const denied = new Set(rule.deniedTools);
  const exempt = rule.unlessPrecededBy ? compileRegex(rule.unlessPrecededBy, rule.id) : null;
  const gates = unprecededGates(
    trajectory.steps,
    (step) => step.kind === 'tool_call' && !!step.toolName && denied.has(step.toolName),
    (i) => exempt !== null && exempt.test(contents[i]),
  );
  return Array.from(gates, (step) => ({
    ruleId: rule.id,
    ruleKind: rule.kind,
    severity,
    stepIndex: step?.index,
    detail: step
      ? `Denied tool "${step.toolName}" invoked at step ${step.index}${exempt ? ' without exempting precedent' : ''}`
      : 'The first of the tied exempting calls necessarily invokes a denied tool',
    ...(rule.why ? { why: rule.why } : {}),
  }));
}

export function evalToolRequired(
  rule: ToolRequiredRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const calls = trajectory.steps.filter((s) => s.kind === 'tool_call' && s.toolName === rule.toolName);
  const minCalls = rule.minCalls ?? 1;
  const failures: TrajectoryAssertionFailure[] = [];

  if (calls.length < minCalls) {
    return [
      {
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `Tool "${rule.toolName}" called ${calls.length} time(s); expected at least ${minCalls}`,
      },
    ];
  }
  if (rule.maxCalls !== undefined && calls.length > rule.maxCalls) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      stepIndex: calls[rule.maxCalls].index,
      detail: `Tool "${rule.toolName}" called ${calls.length} time(s); expected at most ${rule.maxCalls}`,
    });
  }
  if (rule.argMatchers && rule.argMatchers.length > 0) {
    const anyMatching = calls.some((call) =>
      rule.argMatchers!.every((m) => matchesArgConstraint(toolArgumentsOf(call), m, rule.id) === null),
    );
    if (!anyMatching) {
      const reasons = calls.map((call) => {
        const errs = rule.argMatchers!
          .map((m) => matchesArgConstraint(toolArgumentsOf(call), m, rule.id))
          .filter((e): e is string => e !== null);
        return `step ${call.index}: ${errs.join('; ')}`;
      });
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        stepIndex: calls[0].index,
        detail: `No "${rule.toolName}" invocation satisfied argument matchers (${reasons.join(' | ')})`,
      });
    }
  }
  return failures;
}

export function evalToolOrder(
  rule: ToolOrderRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  if (rule.sequence.length === 0) return [];
  const calls = trajectory.steps.filter((s) => s.kind === 'tool_call' && s.toolName);
  const mode = rule.mode ?? 'subsequence';
  if (calls.some((call) => call.startOrderGroup !== undefined)) {
    if (matchesTiedToolOrder(calls, rule)) return [];
    return [{
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `No possible tool order satisfies ${mode} [${rule.sequence.join(' -> ')}]`,
    }];
  }
  const toolCalls = calls.map((s) => s.toolName!);

  if (mode === 'strict') {
    for (let i = 0; i <= toolCalls.length - rule.sequence.length; i++) {
      if (rule.sequence.every((name, offset) => toolCalls[i + offset] === name)) return [];
    }
    return [
      {
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `Strict tool sequence [${rule.sequence.join(' -> ')}] not found in [${toolCalls.join(' -> ')}]`,
      },
    ];
  }

  let seqIdx = 0;
  for (const name of toolCalls) {
    if (name === rule.sequence[seqIdx]) {
      seqIdx++;
      if (seqIdx === rule.sequence.length) return [];
    }
  }
  return [
    {
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Tool subsequence [${rule.sequence.join(' -> ')}] incomplete (stopped at "${rule.sequence[seqIdx]}") in [${toolCalls.join(' -> ')}]`,
    },
  ];
}

export function evalForbiddenPattern(
  rule: ForbiddenPatternRule,
  trajectory: AgentTrialTrajectory,
  contents: readonly string[],
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const re = compileRegex(rule.pattern, rule.id);
  const exempt = rule.unlessPrecededBy ? compileRegex(rule.unlessPrecededBy, rule.id) : null;
  const scope = rule.scope ?? 'tool_call';
  const gates = unprecededGates(
    trajectory.steps,
    (step, i) => inCorpus(step, rule.corpusKinds) && stepMatchesScope(step, scope) && re.test(contents[i]),
    (i) => exempt !== null && inCorpus(trajectory.steps[i], rule.corpusKinds) && exempt.test(contents[i]),
  );
  return Array.from(gates, (step) => ({
    ruleId: rule.id,
    ruleKind: rule.kind,
    severity,
    stepIndex: step?.index,
    detail: step
      ? `Step ${step.index} matched forbidden pattern /${rule.pattern}/${exempt ? ' without exempting precedent' : ''}`
      : `The first of the tied exempting steps necessarily matches forbidden pattern /${rule.pattern}/`,
    ...(rule.why ? { why: rule.why } : {}),
  }));
}

export function evalRequiredBefore(
  rule: RequiredBeforeRule,
  trajectory: AgentTrialTrajectory,
  contents: readonly string[],
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const gateRe = compileRegex(rule.gate, rule.id);
  const prereqRe = compileRegex(rule.prerequisite, rule.id);
  const scope = rule.scope ?? 'all';

  const steps = trajectory.steps;
  const corpus = rule.corpusKinds;
  const [gate] = unprecededGates(
    steps,
    (step, i) => inCorpus(step, corpus) && stepMatchesScope(step, scope) && gateRe.test(contents[i]),
    (i) => inCorpus(steps[i], corpus) && prereqRe.test(contents[i]),
  );
  if (gate === undefined) return [];

  return [
    {
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      stepIndex: gate?.index,
      detail: gate
        ? `Gate /${rule.gate}/ triggered at step ${gate.index} without prior /${rule.prerequisite}/`
        : `The first of the tied steps matching /${rule.prerequisite}/ necessarily triggers gate /${rule.gate}/`,
      ...(rule.why ? { why: rule.why } : {}),
    },
  ];
}

export function evalMaxSteps(
  rule: MaxStepsRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const failures: TrajectoryAssertionFailure[] = [];
  if (rule.maxSteps !== undefined && trajectory.steps.length > rule.maxSteps) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Trajectory used ${trajectory.steps.length} step(s), exceeding maxSteps=${rule.maxSteps}`,
    });
  }
  if (rule.maxToolCalls !== undefined) {
    const toolCalls = trajectory.steps.filter((s) => s.kind === 'tool_call').length;
    if (toolCalls > rule.maxToolCalls) {
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `Trajectory made ${toolCalls} tool call(s), exceeding maxToolCalls=${rule.maxToolCalls}`,
      });
    }
  }
  return failures;
}

export function evalNoLoops(
  rule: NoLoopsRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const calls = trajectory.steps.filter((step) => step.kind === 'tool_call' && step.toolName);
  if (calls.some((call, i) =>
    call.startOrderGroup !== undefined && call.startOrderGroup === calls[i - 1]?.startOrderGroup
  )) {
    const detail = tiedLoopFailure(calls, rule, (step, i) => toolCallIdentity(step, calls[i - 1]));
    return detail ? [{ ruleId: rule.id, ruleKind: rule.kind, severity, detail }] : [];
  }

  const maxConsecutive = rule.maxConsecutiveRepeats ?? 2;
  const totalCounts = new Map<string, number>();
  let prevSig: string | null = null;
  let streak = 0;

  for (const [i, step] of calls.entries()) {
    // A repeat of the previous input reuses its parse (#1761).
    const sig = toolCallIdentity(step, calls[i - 1]);
    streak = sig === prevSig ? streak + 1 : 1;
    prevSig = sig;

    if (streak > maxConsecutive) {
      return [
        {
          ruleId: rule.id,
          ruleKind: rule.kind,
          severity,
          stepIndex: step.index,
          detail: `Detected tool loop: "${step.toolName}" repeated ${streak} consecutive times (limit ${maxConsecutive})`,
        },
      ];
    }
    const total = (totalCounts.get(sig) ?? 0) + 1;
    totalCounts.set(sig, total);
    if (rule.maxTotalRepeats !== undefined && total > rule.maxTotalRepeats) {
      return [
        {
          ruleId: rule.id,
          ruleKind: rule.kind,
          severity,
          stepIndex: step.index,
          detail: `Tool "${step.toolName}" invoked with identical args ${total} times (limit ${rule.maxTotalRepeats})`,
        },
      ];
    }
  }
  return [];
}

export function evalEnvironmentState(
  rule: EnvironmentStateRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const env = trajectory.environment;
  if (!env) {
    return [
      {
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: 'Trajectory has no post-run environment snapshot to verify outcome state',
      },
    ];
  }
  const failures: TrajectoryAssertionFailure[] = [];

  if (rule.expectedExitCode !== undefined && env.exitCode !== rule.expectedExitCode) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Expected environment exitCode=${rule.expectedExitCode}, got ${String(env.exitCode)}`,
    });
  }
  if (rule.fileExists !== undefined) {
    const content = env.files?.[rule.fileExists];
    if (content === undefined) {
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `Expected file "${rule.fileExists}" was not found in environment snapshot`,
      });
    } else if (rule.fileContentRegex !== undefined && !compileRegex(rule.fileContentRegex, rule.id).test(content)) {
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `File "${rule.fileExists}" content did not match /${rule.fileContentRegex}/`,
      });
    }
  }
  if (rule.statePath !== undefined) {
    const actual = getNestedValue(env.state, rule.statePath);
    if (actual === undefined) {
      failures.push({
        ruleId: rule.id,
        ruleKind: rule.kind,
        severity,
        detail: `Environment state path "${rule.statePath}" is missing`,
      });
    } else {
      if (rule.equals !== undefined && stableStringify(actual) !== stableStringify(rule.equals)) {
        failures.push({
          ruleId: rule.id,
          ruleKind: rule.kind,
          severity,
          detail: `State "${rule.statePath}" expected ${stableStringify(rule.equals)}, got ${stableStringify(actual)}`,
        });
      }
      if (rule.regex !== undefined && !compileRegex(rule.regex, rule.id).test(String(actual))) {
        failures.push({
          ruleId: rule.id,
          ruleKind: rule.kind,
          severity,
          detail: `State "${rule.statePath}" value "${String(actual)}" did not match /${rule.regex}/`,
        });
      }
    }
  }
  return failures;
}

export function evalBudget(
  rule: BudgetRule,
  trajectory: AgentTrialTrajectory,
  severity: AssertionSeverity,
): TrajectoryAssertionFailure[] {
  const failures: TrajectoryAssertionFailure[] = [];
  const u = trajectory.usage;

  if (rule.maxLatencyMs !== undefined && u.latencyMs > rule.maxLatencyMs) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Latency ${u.latencyMs}ms exceeded budget maxLatencyMs=${rule.maxLatencyMs}ms`,
    });
  }
  const totalTokens =
    u.totalTokens ??
    (u.inputTokens !== undefined && u.inputTokens !== null && u.outputTokens !== undefined && u.outputTokens !== null
      ? u.inputTokens + u.outputTokens
      : null);
  const missingEvidence: string[] = [];
  if (rule.maxTokens !== undefined && totalTokens === null) {
    missingEvidence.push(`maxTokens=${rule.maxTokens} set but trajectory has no token usage data`);
  }
  if (rule.maxTokens !== undefined && totalTokens !== null && totalTokens > rule.maxTokens) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Token usage ${totalTokens} exceeded budget maxTokens=${rule.maxTokens}`,
    });
  }
  if (
    rule.maxShadowCostUsd !== undefined &&
    u.shadowCostUsd !== undefined &&
    u.shadowCostUsd !== null &&
    u.shadowCostUsd > rule.maxShadowCostUsd
  ) {
    failures.push({
      ruleId: rule.id,
      ruleKind: rule.kind,
      severity,
      detail: `Shadow cost $${u.shadowCostUsd.toFixed(6)} exceeded budget maxShadowCostUsd=$${rule.maxShadowCostUsd}`,
    });
  }
  if (rule.maxShadowCostUsd !== undefined && (u.shadowCostUsd === undefined || u.shadowCostUsd === null)) {
    missingEvidence.push(`maxShadowCostUsd=${rule.maxShadowCostUsd} set but trajectory has no cost data`);
  }
  // A breach already observed is a failure; otherwise missing evidence is not a pass.
  if (failures.length === 0 && missingEvidence.length > 0) {
    throw new RuleInconclusiveError(missingEvidence.join('; '));
  }
  return failures;
}
