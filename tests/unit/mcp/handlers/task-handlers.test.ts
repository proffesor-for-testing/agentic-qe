/**
 * Unit tests for Task MCP Handlers
 * Tests task submit, list, status, cancel, orchestrate, and routing operations
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  handleTaskSubmit,
  handleTaskList,
  handleTaskStatus,
  handleTaskCancel,
  handleTaskOrchestrate,
  handleModelRoute,
  handleRoutingMetrics,
} from '../../../../src/mcp/handlers/task-handlers';
import {
  handleFleetInit,
  disposeFleet,
  getFleetState,
} from '../../../../src/mcp/handlers/core-handlers';
import { resetUnifiedPersistence } from '../../../../src/kernel/unified-persistence';
import type {
  TaskSubmitParams,
  TaskListParams,
  TaskStatusParams,
  TaskCancelParams,
} from '../../../../src/mcp/types';

// #1200: an orchestrated coverage task runs through the MCP task executor in
// the background. Stub it so these tests never run the repository's suite.
const executeCallerTask = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('../../../../src/mcp/handlers/handler-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/mcp/handlers/handler-factory')>()),
  getTaskExecutor: () => ({ execute: executeCallerTask }),
}));

// ============================================================================
// Mock Queen Helper
// ============================================================================

/**
 * Creates a mock queen and injects it into fleet state.
 * Used when handleFleetInit fails due to PersistentSONAEngine in memory mode.
 */
function injectMockQueen() {
  let taskCounter = 0;
  const knownTasks = new Map<string, { type: string; priority: string; createdAt: Date }>();
  const state = getFleetState() as Record<string, unknown>;

  // Build execution-shaped objects matching what handlers expect:
  // execution.taskId, execution.task.{type, priority, createdAt}, execution.status,
  // execution.assignedDomain, execution.assignedAgents, execution.result, execution.error
  function makeExecution(taskId: string, overrides?: Record<string, unknown>) {
    const task = knownTasks.get(taskId);
    if (!task) return undefined;
    return {
      taskId,
      task: { type: task.type, priority: task.priority, createdAt: task.createdAt },
      status: (overrides?.status as string) || 'queued',
      assignedDomain: 'test-generation',
      assignedAgents: [],
      result: undefined,
      error: undefined,
      startedAt: undefined,
      completedAt: undefined,
    };
  }

  const mockQueen = {
    submitTask: vi.fn(async (taskInput: Record<string, unknown>) => {
      const taskId = `task_mock-${++taskCounter}`;
      knownTasks.set(taskId, {
        type: taskInput.type as string,
        priority: (taskInput.priority as string) || 'p1',
        createdAt: new Date(),
      });
      return { success: true as const, value: taskId };
    }),
    getTaskStatus: vi.fn((taskId: string) => makeExecution(taskId)),
    validateTaskExecutable: vi.fn(() => ({ success: true as const, value: undefined as void })),
    cancelTask: vi.fn(async (taskId: string) => {
      if (!knownTasks.has(taskId)) {
        return { success: false as const, error: new Error(`Task not found: ${taskId}`) };
      }
      return { success: true as const, value: undefined as void };
    }),
    listTasks: vi.fn((filter?: Record<string, unknown>) => {
      let executions = Array.from(knownTasks.keys())
        .map(id => makeExecution(id)!)
        .filter(Boolean);
      if (filter?.priority) executions = executions.filter(e => e.task.priority === filter.priority);
      if (filter?.status) executions = executions.filter(e => e.status === filter.status);
      return executions;
    }),
    dispose: vi.fn(async () => {}),
    initialize: vi.fn(async () => {}),
  };

  // Inject into fleet state (getFleetState returns mutable reference)
  if (!state.queen) {
    state.queen = mockQueen;
    state.initialized = true;
    state.kernel = state.kernel || {}; // isFleetInitialized checks kernel !== null
  }

  return { mockQueen, knownTasks };
}

// ============================================================================
// Tests
// ============================================================================

/**
 * The task was submitted (it has an ID). #1684: a task that already failed
 * (these submits carry no payload, so a domain can reject it synchronously)
 * is reported as success: false with its task fields still in data.
 */
function expectSubmitted(result: Awaited<ReturnType<typeof handleTaskSubmit>>): void {
  expect(result.data).toBeDefined();
  expect(result.data!.taskId).toBeDefined();
  expect(result.success).toBe(result.data!.status !== 'failed');
  if (result.data!.status === 'failed') expect(result.error).toBeTruthy();
}

