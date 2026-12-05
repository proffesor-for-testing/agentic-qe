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
import { dirname, join } from 'node:path';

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
  // Host path module: it is path.win32 whenever this branch runs for real.
  const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', `${tool}-cli.js`);
  return exists(cli) ? [execPath, [cli]] : null;
}

/**
 * Characters cmd.exe (or the CRT argv parser behind it) can act on even inside
 * double quotes: `"` ends the quoting, `%` and `!` expand variables (the latter
 * under delayed expansion), `^` is reserved, and CR/LF/NUL/other control
 * characters end or corrupt the command line. Everything else, including
 * spaces and `& | < > ( )`, is literal inside double quotes.
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what must be refused
const CMD_UNSAFE = /["%!^\u0000-\u001f\u007f]/;
/** A program token cmd.exe reads as one word without quotes. */
const PLAIN_PROGRAM = /^[\w.\-\\/:]+$/;

/**
 * One cmd.exe command line `<program> "<arg>" ...` for `shell: true` on
 * Windows, the last resort when npm's JS CLI is not next to node (#1528).
 *
 * A plain program name or path (letters, digits, `_ . - \ / :`) stays
 * unquoted: cmd.exe resolves a quoted bare name such as `"npx.cmd"` from PATH
 * but then expands the shim's `%~dp0` to the current directory, so npx.cmd
 * cannot find npm. Any other program token, and every argument, is
 * double-quoted, so spaces and `& | < > ( )` (as in a temp dir
 * such as `C:\Users\A&B\AppData\Local\Temp`) stay literal. A token holding a
 * character cmd.exe interprets inside quotes is refused with an error rather
 * than escaped: cmd.exe has no escape for `%` or `"` that is reliable through a
 * `.cmd` shim's `%*`. Trailing backslashes are doubled so the closing quote is
 * not escaped under the CRT argv rules node.exe uses.
 */
export function windowsCmdLine(program: string, args: readonly string[]): string {
  return [program, ...args].map((token, i) => {
    if (CMD_UNSAFE.test(token)) {
      throw new Error(
        `Refusing to pass ${JSON.stringify(token)} through cmd.exe: it contains a character the shell interprets (" % ! ^ or a control character)`,
      );
    }
    if (i === 0 && PLAIN_PROGRAM.test(token)) return token;
    return `"${token.replace(/(\\+)$/, '$1$1')}"`;
  }).join(' ');
}
