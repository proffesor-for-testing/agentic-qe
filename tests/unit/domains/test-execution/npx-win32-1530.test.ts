/**
 * #1530: the test-execution paths start `npx jest|vitest|mocha` without a
 * shell. On Windows `npx` is npx.cmd, which spawn refuses to start, so each
 * path must run node.exe + npm's npx-cli.js, and report a runner error when
 * that file is missing. On Linux the spawn must stay exactly `npx <args>` in
 * the runner project (#1540: the test runners are meant to use the project).
 *
 * Covered: TestExecutorService.spawnTestRunner, FlakyDetectorService (its
 * default runner `npx`), RetryHandlerService (its default npxPath `npx`), and the
 * execute-tests task handler (runTestRunnerProcess). The platform is injected
 * at the npm-cli-invocation module boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  platform: 'win32' as NodeJS.Platform,
  cliPresent: true,
  node: 'C:\\Program Files\\nodejs\\node.exe',
}));

const { spawn, runTestRunnerProcess } = vi.hoisted(() => ({ spawn: vi.fn(), runTestRunnerProcess: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({ ...(await importOriginal<object>()), spawn }));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<object>()), spawn }));
vi.mock('../../../../src/shared/test-runner-process.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), runTestRunnerProcess,
}));

vi.mock('../../../../src/shared/npm-cli-invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/shared/npm-cli-invocation.js')>();
  const exists = (p: string) => state.cliPresent && /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/.test(p);
  return {
    ...actual,
    npmCliInvocation: (tool: 'npm' | 'npx') => actual.npmCliInvocation(tool, state.platform, state.node, exists),
    shellFreeCommand: (command: string, args: readonly string[]) =>
      actual.shellFreeCommand(command, args, state.platform, state.node, exists),
  };
});

import { EventEmitter } from 'node:events';
import { TestExecutorService } from '../../../../src/domains/test-execution/services/test-executor.js';
import { FlakyDetectorService } from '../../../../src/domains/test-execution/services/flaky-detector.js';
import { RetryHandlerService } from '../../../../src/domains/test-execution/services/retry-handler.js';
import { registerTestExecutionHandlers } from '../../../../src/coordination/handlers/test-execution-handlers.js';

const NPX_CLI = /[\\/]npm[\\/]bin[\\/]npx-cli\.js$/;

/** A passing runner report, as Jest (and Vitest) print it. */
function report(file: string): string {
  return JSON.stringify({
    numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, success: true,
    testResults: [{ name: file, status: 'passed', assertionResults: [{ title: 'a', fullName: 'a', status: 'passed', duration: 1 }] }],
  });
}

/** spawn() returns a child that writes a passing report (to --outputFile for Vitest) and exits 0. */
function fakeRunner(file: string) {
  spawn.mockImplementation((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      pid: undefined, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
    });
    setImmediate(() => {
      const outputFile = args.find(arg => arg.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outputFile) writeFileSync(outputFile, report(file));
      else child.stdout.emit('data', Buffer.from(report(file)));
      child.emit('close', 0);
      child.emit('exit', 0);
    });
    return child;
  });
}

let root: string;
let file: string;

beforeEach(() => {
  state.platform = 'win32';
  state.cliPresent = true;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1530-')));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'p', private: true }));
  writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: {} };\n');
  file = join(root, 'x.test.ts');
  writeFileSync(file, '');
  vi.stubEnv('AQE_PROJECT_ROOT', root);
  spawn.mockReset();
  runTestRunnerProcess.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('TestExecutorService.spawnTestRunner npx (#1530)', () => {
  const run = (framework: string) => {
    const executor = new TestExecutorService({ memory: {} as never }, { enableLLMAnalysis: false });
    return (executor as unknown as {
      spawnTestRunner(files: string[], framework: string, timeout: number, cwd?: string): Promise<{ success: boolean; error?: Error }>;
    }).spawnTestRunner([file], framework, 10000, root);
  };

  it.each(['vitest', 'jest', 'mocha'])('should_runNodeWithNpxCli_for_%s_when_win32', async (framework) => {
    fakeRunner(file);

    await run(framework);

    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe(state.node);
    expect(args[0]).toMatch(NPX_CLI);
    expect(args[1]).toBe(framework);
    expect(options.cwd).toBe(root);
    expect(options.shell).toBeUndefined();
  });

  it('should_keepPlainNpx_in_runnerCwd_when_linux', async () => {
    state.platform = 'linux';
    fakeRunner(file);

    await run('jest');

    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe('npx');
    expect(args[0]).toBe('jest');
    expect(options.cwd).toBe(root);
  });

  it('should_returnARunnerError_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    const result = await run('vitest');

    expect(spawn).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/Failed to spawn test runner: .*npx-cli\.js was not found/);
  });
});

