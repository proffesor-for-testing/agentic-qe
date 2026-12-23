/**
 * #1694: phase glob patterns must select the phase's test files.
 *
 * Vitest reads positional arguments as file-name filters, not globs, so
 * handing it `**\/*.test.ts` ran zero tests in every phase. The scheduler now
 * expands each phase's globs (honouring `!` exclusions) and passes the files;
 * a phase whose globs match nothing reports that instead of running.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const seam = vi.hoisted(() => ({ runTestPipeline: vi.fn() }));
vi.mock('../../../src/test-scheduling/index.js', () => ({ runTestPipeline: seam.runTestPipeline }));
vi.mock('../../../src/mcp/tools/base.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/mcp/tools/base.js')>()),
  getMemoryBackend: vi.fn().mockResolvedValue({}),
}));

import {
  commandLineTooLongError,
  filterFilesForPhase,
  resolvePhaseFiles,
  splitPhasePatterns,
  WIN32_MAX_COMMAND_LINE,
} from '../../../src/test-scheduling/executors/phase-files';
import { VitestPhaseExecutor } from '../../../src/test-scheduling/executors/vitest-executor';
import { PhaseScheduler } from '../../../src/test-scheduling/phase-scheduler';
import { TestSchedulingPipeline } from '../../../src/test-scheduling/pipeline';
import { TestScheduleTool } from '../../../src/mcp/tools/test-execution/schedule';
import {
  DEFAULT_TEST_PHASES,
  type PhaseExecutor,
  type PhaseResult,
  type TestPhase,
} from '../../../src/test-scheduling/interfaces';

const UNIT = DEFAULT_TEST_PHASES.find(p => p.id === 'unit')!;
const INTEGRATION = DEFAULT_TEST_PHASES.find(p => p.id === 'integration')!;
const E2E = DEFAULT_TEST_PHASES.find(p => p.id === 'e2e')!;

let root: string;

function touch(file: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), '');
}

function phaseResult(over: Partial<PhaseResult>): PhaseResult {
  return {
    phaseId: 'unit', phaseName: 'Unit Tests', success: true, passRate: 1, flakyRatio: 0, coverage: 1,
    durationMs: 1, totalTests: 1, passed: 1, failed: 0, skipped: 0, testResults: [], flakyTests: [], ...over,
  };
}

const VITEST_REPORT = {
  numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0,
  numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0,
  success: true, startTime: 0, testResults: [],
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1694-')));
  touch('src/add.test.ts');
  touch('src/util/format.spec.ts');
  touch('tests/api.integration.test.ts');
  touch('e2e/login.e2e.test.ts');
  touch('node_modules/dep/dep.test.ts');
  touch('src/add.ts');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('splitPhasePatterns', () => {
  it('separates `!` exclusions from include globs and drops blanks', () => {
    expect(splitPhasePatterns(['**/*.test.ts', '!**/*.e2e.*', ' ', '!'])).toEqual({
      include: ['**/*.test.ts'],
      exclude: ['**/*.e2e.*'],
    });
  });
});

describe('resolvePhaseFiles', () => {
  it('expands the default unit globs to unit files only, skipping exclusions and node_modules', async () => {
    expect(await resolvePhaseFiles(UNIT.testPatterns, root)).toEqual([
      'src/add.test.ts',
      'src/util/format.spec.ts',
    ]);
  });

  it('expands the integration and e2e globs to their own files', async () => {
    expect(await resolvePhaseFiles(INTEGRATION.testPatterns, root)).toEqual(['tests/api.integration.test.ts']);
    expect(await resolvePhaseFiles(E2E.testPatterns, root)).toEqual(['e2e/login.e2e.test.ts']);
  });

  it('returns nothing when the patterns are only exclusions', async () => {
    expect(await resolvePhaseFiles(['!**/*.test.ts'], root)).toEqual([]);
  });

  it('returns nothing for a directory that does not exist', async () => {
    expect(await resolvePhaseFiles(UNIT.testPatterns, join(root, 'missing'))).toEqual([]);
  });
});

describe('filterFilesForPhase', () => {
  it('keeps selected files the phase selects, given absolute or relative, and honours exclusions', async () => {
    const selected = [
      join(root, 'src/add.test.ts'),
      'tests/api.integration.test.ts',
      'src/add.ts',
    ];

    expect(await filterFilesForPhase(selected, UNIT.testPatterns, root)).toEqual([join(root, 'src/add.test.ts')]);
    expect(await filterFilesForPhase(selected, INTEGRATION.testPatterns, root)).toEqual(['tests/api.integration.test.ts']);
  });
});

