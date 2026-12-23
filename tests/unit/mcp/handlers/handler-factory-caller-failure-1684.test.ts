/**
 * #1684: a domain task can complete while its data says the caller's input
 * could not be used (contract_validate with a missing contract file). The
 * handler reports that call as success: false with the error, keeps the mapped
 * fields in `data` (marked callerError), and records no learning for it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDomainHandler,
  resetLearningEngine,
  resetTaskExecutor,
  type BaseHandlerResult,
} from '../../../../src/mcp/handlers/handler-factory';
import * as coreHandlers from '../../../../src/mcp/handlers/core-handlers';
import * as taskRouter from '../../../../src/mcp/services/task-router';
import { ok } from '../../../../src/shared/types';

const capture = {
  startCapture: vi.fn(() => 'exp-1'),
  recordStep: vi.fn(),
  completeCapture: vi.fn(async () => ({ success: false })),
};
const engine = {
  initialize: vi.fn(async () => undefined),
  dispose: vi.fn(async () => undefined),
  searchPatterns: vi.fn(async () => ok([])),
  recordOutcome: vi.fn(async () => ok(undefined)),
  getExperienceCaptureService: vi.fn(() => capture),
};

vi.mock('../../../../src/mcp/handlers/core-handlers', () => ({ isFleetInitialized: vi.fn(), getFleetState: vi.fn() }));
vi.mock('../../../../src/mcp/services/task-router', () => ({ getTaskRouter: vi.fn() }));
vi.mock('../../../../src/coordination/task-executor', () => ({ createTaskExecutor: vi.fn() }));
vi.mock('../../../../src/learning/aqe-learning-engine', () => ({ createAQELearningEngine: vi.fn(() => engine) }));
vi.mock('../../../../src/feedback/feedback-loop.js', () => ({
  createInitializedFeedbackLoop: vi.fn(async () => null),
  getQualityFeedbackLoop: vi.fn(() => null),
}));

interface Result extends BaseHandlerResult { valid: boolean; error?: string }

const queen = {
  submitTask: vi.fn(async () => ({ success: true, value: 'task-1' })),
  getTaskStatus: vi.fn(() => ({ task: { id: 'task-1' } })),
};
const executor = { execute: vi.fn(), setQualityFeedbackLoop: vi.fn() };

const handler = createDomainHandler<{ contractPath: string; saveResults?: boolean }, Result>({
  domain: 'contract-testing',
  taskType: 'validate-contracts',
  buildTaskDescription: (p) => `validate ${p.contractPath}`,
  mapToPayload: (p) => ({ contractPath: p.contractPath }),
  mapToResult: (taskId, d, duration) => ({
    taskId, status: 'completed', duration, valid: d.valid === true,
    ...(typeof d.error === 'string' ? { error: d.error } : {}),
  }),
  callerFailure: (d) => (d.unreadable === true ? String(d.error) : undefined),
});

async function run(data: Record<string, unknown>) {
  executor.execute.mockResolvedValueOnce({ success: true, duration: 5, data });
  const result = await handler({ contractPath: 'contracts/x.json', saveResults: false });
  await new Promise((r) => setTimeout(r, 20));
  return result;
}

describe('#1684 handler factory: caller failure found in a completed task', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    resetTaskExecutor();
    resetLearningEngine();
    vi.mocked(coreHandlers.isFleetInitialized).mockReturnValue(true);
    vi.mocked(coreHandlers.getFleetState).mockReturnValue({ queen, kernel: { memory: {} } } as never);
    vi.mocked(taskRouter.getTaskRouter).mockResolvedValue({
      routeTask: vi.fn(async () => ({ decision: { tier: 2 } })),
    } as never);
    const { createTaskExecutor } = await import('../../../../src/coordination/task-executor');
    vi.mocked(createTaskExecutor).mockReturnValue(executor as never);
  });

  it('reports success: false with the error and keeps the mapped fields in data', async () => {
    const result = await run({ valid: false, error: 'Cannot read contracts/x.json: not-found', unreadable: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Cannot read contracts/x.json: not-found');
    expect(result.data).toMatchObject({
      taskId: 'task-1',
      status: 'completed',
      valid: false,
      error: 'Cannot read contracts/x.json: not-found',
      callerError: true,
    });
  });

  it('records no learning outcome or experience for the caller failure', async () => {
    await run({ valid: false, error: 'Cannot read contracts/x.json: not-found', unreadable: true });

    expect(engine.recordOutcome).not.toHaveBeenCalled();
    expect(capture.completeCapture).not.toHaveBeenCalled();
  });

  it('keeps success: true when the hook finds no caller failure', async () => {
    const result = await run({ valid: false, error: 'invalid JSON' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ valid: false, error: 'invalid JSON' });
    expect((result.data as unknown as Record<string, unknown>).callerError).toBeUndefined();
    // The same run without a caller failure is captured, so the test above is not vacuous.
    expect(capture.completeCapture).toHaveBeenCalled();
  });
});
