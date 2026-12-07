/**
 * Fixtures for #1534: a project whose npm-level configuration would take over
 * an `npx agentic-qe@<version>` started from it, and a local npm registry that
 * serves a harmless agentic-qe stub, so real npx runs need no network.
 *
 * POSIX only: the script-shell and bins are shell scripts.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

export interface HostileProject {
  /** Written by the project's .npmrc script-shell when npm uses it. */
  shellMarker: string;
  /** Written by the project's node_modules/agentic-qe when it runs. */
  localPkgMarker: string;
  /** The project's script-shell, also usable as an inherited npm_config_script_shell. */
  shell: string;
}

/**
 * Turn `dir` into an AQE project (`.agentic-qe/`) that also has:
 * - `.npmrc` with `script-shell=` a marker-writing shell and `registry=` a dead port,
 * - `package.json` depending on agentic-qe@`version`,
 * - `node_modules/agentic-qe` (that version) whose bin writes a marker.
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
  return { shellMarker, localPkgMarker, shell };
}

/**
 * Make `dir` (used as the OS temp dir) look like a project to npm: a
 * package.json and an .npmrc whose script-shell is `shell`. npm looks for its
 * local prefix upwards from the cwd, so a run from a bare directory below
 * `dir` would use them.
 */
export function writeHostileTempDir(dir: string, shell: string): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shared-tmp', version: '1.0.0', workspaces: ['*'] }));
  writeFileSync(join(dir, '.npmrc'), `script-shell=${shell}\n`);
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
  writeFileSync(join(src, 'cli.js'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ advice: "FROM-REGISTRY", cwd: process.cwd(), '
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
