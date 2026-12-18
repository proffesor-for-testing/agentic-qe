/**
 * #1602: on Windows `npm install -g vibium` creates a `vibium.cmd` shim, and
 * since CVE-2024-27980 child_process refuses to start a `.cmd` without a shell
 * (EINVAL). browser-engine-installer and the qe-browser skill helper started
 * `vibium` by name. Like npm/npx in #1530, they now run the shim's JS entry
 * (`<shim dir>\node_modules\vibium\bin\cli.js`) with node, never a shell.
 *
 * Simulated on Linux: the host (platform, PATH, node path, fs probe) is
 * injected and the spawner records argv. The last test spawns for real and
 * runs only on a Windows host (windows-npx-fallback.yml).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import {
  detectBrowserEngine,
  installBrowserEngine,
  vibiumCommand,
  type Spawner,
  type VibiumHost,
} from '../../../src/init/browser-engine-installer.js';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const PREFIX = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const SHIM = `${PREFIX}\\vibium.cmd`;
const CLI = `${PREFIX}\\node_modules\\vibium\\bin\\cli.js`;

function winHost(files: string[], pathEnv = `C:\\Windows\\system32;${PREFIX}`): VibiumHost {
  const present = new Set(files.map(f => f.toLowerCase()));
  return { platform: 'win32', execPath: NODE, pathEnv, existsSync: p => present.has(p.toLowerCase()) };
}

interface Call { bin: string; args: string[]; options: Record<string, unknown> }

/** A Vibium 26.8.21 whose payload is installed; npm answers 10.0.0. */
function recordingSpawner(calls: Call[]): Spawner {
  return (bin, args, options) => {
    calls.push({ bin, args: [...args], options: { ...options } });
    const isVibium = bin === NODE && args[0] === CLI;
    return {
      pid: 1, status: 0, signal: null, output: [], stderr: '',
      stdout: isVibium && args[1] === '--version' ? 'vibium 26.8.21' : '10.0.0',
    } as SpawnSyncReturns<string>;
  };
}

describe('vibiumCommand (#1602)', () => {
  it('should_runNodeWithTheShimsCliJs_when_win32AndShimOnPath', () => {
    expect(vibiumCommand(['--version'], winHost([SHIM, CLI]))).toEqual([NODE, [CLI, '--version']]);
  });

  it('should_keepPlainVibium_when_linux', () => {
    const host: VibiumHost = { platform: 'linux', execPath: '/usr/bin/node', pathEnv: '/usr/bin', existsSync: () => true };
    expect(vibiumCommand(['--version'], host)).toEqual(['vibium', ['--version']]);
  });

  it('should_keepPlainVibium_when_win32AndNoShim', () => {
    // A native vibium.exe (or nothing) on PATH: spawn starts .exe files without a shell.
    expect(vibiumCommand(['--version'], winHost([]))).toEqual(['vibium', ['--version']]);
  });

  it('should_ignoreRelativePathEntries_when_win32', () => {
    const planted = ['.\\vibium.cmd', '.\\node_modules\\vibium\\bin\\cli.js'];
    expect(vibiumCommand(['--version'], winHost(planted, '.;relative'))).toEqual(['vibium', ['--version']]);
  });

  it('should_returnAnError_when_win32AndShimWithoutCliJs', () => {
    const result = vibiumCommand(['--version'], winHost([SHIM]));
    expect(typeof result).toBe('string');
    expect(result).toMatch(/Cannot run vibium without a shell: .*cli\.js .*was not found/);
  });
});

