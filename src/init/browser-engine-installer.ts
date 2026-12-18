/**
 * Browser Engine Installer
 *
 * Installs Vibium (https://github.com/VibiumDev/vibium) — the WebDriver BiDi
 * browser engine used by the `qe-browser` skill and all QE fleet skills that
 * need to drive a real browser (visual testing, a11y audits, pentest
 * validation, e2e flow verification).
 *
 * Design goals:
 *   - Graceful: never fail init if Vibium install fails; report and continue.
 *   - Idempotent: skip if Vibium is already on PATH.
 *   - Opt-in only: called by init only with --browser-engine.
 *   - No new runtime deps: shells out to `npm install -g vibium` via child_process.
 */

import { spawnSync as realSpawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { win32 } from 'node:path';
import { toErrorMessage } from '../shared/error-utils.js';
import { findOnWindowsPath, shellFreeCommand } from '../shared/npm-cli-invocation.js';

/**
 * Default Vibium npm spec. Major-line pin via caret (`^26.8.21`) — npm
 * semver will accept any 26.x.y >= 26.8.21 but reject 27.0.0+. The intent
 * is to auto-receive security patches and additive minor features while
 * blocking breaking-change major bumps, which is where Vibium's CLI
 * contract (`go`, `--headless`, `viewport`, exit codes) can change.
 *
 * This is NOT a minor-line pin. If a future Vibium 26.y release changes
 * the primitives' expectations, the CI smoke gate (scripts/smoke-test.sh)
 * is the belt-and-suspenders check.
 *
 * Bump procedure: update this constant (e.g. to ^27.0.0 at a major), run
 * scripts/smoke-test.sh against the new version, then land the bump.
 */
export const DEFAULT_VIBIUM_SPEC = 'vibium@^26.8.21';

/**
 * Spawner injected into {@link installBrowserEngine} so tests can mock the
 * shell-out without monkey-patching the child_process module (ESM namespaces
 * are non-configurable). Signature matches {@link spawnSync}'s (bin, args, opts).
 */
export type Spawner = (
  bin: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; maxBuffer: number }
) => SpawnSyncReturns<string>;

export interface BrowserEngineInstallerOptions {
  /** Skip installation entirely (for --minimal or --no-browser-engine). */
  skip?: boolean;
  /** Package name/version spec. Defaults to {@link DEFAULT_VIBIUM_SPEC}. */
  packageSpec?: string;
  /** Override the npm binary (default: "npm"). */
  npmBin?: string;
  /** Timeout for the install command in ms (default: 180_000). */
  timeoutMs?: number;
  /** Test seam — inject a spawner to avoid hitting real processes. */
  spawner?: Spawner;
  /** Test seam — inject a platform probe for cross-OS diagnostic tests. */
  platformProbe?: PlatformProbe;
  /** Test seam — where `vibium` is looked up (#1602). */
  vibiumHost?: VibiumHost;
}

export type BrowserEngineInstallStatus =
  | 'already-installed'
  | 'installed'
  | 'skipped'
  | 'install-failed'
  | 'npm-unavailable';

export interface BrowserEngineInstallResult {
  status: BrowserEngineInstallStatus;
  version?: string;
  message?: string;
  packageSpec: string;
  /**
   * Platform diagnostic emitted after a successful install. Present when
   * the current host is one where Vibium's first-run Chrome auto-download
   * is known to fail (e.g. Linux aarch64 at v26.3.x) and we were able to
   * point at a system browser, or couldn't and are saying so explicitly.
   */
  platformHint?: PlatformHint;
}

export type BrowserEngineDetectionStatus = 'ready' | 'cli-missing' | 'payload-missing' | 'unsupported-version';

export interface BrowserEngineDetectionResult {
  status: BrowserEngineDetectionStatus;
  version?: string;
  message?: string;
}

