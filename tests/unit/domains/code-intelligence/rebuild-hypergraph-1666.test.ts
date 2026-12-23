/**
 * #1666: the hypergraph rebuild `aqe code index` runs after indexing is a
 * public coordinator step, so the MCP code_index handler can run the same
 * step. `index()` (the CLI path) still runs it on the files it indexed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeIntelligenceCoordinator } from '../../../../src/domains/code-intelligence/coordinator';
import {
  createCoordinatorTestContext,
  resetTestContext,
  type CoordinatorTestContext,
} from '../coordinator-test-utils';

describe('CodeIntelligenceCoordinator.rebuildHypergraph (#1666)', () => {
  const cwd = process.cwd();
  let project: string;
  let ctx: CoordinatorTestContext;
  let coordinator: CodeIntelligenceCoordinator | undefined;

  const src = (name: string) => path.join(project, 'src', name);

  async function create(enableHypergraph: boolean): Promise<CodeIntelligenceCoordinator> {
    coordinator = new CodeIntelligenceCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      enableLearning: false,
      publishEvents: false,
      enableSONA: false,
      enableGNN: false,
      enableHypergraph,
      hypergraphDbPath: path.join(project, 'hypergraph.db'),
      enableMinCutAwareness: false,
      enableConsensus: false,
      enableMetricCollector: false,
    } as never);
    await coordinator.initialize();
    return coordinator;
  }

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1666-')));
    fs.mkdirSync(path.join(project, 'src'));
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"p"}\n');
    fs.writeFileSync(src('math.ts'), 'export function add(a: number, b: number): number { return a + b; }\n');
    fs.writeFileSync(
      src('math.test.ts'),
      "import { add } from './math';\nimport { it, expect } from 'vitest';\nit('adds', () => { expect(add(1, 2)).toBe(3); });\n",
    );
    process.chdir(project);
    vi.stubEnv('AQE_PROJECT_ROOT', project);
    ctx = createCoordinatorTestContext();
  });

  afterEach(async () => {
    await coordinator?.dispose();
    coordinator = undefined;
    resetTestContext(ctx);
    process.chdir(cwd);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('builds the hypergraph and its test coverage, so impacted tests are found', async () => {
    const c = await create(true);

    const summary = await c.rebuildHypergraph([src('math.ts'), src('math.test.ts')]);

    expect(summary).toEqual({ status: 'rebuilt', files: 2, warnings: [] });
    const impacted = await c.findImpactedTestsFromHypergraph([src('math.ts')]);
    expect(impacted.success).toBe(true);
    if (impacted.success) expect(impacted.value.map((n) => n.filePath)).toContain(src('math.test.ts'));
  });

  it('reports the hypergraph as disabled, without building, when it is turned off', async () => {
    const c = await create(false);

    expect(await c.rebuildHypergraph([src('math.ts')])).toEqual({ status: 'disabled', files: 0, warnings: [] });
  });

  it('reports an empty rebuild when no file yields code to build from', async () => {
    const c = await create(true);
    const build = vi.spyOn(c.getHypergraph()!, 'buildFromIndexResult');

    expect(await c.rebuildHypergraph([src('missing.ts')])).toEqual({ status: 'empty', files: 0, warnings: [] });
    expect(build).not.toHaveBeenCalled();
  });

  it('returns a warning instead of throwing when the build fails', async () => {
    const c = await create(true);
    vi.spyOn(c.getHypergraph()!, 'buildFromIndexResult').mockRejectedValue(new Error('database is locked'));

    expect(await c.rebuildHypergraph([src('math.ts')])).toEqual({
      status: 'failed',
      files: 0,
      warnings: ['Hypergraph rebuild skipped: database is locked'],
    });
  });

  it('keeps the built graph and warns when only the test-coverage synthesis fails', async () => {
    const c = await create(true);
    vi.spyOn(c.getHypergraph()!, 'synthesizeTestCoverage').mockRejectedValue(new Error('boom'));

    expect(await c.rebuildHypergraph([src('math.ts')])).toEqual({
      status: 'rebuilt',
      files: 1,
      warnings: ['Test coverage synthesis skipped: boom'],
    });
  });

  it('index() (the `aqe code index` path) rebuilds the hypergraph from the files it indexed', async () => {
    const c = await create(true);
    const rebuild = vi.spyOn(c, 'rebuildHypergraph');

    const result = await c.index({ paths: [src('math.ts'), src('math.test.ts')] });

    expect(result.success).toBe(true);
    expect(rebuild).toHaveBeenCalledWith([src('math.ts'), src('math.test.ts')]);
    const impacted = await c.findImpactedTestsFromHypergraph([src('math.ts')]);
    expect(impacted.success && impacted.value.map((n) => n.filePath)).toContain(src('math.test.ts'));
  });
});
