/**
 * The private working directory the advisor's npx fallback runs from (#1534, #1541).
 *
 * npx runs a package bin through @npmcli/run-script, which puts
 * `node_modules/.bin` of the working directory and of EVERY parent up to the
 * filesystem root on the bin's PATH, and starts it with `sh` (POSIX) found on
 * that PATH. A working directory under a shared temp dir therefore lets any
 * local user plant `/tmp/node_modules/.bin/sh` (or `node`, `git`, ...) and run
 * code as the user. So the directory lives under a per-user parent whose
 * every ancestor only this user (or root) can write:
 * - POSIX: `<user cache>/agentic-qe/npx` (macOS `~/Library/Caches`, else
 *   `$XDG_CACHE_HOME`, else `~/.cache`), else `$XDG_RUNTIME_DIR/agentic-qe-npx`.
 *   A candidate with an ancestor another user could write is rejected; with
 *   none left, nothing runs.
 * - Windows: `%LOCALAPPDATA%\agentic-qe\npx`. The walk still reaches the drive
 *   root, where any user may create `C:\node_modules`, so the directory also
 *   gets a `node.cmd` that runs this node: npm's bin shims fall back to
 *   `node` from PATH, and this one comes before the drive root's.
 *
 * Dependency-free on purpose: `.claude/helpers/advisor-call.cjs` carries a
 * copy of the same rules and must stay in step.
 *
 * @module shared/npx-neutral-dir
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { currentPlatformContext, type PlatformContext } from '../kernel/shared-dirs.js';
import { CMD_UNSAFE } from './npm-cli-invocation.js';

/** Prefix of the throwaway directories the npx routes run from. */
export const NPX_NEUTRAL_DIR_PREFIX = 'aqe-npx-';

/** Neutral dirs older than this are removed by the next run (left by a killed run). */
export const STALE_NEUTRAL_DIR_MS = 60 * 60 * 1000;


export interface NeutralDirContext extends PlatformContext {
  /** Effective uid/gid (POSIX). Default: process.getuid()/getgid(). */
  uid?: number;
  gid?: number;
}

/** Candidate parents for the neutral dir, most preferred first. */
export function npxParentCandidates(ctx: NeutralDirContext = currentPlatformContext()): string[] {
  if (ctx.platform === 'win32') {
    const base = ctx.env.LOCALAPPDATA || path.win32.join(ctx.homedir, 'AppData', 'Local');
    return [path.win32.join(base, 'agentic-qe', 'npx')];
  }
  const api = path.posix;
  const out: string[] = [];
  const add = (base: string | undefined, ...rest: string[]) => {
    if (base && api.isAbsolute(base)) {
      const dir = api.join(base, ...rest);
      if (!out.includes(dir)) out.push(dir);
    }
  };
  if (ctx.platform === 'darwin') add(ctx.homedir, 'Library', 'Caches', 'agentic-qe', 'npx');
  add(ctx.env.XDG_CACHE_HOME, 'agentic-qe', 'npx');
  add(ctx.homedir, '.cache', 'agentic-qe', 'npx');
  add(ctx.env.XDG_RUNTIME_DIR, 'agentic-qe-npx');
  return out;
}

/**
 * The first directory from `dir` up to the root that a user other than this
 * one could write to (POSIX), or undefined when there is none. Owners other
 * than this user and root, world-writable dirs (sticky or not) and
 * group-writable dirs of another group all count. Missing dirs count too.
 */
export function foreignWritableAncestor(dir: string, ctx: NeutralDirContext = currentPlatformContext()): string | undefined {
  const uid = ctx.uid ?? process.getuid?.() ?? -1;
  const gid = ctx.gid ?? process.getgid?.() ?? -1;
  let current = dir;
  for (;;) {
    let st: fs.Stats;
    try { st = fs.statSync(current); } catch { return current; }
    const ownerOk = st.uid === uid || st.uid === 0;
    const otherWrite = (st.mode & 0o002) !== 0;
    const groupWrite = (st.mode & 0o020) !== 0 && st.gid !== gid;
    if (!ownerOk || otherWrite || groupWrite) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * Create (or reuse) the private parent: the first candidate that can be made
 * 0700 and has no foreign-writable ancestor. Throws, naming each candidate's
 * problem, when there is none.
 */
export function ensureNpxParent(ctx: NeutralDirContext = currentPlatformContext()): string {
  const problems: string[] = [];
  for (const candidate of npxParentCandidates(ctx)) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      if (ctx.platform === 'win32') return candidate;
      fs.chmodSync(candidate, 0o700);
      const real = fs.realpathSync(candidate);
      const bad = foreignWritableAncestor(real, ctx);
      if (!bad) return real;
      problems.push(`${candidate}: ${bad} is writable by other users`);
    } catch (err) {
      problems.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    'No private directory to run npx from: npx puts node_modules/.bin of every parent directory on the PATH of what it '
    + `runs, so each parent must be writable only by you. ${problems.join('; ') || 'no candidate (no home directory)'}. `
    + 'Set XDG_CACHE_HOME to a directory only you can write, or install agentic-qe so no npx is needed.',
  );
}

/** Remove neutral dirs in `parent` older than `maxAgeMs` (best effort). */
export function sweepStaleNeutralDirs(parent: string, now = Date.now(), maxAgeMs = STALE_NEUTRAL_DIR_MS): void {
  let names: string[];
  try { names = fs.readdirSync(parent); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(NPX_NEUTRAL_DIR_PREFIX)) continue;
    const dir = path.join(parent, name);
    try {
      if (now - fs.lstatSync(dir).mtimeMs > maxAgeMs) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* in use (Windows) or already gone */ }
  }
}

/** Put this node first in `binDir`: a symlink on POSIX, a node.cmd on Windows. */
export function linkNode(binDir: string, execPath: string, platform: NodeJS.Platform): void {
  if (platform !== 'win32') {
    fs.symlinkSync(execPath, path.join(binDir, 'node'));
    return;
  }
  if (CMD_UNSAFE.test(execPath)) {
    throw new Error(`Cannot write node.cmd for ${JSON.stringify(execPath)}: the path holds a character cmd.exe interprets`);
  }
  fs.writeFileSync(path.join(binDir, 'node.cmd'), `@"${execPath}" %*\r\n`);
}

export interface NeutralDir {
  dir: string;
  /** Removes the directory (best effort, never throws). Safe to call more than once. */
  cleanup(): void;
}

/**
 * A fresh neutral dir under the private parent, holding `node_modules/.bin`
 * with this node linked in. `parent` overrides the parent (tests only).
 */
export function createNeutralDir(options: {
  execPath?: string;
  platform?: NodeJS.Platform;
  parent?: string;
  ctx?: NeutralDirContext;
} = {}): NeutralDir {
  const platform = options.platform ?? process.platform;
  const parent = options.parent ?? ensureNpxParent(options.ctx ?? { ...currentPlatformContext(), platform });
  sweepStaleNeutralDirs(parent);
  const dir = fs.mkdtempSync(path.join(parent, NPX_NEUTRAL_DIR_PREFIX));
  let removed = false;
  const cleanup = (): void => {
    if (removed) return;
    removed = true;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort: e.g. still in use on Windows */ }
  };
  try {
    const bin = path.join(dir, 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    linkNode(bin, options.execPath ?? process.execPath, platform);
  } catch (err) {
    cleanup();
    throw err;
  }
  return { dir, cleanup };
}
