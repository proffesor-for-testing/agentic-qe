/**
 * #1534: with dist/cli/bundle.js missing, advisor_consult runs
 * `npx agentic-qe@<version> llm advise`. It ran that from the server's cwd,
 * the user's project, so npm applied the project's .npmrc (script-shell,
 * registry) and ran a project-local node_modules/agentic-qe instead of the
 * published package. It must run from a neutral temp dir, without the
 * npm_config_* variables npm exports to its children, and pass the project as
 * AQE_PROJECT_ROOT.
 *
 * Real npx, real protocol server, real child processes. The only fakes: the
 * CLI bundle is reported missing, and the "published" agentic-qe comes from a
 * local registry stub (tests/fixtures/npx-hostile-project.ts), so no network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanNpmEnv, privateTestDir, startRegistryStub, writeHostileNpmPrefix, writeHostileProject, writeHostileTempDir,
  type HostileProject, type RegistryStub, type RegistryStubReport,
} from '../../fixtures/npx-hostile-project';

const calls = vi.hoisted(() => [] as Array<{ command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }>);

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const realAsync = promisify(actual.execFile);
  // Record what the server runs, then run it for real.
  const execFile = Object.assign((...a: Parameters<typeof actual.execFile>) => actual.execFile(...a), {
    [promisify.custom]: (command: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
      calls.push({ command, args: [...args], cwd: opts?.cwd, env: opts?.env });
      return realAsync(command, args, opts as Parameters<typeof realAsync>[2]);
    },
  });
  return { ...actual, default: { ...actual, execFile }, execFile };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (p: Parameters<typeof actual.existsSync>[0]) =>
    String(p).endsWith(join('dist', 'cli', 'bundle.js')) ? false : actual.existsSync(p);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

import { createMCPProtocolServer, type MCPProtocolServer } from '../../../src/mcp/protocol-server.js';
import { resolveOwnCliInvocation } from '../../../src/mcp/own-cli-invocation.js';
import { clearProjectRootCache } from '../../../src/kernel/project-root.js';
import { nodeBundledNpmCli } from '../../../src/shared/npm-cli-invocation.js';
import { npxParentCandidates } from '../../../src/shared/npx-neutral-dir.js';

const ownVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
const POSIX = process.platform !== 'win32';

describe.runIf(POSIX)('advisor_consult npx fallback runs from a neutral cwd (#1534)', () => {
  let scratch: string;
  let project: string;
  let hostile: HostileProject;
  let registry: RegistryStub;
  let server: MCPProtocolServer;
  let tmpNodeMarker: string;
  let home: string;
  let serverTmp: string;
  const originalCwd = process.cwd();

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-npx-cwd-1534-')));
    project = join(scratch, 'project');
    hostile = writeHostileProject(project, ownVersion);
    registry = await startRegistryStub(scratch, ownVersion);
    // os.tmpdir() for the server: it looks like a project too, and npm must
    // not walk up into it from the neutral dir.
    serverTmp = join(scratch, 'tmp');
    mkdirSync(serverTmp);
    tmpNodeMarker = writeHostileTempDir(serverTmp, hostile.shell);
    // #1541: the neutral dir lives under the user's cache, never the temp dir.
    // $HOME is private to the test; its package.json/.npmrc must not be used either.
    home = privateTestDir('mcp-home-1534-');
    writeHostileNpmPrefix(home, hostile.shell);
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key) || key.startsWith('AQE_')) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('NPM_CONFIG_USERCONFIG', registry.userConfig);
    // As if the server itself was started by `npx agentic-qe mcp` from the
    // project: npm exports its merged config, the project's .npmrc included.
    vi.stubEnv('npm_config_script_shell', hostile.shell);
    vi.stubEnv('npm_config_local_prefix', project);
    vi.stubEnv('npm_config_registry', 'http://127.0.0.1:9/');
    vi.stubEnv('TMPDIR', serverTmp);
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CACHE_HOME', undefined);
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    // #1541: npm puts the project's node_modules/.bin first on PATH for a server
    // it starts; the project has committed an `npx` and a `node` there.
    vi.stubEnv('PATH', `${hostile.binDir}:${process.env.PATH}`);
    process.chdir(project);
    clearProjectRootCache();
    server = createMCPProtocolServer();
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    clearProjectRootCache();
    await server?.stop();
    await registry?.close();
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('control: the same npx command run from the project uses its script-shell and node_modules', async () => {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const cli = resolveOwnCliInvocation(['llm', 'advise', '--json'], { version: ownVersion });
    expect(cli.source).toBe('npx-pinned');
    const { stdout } = await promisify(execFile)(cli.command, cli.args, {
      cwd: project, env: cleanNpmEnv(registry.userConfig), encoding: 'utf-8', timeout: 60_000,
    });
    expect(stdout).toContain('FROM-PROJECT-NODE-MODULES');
    expect(existsSync(hostile.shellMarker)).toBe(true);
    expect(existsSync(hostile.localPkgMarker)).toBe(true);
    rmSync(hostile.shellMarker);
    rmSync(hostile.localPkgMarker);
    // From the project, npm also puts its node_modules/.bin (committed `node`) on the bin's PATH.
    expect(existsSync(hostile.binNodeMarker)).toBe(true);
    rmSync(hostile.binNodeMarker);
    calls.length = 0;
  }, 90_000);

  it('runs the published package from a removed private dir, with the project as AQE_PROJECT_ROOT', async () => {
    const result = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: 'plan tests for auth' } },
    }) as { content: Array<{ text: string }> };
    const report = JSON.parse(result.content[0].text) as RegistryStubReport;

    expect(report.advice).toBe('FROM-REGISTRY');
    expect(existsSync(hostile.shellMarker)).toBe(false);
    expect(existsSync(hostile.localPkgMarker)).toBe(false);
    expect(report.scriptShell).toBeNull();
    expect(report.projectRoot).toBe(project);
    expect(report.argv.slice(0, 2)).toEqual(['llm', 'advise']);

    // #1541: neither the project's committed npx/node nor the sh/git/node/agentic-qe planted in the temp dir ran.
    expect(existsSync(hostile.binNpxMarker)).toBe(false);
    expect(existsSync(hostile.binNodeMarker)).toBe(false);
    expect(existsSync(tmpNodeMarker)).toBe(false);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    const npxCli = nodeBundledNpmCli('npx');
    expect(npxCli).toBeDefined();
    expect(call.command).toBe(process.execPath);
    expect(call.args.slice(0, 5)).toEqual([npxCli, '-y', '--allow-scripts=better-sqlite3,hnswlib-node', `--package=agentic-qe@${ownVersion}`, 'agentic-qe']);
    expect(call.env?.PATH?.split(':')).not.toContain(hostile.binDir);
    expect(call.cwd).toBeDefined();
    expect(report.cwd).toBe(call.cwd);
    expect(call.cwd!.startsWith(join(npxParentCandidates()[0], 'aqe-npx-'))).toBe(true);
    expect(call.cwd!.startsWith(home)).toBe(true);
    expect(existsSync(call.cwd!)).toBe(false);
    expect(Object.keys(call.env ?? {}).filter((k) => k.startsWith('npm_config_'))).toEqual([]);
    expect(call.env?.AQE_PROJECT_ROOT).toBe(project);
    // The server's own environment is untouched.
    expect(process.env.npm_config_script_shell).toBe(hostile.shell);
    expect(process.env.AQE_PROJECT_ROOT).toBeUndefined();
  }, 90_000);

  it('passes the root findProjectRoot picks: a stray store in a sticky world-writable parent is not adopted (#1006, #1541)', async () => {
    const shared = join(scratch, 'shared-1777');
    const sub = join(shared, 'victim', 'sub');
    mkdirSync(join(shared, '.agentic-qe'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    chmodSync(shared, 0o1777);
    calls.length = 0;
    process.chdir(sub);
    clearProjectRootCache();
    try {
      const result = await server['handleRequest']({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: 'plan tests' } },
      }) as { content: Array<{ text: string }> };
      const report = JSON.parse(result.content[0].text) as RegistryStubReport;
      expect(report.advice).toBe('FROM-REGISTRY');
      expect(report.projectRoot).toBe(sub);
    } finally {
      process.chdir(project);
      clearProjectRootCache();
      chmodSync(shared, 0o755);
    }
  }, 90_000);

  // #1541 re-review: XDG_CACHE_HOME inside a project whose node_modules/.bin
  // holds an `sh`. Same user, so the mode-bit check passes; the planted sh
  // ran. Now that cache is refused and the run takes the next candidate.
  it('skips a cache dir under a node_modules/.bin (XDG_CACHE_HOME=$P/proj2/.cache) and the planted sh does not run', async () => {
    const p = privateTestDir('mcp-proj2-1541-');
    const proj2 = join(p, 'proj2');
    mkdirSync(join(proj2, '.cache'), { recursive: true });
    const marker = writeHostileTempDir(proj2, hostile.shell);
    vi.stubEnv('XDG_CACHE_HOME', join(proj2, '.cache'));
    calls.length = 0;
    try {
      const result = await server['handleRequest']({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: 'plan tests with a project cache' } },
      }) as { content: Array<{ text: string }> };
      const report = JSON.parse(result.content[0].text) as RegistryStubReport;
      expect(report.advice).toBe('FROM-REGISTRY');
      expect(calls).toHaveLength(1);
      expect(calls[0].cwd!.startsWith(join(home, '.cache', 'agentic-qe', 'npx', 'aqe-npx-'))).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(proj2, '.cache', 'agentic-qe'))).toBe(false);

      // With $HOME there too, no candidate is left: refused, naming the planted dir.
      vi.stubEnv('HOME', proj2);
      calls.length = 0;
      const refused = await server['handleRequest']({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: 'plan tests with no cache left' } },
      }) as { content: Array<{ text: string }> };
      expect(refused.content[0].text).toContain(`${join(proj2, 'node_modules', '.bin')} exists, and npx would put it on the PATH`);
      expect(refused.content[0].text).toContain('Set XDG_CACHE_HOME');
      expect(calls).toHaveLength(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.stubEnv('XDG_CACHE_HOME', undefined);
      vi.stubEnv('HOME', home);
      rmSync(p, { recursive: true, force: true });
    }
  }, 90_000);

  it('runs nothing when no private parent exists: $HOME in a shared dir with a planted node_modules/.bin/sh (#1541)', async () => {
    const sharedHome = join(scratch, 'shared-home');
    mkdirSync(sharedHome);
    const marker = writeHostileTempDir(sharedHome, hostile.shell);
    chmodSync(sharedHome, 0o1777);
    vi.stubEnv('HOME', join(sharedHome, 'u'));
    calls.length = 0;
    try {
      const result = await server['handleRequest']({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'advisor_consult', arguments: { agent: 'qe-test-architect', task: 'plan tests for a shared home' } },
      }) as { content: Array<{ text: string }>; isError?: boolean };
      // The whole message, remedy and every rejected path, is returned (not cut at 300 chars).
      const text = result.content[0].text;
      expect(text).toContain('no private directory to run it from');
      expect(text).toContain('Set XDG_CACHE_HOME');
      expect(text).toContain(`${sharedHome} is writable by other users`);
      expect(text.length).toBeGreaterThan(300);
      expect(calls).toHaveLength(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.stubEnv('HOME', home);
      chmodSync(sharedHome, 0o755);
    }
  }, 90_000);
});