describe('browser-engine-installer vibium spawns (#1602, simulated win32)', () => {
  it('should_runEveryVibiumCall_asNodeWithCliJs_withoutAShell', () => {
    const calls: Call[] = [];

    const result = detectBrowserEngine(recordingSpawner(calls), 5_000, winHost([SHIM, CLI]));

    expect(result).toEqual({ status: 'ready', version: '26.8.21' });
    expect(calls.map(c => [c.bin, c.args])).toEqual([
      [NODE, [CLI, '--version']],
      [NODE, [CLI, 'is-installed']],
    ]);
    expect(calls.every(c => c.options.shell === undefined)).toBe(true);
    expect(calls.some(c => /vibium(\.cmd)?$/i.test(c.bin))).toBe(false);
  });

  it('should_runThePayloadInstall_asNodeWithCliJs_when_payloadMissing', () => {
    const calls: Call[] = [];
    let payloadInstalled = false;
    const base = recordingSpawner(calls);
    const spawner: Spawner = (bin, args, options) => {
      const res = base(bin, args, options);
      if (args[1] === 'install' && bin === NODE && args[0] === CLI) payloadInstalled = true;
      if (args[1] === 'is-installed' && !payloadInstalled) return { ...res, status: 1, stderr: 'payload missing' };
      return res;
    };

    const result = installBrowserEngine({ spawner, vibiumHost: winHost([SHIM, CLI]) });

    expect(result.status).toBe('installed');
    const vibiumCalls = calls.filter(c => c.args[0] === CLI).map(c => c.args[1]);
    expect(vibiumCalls).toContain('install');
    expect(calls.filter(c => c.args[0] === CLI).every(c => c.bin === NODE)).toBe(true);
    expect(calls.some(c => c.bin === 'vibium')).toBe(false);
  });

  it('should_reportCliMissing_withAClearMessage_withoutSpawningVibium_when_cliJsMissing', () => {
    const calls: Call[] = [];

    const result = detectBrowserEngine(recordingSpawner(calls), 5_000, winHost([SHIM]));

    expect(result.status).toBe('cli-missing');
    expect(result.message).toMatch(/node_modules\\vibium\\bin\\cli\.js .*was not found/);
    expect(calls).toEqual([]);
  });
});

describe('qe-browser skill helper vibiumCommand (#1602)', () => {
  const require = createRequire(import.meta.url);
  const lib = require('../../../assets/skills/qe-browser/scripts/lib/vibium.js') as {
    vibiumCommand(args: string[], host?: Partial<VibiumHost>): [string, string[]] | null;
  };

  it('should_runNodeWithTheShimsCliJs_when_win32AndShimOnPath', () => {
    expect(lib.vibiumCommand(['--headless', 'go', 'https://x'], winHost([SHIM, CLI])))
      .toEqual([NODE, [CLI, '--headless', 'go', 'https://x']]);
  });

  it('should_returnNull_when_win32AndShimWithoutCliJs', () => {
    expect(lib.vibiumCommand(['go'], winHost([SHIM]))).toBeNull();
  });

  it('should_keepPlainVibium_when_linux_or_noShim', () => {
    expect(lib.vibiumCommand(['go'], { platform: 'linux' })).toEqual(['vibium', ['go']]);
    expect(lib.vibiumCommand(['go'], winHost([], '.;relative'))).toEqual(['vibium', ['go']]);
  });

  it('should_beIdentical_inTheProjectCopy', () => {
    const shipped = readFileSync(new URL('../../../assets/skills/qe-browser/scripts/lib/vibium.js', import.meta.url), 'utf8');
    const project = readFileSync(new URL('../../../.claude/skills/qe-browser/scripts/lib/vibium.js', import.meta.url), 'utf8');
    expect(project).toBe(shipped);
  });
});

describe.runIf(process.platform === 'win32')('vibium .cmd shim on a real Windows host (#1602)', () => {
  let prefix: string;

  beforeEach(() => {
    // An npm-style global prefix: vibium.cmd beside node_modules\vibium\bin\cli.js.
    prefix = mkdtempSync(join(tmpdir(), 'aqe1602-'));
    const bin = join(prefix, 'node_modules', 'vibium', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(prefix, 'vibium.cmd'), '@ECHO off\r\nnode "%~dp0\\node_modules\\vibium\\bin\\cli.js" %*\r\n');
    writeFileSync(join(bin, 'cli.js'),
      "const a = process.argv[2]; if (a === '--version') console.log('vibium 26.8.21'); process.exit(a === '--version' || a === 'is-installed' ? 0 : 2);\n");
  });

  afterEach(() => { rmSync(prefix, { recursive: true, force: true }); });

  it('should_detectAReadyEngine_throughTheShimsCliJs_withRealSpawnSync', () => {
    const host: VibiumHost = { platform: 'win32', execPath: process.execPath, pathEnv: prefix, existsSync };

    expect(detectBrowserEngine(undefined, 10_000, host)).toEqual({ status: 'ready', version: '26.8.21' });
  });
});
