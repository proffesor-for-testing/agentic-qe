/**
 * Field validators for YAML pipeline definitions (Imp-9), used by YamlPipelineLoader.
 */

import { Result, ok, err, DomainName, ALL_DOMAINS } from '../shared/types/index.js';
import { isRecord } from '../shared/utils/yaml-content.js';
import type {
  WorkflowStepDefinition, WorkflowTrigger, StepCondition, ConditionOperator,
} from './workflow-types.js';

const VALID_OPERATORS: readonly ConditionOperator[] = [
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists',
];

/** #1772: literal per-step `params` must be a mapping; a list would be spread into {"0": ...}. */
export function validateParams(raw: unknown, label: string): Result<Record<string, unknown> | undefined, Error> {
  if (raw === undefined || raw === null) return ok(undefined);
  if (Array.isArray(raw)) {
    return err(new Error(`${label}: 'params' must be a mapping of names to values, not a list`));
  }
  if (!isRecord(raw)) return err(new Error(`${label}: 'params' must be a mapping of names to values`));
  return ok(raw);
}

export function validateCondition(
  raw: unknown,
  label: string,
): Result<StepCondition, Error> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(new Error(`${label}: must be an object with path, operator, value`));
  }

  const c = raw as Record<string, unknown>;

  if (!c.path || typeof c.path !== 'string') {
    return err(new Error(`${label}: missing or invalid 'path' (string)`));
  }
  if (!c.operator || typeof c.operator !== 'string') {
    return err(new Error(`${label}: missing or invalid 'operator' (string)`));
  }
  if (!VALID_OPERATORS.includes(c.operator as ConditionOperator)) {
    return err(new Error(
      `${label}: invalid operator '${c.operator}'. ` +
      `Must be one of: ${VALID_OPERATORS.join(', ')}`,
    ));
  }
  if (c.value === undefined) {
    return err(new Error(`${label}: missing 'value'`));
  }

  return ok({
    path: c.path,
    operator: c.operator as ConditionOperator,
    value: c.value,
  });
}

export function validateTriggers(
  rawTriggers: unknown[],
): Result<WorkflowTrigger[], Error> {
  const triggers: WorkflowTrigger[] = [];

  for (let i = 0; i < rawTriggers.length; i++) {
    const raw = rawTriggers[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return err(new Error(`Trigger at index ${i} must be an object`));
    }

    const t = raw as Record<string, unknown>;

    if (!t.eventType || typeof t.eventType !== 'string') {
      return err(new Error(`Trigger at index ${i}: missing or invalid 'eventType' (string)`));
    }

    let sourceDomain: DomainName | undefined;
    if (t.sourceDomain !== undefined) {
      if (typeof t.sourceDomain !== 'string' || !ALL_DOMAINS.includes(t.sourceDomain as DomainName)) {
        return err(new Error(`Trigger at index ${i}: invalid 'sourceDomain' '${String(t.sourceDomain)}'`));
      }
      sourceDomain = t.sourceDomain as DomainName;
    }

    let condition: StepCondition | undefined;
    if (t.condition !== undefined) {
      const condResult = validateCondition(t.condition, `Trigger at index ${i}.condition`);
      if (!condResult.success) return condResult;
      condition = condResult.value;
    }

    const inputMapping = validateStringRecord(t.inputMapping, `Trigger at index ${i}.inputMapping`);
    if (inputMapping !== undefined && inputMapping instanceof Error) return err(inputMapping);

    triggers.push({
      eventType: t.eventType,
      ...(sourceDomain !== undefined && { sourceDomain }),
      ...(condition !== undefined && { condition }),
      ...(inputMapping !== undefined && { inputMapping: inputMapping as Record<string, string> }),
    });
  }

  return ok(triggers);
}

