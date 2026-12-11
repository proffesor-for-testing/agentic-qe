/**
 * #1530: sites that start `npm` without a shell. On Windows `npm` is npm.cmd,
 * which execFile/spawnSync refuse to start, so each must run node.exe + npm's
 * npm-cli.js there, report its usual error when that file is missing, and keep
 * the exact `npm <args>` call on Linux.
 *
 * Covered: NpmPluginSource (`npm pack`), OutputBasedVerifier and
 * TestBasedVerifier (`npm run ...` / `npm test` in the project, #1540: the
 * project's own scripts, so its cwd and npm config are intended), and
 * installBrowserEngine (`npm install -g`), and ChaosEngineerService command
 * probes (`npm` is an allowed probe executable). Plus shellFreeCommand itself.
 * The platform is injected at the npm-cli-invocation module boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';

const state = vi.hoisted(() => ({
  platform: 'win32' as NodeJS.Platform,
  cliPresent: true,
  node: 'C:\\Program Files\\nodejs\\node.exe',
  execFileSync: [] as Array<{ command: string; args: string[] }>,
  execFile: [] as Array<{ command: string; args: string[]; opts: Record<string, unknown> }>,
}));

// One fake for both specifiers: vitest treats `child_process` and `node:child_process` as one module.
const childProcessMock = vi.hoisted(() => async (importOriginal: () => Promise<typeof import('node:child_process')>) => {
  const actual = await importOriginal();
  const execFileSync = (command: string, args: string[]) => {
    state.execFileSync.push({ command, args: [...args] });
    return Buffer.from(command === 'tar' ? '' : 'pkg-1.0.0.tgz\n');
  };
  const execFile = (command: string, args: string[], opts: Record<string, unknown>, cb: (e: Error | null, out?: unknown) => void) => {
    state.execFile.push({ command, args: [...args], opts });
    cb(null, { stdout: 'Tests: 3 passed, 3 total\n', stderr: '' });
  };
  return { ...actual, default: { ...actual, execFileSync, execFile }, execFileSync, execFile };
});
vi.mock('child_process', childProcessMock);
vi.mock('node:child_process', childProcessMock);

vi.mock('../../../src/shared/npm-cli-invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/npm-cli-invocation.js')>();
  const exists = (p: string) => state.cliPresent && /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/.test(p);
  return {
    ...actual,
    npmCliInvocation: (tool: 'npm' | 'npx') => actual.npmCliInvocation(tool, state.platform, state.node, exists),
    shellFreeCommand: (command: string, args: readonly string[]) =>
      actual.shellFreeCommand(command, args, state.platform, state.node, exists),
  };
});

import { NpmPluginSource } from '../../../src/plugins/sources/npm.js';
import { OutputBasedVerifier } from '../../../src/agents/claim-verifier/verifiers/output-verifier.js';
import { TestBasedVerifier } from '../../../src/agents/claim-verifier/verifiers/test-verifier.js';
import { installBrowserEngine, type Spawner } from '../../../src/init/browser-engine-installer.js';
import { ChaosEngineerService } from '../../../src/domains/chaos-resilience/services/chaos-engineer.js';

const NPM_CLI = /[\\/]npm[\\/]bin[\\/]npm-cli\.js$/;

beforeEach(() => {
  state.platform = 'win32';
  state.cliPresent = true;
  state.execFileSync = [];
  state.execFile = [];
});

describe('shellFreeCommand (#1530)', () => {
  it('should_prefixNodeAndTheJsCli_for_bareNpmAndNpx_when_win32', async () => {
    const { shellFreeCommand } = await vi.importActual<typeof import('../../../src/shared/npm-cli-invocation.js')>(
      '../../../src/shared/npm-cli-invocation.js');

    const npx = shellFreeCommand('npx', ['jest', '--json'], 'win32', state.node, () => true)!;

    expect(npx[0]).toBe(state.node);
    expect(npx[1][0]).toMatch(/[\\/]npm[\\/]bin[\\/]npx-cli\.js$/);
    expect(npx[1].slice(1)).toEqual(['jest', '--json']);
  });

  it('should_returnTheCommandUnchanged_when_linux_or_notBareNpmNpx', async () => {
    const { shellFreeCommand } = await vi.importActual<typeof import('../../../src/shared/npm-cli-invocation.js')>(
      '../../../src/shared/npm-cli-invocation.js');

    expect(shellFreeCommand('npx', ['a'], 'linux', '/usr/bin/node', () => true)).toEqual(['npx', ['a']]);
    expect(shellFreeCommand('npm', ['a'], 'darwin', '/usr/bin/node', () => true)).toEqual(['npm', ['a']]);
    expect(shellFreeCommand('C:\\tools\\npx.exe', ['a'], 'win32', state.node, () => true)).toEqual(['C:\\tools\\npx.exe', ['a']]);
    expect(shellFreeCommand('python3', ['-m', 'pytest'], 'win32', state.node, () => true)).toEqual(['python3', ['-m', 'pytest']]);
  });

  it('should_returnNull_when_win32AndTheJsCliIsMissing', async () => {
    const { shellFreeCommand } = await vi.importActual<typeof import('../../../src/shared/npm-cli-invocation.js')>(
      '../../../src/shared/npm-cli-invocation.js');

    expect(shellFreeCommand('npm', ['pack'], 'win32', state.node, () => false)).toBeNull();
  });
});

describe('NpmPluginSource npm pack (#1530)', () => {
  let cache: string;
  beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'aqe-1530-plugins-')); });
  afterEach(() => { rmSync(cache, { recursive: true, force: true }); });

  it('should_runNodeWithNpmCli_when_win32', async () => {
    await new NpmPluginSource(cache).getPluginPath('some-plugin@1.0.0');

    const [pack] = state.execFileSync;
    expect(pack.command).toBe(state.node);
    expect(pack.args[0]).toMatch(NPM_CLI);
    expect(pack.args.slice(1, 3)).toEqual(['pack', 'some-plugin@1.0.0']);
  });

  it('should_keepPlainNpm_when_linux', async () => {
    state.platform = 'linux';

    const dir = await new NpmPluginSource(cache).getPluginPath('some-plugin@1.0.0');

    expect(state.execFileSync[0]).toEqual({ command: 'npm', args: ['pack', 'some-plugin@1.0.0', '--pack-destination', dir] });
  });

  it('should_throwTheFetchError_withoutSpawning_when_win32AndNoNpmCli', async () => {
    state.cliPresent = false;

    await expect(new NpmPluginSource(cache).getPluginPath('some-plugin@1.0.0'))
      .rejects.toThrow(/Failed to fetch npm package some-plugin@1.0.0: .*npm-cli\.js was not found/);
    expect(state.execFileSync).toEqual([]);
  });
});

describe('claim verifiers npm (#1530)', () => {
  const runOutput = (v: OutputBasedVerifier) =>
    (v as unknown as { executeCommand(c: string): Promise<{ success: boolean }> }).executeCommand('npm run build');
  const runTests = (v: TestBasedVerifier) =>
    (v as unknown as { runTests(): Promise<unknown> }).runTests();

  it('should_runNodeWithNpmCli_inTheProject_when_win32', async () => {
    await runOutput(new OutputBasedVerifier({ rootDir: '/workspace/project' }));
    await runTests(new TestBasedVerifier({ rootDir: '/workspace/project' }));

    expect(state.execFile).toHaveLength(2);
    for (const call of state.execFile) {
      expect(call.command).toBe(state.node);
      expect(call.args[0]).toMatch(NPM_CLI);
      expect(call.opts.cwd).toBe('/workspace/project');
    }
    expect(state.execFile[0].args.slice(1)).toEqual(['run', 'build']);
    expect(state.execFile[1].args.slice(1)).toEqual(['test']);
  });

  it('should_keepPlainNpm_when_linux', async () => {
    state.platform = 'linux';

    await runOutput(new OutputBasedVerifier({ rootDir: '/workspace/project' }));
    await runTests(new TestBasedVerifier({ rootDir: '/workspace/project', testCommand: 'npm run test:ci' }));

    expect(state.execFile.map(c => [c.command, ...c.args])).toEqual([['npm', 'run', 'build'], ['npm', 'run', 'test:ci']]);
  });

  it('should_throw_withoutSpawning_when_win32AndNoNpmCli', async () => {
    state.cliPresent = false;

    await expect(runOutput(new OutputBasedVerifier({ rootDir: '/p' }))).rejects.toThrow(/npm-cli\.js was not found/);
    await expect(runTests(new TestBasedVerifier({ rootDir: '/p' }))).rejects.toThrow(/npm-cli\.js was not found/);
    expect(state.execFile).toEqual([]);
  });
});

describe('installBrowserEngine npm (#1530)', () => {
  function recordingSpawner(calls: Array<{ bin: string; args: string[] }>): Spawner {
    let vibiumInstalled = false;
    return (bin, args) => {
      calls.push({ bin, args: [...args] });
      const isInstall = args.includes('install') && args.includes('-g');
      if (isInstall) vibiumInstalled = true;
      const vibiumMissing = bin === 'vibium' && !vibiumInstalled;
      return {
        pid: 1, status: vibiumMissing ? 1 : 0, signal: null, output: [],
        stdout: bin === 'vibium' && args[0] === '--version' ? 'vibium 1.0.0' : '10.0.0', stderr: '',
        ...(vibiumMissing ? { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } : {}),
      } as SpawnSyncReturns<string>;
    };
  }
  const npmCalls = (calls: Array<{ bin: string; args: string[] }>) => calls.filter(c => c.bin !== 'vibium');

  it('should_runNodeWithNpmCli_when_win32', () => {
    const calls: Array<{ bin: string; args: string[] }> = [];

    installBrowserEngine({ spawner: recordingSpawner(calls), packageSpec: 'vibium@1.0.0' });

    const npm = npmCalls(calls);
    expect(npm.map(c => c.bin)).toEqual([state.node, state.node]);
    expect(npm.every(c => NPM_CLI.test(c.args[0]))).toBe(true);
    expect(npm.map(c => c.args.slice(1))).toEqual([['--version'], ['install', '-g', 'vibium@1.0.0']]);
  });

  it('should_keepPlainNpm_when_linux', () => {
    state.platform = 'linux';
    const calls: Array<{ bin: string; args: string[] }> = [];

    installBrowserEngine({ spawner: recordingSpawner(calls), packageSpec: 'vibium@1.0.0' });

    expect(npmCalls(calls)).toEqual([
      { bin: 'npm', args: ['--version'] },
      { bin: 'npm', args: ['install', '-g', 'vibium@1.0.0'] },
    ]);
  });

  it('should_reportNpmUnavailable_withoutSpawningNpm_when_win32AndNoNpmCli', () => {
    state.cliPresent = false;
    const calls: Array<{ bin: string; args: string[] }> = [];

    const result = installBrowserEngine({ spawner: recordingSpawner(calls), packageSpec: 'vibium@1.0.0' });

    expect(result.status).toBe('npm-unavailable');
    expect(npmCalls(calls)).toEqual([]);
  });
});

describe('ChaosEngineerService npm command probe (#1530)', () => {
  const probe = (target: string) => {
    const service = new ChaosEngineerService({ memory: {} as never });
    return (service as unknown as { executeCommandProbe(p: unknown): Promise<boolean> })
      .executeCommandProbe({ name: 'npm-version', type: 'command', target, expected: true, timeout: 5000 });
  };

  it('should_runNodeWithNpmCli_when_win32', async () => {
    const passed = await probe('npm --version');

    expect(passed).toBe(true);
    const [call] = state.execFile;
    expect(call.command).toBe(state.node);
    expect(call.args[0]).toMatch(NPM_CLI);
    expect(call.args.slice(1)).toEqual(['--version']);
  });

  it('should_keepPlainNpm_and_otherExecutables_when_linux', async () => {
    state.platform = 'linux';

    await probe('npm --version');
    await probe('node --version');

    expect(state.execFile.map(c => [c.command, ...c.args])).toEqual([['npm', '--version'], ['node', '--version']]);
  });

  it('should_failTheProbe_withoutSpawning_when_win32AndNoNpmCli', async () => {
    state.cliPresent = false;

    const passed = await probe('npm --version');

    expect(passed).toBe(false);
    expect(state.execFile).toEqual([]);
  });
});
