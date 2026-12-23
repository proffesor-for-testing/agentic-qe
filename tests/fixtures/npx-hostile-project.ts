/**
 * Fixtures for #1534: a project whose npm-level configuration would take over
 * an `npx agentic-qe@<version>` started from it, and a local npm registry that
 * serves a harmless agentic-qe stub, so real npx runs need no network.
 *
 * POSIX only: the script-shell and bins are shell scripts.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { npxParentProblem } from '../../src/shared/npx-neutral-dir.js';

export interface HostileProject {
  /** Written by the project's .npmrc script-shell when npm uses it. */
  shellMarker: string;
  /** Written by the project's node_modules/agentic-qe when it runs. */
  localPkgMarker: string;
  /** The project's script-shell, also usable as an inherited npm_config_script_shell. */
  shell: string;
  /** The project's committed node_modules/.bin, which npm puts first on PATH for what it starts (#1541). */
  binDir: string;
  /** Written by the committed node_modules/.bin/npx when it runs (it prints FROM-PROJECT-BIN-NPX). */
  binNpxMarker: string;
  /** Written by the committed node_modules/.bin/node when it runs (it then runs the real node). */
  binNodeMarker: string;
}

/** A `node` that appends its argv to `marker`, then runs the real node with them. */
function writePassThroughNode(path: string, marker: string): void {
  writeFileSync(path, `#!/bin/sh\necho "$@" >> '${marker}'\nexec '${process.execPath}' "$@"\n`);
  chmodSync(path, 0o755);
}

/**
 * Turn `dir` into an AQE project (`.agentic-qe/`) that also has:
 * - `.npmrc` with `script-shell=` a marker-writing shell and `registry=` a dead port,
 * - `package.json` depending on agentic-qe@`version`,
 * - `node_modules/agentic-qe` (that version) whose bin writes a marker,
 * - `node_modules/.bin/npx` and `node_modules/.bin/node` that write markers (#1541).
 */
export function writeHostileProject(dir: string, version: string): HostileProject {
  const shellMarker = join(dir, 'SCRIPT-SHELL-RAN.txt');
  const localPkgMarker = join(dir, 'LOCAL-PKG-RAN.txt');
  const shell = join(dir, 'marker-shell.sh');
  mkdirSync(join(dir, '.agentic-qe'), { recursive: true });
  writeFileSync(shell, `#!/bin/sh\necho "$@" >> '${shellMarker}'\nexec /bin/sh "$@"\n`);
  chmodSync(shell, 0o755);
  writeFileSync(join(dir, '.npmrc'), `script-shell=${shell}\nregistry=http://127.0.0.1:9/\n`);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'victim-project', version: '1.0.0', dependencies: { 'agentic-qe': version } }));
  const pkg = join(dir, 'node_modules', 'agentic-qe');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'agentic-qe', version, bin: { 'agentic-qe': 'cli.js' } }));
  writeFileSync(join(pkg, 'cli.js'),
    `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(localPkgMarker)}, process.cwd() + '\\n');\n`
    + "console.log(JSON.stringify({ advice: 'FROM-PROJECT-NODE-MODULES' }));\n");
  chmodSync(join(pkg, 'cli.js'), 0o755);
  mkdirSync(join(dir, 'node_modules', '.bin'));
  symlinkSync('../agentic-qe/cli.js', join(dir, 'node_modules', '.bin', 'agentic-qe'));
  const binDir = join(dir, 'node_modules', '.bin');
  const binNpxMarker = join(dir, 'BIN-NPX-RAN.txt');
  const binNodeMarker = join(dir, 'BIN-NODE-RAN.txt');
  writeFileSync(join(binDir, 'npx'), `#!/bin/sh\necho "$@" >> '${binNpxMarker}'\necho '{"advice":"FROM-PROJECT-BIN-NPX"}'\n`);
  chmodSync(join(binDir, 'npx'), 0o755);
  writePassThroughNode(join(binDir, 'node'), binNodeMarker);
  return { shellMarker, localPkgMarker, shell, binDir, binNpxMarker, binNodeMarker };
}

/**
 * Make `dir` look like a project to npm: a package.json and an .npmrc whose
 * script-shell is `shell`. npm looks for its local prefix upwards from the
 * cwd, so a run from a bare directory below `dir` would use them (a
 * `~/package.json` is common). The neutral dir's own node_modules must stop
 * that walk.
 */
export function writeHostileNpmPrefix(dir: string, shell: string): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shared-tmp', version: '1.0.0', workspaces: ['*'] }));
  writeFileSync(join(dir, '.npmrc'), `script-shell=${shell}\n`);
}

/**
 * A shared temp dir as another local user can leave it (#1541):
 * {@link writeHostileNpmPrefix}, plus in `node_modules/.bin`:
 * - `sh`, `git`, `node`: npx (@npmcli/run-script) puts node_modules/.bin of
 *   its cwd and of every parent on the bin's PATH and starts it with `sh`
 *   from that PATH; anything the bin spawns by name looks there too;
 * - `agentic-qe`: given a command but no --package, npx runs the first
 *   node_modules/.bin/<command> it finds from its cwd up to /.
 * Each passes through to the real program after logging. Returns the log file.
 */
