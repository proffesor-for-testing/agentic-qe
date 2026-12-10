/**
 * The private working directory the advisor's npx fallback runs from (#1534, #1541).
 *
 * npx runs a package bin through @npmcli/run-script, which puts
 * `node_modules/.bin` of the working directory and of EVERY parent up to the
 * filesystem root on the bin's PATH, and starts it with `sh` (POSIX) found on
 * that PATH. Whatever the bin then starts by name (`claude`, `codex`, `git`,
 * ...) is looked up there too. A working directory under a shared temp dir
 * therefore lets any local user plant `/tmp/node_modules/.bin/sh` and run code
 * as the user. So the directory lives under a per-user parent that passes two
 * checks, made on the existing part of the path before anything is created
 * and again once it exists:
 * - POSIX: every ancestor is owned by this user or root and writable by no one
 *   else (no o+w, no g+w for another group).
 * - All platforms: no ancestor holds a `node_modules/.bin`. On Windows this is
 *   what keeps a `C:\node_modules\.bin` (any user may create it at a drive
 *   root) off the PATH.
 *
 * Candidates: POSIX `<user cache>/agentic-qe/npx` (macOS `~/Library/Caches`,
 * `$XDG_CACHE_HOME`, `~/.cache`), then `$XDG_RUNTIME_DIR/agentic-qe-npx`, then
 * `<os.tmpdir()>/agentic-qe-npx` (per-user on macOS; a shared /tmp fails the
 * checks); Windows `%LOCALAPPDATA%\agentic-qe\npx`. With none passing,
 * nothing runs: a planted `C:\node_modules\.bin` turns the Windows npx route
 * off for every user, which is the intended trade for not running it.
 * The neutral dir also gets its own `node` (a `node.cmd` on Windows) that runs
 * this node, found before any other on that PATH.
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

/** Lifetime of a neutral dir whose run has no known timeout, and the floor for any other. */
export const STALE_NEUTRAL_DIR_MS = 60 * 60 * 1000;

/** Added to a run's timeout before its dir may be swept. */
const SWEEP_MARGIN_MS = 5 * 60 * 1000;

/** Longest run timeout a dir name carries (keeps the deadline a plain integer). */
export const MAX_RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface NeutralDirContext extends PlatformContext {
  /** Effective uid/gid (POSIX). Default: process.getuid()/getgid(). */
  uid?: number;
  gid?: number;
}

/** No directory passed the checks: nothing may run. The message leads with the remedy. */
export class NpxDirUnavailableError extends Error {
  constructor(problems: string[], platform: NodeJS.Platform = process.platform) {
    const remedy = platform === 'win32'
      ? 'Set LOCALAPPDATA to a directory with no node_modules/.bin in it or any parent, or remove the node_modules/.bin '
        + 'named below. Installing agentic-qe helps the MCP server but not advisor-call.cjs, which always uses npx on Windows.'
      : 'Set XDG_CACHE_HOME to a directory only you can write, with no node_modules/.bin in it or any parent, '
        + 'or install agentic-qe.';
    super(
      `Cannot run agentic-qe through npx: no private directory to run it from. ${remedy} `
      + `Rejected: ${problems.join('; ') || 'no candidate (no home directory)'}`,
    );
    this.name = 'NpxDirUnavailableError';
  }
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
  add(ctx.tmpdir, 'agentic-qe-npx');
  return out;
}

/** Each directory from `dir` up to the filesystem root. */
function* selfAndAncestors(dir: string): Generator<string> {
  for (let current = dir; ; current = path.dirname(current)) {
    yield current;
    if (path.dirname(current) === current) return;
  }
}

/**
 * The first directory from `dir` up to the root that a user other than this
 * one could write to (POSIX), or undefined when there is none. Owners other
 * than this user and root, world-writable dirs (sticky or not) and
 * group-writable dirs of another group all count. Missing dirs count too.
 * ACLs and a primary group shared with other users are not visible here.
 */
export function foreignWritableAncestor(dir: string, ctx: NeutralDirContext = currentPlatformContext()): string | undefined {
  const uid = ctx.uid ?? process.getuid?.() ?? -1;
  const gid = ctx.gid ?? process.getgid?.() ?? -1;
  for (const current of selfAndAncestors(dir)) {
    let st: fs.Stats;
    try { st = fs.statSync(current); } catch { return current; }
    const ownerOk = st.uid === uid || st.uid === 0;
    const otherWrite = (st.mode & 0o002) !== 0;
    const groupWrite = (st.mode & 0o020) !== 0 && st.gid !== gid;
    if (!ownerOk || otherWrite || groupWrite) return current;
  }
  return undefined;
}

