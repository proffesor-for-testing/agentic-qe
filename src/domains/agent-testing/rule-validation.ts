/**
 * Up-front rule validation and the inconclusive-rule signal for ADR-135
 * trajectory assertions. Rules are validated before any trial is invoked, so a
 * bad regex never burns paid trials and then discards their trajectories.
 *
 * @module domains/agent-testing/rule-validation
 */

import type { TrajectoryAssertionRule } from './types.js';

/**
 * Thrown by an evaluator when the trajectory lacks the evidence the rule needs
 * (no token data for a token budget, an abstained fault diagnosis). The engine
 * records the rule as inconclusive instead of a silent pass.
 */
export class RuleInconclusiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleInconclusiveError';
  }
}

export function compileRegex(pattern: string, ruleId: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`Rule "${ruleId}" has an empty regex pattern`);
  }
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    throw new Error(
      `Rule "${ruleId}" has invalid regex /${pattern}/: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const KNOWN_KINDS = new Set<TrajectoryAssertionRule['kind']>([
  'tool-allowlist', 'tool-denylist', 'tool-required', 'tool-order', 'forbidden-pattern',
  'required-before', 'max-steps', 'no-loops', 'environment-state', 'budget', 'fault-free', 'custom',
]);

interface RulePatterns {
  readonly required: readonly unknown[];
  readonly optional: readonly (string | undefined)[];
}

function rulePatterns(rule: TrajectoryAssertionRule): RulePatterns {
  switch (rule.kind) {
    case 'tool-denylist':
      return { required: [], optional: [rule.unlessPrecededBy] };
    case 'tool-required':
      return { required: [], optional: (rule.argMatchers ?? []).map((m) => m.regex) };
    case 'forbidden-pattern':
      return { required: [rule.pattern], optional: [rule.unlessPrecededBy] };
    case 'required-before':
      return { required: [rule.gate, rule.prerequisite], optional: [] };
    case 'environment-state':
      return { required: [], optional: [rule.regex, rule.fileContentRegex] };
    default:
      return { required: [], optional: [] };
  }
}

/**
 * Validates every rule and compiles every regex it carries. Throws one error
 * listing all problems. Call before invoking any trial.
 */
export function validateAssertionRules(rules: readonly TrajectoryAssertionRule[]): void {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'string' || rule.id.trim().length === 0) {
      problems.push('A rule has an empty id');
      continue;
    }
    if (seenIds.has(rule.id)) problems.push(`Duplicate rule id "${rule.id}"`);
    seenIds.add(rule.id);
    if (!KNOWN_KINDS.has(rule.kind)) {
      problems.push(`Rule "${rule.id}" has unknown kind "${String((rule as { kind?: unknown }).kind)}"`);
      continue;
    }
    if (rule.kind === 'custom' && typeof rule.evaluate !== 'function') {
      problems.push(`Rule "${rule.id}" (custom) has no evaluate function`);
    }
    const { required, optional } = rulePatterns(rule);
    const patterns = [...required, ...optional.filter((p) => p !== undefined)];
    for (const pattern of patterns) {
      try {
        compileRegex(pattern as string, rule.id);
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid trajectory assertion rules: ${problems.join('; ')}`);
  }
}