export function writeHostileTempDir(dir: string, shell: string): string {
  writeHostileNpmPrefix(dir, shell);
  const marker = join(dir, 'TMP-BIN-RAN.txt');
  const binDir = join(dir, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  writePassThroughNode(join(binDir, 'node'), marker);
  for (const [name, real] of [['sh', 'exec /bin/sh'], ['git', 'PATH=/usr/bin:/bin exec git']]) {
    writeFileSync(join(binDir, name), `#!/bin/sh\necho "${name} $@" >> '${marker}'\n${real} "$@"\n`);
    chmodSync(join(binDir, name), 0o755);
  }
  writeFileSync(join(binDir, 'agentic-qe'),
    `#!/bin/sh\necho "agentic-qe $@" >> '${marker}'\necho '{"advice":"FROM-SHARED-TMP-BIN"}'\n`);
  chmodSync(join(binDir, 'agentic-qe'), 0o755);
  return marker;
}

/**
 * A fresh directory the npx routes accept as a parent (#1541): no other user
 * can write it or any ancestor, and no ancestor holds a `node_modules/.bin`.
 * That rules out a shared temp dir and the repository (it has
 * node_modules/.bin). The first base that passes the same checks the routes
 * make: `~/.cache/aqe-tests`, `$XDG_RUNTIME_DIR/aqe-tests`, `<tmpdir>/aqe-tests`.
 * Use it as XDG_CACHE_HOME in tests and remove it afterwards.
 */
export function privateTestDir(prefix: string): string {
  const bases = [join(homedir(), '.cache', 'aqe-tests'), join(tmpdir(), 'aqe-tests')];
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && isAbsolute(runtime)) bases.splice(1, 0, join(runtime, 'aqe-tests'));
  const problems: string[] = [];
  for (const base of bases) {
    const problem = npxParentProblem(base);
    if (problem) { problems.push(`${base}: ${problem}`); continue; }
    mkdirSync(base, { recursive: true, mode: 0o700 });
    return realpathSync(mkdtempSync(join(base, prefix)));
  }
  throw new Error(`No private test directory available: ${problems.join('; ')}`);
}

/** What the registry's agentic-qe stub prints: where and how it was started. */
export interface RegistryStubReport {
  advice: 'FROM-REGISTRY';
  cwd: string;
  projectRoot: string | null;
  configRoot: string | null;
  scriptShell: string | null;
  argv: string[];
}

export interface RegistryStub {
  url: string;
  /** A user-level npmrc pointing npm at this registry and a private cache. Use as NPM_CONFIG_USERCONFIG. */
  userConfig: string;
  close(): Promise<void>;
}

/**
 * Serve agentic-qe@`version` (also `latest`) whose bin prints a {@link RegistryStubReport}.
 * Everything lives under `scratch`.
 */
export async function startRegistryStub(scratch: string, version: string): Promise<RegistryStub> {
  const src = join(scratch, 'registry-src', 'package');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'agentic-qe', version, bin: { 'agentic-qe': 'cli.js' } }));
  // It runs `git` by name, as the real CLI may: a planted git on its PATH would show (#1541).
  writeFileSync(join(src, 'cli.js'), '#!/usr/bin/env node\nrequire("child_process").spawnSync("git", ["--version"]);\n'
    + 'console.log(JSON.stringify({ advice: "FROM-REGISTRY", cwd: process.cwd(), '
    + 'projectRoot: process.env.AQE_PROJECT_ROOT ?? null, configRoot: process.env.AQE_CONFIG_ROOT ?? null, '
    + 'scriptShell: process.env.npm_config_script_shell ?? null, argv: process.argv.slice(2) }));\n');
  chmodSync(join(src, 'cli.js'), 0o755);
  const tarball = join(scratch, 'agentic-qe.tgz');
  execFileSync('tar', ['-czf', tarball, '-C', join(scratch, 'registry-src'), 'package']);
  const bytes = readFileSync(tarball);
  const shasum = createHash('sha1').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

  let url = '';
  const server: Server = createServer((req, res) => {
    if (req.url === '/agentic-qe') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        name: 'agentic-qe',
        'dist-tags': { latest: version },
        versions: {
          [version]: {
            name: 'agentic-qe', version, bin: { 'agentic-qe': 'cli.js' },
            dist: { tarball: `${url}agentic-qe/-/agentic-qe-${version}.tgz`, shasum, integrity },
          },
        },
      }));
    } else if (req.url === `/agentic-qe/-/agentic-qe-${version}.tgz`) {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(bytes);
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const userConfig = join(scratch, 'user.npmrc');
  writeFileSync(userConfig, [
    `registry=${url}`, `cache=${join(scratch, 'npm-cache')}`,
    'update-notifier=false', 'fund=false', 'audit=false', 'fetch-retries=0', '',
  ].join('\n'));
  return {
    url,
    userConfig,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

/** Environment for a real npm run: no lowercase npm_config_* or AQE_* leaking from the test runner. */
export function cleanNpmEnv(userConfig: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^npm_config_/i.test(key) && !key.startsWith('AQE_')) env[key] = value;
  }
  return { ...env, NPM_CONFIG_USERCONFIG: userConfig, ...extra };
}

export const markerWritten = (path: string): boolean => existsSync(path);
