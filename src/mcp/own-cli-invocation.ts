/**
 * How the MCP server runs its own CLI (#1518).
 *
 * Never `npx aqe`: on npm, `aqe` is an unrelated package, and a non-interactive
 * npx installs and runs it without asking. The MCP server instead runs the CLI
 * bundle it shipped with, through the current Node binary. Only when that bundle
 * is missing (e.g. running from source) does it fall back to npx with the
 * agentic-qe package pinned to the server's own version.
 *
 * An `aqe` found on PATH is deliberately not preferred: it can be a different
 * (often older) global install than the server that is running, and the
 * advisor flags the server passes may not exist there.
 *
 * On Windows `npx` is the batch shim `npx.cmd`, which execFile cannot start
 * without a shell (CVE-2024-27980, #1528). There the fallback runs npm's
 * `npx-cli.js` next to node.exe with process.execPath, and only when that file
 * is missing does it run `npx.cmd`, found on an absolute PATH entry, through
 * cmd.exe, every argument quoted and any argument cmd.exe could interpret
 * refused. Either way npx itself starts the package bin through cmd.exe, so
 * the child gets NoDefaultCurrentDirectoryInExePath=1 and the MCP handler
 * validates tool input before it gets here (see validateAdvisorInput).
 *
 * npm reads project configuration from the directory it starts in: `.npmrc`
 * (script-shell, registry, cache) and a local `node_modules/agentic-qe` that
 * satisfies the spec. So the npx routes never run from the user's project:
 * {@link prepareOwnCliRun} gives them a fresh directory under the OS temp dir
 * and passes the project explicitly as AQE_PROJECT_ROOT (#1534).
 *
 * Also parses that CLI's output, so an MCP call returns what the CLI returns,
 * including the CLI's own JSON error when it fails (MCP-CLI parity).
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOnWindowsPath, npmCliInvocation, WINDOWS_NO_CWD_EXE_SEARCH, windowsCmdLine } from '../shared/npm-cli-invocation.js';

/** Native modules that npx must be allowed to build (matches advisor-call.cjs, #1506). */
export const NPX_ALLOW_SCRIPTS = '--allow-scripts=better-sqlite3,hnswlib-node';
export const OWN_PACKAGE_NAME = 'agentic-qe';

export interface OwnCliInvocation {
  command: string;
  args: string[];
  /** Which strategy was chosen; useful for diagnostics and tests. */
  source: 'own-bundle' | 'npx-pinned' | 'npx-cmd-shell';
  /**
   * Only for 'npx-cmd-shell': run with `shell: true`. `command` is then one
   * fully quoted cmd.exe command line and `args` is empty.
   */
  shell?: true;
  /** Variables to add to the child's environment (Windows npx routes). */
  env?: Readonly<Record<string, string>>;
}

export interface OwnCliResolveOptions {
  /** Package root containing package.json and dist/cli/bundle.js. */
  packageRoot?: string;
  /** Version to pin in the npx fallback. Defaults to the package root's version. */
  version?: string;
  /** Node binary used to run the bundle. Defaults to process.execPath. */
  execPath?: string;
  /** File-existence check, injectable for tests. */
  exists?: (path: string) => boolean;
  /** Platform deciding the npx strategy. Defaults to process.platform; injectable for tests. */
  platform?: NodeJS.Platform;
  /** PATH searched for npx.cmd on the Windows shell route. Defaults to process.env.PATH. */
  pathEnv?: string;
}

/**
 * Package root of the running server. Source (src/mcp/), tsc output (dist/mcp/)
 * and the MCP bundle (dist/mcp/bundle.js) all sit two levels below it.
 */