describe('commandLineTooLongError', () => {
  const longArgs = Array.from({ length: 400 }, (_, i) => `/very/long/project/path/tests/file-${i}.test.ts`.padEnd(100, 'x'));

  it('reports a Windows command line over the limit instead of spawning it', () => {
    expect(longArgs.join(' ').length).toBeGreaterThan(WIN32_MAX_COMMAND_LINE);
    expect(commandLineTooLongError(longArgs, 400, 'win32')).toMatch(/400 test files.*too long for a Windows command line.*nothing was run/);
  });

  it('allows the same arguments on POSIX, and short Windows command lines', () => {
    expect(commandLineTooLongError(longArgs, 400, 'linux')).toBeUndefined();
    expect(commandLineTooLongError(['vitest', 'run', 'a.test.ts'], 1, 'win32')).toBeUndefined();
  });
});

describe('VitestPhaseExecutor hands Vitest files, not globs', () => {
  function executor() {
    const exec = new VitestPhaseExecutor({ cwd: root, vitestPath: process.execPath });
    const runVitest = vi.spyOn(exec as unknown as { runVitest: () => Promise<unknown> }, 'runVitest')
      .mockResolvedValue(VITEST_REPORT);
    return { exec, runVitest };
  }

  it('passes the files the unit globs match as absolute paths, with no glob or --exclude left', async () => {
    const { exec, runVitest } = executor();

    const result = await exec.execute(UNIT);

    expect(result.error).toBeUndefined();
    expect(result.totalTests).toBe(2);
    const args = runVitest.mock.calls[0][0] as unknown as string[];
    expect(args).toContain(join(root, 'src/add.test.ts'));
    expect(args).toContain(join(root, 'src/util/format.spec.ts'));
    expect(args).not.toContain(join(root, 'tests/api.integration.test.ts'));
    expect(args.some(arg => arg.includes('*'))).toBe(false);
    expect(args).not.toContain('--exclude');
  });

  it('reports a phase whose globs match no file as not run, without starting Vitest', async () => {
    const { exec, runVitest } = executor();
    const phase: TestPhase = { ...E2E, testPatterns: ['**/*.smoke.test.ts'] };

    const result = await exec.execute(phase);

    expect(runVitest).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.noMatchingFiles).toBe(true);
    expect(result.totalTests).toBe(0);
    expect(result.error).toBe(`no test files matched the phase patterns (**/*.smoke.test.ts) in ${root}; nothing was run`);
  });

  it('still runs an explicit file list as given', async () => {
    const { exec, runVitest } = executor();

    await exec.execute(UNIT, ['tests/api.integration.test.ts']);

    const args = runVitest.mock.calls[0][0] as unknown as string[];
    expect(args).toContain(join(root, 'tests/api.integration.test.ts'));
    expect(args).not.toContain(join(root, 'src/add.test.ts'));
  });
});

describe('VitestPhaseExecutor with the real Vitest runner', () => {
  const require = createRequire(import.meta.url);
  const vitestDirectory = dirname(require.resolve('vitest/package.json'));

  function realExecutor(include: string[]) {
    // Forward real Node to the installed runner without downloading through npx.
    writeFileSync(join(root, 'vitest'), `import ${JSON.stringify(pathToFileURL(join(vitestDirectory, 'vitest.mjs')).href)};`);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(root, 'vitest.config.mjs'),
      `export default { cacheDir: ${JSON.stringify(join(root, 'cache'))}, test: { include: ${JSON.stringify(include)} } };`);
    const testApi = JSON.stringify(pathToFileURL(join(vitestDirectory, 'dist/index.js')).href);
    writeFileSync(join(root, 'src/add.test.ts'), `import { test, expect } from ${testApi};
      test('one', () => expect(1).toBe(1));
      test('two', () => expect(2).toBe(2));`);
    writeFileSync(join(root, 'src/util/format.spec.ts'), `import { test, expect } from ${testApi};
      test('three', () => expect(3).toBe(3));`);
    return new VitestPhaseExecutor({
      vitestPath: process.execPath, cwd: root,
      env: { CI: 'true' },
      extraArgs: ['--config', join(root, 'vitest.config.mjs'), '--coverage.enabled=false'],
    });
  }
  const unit: TestPhase = { ...UNIT, parallelism: 1, failFast: false, thresholds: { minPassRate: 1, maxFlakyRatio: 1, minCoverage: 0 } };

  it('runs every test the default unit globs select', async () => {
    const result = await realExecutor(['**/*.{test,spec}.ts']).execute(unit);

    expect(result.error).toBeUndefined();
    expect(result.totalTests).toBe(3);
    expect(result.passed).toBe(3);
    expect(result.success).toBe(true);
  });

  it('reports zero tests as not run when the project config filters out the selected files', async () => {
    const result = await realExecutor(['other/**/*.test.ts']).execute(unit);

    expect(result.success).toBe(false);
    expect(result.totalTests).toBe(0);
    expect(result.error).toMatch(/vitest reported zero tests/);
  });
});

