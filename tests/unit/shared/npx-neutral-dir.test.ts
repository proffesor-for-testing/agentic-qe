/**
 * #1541: the advisor's npx fallback must run from a directory whose every
 * ancestor only this user (or root) can write, because npx puts
 * node_modules/.bin of each ancestor on the PATH of what it runs and starts
 * it with `sh` from that PATH.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentPlatformContext } from '../../../src/kernel/shared-dirs.js';
import {
  createNeutralDir, ensureNpxParent, foreignWritableAncestor, linkNode, NPX_NEUTRAL_DIR_PREFIX, npxParentCandidates,
  sweepStaleNeutralDirs, type NeutralDirContext,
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
    it('Linux: XDG_CACHE_HOME, then ~/.cache, then XDG_RUNTIME_DIR; never the temp dir', () => {
      expect(npxParentCandidates(ctx({
        platform: 'linux', homedir: '/home/u', tmpdir: '/tmp', env: { XDG_CACHE_HOME: '/x/cache', XDG_RUNTIME_DIR: '/run/user/1' },
      }))).toEqual(['/x/cache/agentic-qe/npx', '/home/u/.cache/agentic-qe/npx', '/run/user/1/agentic-qe-npx']);
    });

    it('ignores relative XDG paths and an empty home', () => {
      expect(npxParentCandidates(ctx({ platform: 'linux', homedir: '', env: { XDG_CACHE_HOME: 'rel', XDG_RUNTIME_DIR: 'r' } }))).toEqual([]);
    });

    it('macOS: ~/Library/Caches first, XDG_CACHE_HOME still honoured', () => {
      expect(npxParentCandidates(ctx({ platform: 'darwin', homedir: '/Users/u', env: { XDG_CACHE_HOME: '/x' } })))
        .toEqual(['/Users/u/Library/Caches/agentic-qe/npx', '/x/agentic-qe/npx', '/Users/u/.cache/agentic-qe/npx']);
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
      }))).toThrow(new RegExp(`No private directory to run npx from.*${s}.*is writable by other users`));
    });
  });

  describe('sweepStaleNeutralDirs', () => {
    it('removes only our neutral dirs older than the limit', () => {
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
