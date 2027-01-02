/**
 * #1763: an agent whose only task failed reported agent status `completed`.
 * AgentCoordinator.stop() always set `completed`; the Queen's failure paths now
 * stop the task's agents with the `failed` outcome.
 */
import { describe, expect, it, vi } from 'vitest';
import { assignTaskToDomain, type QueenTaskContext } from '../../../src/coordination/queen-task-management.js';
import { createQueenMinCutBridge } from '../../../src/coordination/mincut/queen-integration.js';
import { DefaultAgentCoordinator } from '../../../src/kernel/agent-coordinator.js';
import type { QueenHealth, QueenTask } from '../../../src/coordination/queen-types.js';
import type { DomainPlugin, DomainTaskResult } from '../../../src/kernel/interfaces.js';
import { err, ok, type DomainEvent, type EventBus } from '../../../src/shared/types/index.js';

async function spawnAgent(coordinator: DefaultAgentCoordinator): Promise<string> {
  const spawned = await coordinator.spawn({ name: 'worker', domain: 'test-generation', type: 'task-worker', capabilities: [] });
  if (!spawned.success) throw spawned.error;
  return spawned.value;
}

describe('AgentCoordinator.stop outcome (#1763)', () => {
  it('ends a stopped agent `completed` by default', async () => {
    const coordinator = new DefaultAgentCoordinator();
    const agentId = await spawnAgent(coordinator);
    expect((await coordinator.stop(agentId)).success).toBe(true);
    expect(coordinator.getStatus(agentId)).toBe('completed');
  });

  it('ends a stopped agent `failed` when its work failed', async () => {
    const coordinator = new DefaultAgentCoordinator();
    const agentId = await spawnAgent(coordinator);
    expect((await coordinator.stop(agentId, 'failed')).success).toBe(true);
    expect(coordinator.getStatus(agentId)).toBe('failed');
    expect(coordinator.getActiveCount()).toBe(0);
  });

  it('does not change an agent that already stopped', async () => {
    const coordinator = new DefaultAgentCoordinator();
    const agentId = await spawnAgent(coordinator);
    await coordinator.stop(agentId, 'failed');
    expect((await coordinator.stop(agentId, 'completed')).success).toBe(false);
    expect(coordinator.getStatus(agentId)).toBe('failed');
  });
});

const task: QueenTask = {
  id: 'task-1763', type: 'generate-tests', priority: 'p1', targetDomains: ['test-generation'],
  payload: {}, timeout: 10000, createdAt: new Date(),
};

type Execute = NonNullable<DomainPlugin['executeTask']>;

async function runTask(execute: Execute) {
  const coordinator = new DefaultAgentCoordinator();
  const plugin = { executeTask: execute, canHandleTask: () => true } as unknown as DomainPlugin;
  const context = {
    config: { maxConcurrentTasks: 4 },
    tasks: new Map([[task.id, { taskId: task.id, task, status: 'queued', assignedAgents: [], retryCount: 0 }]]),
    taskQueue: new Map(), domainQueues: new Map(), domainLastActivity: new Map(),
    auditLogger: { logAssign: vi.fn(), logComplete: vi.fn(), logFail: vi.fn() },
    agentCoordinator: coordinator,
    domainPlugins: new Map([['test-generation', plugin]]),
    runningTaskCounter: 1, tasksReceived: 1, tasksCompleted: 0, tasksFailed: 0,
    taskDurations: { push: vi.fn() },
    tinyDancerRouter: null, domainBreakerRegistry: null, domainTeamManager: null, tierSelector: null,
    traceCollector: null, taskTraceContexts: new Map(), coExecutionRepo: null,
    requestAgentSpawn: () => coordinator.spawn({ name: 'worker', domain: 'test-generation', type: 'task-worker', capabilities: [] }),
    publishEvent: vi.fn(async () => {}),
    getDomainLoad: () => 0, getDomainHealth: () => undefined,
  };
  await assignTaskToDomain(context as unknown as QueenTaskContext, task, 'test-generation');
  const [agent] = coordinator.listAgents();
  return { agent, execution: context.tasks.get(task.id) };
}

