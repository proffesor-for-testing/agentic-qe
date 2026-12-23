/**
 * #1681: tools must not return invented results on empty or invalid input.
 *
 * Covers the three paths below the MCP tools that are not unit-tested
 * elsewhere: requirements_validate's missing file, the test scheduler's
 * runner resolution (never npx), and qe/tests/schedule's verdict when no
 * phase could run. qx/analyze, visual/compare, memory_share and
 * agent_metrics are covered next to their existing tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const seam = vi.hoisted(() => ({ spawn: vi.fn(), runTestPipeline: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: seam.spawn,
}));
vi.mock('../../../src/test-scheduling/index.js', () => ({ runTestPipeline: seam.runTestPipeline }));
vi.mock('../../../src/mcp/tools/base.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/mcp/tools/base.js')>()),
  getMemoryBackend: vi.fn().mockResolvedValue({}),
}));

import { registerRequirementsHandlers } from '../../../src/coordination/handlers/requirements-handlers';
import type { InstanceTaskHandler } from '../../../src/coordination/handlers/handler-types';
import { VitestPhaseExecutor } from '../../../src/test-scheduling/executors/vitest-executor';
import { TestScheduleTool } from '../../../src/mcp/tools/test-execution/schedule';
import type { PhaseResult, TestPhase } from '../../../src/test-scheduling/interfaces';

const PHASE = {
  id: 'unit', name: 'Unit Tests', testTypes: ['unit'], testPatterns: ['src/a.test.ts'],
  thresholds: { minPassRate: 1, maxFlakyRatio: 1, minCoverage: 0 },
  parallelism: 0, timeoutMs: 5000, failFast: false,
} as unknown as TestPhase;

describe('requirements_validate: a missing requirementsPath is a caller error (#1681)', () => {
  const handlers = new Map<string, InstanceTaskHandler>();
  registerRequirementsHandlers({ registerHandler: (type: string, fn: InstanceTaskHandler) => handlers.set(type, fn) } as never);
  const run = async (requirementsPath: string) =>
    (await handlers.get('validate-requirements')!({ payload: { requirementsPath } } as never)) as
      { success: boolean; value?: { requirementsAnalyzed: number }; error?: Error };
  let root: string;
  const savedRoot = process.env.AQE_PROJECT_ROOT;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1681-req-')));
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'login.md'), '# Login\nThe user can log in.\n');
    process.env.AQE_PROJECT_ROOT = root;
  });

  afterEach(() => {
    process.env.AQE_PROJECT_ROOT = savedRoot;
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses a path that does not exist instead of reporting an empty, completed validation', async () => {
    const missing = join(root, 'docs', 'missing.md');
    const result = await run(missing);

    expect(result.success).toBe(false);
    expect(result.value).toBeUndefined();
    expect(result.error?.message).toContain(`${missing} (not-found)`);
  });

  it('still inventories an existing requirements file', async () => {
    const result = await run(join(root, 'docs', 'login.md'));

    expect(result.success).toBe(true);
    expect(result.value!.requirementsAnalyzed).toBe(1);
  });
});

describe('VitestPhaseExecutor never downloads a runner (#1681)', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1681-runner-')));
    // Stop findPackageBin's upward walk from seeing a vitest above the fixture.
    mkdirSync(join(root, '.git'));
    seam.spawn.mockReset();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function fakeChild() {
    const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
    setImmediate(() => child.emit('close', 1));
    return child;
  }

  it('reports the phase as not run and spawns nothing when vitest is not installed', async () => {
    const executor = new VitestPhaseExecutor({ cwd: join(root, 'missing-project') });

    const result = await executor.execute(PHASE);

    expect(result.success).toBe(false);
    expect(result.totalTests).toBe(0);
    expect(result.error).toMatch(/vitest is not installed in .*nothing was run and nothing was downloaded/);
    expect(seam.spawn).not.toHaveBeenCalled();
    expect(await executor.isReady()).toBe(false);
    expect(seam.spawn).not.toHaveBeenCalled();
  });

  it('runs the project-installed vitest with node, not npx', async () => {
    const pkg = join(root, 'node_modules', 'vitest');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: './vitest.mjs' } }));
    writeFileSync(join(pkg, 'vitest.mjs'), '');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.test.ts'), '');
    seam.spawn.mockImplementation(fakeChild);

    await new VitestPhaseExecutor({ cwd: root }).execute(PHASE);

    expect(seam.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = seam.spawn.mock.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toBe(join(pkg, 'vitest.mjs'));
    expect(args[1]).toBe('run');
    expect(args).not.toContain('npx');
    expect(opts.shell).toBe(false);
  });
});

describe('qe/tests/schedule reports phases that could not run (#1681)', () => {
  const phase = (over: Partial<PhaseResult>): PhaseResult => ({
    phaseId: 'unit', phaseName: 'Unit Tests', success: true, passRate: 1, flakyRatio: 0, coverage: 0,
    durationMs: 5, totalTests: 2, passed: 2, failed: 0, skipped: 0, testResults: [], flakyTests: [], ...over,
  });
  const pipeline = (phaseResults: PhaseResult[]) => ({
    phaseResults, selectedTests: [], ranAllTests: true, flakyAnalysis: {}, ciEnvironment: {}, totalDurationMs: 7,
  });

  beforeEach(() => seam.runTestPipeline.mockReset());

  it('fails, naming the reason, when no phase could run', async () => {
    seam.runTestPipeline.mockResolvedValue(pipeline([
      phase({ success: false, totalTests: 0, passed: 0, passRate: 0, error: 'vitest is not installed in /p; nothing was run and nothing was downloaded.' }),
    ]));

    const result = await new TestScheduleTool().invoke({});

    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).toBe('No test phase could run: Unit Tests: vitest is not installed in /p; nothing was run and nothing was downloaded.');
  });

  it('fails when the pipeline scheduled no phase at all', async () => {
    seam.runTestPipeline.mockResolvedValue(pipeline([]));

    const result = await new TestScheduleTool().invoke({});

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/No test phase was scheduled/);
  });

  it('keeps measured phases and flags the ones that could not run', async () => {
    seam.runTestPipeline.mockResolvedValue(pipeline([
      phase({}),
      phase({ phaseId: 'int', phaseName: 'Integration Tests', success: false, totalTests: 0, passed: 0, error: 'timed out' }),
    ]));

    const result = await new TestScheduleTool().invoke({});

    expect(result.success).toBe(true);
    expect(result.data!.phases[0].error).toBeUndefined();
    expect(result.data!.phases[1].error).toBe('timed out');
    expect(result.data!.summary).toMatch(/^Executed 1 phases, 2 tests \(2 passed, 0 failed\) in 7ms; 1 phase\(s\) could not run: Integration Tests$/);
  });
});
