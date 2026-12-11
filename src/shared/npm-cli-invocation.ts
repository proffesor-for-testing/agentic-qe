/**
 * Run npm / npx without a shell on every platform.
 *
 * On Windows `npm` and `npx` are `npm.cmd` / `npx.cmd` batch shims. Since the
 * CVE-2024-27980 fix (Node 18.20.2 / 20.12.2 / 21.7.3+), child_process refuses
 * to start a `.cmd`/`.bat` without `shell: true` and fails with EINVAL. Turning
 * the shell on would route caller-supplied arguments through cmd.exe, so we run
 * the JavaScript CLI that ships next to node.exe with process.execPath instead
 * (#812, #872).
 */

import { existsSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';

export type NpmCliTool = 'npm' | 'npx';

/**
 * Resolve `[executable, leadingArgs]` for npm/npx.
 *
 * - POSIX: `[tool, []]` (the real executable on PATH; unchanged behaviour).
 * - Windows: `[execPath, ['<node dir>\\node_modules\\npm\\bin\\<tool>-cli.js']]`,
 *   or `null` when that layout is absent. Callers must then fail clearly rather
 *   than spawn `<tool>.cmd` without a shell.
 */
export function npmCliInvocation(
  tool: NpmCliTool,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): [string, string[]] | null {
  if (platform !== 'win32') return [tool, []];
  const cli = nodeBundledNpmCli(tool, platform, execPath, exists);
  return cli ? [execPath, [cli]] : null;
}

/**
 * `[executable, argv]` that runs `command args` without a shell (#1530).
 *
 * The bare names `npm` and `npx` go through {@link npmCliInvocation}: unchanged
 * on POSIX, node.exe + npm's JS CLI on Windows. Any other command, including an
 * explicit path to an npx binary, is returned as given. Null when `npm`/`npx`
 * cannot be started without a shell (Windows without npm's JS CLI next to
 * node.exe); callers then take their existing failure path, for example with
 * {@link npmCliUnavailableError}.
 */
export function shellFreeCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): [string, string[]] | null {
  if (command !== 'npm' && command !== 'npx') return [command, [...args]];
  const invocation = npmCliInvocation(command, platform, execPath, exists);
  return invocation ? [invocation[0], [...invocation[1], ...args]] : null;
}

/**
 * The error a caller reports when {@link shellFreeCommand} or
 * {@link npmCliInvocation} returns null. `code: 'ENOENT'`, as when the program
 * is missing, so existing "not installed" handling applies.
 */
export function npmCliUnavailableError(tool: NpmCliTool): NodeJS.ErrnoException {
  return Object.assign(
    new Error(
      `Cannot run ${tool} without a shell: node_modules\\npm\\bin\\${tool}-cli.js was not found next to node.exe ` +
      `(${tool}.cmd needs cmd.exe, which agentic-qe does not use for these arguments)`,
    ),
    { code: 'ENOENT' },
  );
}

/**
 * npm's JavaScript CLI (`npm-cli.js` / `npx-cli.js`) installed with the node
 * binary at `execPath`, or undefined when that layout is absent (e.g. a distro
 * node with npm packaged elsewhere):
 * - Windows: `<node dir>\node_modules\npm\bin\<tool>-cli.js`
 * - POSIX:   `<prefix>/lib/node_modules/npm/bin/<tool>-cli.js`, where node is `<prefix>/bin/node`
 *
 * Running it with `execPath` avoids a PATH lookup of `npm`/`npx`, which a
 * project's `node_modules/.bin` can answer when the caller was started by npm
 * (#1541).
 */
export function nodeBundledNpmCli(
  tool: NpmCliTool,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  // Host path module: it is path.win32 whenever the Windows branch runs for real.
  const cli = platform === 'win32'
    ? join(dirname(execPath), 'node_modules', 'npm', 'bin', `${tool}-cli.js`)
    : join(dirname(dirname(execPath)), 'lib', 'node_modules', 'npm', 'bin', `${tool}-cli.js`);
  return exists(cli) ? cli : undefined;
}

/**
 * Characters cmd.exe (or the CRT argv parser behind it) can act on even inside
 * double quotes: `"` ends the quoting, `%` and `!` expand variables (the latter
 * under delayed expansion), and CR/LF/NUL/other control characters end or
 * corrupt the command line. Everything else, including spaces and
 * `& | < > ( )`, is literal inside double quotes.
 *
 * `^` is literal inside double quotes too; refusing it is deliberately
 * stricter than needed, because a `.cmd` shim that re-parses `%*` through
 * `call` would treat it as an escape.
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what must be refused
export const CMD_UNSAFE = /["%!^\u0000-\u001f\u007f]/;

/**
 * One cmd.exe command line `"<program>" "<arg>" ...` for `shell: true` on
 * Windows, the last resort when npm's JS CLI is not next to node (#1528).
 *
 * `program` must be an absolute path (see {@link findOnWindowsPath}): cmd.exe
 * searches the current directory before PATH for a bare name, and a quoted bare
 * `"npx.cmd"` also makes the shim's `%~dp0` expand to the current directory.
 *
 * Every token is double-quoted, so spaces and `& | < > ( )` (as in a temp dir
 * such as `C:\Users\A&B\AppData\Local\Temp`) stay literal. A token holding a
 * character cmd.exe interprets inside quotes is refused with an error rather
 * than escaped: cmd.exe has no escape for `%` or `"` that is reliable through a
 * `.cmd` shim's `%*`. Trailing backslashes are doubled so the closing quote is
 * not escaped under the CRT argv rules node.exe uses.
 */
export function windowsCmdLine(program: string, args: readonly string[]): string {
  if (!isAbsoluteWindowsPath(program)) {
    throw new Error(`Refusing to run ${JSON.stringify(program)} through cmd.exe: the program must be an absolute path`);
  }
  return [program, ...args].map((token) => {
    if (typeof token !== 'string' || CMD_UNSAFE.test(token)) {
      throw new Error(
        `Refusing to pass ${JSON.stringify(token)} through cmd.exe: it contains a character the shell interprets (" % ! ^ or a control character)`,
      );
    }
    return `"${token.replace(/(\\+)$/, '$1$1')}"`;
  }).join(' ');
}

/** `C:\...` or a UNC path. Drive-relative (`C:foo`) and root-relative (`\foo`) paths are not absolute. */
function isAbsoluteWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/**
 * Absolute path of `name` (e.g. `npx.cmd`) in the first absolute PATH entry
 * that has it, or undefined. Unlike cmd.exe, it never looks in the current
 * directory, and it skips `.` and other relative PATH entries, so a file
 * planted in the user's project cannot be picked up (#1528).
 */
export function findOnWindowsPath(
  name: string,
  pathEnv: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  for (const raw of (pathEnv ?? '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsoluteWindowsPath(dir)) continue;
    const candidate = win32.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Environment additions for a Windows child that may go through cmd.exe
 * (npx itself runs package bins through `cmd.exe /d /s /c`): stop cmd.exe
 * searching the current directory before PATH for bare command names.
 */
export const WINDOWS_NO_CWD_EXE_SEARCH: Readonly<Record<string, string>> = { NoDefaultCurrentDirectoryInExePath: '1' };
