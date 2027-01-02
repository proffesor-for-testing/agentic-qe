/**
 * #1772 item 3: an action that mutates its nested input must not change the
 * registered workflow definition or the input of a later execution.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CLIContext } from '../../../src/cli/handlers/interfaces.js';
import { createWorkflowCommand } from '../../../src/cli/commands/workflow.js';
import { WorkflowOrchestrator } from '../../../src/coordination/workflow-orchestrator.js';
import type { WorkflowContext, WorkflowDefinition } from '../../../src/coordination/workflow-types.js';
import type { AgentCoordinator, EventBus, MemoryBackend } from '../../../src/kernel/interfaces.js';
import { err, ok } from '../../../src/shared/types/index.js';

const original = () => ({ urls: ['http://x/'], viewports: [{ width: 800, height: 600 }] });

type Seen = Record<string, unknown>;
const mutate = (input: Record<string, unknown>) => {
  (input.urls as string[]).push('http://leak/');
  (input.viewports as Array<{ width: number }>)[0].width = 1;
};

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
  return orchestrator;
};

const run = async (o: WorkflowOrchestrator, id: string, input: Record<string, unknown> = {}) => {
  const started = await o.executeWorkflow(id, input);
  if (!started.success) throw started.error;
  await vi.waitFor(() => expect(o.getWorkflowStatus(started.value)?.status).not.toBe('running'));
  return o.getWorkflowStatus(started.value)!;
};

const workflow = (steps: WorkflowDefinition['steps']): WorkflowDefinition => ({
  id: 'wf-1772', name: 'wf', description: '', version: '1.0.0', steps,
});

describe('step params are isolated per execution (#1772)', () => {
  it('keeps the stored definition and later runs unchanged when an action mutates nested params', async () => {
    const o = await makeOrchestrator();
    const seen: Seen[] = [];
    o.registerAction('visual-accessibility', 'runVisualTest', async (input) => {
      seen.push(structuredClone(input)); mutate(input); return ok({ done: true });
    });
    expect(o.registerWorkflow(workflow([
      { id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest', params: original() },
    ])).success).toBe(true);

    expect((await run(o, 'wf-1772')).status).toBe('completed');
    expect((await run(o, 'wf-1772')).status).toBe('completed');

    expect(seen).toEqual([original(), original()]);
    expect(o.getWorkflow('wf-1772')!.steps[0].params).toEqual(original());
  });

  it('isolates the steps of a parallel group', async () => {
    const o = await makeOrchestrator();
    const seen: Seen[] = [];
    o.registerAction('visual-accessibility', 'runVisualTest', async (input) => {
      seen.push(structuredClone(input)); mutate(input); return ok({ done: true });
    });
    const shared = original();
    o.registerWorkflow(workflow([
      { id: 'a', name: 'a', domain: 'visual-accessibility', action: 'runVisualTest', params: shared },
      { id: 'b', name: 'b', domain: 'visual-accessibility', action: 'runVisualTest', params: shared },
    ]));

    expect((await run(o, 'wf-1772')).status).toBe('completed');
    expect((await run(o, 'wf-1772')).status).toBe('completed');

    expect(seen).toEqual([original(), original(), original(), original()]);
    expect(shared).toEqual(original());
  });

  it('gives a rollback action a fresh copy of rollback.input', async () => {
    const o = await makeOrchestrator();
    const seen: Seen[] = [];
    o.registerAction('visual-accessibility', 'runVisualTest', async () => err(new Error('boom')));
    o.registerAction('visual-accessibility', 'undo', async (input) => {
      seen.push(structuredClone(input)); mutate(input); return ok(undefined);
    });
    o.registerWorkflow(workflow([{
      id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest',
      rollback: { domain: 'visual-accessibility', action: 'undo', input: original() },
    }]));

    expect((await run(o, 'wf-1772')).status).toBe('failed');
    expect((await run(o, 'wf-1772')).status).toBe('failed');

    expect(seen).toEqual([original(), original()]);
    expect(o.getWorkflow('wf-1772')!.steps[0].rollback!.input).toEqual(original());
  });

  it('still lets inputMapping override a literal param', async () => {
    const o = await makeOrchestrator();
    const action = vi.fn(async (_input: Record<string, unknown>) => ok({}));
    o.registerAction('visual-accessibility', 'runVisualTest', action);
    o.registerWorkflow(workflow([{
      id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest',
      params: { ...original(), mode: 'literal' }, inputMapping: { mode: 'input.mode' },
    }]));

    await run(o, 'wf-1772', { mode: 'mapped' });
    expect(action.mock.calls[0][0]).toEqual({ ...original(), mode: 'mapped' });
  });

  it('fails the step with a clear error, without running the action, when params cannot be cloned', async () => {
    const o = await makeOrchestrator();
    const action = vi.fn(async (_input: Record<string, unknown>) => ok({}));
    o.registerAction('visual-accessibility', 'runVisualTest', action);
    o.registerWorkflow(workflow([{
      id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest',
      params: { callback: () => 1 },
    }]));

    const status = await run(o, 'wf-1772');
    expect(status.status).toBe('failed');
    expect(status.stepResults.get('s')?.error).toMatch(/^step_params_uncloneable: step 's'/);
    expect(action).not.toHaveBeenCalled();
  });

  it('logs and skips a rollback whose input cannot be cloned, keeping the step failure', async () => {
    const o = await makeOrchestrator();
    const undo = vi.fn(async () => ok(undefined));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    o.registerAction('visual-accessibility', 'runVisualTest', async () => err(new Error('boom')));
    o.registerAction('visual-accessibility', 'undo', undo);
    o.registerWorkflow(workflow([{
      id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest',
      rollback: { domain: 'visual-accessibility', action: 'undo', input: { callback: () => 1 } },
    }]));

    const status = await run(o, 'wf-1772');
    expect(status.stepResults.get('s')?.error).toBe('boom');
    expect(undo).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('Rollback failed for visual-accessibility.undo:', expect.anything());
    error.mockRestore();
  });

  it('keeps the collection types YAML tags produce (Map, Set, binary)', async () => {
    const o = await makeOrchestrator();
    const action = vi.fn(async (_input: Record<string, unknown>) => ok({}));
    o.registerAction('visual-accessibility', 'runVisualTest', action);
    const params = { map: new Map([['a', 1]]), set: new Set(['x']), bin: Buffer.from('hi') };
    o.registerWorkflow(workflow([{ id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest', params }]));

    expect((await run(o, 'wf-1772')).status).toBe('completed');
    const input = action.mock.calls[0][0];
    expect(input.map).toEqual(new Map([['a', 1]]));
    expect(input.set).toEqual(new Set(['x']));
    // structuredClone keeps the bytes but returns a plain Uint8Array, not a Buffer.
    expect(Buffer.from(input.bin as Uint8Array).toString()).toBe('hi');
    expect(input.map).not.toBe(params.map);
  });

  it('passes a class instance param as a plain object with the same fields', async () => {
    const o = await makeOrchestrator();
    const action = vi.fn(async (_input: Record<string, unknown>) => ok({}));
    o.registerAction('visual-accessibility', 'runVisualTest', action);
    class Viewport { constructor(public width: number) {} }
    o.registerWorkflow(workflow([{
      id: 's', name: 's', domain: 'visual-accessibility', action: 'runVisualTest', params: { vp: new Viewport(800) },
    }]));

    expect((await run(o, 'wf-1772')).status).toBe('completed');
    const vp = action.mock.calls[0][0].vp;
    expect(vp).toEqual({ width: 800 });
    expect(vp).not.toBeInstanceOf(Viewport);
  });

  it('keeps a CLI `workflow run` definition unchanged across runs, and out of context.input', async () => {
    const o = await makeOrchestrator();
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1772-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const seen: Seen[] = [];
    const contexts: Seen[] = [];
    const action = vi.fn(async (input: Record<string, unknown>, context: WorkflowContext) => {
      seen.push(structuredClone(input)); contexts.push(structuredClone(context.input));
      mutate(input); mutate(context.input);
      return ok({});
    });
    try {
      const file = join(dir, 'pipeline.yaml');
      writeFileSync(file, `name: visual
stages:
  - name: v
    command: aqe visual test
    params:
      urls: [http://x/]
      viewports:
        - width: 800
          height: 600
`);
      o.registerAction('visual-accessibility', 'runVisualTest', action);
      const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
      const cli = () => createWorkflowCommand({ workflowOrchestrator: o } as unknown as CLIContext, exit, async () => true)
        .parseAsync(['run', file], { from: 'user' });

      await cli();
      await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
      await cli();
      await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));

      expect(seen).toEqual([original(), original()]);
      // #1771: stage params are not copied into the workflow input any more.
      expect(contexts).toEqual([{}, {}]);
      expect(o.getWorkflow('pipeline-visual')!.steps[0].params).toEqual(original());
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