/** The first `<ancestor>/node_modules/.bin` that exists, from `dir` up to the root. */
export function nodeModulesBinAbove(dir: string): string | undefined {
  for (const current of selfAndAncestors(dir)) {
    const bin = path.join(current, 'node_modules', '.bin');
    try {
      fs.lstatSync(bin);
      return bin;
    } catch { /* absent */ }
  }
  return undefined;
}

/** Why `dir` (resolved through its deepest existing ancestor) cannot hold neutral dirs, or undefined. */
export function npxParentProblem(dir: string, ctx: NeutralDirContext = currentPlatformContext()): string | undefined {
  let existing = dir;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  let real: string;
  try { real = fs.realpathSync(existing); } catch (err) { return `${existing}: ${err instanceof Error ? err.message : String(err)}`; }
  if (ctx.platform !== 'win32') {
    const foreign = foreignWritableAncestor(real, ctx);
    if (foreign) return `${foreign} is writable by other users`;
  }
  const bin = nodeModulesBinAbove(real);
  if (bin) return `${bin} exists, and npx would put it on the PATH`;
  return undefined;
}

/**
 * Create (or reuse) the private parent: the first candidate that passes
 * {@link npxParentProblem} before it is created and again after. Throws
 * {@link NpxDirUnavailableError}, naming each candidate's problem, when none does.
 */
export function ensureNpxParent(ctx: NeutralDirContext = currentPlatformContext()): string {
  const problems: string[] = [];
  for (const candidate of npxParentCandidates(ctx)) {
    try {
      const before = npxParentProblem(candidate, ctx);
      if (before) { problems.push(`${candidate}: ${before}`); continue; }
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      if (ctx.platform !== 'win32') fs.chmodSync(candidate, 0o700);
      const real = fs.realpathSync(candidate);
      const after = npxParentProblem(real, ctx);
      if (!after) return real;
      problems.push(`${candidate}: ${after}`);
    } catch (err) {
      problems.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new NpxDirUnavailableError(problems, ctx.platform);
}

/**
 * Remove neutral dirs in `parent` whose run is over (best effort). A dir is
 * named `aqe-npx-<deadline ms>-XXXXXX`: it goes once that deadline has passed.
 * Dirs without a deadline in their name go when older than {@link STALE_NEUTRAL_DIR_MS}.
 */
export function sweepStaleNeutralDirs(parent: string, now = Date.now()): void {
  let names: string[];
  try { names = fs.readdirSync(parent); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(NPX_NEUTRAL_DIR_PREFIX)) continue;
    const dir = path.join(parent, name);
    try {
      const deadline = /^aqe-npx-(\d+)-/.exec(name);
      const expired = deadline ? now > Number(deadline[1]) : now - fs.lstatSync(dir).mtimeMs > STALE_NEUTRAL_DIR_MS;
      if (expired) fs.rmSync(dir, { recursive: true, force: true });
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
 * with this node linked in. Its name carries the time after which other runs
 * may sweep it: `timeoutMs` (the run's own limit) plus a margin, never less
 * than {@link STALE_NEUTRAL_DIR_MS}; a timeout over {@link MAX_RUN_TIMEOUT_MS} counts as that. `parent` overrides the parent (tests only).
 */
export function createNeutralDir(options: {
  execPath?: string;
  platform?: NodeJS.Platform;
  parent?: string;
  ctx?: NeutralDirContext;
  timeoutMs?: number;
} = {}): NeutralDir {
  const platform = options.platform ?? process.platform;
  const parent = options.parent ?? ensureNpxParent(options.ctx ?? { ...currentPlatformContext(), platform });
  sweepStaleNeutralDirs(parent);
  const timeoutMs = Math.min(Number(options.timeoutMs) || 0, MAX_RUN_TIMEOUT_MS);
  const deadline = Date.now() + Math.max(STALE_NEUTRAL_DIR_MS, timeoutMs + SWEEP_MARGIN_MS);
  const dir = fs.mkdtempSync(path.join(parent, `${NPX_NEUTRAL_DIR_PREFIX}${deadline}-`));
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
