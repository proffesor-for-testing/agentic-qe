/**
 * Agentic QE v3 - Workflow Orchestrator
 * Coordinates complete QE workflows across all 12 domains
 *
 * Module structure (extracted for maintainability):
 * - workflow-types.ts: All types, interfaces, events, config
 * - workflow-builtin.ts: Built-in workflow definitions
 * - workflow-orchestrator.ts: WorkflowOrchestrator class (this file, facade)
 */

import { v4 as uuidv4 } from 'uuid';
import {
  Result,
  ok,
  err,
  DomainName,
  ALL_DOMAINS,
  DomainEvent,
} from '../shared/types/index.js';
import {
  EventBus,
  MemoryBackend,
  AgentCoordinator,
  Subscription,
} from '../kernel/interfaces.js';
import { createEvent } from '../shared/events/domain-events.js';
import { toError, toErrorMessage } from '../shared/error-utils.js';
import type { BehaviorNode } from './behavior-tree/nodes.js';

// Re-export all types for backward compatibility
export type {
  StepExecutionMode,
  StepStatus,
  WorkflowStatus,
  ConditionOperator,
  StepCondition,
  WorkflowStepDefinition,
  WorkflowDefinition,
  WorkflowTrigger,
  StepExecutionResult,
  ParallelCompositionReceipt,
  WorkflowContext,
  WorkflowExecutionStatus,
  WorkflowListItem,
  WorkflowStartedPayload,
  WorkflowCompletedPayload,
  WorkflowFailedPayload,
  StepEventPayload,
  StepAwaitingApprovalPayload,
  IWorkflowOrchestrator,
  DomainAction,
  DomainActionRegistry,
  WorkflowOrchestratorConfig,
} from './workflow-types.js';

export {
  WorkflowEvents,
  DEFAULT_WORKFLOW_CONFIG,
} from './workflow-types.js';

// Import types we use internally
import type {
  WorkflowDefinition,
  WorkflowStepDefinition,
  WorkflowContext,
  WorkflowExecutionStatus,
  WorkflowListItem,
  StepExecutionResult,
  ParallelCompositionReceipt,
  StepCondition,
  IWorkflowOrchestrator,
  DomainAction,
  DomainActionRegistry,
  WorkflowOrchestratorConfig,
  WorkflowStartedPayload,
  WorkflowCompletedPayload,
  WorkflowFailedPayload,
  StepEventPayload,
  StepAwaitingApprovalPayload,
} from './workflow-types.js';

import { WorkflowEvents, DEFAULT_WORKFLOW_CONFIG } from './workflow-types.js';
import {
  hashWorkflowValue, parallelOutputConflicts, parallelUndeclaredReads, parallelWritePaths,
} from './workflow-composition.js';

// Import deterministic actions
import { findDeterministicAction } from './deterministic-actions.js';

// Import built-in workflows
import { getBuiltInWorkflows, BUILTIN_WORKFLOW_IDS } from './workflow-builtin.js';

// ============================================================================
// Workflow Orchestrator Implementation
// ============================================================================

export class WorkflowOrchestrator implements IWorkflowOrchestrator {
  private readonly config: WorkflowOrchestratorConfig;
  private readonly workflows: Map<string, WorkflowDefinition> = new Map();
  private readonly executions: Map<string, WorkflowExecutionStatus> = new Map();
  private readonly actionRegistry: DomainActionRegistry = {};
  private readonly eventSubscriptions: Subscription[] = [];
  /** Pending approval gates: Map<`${executionId}:${stepId}`, gate> */
  private readonly approvalGates: Map<string, {
    resolve: (result: { approved: boolean; reason?: string }) => void;
  }> = new Map();

  private initialized = false;

  constructor(
    private readonly eventBus: EventBus,
    private readonly memory: MemoryBackend,
    private readonly agentCoordinator: AgentCoordinator,
    config: Partial<WorkflowOrchestratorConfig> = {}
  ) {
    this.config = { ...DEFAULT_WORKFLOW_CONFIG, ...config };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    this.registerBuiltInWorkflows();

    if (this.config.enableEventTriggers) {
      this.setupEventTriggers();
    }

    await this.loadPersistedWorkflows();
    this.initialized = true;
  }

  async dispose(): Promise<void> {
    for (const execution of this.executions.values()) {
      if (execution.status === 'running') {
        await this.cancelWorkflow(execution.executionId);
      }
    }

    for (const subscription of this.eventSubscriptions) {
      subscription.unsubscribe();
    }

    await this.persistWorkflows();
    this.initialized = false;
  }

  registerWorkflow(definition: WorkflowDefinition): Result<void, Error> {
    try {
      const validationResult = this.validateWorkflowDefinition(definition);
      if (!validationResult.success) return validationResult;

      this.workflows.set(definition.id, definition);

      if (this.config.enableEventTriggers && definition.triggers) {
        this.registerWorkflowTriggers(definition);
      }

      return ok(undefined);
    } catch (error) {
      return err(toError(error));
    }
  }

  unregisterWorkflow(workflowId: string): Result<void, Error> {
    if (!this.workflows.has(workflowId)) {
      return err(new Error(`Workflow not found: ${workflowId}`));
    }

    const activeExecutions = Array.from(this.executions.values()).filter(
      (e) => e.workflowId === workflowId && e.status === 'running'
    );

    if (activeExecutions.length > 0) {
      return err(new Error(`Cannot unregister workflow with ${activeExecutions.length} active execution(s)`));
    }

    this.workflows.delete(workflowId);
    return ok(undefined);
  }

