/**
 * Phase test-file resolution (#1694).
 *
 * A phase's `testPatterns` are globs (`**\/*.test.ts`), with a leading `!`
 * for exclusions. Vitest reads positional arguments as file-name substring
 * filters, not globs, so a glob handed to it matches nothing and the phase
 * runs zero tests. The scheduler therefore expands the globs itself and gives
 * the runner the matching files.
 */

import { glob } from 'glob';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Directories Vitest never collects tests from by default. */
export const DEFAULT_PHASE_IGNORES: readonly string[] = ['**/node_modules/**', '**/.git/**'];

export interface PhasePatternSet {
  include: string[];
  exclude: string[];
}

/** Split phase patterns into include globs and `!`-prefixed exclude globs. */
export function splitPhasePatterns(patterns: readonly string[]): PhasePatternSet {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (pattern.length === 0) continue;
    if (pattern.startsWith('!')) {
      const negated = pattern.slice(1).trim();
      if (negated.length > 0) exclude.push(negated);
    } else {
      include.push(pattern);
    }
  }
  return { include, exclude };
}

/**
 * Project-relative POSIX paths of the files a phase's patterns select, sorted.
 * Exclusions and node_modules/.git are never returned.
 */
export async function resolvePhaseFiles(patterns: readonly string[], cwd: string): Promise<string[]> {
  const { include, exclude } = splitPhasePatterns(patterns);
  if (include.length === 0) return [];
  const files = await glob(include, {
    cwd,
    ignore: [...DEFAULT_PHASE_IGNORES, ...exclude],
    nodir: true,
    dot: true,
    posix: true,
  });
  return [...new Set(files)].sort();
}

/** Project-relative POSIX spelling of `file` (absolute or relative to `cwd`). */
export function toProjectRelative(file: string, cwd: string): string {
  const absolute = isAbsolute(file) ? file : resolve(cwd, file);
  return relative(cwd, absolute).split(sep).join('/');
}

/**
 * The subset of `files` that a phase's patterns select, in the order given.
 * Uses the same matcher as a full phase run, so exclusions apply here too.
 */
export async function filterFilesForPhase(
  files: readonly string[],
  patterns: readonly string[],
  cwd: string
): Promise<string[]> {
  const phaseFiles = new Set(await resolvePhaseFiles(patterns, cwd));
  return files.filter(file => phaseFiles.has(toProjectRelative(file, cwd)));
}

/** Human-readable reason a phase ran nothing because no file matched. */
export function noMatchingFilesMessage(patterns: readonly string[], cwd: string): string {
  return `no test files matched the phase patterns (${patterns.join(', ')}) in ${cwd}; nothing was run`;
}

/**
 * Windows refuses command lines longer than 32,767 characters. Leave room for
 * the executable path; an over-long phase is reported instead of failing to
 * spawn with an opaque error.
 */
export const WIN32_MAX_COMMAND_LINE = 32_000;

/** Error message when `args` cannot be passed on `platform`'s command line, else undefined. */
export function commandLineTooLongError(
  args: readonly string[],
  fileCount: number,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== 'win32') return undefined;
  const length = args.reduce((sum, arg) => sum + arg.length + 3, 0);
  if (length <= WIN32_MAX_COMMAND_LINE) return undefined;
  return `the phase selects ${fileCount} test files, which is too long for a Windows command line ` +
    `(${length} > ${WIN32_MAX_COMMAND_LINE} characters); nothing was run. Narrow the phase's testPatterns`;
}