describe('FlakyDetectorService npx (#1530)', () => {
  const runOnce = (config: Record<string, unknown> = {}) => {
    const memory = { get: vi.fn().mockResolvedValue(undefined), set: vi.fn(), search: vi.fn().mockResolvedValue([]) };
    const service = new FlakyDetectorService(memory as never, { runTimeout: 10000, cwd: root, ...config });
    return (service as unknown as { executeTestFile: (file: string, run: number) => Promise<unknown> }).executeTestFile(file, 0);
  };

  it('should_runNodeWithNpxCli_when_win32', async () => {
    fakeRunner(file);

    await runOnce();

    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe(state.node);
    expect(args[0]).toMatch(NPX_CLI);
    expect(args.slice(1, 3)).toEqual(['vitest', 'run']);
    expect(options.cwd).toBe(root);
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';
    fakeRunner(file);

    await runOnce();

    const [command, args] = spawn.mock.calls[0];
    expect(command).toBe('npx');
    expect(args.slice(0, 2)).toEqual(['vitest', 'run']);
  });

  it('should_keepAConfiguredRunnerPath_unchanged_when_win32', async () => {
    fakeRunner(file);

    await runOnce({ testRunner: 'C:\\tools\\runner.exe', testRunnerArgs: ['--json'] });

    expect(spawn.mock.calls[0][0]).toBe('C:\\tools\\runner.exe');
    expect(spawn.mock.calls[0][1][0]).toBe('--json');
  });

  it('should_reject_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    await expect(runOnce()).rejects.toThrow(/Failed to execute test runner: .*npx-cli\.js was not found/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('should_nameNpm_inTheError_when_theRunnerIsBareNpm_and_win32AndNoNpmCli', async () => {
    state.cliPresent = false;

    await expect(runOnce({ testRunner: 'npm', testRunnerArgs: ['test', '--'] }))
      .rejects.toThrow(/Cannot run npm without a shell: .*npm-cli\.js was not found/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('RetryHandlerService npx (#1530)', () => {
  const retryOnce = (config: Record<string, unknown> = {}) => {
    const handler = new RetryHandlerService({} as never, { testRunner: 'jest', cwd: root, testTimeout: 10000, ...config });
    return (handler as unknown as {
      executeRealTest(test: { file: string; testName: string }, projectRoot?: string): Promise<unknown>;
    }).executeRealTest({ file, testName: 'a' }, root);
  };

  it('should_runNodeWithNpxCli_when_win32', async () => {
    fakeRunner(file);

    await retryOnce();

    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe(state.node);
    expect(args[0]).toMatch(NPX_CLI);
    expect(args.slice(1, 3)).toEqual(['jest', '--json']);
    expect(options.cwd).toBe(root);
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';
    fakeRunner(file);

    await retryOnce();

    const [command, args] = spawn.mock.calls[0];
    expect(command).toBe('npx');
    expect(args.slice(0, 2)).toEqual(['jest', '--json']);
  });

  it('should_keepAConfiguredNpxPath_unchanged_when_win32', async () => {
    fakeRunner(file);

    await retryOnce({ npxPath: 'C:\\tools\\npx.exe' });

    expect(spawn.mock.calls[0][0]).toBe('C:\\tools\\npx.exe');
    expect(spawn.mock.calls[0][1][0]).toBe('jest');
  });

  it('should_reject_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    await expect(retryOnce()).rejects.toThrow(/Failed to execute test runner: .*npx-cli\.js was not found/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('execute-tests handler npx (#1530)', () => {
  // The handler accepts only `[A-Za-z0-9_./@-]` paths, so an absolute Windows
  // path (`C:\\...`) is refused before any runner starts: run from the project
  // and pass the file relative to the cwd.
  const originalCwd = process.cwd();
  beforeEach(() => { process.chdir(root); });
  afterEach(() => { process.chdir(originalCwd); });
  const rel = 'x.test.ts';

  function handler() {
    const handlers = new Map<string, (task: unknown) => Promise<{ success: boolean; value?: unknown; error?: Error }>>();
    registerTestExecutionHandlers({ registerHandler: (type: string, h: never) => { handlers.set(type, h); } } as never);
    return handlers.get('execute-tests')!;
  }

  it('should_runNodeWithNpxCli_when_win32', async () => {
    runTestRunnerProcess.mockResolvedValue({ status: 1, signal: null, stdout: '', stderr: 'boom' });

    await handler()({ payload: { testFiles: [rel] } });

    const [command, args, options] = runTestRunnerProcess.mock.calls[0];
    expect(command).toBe(state.node);
    expect(args[0]).toMatch(NPX_CLI);
    expect(args.slice(1, 3)).toEqual(['vitest', 'run']);
    expect(options.cwd).toBe(root);
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';
    runTestRunnerProcess.mockResolvedValue({ status: 1, signal: null, stdout: '', stderr: 'boom' });

    await handler()({ payload: { testFiles: [rel] } });

    const [command, args] = runTestRunnerProcess.mock.calls[0];
    expect(command).toBe('npx');
    expect(args.slice(0, 2)).toEqual(['vitest', 'run']);
  });

  it('should_failTheTask_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    const result = await handler()({ payload: { testFiles: [rel] } });

    expect(runTestRunnerProcess).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(/npx-cli\.js was not found/);
  });
});
