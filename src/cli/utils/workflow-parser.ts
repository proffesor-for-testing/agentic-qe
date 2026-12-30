/**
 * Agentic QE v3 - Workflow YAML Parser
 *
 * Parses and validates QE pipeline YAML files per ADR-041.
 * Converts YAML definitions to WorkflowDefinition format for the WorkflowOrchestrator.
 */

import * as fs from 'fs';
import { DomainName, ALL_DOMAINS } from '../../shared/types/index.js';
import type { WorkflowDefinition, WorkflowStepDefinition, WorkflowTrigger, ConditionOperator } from '../../coordination/workflow-orchestrator.js';
import { isRecord, parseYAMLContent } from './yaml-content.js';

export { parseYAMLContent };

// ============================================================================
// Pipeline YAML Types (ADR-041 format)
// ============================================================================

/**
 * Pipeline YAML stage definition
 */
export interface PipelineStageYAML {
  /** Stage name */
  name: string;
  /** CLI command to execute (e.g., "aqe test generate") */
  command: string;
  /** Command parameters */
  params?: Record<string, unknown>;
  /** Dependencies on other stages */
  depends_on?: string[];
  /** Condition to execute (YAML format) */
  condition?: {
    path: string;
    operator: string;
    value: unknown;
  };
  /** Timeout in seconds */
  timeout?: number;
  /** Retry configuration */
  retry?: {
    max_attempts?: number;
    backoff_seconds?: number;
  };
  /** Continue on failure */
  continue_on_failure?: boolean;
}

/**
 * Pipeline YAML trigger definition
 */
export interface PipelineTriggerYAML {
  /** Event type */
  event: string;
  /** Branch filters */
  branches?: string[];
  /** Event types for PR triggers */
  types?: string[];
  /** Source domain */
  source_domain?: string;
  /** Condition */
  condition?: {
    path: string;
    operator: string;
    value: unknown;
  };
}

/**
 * Pipeline YAML definition (ADR-041 format)
 */
export interface PipelineYAML {
  /** Pipeline name */
  name: string;
  /** Pipeline description */
  description?: string;
  /** Version */
  version?: string;
  /** Cron schedule */
  schedule?: string;
  /** Pipeline stages */
  stages: PipelineStageYAML[];
  /** Triggers */
  triggers?: PipelineTriggerYAML[];
  /** Tags */
  tags?: string[];
  /** Global timeout in seconds */
  timeout?: number;
}

// ============================================================================
// Validation Types
// ============================================================================

export interface ValidationError {
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
  warnings: ValidationError[];
}

export interface ParseResult {
  success: boolean;
  pipeline?: PipelineYAML;
  workflow?: WorkflowDefinition;
  errors: string[];
}

// ============================================================================
// Command to Domain Mapping
// ============================================================================

/**
 * Maps CLI commands to domain actions
 */
const COMMAND_TO_DOMAIN_ACTION: Record<string, { domain: DomainName; action: string }> = {
  'aqe test generate': { domain: 'test-generation', action: 'generateTests' },
  'aqe test execute': { domain: 'test-execution', action: 'execute' },
  'aqe coverage analyze': { domain: 'coverage-analysis', action: 'analyze' },
  'aqe coverage gaps': { domain: 'coverage-analysis', action: 'detectGaps' },
  'aqe quality gate': { domain: 'quality-assessment', action: 'evaluateGate' },
  'aqe quality assess': { domain: 'quality-assessment', action: 'analyzeQuality' },
  'aqe security scan': { domain: 'security-compliance', action: 'runSASTScan' },
  'aqe security audit': { domain: 'security-compliance', action: 'runAudit' },
  'aqe defect predict': { domain: 'defect-intelligence', action: 'predictDefects' },
  'aqe code index': { domain: 'code-intelligence', action: 'index' },
  'aqe code impact': { domain: 'code-intelligence', action: 'analyzeImpact' },
  'aqe contract validate': { domain: 'contract-testing', action: 'validateContract' },
  'aqe chaos test': { domain: 'chaos-resilience', action: 'runChaosTest' },
  'aqe requirements validate': { domain: 'requirements-validation', action: 'validateRequirements' },
  'aqe visual test': { domain: 'visual-accessibility', action: 'runVisualTest' },
  'aqe accessibility test': { domain: 'visual-accessibility', action: 'runAccessibilityTest' },
  'aqe learn optimize': { domain: 'learning-optimization', action: 'optimizeAllStrategies' },
};