export interface PlatformHint {
  /**
   * Short machine-readable tag for the condition being reported. Consumers
   * can assert on this in tests or suppress the hint in known-good envs.
   */
  code:
    | 'linux-arm64-system-chromium-found'
    | 'linux-arm64-no-system-chromium';
  /** Single-line human message suitable for `console.warn`. */
  message: string;
  /**
   * Optional filesystem path to a system browser binary the user can point
   * Vibium at via `VIBIUM_BROWSER_PATH`.
   */
  browserPath?: string;
}

/**
 * Injectable seam for `os.platform()` / `os.arch()`. Tests override this
 * to simulate running on a different host.
 */
export interface PlatformProbe {
  platform: () => NodeJS.Platform;
  arch: () => string;
  existsSync: (path: string) => boolean;
}

const defaultPlatformProbe: PlatformProbe = {
  platform: () => os.platform(),
  arch: () => os.arch(),
  existsSync: (p) => fs.existsSync(p),
};

/**
 * Candidate paths for a system chromium binary on Linux distributions that
 * package Chromium (Debian, Ubuntu, Fedora, Arch). Order matters: we return
 * the first match, so list the most common locations first.
 */
const LINUX_SYSTEM_CHROMIUM_PATHS: readonly string[] = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
];

/**
 * Build a platform hint for hosts where Vibium's first-run Chrome auto-
 * download is known to fail. Today that's just Linux aarch64 at the
 * pinned Vibium version (v26.3.x). Returns `undefined` when no hint
 * applies, so callers can cheaply check for presence.
 *
 * Intentionally conservative: we don't mutate the user's env or create
 * symlinks — we surface a diagnostic with an exact `VIBIUM_BROWSER_PATH`
 * export the user can add. Silent modifications to system state are out
 * of scope for an installer that runs during `aqe init`.
 */
export function diagnosePlatform(probe: PlatformProbe = defaultPlatformProbe): PlatformHint | undefined {
  if (probe.platform() !== 'linux') return undefined;
  if (probe.arch() !== 'arm64') return undefined;

  const browserPath = LINUX_SYSTEM_CHROMIUM_PATHS.find((p) => probe.existsSync(p));
  if (browserPath) {
    return {
      code: 'linux-arm64-system-chromium-found',
      browserPath,
      message:
        `Linux aarch64 detected. Vibium v26.3.x does not auto-download Chrome for Testing on ARM64. ` +
        `Found system browser at ${browserPath}. Export VIBIUM_BROWSER_PATH=${browserPath} before running vibium.`,
    };
  }
  return {
    code: 'linux-arm64-no-system-chromium',
    message:
      `Linux aarch64 detected. Vibium v26.3.x does not auto-download Chrome for Testing on ARM64, and no system ` +
      `chromium was found on PATH (checked: ${LINUX_SYSTEM_CHROMIUM_PATHS.join(', ')}). ` +
      `Install via \`apt-get install chromium\` (or your distro's equivalent), then export ` +
      `VIBIUM_BROWSER_PATH=/usr/bin/chromium before running vibium.`,
  };
}

/**
 * Where `vibium` is looked up. Tests override it to simulate a Windows host.
 */
export interface VibiumHost {
  platform: NodeJS.Platform;
  /** node binary that runs Vibium's JS CLI on Windows. */
  execPath: string;
  /** PATH to search for the `vibium.cmd` shim. */
  pathEnv: string | undefined;
  existsSync: (path: string) => boolean;
}

function defaultVibiumHost(): VibiumHost {
  return { platform: process.platform, execPath: process.execPath, pathEnv: process.env.PATH, existsSync: fs.existsSync };
}

/**
 * `[executable, argv]` that runs `vibium args` without a shell (#1602).
 *
 * On Windows `npm install -g vibium` creates a `vibium.cmd` shim, which
 * child_process refuses to start without `shell: true` since CVE-2024-27980
 * (EINVAL). As for npm/npx (#1530), run the JS entry the shim points at,
 * `<shim dir>\node_modules\vibium\bin\cli.js`, with node itself. Only
 * absolute PATH entries are searched, so a file in the project cannot be
 * picked up. Returns a string error when the shim exists but its JS entry
 * does not. Without a shim (POSIX, or a native vibium.exe) it is `vibium`.
 */
