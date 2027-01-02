/**
 * #1771: a stage `condition` reads `input` as that stage's own params layered over
 * the workflow-level input (`--params` / pipeline_run `input`), never params that
 * another stage set. Same rule for the CLI (`aqe workflow run`) and MCP (pipeline_load).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CLIContext } from '../../../src/cli/handlers/interfaces.js';
import { createWorkflowCommand } from '../../../src/cli/commands/workflow.js';
import { WorkflowOrchestrator } from '../../../src/coordination/workflow-orchestrator.js';
import { YamlPipelineLoader } from '../../../src/coordination/yaml-pipeline-loader.js';
import type { WorkflowContext } from '../../../src/coordination/workflow-types.js';
import type { AgentCoordinator, EventBus, MemoryBackend } from '../../../src/kernel/interfaces.js';
import { ok } from '../../../src/shared/types/index.js';

let orchestrator: WorkflowOrchestrator | undefined;
afterEach(async () => { await orchestrator?.dispose(); orchestrator = undefined; });

const makeOrchestrator = async () => {
  orchestrator = new WorkflowOrchestrator(
    { publish: vi.fn(async () => {}), subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) } as unknown as EventBus,
    { search: vi.fn(async () => []), set: vi.fn(async () => {}) } as unknown as MemoryBackend,
    {} as AgentCoordinator,
    { enableEventTriggers: false, persistExecutions: false },
  );
  await orchestrator.initialize();
  const seen: Array<{ input: Record<string, unknown>; contextInput: Record<string, unknown> }> = [];
  orchestrator.registerAction('visual-accessibility', 'runVisualTest', async (input, context: WorkflowContext) => {
    seen.push({ input: structuredClone(input), contextInput: structuredClone(context.input) });
    return ok({ done: true });
  });
  return { o: orchestrator, seen };
};

const finish = async (o: WorkflowOrchestrator, executionId: string) => {
  await vi.waitFor(() => expect(o.getWorkflowStatus(executionId)?.status).not.toBe('running'));
  return o.getWorkflowStatus(executionId)!;
};

// prod and dev share the `env` key; `inherit` has no params; `skipper` skips on its own value.
const mcpYaml = `id: envs
name: Envs
steps:
  - id: prod
    name: prod
    domain: visual-accessibility
    action: runVisualTest
    params: { env: prod }
    condition: { path: input.env, operator: eq, value: prod }
  - id: dev
    name: dev
    domain: visual-accessibility
    action: runVisualTest
    dependsOn: [prod]
    params: { env: dev }
    condition: { path: input.env, operator: eq, value: dev }
  - id: inherit
    name: inherit
    domain: visual-accessibility
    action: runVisualTest
    dependsOn: [dev]
    condition: { path: input.env, operator: eq, value: ci }
  - id: leak
    name: leak
    domain: visual-accessibility
    action: runVisualTest
    dependsOn: [inherit]
    condition: { path: input.env, operator: eq, value: dev }
  - id: skipper
    name: skipper
    domain: visual-accessibility
    action: runVisualTest
    dependsOn: [leak]
    params: { skip: true }
    skipCondition: { path: input.skip, operator: eq, value: true }
`;

const cliYaml = `name: envs
stages:
  - name: prod
    command: aqe visual test
    params: { env: prod }
    condition: { path: input.env, operator: eq, value: prod }
  - name: dev
    command: aqe visual test
    depends_on: [prod]
    params: { env: dev }
    condition: { path: input.env, operator: eq, value: dev }
  - name: inherit
    command: aqe visual test
    depends_on: [dev]
    condition: { path: input.env, operator: eq, value: ci }
  - name: leak
    command: aqe visual test
    depends_on: [inherit]
    condition: { path: input.env, operator: eq, value: dev }
`;

describe('stage conditions read their own params over the workflow input (#1771)', () => {
  it('MCP-loaded pipeline: each stage sharing a key sees its own value', async () => {
    const { o, seen } = await makeOrchestrator();
    const parsed = new YamlPipelineLoader().parse(mcpYaml);
    if (!parsed.success) throw parsed.error;
    expect(o.registerWorkflow(parsed.value).success).toBe(true);

    const started = await o.executeWorkflow('envs', { env: 'ci' });
    if (!started.success) throw started.error;
    const status = await finish(o, started.value);

    expect(status.status).toBe('completed');
    expect(status.completedSteps).toEqual(['prod', 'dev', 'inherit']);
    // `leak` has no env param of its own, so it sees the workflow input (ci), not dev's value.
    expect(status.skippedSteps).toEqual(['leak', 'skipper']);
    expect(seen.map(s => s.input)).toEqual([{ env: 'prod' }, { env: 'dev' }, {}]);
    // The action's context.input stays the workflow input; the layering is only for conditions.
    expect(seen.map(s => s.contextInput)).toEqual([{ env: 'ci' }, { env: 'ci' }, { env: 'ci' }]);
  });

  it('a stage param overrides the same workflow-input key for that stage only', async () => {
    const { o } = await makeOrchestrator();
    const parsed = new YamlPipelineLoader().parse(mcpYaml);
    if (!parsed.success) throw parsed.error;
    o.registerWorkflow(parsed.value);
    const started = await o.executeWorkflow('envs', { env: 'dev' });
    if (!started.success) throw started.error;
    const status = await finish(o, started.value);
    // prod/dev use their own values; inherit (ci) is skipped and leak now matches the input.
    expect(status.completedSteps).toEqual(['prod', 'dev', 'leak']);
    expect(status.skippedSteps).toEqual(['inherit', 'skipper']);
  });

  it('CLI `workflow run`: same result, and stage params no longer leak into --params', async () => {
    const { o, seen } = await makeOrchestrator();
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1771-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const file = join(dir, 'pipeline.yaml');
      writeFileSync(file, cliYaml);
      const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
      const execute = vi.spyOn(o, 'executeWorkflow');
      await createWorkflowCommand({ workflowOrchestrator: o } as unknown as CLIContext, exit, async () => true)
        .parseAsync(['run', file, '--params', '{"env":"ci"}'], { from: 'user' });
      expect(execute).toHaveBeenCalledWith('pipeline-envs', { env: 'ci' });
      const started = await execute.mock.results[0].value;
      if (!started.success) throw started.error;
      const status = await finish(o, started.value);
      expect(status.completedSteps).toEqual(['stage-prod', 'stage-dev', 'stage-inherit']);
      expect(status.skippedSteps).toEqual(['stage-leak']);
      expect(seen.map(s => s.input)).toEqual([{ env: 'prod' }, { env: 'dev' }, {}]);
      expect(seen.map(s => s.contextInput)).toEqual([{ env: 'ci' }, { env: 'ci' }, { env: 'ci' }]);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