/**
 * Supported cron expression patterns
 */
const CRON_PATTERNS = {
  daily: '0 0 * * *',
  weekly: '0 0 * * 0',
  hourly: '0 * * * *',
  minutely: '* * * * *',
};

/**
 * Dangerous property names that could lead to prototype pollution
 * SEC-002: Guard against prototype pollution in parsed YAML
 */
const DANGEROUS_KEYS = ['__proto__', 'constructor', 'prototype'];

/**
 * Check if a key is safe from prototype pollution
 */
function isSafeKey(key: string): boolean {
  return !DANGEROUS_KEYS.includes(key);
}

// ============================================================================
// Pipeline Parser
// ============================================================================

/**
 * Parse a pipeline YAML file
 */
export function parsePipelineFile(filePath: string): ParseResult {
  const errors: string[] = [];

  // Check file exists
  if (!fs.existsSync(filePath)) {
    return {
      success: false,
      errors: [`File not found: ${filePath}`],
    };
  }

  // Read file
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return {
      success: false,
      errors: [`Failed to read file: ${err}`],
    };
  }

  return parsePipelineContent(content, filePath);
}

/**
 * Parse pipeline YAML content
 */
export function parsePipelineContent(content: string, sourcePath?: string): ParseResult {
  const errors: string[] = [];

  // Parse YAML
  let parsed: Record<string, unknown>;
  try {
    parsed = parseYAMLContent(content);
  } catch (err) {
    return {
      success: false,
      errors: [`Invalid YAML syntax: ${err}`],
    };
  }

  // Validate required fields
  if (!parsed.name || typeof parsed.name !== 'string') {
    errors.push('Pipeline must have a "name" field');
  }

  if (!parsed.stages || !Array.isArray(parsed.stages)) {
    errors.push('Pipeline must have a "stages" array');
  }

  if (parsed.schedule != null && typeof parsed.schedule !== 'string') {
    errors.push('Pipeline "schedule" must be a cron string');
  }

  if (parsed.triggers != null && !(Array.isArray(parsed.triggers) &&
      parsed.triggers.every(trigger => isRecord(trigger) && typeof trigger.event === 'string'))) {
    errors.push('Pipeline "triggers" must be a list of mappings with an "event" name');
  }

  if (errors.length > 0) {
    return { success: false, errors };
  }

  // Convert to PipelineYAML
  const pipeline: PipelineYAML = {
    name: parsed.name as string,
    description: parsed.description as string | undefined,
    version: (parsed.version as string) || '1.0.0',
    schedule: parsed.schedule as string | undefined,
    stages: (parsed.stages as unknown[]).map((stage, index) => {
      const s = (stage ?? {}) as Record<string, unknown>;
      return {
        name: (s.name as string) || `stage-${index}`,
        command: s.command as string,
        params: s.params as Record<string, unknown> | undefined,
        depends_on: s.depends_on as string[] | undefined,
        condition: s.condition as PipelineStageYAML['condition'],
        timeout: s.timeout as number | undefined,
        retry: s.retry as PipelineStageYAML['retry'],
        continue_on_failure: s.continue_on_failure as boolean | undefined,
      };
    }),
    triggers: parsed.triggers as PipelineTriggerYAML[] | undefined,
    tags: parsed.tags as string[] | undefined,
    timeout: parsed.timeout as number | undefined,
  };

  // Validate stages
  for (let i = 0; i < pipeline.stages.length; i++) {
    const stage = pipeline.stages[i];
    if (!stage.command) {
      errors.push(`Stage ${i + 1} (${stage.name}) must have a "command" field`);
    }
    if (stage.depends_on != null && !(Array.isArray(stage.depends_on) &&
        stage.depends_on.every(dep => typeof dep === 'string'))) {
      errors.push(`Stage ${i + 1} (${stage.name}) "depends_on" must be a list of stage names`);
    }
  }

  if (errors.length > 0) {
    return { success: false, pipeline, errors };
  }

  // Convert to WorkflowDefinition
  const workflow = convertToWorkflowDefinition(pipeline, sourcePath);

  return {
    success: true,
    pipeline,
    workflow,
    errors: [],
  };
}

