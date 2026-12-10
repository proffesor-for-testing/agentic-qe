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
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearProjectRootCache, findProjectRoot } from '../../../src/kernel/project-root.js';
import { currentPlatformContext, scratchRootPath } from '../../../src/kernel/shared-dirs.js';
import { npxParentCandidates } from '../../../src/shared/npx-neutral-dir.js';
import {
  cleanNpmEnv, privateTestDir, startRegistryStub, writeHostileNpmPrefix, writeHostileProject, writeHostileTempDir,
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
  let tmpNodeMarker: string;
  let cache: string;
  let home: string;
  /** Where the helper must put its neutral dirs (#1541): the private per-user parent. */
  let npxParent: string;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-helper-npx-cwd-1534-')));
    helperTmp = join(scratch, 'tmp');
    mkdirSync(helperTmp);
    project = join(scratch, 'project');
    hostile = writeHostileProject(project, '9.9.9');
    // The helper's temp dir looks like a project too: npm must not walk up into it.
    tmpNodeMarker = writeHostileTempDir(helperTmp, hostile.shell);
    // #1541: the neutral dir lives under the user's cache, and every ancestor
    // of that must be private, which rules out the OS temp dir.
    cache = privateTestDir('helper-xdg-1534-');
    home = privateTestDir('helper-home-1534-');
    // A package.json/.npmrc above the neutral dir (e.g. ~/package.json): unused.
    writeHostileNpmPrefix(home, hostile.shell);
    writeHostileNpmPrefix(cache, hostile.shell);
    npxParent = npxParentCandidates({ ...currentPlatformContext(), homedir: home, env: { XDG_CACHE_HOME: cache } })[0];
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
    rmSync(cache, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(hostile.shellMarker, { force: true });
    rmSync(hostile.localPkgMarker, { force: true });
    rmSync(hostile.binNpxMarker, { force: true });
    rmSync(hostile.binNodeMarker, { force: true });
    rmSync(tmpNodeMarker, { force: true });
  });

  /** What the CLI's own findProjectRoot answers from `cwd` with os.tmpdir() = `tmp` (and $HOME = `home`). */
  function cliProjectRoot(cwd: string, tmp: string, home?: string): string {
    vi.stubEnv('TMPDIR', tmp);
    vi.stubEnv('AQE_PROJECT_ROOT', undefined);
    vi.stubEnv('XDG_CACHE_HOME', cache);
    if (home) vi.stubEnv('HOME', home);
    clearProjectRootCache();
    try {
      return findProjectRoot(cwd);
    } finally {
      vi.unstubAllEnvs();
      clearProjectRootCache();
    }
  }

  /** No hostile file ran: script-shell, local package, committed npx/node, node planted in the temp dir. */
  function expectNothingHostileRan(): void {
    for (const marker of [hostile.shellMarker, hostile.localPkgMarker, hostile.binNpxMarker, hostile.binNodeMarker, tmpNodeMarker]) {
      expect(existsSync(marker), marker).toBe(false);
    }
  }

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

  /**
   * Run the helper from `cwd`. PATH starts with the project's committed
   * node_modules/.bin, as when npm started the agent (#1541). `nodeArgs` go
   * before the helper (e.g. a --require preload).
   */
  async function runHelper(cwd: string, env: Record<string, string> = {}, nodeArgs: string[] = []) {
    const res = await run(process.execPath, [...nodeArgs, HELPER, '--agent', 'qe-test-architect', '--task', 'plan tests'], cwd,
      cleanNpmEnv(registry.userConfig, {
        PATH: `${hostile.binDir}:${bin}:/usr/bin:/bin`, TMPDIR: helperTmp, ANTHROPIC_API_KEY: 'test-key-1534',
        XDG_CACHE_HOME: cache, HOME: home, XDG_RUNTIME_DIR: '', ...env,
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
    expectNothingHostileRan();
    expect(res.report?.scriptShell).toBeNull();
    expect(res.report?.projectRoot).toBe(project);
    expect(dirname(res.report!.cwd)).toBe(npxParent);
    expect(res.report!.cwd.startsWith(join(npxParent, 'aqe-npx-'))).toBe(true);
    // Neutral dir removed; none was ever made in the shared temp dir.
    expect(readdirSync(npxParent).filter((n) => n.startsWith('aqe-npx-'))).toEqual([]);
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

  it('with no project marker below the temp dir, passes the cwd, as the CLI would pick from there', async () => {
    // Unset, the CLI would resolve from its own cwd: the neutral dir, removed afterwards.
    const loose = join(helperTmp, 'loose');
    mkdirSync(loose, { recursive: true });
    const res = await runHelper(loose);
    expect(res.status).toBe(0);
    expect(res.report?.projectRoot).toBe(loose);
    expect(res.report?.projectRoot).toBe(cliProjectRoot(loose, helperTmp));
  });

  // #1541 review: the helper picked the root itself with only a literal temp-dir
  // stop, bypassing the #1006 shared-dir rules the CLI's findProjectRoot applies.
  describe('picks the same AQE_PROJECT_ROOT as the CLI\'s findProjectRoot (#1006, #1541)', () => {
    let shared: string;

    beforeAll(() => {
      // A sticky world-writable dir (like /tmp) holding a stray store and no .git.
      shared = join(scratch, 'shared-1777');
      mkdirSync(join(shared, '.agentic-qe'), { recursive: true });
      mkdirSync(join(shared, 'victim', 'sub'), { recursive: true });
      chmodSync(shared, 0o1777);
    });

    afterAll(() => {
      chmodSync(shared, 0o755);
    });

    it('does not adopt a stray store in a sticky world-writable parent', async () => {
      const sub = join(shared, 'victim', 'sub');
      const res = await runHelper(sub);
      expect(res.status).toBe(0);
      expect(res.report?.projectRoot).toBe(sub);
      expect(res.report?.projectRoot).toBe(cliProjectRoot(sub, helperTmp));
      expectNothingHostileRan();
    });

    it('run from the sticky dir itself: the per-user scratch root, never the shared dir', async () => {
      const res = await runHelper(shared);
      expect(res.status).toBe(0);
      const expected = scratchRootPath(shared, { ...currentPlatformContext(), tmpdir: helperTmp, env: { XDG_CACHE_HOME: cache } });
      expect(res.report?.projectRoot).toBe(expected);
      expect(res.stderr).toContain(`using the private scratch root "${expected}"`);
    });

    it('stops at the temp dir when TMPDIR is a symlink to it (macOS /var -> /private/var)', async () => {
      const realTmp = join(scratch, 'real-tmp');
      const linkTmp = join(scratch, 'link-tmp');
      const loose = join(realTmp, 'loose');
      mkdirSync(join(realTmp, '.agentic-qe'), { recursive: true });
      mkdirSync(loose, { recursive: true });
      symlinkSync(realTmp, linkTmp);
      const res = await runHelper(loose, { TMPDIR: linkTmp });
      expect(res.status).toBe(0);
      expect(res.report?.projectRoot).toBe(loose);
      expect(res.report?.projectRoot).toBe(cliProjectRoot(loose, linkTmp));
      expect(readdirSync(realTmp).filter((n) => n.startsWith('aqe-npx-'))).toEqual([]);
    });
  });

  // #1541 review: the helper's own copy of findProjectRoot (it cannot import
  // dist/) must answer exactly what the CLI's answers, on every rule of
  // src/kernel/project-root.ts and the #1006 rules of src/kernel/shared-dirs.ts.
  // A fake `npx` (bare-npx route) reports the AQE_PROJECT_ROOT it was given,
  // so each case is one fast helper run.
  describe('AQE_PROJECT_ROOT parity with findProjectRoot across tricky cwds (#1006, #1541)', () => {
    let par: string;
    let home: string;
    let fakeBin: string;
    let preload: string;
    const sticky: string[] = [];

    beforeAll(() => {
      par = join(scratch, 'parity');
      home = join(par, 'home');
      const mk = (...dirs: string[]) => dirs.forEach((d) => mkdirSync(join(par, d), { recursive: true }));
      mk('repo/.agentic-qe', 'repo/.git', 'repo/src/deep',
        'outer/.agentic-qe', 'outer/inner/.git', 'outer/inner/x',
        'outer2/.git', 'outer2/inner/.agentic-qe', 'outer2/inner/x',
        'mono/packages/a/src',
        'home/.agentic-qe/sub', 'home/proj/sub',
        'githome/.git', 'githome/.agentic-qe', 'githome/x',
        'sticky-stray/.agentic-qe', 'sticky-stray/victim/sub',
        'sticky-repo/.git', 'sticky-repo/.agentic-qe', 'sticky-repo/x',
        'sticky-empty',
        'open-777/.agentic-qe', 'open-777/x');
      writeFileSync(join(par, 'mono', 'package.json'), '{}');
      writeFileSync(join(par, 'mono', 'packages', 'a', 'package.json'), '{}');
      for (const d of ['sticky-stray', 'sticky-repo', 'sticky-empty']) {
        chmodSync(join(par, d), 0o1777);
        sticky.push(join(par, d));
      }
      chmodSync(join(par, 'open-777'), 0o777);
      fakeBin = join(par, 'fake-bin');
      mkdirSync(fakeBin);
      writeFileSync(join(fakeBin, 'npx'), '#!/bin/sh\nexec node -e \'console.log(JSON.stringify({ advice: "FROM-REGISTRY", '
        + 'cwd: process.cwd(), projectRoot: process.env.AQE_PROJECT_ROOT ?? null }))\'\n');
      chmodSync(join(fakeBin, 'npx'), 0o755);
      // process.execPath with no npm beside it: the helper takes the bare-npx route.
      const noNpm = join(par, 'no-npm', 'bin');
      mkdirSync(noNpm, { recursive: true });
      symlinkSync(process.execPath, join(noNpm, 'node'));
      preload = join(par, 'exec-path.cjs');
      writeFileSync(preload, `process.execPath = ${JSON.stringify(join(noNpm, 'node'))};\n`);
    });

    afterAll(() => {
      for (const d of sticky) chmodSync(d, 0o755);
    });

    it.each([
      ['.agentic-qe and .git at the repo root, from a deep subdirectory', 'repo/src/deep', 'repo'],
      ['a store above the nearest .git is not adopted', 'outer/inner/x', 'outer/inner'],
      ['a store below the .git root wins', 'outer2/inner/x', 'outer2/inner'],
      ['no store or .git: the topmost package.json', 'mono/packages/a/src', 'mono'],
      ['a store directly in $HOME never claims a descendant', 'home/proj/sub', 'home/proj/sub'],
      ['run from $HOME itself: its store', 'home', 'home'],
      ['inside $HOME/.agentic-qe: $HOME', 'home/.agentic-qe/sub', 'home'],
      ['a stray store in a sticky world-writable parent is not adopted', 'sticky-stray/victim/sub', 'sticky-stray/victim/sub'],
      ['a sticky world-writable repo root with .git keeps its store', 'sticky-repo/x', 'sticky-repo'],
      ['a sticky dir with no marker: the per-user scratch root', 'sticky-empty', null],
      ['a plain 0777 dir (no sticky bit) is a real project', 'open-777/x', 'open-777'],
      ['the temp dir itself: the per-user scratch root', '<tmp>', null],
      ['below the temp dir: its package.json and .npmrc are not adopted', '<tmp>/loose', '<tmp>/loose'],
    ])('%s', async (_name, rel, expectedRel) => {
      const at = (r: string) => (r.startsWith('<tmp>') ? join(helperTmp, r.slice(5)) : join(par, r));
      const cwd = at(rel);
      mkdirSync(cwd, { recursive: true });
      const res = await runHelper(cwd, { PATH: `${fakeBin}:${bin}:/usr/bin:/bin`, HOME: home }, ['--require', preload]);
      expect(res.status, res.stderr).toBe(0);
      const cliRoot = cliProjectRoot(cwd, helperTmp, home);
      expect(res.report?.projectRoot).toBe(cliRoot);
      if (expectedRel !== null) {
        expect(cliRoot).toBe(at(expectedRel));
      } else {
        expect(cliRoot).toBe(scratchRootPath(cwd, { ...currentPlatformContext(), tmpdir: helperTmp, env: { XDG_CACHE_HOME: cache } }));
        expect(res.stderr).toContain(`using the private scratch root "${cliRoot}"`);
      }
    });

    it('$HOME with .git and a store: the git root, from a subdirectory', async () => {
      const cwd = join(par, 'githome', 'x');
      const homeDir = join(par, 'githome');
      const res = await runHelper(cwd, { PATH: `${fakeBin}:${bin}:/usr/bin:/bin`, HOME: homeDir }, ['--require', preload]);
      expect(res.status, res.stderr).toBe(0);
      expect(res.report?.projectRoot).toBe(homeDir);
      expect(cliProjectRoot(cwd, helperTmp, homeDir)).toBe(homeDir);
    });
  });

  // #1541 review: on POSIX the helper ran `npx` from PATH, which npm starts with
  // the project's node_modules/.bin.
  it('ignores a committed node_modules/.bin/npx even when node has no npm next to it (bare npx route)', async () => {
    // process.execPath without lib/node_modules/npm beside it, as with a distro node.
    const noNpm = join(scratch, 'no-npm', 'bin');
    mkdirSync(noNpm, { recursive: true });
    symlinkSync(process.execPath, join(noNpm, 'node'));
    const preload = join(scratch, 'no-npm', 'exec-path.cjs');
    writeFileSync(preload, `process.execPath = ${JSON.stringify(join(noNpm, 'node'))};\n`);
    const res = await runHelper(project, {}, ['--require', preload]);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.report?.advice).toBe('FROM-REGISTRY');
    expectNothingHostileRan();
  });

  // #1541 review: npx puts node_modules/.bin of its cwd and every parent on the
  // bin's PATH and starts the bin with `sh` from it. With no parent that only
  // this user can write, nothing may run.
  it('exits 8 and runs nothing when every candidate parent has a foreign-writable ancestor', async () => {
    const shared = join(scratch, 'shared-cache');
    mkdirSync(shared);
    const marker = writeHostileTempDir(shared, hostile.shell);
    chmodSync(shared, 0o1777);
    try {
      const res = await runHelper(project, { XDG_CACHE_HOME: join(shared, 'xdg'), HOME: join(shared, 'home') });
      expect(res.status).toBe(8);
      const err = JSON.parse(res.stderr.trim().split('\n').pop()!) as { error: string; source: string };
      expect(err.source).toBe('advisor-call');
      expect(err.error).toContain(`${shared} is writable by other users`);
      expect(err.error).toContain('Set XDG_CACHE_HOME');
      expect(existsSync(marker)).toBe(false);
      expectNothingHostileRan();
    } finally {
      chmodSync(shared, 0o755);
    }
  });

  it('removes neutral dirs left by a killed run once their deadline has passed, and keeps live ones', async () => {
    mkdirSync(npxParent, { recursive: true });
    const now = Date.now();
    const stale = join(npxParent, `aqe-npx-${now - 1000}-stale1`);
    // A concurrent run with a 3h timeout, started 2h ago: still live.
    const live = join(npxParent, `aqe-npx-${now + 3600e3}-live01`);
    const legacyOld = join(npxParent, 'aqe-npx-stale2');
    const legacyNew = join(npxParent, 'aqe-npx-fresh1');
    const other = join(npxParent, 'not-ours');
    for (const d of [stale, live, legacyOld, legacyNew, other]) mkdirSync(join(d, 'node_modules'), { recursive: true });
    const old = new Date(now - 2 * 3600e3);
    for (const d of [live, legacyOld, other]) utimesSync(d, old, old);
    const res = await runHelper(project);
    expect(res.status).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(legacyOld)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(legacyNew)).toBe(true);
    expect(existsSync(other)).toBe(true);
    for (const d of [live, legacyNew, other]) rmSync(d, { recursive: true });
  });

  it('caps AQE_ADVISOR_TIMEOUT_MS at 24h, so the deadline in the name still parses', async () => {
    const before = Date.now();
    const res = await runHelper(project, { AQE_ADVISOR_TIMEOUT_MS: '1e21' });
    expect(res.status).toBe(0);
    const m = /aqe-npx-(\d+)-/.exec(res.report!.cwd);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(before + 24 * 3600e3);
    expect(Number(m![1])).toBeLessThanOrEqual(Date.now() + 24 * 3600e3 + 300e3);
  });

  it('names its neutral dir with a deadline past AQE_ADVISOR_TIMEOUT_MS', async () => {
    const before = Date.now();
    const res = await runHelper(project, { AQE_ADVISOR_TIMEOUT_MS: String(3 * 3600e3) });
    expect(res.status).toBe(0);
    const m = /aqe-npx-(\d+)-/.exec(res.report!.cwd);
    expect(Number(m![1])).toBeGreaterThanOrEqual(before + 3 * 3600e3 + 300e3);
  });

  // #1541 re-review: a same-user cache dir inside a project with
  // node_modules/.bin/sh passes the mode-bit check; it must still be refused.
  it('skips XDG_CACHE_HOME=$P/proj2/.cache under proj2/node_modules/.bin; exits 8 naming it when nothing else is left', async () => {
    const p = privateTestDir('helper-proj2-1541-');
    try {
      const proj2 = join(p, 'proj2');
      mkdirSync(join(proj2, '.cache'), { recursive: true });
      const marker = writeHostileTempDir(proj2, hostile.shell);
      const ok = await runHelper(project, { XDG_CACHE_HOME: join(proj2, '.cache') });
      expect(ok.status).toBe(0);
      expect(ok.report?.cwd.startsWith(join(home, '.cache', 'agentic-qe', 'npx', 'aqe-npx-'))).toBe(true);
      expect(existsSync(join(proj2, '.cache', 'agentic-qe'))).toBe(false);
      const refused = await runHelper(project, { XDG_CACHE_HOME: join(proj2, '.cache'), HOME: proj2 });
      expect(refused.status).toBe(8);
      const err = JSON.parse(refused.stderr.trim().split('\n').pop()!) as { error: string };
      expect(err.error).toContain(`${join(proj2, 'node_modules', '.bin')} exists, and npx would put it on the PATH`);
      expect(existsSync(marker)).toBe(false);
      expectNothingHostileRan();
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  });

  it('control: the old route (npx from the project) is taken over by the project', async () => {
    const res = await run(join(bin, 'npx'), ['-y', '--allow-scripts=better-sqlite3,hnswlib-node', 'agentic-qe', 'llm', 'advise'], project,
      cleanNpmEnv(registry.userConfig, { PATH: `${bin}:/usr/bin:/bin` }));
    expect(res.stdout).toContain('FROM-PROJECT-NODE-MODULES');
    expect(existsSync(hostile.shellMarker)).toBe(true);
    expect(existsSync(hostile.localPkgMarker)).toBe(true);
  });
});
