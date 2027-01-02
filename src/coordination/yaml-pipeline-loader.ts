/**
 * YAML Pipeline Loader (Imp-9)
 *
 * Converts declarative YAML files into WorkflowDefinition objects for
 * deterministic, token-free execution through the WorkflowOrchestrator.
 * Supports ${VAR} variable interpolation and schema validation.
 */

import * as fs from 'node:fs/promises';
import { Result, ok, err, DomainName, ALL_DOMAINS } from '../shared/types/index.js';
import { getOwn } from '../shared/utils/safe-record.js';
import { parseBoundedYAML } from '../shared/utils/yaml-content.js';
import type {
  WorkflowDefinition, WorkflowStepDefinition, WorkflowTrigger,
  StepCondition, StepExecutionMode,
} from './workflow-types.js';
import {
  detectCircularDependencies, validateApproval, validateCondition, validateParams,
  validateRetry, validateRollback, validateStringRecord, validateTriggers,
} from './yaml-pipeline-validators.js';
const VALID_EXECUTION_MODES: readonly StepExecutionMode[] = ['sequential', 'parallel'];
const VAR_PATTERN = /\$\{([^}]+)\}/g;

// ============================================================================
// YAML Pipeline Loader
// ============================================================================

export class YamlPipelineLoader {

  /** Parse a YAML string into a WorkflowDefinition with optional variable interpolation. */
  parse(
    yaml: string,
    vars?: Record<string, unknown>,
  ): Result<WorkflowDefinition, Error> {
    try {
      const interpolated = this.interpolateVariables(yaml, vars ?? {});
      // #1772: the same bounded reader as the CLI (size, depth, alias, unsafe-key and tag checks).
      const parsed: unknown = parseBoundedYAML(interpolated);

      return this.validateAndConvert(parsed);
    } catch (error) {
      return err(
        error instanceof Error
          ? new Error(`YAML parse error: ${error.message}`)
          : new Error(`YAML parse error: ${String(error)}`),
      );
    }
  }