/**
 * Convert PipelineYAML to WorkflowDefinition
 */
export function convertToWorkflowDefinition(
  pipeline: PipelineYAML,
  sourcePath?: string
): WorkflowDefinition {
  const workflowId = `pipeline-${pipeline.name.replace(/\s+/g, '-').toLowerCase()}`;

  const steps: WorkflowStepDefinition[] = pipeline.stages.map((stage, index) => {
    // Map command to domain action
    const domainAction = mapCommandToDomainAction(stage.command);

    // Build input mapping from params
    const inputMapping: Record<string, string> = {};
    if (stage.params) {
      for (const [key, value] of Object.entries(stage.params)) {
        // SEC-002: Guard against prototype pollution
        if (!isSafeKey(key)) continue;
        // For direct values, we'll store them in input context
        inputMapping[key] = `input.${key}`;
      }
    }

    const step: WorkflowStepDefinition = {
      id: `stage-${stage.name.replace(/\s+/g, '-').toLowerCase()}`,
      name: stage.name,
      domain: domainAction.domain,
      action: domainAction.action,
      inputMapping: Object.keys(inputMapping).length > 0 ? inputMapping : undefined,
      dependsOn: stage.depends_on?.map(dep => `stage-${dep.replace(/\s+/g, '-').toLowerCase()}`),
      timeout: stage.timeout ? stage.timeout * 1000 : undefined,
      continueOnFailure: stage.continue_on_failure,
    };

    // Add condition if present
    if (stage.condition) {
      step.condition = {
        path: stage.condition.path,
        operator: stage.condition.operator as ConditionOperator,
        value: stage.condition.value,
      };
    }

    // Add retry if present
    if (stage.retry) {
      step.retry = {
        maxAttempts: stage.retry.max_attempts || 3,
        backoffMs: (stage.retry.backoff_seconds || 1) * 1000,
      };
    }

    return step;
  });

  // Convert triggers
  const triggers: WorkflowTrigger[] | undefined = pipeline.triggers?.map(trigger => {
    const workflowTrigger: WorkflowTrigger = {
      eventType: mapTriggerEventType(trigger),
      sourceDomain: trigger.source_domain as DomainName | undefined,
    };

    if (trigger.condition) {
      workflowTrigger.condition = {
        path: trigger.condition.path,
        operator: trigger.condition.operator as ConditionOperator,
        value: trigger.condition.value,
      };
    }

    return workflowTrigger;
  });

  return {
    id: workflowId,
    name: pipeline.name,
    description: pipeline.description || `Pipeline from ${sourcePath || 'inline YAML'}`,
    version: pipeline.version || '1.0.0',
    steps,
    triggers,
    tags: pipeline.tags,
    timeout: pipeline.timeout ? pipeline.timeout * 1000 : undefined,
  };
}

/**
 * Map CLI command to domain and action
 */
function mapCommandToDomainAction(command: string): { domain: DomainName; action: string } {
  // Normalize command (remove extra whitespace)
  const normalized = command.trim().replace(/\s+/g, ' ').toLowerCase();

  // Try exact match first
  for (const [cmdPattern, domainAction] of Object.entries(COMMAND_TO_DOMAIN_ACTION)) {
    if (normalized.startsWith(cmdPattern.toLowerCase())) {
      return domainAction;
    }
  }

  // Try partial matching
  if (normalized.includes('test') && normalized.includes('generate')) {
    return { domain: 'test-generation', action: 'generateTests' };
  }
  if (normalized.includes('test') && (normalized.includes('execute') || normalized.includes('run'))) {
    return { domain: 'test-execution', action: 'execute' };
  }
  if (normalized.includes('coverage')) {
    return { domain: 'coverage-analysis', action: 'analyze' };
  }
  if (normalized.includes('quality') || normalized.includes('gate')) {
    return { domain: 'quality-assessment', action: 'evaluateGate' };
  }
  if (normalized.includes('security') || normalized.includes('scan')) {
    return { domain: 'security-compliance', action: 'runSASTScan' };
  }
  if (normalized.includes('defect') || normalized.includes('predict')) {
    return { domain: 'defect-intelligence', action: 'predictDefects' };
  }

  // Default to learning-optimization domain
  return { domain: 'learning-optimization', action: 'runLearningCycle' };
}

