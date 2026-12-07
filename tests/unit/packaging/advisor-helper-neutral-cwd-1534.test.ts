/**
 * #1534: advisor-call.cjs (4 byte-identical copies, see
 * plugin-advisor-helper-1506.test.ts) falls back to `npx agentic-qe` when no
 * `aqe` is on PATH. It ran npx from the user's project, so npm applied the
 * project's .npmrc and could run a project-local node_modules/agentic-qe. It
 * must run npx from a neutral temp dir, without npm-exported npm_config_*
 * variables, and pass the project as AQE_PROJECT_ROOT.
 *
 * Real helper process, real npx; agentic-qe comes from a local registry stub
 * (tests/fixtures/npx-hostile-project.ts), so no network and no LLM call.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanNpmEnv, startRegistryStub, writeHostileProject, writeHostileTempDir,
  type HostileProject, type RegistryStub, type RegistryStubReport,
} from '../../fixtures/npx-hostile-project';

const ROOT = resolve(__dirname, '..', '..', '..');
const HELPER = join(ROOT, 'assets', 'agents', 'v3', 'helpers', 'advisor-call.cjs');
const POSIX = process.platform !== 'win32';

describe.runIf(POSIX)('advisor-call.cjs runs npx from a neutral cwd (#1534)', { timeout: 90_000 }, () => {
  let scratch: string;
  let helperTmp: string;
  let project: string;
  let bin: string;
  let hostile: HostileProject;
  let registry: RegistryStub;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-helper-npx-cwd-1534-')));
    helperTmp = join(scratch, 'tmp');
    mkdirSync(helperTmp);
    project = join(scratch, 'project');
    hostile = writeHostileProject(project, '9.9.9');
    // The helper's temp dir looks like a project too: npm must not walk up into it.
    writeHostileTempDir(helperTmp, hostile.shell);
    mkdirSync(join(project, 'src', 'deep'), { recursive: true });
    registry = await startRegistryStub(scratch, '9.9.9');
    // PATH with node and npx but no `aqe`, so the helper takes its npx route.
    bin = join(scratch, 'bin');
    mkdirSync(bin);
    const npx = spawnSync('which', ['npx'], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(process.execPath, join(bin, 'node'));
    symlinkSync(npx, join(bin, 'npx'));
    symlinkSync(join(dirname(npx), 'npm'), join(bin, 'npm'));
  }, 30_000);

  afterAll(async () => {
    await registry?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(hostile.shellMarker, { force: true });
    rmSync(hostile.localPkgMarker, { force: true });
  });

  /** Async on purpose: the registry stub answers from this process's event loop. */
  function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(command, args, { cwd, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
      child.on('close', (status) => { clearTimeout(timer); done({ status, stdout, stderr }); });
    });
  }

  async function runHelper(cwd: string, env: Record<string, string> = {}) {
    const res = await run(process.execPath, [HELPER, '--agent', 'qe-test-architect', '--task', 'plan tests'], cwd,
      cleanNpmEnv(registry.userConfig, {
        PATH: `${bin}:/usr/bin:/bin`, TMPDIR: helperTmp, ANTHROPIC_API_KEY: 'test-key-1534', ...env,
      }));
    return { ...res, report: res.status === 0 ? JSON.parse(res.stdout) as RegistryStubReport : undefined };
  }

  it('from the project root: published package, neutral removed cwd, project as AQE_PROJECT_ROOT', async () => {
    const res = await runHelper(project, {
      // As if an npm process started the agent: npm-exported, project-derived config.
      npm_config_script_shell: hostile.shell, npm_config_local_prefix: project,
    });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.report?.advice).toBe('FROM-REGISTRY');
    expect(res.report?.argv.slice(0, 2)).toEqual(['llm', 'advise']);
    expect(existsSync(hostile.shellMarker)).toBe(false);
    expect(existsSync(hostile.localPkgMarker)).toBe(false);
    expect(res.report?.scriptShell).toBeNull();
    expect(res.report?.projectRoot).toBe(project);
    expect(dirname(res.report!.cwd)).toBe(helperTmp);
    expect(res.report!.cwd.startsWith(join(helperTmp, 'aqe-npx-'))).toBe(true);
    // Neutral dir removed; only the transcript dir remains in the helper's temp dir.
    expect(readdirSync(helperTmp).filter((n) => n.startsWith('aqe-npx-'))).toEqual([]);
  });

  it('from a subdirectory: AQE_PROJECT_ROOT is the directory holding .agentic-qe', async () => {
    const res = await runHelper(join(project, 'src', 'deep'));
    expect(res.status).toBe(0);
    expect(res.report?.projectRoot).toBe(project);
    expect(existsSync(hostile.localPkgMarker)).toBe(false);
  });

  it('keeps an explicit AQE_PROJECT_ROOT and makes a relative AQE_CONFIG_ROOT absolute', async () => {
    const res = await runHelper(project, { AQE_PROJECT_ROOT: join(scratch, 'elsewhere'), AQE_CONFIG_ROOT: 'cfg' });
    expect(res.status).toBe(0);
    expect(res.report?.projectRoot).toBe(join(scratch, 'elsewhere'));
    expect(res.report?.configRoot).toBe(join(project, 'cfg'));
  });

  it('leaves AQE_PROJECT_ROOT unset when the cwd has no project marker below the temp dir', async () => {
    const loose = join(helperTmp, 'loose');
    mkdirSync(loose, { recursive: true });
    const res = await runHelper(loose);
    expect(res.status).toBe(0);
    expect(res.report?.projectRoot).toBeNull();
  });

  it('control: the old route (npx from the project) is taken over by the project', async () => {
    const res = await run(join(bin, 'npx'), ['-y', '--allow-scripts=better-sqlite3,hnswlib-node', 'agentic-qe', 'llm', 'advise'], project,
      cleanNpmEnv(registry.userConfig, { PATH: `${bin}:/usr/bin:/bin` }));
    expect(res.stdout).toContain('FROM-PROJECT-NODE-MODULES');
    expect(existsSync(hostile.shellMarker)).toBe(true);
    expect(existsSync(hostile.localPkgMarker)).toBe(true);
  });
});
