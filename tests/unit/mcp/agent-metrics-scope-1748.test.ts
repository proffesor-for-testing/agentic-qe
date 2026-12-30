/**
 * #1748: agent_metrics reports the requested agent's task stats, and fleet
 * counts only under a fleet-scoped field.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { handleAgentSpawn, handleAgentMetrics, handleAgentStatus } from '../../../src/mcp/handlers/agent-handlers';
import { handleFleetInit, disposeFleet, getFleetState } from '../../../src/mcp/handlers/core-handlers';
import { handleTaskSubmit } from '../../../src/mcp/handlers/task-handlers';
import type { TaskExecution } from '../../../src/coordination/queen-types';
import { resetUnifiedPersistence } from '../../../src/kernel/unified-persistence';

async function spawnedAgentId(domain: 'test-generation' | 'test-execution' = 'test-generation'): Promise<string> {
  const spawnResult = await handleAgentSpawn({ domain });
  return spawnResult.data!.agentId;
}

const at = (ms: number): Date => new Date(1_700_000_000_000 + ms);

function execution(agentId: string, status: TaskExecution['status'], durationMs?: number): TaskExecution {
  return {
    taskId: `t-${agentId}-${status}-${durationMs ?? 'open'}`,
    task: {} as TaskExecution['task'],
    status,
    assignedAgents: [agentId],
    startedAt: at(0),
    completedAt: durationMs === undefined ? undefined : at(durationMs),
    retryCount: 0,
  };
}

describe('agent_metrics scope (#1748)', () => {
  beforeEach(async () => {
    await handleFleetInit({ memoryBackend: 'memory' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeFleet();
    resetUnifiedPersistence();
  });

  it('reports fleet counts under a fleet-scoped field, not at the top level', async () => {
    await spawnedAgentId('test-execution');
    const agentId = await spawnedAgentId();

    const result = await handleAgentMetrics({ agentId });

    expect(result.success).toBe(true);
    expect(result.data!.fleet).toEqual({
      scope: 'fleet',
      totalAgents: 2,
      activeAgents: 2,
      idleAgents: 0,
      completedAgents: 0,
      failedAgents: 0,
      utilization: 1,
    });
    for (const key of ['totalAgents', 'activeAgents', 'idleAgents', 'failedAgents', 'utilization']) {
      expect(result.data).not.toHaveProperty(key);
    }
  });

  it('omits fleet counts when only task metrics are requested', async () => {
    const result = await handleAgentMetrics({ agentId: await spawnedAgentId(), metric: 'tasks' });

    expect(result.data!.taskStats).toBeDefined();
    expect(result.data!.fleet).toBeUndefined();
  });

  it("counts only the requested agent's tasks", async () => {
    const busy = await spawnedAgentId();
    const idle = await spawnedAgentId();
    vi.spyOn(getFleetState().queen!, 'listTasks').mockReturnValue([
      execution(busy, 'completed', 100),
      execution(busy, 'completed', 300),
      execution(busy, 'failed', 50),
      execution(busy, 'running'),
      execution(busy, 'cancelled'),
      execution('someone-else', 'completed', 999),
      execution('someone-else', 'failed', 1),
    ]);

    const b = await handleAgentMetrics({ agentId: busy });
    const i = await handleAgentMetrics({ agentId: idle });

    expect(b.data!.taskStats).toEqual({ scope: 'agent', completed: 2, failed: 1, inProgress: 1, averageDuration: 200 });
    expect(i.data!.taskStats).toEqual({ scope: 'agent', completed: 0, failed: 0, inProgress: 0, averageDuration: null });

    const status = await handleAgentStatus({ agentId: busy });
    expect(status.data!.performance).toEqual({ tasksCompleted: 2, averageTime: 200, successRate: 2 / 3 });
  });

  it('a completed task without timestamps is counted but not averaged', async () => {
    const agentId = await spawnedAgentId();
    vi.spyOn(getFleetState().queen!, 'listTasks').mockReturnValue([
      { ...execution(agentId, 'completed', 100), startedAt: undefined },
    ]);

    const r = await handleAgentMetrics({ agentId });

    expect(r.data!.taskStats).toMatchObject({ completed: 1, averageDuration: null });
    const status = await handleAgentStatus({ agentId });
    expect(status.data!.performance).toEqual({ tasksCompleted: 1, averageTime: null, successRate: 1 });
  });

  it('an idle agent does not inherit a real failed task from another agent', async () => {
    const idle = await spawnedAgentId();
    // Fails payload validation at once; the Queen still assigns it to its own agent.
    const submit = await handleTaskSubmit({ type: 'generate-tests', payload: {} });
    const ran = getFleetState().queen!.getTaskStatus(submit.data!.taskId)!;
    expect(ran.status).toBe('failed');
    const worker = ran.assignedAgents[0];
    expect(worker).toBeDefined();
    expect(worker).not.toBe(idle);

    const w = await handleAgentMetrics({ agentId: worker });
    const i = await handleAgentMetrics({ agentId: idle });

    expect(w.data!.taskStats).toMatchObject({ scope: 'agent', completed: 0, failed: 1 });
    expect(i.data!.taskStats).toMatchObject({ scope: 'agent', completed: 0, failed: 0, inProgress: 0 });
    const workerStatus = await handleAgentStatus({ agentId: worker });
    const idleStatus = await handleAgentStatus({ agentId: idle });
    expect(workerStatus.data!.performance).toEqual({ tasksCompleted: 0, averageTime: null, successRate: 0 });
    expect(idleStatus.data!.performance).toEqual({ tasksCompleted: 0, averageTime: null, successRate: null });
    expect(getFleetState().queen!.getMetrics().tasksFailed).toBe(1);
    // The worker that ran the task is counted by its real status, not as idle.
    expect(i.data!.fleet).toMatchObject({ totalAgents: 2, activeAgents: 1, idleAgents: 0 });
    expect(i.data!.fleet!.completedAgents + i.data!.fleet!.failedAgents).toBe(1);
  });

  it('drops a finished task from taskStats once the Queen cleans it up (retention window)', async () => {
    const submit = await handleTaskSubmit({ type: 'generate-tests', payload: {} });
    const queen = getFleetState().queen!;
    const worker = queen.getTaskStatus(submit.data!.taskId)!.assignedAgents[0];
    expect((await handleAgentMetrics({ agentId: worker })).data!.taskStats!.failed).toBe(1);

    expect(queen.cleanupCompletedTasks(-1)).toBeGreaterThanOrEqual(1);

    expect((await handleAgentMetrics({ agentId: worker })).data!.taskStats).toMatchObject({ completed: 0, failed: 0 });
  });
});