/**
 * Map trigger to event type string
 */
function mapTriggerEventType(trigger: PipelineTriggerYAML): string {
  const event = trigger.event.toLowerCase();

  // Map common CI/CD events to domain events
  if (event === 'push') {
    return 'code-intelligence.CodePushed';
  }
  if (event === 'pull_request' || event === 'pr') {
    return 'code-intelligence.PullRequestOpened';
  }
  if (event === 'schedule') {
    return 'workflow.ScheduleTrigger';
  }
  if (event === 'quality_gate') {
    return 'quality-assessment.QualityGateEvaluated';
  }
  if (event === 'test_complete') {
    return 'test-execution.TestRunCompleted';
  }

  // Default: use as-is
  return event;
}

// ============================================================================
// Validation
// ============================================================================

/**
 * Validate a pipeline YAML structure
 */
export function validatePipeline(pipeline: PipelineYAML): ValidationResult {
  const errors: ValidationError[] = [];
  const warnings: ValidationError[] = [];

  // Validate name
  if (!pipeline.name) {
    errors.push({
      path: 'name',
      message: 'Pipeline name is required',
      severity: 'error',
    });
  }

  // Validate stages
  if (!pipeline.stages || pipeline.stages.length === 0) {
    errors.push({
      path: 'stages',
      message: 'Pipeline must have at least one stage',
      severity: 'error',
    });
  } else {
    const stageNames = new Set<string>();

    for (let i = 0; i < pipeline.stages.length; i++) {
      const stage = pipeline.stages[i];
      const stagePath = `stages[${i}]`;

      // Check for duplicate stage names
      if (stageNames.has(stage.name)) {
        errors.push({
          path: `${stagePath}.name`,
          message: `Duplicate stage name: ${stage.name}`,
          severity: 'error',
        });
      }
      stageNames.add(stage.name);

      // Validate command
      if (!stage.command) {
        errors.push({
          path: `${stagePath}.command`,
          message: 'Stage must have a command',
          severity: 'error',
        });
      } else {
        // Warn if command is not recognized
        const domainAction = mapCommandToDomainAction(stage.command);
        if (domainAction.domain === 'learning-optimization' && !stage.command.toLowerCase().includes('learn')) {
          warnings.push({
            path: `${stagePath}.command`,
            message: `Command "${stage.command}" not recognized, will default to learning-optimization domain`,
            severity: 'warning',
          });
        }
      }

      // Validate dependencies
      if (stage.depends_on) {
        for (const dep of stage.depends_on) {
          if (!pipeline.stages.some(s => s.name === dep)) {
            errors.push({
              path: `${stagePath}.depends_on`,
              message: `Unknown dependency: ${dep}`,
              severity: 'error',
            });
          }
        }
      }

      // Validate timeout
      if (stage.timeout != null && stage.timeout <= 0) {
        errors.push({
          path: `${stagePath}.timeout`,
          message: 'Timeout must be a positive number',
          severity: 'error',
        });
      }

      // Validate retry
      if (stage.retry) {
        if (stage.retry.max_attempts != null && stage.retry.max_attempts < 1) {
          errors.push({
            path: `${stagePath}.retry.max_attempts`,
            message: 'max_attempts must be at least 1',
            severity: 'error',
          });
        }
      }
    }

    // Check for circular dependencies
    const circular = detectCircularDependencies(pipeline.stages);
    if (circular) {
      errors.push({
        path: 'stages',
        message: `Circular dependency detected: ${circular}`,
        severity: 'error',
      });
    }
  }

  // Validate schedule
  if (pipeline.schedule) {
    if (!isValidCronExpression(pipeline.schedule)) {
      errors.push({
        path: 'schedule',
        message: `Invalid cron expression: ${pipeline.schedule}`,
        severity: 'error',
      });
    }
  }

  // Validate triggers
  if (pipeline.triggers) {
    for (let i = 0; i < pipeline.triggers.length; i++) {
      const trigger = pipeline.triggers[i];
      const triggerPath = `triggers[${i}]`;

      if (!trigger.event) {
        errors.push({
          path: `${triggerPath}.event`,
          message: 'Trigger must have an event type',
          severity: 'error',
        });
      }

      // Validate source_domain if present
      if (trigger.source_domain && !ALL_DOMAINS.includes(trigger.source_domain as DomainName)) {
        warnings.push({
          path: `${triggerPath}.source_domain`,
          message: `Unknown domain: ${trigger.source_domain}`,
          severity: 'warning',
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Detect circular dependencies in stages
 */
function detectCircularDependencies(stages: PipelineStageYAML[]): string | null {
  const visited = new Set<string>();
  const recursionStack = new Set<string>();

  const visit = (stageName: string, path: string[]): string | null => {
    if (recursionStack.has(stageName)) {
      return [...path, stageName].join(' -> ');
    }

    if (visited.has(stageName)) {
      return null;
    }

    visited.add(stageName);
    recursionStack.add(stageName);

    const stage = stages.find(s => s.name === stageName);
    if (stage?.depends_on) {
      for (const dep of stage.depends_on) {
        const result = visit(dep, [...path, stageName]);
        if (result) return result;
      }
    }

    recursionStack.delete(stageName);
    return null;
  };

  for (const stage of stages) {
    const result = visit(stage.name, []);
    if (result) return result;
  }

  return null;
}

/**
 * Validate cron expression (basic validation)
 */
export function isValidCronExpression(expression: string): boolean {
  return parseCronFields(expression) !== undefined;
}

type CronFields = [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];

interface ParsedCron {
  fields: CronFields;
  wildcardDay: boolean;
}

/** Parse the existing numeric five-field grammar and its four named aliases. */
function parseCronFields(expression: string): ParsedCron | undefined {
  const normalized = Object.hasOwn(CRON_PATTERNS, expression)
    ? CRON_PATTERNS[expression as keyof typeof CRON_PATTERNS]
    : expression;
  const parts = normalized.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const syntax = [
    /^(\*|[0-5]?\d)(-[0-5]?\d)?(\/\d+)?$/,
    /^(\*|1?\d|2[0-3])(-\d+)?(\/\d+)?$/,
    /^(\*|[1-9]|[12]\d|3[01])(-\d+)?(\/\d+)?$/,
    /^(\*|[1-9]|1[0-2])(-\d+)?(\/\d+)?$/,
    /^(\*|[0-7])(-[0-7])?(\/\d+)?$/,
  ];
  const fields: Set<number>[] = [];

  for (let index = 0; index < parts.length; index++) {
    const [minimum, maximum] = bounds[index];
    const values = new Set<number>();
    for (const item of parts[index].split(',')) {
      if (!syntax[index].test(item)) return undefined;
      const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
      if (!match || (match[1] === '*' && match[2] !== undefined)) return undefined;
      const start = match[1] === '*' ? minimum : Number(match[1]);
      const end = match[2] !== undefined ? Number(match[2])
        : match[1] === '*' || match[3] !== undefined ? maximum : start;
      const step = match[3] === undefined ? 1 : Number(match[3]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          !Number.isSafeInteger(step) || step <= 0 ||
          start < minimum || end > maximum || start > end) return undefined;
      for (let value = start; value <= end; value += step) {
        values.add(index === 4 && value === 7 ? 0 : value);
      }
    }
    fields.push(values);
  }
  // Cronie records DOM_STAR/DOW_STAR from the first character, before parsing lists.
  return { fields: fields as CronFields, wildcardDay: parts[2].startsWith('*') || parts[4].startsWith('*') };
}

/**
 * Parse cron expression to human-readable string
 */
export function describeCronSchedule(expression: string): string {
  // Check aliases
  const aliases: Record<string, string> = {
    '@daily': 'Daily at midnight',
    '@weekly': 'Weekly on Sunday at midnight',
    '@hourly': 'Every hour',
    '@minutely': 'Every minute',
  };

  if (aliases[expression]) {
    return aliases[expression];
  }

  // Handle numeric patterns
  if (Object.keys(CRON_PATTERNS).includes(expression)) {
    const aliasMap: Record<string, string> = {
      daily: 'Daily at midnight',
      weekly: 'Weekly on Sunday at midnight',
      hourly: 'Every hour',
      minutely: 'Every minute',
    };
    return aliasMap[expression] || expression;
  }

  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    return expression;
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

  // Common patterns
  if (minute === '0' && hour === '0' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return 'Daily at midnight';
  }
  if (minute === '0' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `Daily at ${hour}:00`;
  }
  if (minute !== '*' && hour !== '*' && dayOfMonth === '*' && month === '*') {
    return `Daily at ${hour}:${minute.padStart(2, '0')}`;
  }
  if (hour === '*' && minute === '0') {
    return 'Every hour';
  }
  if (minute !== '*' && hour === '*') {
    return `Every hour at minute ${minute}`;
  }

  return expression; // Return as-is for complex expressions
}

// ============================================================================
// Schedule Storage Types
// ============================================================================

export interface ScheduledWorkflow {
  id: string;
  workflowId: string;
  pipelinePath: string;
  schedule: string;
  scheduleDescription: string;
  nextRun?: Date;
  lastRun?: Date;
  enabled: boolean;
  createdAt: Date;
}

/**
 * Calculate next run time from cron expression
 */
export function calculateNextRun(cronExpression: string, fromDate: Date = new Date()): Date {
  const parsed = parseCronFields(cronExpression);
  if (!parsed) throw new Error(`Invalid cron expression: ${cronExpression}`);
  if (!Number.isFinite(fromDate.getTime())) throw new Error('Invalid schedule start date');
  const [minutes, hours, days, months, weekdays] = parsed.fields;
  // Preserve the existing host-local timezone. Advance elapsed minutes to
  // skip absent DST times and inspect both occurrences of repeated times.
  let candidate = new Date(Math.floor(fromDate.getTime() / 60000) * 60000 + 60000);
  const deadline = new Date(fromDate);
  deadline.setFullYear(fromDate.getFullYear() + 400);
  // A complete Gregorian cycle contains 146097 days and repeats weekdays.
  // Near the Date maximum a full cycle is not representable: clamp the
  // search to that finite boundary and report the limitation on exhaustion.
  const deadlineMs = Number.isFinite(deadline.getTime())
    ? deadline.getTime() : 8_640_000_000_000_000;

  while (Number.isFinite(candidate.getTime()) && candidate.getTime() <= deadlineMs) {
    const dayMatches = days.has(candidate.getDate());
    const weekdayMatches = weekdays.has(candidate.getDay());
    const calendarMatches = months.has(candidate.getMonth() + 1) &&
      (parsed.wildcardDay ? dayMatches && weekdayMatches : dayMatches || weekdayMatches);
    if (!calendarMatches) {
      // Skip a nonmatching local calendar day instead of scanning its minutes.
      candidate.setHours(24, 0, 0, 0);
      continue;
    }
    if (hours.has(candidate.getHours()) && minutes.has(candidate.getMinutes())) return candidate;
    candidate = new Date(candidate.getTime() + 60000);
  }
  // An impossible date such as February 31 must not spin indefinitely or
  // silently become a daily schedule. Leap-day/weekday intersections may
  // exceed a leap-day-only horizon, so search one complete Gregorian cycle.
  throw new Error(`No matching cron date within a 400-year Gregorian cycle and the supported Date range: ${cronExpression}`);
}
