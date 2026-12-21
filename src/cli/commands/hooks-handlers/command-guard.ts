/**
 * Agentic QE v3 - Dangerous-command guard for the `pre-command` hook (#1653)
 *
 * Pure policy: given a Bash command, decide whether the PreToolUse hook
 * denies it, and which warnings it passes back as context. The hook itself
 * (command-hooks.ts) handles input and output.
 *
 * Policy:
 *  - Always denied: recursive delete of `/` or the home directory, filesystem
 *    format (mkfs), dd or redirection onto a disk device, a fork bomb,
 *    chmod 777, and DROP TABLE/DATABASE/SCHEMA sent to a SQL client.
 *  - Warnings by default, denied only in strict mode
 *    (`AQE_STRICT_COMMAND_GUARD=1`): `git push --force`/`-f` and
 *    `git reset --hard`. Both are routine for many users.
 *  - Warnings only: other `rm -rf`, deleting AQE data, `git clean -f`,
 *    DROP statements not sent to a SQL client (grep, commit messages), and a
 *    detached background process.
 *
 * Matching is token based, so wrappers (`sudo`, `timeout 10`, `xargs`,
 * `bash -c "..."`) do not hide a command, and a path that only starts with
 * `/` or `~` (`rm -rf /tmp/x`, `rm -rf ~/project/build`) is not a root or
 * home delete.
 */

export interface CommandGuardRule {
  readonly reason: string;
}

export interface CommandGuardVerdict {
  /** The rule that denies the command, or null. */
  readonly denied: CommandGuardRule | null;
  /** Context for the agent; never blocks. */
  readonly warnings: string[];
}

export interface CommandGuardOptions {
  /** Deny the strict-only rules (git push --force, git reset --hard). */
  readonly strict?: boolean;
}

/** Whether strict mode upgrades the strict-only rules to a deny. */
export function isStrictCommandGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AQE_STRICT_COMMAND_GUARD;
  return value === '1' || value === 'true';
}

/**
 * The `--command` argument, or '' when it is missing or a shell placeholder
 * the host never expanded (`$TOOL_INPUT_command`, `${TOOL_INPUT_command}`,
 * `%TOOL_INPUT_command%`). Claude Code sends tool input on stdin, not as
 * environment variables, so the installed hook passes an empty string.
 */
export function commandFromFlag(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (/^(\$\{?TOOL_INPUT_command\}?|%TOOL_INPUT_command%)$/.test(trimmed)) return '';
  return value;
}

/** Longest command inspected; the rest is ignored (a regex DoS bound). */
const MAX_COMMAND_LENGTH = 64 * 1024;

const ROOT_TARGETS = new Set(['/', '/*', '/.', '/..']);
const HOME_TARGETS = new Set([
  '~', '~/', '~/*', '~/.',
  '$HOME', '$HOME/', '$HOME/*', '$HOME/.',
  '${HOME}', '${HOME}/', '${HOME}/*', '${HOME}/.',
]);

const SQL_CLIENTS = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlite', 'sqlcmd', 'duckdb', 'clickhouse',
  'clickhouse-client', 'cockroach', 'snowsql', 'sqlplus', 'isql', 'cqlsh', 'mongosh', 'bq',
]);

const DISK_DEVICE = String.raw`\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|r?disk\d)`;

const ALWAYS_DENIED: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: new RegExp(String.raw`>\|?\s*` + DISK_DEVICE), reason: 'Direct write to block device' },
  { pattern: new RegExp(String.raw`\bdd\b[^;&|\n]*\bof=` + DISK_DEVICE), reason: 'Direct disk write via dd' },
  { pattern: /\bchmod\s+(?:-[a-zA-Z]+\s+)*0?777(?:\s|$)/, reason: 'World-writable permissions are a security risk' },
  { pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, reason: 'Fork bomb detected' },
];

const STRICT_ONLY: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bgit\s+(?:-[cC]\s+[^-\s]\S*\s+|-[^\s]+\s+)*push\b[^;&|\n]*\s(?:--force(?![-\w])|-[a-zA-Z]*f[a-zA-Z]*\b)/, reason: 'Force push can overwrite remote history' },
  { pattern: /\bgit\s+(?:-[cC]\s+[^-\s]\S*\s+|-[^\s]+\s+)*reset\b[^;&|\n]*\s--hard\b/, reason: 'Hard reset discards uncommitted changes' },
];

const WARNINGS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\.agentic-qe.*\brm\b|\brm\b.*\.agentic-qe/, reason: 'Deleting AQE data files' },
  { pattern: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s/, reason: 'Recursive force delete' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/, reason: 'Force cleaning untracked files' },
  { pattern: />\s*\/dev\/null\s*2>&1\s*&\s*disown/, reason: 'Detached background process' },
];

const DROP_STATEMENT = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b/i;