  async executeWorkflow(
    workflowId: string,
    input: Record<string, unknown> = {},
    correlationId?: string
  ): Promise<Result<string, Error>> {
    const workflow = this.workflows.get(workflowId);
    if (!workflow) return err(new Error(`Workflow not found: ${workflowId}`));

    const activeCount = Array.from(this.executions.values()).filter(
      (e) => e.status === 'running'
    ).length;

    if (activeCount >= this.config.maxConcurrentWorkflows) {
      return err(new Error(`Maximum concurrent workflows (${this.config.maxConcurrentWorkflows}) reached`));
    }

    const executionId = uuidv4();
    const startedAt = new Date();

    const context: WorkflowContext = {
      input,
      results: {},
      metadata: { executionId, workflowId, correlationId: correlationId || executionId, startedAt },
    };

    const execution: WorkflowExecutionStatus = {
      executionId, workflowId, workflowName: workflow.name,
      status: 'running', startedAt, progress: 0,
      currentSteps: [], completedSteps: [], failedSteps: [], skippedSteps: [],
      context, stepResults: new Map(), parallelCompositionReceipts: [],
    };

    this.executions.set(executionId, execution);
    await this.publishWorkflowStarted(execution, workflow);

    this.runWorkflow(workflow, execution).catch(async (error) => {
      execution.status = 'failed';
      execution.error = toErrorMessage(error);
      execution.completedAt = new Date();
      execution.duration = execution.completedAt.getTime() - startedAt.getTime();
      await this.publishWorkflowFailed(execution, 'unknown', String(error));
    });

    return ok(executionId);
  }

  getWorkflowStatus(executionId: string): WorkflowExecutionStatus | undefined {
    return this.executions.get(executionId);
  }

  async cancelWorkflow(executionId: string): Promise<Result<void, Error>> {
    const execution = this.executions.get(executionId);
    if (!execution) return err(new Error(`Execution not found: ${executionId}`));

    if (execution.status !== 'running' && execution.status !== 'paused') {
      return err(new Error(`Cannot cancel workflow in status: ${execution.status}`));
    }

    execution.status = 'cancelled';
    execution.completedAt = new Date();
    execution.duration = execution.completedAt.getTime() - execution.startedAt.getTime();

    this.closeApprovalGates(executionId, 'Workflow cancelled');

    await this.publishEvent(WorkflowEvents.WorkflowCancelled, {
      executionId, workflowId: execution.workflowId, workflowName: execution.workflowName,
    }, execution.context.metadata.correlationId);

    return ok(undefined);
  }

  async pauseWorkflow(executionId: string): Promise<Result<void, Error>> {
    const execution = this.executions.get(executionId);
    if (!execution) return err(new Error(`Execution not found: ${executionId}`));
    if (execution.status !== 'running') return err(new Error(`Cannot pause workflow in status: ${execution.status}`));

    execution.status = 'paused';
    return ok(undefined);
  }

  async resumeWorkflow(executionId: string): Promise<Result<void, Error>> {
    const execution = this.executions.get(executionId);
    if (!execution) return err(new Error(`Execution not found: ${executionId}`));
    if (execution.status !== 'paused') return err(new Error(`Cannot resume workflow in status: ${execution.status}`));

    const workflow = this.workflows.get(execution.workflowId);
    if (!workflow) return err(new Error(`Workflow definition not found: ${execution.workflowId}`));

    execution.status = 'running';

    this.runWorkflow(workflow, execution).catch(async (error) => {
      execution.status = 'failed';
      execution.error = toErrorMessage(error);
    });

    return ok(undefined);
  }

  listWorkflows(): WorkflowListItem[] {
    return Array.from(this.workflows.values()).map((w) => ({
      id: w.id, name: w.name, description: w.description, version: w.version,
      stepCount: w.steps.length, tags: w.tags,
      triggers: w.triggers?.map((t) => t.eventType),
    }));
  }

  getActiveExecutions(): WorkflowExecutionStatus[] {
    return Array.from(this.executions.values()).filter(
      (e) => e.status === 'running' || e.status === 'paused'
    );
  }

  getWorkflow(workflowId: string): WorkflowDefinition | undefined {
    return this.workflows.get(workflowId);
  }

  // ============================================================================
  // Approval Gate Methods
  // ============================================================================

  /**
   * Approve a step that is awaiting approval. Returns true if the step
   * was found and approved, false otherwise.
   */
  approveStep(executionId: string, stepId: string): boolean {
    const key = `${executionId}:${stepId}`;
    const gate = this.approvalGates.get(key);
    if (!gate) return false;

    gate.resolve({ approved: true });
    this.approvalGates.delete(key);
    return true;
  }

  /**
   * Reject a step that is awaiting approval. Returns true if the step
   * was found and rejected, false otherwise.
   */
  rejectStep(executionId: string, stepId: string, reason?: string): boolean {
    const key = `${executionId}:${stepId}`;
    const gate = this.approvalGates.get(key);
    if (!gate) return false;

    gate.resolve({ approved: false, reason });
    this.approvalGates.delete(key);
    return true;
  }

  // ============================================================================
  // Public Utility Methods
  // ============================================================================

  isActionRegistered(domain: DomainName, action: string): boolean {
    return this.lookupAction(domain, action) !== undefined;
  }

