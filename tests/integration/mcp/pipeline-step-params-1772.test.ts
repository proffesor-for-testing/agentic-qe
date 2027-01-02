/**
 * #1772 / #1771 over the real MCP stdio server: pipeline_load keeps literal step params,
 * pipeline_validate rejects list-form params and collection tags, and each step condition
 * reads its own params layered over the pipeline_run input.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error -- plain .mjs harness shared with the MCP contract goldens
import { createEmptyFixture, removeFixture, startServer } from '../../../scripts/mcp-goldens/client.mjs';

const bundle = resolve('dist/mcp/bundle.js');

describe.skipIf(!existsSync(bundle) && !process.env.CI)('MCP pipeline step params over stdio (#1772, #1771)', () => {
  let root: string;
  let server: { initialize(): Promise<unknown>; stop(): Promise<void>; callTool(name: string, args: unknown, timeoutMs?: number): Promise<any> };

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const response = await server.callTool(name, args, 60_000);
    expect(response.error, `${name}: ${JSON.stringify(response.error)}`).toBeUndefined();
    return JSON.parse(response.result.content[0].text);
  };

  const runToEnd = async (yaml: string, input: Record<string, unknown>) => {
    const load = await call('pipeline_load', { yaml });
    expect(load.success, JSON.stringify(load)).toBe(true);
    const run = await call('pipeline_run', { pipelineId: load.data.pipelineId, input });
    expect(run.success, JSON.stringify(run)).toBe(true);
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = await call('pipeline_status', { executionId: run.data.executionId });
      if (status.data.status !== 'running') return status.data;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('pipeline did not finish');
  };

  beforeAll(async () => {
    root = createEmptyFixture(join(tmpdir(), 'aqe-1772-mcp'));
    server = startServer({ bundle, root });
    await server.initialize();
    const fleet = await call('fleet_init', { memoryBackend: 'memory', maxAgents: 2 });
    expect(fleet.success, JSON.stringify(fleet)).toBe(true);
  }, 90_000);

  afterAll(async () => {
    await server?.stop();
    if (root) removeFixture(root);
  }, 30_000);

  it('runs steps with their own literal params, and conditions see each step value', async () => {
    const gate = (id: string, env: string | undefined, when: string, after?: string) => `  - id: ${id}
    name: ${id}
    domain: quality-assessment
    action: gate-check${after ? `\n    dependsOn: [${after}]` : ''}
    params: { currentCoverage: 95, currentTestsPassingRate: 100, currentBugs: 0${env ? `, env: ${env}` : ''} }
    condition: { path: input.env, operator: eq, value: ${when} }
`;
    const yaml = `id: params-1772
name: Step params
steps:
${gate('prod', 'prod', 'prod')}${gate('dev', 'dev', 'dev', 'prod')}${gate('inherit', undefined, 'ci', 'dev')}${gate('leak', undefined, 'dev', 'inherit')}  - id: passed
    name: passed
    domain: quality-assessment
    action: gate-check
    dependsOn: [leak]
    params: { currentCoverage: 95, currentTestsPassingRate: 100, currentBugs: 0 }
    condition: { path: results.prod.passed, operator: eq, value: true }
`;
    const status = await runToEnd(yaml, { env: 'ci' });
    expect(status.status, JSON.stringify(status)).toBe('completed');
    // results.prod.passed is true only if the literal coverage params reached the gate.
    expect(status.completedSteps).toEqual(['prod', 'dev', 'inherit', 'passed']);
    expect(status.skippedSteps).toEqual(['leak']);
  }, 60_000);

  it.each([
    ['list-form params', '    params: [a, b]\n', "'params' must be a mapping of names to values, not a list"],
    ['a !!set tag', '    params:\n      names: !!set {a, b}\n', 'Unsupported YAML tag !!set'],
    ['a prototype key', '    params:\n      __proto__: { polluted: true }\n', 'Unsafe YAML key: __proto__'],
  ])('pipeline_validate rejects %s', async (_label, extra, message) => {
    const yaml = `id: bad\nname: Bad\nsteps:\n  - id: a\n    name: a\n    domain: quality-assessment\n    action: gate-check\n${extra}`;
    const result = await call('pipeline_validate', { yaml });
    expect(result.data.valid).toBe(false);
    expect(result.data.errors.join('\n')).toContain(message);
    expect((await call('pipeline_load', { yaml })).success).toBe(false);
  }, 30_000);
});