export function validateRetry(
  raw: unknown,
  stepId: string,
): Result<NonNullable<WorkflowStepDefinition['retry']>, Error> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(new Error(`Step '${stepId}': 'retry' must be an object`));
  }
  const r = raw as Record<string, unknown>;

  if (typeof r.maxAttempts !== 'number' || r.maxAttempts < 1) {
    return err(new Error(`Step '${stepId}': retry.maxAttempts must be a positive integer`));
  }
  if (typeof r.backoffMs !== 'number' || r.backoffMs < 0) {
    return err(new Error(`Step '${stepId}': retry.backoffMs must be a non-negative number`));
  }

  return ok({
    maxAttempts: r.maxAttempts,
    backoffMs: r.backoffMs,
    ...(typeof r.backoffMultiplier === 'number' && { backoffMultiplier: r.backoffMultiplier }),
  });
}

export function validateRollback(
  raw: unknown,
  stepId: string,
): Result<NonNullable<WorkflowStepDefinition['rollback']>, Error> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(new Error(`Step '${stepId}': 'rollback' must be an object`));
  }
  const r = raw as Record<string, unknown>;

  if (!r.domain || typeof r.domain !== 'string' || !ALL_DOMAINS.includes(r.domain as DomainName)) {
    return err(new Error(`Step '${stepId}': rollback.domain is invalid or missing`));
  }
  if (!r.action || typeof r.action !== 'string') {
    return err(new Error(`Step '${stepId}': rollback.action is required (string)`));
  }

  return ok({
    domain: r.domain as DomainName,
    action: r.action,
    ...(r.input !== undefined && typeof r.input === 'object' && { input: r.input as Record<string, unknown> }),
  });
}

export function validateApproval(
  raw: unknown,
  stepId: string,
): Result<NonNullable<WorkflowStepDefinition['approval']>, Error> {
  // Simple boolean form: approval: true
  if (typeof raw === 'boolean') {
    return ok(raw);
  }

  // Object form: approval: { expiresAfter, message }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(new Error(`Step '${stepId}': 'approval' must be a boolean or object`));
  }

  const a = raw as Record<string, unknown>;
  const result: { expiresAfter?: number; message?: string } = {};

  if (a.expiresAfter !== undefined && a.autoApproveAfter !== undefined) {
    return err(new Error(`Step '${stepId}': set only one approval expiry field`));
  }
  const expiry = a.expiresAfter ?? a.autoApproveAfter;
  if (expiry !== undefined) {
    if (typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry < 0 || expiry > 2_147_483_647) {
      return err(new Error(`Step '${stepId}': approval expiry must be an integer from 0 to 2147483647 milliseconds`));
    }
    result.expiresAfter = expiry;
  }

  if (a.message !== undefined) {
    if (typeof a.message !== 'string') {
      return err(new Error(`Step '${stepId}': approval.message must be a string`));
    }
    result.message = a.message;
  }

  return ok(result);
}

/** Validate that a value is Record<string, string>, undefined, or return an Error. */
export function validateStringRecord(
  value: unknown,
  label: string,
): Record<string, string> | Error | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return new Error(`${label}: must be an object with string values`);
  }

  const record = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(record)) {
    if (typeof v !== 'string') {
      return new Error(`${label}: value for key '${k}' must be a string, got ${typeof v}`);
    }
  }

  return record as Record<string, string>;
}

/** Detect circular dependencies. Returns a cycle description or null. */
export function detectCircularDependencies(steps: WorkflowStepDefinition[]): string | null {
  const visited = new Set<string>();
  const recursionStack = new Set<string>();

  const visit = (stepId: string, path: string[]): string | null => {
    if (recursionStack.has(stepId)) return [...path, stepId].join(' -> ');
    if (visited.has(stepId)) return null;

    visited.add(stepId);
    recursionStack.add(stepId);

    const step = steps.find((s) => s.id === stepId);
    if (step?.dependsOn) {
      for (const dep of step.dependsOn) {
        const result = visit(dep, [...path, stepId]);
        if (result) return result;
      }
    }

    recursionStack.delete(stepId);
    return null;
  };

  for (const step of steps) {
    const result = visit(step.id, []);
    if (result) return result;
  }

  return null;
}