const result = (success: boolean): DomainTaskResult => ({
  taskId: task.id, success, duration: 5, ...(success ? { data: {} } : { error: 'missing sourceFiles' }),
}) as DomainTaskResult;

describe('a task agent reflects its task outcome (#1763)', () => {
  it('is `failed` after the plugin reports a failed task', async () => {
    const { agent, execution } = await runTask(async (_request, onComplete) => {
      await onComplete(result(false));
      return ok(undefined);
    });
    expect(execution?.status).toBe('failed');
    expect(agent.status).toBe('failed');
  });

  it('is `completed` after the plugin reports a completed task', async () => {
    const { agent, execution } = await runTask(async (_request, onComplete) => {
      await onComplete(result(true));
      return ok(undefined);
    });
    expect(execution?.status).toBe('completed');
    expect(agent.status).toBe('completed');
  });

  it('is `failed`, not left `running`, when the plugin returns an error without reporting', async () => {
    const { agent, execution } = await runTask(async () => err(new Error('plugin rejected the task')));
    expect(execution?.status).toBe('failed');
    expect(agent.status).toBe('failed');
  });

  it('is `failed`, not left `running`, when the plugin throws', async () => {
    const { agent, execution } = await runTask(async () => { throw new Error('plugin crashed'); });
    expect(execution?.status).toBe('failed');
    expect(agent.status).toBe('failed');
  });
});

describe('fleet health after a failed task (#1763)', () => {
  function bridgeWithEvents(coordinator: DefaultAgentCoordinator) {
    const handlers = new Map<string, (event: DomainEvent) => Promise<void>>();
    const eventBus = {
      publish: vi.fn(async () => {}), unsubscribe: vi.fn(),
      subscribe: vi.fn((type: string, handler: (event: DomainEvent) => Promise<void>) => {
        handlers.set(type, handler);
        return { unsubscribe: vi.fn() };
      }),
    } as unknown as EventBus;
    const bridge = createQueenMinCutBridge(eventBus, coordinator, { persistData: false, autoUpdateFromEvents: true });
    const announce = (agentId: string, taskId?: string) => handlers.get('QueenAgentSpawned')!({
      type: 'QueenAgentSpawned',
      payload: { agentId, domain: 'test-generation', type: 'task-worker', capabilities: [], ...(taskId ? { taskId } : {}) },
    } as unknown as DomainEvent);
    return { bridge, announce };
  }
  const base = { status: 'healthy', issues: [] } as unknown as QueenHealth;

  it('drops the failed task agent and keeps the fleet healthy', async () => {
    const coordinator = new DefaultAgentCoordinator();
    const { bridge, announce } = bridgeWithEvents(coordinator);
    await bridge.initialize();
    const agentId = await spawnAgent(coordinator);
    await announce(agentId, 'task-1');

    await coordinator.stop(agentId, 'failed');
    const health = bridge.extendQueenHealth(base);

    expect(coordinator.getStatus(agentId)).toBe('failed');
    expect(health.status).toBe('healthy');
    expect(health.issues).toEqual([]);
    expect(bridge.getGraph().hasVertex(`agent:${agentId}`)).toBe(false);
    await bridge.dispose();
  });

  it('still degrades the fleet when a long-lived agent fails', async () => {
    const coordinator = new DefaultAgentCoordinator();
    const { bridge, announce } = bridgeWithEvents(coordinator);
    await bridge.initialize();
    const agentId = await spawnAgent(coordinator);
    await announce(agentId);

    await coordinator.stop(agentId, 'failed');
    const health = bridge.extendQueenHealth(base);

    expect(health.status).toBe('degraded');
    expect(health.issues.map(issue => issue.message)).toContain(`Agent ${agentId} (task-worker) failed`);
    expect(bridge.getGraph().hasVertex(`agent:${agentId}`)).toBe(true);
    await bridge.dispose();
  });
});