  /**
   * #1157: a registered action by domain and action name. Both names come from
   * pipeline YAML, so only own registry entries count: `toString` or
   * `constructor` is an unregistered action, not an Object.prototype member.
   */
  private lookupAction(domain: string, action: string): DomainAction | undefined {
    const actions = Object.hasOwn(this.actionRegistry, domain)
      ? this.actionRegistry[domain as DomainName]
      : undefined;
    return actions && Object.hasOwn(actions, action) ? actions[action] : undefined;
  }

  getRegisteredActions(domain: DomainName): string[] {
    return Object.keys(this.actionRegistry[domain] || {});
  }

  getDomainsWithActions(): DomainName[] {
    return Object.keys(this.actionRegistry) as DomainName[];
  }

  async spawnWorkflowAgent(workflowId: string, stepId: string, domain: DomainName): Promise<Result<string, Error>> {
    if (!this.agentCoordinator.canSpawn()) return err(new Error('Agent limit reached'));

    return this.agentCoordinator.spawn({
      name: `workflow-agent-${workflowId.slice(0, 8)}-${stepId}`,
      domain, type: 'coordinator',
      capabilities: ['workflow-execution', stepId],
      config: { workflowId, stepId },
    });
  }

  async stopWorkflowAgent(agentId: string): Promise<Result<void, Error>> {
    return this.agentCoordinator.stop(agentId);
  }

  getAvailableAgentCapacity(): number {
    return this.agentCoordinator.canSpawn()
      ? this.config.maxConcurrentWorkflows - this.getActiveExecutions().length
      : 0;
  }

  registerAction(domain: DomainName, action: string, handler: DomainAction): void {
    const dangerousKeys = ['__proto__', 'constructor', 'prototype'];
    if (dangerousKeys.includes(domain) || dangerousKeys.includes(action)) {
      throw new Error('Invalid domain or action name: contains dangerous prototype key');
    }

    if (!this.actionRegistry[domain]) this.actionRegistry[domain] = {};
    this.actionRegistry[domain][action] = handler;
  }

  // ============================================================================
  // Behavior Tree Execution
  // ============================================================================

  /**
   * Execute a workflow from a behavior tree instead of a WorkflowDefinition.
   *
   * This provides an alternative execution strategy that uses composable
   * behavior tree nodes for orchestration. The existing workflow execution
   * path remains unchanged.
   *
   * @param tree - Root node of the behavior tree to execute
   * @returns ExecutionResult with status and timing information
   */
  async executeFromBehaviorTree(
    tree: BehaviorNode
  ): Promise<BehaviorTreeExecutionResult> {
    const startedAt = new Date();

    try {
      const status = await tree.tick();

      const completedAt = new Date();
      const duration = completedAt.getTime() - startedAt.getTime();

      return {
        status: status === 'SUCCESS' ? 'completed' : status === 'RUNNING' ? 'running' : 'failed',
        startedAt,
        completedAt,
        duration,
        treeStatus: status,
        treeName: tree.name,
      };
    } catch (error) {
      const completedAt = new Date();
      const duration = completedAt.getTime() - startedAt.getTime();

      return {
        status: 'failed',
        startedAt,
        completedAt,
        duration,
        treeStatus: 'FAILURE',
        treeName: tree.name,
        error: toErrorMessage(error),
      };
    }
  }

  // ============================================================================
  // Private Methods - Workflow Execution
  // ============================================================================