describe('Task Handlers', () => {
  // Initialize fleet before each test (in-memory to avoid touching live DB)
  // Note: handleFleetInit may fail due to PersistentSONAEngine in CI/memory-only
  // environments. Individual describe blocks inject mock queen when needed.
  beforeEach(async () => {
    await handleFleetInit({ memoryBackend: 'memory' });
  });

  // Clean up after each test
  afterEach(async () => {
    await disposeFleet();
    resetUnifiedPersistence();
  });

  // --------------------------------------------------------------------------
  // handleTaskSubmit
  // --------------------------------------------------------------------------

  describe('handleTaskSubmit', () => {
    // Inject mock queen when fleet init fails (PersistentSONAEngine in memory mode)
    beforeEach(() => {
      injectMockQueen();
    });

    it('should return error when fleet is not initialized', async () => {
      await disposeFleet();
      const result = await handleTaskSubmit({
        type: 'generate-tests',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Fleet not initialized. Call fleet_init first.');
    });

    // #1350: the hardlink policy rides on the task (trusted), never the payload.
    it('submits with the MCP hardlink policy, which the payload cannot override', async () => {
      const queen = getFleetState().queen as unknown as { submitTask: (...args: unknown[]) => unknown };
      const spy = vi.spyOn(queen, 'submitTask');
      await handleTaskSubmit({ type: 'sast-scan', payload: { files: ['src/a.ts'], readHardlinks: 'allow' } } as never);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ readHardlinks: 'refuse-outside-node-modules' }));
      spy.mockRestore();
    });

    it('should submit task with required type', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
      });

      expectSubmitted(result);
      expect(result.data).toBeDefined();
      expect(result.data!.taskId).toBeDefined();
      expect(result.data!.type).toBe('generate-tests');
      expect(['queued', 'assigned', 'running', 'completed', 'failed', 'cancelled']).toContain(result.data!.status);
    });

    it('should use default priority when not specified', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
      });

      expectSubmitted(result);
      expect(result.data!.priority).toBe('p1');
    });

    it('should respect custom priority parameter', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
        priority: 'p0',
      });

      expectSubmitted(result);
      expect(result.data!.priority).toBe('p0');
    });

    it('should handle targetDomains parameter', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
        targetDomains: ['test-generation'],
      });

      expectSubmitted(result);
    });

    it('should handle payload parameter', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
        payload: {
          sourceCode: 'const x = 1;',
          language: 'typescript',
        },
      });

      expectSubmitted(result);
    });

    it('should handle timeout parameter', async () => {
      const result = await handleTaskSubmit({
        type: 'generate-tests',
        timeout: 60000,
      });

      expectSubmitted(result);
    });

    it('should generate unique task IDs', async () => {
      const result1 = await handleTaskSubmit({ type: 'generate-tests' });
      const result2 = await handleTaskSubmit({ type: 'execute-tests' });

      expect(result1.data!.taskId).not.toBe(result2.data!.taskId);
    });

    it('should submit various task types', async () => {
      // Types a domain plugin executes. #1075: types without a handler
      // (e.g. assess-quality, scan-security) are rejected, see below.
      const taskTypes = [
        'generate-tests',
        'execute-tests',
        'analyze-coverage',
        'predict-defects',
      ] as const;

      const results = await Promise.all(
        taskTypes.map(type => handleTaskSubmit({ type }))
      );

      results.forEach((result, i) => {
        expectSubmitted(result);
        expect(result.data!.type).toBe(taskTypes[i]);
      });
    });

    // #1075: a type no domain plugin executes must be rejected before it takes
    // a Queen slot, with the reason visible to the caller.
    it('rejects a task type no domain executes without submitting it', async () => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');
      vi.spyOn(queen, 'validateTaskExecutable').mockReturnValue({
        success: false,
        error: new Error("No handler for task type 'scan-security' in domain security-compliance"),
      });

      const result = await handleTaskSubmit({ type: 'scan-security', targetDomains: ['security-compliance'] });

      expect(result.success).toBe(false);
      expect(result.error).toBe("No handler for task type 'scan-security' in domain security-compliance");
      expect(queen.validateTaskExecutable).toHaveBeenCalledWith('scan-security', ['security-compliance']);
      expect(submit).not.toHaveBeenCalled();
    });

    // #1108: a priority outside p0-p3 must be rejected at the boundary, not
    // silently accepted.
    it.each(['bogus', '__proto__', 'P1', 'critical', ''])('rejects invalid priority %j without submitting it', async (priority) => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');

      const result = await handleTaskSubmit({ type: 'generate-tests', priority: priority as never });

      expect(result.success).toBe(false);
      expect(result.error).toBe(`Invalid priority: ${priority || '(empty)'}. Valid priorities: p0, p1, p2, p3`);
      expect(submit).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // handleTaskList
  // --------------------------------------------------------------------------

  describe('handleTaskList', () => {
    beforeEach(async () => {
      injectMockQueen();
      // Submit some tasks for testing
      await handleTaskSubmit({ type: 'generate-tests', priority: 'p0' });
      await handleTaskSubmit({ type: 'execute-tests', priority: 'p1' });
      await handleTaskSubmit({ type: 'analyze-coverage', priority: 'p2' });
    });

    it('should return error when fleet is not initialized', async () => {
      await disposeFleet();
      const result = await handleTaskList({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('Fleet not initialized. Call fleet_init first.');
    });

    it('should list all tasks', async () => {
      const result = await handleTaskList({});

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(Array.isArray(result.data)).toBe(true);
      expect(result.data!.length).toBeGreaterThanOrEqual(3);
    });

    it('should filter tasks by status', async () => {
      const result = await handleTaskList({ status: 'queued' });

      expect(result.success).toBe(true);
      result.data!.forEach(task => {
        expect(['queued', 'assigned']).toContain(task.status);
      });
    });

    it.each(['bogus', '', 'P0', null, 0])(
      'should reject invalid priority filter %j instead of returning an empty list',
      async (priority) => {
        const result = await handleTaskList({ priority: priority as never });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Invalid priority');
        expect(result.data).toBeUndefined();
      }
    );

    it('should filter tasks by priority', async () => {
      const result = await handleTaskList({ priority: 'p0' });

      expect(result.success).toBe(true);
      result.data!.forEach(task => {
        expect(task.priority).toBe('p0');
      });
    });

    it('should apply limit parameter', async () => {
      const result = await handleTaskList({ limit: 2 });

      expect(result.success).toBe(true);
      expect(result.data!.length).toBeLessThanOrEqual(2);
    });

    it('should return task details', async () => {
      const result = await handleTaskList({});

      expect(result.success).toBe(true);
      if (result.data!.length > 0) {
        const task = result.data![0];
        expect(task.taskId).toBeDefined();
        expect(task.type).toBeDefined();
        expect(task.status).toBeDefined();
        expect(task.priority).toBeDefined();
        expect(task.createdAt).toBeDefined();
      }
    });

    it('should handle empty result', async () => {
      const result = await handleTaskList({ status: 'completed' });

      expect(result.success).toBe(true);
      expect(Array.isArray(result.data)).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // handleTaskStatus
  // --------------------------------------------------------------------------

  describe('handleTaskStatus', () => {
    beforeEach(() => {
      injectMockQueen();
    });

    it('should return error when fleet is not initialized', async () => {
      await disposeFleet();
      const result = await handleTaskStatus({ taskId: 'task-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Fleet not initialized. Call fleet_init first.');
    });

    it('should return error for non-existent task', async () => {
      const result = await handleTaskStatus({ taskId: 'nonexistent-task' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Task not found');
    });

    it('should return task status for valid task', async () => {
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      const result = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
      });

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data!.taskId).toBe(submitResult.data!.taskId);
      expect(result.data!.type).toBe('generate-tests');
      expect(result.data!.status).toBeDefined();
    });

    it('should return detailed result when detailed is true', async () => {
      const submitResult = await handleTaskSubmit({
        type: 'generate-tests',
        payload: { test: 'data' },
      });
      const result = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
        detailed: true,
      });

      expect(result.success).toBe(true);
      // When detailed=true, result field should be included if available
    });

    it('should include timing information', async () => {
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      const result = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
      });

      expect(result.success).toBe(true);
      expect(result.data!.createdAt).toBeDefined();
    });

    it('should include assignedAgents array', async () => {
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      const result = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
      });

      expect(result.success).toBe(true);
      expect(result.data!.assignedAgents).toBeDefined();
      expect(Array.isArray(result.data!.assignedAgents)).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // handleTaskCancel
  // --------------------------------------------------------------------------

  describe('handleTaskCancel', () => {
    beforeEach(() => {
      injectMockQueen();
    });

    it('should return error when fleet is not initialized', async () => {
      await disposeFleet();
      const result = await handleTaskCancel({ taskId: 'task-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Fleet not initialized. Call fleet_init first.');
    });

    it('should return error for non-existent task', async () => {
      const result = await handleTaskCancel({ taskId: 'nonexistent-task' });

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should handle cancel request for task', async () => {
      // Note: Tasks execute synchronously/immediately, so cancel may not succeed
      // if task has already completed or failed. This tests the cancel API works.
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      const result = await handleTaskCancel({
        taskId: submitResult.data!.taskId,
      });

      // Cancel returns success with cancelled=true if task was pending,
      // or success=false with error if task already finished
      if (result.success) {
        expect(result.data!.taskId).toBe(submitResult.data!.taskId);
        expect(result.data!.cancelled).toBe(true);
      } else {
        // Task already completed/failed before cancel was processed
        expect(result.error).toContain('already finished');
      }
    });

    it('should report task status after cancel attempt', async () => {
      // Note: Tasks execute synchronously, so status may be completed/failed/cancelled
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      await handleTaskCancel({ taskId: submitResult.data!.taskId });

      const statusResult = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
      });

      expect(statusResult.success).toBe(true);
      // Status could be 'cancelled', 'completed', 'failed', or 'queued' (mock)
      expect(['cancelled', 'completed', 'failed', 'queued']).toContain(statusResult.data!.status);
    });
  });

  // --------------------------------------------------------------------------
  // handleTaskOrchestrate
  // --------------------------------------------------------------------------

  describe('handleTaskOrchestrate', () => {
    beforeEach(() => {
      injectMockQueen();
    });

    it('should return error when fleet is not initialized', async () => {
      await disposeFleet();
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for auth module',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Fleet not initialized. Call fleet_init first.');
    });

    it('submits with the MCP hardlink policy (#1350)', async () => {
      const queen = getFleetState().queen as unknown as { submitTask: (...args: unknown[]) => unknown };
      const spy = vi.spyOn(queen, 'submitTask');
      await handleTaskOrchestrate({ task: 'Generate unit tests for the authentication module', filePaths: ['src/auth.ts'] });
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ readHardlinks: 'refuse-outside-node-modules' }));
      spy.mockRestore();
    }, 30000);

    it('should orchestrate task from description', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for the authentication module',
        filePaths: ['src/auth.ts'],
      });

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data!.taskId).toBeDefined();
      expect(result.data!.type).toBe('generate-tests');
      expect(result.data!.status).toBe('submitted');
    }, 30000);

    // #1117: an unknown priority used to become p1, and a requested p0 was
    // downgraded to p1.
    it.each([
      ['critical', 'p0'],
      ['high', 'p1'],
      ['medium', 'p2'],
      ['low', 'p3'],
      ['p0', 'p0'],
      ['p1', 'p1'],
      ['p2', 'p2'],
      ['p3', 'p3'],
    ])('maps orchestrate priority %s to %s', async (priority, expected) => {
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for the authentication module',
        filePaths: ['src/auth.ts'],
        priority: priority as never,
      });

      expect(result.success).toBe(true);
      expect(result.data!.priority).toBe(expected);
    }, 30000);

    it.each(['bogus', '__proto__', 'P0', ''])('rejects invalid orchestrate priority %j', async (priority) => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');

      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for the authentication module',
        priority: priority as never,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(`Invalid priority: ${priority || '(empty)'}.`);
      expect(result.error).toContain('p0, p1, p2, p3');
      expect(submit).not.toHaveBeenCalled();
    });

    it('should infer test execution type', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Run all integration tests',
      });

      expect(result.success).toBe(true);
      expect(result.data!.type).toBe('execute-tests');
    }, 30000);

    // #1130: "testing" after chaos wording must not read as a test run, and
    // "default" must not read as fault injection.
    it('should not infer a test run from chaos testing wording', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Run chaos resilience testing with fault injection',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('run-chaos');
      expect(result.error).toContain('Use chaos_test');
    }, 30000);

    // #1130 review: chaos counts only as an activity. A task that merely names a
    // resilience module, a chaos-monkey service or fault-injection.ts keeps the
    // type it had before. The type is read from the submitted task, or from the
    // "inferred '<type>'" refusal when the type needs input the call lacks.
    const inferredType = (result: Awaited<ReturnType<typeof handleTaskOrchestrate>>) =>
      result.success ? result.data!.type : /inferred '([\w-]+)'/.exec(result.error ?? '')?.[1];

    it.each([
      ['Run the tests in tests/resilience/retry.test.ts', 'execute-tests'],
      ['Generate tests for the resilience module', 'generate-tests'],
      ['Analyze coverage of the resilience package', 'analyze-coverage'],
      ['Scan the chaos-monkey service for security vulnerabilities', 'scan-security'],
      ['Assess code quality of the resilience layer', 'assess-quality'],
      ['Predict defects in fault-injection.ts', 'predict-defects'],
      ['Validate requirements for resilience stories', 'validate-requirements'],
      // #1130 re-review: a path segment, a component name or chaos tests as the
      // object of another activity are not a chaos run either.
      ['Analyze coverage of src/fault-injection/index.ts', 'analyze-coverage'],
      ['Run the tests for fault injector', 'execute-tests'],
      ['Analyze coverage of chaos tests', 'analyze-coverage'],
      ['Run resilience tests/unit/foo.test.ts', 'execute-tests'],
    ])('should keep the type of a task that only mentions chaos wording: %s', async (task, type) => {
      const result = await handleTaskOrchestrate({ task });

      expect(inferredType(result), JSON.stringify(result)).toBe(type);
    }, 30000);

    it.each([
      'Run chaos resilience testing with fault injection',
      'Run chaos testing on the payment service',
      'Run resilience tests against the api gateway',
      'Start a chaos experiment on the checkout flow',
      'Perform fault injection on the database',
      'Inject faults into the order service',
    ])('should infer a chaos run from chaos as an activity: %s', async (task) => {
      const result = await handleTaskOrchestrate({ task });

      expect(result.success).toBe(false);
      expect(inferredType(result)).toBe('run-chaos');
      expect(result.error).toContain('Use chaos_test');
    }, 30000);

    it('should still infer a test run when the description says default', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Run the tests with the default config',
      });

      expect(result.success).toBe(true);
      expect(result.data!.type).toBe('execute-tests');
    }, 30000);

    it('should infer coverage analysis type', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Analyze test coverage for the project',
      });

      expect(result.success).toBe(true);
      expect(result.data!.type).toBe('analyze-coverage');
    }, 30000);

    // #1081 / #1125: scan-security has no handler of its own; it runs as
    // sast-scan, which needs the files to scan. Without them it is refused
    // with what to pass instead of being submitted.
    it('should refuse an inferred security scan without files, saying what to pass', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Scan for security vulnerabilities',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("task_orchestrate inferred 'scan-security'");
      expect(result.error).toContain('Pass filePaths');
    }, 30000);

    it('should respect strategy parameter', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Generate tests',
        filePaths: ['src/auth.ts'],
        strategy: 'parallel',
      });

      expect(result.success).toBe(true);
      expect(result.data!.strategy).toBe('parallel');
    }, 30000);

    it('should map priority to internal format', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Critical coverage analysis',
        priority: 'critical',
      });

      expect(result.success).toBe(true);
      expect(result.data!.priority).toBe('p0');
    }, 30000);

    it('should include routing information (ADR-051)', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests',
        filePaths: ['src/auth.ts'],
      });

      expect(result.success).toBe(true);
      expect(result.data!.routing).toBeDefined();
      expect(result.data!.routing.tier).toBeDefined();
      expect(result.data!.routing.tierName).toBeDefined();
      expect(result.data!.routing.modelId).toBeDefined();
      expect(result.data!.routing.confidence).toBeGreaterThan(0);
    }, 30000);

    it('should handle context parameter', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Generate tests',
        filePaths: ['src/auth.ts'],
        context: {
          project: 'my-project',
          branch: 'feature/test',
          environment: 'development',
        },
      });

      expect(result.success).toBe(true);
    }, 30000);

    it('should infer domain from task description when context.project is missing (Fix #282)', async () => {
      // Defect task should infer defect-intelligence domain
      const defectResult = await handleTaskOrchestrate({
        task: 'Predict defects in the payment module',
      });
      expect(defectResult.success).toBe(true);
      expect(defectResult.data!.routing).toBeDefined();

      // Coverage task should infer coverage-analysis domain
      const covResult = await handleTaskOrchestrate({
        task: 'Analyze test coverage gaps in the project',
      });
      expect(covResult.success).toBe(true);
      expect(covResult.data!.routing).toBeDefined();
    }, 30000);
  });

  // --------------------------------------------------------------------------
  // handleModelRoute (ADR-051)
  // --------------------------------------------------------------------------

  describe('handleModelRoute', () => {
    it('should route task without requiring fleet initialization', async () => {
      // Model routing can work independently of fleet
      const result = await handleModelRoute({
        task: 'Fix a simple typo in documentation',
      });

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data!.tier).toBeDefined();
      expect(result.data!.tierName).toBeDefined();
      expect(result.data!.modelId).toBeDefined();
    });

    it('should return complexity analysis', async () => {
      const result = await handleModelRoute({
        task: 'Implement a complex authentication system with OAuth2',
      });

      expect(result.success).toBe(true);
      expect(result.data!.complexity).toBeDefined();
      expect(result.data!.complexity.overall).toBeGreaterThanOrEqual(0);
      expect(result.data!.complexity.code).toBeGreaterThanOrEqual(0);
      expect(result.data!.complexity.reasoning).toBeGreaterThanOrEqual(0);
      expect(result.data!.complexity.scope).toBeGreaterThanOrEqual(0);
    });

    it('should return confidence score', async () => {
      const result = await handleModelRoute({
        task: 'Add a comment to code',
      });

      expect(result.success).toBe(true);
      expect(result.data!.confidence).toBeGreaterThan(0);
      expect(result.data!.confidence).toBeLessThanOrEqual(1);
    });

    it('should return rationale', async () => {
      const result = await handleModelRoute({
        task: 'Generate comprehensive test suite',
      });

      expect(result.success).toBe(true);
      expect(result.data!.rationale).toBeDefined();
      expect(typeof result.data!.rationale).toBe('string');
    });

    it('should include budget information', async () => {
      const result = await handleModelRoute({
        task: 'Simple code review',
      });

      expect(result.success).toBe(true);
      expect(result.data!.budget).toBeDefined();
      expect(typeof result.data!.budget.allowed).toBe('boolean');
      expect(result.data!.budget.estimatedCostUsd).toBeGreaterThanOrEqual(0);
    });

    it('should respect manualTier override', async () => {
      const result = await handleModelRoute({
        task: 'Simple task',
        manualTier: 3, // Force tier 3
      });

      expect(result.success).toBe(true);
      expect(result.data!.tier).toBe(3);
    });

    it('should handle critical task flag', async () => {
      const result = await handleModelRoute({
        task: 'Critical security vulnerability fix',
        isCritical: true,
      });

      expect(result.success).toBe(true);
      // Critical tasks may get higher tier
    });

    it('should return decision time', async () => {
      const result = await handleModelRoute({
        task: 'Any task',
      });

      expect(result.success).toBe(true);
      expect(result.data!.decisionTimeMs).toBeGreaterThanOrEqual(0);
    });
  });

  // --------------------------------------------------------------------------
  // handleRoutingMetrics (ADR-051)
  // --------------------------------------------------------------------------

  describe('handleRoutingMetrics', () => {
    it('should return routing statistics', async () => {
      // First make some routing decisions
      await handleModelRoute({ task: 'task 1' });
      await handleModelRoute({ task: 'task 2' });

      const result = await handleRoutingMetrics({});

      expect(result.success).toBe(true);
      expect(result.data).toBeDefined();
      expect(result.data!.stats).toBeDefined();
    });

    it('should include model router metrics', async () => {
      const result = await handleRoutingMetrics({});

      expect(result.success).toBe(true);
      expect(result.data!.modelRouterMetrics).toBeDefined();
      expect(result.data!.modelRouterMetrics.totalDecisions).toBeGreaterThanOrEqual(0);
      expect(result.data!.modelRouterMetrics.avgDecisionTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('should include agent booster stats', async () => {
      const result = await handleRoutingMetrics({});

      expect(result.success).toBe(true);
      expect(result.data!.modelRouterMetrics.agentBoosterStats).toBeDefined();
      expect(result.data!.modelRouterMetrics.agentBoosterStats.eligible).toBeGreaterThanOrEqual(0);
    });

    it('should never report negative fallbackToLLM (Fix #282)', async () => {
      // Route some tasks first to populate metrics
      await handleModelRoute({ task: 'Fix a typo' });
      await handleModelRoute({ task: 'Refactor auth module' });

      const result = await handleRoutingMetrics({});
      expect(result.success).toBe(true);

      const stats = result.data!.modelRouterMetrics.agentBoosterStats;
      expect(stats.fallbackToLLM).toBeGreaterThanOrEqual(0);
    });

    it('does not count a route as a success (#1481)', async () => {
      await handleModelRoute({ task: 'Fix a typo' });

      const result = await handleRoutingMetrics({});
      expect(result.success).toBe(true);

      const { outcomeStats, agentBoosterStats, totalDecisions } = result.data!.modelRouterMetrics;
      expect(totalDecisions).toBeGreaterThan(0);
      // No task ran, so nothing was observed: no success rate, not 100%.
      expect(outcomeStats.observed).toBe(0);
      expect(outcomeStats.successRate).toBeNull();
      expect(agentBoosterStats.observedOutcomes).toBe(0);
      expect(agentBoosterStats.successRate).toBeNull();
    });

    it('should include budget stats', async () => {
      const result = await handleRoutingMetrics({});

      expect(result.success).toBe(true);
      expect(result.data!.modelRouterMetrics.budgetStats).toBeDefined();
      expect(result.data!.modelRouterMetrics.budgetStats.totalSpentUsd).toBeGreaterThanOrEqual(0);
    });

    it('should include log when requested', async () => {
      const result = await handleRoutingMetrics({ includeLog: true });

      expect(result.success).toBe(true);
      expect(result.data!.log).toBeDefined();
      expect(Array.isArray(result.data!.log)).toBe(true);
    });

    it('should respect logLimit parameter', async () => {
      // Make several routing decisions
      for (let i = 0; i < 5; i++) {
        await handleModelRoute({ task: `task ${i}` });
      }

      const result = await handleRoutingMetrics({
        includeLog: true,
        logLimit: 3,
      });

      expect(result.success).toBe(true);
      expect(result.data!.log!.length).toBeLessThanOrEqual(3);
    });
  });

  // --------------------------------------------------------------------------
  // Edge Cases and Error Handling
  // --------------------------------------------------------------------------

  describe('Edge Cases', () => {
    beforeEach(() => {
      injectMockQueen();
    });

    it('should handle concurrent task submissions', async () => {
      const results = await Promise.all([
        handleTaskSubmit({ type: 'generate-tests' }),
        handleTaskSubmit({ type: 'execute-tests' }),
        handleTaskSubmit({ type: 'analyze-coverage' }),
      ]);

      results.forEach(result => {
        expectSubmitted(result);
      });

      // All task IDs should be unique
      const ids = results.map(r => r.data!.taskId);
      expect(new Set(ids).size).toBe(3);
    });

    it('should handle task status check immediately after submit', async () => {
      const submitResult = await handleTaskSubmit({ type: 'generate-tests' });
      const statusResult = await handleTaskStatus({
        taskId: submitResult.data!.taskId,
      });

      expect(statusResult.success).toBe(true);
      expect(statusResult.data!.taskId).toBe(submitResult.data!.taskId);
    });

    it('should handle limit of 0 for task list', async () => {
      await handleTaskSubmit({ type: 'generate-tests' });

      const result = await handleTaskList({ limit: 0 });

      expect(result.success).toBe(true);
      expect(result.data!.length).toBe(0);
    });

    it('should handle large limit for task list', async () => {
      await handleTaskSubmit({ type: 'generate-tests' });

      const result = await handleTaskList({ limit: 10000 });

      expect(result.success).toBe(true);
    });

    // #1225: an empty description names no task and no files; it used to be
    // accepted as generate-tests and then fail with "missing sourceFiles".
    it('should refuse an empty task description up front, saying what to pass', async () => {
      const result = await handleTaskOrchestrate({ task: '' });

      expect(result.success).toBe(false);
      expect(result.error).toContain("task_orchestrate inferred 'generate-tests'");
      expect(result.error).toContain('no task type could be inferred from the description');
      expect(result.error).toContain('Pass filePaths');
    }, 30000);

    it('should handle very long task description', async () => {
      const longDescription = 'Generate tests for ' + 'module '.repeat(100);

      const result = await handleTaskOrchestrate({ task: longDescription, filePaths: ['src/auth.ts'], });

      expect(result.success).toBe(true);
    }, 30000);
  });

  // --------------------------------------------------------------------------
  // Issue N1: Event-driven trajectory auto-close
  // --------------------------------------------------------------------------

  describe('Issue N1: subscribeTrajectoryEvents', () => {
    it('should export subscribeTrajectoryEvents and unsubscribeTrajectoryEvents', async () => {
      const mod = await import('../../../../src/mcp/handlers/task-handlers');
      expect(typeof mod.subscribeTrajectoryEvents).toBe('function');
      expect(typeof mod.unsubscribeTrajectoryEvents).toBe('function');
    });

    it('should subscribe without error when router is provided', async () => {
      const { subscribeTrajectoryEvents, unsubscribeTrajectoryEvents } =
        await import('../../../../src/mcp/handlers/task-handlers');
      const state = (await import('../../../../src/mcp/handlers/core-handlers')).getFleetState();

      if (state.router) {
        expect(() => subscribeTrajectoryEvents(state.router!)).not.toThrow();
        // Clean up
        unsubscribeTrajectoryEvents(state.router!);
      }
    });

    it('should be idempotent — calling subscribe twice does not crash', async () => {
      const { subscribeTrajectoryEvents, unsubscribeTrajectoryEvents } =
        await import('../../../../src/mcp/handlers/task-handlers');
      const state = (await import('../../../../src/mcp/handlers/core-handlers')).getFleetState();

      if (state.router) {
        subscribeTrajectoryEvents(state.router!);
        // Second call should unsubscribe old + resubscribe without error
        expect(() => subscribeTrajectoryEvents(state.router!)).not.toThrow();
        unsubscribeTrajectoryEvents(state.router!);
      }
    });

    it('should handle unsubscribe when nothing was subscribed', async () => {
      const { unsubscribeTrajectoryEvents } =
        await import('../../../../src/mcp/handlers/task-handlers');
      const state = (await import('../../../../src/mcp/handlers/core-handlers')).getFleetState();

      if (state.router) {
        // Should not throw when no subscriptions exist
        expect(() => unsubscribeTrajectoryEvents(state.router!)).not.toThrow();
      }
    });
  });

  // --------------------------------------------------------------------------
  // Issue N2: generate-tests payload includes sourceFiles
  // --------------------------------------------------------------------------

  describe('Issue N2: generate-tests sourceFiles in payload', () => {
    beforeEach(() => {
      injectMockQueen();
    });

    // #1225: the domain handler refuses an empty sourceFiles, so the task used
    // to be accepted and then fail. It is refused up front instead.
    it('should refuse a generate-tests task without filePaths, saying what to pass', async () => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for the user service',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('no source files were given and the description names none');
      expect(result.error).toContain('Pass filePaths');
      expect(submit).not.toHaveBeenCalled();
    }, 30000);

    it('should forward filePaths into payload', async () => {
      const result = await handleTaskOrchestrate({
        task: 'Generate unit tests for auth module',
        filePaths: ['src/auth.ts', 'src/auth-utils.ts'],
        codeContext: 'export function login() { }',
      });

      expect(result.success).toBe(true);
      expect(result.data!.type).toBe('generate-tests');
      // Task was submitted successfully — the domain plugin received sourceFiles
    }, 30000);
  });

  // #1200: orchestrated coverage used to reach the coverage-analysis plugin
  // without coverageData and fail. It now runs the handler of
  // coverage_analyze_sublinear on the target it resolved.
  describe('Issue #1200: orchestrated coverage runs the coverage tool handler', () => {
    beforeEach(() => {
      injectMockQueen();
      executeCallerTask.mockClear();
    });

    it('submits a caller-owned task for the filePath and executes it', async () => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');
      // The test project root (AQE_PROJECT_ROOT) confines the target.
      const target = join(process.env.AQE_PROJECT_ROOT!, 'src', 'a.ts');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'export const a = 1;\n');

      const result = await handleTaskOrchestrate({ task: 'analyze coverage for src', filePaths: [target] });

      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.data!.type).toBe('analyze-coverage');
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({
        type: 'analyze-coverage',
        executionOwner: 'caller',
        targetDomains: ['coverage-analysis'],
        payload: expect.objectContaining({ target, detectGaps: true }),
      }));
      expect(executeCallerTask).toHaveBeenCalledTimes(1);
      expect(executeCallerTask).toHaveBeenCalledWith(expect.objectContaining({ type: 'analyze-coverage' }));
    }, 30000);

    it('refuses two targets without submitting anything', async () => {
      const queen = getFleetState().queen!;
      const submit = vi.spyOn(queen, 'submitTask');

      const result = await handleTaskOrchestrate({ task: 'analyze coverage', filePaths: ['src', 'tests'] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("task_orchestrate inferred 'analyze-coverage'");
      expect(submit).not.toHaveBeenCalled();
      expect(executeCallerTask).not.toHaveBeenCalled();
    }, 30000);
  });
});
