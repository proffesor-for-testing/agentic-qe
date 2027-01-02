/**
 * #1752: nested stage params must reach the step with their YAML shape.
 */

import { describe, expect, it, vi } from 'vitest';
import type { CLIContext } from '../../../src/cli/handlers/interfaces.js';
import { createWorkflowCommand } from '../../../src/cli/commands/workflow.js';
import { parsePipelineContent, validatePipeline } from '../../../src/cli/utils/workflow-parser.js';
import { WorkflowOrchestrator } from '../../../src/coordination/workflow-orchestrator.js';
import type { AgentCoordinator, EventBus, MemoryBackend } from '../../../src/kernel/interfaces.js';
import { ok } from '../../../src/shared/types/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const pipeline = (params: string): string => `name: visual
stages:
  - name: v
    command: aqe visual test
    params:
${params}
    timeout: 60
`;

const stageOf = (yaml: string) => {
  const result = parsePipelineContent(yaml);
  expect(result.errors).toEqual([]);
  return result.pipeline!.stages[0];
};

const runWorkflow = async (yaml: string, args: string[], calls: number) => {
  const dir = mkdtempSync(join(tmpdir(), 'aqe-1752-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const orchestrator = new WorkflowOrchestrator(
    { publish: vi.fn(async () => {}), subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) } as unknown as EventBus,
    { search: vi.fn(async () => []), set: vi.fn(async () => {}) } as unknown as MemoryBackend,
    {} as AgentCoordinator,
    { enableEventTriggers: false, persistExecutions: false },
  );
  try {
    const file = join(dir, 'pipeline.yaml');
    writeFileSync(file, yaml);
    await orchestrator.initialize();
    const action = vi.fn(async (_input: Record<string, unknown>) => ok({ status: 'measured' }));
    orchestrator.registerAction('visual-accessibility', 'runVisualTest', action);
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;

    await createWorkflowCommand({ workflowOrchestrator: orchestrator } as unknown as CLIContext, exit, async () => true)
      .parseAsync(['run', file, ...args], { from: 'user' });

    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(calls));
    return action.mock.calls.map(([input]) => input);
  } finally {
    await orchestrator.dispose();
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('pipeline stage params (#1752)', () => {
  it.each([
    ['a nested mapping', `      url: "http://x/"
      viewport:
        width: 800
        height: 600`, { url: 'http://x/', viewport: { width: 800, height: 600 } }],
    ['a list of mappings', `      viewports:
        - width: 800
          height: 600
        - width: 375
          height: 812`, { viewports: [{ width: 800, height: 600 }, { width: 375, height: 812 }] }],
    ['a list of flow mappings', '      viewports: [{ width: 800, height: 600 }]',
      { viewports: [{ width: 800, height: 600 }] }],
    ['a single list param', `      urls:
        - http://x/
        - http://y/`, { urls: ['http://x/', 'http://y/'] }],
  ])('keeps %s', (_label, params, expected) => {
    const stage = stageOf(pipeline(params));
    expect(stage.params).toEqual(expected);
    expect(stage.timeout).toBe(60);
  });

  it('delivers the nested value to the step action through `workflow run`', async () => {
    const yaml = pipeline('      viewports:\n        - width: 800\n          height: 600');
    expect(await runWorkflow(yaml, [], 1)).toEqual([{ viewports: [{ width: 800, height: 600 }] }]);
  });

  it('gives each stage its own value when two stages set the same param', async () => {
    const inputs = await runWorkflow(`name: visual
stages:
  - name: desktop
    command: aqe visual test
    params:
      viewport: { width: 800, height: 600 }
  - name: mobile
    command: aqe visual test
    depends_on: [desktop]
    params:
      viewport: { width: 375, height: 812 }
`, [], 2);
    expect(inputs).toEqual([
      { viewport: { width: 800, height: 600 } },
      { viewport: { width: 375, height: 812 } },
    ]);
  });

  it('lets a stage param win over `--params`, which conditions can still read', async () => {
    const yaml = `${pipeline('      viewport: { width: 800, height: 600 }')}    condition: { path: input.env, operator: eq, value: ci }\n`;
    const params = JSON.stringify({ env: 'ci', viewport: { width: 1, height: 1 } });
    expect(await runWorkflow(yaml, ['--params', params], 1)).toEqual([{ viewport: { width: 800, height: 600 } }]);
  });

  it('treats empty optional fields as unset', () => {
    const result = parsePipelineContent(`name: p
schedule:
triggers:
stages:
  - name: a
    command: aqe test execute
    params:
    depends_on:
    timeout:
    retry:
      max_attempts:
`);
    expect(result.errors).toEqual([]);
    expect(validatePipeline(result.pipeline!).errors).toEqual([]);
  });

  it.each([
    ['broken YAML, with its line', 'name: p\nschedule: */15 * * * *\nstages: []\n', /Invalid YAML syntax: .*line 2/],
    ['a key that could pollute prototypes', pipeline('      a:\n        __proto__: { x: 1 }'), /Unsafe YAML key: __proto__/],
    ['an unsafe key behind an alias', pipeline('      a: &k __proto__\n      *k : { x: 1 }'), /Unsafe YAML key: __proto__/],
    ['an unquoted glob, saying how to fix it', pipeline('      pattern: **/*.ts'), /alias "\*\*\/\*\.ts"\. Put quotes/],
    ['an unsafe key inside a typed collection', pipeline('      a: !!pairs [{ __proto__: 1 }]'), /Unsafe YAML key: __proto__/],
    ['an unquoted negated glob instead of blanking it', pipeline('      exclude: !src/**/*.ts'), /Unresolved tag: !src.*line 6/],
    ['triggers that are not a list', 'name: p\ntriggers:\n  push:\n    branches: [main]\nstages:\n  - command: aqe test execute\n', /"triggers" must be a list/],
    ['a trigger with an empty event', 'name: p\ntriggers:\n  - event:\nstages:\n  - command: aqe test execute\n', /"triggers" must be a list/],
    ['an empty depends_on entry', 'name: p\nstages:\n  - command: aqe test execute\n    depends_on:\n      -\n', /"depends_on" must be a list/],
    ['a schedule that is not a string', 'name: p\nschedule:\n  - cron: "0 2 * * *"\nstages:\n  - command: aqe test execute\n', /"schedule" must be a cron string/],
    ['nesting past the depth limit', pipeline(`      a: ${'['.repeat(20)}${']'.repeat(20)}`), /maximum depth/],
    ['an empty file', '', /must have a "name" field/],
    ['an empty stage entry', 'name: p\nstages:\n  -\n', /must have a "command" field/],
  ])('rejects %s', (_label, yaml, message) => {
    const result = parsePipelineContent(yaml);
    expect(result.success).toBe(false);
    expect(result.errors.join('\n')).toMatch(message);
  });
});
