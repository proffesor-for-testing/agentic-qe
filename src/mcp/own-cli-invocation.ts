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
 * Also parses that CLI's output, so an MCP call returns what the CLI returns,
 * including the CLI's own JSON error when it fails (MCP-CLI parity).
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Native modules that npx must be allowed to build (matches advisor-call.cjs, #1506). */
export const NPX_ALLOW_SCRIPTS = '--allow-scripts=better-sqlite3,hnswlib-node';
export const OWN_PACKAGE_NAME = 'agentic-qe';

export interface OwnCliInvocation {
  command: string;
  args: string[];
  /** Which strategy was chosen; useful for diagnostics and tests. */
  source: 'own-bundle' | 'npx-pinned';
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
 * Pure apart from one existence check and one package.json read.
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
  return { command: 'npx', args: ['-y', NPX_ALLOW_SCRIPTS, spec, ...cliArgs], source: 'npx-pinned' };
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
