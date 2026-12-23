/**
 * #1683: bad input to MCP tools is answered with a caller error that names the
 * parameter, never a raw JavaScript, Node or SQLite error.
 * #1684: a call that failed is reported as success: false (contract_validate
 * with an unreadable contract, task_submit with a task that already failed),
 * keeping the fields a client could read before in `data`.
 *
 * London school: the fleet, memory backend, router and queen are mocks, so
 * each test proves the bad input is refused before any collaborator runs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  memory: {
    set: vi.fn(async () => undefined),
    storeVector: vi.fn(async () => undefined),
    search: vi.fn(async () => [] as string[]),
    vectorSearch: vi.fn(async () => []),
  },
  routeTask: vi.fn(),
  submitTask: vi.fn(),
  getTaskStatus: vi.fn(),
}));

vi.mock('../../../../src/mcp/handlers/core-handlers', () => ({
  isFleetInitialized: () => true,
  getFleetState: () => ({
    kernel: { memory: mocks.memory },
    queen: {
      submitTask: mocks.submitTask,
      getTaskStatus: mocks.getTaskStatus,
      validateTaskExecutable: () => ({ success: true, value: undefined }),
    },
    workflowOrchestrator: null,
  }),
}));

vi.mock('../../../../src/learning/real-embeddings.js', () => ({
  computeRealEmbedding: async () => [0.1, 0.2],
}));

vi.mock('../../../../src/mcp/services/task-router', () => ({
  getTaskRouter: async () => ({ routeTask: mocks.routeTask }),
}));

import { handleMemoryQuery, handleMemoryStore } from '../../../../src/mcp/handlers/memory-handlers';
import { handleModelRoute } from '../../../../src/mcp/handlers/model-route-handlers';
import { handleTaskOrchestrate } from '../../../../src/mcp/handlers/task-orchestrate-handler';
import { handleTaskSubmit } from '../../../../src/mcp/handlers/task-handlers';
import {
  contractValidateConfig,
  testExecuteConfig,
  testGenerateConfig,
} from '../../../../src/mcp/handlers/domain-handler-configs';
import { isCallerInputError } from '../../../../src/shared/error-utils';

/** Text that only a JavaScript/SQL internal would produce. */
const INTERNAL = /is not a function|Cannot read propert|constraint failed|argument must be of type/;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('#1683 memory_query', () => {
  it.each([
    ['pattern', { pattern: 12345 }],
    ['namespace', { pattern: '*', namespace: 7 }],
  ])('rejects a non-string %s with a caller error naming it', async (field, params) => {
    const result = await handleMemoryQuery(params as never);

    expect(result.success).toBe(false);
    expect(result.error).toBe(`Invalid memory_query params: '${field}' must be a string`);
    expect(result.error).not.toMatch(INTERNAL);
    expect(mocks.memory.search).not.toHaveBeenCalled();
    expect(mocks.memory.vectorSearch).not.toHaveBeenCalled();
  });
});

describe('#1683 memory_store', () => {
  it('names both missing parameters for an empty call and writes nothing', async () => {
    const result = await handleMemoryStore({} as never);

    expect(result).toEqual({
      success: false,
      error: "Invalid memory_store params: 'key' is required (non-empty string); 'value' is required",
    });
    expect(mocks.memory.set).not.toHaveBeenCalled();
  });

  it.each([
    ['a blank key', { key: '  ', value: 1 }, "'key' is required (non-empty string)"],
    ['a numeric key', { key: 5, value: 1 }, "'key' is required (non-empty string)"],
    ['a missing value', { key: 'k' }, "'value' is required"],
    ['a numeric namespace', { key: 'k', value: 1, namespace: 3 }, "'namespace' must be a string"],
  ])('rejects %s', async (_label, params, message) => {
    const result = await handleMemoryStore(params as never);

    expect(result.success).toBe(false);
    expect(result.error).toBe(`Invalid memory_store params: ${message}`);
    expect(mocks.memory.set).not.toHaveBeenCalled();
  });

  it('still stores a valid entry (a null value is a value)', async () => {
    const result = await handleMemoryStore({ key: 'k', value: null, namespace: 'ns' } as never);

    expect(result.success).toBe(true);
    expect(mocks.memory.set).toHaveBeenCalledWith('ns:k', null, expect.anything());
  });
});