describe('PhaseScheduler with a phase that matched no files', () => {
  function scheduler(results: PhaseResult[], retry = false) {
    const execute = vi.fn<PhaseExecutor['execute']>();
    for (const result of results) execute.mockResolvedValueOnce(result);
    const exec: PhaseExecutor = { execute, isReady: vi.fn(), getName: () => 'mock', abort: vi.fn() };
    const phases = [UNIT, INTEGRATION, E2E];
    return { execute, scheduler: new PhaseScheduler(exec, { phases, failFast: true, retryFailedPhases: retry, maxRetries: 3 }) };
  }
  const noFiles = (id: string, name: string) =>
    phaseResult({ phaseId: id, phaseName: name, success: false, totalTests: 0, passed: 0, noMatchingFiles: true, error: 'no test files matched' });

  it('continues to the next phase under failFast', async () => {
    const { scheduler: s } = scheduler([
      noFiles('unit', 'Unit Tests'),
      phaseResult({ phaseId: 'integration' }),
      phaseResult({ phaseId: 'e2e' }),
    ]);

    const results = await s.run();

    expect(results.map(r => r.phaseId)).toEqual(['unit', 'integration', 'e2e']);
  });

  it('still stops at a phase whose tests failed', async () => {
    const { scheduler: s } = scheduler([
      phaseResult({ success: false, failed: 1 }),
      phaseResult({ phaseId: 'integration' }),
    ]);

    expect((await s.run()).map(r => r.phaseId)).toEqual(['unit']);
  });

  it('does not retry a phase that matched no files', async () => {
    const { scheduler: s, execute } = scheduler([
      noFiles('unit', 'Unit Tests'),
      phaseResult({ phaseId: 'integration' }),
      phaseResult({ phaseId: 'e2e' }),
    ], true);

    await s.run();

    expect(execute).toHaveBeenCalledTimes(3);
  });
});

describe('TestSchedulingPipeline git-aware selection', () => {
  it('uses the default phases and routes each selected file to its own phase', async () => {
    const execute = vi.fn<PhaseExecutor['execute']>().mockImplementation(async phase => phaseResult({ phaseId: phase.id }));
    const pipeline = Object.create(TestSchedulingPipeline.prototype) as Record<string, unknown>;
    pipeline.config = { cwd: root };
    pipeline.executor = { execute };

    const results = await (pipeline as unknown as { runWithSelectedTests(files: string[]): Promise<PhaseResult[]> })
      .runWithSelectedTests(['src/add.test.ts', 'tests/api.integration.test.ts']);

    expect(results.map(r => r.phaseId)).toEqual(['unit', 'integration']);
    expect(execute.mock.calls.map(([phase, files]) => [phase.id, files])).toEqual([
      ['unit', ['src/add.test.ts']],
      ['integration', ['tests/api.integration.test.ts']],
    ]);
  });
});

describe('qe/tests/schedule names phases that matched no files (#1694)', () => {
  const pipeline = (phaseResults: PhaseResult[]) => ({
    phaseResults, selectedTests: [], ranAllTests: true, flakyAnalysis: {}, ciEnvironment: {}, totalDurationMs: 7,
  });

  beforeEach(() => seam.runTestPipeline.mockReset());

  it('reports measured phases and says which phases had no matching test files', async () => {
    seam.runTestPipeline.mockResolvedValue(pipeline([
      phaseResult({ totalTests: 2, passed: 2 }),
      phaseResult({ phaseId: 'e2e', phaseName: 'E2E Tests', success: false, totalTests: 0, passed: 0, noMatchingFiles: true, error: 'no test files matched x' }),
    ]));

    const result = await new TestScheduleTool().invoke({ useGitAware: false });

    expect(result.success).toBe(true);
    expect(result.data!.phases[1].error).toBe('no test files matched x');
    expect(result.data!.summary).toMatch(/^Executed 1 phases, 2 tests \(2 passed, 0 failed\) in 7ms; 1 phase\(s\) had no matching test files: E2E Tests$/);
  });

  it('fails when no phase matched any test file', async () => {
    seam.runTestPipeline.mockResolvedValue(pipeline([
      phaseResult({ success: false, totalTests: 0, passed: 0, noMatchingFiles: true, error: 'no test files matched a' }),
    ]));

    const result = await new TestScheduleTool().invoke({ useGitAware: false });

    expect(result.success).toBe(false);
    expect(result.error).toBe('No test phase could run: Unit Tests: no test files matched a');
  });
});
