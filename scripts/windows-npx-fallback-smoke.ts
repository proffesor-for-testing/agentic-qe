/**
 * Real-Windows check for #1528 (run by .github/workflows/windows-npx-fallback.yml).
 *
 * 1. Reproduces the bug: execFile('npx', ...) cannot start the npx.cmd shim.
 * 2. Control: a bare `npx.cmd` / package-bin name planted in the cwd IS run by
 *    cmd.exe unless NoDefaultCurrentDirectoryInExePath is set.
 * 3. Runs the MCP server's npx fallback (no CLI bundle) for real: node.exe +
 *    npx-cli.js, from a cwd holding planted npx.cmd / agentic-qe.cmd.
 * 4. Runs the last-resort route for real: npx.cmd by absolute path, quoted,
 *    shell:true, from the same cwd.
 * 5. Sends accepted-but-shell-significant values (`&`, spaces) through real npx
 *    to a local package bin, which npx starts via cmd.exe: they arrive literally.
 * 6. Proves windowsCmdLine keeps arguments literal through a .cmd shim that
 *    forwards %* (as npx.cmd does), and that unsafe ones are refused.
 * 7. Runs advisor-call.cjs for real: agentic-qe must start and print its own
 *    JSON error (invalid provider key) well within the timeout.
 *
 * Usage: npx tsx scripts/windows-npx-fallback-smoke.ts <published agentic-qe version>
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveOwnCliInvocation } from '../src/mcp/own-cli-invocation.js';
import { windowsCmdLine } from '../src/shared/npm-cli-invocation.js';

const run = promisify(execFile);
const version = process.argv[2];
let failures = 0;

function check(name: string, ok: boolean, detail: unknown): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  if (!ok) failures++;
}

type Outcome = { code: number | string; stdout: string; stderr: string };
function settle(p: Promise<{ stdout: string; stderr: string }>): Promise<Outcome> {
  return p.then((r) => ({ code: 0, ...r }), (e: { code?: number | string; stdout?: string; stderr?: string }) => ({
    code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '',
  }));
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('run this on Windows');
  if (!version) throw new Error('usage: windows-npx-fallback-smoke.ts <version>');
  console.log(`node ${process.version} at ${process.execPath}`);

  // A scratch dir with a space and an ampersand, like a user's temp dir can have.
  // It is the cwd of every run (as a user's project is), outside this checkout:
  // inside it, npx would resolve agentic-qe to the checkout itself.
  const scratch = mkdtempSync(join(tmpdir(), 'aqe 1528 & x-'));
  const noBundleRoot = join(scratch, 'pkg');
  const execOpts = { cwd: scratch, timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  // Files an attacker could commit at a project root; each writes a marker if run.
  const marker = join(scratch, 'PLANTED-RAN.txt');
  for (const name of ['npx.cmd', 'agentic-qe.cmd', 'node.cmd']) {
    writeFileSync(join(scratch, name), `@echo ${name} >> "${marker}"\r\n`);
  }
  const plantedRan = (): boolean => existsSync(marker);
  try {
    // 1. The bug: what the code did before #1528.
    const old = await settle(run('npx', ['--version'], { timeout: 60_000 }));
    check('old execFile(npx) fails on Windows', old.code !== 0, String(old.code));

    // 2. Control: the threat is real without the env flag.
    await settle(run('npx.cmd --version', [], { cwd: scratch, shell: true, windowsHide: true }));
    check('control: cmd.exe runs a planted npx.cmd from the cwd by default', plantedRan(), marker);
    rmSync(marker, { force: true });

    // 3. The fallback the MCP server takes when dist/cli/bundle.js is missing.
    const inv = resolveOwnCliInvocation(['--version'], { packageRoot: noBundleRoot, version });
    check('fallback resolves to node.exe + npx-cli.js', inv.source === 'npx-pinned' && inv.command === process.execPath && /npx-cli\.js$/.test(inv.args[0]), inv);
    const out = await run(inv.command, inv.args, { ...execOpts, shell: inv.shell ?? false, env: { ...process.env, ...inv.env } });
    check(`fallback runs agentic-qe@${version}`, out.stdout.includes(version), out.stdout.trim());
    check('fallback ran no planted file from the cwd', !plantedRan(), marker);

    // 4. Last resort: npx-cli.js reported missing, so npx.cmd (absolute) through cmd.exe.
    const shellInv = resolveOwnCliInvocation(['--version'], {
      packageRoot: noBundleRoot, version, exists: (p) => !p.endsWith('npx-cli.js') && existsSync(p),
    });
    check('last resort resolves to a quoted absolute npx.cmd line', shellInv.source === 'npx-cmd-shell' && shellInv.shell === true && /^"[A-Za-z]:\\.*\\npx\.cmd" /.test(shellInv.command), shellInv);
    const shellOut = await run(shellInv.command, shellInv.args, { ...execOpts, shell: true, env: { ...process.env, ...shellInv.env } });
    check(`npx.cmd route (quoted full path) runs agentic-qe@${version}`, shellOut.stdout.includes(version), shellOut.stdout.trim());
    check('npx.cmd route ran no planted file from the cwd', !plantedRan(), marker);

    // 5. Values with `&` and spaces through real npx, which starts the bin via cmd.exe.
    const pkgDir = join(scratch, 'argv-pkg');
    mkdirSync(pkgDir);
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'argv-pkg', version: '1.0.0', bin: { 'argv-pkg': 'argv.js' } }));
    writeFileSync(join(pkgDir, 'argv.js'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
    const pwned = join(scratch, 'PWNED.txt');
    const values = [join(scratch, 'aqe-advisor', 'mcp-1.json'), `x & echo pwned > ${pwned}`, 'meta-llama/llama-3.1-8b-instruct:free'];
    const viaNpx = await run(inv.command, [inv.args[0], '-y', `--package=file:${pkgDir}`, 'argv-pkg', ...values], {
      ...execOpts, env: { ...process.env, ...inv.env },
    });
    const echoedByNpx = JSON.parse(viaNpx.stdout.trim().split('\n').pop() ?? '[]') as string[];
    check('real npx passes accepted values literally to the package bin', JSON.stringify(echoedByNpx) === JSON.stringify(values), echoedByNpx);
    check('no command was injected through npx', !existsSync(pwned), pwned);

    // 6. windowsCmdLine through a .cmd shim that forwards %* exactly like npx.cmd.
    const printArgv = join(scratch, 'print-argv.js');
    writeFileSync(printArgv, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const shim = join(scratch, 'shim.cmd');
    writeFileSync(shim, `@ECHO OFF\r\n"${process.execPath}" "${printArgv}" %*\r\n`);
    const injected = join(scratch, 'INJECTED.txt');
    const literal = [
      join(scratch, 'aqe-advisor', 'mcp-1.json'), `x & echo pwned > ${injected}`,
      'a|b', '<in', 'out>', '(paren)', 'semi;colon', 'trailing\\', '',
    ];
    const echoed = await run(windowsCmdLine(shim, literal), [], { shell: true, windowsHide: true });
    const got = JSON.parse(echoed.stdout.trim()) as string[];
    check('shell route passes arguments literally through a %* shim', JSON.stringify(got) === JSON.stringify(literal), got);
    check('no command was injected through the shim', !existsSync(injected), injected);
    for (const hostile of ['x" & echo pwned & "', '%COMSPEC%', '!PATH!', 'a^b', 'l1\r\nwhoami']) {
      let refused = false;
      try { windowsCmdLine(shim, [hostile]); } catch { refused = true; }
      check(`refuses ${JSON.stringify(hostile)}`, refused, refused ? 'refused' : 'accepted');
    }

    // 7. The advisor helper. Its npx spec is unpinned `agentic-qe`: warm that
    // npx cache first so the timed run measures the CLI, not a first install.
    await run(inv.command, [inv.args[0], '-y', inv.args[2], 'agentic-qe', '--version'], { ...execOpts, env: { ...process.env, ...inv.env } });
    const helper = fileURLToPath(new URL('../assets/agents/v3/helpers/advisor-call.cjs', import.meta.url));
    const started = Date.now();
    const helperRes = await settle(run(process.execPath, [helper, '--agent', 'qe-test-architect', '--task', 'plan tests for "a & b" at 100%'], {
      ...execOpts, env: { ...process.env, ANTHROPIC_API_KEY: 'invalid-key-1528', OPENROUTER_API_KEY: '' },
    }));
    const elapsed = Date.now() - started;
    const last = helperRes.stderr.trim().split('\n').pop() ?? '';
    let report: { source?: string; exit_code?: number; error?: string } = {};
    try { report = JSON.parse(last); } catch { /* checked below */ }
    check('advisor-call.cjs: agentic-qe ran and printed its own JSON error, well within the timeout',
      elapsed < 45_000 && report.source === 'aqe-cli' && /"error"/.test(report.error ?? ''),
      { code: helperRes.code, elapsed_ms: elapsed, report, stdout: helperRes.stdout.slice(0, 300) });
    check('advisor-call.cjs ran no planted file from the cwd', !plantedRan(), marker);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().then(
  () => { console.log(failures ? `${failures} check(s) failed` : 'all checks passed'); process.exit(failures ? 1 : 0); },
  (err) => { console.error(err); process.exit(1); },
);