export function defaultPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function readOwnVersion(packageRoot: string): string | undefined {
  try {
    const pkg = createRequire(join(packageRoot, 'package.json'))('./package.json') as { name?: string; version?: string };
    return pkg.name === OWN_PACKAGE_NAME && typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the command that runs `agentic-qe <cliArgs...>` for this server.
 * Pure apart from existence checks and one package.json read. Throws only on
 * the Windows `npx.cmd` route: when npx.cmd is not on an absolute PATH entry,
 * or when an argument is unsafe to pass to cmd.exe.
 */
export function resolveOwnCliInvocation(cliArgs: readonly string[], options: OwnCliResolveOptions = {}): OwnCliInvocation {
  const packageRoot = options.packageRoot ?? defaultPackageRoot();
  const exists = options.exists ?? existsSync;
  const bundle = join(packageRoot, 'dist', 'cli', 'bundle.js');

  if (exists(bundle)) {
    return { command: options.execPath ?? process.execPath, args: [bundle, ...cliArgs], source: 'own-bundle' };
  }

  const version = options.version ?? readOwnVersion(packageRoot);
  const spec = version ? `${OWN_PACKAGE_NAME}@${version}` : OWN_PACKAGE_NAME;
  const npxArgs = ['-y', NPX_ALLOW_SCRIPTS, spec, ...cliArgs];

  // POSIX: [npx, []]. Windows: [node.exe, [npx-cli.js]], or null when npm's JS
  // CLI is not next to node.exe.
  const npx = npmCliInvocation('npx', options.platform ?? process.platform, options.execPath ?? process.execPath, exists);
  if (npx) {
    // Leading args (npx-cli.js) mean npmCliInvocation took its Windows route:
    // decide from its answer, so the two can never disagree about the platform.
    const env = npx[1].length > 0 ? { env: WINDOWS_NO_CWD_EXE_SEARCH } : {};
    return { command: npx[0], args: [...npx[1], ...npxArgs], source: 'npx-pinned', ...env };
  }
  // Last resort on Windows (#1528): npx.cmd by absolute path, never from the cwd.
  const npxCmd = findOnWindowsPath('npx.cmd', options.pathEnv ?? process.env.PATH, exists);
  if (!npxCmd) {
    throw new Error(
      `Cannot run agentic-qe: npm's npx-cli.js is not next to ${options.execPath ?? process.execPath} and npx.cmd is not in any absolute PATH directory`,
    );
  }
  // Throws if an argument is unsafe for cmd.exe.
  return { command: windowsCmdLine(npxCmd, npxArgs), args: [], source: 'npx-cmd-shell', shell: true, env: WINDOWS_NO_CWD_EXE_SEARCH };
}

/** Prefix of the throwaway directories the npx routes run from (#1534). */
export const NPX_NEUTRAL_DIR_PREFIX = 'aqe-npx-';

export interface OwnCliRun {
  /** Working directory for the child. Undefined on the bundle route: it keeps the server's. */
  cwd?: string;
  /** Complete environment for the child. */
  env: NodeJS.ProcessEnv;
  /** Removes the neutral directory (best effort). Safe to call more than once. */
  cleanup(): void;
}

export interface OwnCliRunOptions {
  /** The server's project root, passed to the CLI as AQE_PROJECT_ROOT on the npx routes. */
  projectRoot: string;
  /** Environment to start from. Defaults to process.env, which is never modified. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Parent of the neutral directory. Defaults to os.tmpdir(). */
  tmpDir?: string;
  /** Directory a relative AQE_PROJECT_ROOT / AQE_CONFIG_ROOT is resolved against. Defaults to process.cwd(). */
  cwd?: string;
}

/**
 * Where and with which environment to run `cli` (#1534).
 *
 * The bundle route runs no npm, so it keeps the server's cwd and environment.
 * The npx routes run from a fresh directory under the OS temp dir instead of
 * the user's project, so npm never reads the project's `.npmrc` or resolves
 * agentic-qe to the project's `node_modules`. That directory holds an empty
 * `node_modules`, which makes it npm's local prefix: npm stops looking upwards
 * there, so a `package.json` / `.npmrc` in the temp dir or above is not used
 * either. The child environment:
 * - drops lowercase `npm_config_*` variables. npm exports its merged
 *   configuration, the project's `.npmrc` included, under those names to every
 *   process it starts, so a server launched with `npx agentic-qe mcp` from the
 *   project carries them; npx would apply them from any cwd. Settings the user
 *   exported as `NPM_CONFIG_*` and their user/global `.npmrc` still apply.
 * - sets AQE_PROJECT_ROOT to the server's project root, so `llm advise` finds
 *   the project's router config, and makes a relative AQE_CONFIG_ROOT absolute.
 */
export function prepareOwnCliRun(cli: OwnCliInvocation, options: OwnCliRunOptions): OwnCliRun {
  const base = options.baseEnv ?? process.env;
  if (cli.source === 'own-bundle') {
    return { env: cli.env ? { ...base, ...cli.env } : base, cleanup: () => {} };
  }
  const from = options.cwd ?? process.cwd();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith('npm_config_')) env[key] = value;
  }
  env.AQE_PROJECT_ROOT = resolve(from, options.projectRoot);
  if (env.AQE_CONFIG_ROOT) env.AQE_CONFIG_ROOT = resolve(from, env.AQE_CONFIG_ROOT);
  Object.assign(env, cli.env);

  const dir = mkdtempSync(join(options.tmpDir ?? tmpdir(), NPX_NEUTRAL_DIR_PREFIX));
  let removed = false;
  const cleanup = (): void => {
    if (removed) return;
    removed = true;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort: e.g. still in use on Windows */ }
  };
  try {
    mkdirSync(join(dir, 'node_modules'));
  } catch (err) {
    cleanup();
    throw err;
  }
  return { cwd: dir, env, cleanup };
}

