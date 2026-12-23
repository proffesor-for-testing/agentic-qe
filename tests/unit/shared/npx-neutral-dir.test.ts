/**
 * #1541: the advisor's npx fallback must run from a directory whose every
 * ancestor only this user (or root) can write, because npx puts
 * node_modules/.bin of each ancestor on the PATH of what it runs and starts
 * it with `sh` from that PATH.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentPlatformContext } from '../../../src/kernel/shared-dirs.js';
import {
  createNeutralDir, ensureNpxParent, foreignWritableAncestor, linkNode, nodeModulesBinAbove, NPX_NEUTRAL_DIR_PREFIX,
  MAX_RUN_TIMEOUT_MS, npxParentCandidates, npxParentProblem, NpxDirUnavailableError, STALE_NEUTRAL_DIR_MS, sweepStaleNeutralDirs, type NeutralDirContext,
} from '../../../src/shared/npx-neutral-dir.js';
import { privateTestDir } from '../../fixtures/npx-hostile-project';

const POSIX = process.platform !== 'win32';

describe('npx neutral dir (#1541)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });
  const priv = (): string => {
    const dir = privateTestDir('npx-neutral-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  /** A sticky world-writable dir like /tmp, restored to 0755 after the test. */
  const shared = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'npx-neutral-shared-')));
    chmodSync(dir, 0o1777);
    cleanups.push(() => { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); });
    return dir;
  };
  const ctx = (over: Partial<NeutralDirContext>): NeutralDirContext => ({ ...currentPlatformContext(), env: {}, ...over });

  describe('npxParentCandidates', () => {
    it('Linux: XDG_CACHE_HOME, ~/.cache, XDG_RUNTIME_DIR, and the temp dir last (checked like the rest)', () => {
      expect(npxParentCandidates(ctx({
        platform: 'linux', homedir: '/home/u', tmpdir: '/tmp', env: { XDG_CACHE_HOME: '/x/cache', XDG_RUNTIME_DIR: '/run/user/1' },
      }))).toEqual(['/x/cache/agentic-qe/npx', '/home/u/.cache/agentic-qe/npx', '/run/user/1/agentic-qe-npx', '/tmp/agentic-qe-npx']);
    });

    it('ignores relative XDG paths, an empty home and an empty temp dir', () => {
      expect(npxParentCandidates(ctx({ platform: 'linux', homedir: '', tmpdir: '', env: { XDG_CACHE_HOME: 'rel', XDG_RUNTIME_DIR: 'r' } }))).toEqual([]);
    });

    it('macOS: ~/Library/Caches first, XDG_CACHE_HOME still honoured, the per-user temp dir last', () => {
      expect(npxParentCandidates(ctx({ platform: 'darwin', homedir: '/Users/u', tmpdir: '/var/folders/ab/xyz/T', env: { XDG_CACHE_HOME: '/x' } })))
        .toEqual(['/Users/u/Library/Caches/agentic-qe/npx', '/x/agentic-qe/npx', '/Users/u/.cache/agentic-qe/npx', '/var/folders/ab/xyz/T/agentic-qe-npx']);
    });

    it('Windows: %LOCALAPPDATA%\\agentic-qe\\npx', () => {
      expect(npxParentCandidates(ctx({ platform: 'win32', homedir: 'C:\\Users\\u', env: { LOCALAPPDATA: 'D:\\L' } })))
        .toEqual(['D:\\L\\agentic-qe\\npx']);
      expect(npxParentCandidates(ctx({ platform: 'win32', homedir: 'C:\\Users\\u', env: {} })))
        .toEqual(['C:\\Users\\u\\AppData\\Local\\agentic-qe\\npx']);
    });
  });

  describe.runIf(POSIX)('foreignWritableAncestor', () => {
    it('accepts a private dir', () => {
      expect(foreignWritableAncestor(priv())).toBeUndefined();
    });

    it('names a sticky world-writable ancestor (shared /tmp)', () => {
      const s = shared();
      mkdirSync(join(s, 'a', 'b'), { recursive: true });
      expect(foreignWritableAncestor(join(s, 'a', 'b'))).toBe(s);
    });

    it('names a dir owned by another user, and a group-writable dir of another group', () => {
      const dir = priv();
      expect(foreignWritableAncestor(dir, ctx({ uid: 123456 }))).toBe(dir);
      chmodSync(dir, 0o770);
      expect(foreignWritableAncestor(dir, ctx({ gid: 123456 }))).toBe(dir);
      expect(foreignWritableAncestor(dir)).toBeUndefined();
    });

    it('treats a missing dir as unsafe', () => {
      const missing = join(priv(), 'missing');
      expect(foreignWritableAncestor(missing)).toBe(missing);
    });
  });

  describe.runIf(POSIX)('ensureNpxParent', () => {
    it('creates the first candidate 0700 when it is private', () => {
      const cache = priv();
      const parent = ensureNpxParent(ctx({ platform: 'linux', homedir: '', env: { XDG_CACHE_HOME: cache } }));
      expect(parent).toBe(join(cache, 'agentic-qe', 'npx'));
      expect(readdirSync(join(cache, 'agentic-qe'))).toEqual(['npx']);
    });

    it('skips a candidate under a shared dir and takes the next private one', () => {
      const s = shared();
      const home = priv();
      const parent = ensureNpxParent(ctx({ platform: 'linux', homedir: home, env: { XDG_CACHE_HOME: join(s, 'cache') } }));
      expect(parent).toBe(join(home, '.cache', 'agentic-qe', 'npx'));
    });

    it('throws, naming each candidate, when every candidate is under a shared dir', () => {
      const s = shared();
      expect(() => ensureNpxParent(ctx({
        platform: 'linux', homedir: join(s, 'home'), env: { XDG_CACHE_HOME: join(s, 'cache'), XDG_RUNTIME_DIR: join(s, 'run') },
      }))).toThrow(new RegExp(`no private directory to run it from.*${s}.*is writable by other users`));
    });

    it('falls back to a private temp dir (macOS /var/folders) when the home cache is refused', () => {
      const s = shared();
      const tmp = priv();
      expect(ensureNpxParent(ctx({ platform: 'darwin', homedir: join(s, 'home'), tmpdir: tmp, env: {} })))
        .toBe(join(tmp, 'agentic-qe-npx'));
    });

    it('refuses a shared temp dir (Linux /tmp, mode 1777) as the last candidate too', () => {
      const s = shared();
      expect(() => ensureNpxParent(ctx({ platform: 'linux', homedir: join(s, 'home'), tmpdir: s, env: {} })))
        .toThrow(`${join(s, 'agentic-qe-npx')}: ${s} is writable by other users`);
      expect(readdirSync(s)).toEqual([]);
    });

    it('the error leads with the remedy, and is an NpxDirUnavailableError', () => {
      const s = shared();
      let err: unknown;
      try { ensureNpxParent(ctx({ platform: 'linux', homedir: join(s, 'home'), tmpdir: s, env: {} })); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(NpxDirUnavailableError);
      expect((err as Error).message.indexOf('Set XDG_CACHE_HOME')).toBeLessThan(120);
    });

    it('refuses a cache under a project with node_modules/.bin, naming it (reviewer repro: XDG_CACHE_HOME=$P/proj2/.cache)', () => {
      const p = priv();
      const planted = join(p, 'proj2', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      mkdirSync(join(p, 'proj2', '.cache'));
      const home = priv();
      expect(ensureNpxParent(ctx({ platform: 'linux', homedir: home, env: { XDG_CACHE_HOME: join(p, 'proj2', '.cache') } })))
        .toBe(join(home, '.cache', 'agentic-qe', 'npx'));
      expect(() => ensureNpxParent(ctx({ platform: 'linux', homedir: join(p, 'proj2'), env: { XDG_CACHE_HOME: join(p, 'proj2', '.cache') } })))
        .toThrow(`${planted} exists, and npx would put it on the PATH`);
      expect(existsSync(join(p, 'proj2', '.cache', 'agentic-qe'))).toBe(false);
    });

    it('creates nothing for a rejected candidate: a symlinked XDG_CACHE_HOME into a shared dir', () => {
      const s = shared();
      mkdirSync(join(s, 'sharedx'));
      const home = priv();
      symlinkSync(join(s, 'sharedx'), join(home, 'link'));
      const parent = ensureNpxParent(ctx({ platform: 'linux', homedir: home, env: { XDG_CACHE_HOME: join(home, 'link') } }));
      expect(parent).toBe(join(home, '.cache', 'agentic-qe', 'npx'));
      expect(readdirSync(join(s, 'sharedx'))).toEqual([]);
    });
  });

  it('Windows refusal: says only LOCALAPPDATA or removing the node_modules/.bin helps the helper', () => {
    const msg = new NpxDirUnavailableError(['C:\\x: C:\\node_modules\\.bin exists'], 'win32').message;
    expect(msg).toContain('Set LOCALAPPDATA');
    expect(msg).toContain('not advisor-call.cjs, which always uses npx on Windows');
    expect(msg).not.toContain('XDG_CACHE_HOME');
    expect(new NpxDirUnavailableError([], 'linux').message).toContain('Set XDG_CACHE_HOME');
  });

  describe('node_modules/.bin above the parent', () => {
    it('nodeModulesBinAbove names the nearest one, and undefined when there is none', () => {
      const p = priv();
      expect(nodeModulesBinAbove(join(p, 'a', 'b'))).toBeUndefined();
      mkdirSync(join(p, 'node_modules', '.bin'), { recursive: true });
      expect(nodeModulesBinAbove(join(p, 'a', 'b'))).toBe(join(p, 'node_modules', '.bin'));
    });

    it.runIf(POSIX)('a dangling node_modules/.bin symlink counts', () => {
      const p = priv();
      mkdirSync(join(p, 'node_modules'));
      symlinkSync(join(p, 'nowhere'), join(p, 'node_modules', '.bin'));
      expect(nodeModulesBinAbove(join(p, 'x'))).toBe(join(p, 'node_modules', '.bin'));
    });

    it('Windows rules (no mode-bit check) still refuse it, as for C:\\node_modules\\.bin', () => {
      const p = priv();
      mkdirSync(join(p, 'node_modules', '.bin'), { recursive: true });
      const candidate = join(p, 'Users', 'u', 'AppData', 'Local', 'agentic-qe', 'npx');
      expect(npxParentProblem(candidate, ctx({ platform: 'win32', uid: 123456 })))
        .toBe(`${join(p, 'node_modules', '.bin')} exists, and npx would put it on the PATH`);
      rmSync(join(p, 'node_modules'), { recursive: true });
      expect(npxParentProblem(candidate, ctx({ platform: 'win32', uid: 123456 }))).toBeUndefined();
    });
  });

  describe('sweepStaleNeutralDirs', () => {
    it('removes dirs whose named deadline has passed, keeps those whose has not, whatever their age', () => {
      const parent = priv();
      const now = Date.now();
      const past = `${NPX_NEUTRAL_DIR_PREFIX}${now - 1}-aaaaaa`;
      const future = `${NPX_NEUTRAL_DIR_PREFIX}${now + 3 * 3600e3}-bbbbbb`;
      for (const d of [past, future]) mkdirSync(join(parent, d));
      const old = new Date(now - 2 * 3600e3);
      utimesSync(join(parent, future), old, old);
      sweepStaleNeutralDirs(parent, now);
      expect(readdirSync(parent)).toEqual([future]);
    });

    it('removes only our neutral dirs without a deadline older than the limit', () => {
      const parent = priv();
      const stale = join(parent, `${NPX_NEUTRAL_DIR_PREFIX}old`);
      const fresh = join(parent, `${NPX_NEUTRAL_DIR_PREFIX}new`);
      const other = join(parent, 'other');
      for (const d of [stale, fresh, other]) mkdirSync(d);
      const old = new Date(Date.now() - 2 * 3600e3);
      utimesSync(stale, old, old);
      utimesSync(other, old, old);
      sweepStaleNeutralDirs(parent);
      expect(readdirSync(parent).sort()).toEqual([`${NPX_NEUTRAL_DIR_PREFIX}new`, 'other']);
    });

    it('does nothing when the parent is missing', () => {
      expect(() => sweepStaleNeutralDirs(join(priv(), 'missing'))).not.toThrow();
    });
  });

  describe('linkNode', () => {
    it.runIf(POSIX)('POSIX: node symlinked to the running node', () => {
      const bin = priv();
      linkNode(bin, process.execPath, 'linux');
      expect(readlinkSync(join(bin, 'node'))).toBe(process.execPath);
    });

    it('Windows: node.cmd running node.exe by absolute path', () => {
      const bin = priv();
      linkNode(bin, 'C:\\Users\\Ann & Bob\\node\\node.exe', 'win32');
      expect(readFileSync(join(bin, 'node.cmd'), 'utf8')).toBe('@"C:\\Users\\Ann & Bob\\node\\node.exe" %*\r\n');
    });

    it('Windows: refuses a node path cmd.exe would interpret', () => {
      const bin = priv();
      expect(() => linkNode(bin, 'C:\\100%\\node.exe', 'win32')).toThrow(/cmd\.exe interprets/);
      expect(existsSync(join(bin, 'node.cmd'))).toBe(false);
    });
  });

  it('createNeutralDir: the name carries a deadline past the run timeout, so a long run is not swept', () => {
    const parent = priv();
    const before = Date.now();
    const long = createNeutralDir({ parent, timeoutMs: 3 * 3600e3 });
    const deadline = Number(/aqe-npx-(\d+)-/.exec(long.dir)![1]);
    expect(deadline).toBeGreaterThanOrEqual(before + 3 * 3600e3);
    const short = createNeutralDir({ parent });
    expect(Number(/aqe-npx-(\d+)-/.exec(short.dir)![1])).toBeGreaterThanOrEqual(before + STALE_NEUTRAL_DIR_MS);
    sweepStaleNeutralDirs(parent, before + 2 * 3600e3);
    expect(existsSync(long.dir)).toBe(true);
    expect(existsSync(short.dir)).toBe(false);
    long.cleanup();
  });

  it('createNeutralDir: an absurd timeout (1e21, Infinity) is capped, so the name still parses', () => {
    const parent = priv();
    for (const timeoutMs of [1e21, Infinity]) {
      const before = Date.now();
      const nd = createNeutralDir({ parent, timeoutMs });
      const m = /^aqe-npx-(\d+)-/.exec(nd.dir.slice(parent.length + 1));
      expect(m).not.toBeNull();
      expect(Number(m![1])).toBeGreaterThanOrEqual(before + MAX_RUN_TIMEOUT_MS);
      expect(Number(m![1])).toBeLessThanOrEqual(Date.now() + MAX_RUN_TIMEOUT_MS + 5 * 60e3);
      nd.cleanup();
    }
  });

  it('createNeutralDir: fresh dir with node_modules/.bin, removed by cleanup; nothing left on failure', () => {
    const parent = priv();
    const nd = createNeutralDir({ parent, platform: 'win32', execPath: 'C:\\node\\node.exe' });
    expect(nd.dir.startsWith(join(parent, NPX_NEUTRAL_DIR_PREFIX))).toBe(true);
    expect(readdirSync(join(nd.dir, 'node_modules', '.bin'))).toEqual(['node.cmd']);
    nd.cleanup();
    nd.cleanup();
    expect(existsSync(nd.dir)).toBe(false);
    expect(() => createNeutralDir({ parent, platform: 'win32', execPath: 'C:\\%x%\\node.exe' })).toThrow();
    expect(readdirSync(parent)).toEqual([]);
  });
});