  private async runWorkflow(workflow: WorkflowDefinition, execution: WorkflowExecutionStatus): Promise<void> {
    const timeout = workflow.timeout || this.config.defaultWorkflowTimeout;
    let workflowTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      workflowTimer = setTimeout(() => reject(new Error(`Workflow timeout after ${timeout}ms`)), timeout);
    });

    try {
      await Promise.race([this.executeSteps(workflow, execution), timeoutPromise]);

      if (execution.status === 'running') {
        execution.status = 'completed';
        execution.completedAt = new Date();
        execution.duration = execution.completedAt.getTime() - execution.startedAt.getTime();
        execution.progress = 100;
        await this.publishWorkflowCompleted(execution);
      }
    } catch (error) {
      if (execution.status === 'running') {
        execution.status = 'failed';
        execution.error = toErrorMessage(error);
        this.closeApprovalGates(execution.executionId, 'Workflow failed');
        execution.completedAt = new Date();
        execution.duration = execution.completedAt.getTime() - execution.startedAt.getTime();
        const failedStep = execution.currentSteps[0] || 'unknown';
        execution.currentSteps = [];
        await this.publishWorkflowFailed(execution, failedStep, toErrorMessage(error));
      }
    } finally {
      if (workflowTimer) clearTimeout(workflowTimer);
    }

    if (this.config.persistExecutions) await this.persistExecution(execution);
  }

  private async executeSteps(workflow: WorkflowDefinition, execution: WorkflowExecutionStatus): Promise<void> {
    const steps = workflow.steps;
    const completedSteps = new Set(execution.completedSteps);
    const skippedSteps = new Set(execution.skippedSteps);
    const failedSteps = new Set(execution.failedSteps);

    const pendingSteps = steps.filter(
      (s) => !completedSteps.has(s.id) && !skippedSteps.has(s.id) && !failedSteps.has(s.id)
    );

    while (pendingSteps.length > 0 && execution.status === 'running') {
      const readySteps = pendingSteps.filter((step) => {
        const deps = step.dependsOn || [];
        return deps.every((depId) => completedSteps.has(depId) || skippedSteps.has(depId));
      });

      if (readySteps.length === 0) break;

      const parallelSteps = readySteps.filter((s) => !s.dependsOn?.length);
      const sequentialSteps = readySteps.filter((s) => s.dependsOn?.length);

      // A lone root has no concurrent siblings and needs no clone/barrier.
      if (parallelSteps.length === 1) sequentialSteps.unshift(parallelSteps[0]);

      if (parallelSteps.length > 1) {
        execution.currentSteps = parallelSteps.map((s) => s.id);
        const receipt: ParallelCompositionReceipt = {
          version: 1, workflowId: workflow.id,
          workflowRevision: `${workflow.version}:${hashWorkflowValue(workflow)}`,
          executionId: execution.executionId,
          groupId: parallelSteps.map(step => step.id).join('|'),
          steps: [], conflicts: [], strategy: 'rejected', disposition: 'invalid',
        };
        execution.parallelCompositionReceipts ??= [];
        execution.parallelCompositionReceipts.push(receipt);

        try {
          receipt.steps = parallelSteps.map(step => ({
            stepId: step.id, disposition: 'not_started',
            writes: parallelWritePaths(step).map(write => write.path),
          }));
          receipt.conflicts = parallelOutputConflicts(parallelSteps);
        } catch (error) {
          throw new Error(`parallel_output_invalid_path: ${toErrorMessage(error)}`);
        }
        if (receipt.conflicts.length > 0) {
          receipt.disposition = 'conflict';
          throw new Error(`parallel_output_conflict: ${receipt.conflicts.map(c =>
            `${c.stepA}.${c.pathA} ↔ ${c.stepB}.${c.pathB}`,
          ).join(', ')}`);
        }
        const undeclaredReads = parallelUndeclaredReads(parallelSteps);
        if (undeclaredReads.length > 0) {
          throw new Error(`parallel_dependency_error: ${undeclaredReads.map(read =>
            `${read.stepId} reads ${read.sourcePath} from concurrent step ${read.otherStepId}`,
          ).join(', ')}`);
        }

        // Every action observes the same pre-group state. Its own mutations to
        // the supplied context cannot leak into a sibling's input or the
        // shared workflow context.
        let groupContext: WorkflowContext;
        let contexts: WorkflowContext[];
        let baseResultsHash: string;
        try {
          groupContext = structuredClone(execution.context);
          baseResultsHash = hashWorkflowValue(groupContext.results);
          contexts = parallelSteps.map(() => structuredClone(groupContext));
        } catch (error) {
          throw new Error(`parallel_context_uncloneable: ${toErrorMessage(error)}`);
        }
        const results = await Promise.allSettled(parallelSteps.map((step, index) =>
          this.executeStep(step, execution, workflow, contexts[index], true),
        ));

        let hardFailure: string | undefined;

        for (let i = 0; i < parallelSteps.length; i++) {
          const step = parallelSteps[i];
          const result = results[i];

          if (result.status === 'fulfilled') {
            const stepResult = result.value;
            execution.stepResults.set(step.id, stepResult);
            if (stepResult.status === 'completed') {
              completedSteps.add(step.id); execution.completedSteps.push(step.id);
              receipt.steps[i].disposition = 'succeeded';
              try { receipt.steps[i].outputHash = hashWorkflowValue(stepResult.output); }
              catch (error) { throw new Error(`parallel_output_unhashable: ${toErrorMessage(error)}`); }
            }
            else if (stepResult.status === 'skipped') {
              skippedSteps.add(step.id); execution.skippedSteps.push(step.id);
              receipt.steps[i].disposition = 'skipped';
            }
            else if (stepResult.status === 'failed') {
              failedSteps.add(step.id); execution.failedSteps.push(step.id);
              receipt.steps[i].disposition = 'failed';
              if (!step.continueOnFailure) hardFailure ??= stepResult.error ?? 'Unknown error';
            }
          } else {
            failedSteps.add(step.id); execution.failedSteps.push(step.id);
            receipt.steps[i].disposition = 'failed';
            if (!step.continueOnFailure) hardFailure ??= toErrorMessage(result.reason);
          }

          const pendingIndex = pendingSteps.indexOf(step);
          if (pendingIndex !== -1) pendingSteps.splice(pendingIndex, 1);
        }

        if (execution.status !== 'running' || hardFailure !== undefined) {
          receipt.disposition = 'partial';
          if (hardFailure !== undefined) throw new Error(hardFailure);
          if (execution.status !== 'running') return;
        } else {
          try {
            const stagedContext: WorkflowContext = {
              ...groupContext, results: structuredClone(groupContext.results),
            };
            for (let i = 0; i < parallelSteps.length; i++) {
              const result = results[i];
              if (result.status === 'fulfilled' && result.value.status === 'completed') {
                this.mapStepOutput(parallelSteps[i], result.value.output, stagedContext);
              }
            }
            const combinedStateHash = hashWorkflowValue(stagedContext.results);
            if (execution.status !== 'running') {
              receipt.disposition = 'partial';
              return;
            }
            if (hashWorkflowValue(execution.context.results) !== baseResultsHash) {
              throw new Error('parallel_context_changed: shared results changed before composition');
            }
            execution.context.results = stagedContext.results;
            receipt.combinedStateHash = combinedStateHash;
            receipt.strategy = 'disjoint';
            receipt.disposition = 'composed';
          } catch (error) {
            receipt.disposition = 'invalid';
            throw new Error(`parallel_output_invalid: ${toErrorMessage(error)}`);
          }
        }
      }

      for (const step of sequentialSteps) {
        if (execution.status !== 'running') break;
        execution.currentSteps = [step.id];

        const stepResult = await this.executeStep(step, execution, workflow);

        if (stepResult.status === 'completed') { completedSteps.add(step.id); execution.completedSteps.push(step.id); }
        else if (stepResult.status === 'skipped') { skippedSteps.add(step.id); execution.skippedSteps.push(step.id); }
        else if (stepResult.status === 'failed') {
          failedSteps.add(step.id); execution.failedSteps.push(step.id);
          if (!step.continueOnFailure) { execution.status = 'failed'; execution.error = stepResult.error; return; }
        }

        const pendingIndex = pendingSteps.indexOf(step);
        if (pendingIndex !== -1) pendingSteps.splice(pendingIndex, 1);
      }

      const totalSteps = steps.length;
      const processedSteps = completedSteps.size + skippedSteps.size + failedSteps.size;
      execution.progress = Math.round((processedSteps / totalSteps) * 100);
    }

    execution.currentSteps = [];
  }

  private async executeStep(
    step: WorkflowStepDefinition, execution: WorkflowExecutionStatus, _workflow: WorkflowDefinition,
    context: WorkflowContext = execution.context, deferOutput = false,
  ): Promise<StepExecutionResult> {
    const startedAt = new Date();
    const result: StepExecutionResult = { stepId: step.id, status: 'pending', startedAt };

    try {
      const conditionContext = this.stepConditionContext(step, context);
      if (step.skipCondition && this.evaluateCondition(step.skipCondition, conditionContext)) {
        result.status = 'skipped'; result.completedAt = new Date(); result.duration = result.completedAt.getTime() - startedAt.getTime();
        if (!deferOutput) execution.stepResults.set(step.id, result);
        await this.publishStepSkipped(execution, step);
        return result;
      }

      if (step.condition && !this.evaluateCondition(step.condition, conditionContext)) {
        result.status = 'skipped'; result.completedAt = new Date(); result.duration = result.completedAt.getTime() - startedAt.getTime();
        if (!deferOutput) execution.stepResults.set(step.id, result);
        await this.publishStepSkipped(execution, step);
        return result;
      }

      result.status = 'running';
      await this.publishStepStarted(execution, step);

      const input = this.buildStepInput(step, context);

      // Approval must precede the action and any output mapping. Otherwise a
      // rejected or expired gate cannot prevent the side effect it protects.
      if (step.approval) {
        result.status = 'awaiting_approval';
        execution.stepResults.set(step.id, result);
        const approvalResult = await this.waitForApproval(step, execution);
        if (!approvalResult.approved || execution.status !== 'running') {
          result.status = 'failed';
          result.error = approvalResult.reason || 'Step rejected at approval gate';
          result.completedAt = new Date();
          result.duration = result.completedAt.getTime() - startedAt.getTime();
          await this.publishStepFailed(execution, step, result.error);
          return result;
        }
        result.status = 'running';
      }

      let lastError: Error | undefined;
      const maxAttempts = step.retry?.maxAttempts || 1;
      let backoffMs = step.retry?.backoffMs || 1000;
      const backoffMultiplier = step.retry?.backoffMultiplier || 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        result.retryCount = attempt - 1;

        try {
          const stepTimeout = step.timeout || this.config.defaultStepTimeout;
          const output = await this.executeStepAction(step, input, context, stepTimeout);

          if (!deferOutput) this.mapStepOutput(step, output, context);
          let capturedOutput: unknown;
          try { capturedOutput = deferOutput ? structuredClone(output) : output; }
          catch (error) { throw new Error(`parallel_output_uncloneable: ${toErrorMessage(error)}`); }
          result.status = 'completed'; result.output = capturedOutput; result.completedAt = new Date();
          result.duration = result.completedAt.getTime() - startedAt.getTime();
          if (!deferOutput) execution.stepResults.set(step.id, result);

          await this.publishStepCompleted(execution, step, result);
          return result;
        } catch (error) {
          lastError = toError(error);
          // Retrying an already-successful external action because its output
          // could not be snapshotted could duplicate effects.
          if (lastError.message.startsWith('parallel_output_uncloneable:')) break;
          if (attempt < maxAttempts) { await this.delay(backoffMs); backoffMs *= backoffMultiplier; }
        }
      }

      result.status = 'failed'; result.error = lastError?.message || 'Unknown error';
      result.completedAt = new Date(); result.duration = result.completedAt.getTime() - startedAt.getTime();
      if (!deferOutput) execution.stepResults.set(step.id, result);

      if (step.rollback) await this.executeRollback(step.rollback, context);

      await this.publishStepFailed(execution, step, result.error);
      return result;
    } catch (error) {
      result.status = 'failed'; result.error = toErrorMessage(error);
      result.completedAt = new Date(); result.duration = result.completedAt.getTime() - startedAt.getTime();
      if (!deferOutput) execution.stepResults.set(step.id, result);

      await this.publishStepFailed(execution, step, result.error);
      return result;
    }
  }

  private async executeStepAction(
    step: WorkflowStepDefinition, input: Record<string, unknown>, context: WorkflowContext, timeout: number
  ): Promise<unknown> {
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`Step timeout after ${timeout}ms`)), timeout);
    });

    // Check for a deterministic action first (zero LLM tokens)
    const deterministicAction = findDeterministicAction(step.domain, step.action);
    if (deterministicAction) {
      const actionResult = await Promise.race([deterministicAction.execute(input, context), timeoutPromise]);
      if (!actionResult.success) throw actionResult.error;
      return actionResult.value;
    }

    // Fall back to registered domain actions
    const domainAction = this.lookupAction(step.domain, step.action);
    if (domainAction) {
      const actionResult = await Promise.race([domainAction(input, context), timeoutPromise]);
      if (!actionResult.success) throw actionResult.error;
      return actionResult.value;
    }

    throw new Error(
      `Action '${step.action}' not registered for domain '${step.domain}'. ` +
      `Register it using orchestrator.registerAction('${step.domain}', '${step.action}', handler)`
    );
  }

  private async executeRollback(
    rollback: { domain: DomainName; action: string; input?: Record<string, unknown> },
    context: WorkflowContext
  ): Promise<void> {
    try {
      const domainAction = this.lookupAction(rollback.domain, rollback.action);
      if (!domainAction) {
        console.warn(`Rollback action '${rollback.action}' not registered for domain '${rollback.domain}'. Skipping rollback.`);
        return;
      }

      const result = await domainAction(structuredClone(rollback.input ?? {}), context);
      if (!result.success) console.error(`Rollback failed for ${rollback.domain}.${rollback.action}:`, result.error);
    } catch (error) {
      console.error(`Rollback failed for ${rollback.domain}.${rollback.action}:`, error);
    }
  }

  // ============================================================================
  // Private Methods - Input/Output Mapping
  // ============================================================================

  private buildStepInput(step: WorkflowStepDefinition, context: WorkflowContext): Record<string, unknown> {
    // #1772: each run gets its own copy, so an action mutating nested input cannot change the definition.
    let input: Record<string, unknown>;
    try { input = structuredClone(step.params ?? {}); }
    catch (error) { throw new Error(`step_params_uncloneable: step '${step.id}': ${toErrorMessage(error)}`); }
    if (step.inputMapping) {
      for (const [targetKey, sourcePath] of Object.entries(step.inputMapping)) {
        const value = this.getValueByPath(context, sourcePath);
        if (value !== undefined) input[targetKey] = value;
      }
    }
    return input;
  }

  private mapStepOutput(step: WorkflowStepDefinition, output: unknown, context: WorkflowContext): void {
    Object.defineProperty(context.results, step.id, {
      value: output, writable: true, enumerable: true, configurable: true,
    });
    if (step.outputMapping && typeof output === 'object' && output !== null) {
      for (const [sourcePath, targetPath] of Object.entries(step.outputMapping)) {
        const value = this.getValueByPath(output, sourcePath);
        if (value !== undefined) this.setValueByPath(context.results, targetPath, value);
      }
    }
  }

  private getValueByPath(obj: unknown, path: string): unknown {
    const parts = path.split('.');
    let current: unknown = obj;
    for (const part of parts) {
      if (current === null || current === undefined) return undefined;
      // #1157: paths come from pipeline YAML (conditions, input/output
      // mappings); an inherited member such as `constructor` is absent.
      if (typeof current === 'object' && Object.hasOwn(current, part)) {
        current = (current as Record<string, unknown>)[part];
      } else return undefined;
    }
    return current;
  }

  private setValueByPath(obj: Record<string, unknown>, path: string, value: unknown): void {
    const parts = path.split('.');
    const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype']);
    for (const part of parts) {
      if (dangerousKeys.has(part)) throw new Error(`Invalid path: contains dangerous prototype key`);
    }

    let current = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!Object.hasOwn(current, part)) {
        const container = Object.create(null);
        Object.defineProperty(current, part, { value: container, writable: true, enumerable: true, configurable: true });
      }
      current = current[part] as Record<string, unknown>;
    }

    const finalKey = parts[parts.length - 1];
    Object.defineProperty(current, finalKey, { value, writable: true, enumerable: true, configurable: true });
  }

  // ============================================================================
  // Private Methods - Condition Evaluation
  // ============================================================================

  /**
   * #1771: a step condition reads `input` as this step's own params layered over the
   * workflow-level input, never params that other steps set. Read-only view.
   */
  private stepConditionContext(step: WorkflowStepDefinition, context: WorkflowContext): WorkflowContext {
    if (!step.params) return context;
    return { ...context, input: { ...context.input, ...step.params } };
  }

  private evaluateCondition(condition: StepCondition, context: WorkflowContext): boolean {
    const value = this.getValueByPath(context, condition.path);
    switch (condition.operator) {
      case 'eq': return value === condition.value;
      case 'neq': return value !== condition.value;
      case 'gt': return typeof value === 'number' && value > (condition.value as number);
      case 'gte': return typeof value === 'number' && value >= (condition.value as number);
      case 'lt': return typeof value === 'number' && value < (condition.value as number);
      case 'lte': return typeof value === 'number' && value <= (condition.value as number);
      case 'contains':
        if (Array.isArray(value)) return value.includes(condition.value);
        if (typeof value === 'string') return value.includes(String(condition.value));
        return false;
      case 'exists': return value !== undefined && value !== null;
      default: return false;
    }
  }

  // ============================================================================
  // Private Methods - Event Publishing
  // ============================================================================

  private async publishEvent<T>(type: string, payload: T, correlationId?: string): Promise<void> {
    const event = createEvent(type, 'learning-optimization' as DomainName, payload, correlationId);
    await this.eventBus.publish(event);
  }

  private async publishWorkflowStarted(execution: WorkflowExecutionStatus, workflow: WorkflowDefinition): Promise<void> {
    await this.publishEvent<WorkflowStartedPayload>(WorkflowEvents.WorkflowStarted, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      workflowName: execution.workflowName, stepCount: workflow.steps.length,
    }, execution.context.metadata.correlationId);
  }

  private async publishWorkflowCompleted(execution: WorkflowExecutionStatus): Promise<void> {
    await this.publishEvent<WorkflowCompletedPayload>(WorkflowEvents.WorkflowCompleted, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      workflowName: execution.workflowName, duration: execution.duration || 0,
      completedSteps: execution.completedSteps.length, skippedSteps: execution.skippedSteps.length,
    }, execution.context.metadata.correlationId);
  }

  private async publishWorkflowFailed(execution: WorkflowExecutionStatus, failedStep: string, error: string): Promise<void> {
    await this.publishEvent<WorkflowFailedPayload>(WorkflowEvents.WorkflowFailed, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      workflowName: execution.workflowName, failedStep, error,
    }, execution.context.metadata.correlationId);
  }

  private async publishStepStarted(execution: WorkflowExecutionStatus, step: WorkflowStepDefinition): Promise<void> {
    await this.publishEvent<StepEventPayload>(WorkflowEvents.StepStarted, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      stepId: step.id, stepName: step.name, domain: step.domain,
    }, execution.context.metadata.correlationId);
  }

  private async publishStepCompleted(execution: WorkflowExecutionStatus, step: WorkflowStepDefinition, result: StepExecutionResult): Promise<void> {
    await this.publishEvent(WorkflowEvents.StepCompleted, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      stepId: step.id, stepName: step.name, domain: step.domain, duration: result.duration,
    }, execution.context.metadata.correlationId);
  }

  private async publishStepFailed(execution: WorkflowExecutionStatus, step: WorkflowStepDefinition, error: string): Promise<void> {
    await this.publishEvent(WorkflowEvents.StepFailed, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      stepId: step.id, stepName: step.name, domain: step.domain, error,
    }, execution.context.metadata.correlationId);
  }

  private async publishStepSkipped(execution: WorkflowExecutionStatus, step: WorkflowStepDefinition): Promise<void> {
    await this.publishEvent<StepEventPayload>(WorkflowEvents.StepSkipped, {
      executionId: execution.executionId, workflowId: execution.workflowId,
      stepId: step.id, stepName: step.name, domain: step.domain,
    }, execution.context.metadata.correlationId);
  }

  // ============================================================================
  // Private Methods - Workflow Validation
  // ============================================================================

  private validateWorkflowDefinition(definition: WorkflowDefinition): Result<void, Error> {
    if (!definition.id) return err(new Error('Workflow ID is required'));
    if (!definition.name) return err(new Error('Workflow name is required'));
    if (!definition.steps || definition.steps.length === 0) return err(new Error('Workflow must have at least one step'));

    const stepIds = new Set<string>();
    for (const step of definition.steps) {
      if (!step.id) return err(new Error('Step ID is required'));
      if (stepIds.has(step.id)) return err(new Error(`Duplicate step ID: ${step.id}`));
      stepIds.add(step.id);
      if (!step.domain) return err(new Error(`Step ${step.id} must have a domain`));
      if (!ALL_DOMAINS.includes(step.domain)) return err(new Error(`Invalid domain for step ${step.id}: ${step.domain}`));
      if (!step.action) return err(new Error(`Step ${step.id} must have an action`));

      if (step.approval && typeof step.approval === 'object') {
        const { expiresAfter, autoApproveAfter } = step.approval;
        if (expiresAfter !== undefined && autoApproveAfter !== undefined) {
          return err(new Error(`Step ${step.id} sets both approval expiry fields`));
        }
        const expiry = expiresAfter ?? autoApproveAfter;
        if (expiry !== undefined && (!Number.isSafeInteger(expiry) || expiry < 0 || expiry > 2_147_483_647)) {
          return err(new Error(`Step ${step.id} has an invalid approval expiry`));
        }
      }

      if (step.dependsOn) {
        for (const dep of step.dependsOn) {
          if (!definition.steps.some((s) => s.id === dep)) {
            return err(new Error(`Step ${step.id} depends on unknown step: ${dep}`));
          }
        }
      }
    }

    const circularCheck = this.detectCircularDependencies(definition.steps);
    if (circularCheck) return err(new Error(`Circular dependency detected: ${circularCheck}`));

    return ok(undefined);
  }

  private detectCircularDependencies(steps: WorkflowStepDefinition[]): string | null {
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

  // ============================================================================
  // Private Methods - Event Triggers
  // ============================================================================

  private setupEventTriggers(): void {
    const subscription = this.eventBus.subscribe('*', async (event: DomainEvent) => {
      await this.handleEventForTriggers(event);
    });
    this.eventSubscriptions.push(subscription);
  }

  private registerWorkflowTriggers(_workflow: WorkflowDefinition): void {
    // Triggers are evaluated when events arrive via the * subscription
  }

  private async handleEventForTriggers(event: DomainEvent): Promise<void> {
    for (const workflow of this.workflows.values()) {
      if (!workflow.triggers) continue;

      for (const trigger of workflow.triggers) {
        if (trigger.eventType !== event.type) continue;
        if (trigger.sourceDomain && trigger.sourceDomain !== event.source) continue;

        if (trigger.condition) {
          const context: WorkflowContext = {
            input: { event: event.payload }, results: {},
            metadata: { executionId: '', workflowId: workflow.id, startedAt: new Date() },
          };
          if (!this.evaluateCondition(trigger.condition, context)) continue;
        }

        const input: Record<string, unknown> = {};
        if (trigger.inputMapping) {
          for (const [targetKey, sourcePath] of Object.entries(trigger.inputMapping)) {
            const value = this.getValueByPath({ event: event.payload }, sourcePath);
            if (value !== undefined) input[targetKey] = value;
          }
        } else {
          input.triggerEvent = event.payload;
        }

        await this.executeWorkflow(workflow.id, input, event.correlationId);
      }
    }
  }

  // ============================================================================
  // Private Methods - Built-in Workflows
  // ============================================================================

  private registerBuiltInWorkflows(): void {
    const builtInWorkflows = getBuiltInWorkflows();
    for (const workflow of builtInWorkflows) {
      this.registerWorkflow(workflow);
    }
  }

  // ============================================================================
  // Private Methods - Persistence
  // ============================================================================

  private async loadPersistedWorkflows(): Promise<void> {
    try {
      const keys = await this.memory.search('workflow:definition:*', 100);
      for (const key of keys) {
        const definition = await this.memory.get<WorkflowDefinition>(key);
        if (definition && !this.workflows.has(definition.id)) {
          this.workflows.set(definition.id, definition);
        }
      }
    } catch (error) {
      console.error('Failed to load persisted workflows:', error);
    }
  }

  private async persistWorkflows(): Promise<void> {
    try {
      for (const workflow of this.workflows.values()) {
        if ((BUILTIN_WORKFLOW_IDS as readonly string[]).includes(workflow.id)) continue;

        await this.memory.set(`workflow:definition:${workflow.id}`, workflow, { namespace: 'coordination', persist: true });
      }
    } catch (error) {
      console.error('Failed to persist workflows:', error);
    }
  }

  private async persistExecution(execution: WorkflowExecutionStatus): Promise<void> {
    try {
      const serializable = { ...execution, stepResults: Object.fromEntries(execution.stepResults) };
      await this.memory.set(`workflow:execution:${execution.executionId}`, serializable, { namespace: 'coordination', ttl: 86400 * 7 });
    } catch (error) {
      console.error('Failed to persist execution:', error);
    }
  }

  // ============================================================================
  // Private Methods - Approval Gates
  // ============================================================================

  private closeApprovalGates(executionId: string, reason: string): void {
    for (const [key, gate] of this.approvalGates.entries()) {
      if (key.startsWith(`${executionId}:`)) {
        gate.resolve({ approved: false, reason });
      }
    }
  }

  /**
   * Wait for external approval. An unanswered gate expires without approval.
   * Returns an object with approved status and optional rejection reason.
   */
  private async waitForApproval(
    step: WorkflowStepDefinition,
    execution: WorkflowExecutionStatus,
  ): Promise<{ approved: boolean; reason?: string }> {
    // Cancellation may arrive while publishing StepStarted, before this gate
    // exists. Do not register an indefinite approval for a terminal workflow.
    if (execution.status !== 'running') {
      return { approved: false, reason: `Workflow is ${execution.status}` };
    }
    const approvalConfig = typeof step.approval === 'object' ? step.approval : {};
    const expiresAfter = approvalConfig.expiresAfter ?? approvalConfig.autoApproveAfter ?? 300000;
    const message = approvalConfig.message ?? `Awaiting approval for step: ${step.name}`;

    if (!Number.isSafeInteger(expiresAfter) || expiresAfter < 0 || expiresAfter > 2_147_483_647) {
      return { approved: false, reason: 'Invalid approval expiry' };
    }

    const key = `${execution.executionId}:${step.id}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const approval = new Promise<{ approved: boolean; reason?: string }>((resolve) => {
      // Register before publishing: a synchronous event consumer can approve.
      const gate = { resolve: (result: { approved: boolean; reason?: string }) => {
        if (this.approvalGates.get(key) !== gate) return;
        this.approvalGates.delete(key);
        if (timer) clearTimeout(timer);
        resolve(result);
      } };
      this.approvalGates.set(key, gate);

      if (expiresAfter > 0) {
        timer = setTimeout(() => {
          gate.resolve({ approved: false, reason: 'Approval expired' });
        }, expiresAfter);
      }
    });

    try {
      await this.publishEvent<StepAwaitingApprovalPayload>(
        WorkflowEvents.StepAwaitingApproval,
        {
          executionId: execution.executionId,
          workflowId: execution.workflowId,
          stepId: step.id,
          stepName: step.name,
          domain: step.domain,
          message,
          expiresAfter: expiresAfter > 0 ? expiresAfter : undefined,
        },
        execution.context.metadata.correlationId,
      );
    } catch (error) {
      this.approvalGates.get(key)?.resolve({ approved: false, reason: 'Approval event failed' });
      throw error;
    }

    return approval;
  }

  // ============================================================================
  // Private Methods - Utilities
  // ============================================================================

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ============================================================================
// Factory Function
// ============================================================================

export function createWorkflowOrchestrator(
  eventBus: EventBus,
  memory: MemoryBackend,
  agentCoordinator: AgentCoordinator,
  config?: Partial<WorkflowOrchestratorConfig>
): IWorkflowOrchestrator {
  return new WorkflowOrchestrator(eventBus, memory, agentCoordinator, config);
}

// ============================================================================
// Behavior Tree Execution Result
// ============================================================================

/** Result of executing a behavior tree through the orchestrator */
export interface BehaviorTreeExecutionResult {
  /** Overall execution status */
  status: 'completed' | 'running' | 'failed';
  /** When execution started */
  startedAt: Date;
  /** When execution completed */
  completedAt: Date;
  /** Duration in milliseconds */
  duration: number;
  /** Raw behavior tree node status */
  treeStatus: 'SUCCESS' | 'FAILURE' | 'RUNNING';
  /** Name of the root tree node */
  treeName: string;
  /** Error message if failed */
  error?: string;
}
