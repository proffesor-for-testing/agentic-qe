/**
 * #1534: prepareOwnCliRun decides where and with which environment the MCP
 * server runs its own CLI. The bundle route keeps the server's cwd and env;
 * the npx routes get a fresh temp dir (an empty node_modules anchors npm's
 * local prefix there), lose the npm_config_* variables npm exports to its
 * children, and get the project as AQE_PROJECT_ROOT.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NPX_NEUTRAL_DIR_PREFIX, prepareOwnCliRun, type OwnCliInvocation } from '../../../src/mcp/own-cli-invocation.js';

const bundle: OwnCliInvocation = { command: process.execPath, args: ['/pkg/dist/cli/bundle.js', 'llm', 'advise'], source: 'own-bundle' };
const npx: OwnCliInvocation = { command: 'npx', args: ['-y', 'agentic-qe@1.2.3', 'llm', 'advise'], source: 'npx-pinned' };
const npxWin: OwnCliInvocation = { ...npx, command: 'C:\\node\\node.exe', env: { NoDefaultCurrentDirectoryInExePath: '1' } };
const npxShell: OwnCliInvocation = { command: '"C:\\node\\npx.cmd" "-y"', args: [], source: 'npx-cmd-shell', shell: true, env: { NoDefaultCurrentDirectoryInExePath: '1' } };

describe('prepareOwnCliRun (#1534)', () => {
  const scratches: string[] = [];
  const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-own-cli-run-1534-'));
    scratches.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('bundle route: keeps the server cwd and environment, creates nothing', () => {
    const tmp = scratch();
    const baseEnv = { PATH: '/bin', npm_config_script_shell: '/evil' };
    const run = prepareOwnCliRun(bundle, { projectRoot: '/project', baseEnv, tmpDir: tmp });
    expect(run.cwd).toBeUndefined();
    expect(run.env).toBe(baseEnv);
    expect(readdirSync(tmp)).toEqual([]);
    run.cleanup();
  });

  it('bundle route: still adds the invocation env without touching the base env', () => {
    const baseEnv = { PATH: '/bin' };
    const run = prepareOwnCliRun({ ...bundle, env: { X: '1' } }, { projectRoot: '/project', baseEnv, tmpDir: scratch() });
    expect(run.env).toEqual({ PATH: '/bin', X: '1' });
    expect(baseEnv).toEqual({ PATH: '/bin' });
  });

  it.each([['npx-pinned', npx], ['npx-pinned (win32)', npxWin], ['npx-cmd-shell', npxShell]])(
    '%s: runs from a fresh dir under the temp dir holding only an empty node_modules',
    (_name, cli) => {
      const tmp = scratch();
      const run = prepareOwnCliRun(cli, { projectRoot: '/project', baseEnv: {}, tmpDir: tmp });
      expect(run.cwd).toBeDefined();
      expect(run.cwd!.startsWith(join(tmp, NPX_NEUTRAL_DIR_PREFIX))).toBe(true);
      expect(readdirSync(run.cwd!)).toEqual(['node_modules']);
      expect(statSync(join(run.cwd!, 'node_modules')).isDirectory()).toBe(true);
      expect(readdirSync(join(run.cwd!, 'node_modules'))).toEqual([]);
      for (const [k, v] of Object.entries(cli.env ?? {})) expect(run.env[k]).toBe(v);
      run.cleanup();
      expect(existsSync(run.cwd!)).toBe(false);
      run.cleanup();
    },
  );

  it('gives every run its own directory', () => {
    const tmp = scratch();
    const a = prepareOwnCliRun(npx, { projectRoot: '/project', baseEnv: {}, tmpDir: tmp });
    const b = prepareOwnCliRun(npx, { projectRoot: '/project', baseEnv: {}, tmpDir: tmp });
    expect(a.cwd).not.toBe(b.cwd);
    a.cleanup();
    expect(existsSync(b.cwd!)).toBe(true);
    b.cleanup();
  });

  it('drops npm-exported npm_config_* variables, keeps user NPM_CONFIG_* and everything else', () => {
    const baseEnv = {
      PATH: '/bin', HOME: '/home/u',
      npm_config_script_shell: '/project/evil.sh', npm_config_registry: 'http://evil/',
      npm_config_local_prefix: '/project', npm_config_cache: '/project/.cache',
      NPM_CONFIG_REGISTRY: 'https://mirror.example/', NPM_CONFIG_USERCONFIG: '/home/u/.npmrc',
      npm_package_name: 'victim', INIT_CWD: '/project',
    };
    const run = prepareOwnCliRun(npx, { projectRoot: '/project', baseEnv, tmpDir: scratch() });
    expect(Object.keys(run.env).filter((k) => k.startsWith('npm_config_'))).toEqual([]);
    expect(run.env).toMatchObject({
      PATH: '/bin', HOME: '/home/u',
      NPM_CONFIG_REGISTRY: 'https://mirror.example/', NPM_CONFIG_USERCONFIG: '/home/u/.npmrc',
      npm_package_name: 'victim', INIT_CWD: '/project',
    });
    expect(baseEnv.npm_config_script_shell).toBe('/project/evil.sh');
    run.cleanup();
  });

  it('passes the project root as an absolute AQE_PROJECT_ROOT, replacing an inherited one', () => {
    const tmp = scratch();
    const abs = prepareOwnCliRun(npx, { projectRoot: '/work/project', baseEnv: { AQE_PROJECT_ROOT: 'elsewhere' }, tmpDir: tmp });
    expect(abs.env.AQE_PROJECT_ROOT).toBe(resolve('/work/project'));
    abs.cleanup();
    const rel = prepareOwnCliRun(npx, { projectRoot: 'sub', baseEnv: {}, tmpDir: tmp, cwd: '/work' });
    expect(rel.env.AQE_PROJECT_ROOT).toBe(resolve('/work', 'sub'));
    rel.cleanup();
  });

  it('makes a relative AQE_CONFIG_ROOT absolute against the server cwd and leaves it unset when unset', () => {
    const tmp = scratch();
    const rel = prepareOwnCliRun(npx, { projectRoot: '/p', baseEnv: { AQE_CONFIG_ROOT: 'cfg' }, tmpDir: tmp, cwd: '/work' });
    expect(rel.env.AQE_CONFIG_ROOT).toBe(resolve('/work', 'cfg'));
    rel.cleanup();
    const none = prepareOwnCliRun(npx, { projectRoot: '/p', baseEnv: {}, tmpDir: tmp });
    expect('AQE_CONFIG_ROOT' in none.env).toBe(false);
    none.cleanup();
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'cleanup never throws when the directory cannot be removed (it is left in the temp dir)',
    () => {
      const tmp = scratch();
      const run = prepareOwnCliRun(npx, { projectRoot: '/p', baseEnv: {}, tmpDir: tmp });
      chmodSync(tmp, 0o555);
      try {
        expect(() => run.cleanup()).not.toThrow();
        expect(existsSync(run.cwd!)).toBe(true);
      } finally {
        chmodSync(tmp, 0o755);
      }
    },
  );

  it('throws, leaving nothing behind, when the temp dir is unusable', () => {
    const missing = join(scratch(), 'does-not-exist');
    expect(() => prepareOwnCliRun(npx, { projectRoot: '/p', baseEnv: {}, tmpDir: missing })).toThrow();
    expect(existsSync(missing)).toBe(false);
  });
});
