/**
 * task_orchestrate takes a URL out of the free-text task and hands it to the
 * QCSD ideation workflow, whose first step fetches the page. Drive that path
 * through the real handler, workflow orchestrator and QCSD plugin: loopback,
 * private and metadata addresses are refused by default, and the page is
 * fetched only with the operator opt-in (and never for metadata).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const fleet = vi.hoisted(() => ({ orchestrator: null as unknown }));

vi.mock('../../../../src/mcp/handlers/core-handlers', () => ({
  isFleetInitialized: () => true,
  getFleetState: () => ({
    queen: { submitTask: vi.fn(), validateTaskExecutable: () => ({ success: true, value: undefined }) },
    workflowOrchestrator: fleet.orchestrator,
  }),
}));

vi.mock('../../../../src/mcp/services/task-router', () => ({
  getTaskRouter: async () => ({
    routeTask: async () => ({
      decision: {
        tier: 2,
        confidence: 0.8,
        rationale: 'test',
        complexityAnalysis: { overall: 0.3 },
        metadata: { decisionTimeMs: 1 },
      },
      tierInfo: { name: 'Haiku' },
      modelId: 'test-model',
      executionStrategy: 'direct',
      useAgentBooster: false,
    }),
  }),
}));

vi.mock('../../../../src/mcp/services/reasoning-bank-service', () => ({
  getReasoningBankService: async () => ({
    getExperienceGuidance: async () => null,
    searchPatternMatches: async () => [],
    getPatternSearchStatus: () => ({ mode: 'vector' }),
    getExperienceGuidanceStatus: () => null,
  }),
  startTaskTrajectory: vi.fn(),
  endTaskTrajectory: vi.fn(),
}));

import { handleTaskOrchestrate } from '../../../../src/mcp/handlers/task-handlers';
import { WorkflowOrchestrator } from '../../../../src/coordination/workflow-orchestrator';
import { QCSDIdeationPlugin } from '../../../../src/domains/requirements-validation/qcsd-ideation-plugin';
import { InMemoryEventBus } from '../../../../src/kernel/event-bus';
import { DefaultAgentCoordinator } from '../../../../src/kernel/agent-coordinator';
import type { MemoryBackend } from '../../../../src/kernel/interfaces';

function memoryBackend(): MemoryBackend {
  const store = new Map<string, unknown>();
  return {
    initialize: async () => {},
    dispose: async () => {},
    set: async (key: string, value: unknown) => { store.set(key, value); },
    get: async (key: string) => store.get(key),
    delete: async (key: string) => store.delete(key),
    has: async (key: string) => store.has(key),
    search: async () => [],
    vectorSearch: async () => [],
    storeVector: async () => {},
    count: async () => store.size,
    hasCodeIntelligenceIndex: async () => false,
  } as unknown as MemoryBackend;
}

let server: Server;
let port = 0;
let hits = 0;
let orchestrator: WorkflowOrchestrator;
let plugin: QCSDIdeationPlugin;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.setHeader('content-type', 'text/html');
    res.end('<html><head><title>admin</title></head><body>internal admin</body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(async () => {
  hits = 0;
  const memory = memoryBackend();
  orchestrator = new WorkflowOrchestrator(new InMemoryEventBus(), memory, new DefaultAgentCoordinator(), {
    maxConcurrentWorkflows: 10,
    defaultStepTimeout: 60000,
    defaultWorkflowTimeout: 600000,
    enableEventTriggers: false,
    persistExecutions: false,
  });
  plugin = new QCSDIdeationPlugin(memory);
  await plugin.initialize();
  await orchestrator.initialize();
  plugin.registerWorkflowActions(orchestrator);
  fleet.orchestrator = orchestrator;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await orchestrator.dispose();
  await plugin.dispose();
});

async function extractionStep(task: string) {
  const result = await handleTaskOrchestrate({ task });
  expect(result.success).toBe(true);
  const data = result.data as { taskId: string; status: string };
  expect(data.status).toBe('workflow-started');
  for (let i = 0; i < 100; i++) {
    const step = orchestrator.getWorkflowStatus(data.taskId)?.stepResults?.get('website-content-extraction');
    if (step && step.status !== 'running' && step.status !== 'pending') return step;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('website-content-extraction did not finish');
}

describe('task_orchestrate QCSD ideation website fetch', () => {
  it.each([
    ['loopback', () => `http://127.0.0.1:${port}/admin`],
    ['localhost', () => `http://localhost:${port}/admin`],
    ['mapped loopback', () => `http://[::ffff:127.0.0.1]:${port}/admin`],
    ['private', () => 'http://10.0.0.5/admin'],
    ['metadata', () => 'http://169.254.169.254/latest/meta-data/'],
  ])('refuses a %s URL taken from the task text by default', async (_label, url) => {
    const step = await extractionStep(`Run QCSD ideation assessment for ${url()}`);
    expect(step.status).toBe('failed');
    expect(String(step.error)).toMatch(/Blocked destination/);
    expect(hits).toBe(0);
  });

  it('fetches a loopback page only with AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const step = await extractionStep(`Run QCSD ideation assessment for http://127.0.0.1:${port}/admin`);
    expect(step.status).toBe('completed');
    expect(hits).toBe(1);
  });

  it('refuses a metadata URL even with the opt-in', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const step = await extractionStep('Run QCSD ideation assessment for http://[64:ff9b:1::a9fe:a9fe]/latest/');
    expect(step.status).toBe('failed');
    expect(String(step.error)).toMatch(/Blocked destination/);
  });
});
