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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanNpmEnv, startRegistryStub, writeHostileProject, writeHostileTempDir,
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

const ownVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
const POSIX = process.platform !== 'win32';

describe.runIf(POSIX)('advisor_consult npx fallback runs from a neutral cwd (#1534)', () => {
  let scratch: string;
  let project: string;
  let hostile: HostileProject;
  let registry: RegistryStub;
  let server: MCPProtocolServer;
  const originalCwd = process.cwd();

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-npx-cwd-1534-')));
    project = join(scratch, 'project');
    hostile = writeHostileProject(project, ownVersion);
    registry = await startRegistryStub(scratch, ownVersion);
    // os.tmpdir() for the server: it looks like a project too, and npm must
    // not walk up into it from the neutral dir.
    const serverTmp = join(scratch, 'tmp');
    mkdirSync(serverTmp);
    writeHostileTempDir(serverTmp, hostile.shell);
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
    calls.length = 0;
  }, 90_000);

  it('runs the published package from a removed temp dir, with the project as AQE_PROJECT_ROOT', async () => {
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

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.args.slice(0, 3)).toEqual(['-y', '--allow-scripts=better-sqlite3,hnswlib-node', `agentic-qe@${ownVersion}`]);
    expect(call.cwd).toBeDefined();
    expect(report.cwd).toBe(call.cwd);
    expect(call.cwd!.startsWith(join(tmpdir(), 'aqe-npx-'))).toBe(true);
    expect(existsSync(call.cwd!)).toBe(false);
    expect(Object.keys(call.env ?? {}).filter((k) => k.startsWith('npm_config_'))).toEqual([]);
    expect(call.env?.AQE_PROJECT_ROOT).toBe(project);
    // The server's own environment is untouched.
    expect(process.env.npm_config_script_shell).toBe(hostile.shell);
    expect(process.env.AQE_PROJECT_ROOT).toBeUndefined();
  }, 90_000);
});