  /** Load a WorkflowDefinition from a YAML file on disk. */
  async loadFromFile(
    filePath: string,
    vars?: Record<string, unknown>,
  ): Promise<Result<WorkflowDefinition, Error>> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return this.parse(content, vars);
    } catch (error) {
      return err(
        error instanceof Error
          ? new Error(`Failed to read pipeline file '${filePath}': ${error.message}`)
          : new Error(`Failed to read pipeline file '${filePath}': ${String(error)}`),
      );
    }
  }

  /** Interpolate ${VAR} placeholders. Supports flat and dot-path keys. */
  interpolateVariables(
    yaml: string,
    vars: Record<string, unknown>,
  ): string {
    return yaml.replace(VAR_PATTERN, (_match, varPath: string) => {
      const value = this.resolveVarPath(vars, varPath);
      if (value === undefined) return _match; // leave unresolved
      return String(value);
    });
  }

  /** Validate a raw parsed object against the WorkflowDefinition schema. */
  validateSchema(parsed: unknown): Result<WorkflowDefinition, Error> {
    return this.validateAndConvert(parsed);
  }

  private validateAndConvert(parsed: unknown): Result<WorkflowDefinition, Error> {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return err(new Error('YAML must parse to an object'));
    }

    const raw = parsed as Record<string, unknown>;

    // Required top-level fields
    if (!raw.id || typeof raw.id !== 'string') {
      return err(new Error("Missing or invalid required field 'id' (string)"));
    }
    if (!raw.name || typeof raw.name !== 'string') {
      return err(new Error("Missing or invalid required field 'name' (string)"));
    }
    if (!raw.steps || !Array.isArray(raw.steps) || raw.steps.length === 0) {
      return err(new Error("'steps' must be a non-empty array"));
    }

    // Optional fields with type checks
    const description = typeof raw.description === 'string' ? raw.description : '';
    const version = typeof raw.version === 'string' ? raw.version : '1.0.0';

    let defaultMode: StepExecutionMode | undefined;
    if (raw.defaultMode !== undefined) {
      if (!VALID_EXECUTION_MODES.includes(raw.defaultMode as StepExecutionMode)) {
        return err(new Error(`Invalid defaultMode '${String(raw.defaultMode)}'. Must be one of: ${VALID_EXECUTION_MODES.join(', ')}`));
      }
      defaultMode = raw.defaultMode as StepExecutionMode;
    }

    let timeout: number | undefined;
    if (raw.timeout !== undefined) {
      if (typeof raw.timeout !== 'number' || raw.timeout <= 0) {
        return err(new Error("'timeout' must be a positive number"));
      }
      timeout = raw.timeout;
    }

    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === 'string')
      : undefined;

    // Validate steps
    const stepsResult = this.validateSteps(raw.steps);
    if (!stepsResult.success) return stepsResult;

    // Validate triggers (optional)
    let triggers: WorkflowTrigger[] | undefined;
    if (raw.triggers !== undefined) {
      if (!Array.isArray(raw.triggers)) {
        return err(new Error("'triggers' must be an array"));
      }
      const triggersResult = validateTriggers(raw.triggers);
      if (!triggersResult.success) return triggersResult;
      triggers = triggersResult.value;
    }

    // Check for circular dependencies among steps
    const circularError = detectCircularDependencies(stepsResult.value);
    if (circularError) {
      return err(new Error(`Circular dependency detected: ${circularError}`));
    }

    const definition: WorkflowDefinition = {
      id: raw.id,
      name: raw.name,
      description,
      version,
      steps: stepsResult.value,
      ...(defaultMode !== undefined && { defaultMode }),
      ...(timeout !== undefined && { timeout }),
      ...(tags !== undefined && { tags }),
      ...(triggers !== undefined && { triggers }),
    };

    return ok(definition);
  }

  private validateSteps(
    rawSteps: unknown[],
  ): Result<WorkflowStepDefinition[], Error> {
    const steps: WorkflowStepDefinition[] = [];
    const seenIds = new Set<string>();

    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return err(new Error(`Step at index ${i} must be an object`));
      }

      const s = raw as Record<string, unknown>;

      // Required step fields
      if (!s.id || typeof s.id !== 'string') {
        return err(new Error(`Step at index ${i}: missing or invalid 'id' (string)`));
      }
      if (seenIds.has(s.id)) {
        return err(new Error(`Duplicate step ID: ${s.id}`));
      }
      seenIds.add(s.id);

      if (!s.name || typeof s.name !== 'string') {
        return err(new Error(`Step '${s.id}': missing or invalid 'name' (string)`));
      }
      if (!s.domain || typeof s.domain !== 'string') {
        return err(new Error(`Step '${s.id}': missing or invalid 'domain' (string)`));
      }
      if (!ALL_DOMAINS.includes(s.domain as DomainName)) {
        return err(new Error(
          `Step '${s.id}': invalid domain '${s.domain}'. ` +
          `Must be one of: ${ALL_DOMAINS.join(', ')}`,
        ));
      }
      if (!s.action || typeof s.action !== 'string') {
        return err(new Error(`Step '${s.id}': missing or invalid 'action' (string)`));
      }

      // Optional step fields
      const params = validateParams(s.params, `Step '${s.id}'`);
      if (!params.success) return params;

      const inputMapping = validateStringRecord(s.inputMapping, `Step '${s.id}'.inputMapping`);
      if (inputMapping !== undefined && inputMapping instanceof Error) return err(inputMapping);

      const outputMapping = validateStringRecord(s.outputMapping, `Step '${s.id}'.outputMapping`);
      if (outputMapping !== undefined && outputMapping instanceof Error) return err(outputMapping);

      let dependsOn: string[] | undefined;
      if (s.dependsOn !== undefined) {
        if (!Array.isArray(s.dependsOn) || !s.dependsOn.every((d: unknown) => typeof d === 'string')) {
          return err(new Error(`Step '${s.id}': 'dependsOn' must be an array of strings`));
        }
        // Validate that all dependencies reference known step IDs
        for (const dep of s.dependsOn as string[]) {
          if (!rawSteps.some((rs: unknown) => (rs as Record<string, unknown>).id === dep)) {
            return err(new Error(`Step '${s.id}' depends on unknown step: ${dep}`));
          }
        }
        dependsOn = s.dependsOn as string[];
      }

      let condition: StepCondition | undefined;
      if (s.condition !== undefined) {
        const condResult = validateCondition(s.condition, `Step '${s.id}'.condition`);
        if (!condResult.success) return condResult;
        condition = condResult.value;
      }

      let skipCondition: StepCondition | undefined;
      if (s.skipCondition !== undefined) {
        const condResult = validateCondition(s.skipCondition, `Step '${s.id}'.skipCondition`);
        if (!condResult.success) return condResult;
        skipCondition = condResult.value;
      }

      let timeout: number | undefined;
      if (s.timeout !== undefined) {
        if (typeof s.timeout !== 'number' || s.timeout <= 0) {
          return err(new Error(`Step '${s.id}': 'timeout' must be a positive number`));
        }
        timeout = s.timeout;
      }

      let retry: WorkflowStepDefinition['retry'];
      if (s.retry !== undefined) {
        const retryResult = validateRetry(s.retry, s.id as string);
        if (!retryResult.success) return retryResult;
        retry = retryResult.value;
      }

      let rollback: WorkflowStepDefinition['rollback'];
      if (s.rollback !== undefined) {
        const rollbackResult = validateRollback(s.rollback, s.id as string);
        if (!rollbackResult.success) return rollbackResult;
        rollback = rollbackResult.value;
      }

      const continueOnFailure = typeof s.continueOnFailure === 'boolean'
        ? s.continueOnFailure
        : undefined;

      // Validate approval gate configuration
      let approval: WorkflowStepDefinition['approval'];
      if (s.approval !== undefined) {
        const approvalResult = validateApproval(s.approval, s.id as string);
        if (!approvalResult.success) return approvalResult;
        approval = approvalResult.value;
      }

      const step: WorkflowStepDefinition = {
        id: s.id,
        name: s.name,
        domain: s.domain as DomainName,
        action: s.action,
        ...(params.value !== undefined && { params: params.value }),
        ...(inputMapping !== undefined && { inputMapping: inputMapping as Record<string, string> }),
        ...(outputMapping !== undefined && { outputMapping: outputMapping as Record<string, string> }),
        ...(dependsOn !== undefined && { dependsOn }),
        ...(condition !== undefined && { condition }),
        ...(skipCondition !== undefined && { skipCondition }),
        ...(timeout !== undefined && { timeout }),
        ...(retry !== undefined && { retry }),
        ...(rollback !== undefined && { rollback }),
        ...(continueOnFailure !== undefined && { continueOnFailure }),
        ...(approval !== undefined && { approval }),
      };

      steps.push(step);
    }

    return ok(steps);
  }

  /** Resolve a dot-path variable (e.g. "foo.bar") from a variables map. */
  private resolveVarPath(
    vars: Record<string, unknown>,
    path: string,
  ): unknown {
    // #1136: own properties only, so ${constructor} or ${x.toString} does
    // not expand to an inherited Object.prototype member.
    // Try direct key first (covers flat keys like "coverageGoal")
    if (Object.hasOwn(vars, path)) return vars[path];

    // Try dot-path traversal
    const parts = path.split('.');
    let current: unknown = vars;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = getOwn(current as Record<string, unknown>, part);
    }
    return current;
  }

}