/** Strip shell quoting and grouping characters around a token. */
function cleanToken(token: string): string {
  return token.replace(/^[('"`]+/, '').replace(/[)'"`;]+$/, '');
}

function basename(token: string): string {
  const slash = token.lastIndexOf('/');
  return slash >= 0 && slash < token.length - 1 ? token.slice(slash + 1) : token;
}

/**
 * Simple commands of the line: split on `;`, `&`, `|`, newlines, `$(` and
 * backticks, then on whitespace. Quotes are stripped per token, so a command
 * quoted inside `bash -c "..."` is inspected like an unquoted one.
 */
function segments(command: string): string[][] {
  return command
    .split(/[;&|\n]+|\$\(|`/)
    .map((segment) => segment.split(/\s+/).map(cleanToken).filter(Boolean))
    .filter((tokens) => tokens.length > 0);
}

function isRecursiveFlag(token: string): boolean {
  if (token === '--recursive') return true;
  return /^-[a-zA-Z]+$/.test(token) && /[rR]/.test(token);
}

/** Reason when an `rm` in these tokens recursively deletes root or home. */
function rootOrHomeDelete(tokens: string[]): string | null {
  for (let i = 0; i < tokens.length; i++) {
    if (basename(tokens[i]) !== 'rm') continue;
    let recursive = false;
    let endOfOptions = false;
    const targets: string[] = [];
    for (const token of tokens.slice(i + 1)) {
      if (!endOfOptions && token === '--') { endOfOptions = true; continue; }
      if (!endOfOptions && token.startsWith('-') && token.length > 1) {
        if (isRecursiveFlag(token)) recursive = true;
        continue;
      }
      targets.push(token);
    }
    if (!recursive) continue;
    if (targets.some((t) => ROOT_TARGETS.has(t))) return 'Recursive delete of root filesystem';
    if (targets.some((t) => HOME_TARGETS.has(t))) return 'Recursive delete of home directory';
  }
  return null;
}

/** Formatting a device; `mkfs.ext4 disk.img` (a file image) is not denied. */
function formatsDevice(tokens: string[]): boolean {
  return tokens.some((t) => /^mkfs(?:\.[\w-]+)?$/.test(basename(t)))
    && tokens.some((t) => t.startsWith('/dev/'));
}

/** Commands that run the command after their own options. */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'exec', 'command', 'xargs', 'stdbuf']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/**
 * The words of a simple command that run as commands: the first word, the
 * command after a wrapper (`sudo`, `timeout 10`, `env A=1`) and the first
 * word of a `bash -c` script. Arguments (a commit message, a grep pattern)
 * are not command words.
 */
function commandWords(tokens: string[]): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (/^[A-Za-z_]\w*=/.test(tokens[i])) { i++; continue; }
    const word = basename(tokens[i]);
    words.push(word);
    i++;
    if (WRAPPERS.has(word)) {
      while (i < tokens.length
        && (tokens[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[i]) || /^[A-Za-z_]\w*=/.test(tokens[i]))) i++;
      continue;
    }
    if (SHELLS.has(word)) {
      const script = tokens.findIndex((t, j) => j >= i && /^-[a-z]*c$/.test(t));
      if (script < 0) break;
      i = script + 1;
      continue;
    }
    break;
  }
  return words;
}

function runsSqlClient(tokens: string[]): boolean {
  return commandWords(tokens).some((word) => SQL_CLIENTS.has(word));
}

/**
 * Evaluate a Bash command against the guard policy. Never throws; an empty
 * command is allowed with no warnings.
 */
export function evaluateCommand(rawCommand: string, options: CommandGuardOptions = {}): CommandGuardVerdict {
  const command = typeof rawCommand === 'string' ? rawCommand.slice(0, MAX_COMMAND_LENGTH) : '';
  const warnings: string[] = [];
  if (!command.trim()) return { denied: null, warnings };

  const parsed = segments(command);
  const deny = (reason: string): CommandGuardVerdict => ({ denied: { reason }, warnings });

  for (const tokens of parsed) {
    const reason = rootOrHomeDelete(tokens);
    if (reason) return deny(reason);
    if (formatsDevice(tokens)) return deny('Filesystem format operation');
  }
  const always = ALWAYS_DENIED.find((rule) => rule.pattern.test(command));
  if (always) return deny(always.reason);

  if (DROP_STATEMENT.test(command)) {
    if (parsed.some(runsSqlClient)) return deny('Destructive SQL operation');
    warnings.push('Mentions a destructive SQL statement (DROP)');
  }

  for (const rule of STRICT_ONLY) {
    if (!rule.pattern.test(command)) continue;
    if (options.strict) return deny(rule.reason);
    warnings.push(`${rule.reason} (set AQE_STRICT_COMMAND_GUARD=1 to block)`);
  }

  for (const rule of WARNINGS) {
    if (rule.pattern.test(command)) warnings.push(rule.reason);
  }
  return { denied: null, warnings };
}