describe('#1683 model_route and task_orchestrate', () => {
  it.each([
    ['missing', {}],
    ['blank', { task: '   ' }],
    ['not a string', { task: 42 }],
  ])('model_route rejects a %s task before routing', async (_label, params) => {
    const result = await handleModelRoute(params as never);

    expect(result).toEqual({ success: false, error: "Invalid model_route params: 'task' is required (non-empty string)" });
    expect(mocks.routeTask).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {}],
    ['null', { task: null }],
    ['not a string', { task: ['x'] }],
  ])('task_orchestrate rejects a %s task before routing or submitting', async (_label, params) => {
    const result = await handleTaskOrchestrate(params as never);

    expect(result).toEqual({ success: false, error: "Invalid task_orchestrate params: 'task' is required (a string description)" });
    expect(mocks.routeTask).not.toHaveBeenCalled();
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });
});

describe('#1683 test_execute_parallel and test_generate_enhanced payloads', () => {
  const thrownBy = (fn: () => unknown): unknown => {
    try { fn(); } catch (error) { return error; }
    return undefined;
  };

  it.each([
    ['a string', 'not-a-array'],
    ['an array with a non-string', ['a.test.ts', 3]],
  ])('test_execute_parallel refuses testFiles that is %s as a caller error', (_label, testFiles) => {
    const error = thrownBy(() => testExecuteConfig.mapToPayload({ testFiles } as never, null));

    expect(isCallerInputError(error)).toBe(true);
    expect((error as Error).message).toBe('testFiles must be an array of test file paths.');
  });

  it('test_execute_parallel keeps a valid testFiles list', () => {
    expect(testExecuteConfig.mapToPayload({ testFiles: ['a.test.ts'] } as never, null).testFiles).toEqual(['a.test.ts']);
  });

  it('test_generate_enhanced refuses a non-string sourceCode as a caller error', () => {
    const error = thrownBy(() => testGenerateConfig.mapToPayload({ sourceCode: 12345 } as never, null));

    expect(isCallerInputError(error)).toBe(true);
    expect((error as Error).message).toBe('sourceCode must be a string.');
  });

  it('test_generate_enhanced keeps a string sourceCode', () => {
    const payload = testGenerateConfig.mapToPayload({ sourceCode: 'export const a = 1;' } as never, null);
    expect(payload.sourceCode).toBe('export const a = 1;');
  });
});

describe('#1684 contract_validate', () => {
  it('reports an unreadable contract as a caller failure with its error', () => {
    expect(contractValidateConfig.callerFailure!({
      valid: false,
      error: 'Could not read or parse contract file: Cannot read contracts/missing.json: not-found',
      contractUnreadable: true,
    })).toBe('Could not read or parse contract file: Cannot read contracts/missing.json: not-found');
  });

  it('keeps a contract that was read but is invalid as a validation verdict', () => {
    expect(contractValidateConfig.callerFailure!({
      valid: false,
      error: 'Could not read or parse contract file: invalid JSON',
    })).toBeUndefined();
    expect(contractValidateConfig.callerFailure!({ valid: true })).toBeUndefined();
  });
});

describe('#1684 task_submit', () => {
  const execution = (status: string, error?: string) => ({
    taskId: 'task_1', status, error, assignedDomain: 'test-generation',
  });

  beforeEach(() => {
    mocks.submitTask.mockResolvedValue({ success: true, value: 'task_1' });
  });

  it('reports a task that already failed as success: false and keeps the task fields', async () => {
    mocks.getTaskStatus.mockReturnValue(execution('failed', 'Invalid generate-tests payload: missing sourceFiles'));

    const result = await handleTaskSubmit({ type: 'generate-tests', payload: { sourceFiles: [] } } as never);

    expect(result).toEqual({
      success: false,
      error: 'Invalid generate-tests payload: missing sourceFiles',
      data: {
        taskId: 'task_1',
        type: 'generate-tests',
        priority: 'p1',
        status: 'failed',
        error: 'Invalid generate-tests payload: missing sourceFiles',
        assignedDomain: 'test-generation',
      },
    });
  });

  it('names the task when a failed task carries no error text', async () => {
    mocks.getTaskStatus.mockReturnValue(execution('failed'));

    const result = await handleTaskSubmit({ type: 'generate-tests' } as never);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Task task_1 failed');
  });

  it.each(['queued', 'running', 'completed'])('keeps success: true for a %s task', async (status) => {
    mocks.getTaskStatus.mockReturnValue(execution(status));

    const result = await handleTaskSubmit({ type: 'generate-tests' } as never);

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ taskId: 'task_1', status });
  });
});