export function vibiumCommand(args: string[], host: VibiumHost = defaultVibiumHost()): [string, string[]] | string {
  if (host.platform !== 'win32') return ['vibium', args];
  const shim = findOnWindowsPath('vibium.cmd', host.pathEnv, host.existsSync);
  if (!shim) return ['vibium', args];
  const cli = win32.join(win32.dirname(shim), 'node_modules', 'vibium', 'bin', 'cli.js');
  if (!host.existsSync(cli)) {
    return `Cannot run vibium without a shell: ${cli} (the JS entry of ${shim}) was not found. ` +
      `Reinstall with \`npm install -g ${DEFAULT_VIBIUM_SPEC}\`.`;
  }
  return [host.execPath, [cli, ...args]];
}

/** Run `vibium args` without a shell; an unresolvable Windows shim is a failed result. */
function runVibium(
  spawner: Spawner,
  args: string[],
  timeoutMs: number,
  host: VibiumHost,
): SpawnSyncReturns<string> {
  const command = vibiumCommand(args, host);
  if (typeof command === 'string') {
    return {
      pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null,
      error: Object.assign(new Error(command), { code: 'ENOENT' }),
    };
  }
  return tryRun(spawner, command[0], command[1], timeoutMs);
}

function tryRun(
  spawner: Spawner,
  bin: string,
  args: string[],
  timeoutMs: number
): SpawnSyncReturns<string> {
  return spawner(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

const defaultSpawner: Spawner = (bin, args, opts) =>
  realSpawnSync(bin, args, opts) as SpawnSyncReturns<string>;

/**
 * Detect whether `vibium` is already on PATH. Returns the version string
 * on success, `null` otherwise. Uses a short timeout because we don't want
 * to block init for tens of seconds on a misbehaving shim.
 *
 * Reads BOTH stdout and stderr because many Go CLIs (including some Vibium
 * versions) write `--version` output to stderr instead of stdout. Prefer
 * stdout when both are non-empty. Devil's-advocate review finding H1.
 */
export function detectVibium(
  spawner: Spawner = defaultSpawner,
  timeoutMs = 5_000,
  host: VibiumHost = defaultVibiumHost(),
): string | null {
  const result = runVibium(spawner, ['--version'], timeoutMs, host);
  if (result.status !== 0) return null;
  const stdout = (result.stdout || '').trim();
  const stderr = (result.stderr || '').trim();
  // Prefer stdout, fall back to stderr. Strip leading "vibium" or "v" so the
  // returned version is consistent regardless of where the binary printed it.
  const raw = stdout || stderr;
  if (!raw) return 'unknown';
  // Extract first semver-looking token if present (e.g. "vibium version 26.8.21" → "26.8.21")
  const match = raw.match(/v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
  return match ? match[1] : raw.split(/\s+/)[0] || 'unknown';
}

/**
 * Detect Vibium readiness without changing the host. A usable browser engine
 * requires both the CLI and Vibium's same-revision Chrome/chromedriver payload.
 */
export function detectBrowserEngine(
  spawner: Spawner = defaultSpawner,
  timeoutMs = 5_000,
  host: VibiumHost = defaultVibiumHost(),
): BrowserEngineDetectionResult {
  // #1602: a vibium.cmd shim whose JS entry is gone is reported, not run.
  const unresolved = vibiumCommand([], host);
  if (typeof unresolved === 'string') return { status: 'cli-missing', message: unresolved };
  const version = detectVibium(spawner, timeoutMs, host);
  if (!version) return { status: 'cli-missing' };

  // The modern JS adapter is supported only by stable 26.x releases >= 26.8.21.
  const semver = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.]+)?$/.exec(version);
  if (!semver || Number(semver[1]) !== 26 ||
      Number(semver[2]) < 8 || (Number(semver[2]) === 8 && Number(semver[3]) < 21)) {
    return {
      status: 'unsupported-version', version,
      message: `Vibium ${version} is unsupported; install ${DEFAULT_VIBIUM_SPEC} for the browser.start() API`,
    };
  }

  const payload = runVibium(spawner, ['is-installed'], timeoutMs, host);
  if (payload.status === 0) return { status: 'ready', version };

  return {
    status: 'payload-missing',
    version,
    message:
      payload.stderr?.trim() ||
      payload.stdout?.trim() ||
      toErrorMessage(payload.error) ||
      'Vibium Chrome/chromedriver payload is missing or incomplete',
  };
}

/**
 * Install Vibium via `npm install -g`. Returns a structured result the
 * assets phase can log/summarize — never throws for expected failures.
 */
export function installBrowserEngine(
  options: BrowserEngineInstallerOptions = {}
): BrowserEngineInstallResult {
  const packageSpec = options.packageSpec || DEFAULT_VIBIUM_SPEC;
  if (options.skip) {
    return { status: 'skipped', packageSpec, message: 'install skipped by options' };
  }

  const spawner = options.spawner || defaultSpawner;
  const platformProbe = options.platformProbe || defaultPlatformProbe;
  const platformHint = diagnosePlatform(platformProbe);
  const vibiumHost = options.vibiumHost || defaultVibiumHost();

  const existing = detectBrowserEngine(spawner, 5_000, vibiumHost);
  if (existing.status === 'ready') {
    return {
      status: 'already-installed',
      version: existing.version,
      packageSpec,
      platformHint,
    };
  }

  const npmBin = options.npmBin || 'npm';
  // #1530: a bare `npm` is node + npm-cli.js on Windows (npm.cmd needs a
  // shell); null when that is missing, reported as npm-unavailable.
  const runNpm = (args: string[], timeoutMs: number): SpawnSyncReturns<string> | null => {
    const npm = shellFreeCommand(npmBin, args);
    return npm ? tryRun(spawner, npm[0], npm[1], timeoutMs) : null;
  };
  // Sanity-check that npm is available before we attempt the install.
  const npmCheck = runNpm(['--version'], 5_000);
  if (!npmCheck || npmCheck.error || npmCheck.status !== 0) {
    return {
      status: 'npm-unavailable',
      packageSpec,
      message: `npm is not available on PATH. Install Node.js + npm, then run \`npm install -g ${packageSpec}\`.`,
    };
  }

  const timeoutMs = options.timeoutMs || 180_000;
  const install = runNpm(['install', '-g', packageSpec], timeoutMs);
  if (!install || install.status !== 0) {
    return {
      status: 'install-failed',
      packageSpec,
      message:
        install?.stderr?.trim() ||
        install?.stdout?.trim() ||
        toErrorMessage(install?.error) ||
        'unknown npm install failure',
    };
  }

  let verified = detectBrowserEngine(spawner, 5_000, vibiumHost);
  if (verified.status === 'payload-missing') {
    // Reinstalling an already-current npm package may not rerun postinstall.
    // This installer is explicitly requested, so provision the payload directly.
    const payloadInstall = runVibium(spawner, ['install'], timeoutMs, vibiumHost);
    if (payloadInstall.status !== 0) {
      return {
        status: 'install-failed', packageSpec, platformHint,
        message: `Browser payload installation failed: ${payloadInstall.stderr?.trim() ||
          payloadInstall.stdout?.trim() ||
          payloadInstall.error?.message || 'vibium install failed'}. Run \`vibium install\` and verify with \`vibium is-installed\`.`,
      };
    }
    verified = detectBrowserEngine(spawner, 5_000, vibiumHost);
  }
  if (verified.status !== 'ready') {
    const reason = verified.message ? `: ${verified.message}` : '';
    return {
      status: 'install-failed',
      packageSpec,
      platformHint,
      message:
        `npm completed, but Vibium readiness verification failed (${verified.status})${reason}. ` +
        `Run \`npm install -g ${packageSpec}\`, then verify with \`vibium is-installed\`.`,
    };
  }

  return { status: 'installed', version: verified.version, packageSpec, platformHint };
}