/** Provider ids: the built-ins and registered ADR-127 types (provider-registry VALID_TYPE). */
const ADVISOR_PROVIDER = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Agent names and model ids, e.g. `qe-test-architect`, `meta-llama/llama-3.1-8b-instruct:free`. */
const ADVISOR_ID = /^[A-Za-z0-9._:/@-]{1,128}$/;

export interface AdvisorInput { agent: string; provider?: string; model?: string }

/**
 * Validate advisor_consult's agent/provider/model at the MCP boundary (#1528).
 * They become CLI arguments, and on Windows npx starts the CLI through cmd.exe,
 * whose escaping does not cover CR/LF. Returns the cleaned values or an error.
 * An absent or empty provider/model means "not given".
 */
export function validateAdvisorInput(input: { agent?: unknown; provider?: unknown; model?: unknown }): AdvisorInput | { error: string } {
  const agent = typeof input.agent === 'string' ? input.agent.trim() : input.agent;
  if (typeof agent !== 'string' || agent === '') {
    return { error: "advisor_consult: 'agent' is required (non-empty string)" };
  }
  if (!ADVISOR_ID.test(agent)) {
    return { error: `advisor_consult: 'agent' must match ${ADVISOR_ID.source}` };
  }
  const out: AdvisorInput = { agent };
  for (const [field, pattern] of [['provider', ADVISOR_PROVIDER], ['model', ADVISOR_ID]] as const) {
    const value = input[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') {
      return { error: `advisor_consult: '${field}' must be a string` };
    }
    if (!pattern.test(value)) {
      return { error: `advisor_consult: '${field}' must match ${pattern.source}` };
    }
    out[field] = value;
  }
  return out;
}

/**
 * The first top-level `{...}` block in CLI output, by line-wise brace depth
 * (CLI output may carry log lines before or after the JSON). '' if none.
 */
export function extractFirstJsonBlock(output: string): string {
  let json = '';
  let depth = 0;
  let inJson = false;
  for (const line of output.split('\n')) {
    const t = line.trim();
    if (!inJson && t.startsWith('{')) inJson = true;
    if (!inJson) continue;
    json += line + '\n';
    depth += (t.match(/{/g) || []).length;
    depth -= (t.match(/}/g) || []).length;
    if (depth <= 0) break;
  }
  return json;
}

/**
 * The JSON error object a failed CLI run printed (stderr first, then stdout),
 * or undefined when it printed none. Lets MCP return what the CLI returns.
 */
export function parseCliJsonError(err: unknown): Record<string, unknown> | undefined {
  const e = err as { stdout?: unknown; stderr?: unknown } | null;
  for (const stream of [e?.stderr, e?.stdout]) {
    if (typeof stream !== 'string') continue;
    try {
      const parsed = JSON.parse(extractFirstJsonBlock(stream) || 'null') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { error?: unknown }).error === 'string') {
        return parsed as Record<string, unknown>;
      }
    } catch { /* not JSON: try the next stream */ }
  }
  return undefined;
}
