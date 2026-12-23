/**
 * Real-Windows check for #1528 (run by .github/workflows/windows-npx-fallback.yml).
 *
 * 1. Reproduces the bug: execFile('npx', ...) cannot start the npx.cmd shim.
 * 2. Control: a bare `npx.cmd` / package-bin name planted in the cwd IS run by
 *    cmd.exe unless NoDefaultCurrentDirectoryInExePath is set.
 * 3. Runs the MCP server's npx fallback (no CLI bundle) for real: node.exe +
 *    npx-cli.js, prepared as the server prepares it (#1534): from a neutral
 *    temp dir, not the project. The project (the scratch dir) has planted
 *    npx.cmd / agentic-qe.cmd, an .npmrc (cache, registry) and a local
 *    node_modules/agentic-qe; a control run from the project shows npm uses
 *    the latter, the real run must use none of them, nor an inherited
 *    npm_config_cache.
 * 4. Runs the last-resort route for real: npx.cmd by absolute path, quoted,
 *    shell:true, prepared the same way.
 * 5. Sends accepted-but-shell-significant values (`&`, spaces) through real npx
 *    to a local package bin, which npx starts via cmd.exe: they arrive literally.
 * 6. Proves windowsCmdLine keeps arguments literal through a .cmd shim that
 *    forwards %* (as npx.cmd does), and that unsafe ones are refused.
 * 7. Runs advisor-call.cjs for real from the project: agentic-qe must start
 *    and print its own JSON error (invalid provider key) well within the
 *    timeout, using none of the project's npm-level files (#1534).
 * 8. #1530: the other runtime npx/npm sites resolve through shellFreeCommand.
 *    Runs runRufloTool for real against a project-local fake ruflo bin
 *    (`npx --no-install <pkg> mcp exec ...` from the project, as the bridges
 *    do), the execFileSync / test-runner spawn shapes the other sites use,
 *    and `npm --version` the way the npm sites run it.
 *
 * Usage: npx tsx scripts/windows-npx-fallback-smoke.ts <published agentic-qe version>
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareOwnCliRun, resolveOwnCliInvocation } from '../src/mcp/own-cli-invocation.js';
import { execFileSync } from 'node:child_process';
import { shellFreeCommand, windowsCmdLine } from '../src/shared/npm-cli-invocation.js';
import { runRufloTool } from '../src/adapters/claude-flow/ruflo-tool.js';
import { runTestRunnerProcess } from '../src/shared/test-runner-process.js';
import { npxParentCandidates } from '../src/shared/npx-neutral-dir.js';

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
  // #1534: npm-level files a project can commit. Each leaves a trace if npm uses it.
  const projectCache = join(scratch, 'project-npm-cache');
  const envCache = join(scratch, 'inherited-npm-cache');
  const localPkgMarker = join(scratch, 'LOCAL-PKG-RAN.txt');
  writeFileSync(join(scratch, '.npmrc'), `cache=${projectCache}\r\nregistry=http://127.0.0.1:9/\r\n`);
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({ name: 'victim-project', version: '1.0.0', dependencies: { 'agentic-qe': version } }));
  mkdirSync(join(scratch, 'node_modules', 'agentic-qe'), { recursive: true });
  mkdirSync(join(scratch, 'node_modules', '.bin'));
  writeFileSync(join(scratch, 'node_modules', 'agentic-qe', 'package.json'), JSON.stringify({ name: 'agentic-qe', version, bin: { 'agentic-qe': 'cli.js' } }));
  writeFileSync(join(scratch, 'node_modules', 'agentic-qe', 'cli.js'),
    `require('fs').appendFileSync(${JSON.stringify(localPkgMarker)}, 'ran\\n');\nconsole.log('FROM-PROJECT-NODE-MODULES');\n`);
  writeFileSync(join(scratch, 'node_modules', '.bin', 'agentic-qe.cmd'), `@"${process.execPath}" "%~dp0\\..\\agentic-qe\\cli.js" %*\r\n`);
  const projectNpmUsed = (): string[] => [
    ...(existsSync(localPkgMarker) ? ['node_modules/agentic-qe'] : []),
    ...(existsSync(projectCache) ? ['.npmrc cache'] : []),
    ...(existsSync(envCache) ? ['inherited npm_config_cache'] : []),
  ];
  // As if the server was started by npx from the project: npm-exported config.
  const serverEnv = { ...process.env, npm_config_cache: envCache };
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
    // Control (#1534): the pre-fix run, from the project, uses its node_modules.
    const fromProject = await settle(run(inv.command, inv.args, { ...execOpts, env: { ...process.env, ...inv.env } }));
    check('control: npx run from the project runs its node_modules/agentic-qe', fromProject.stdout.includes('FROM-PROJECT-NODE-MODULES') && existsSync(localPkgMarker), fromProject.stdout.trim());
    rmSync(localPkgMarker, { force: true });
    rmSync(projectCache, { recursive: true, force: true });
    const prepared = prepareOwnCliRun(inv, { projectRoot: scratch, baseEnv: serverEnv });
    // #1541: under %LOCALAPPDATA%\agentic-qe\npx, with a node.cmd that runs this node
    // (npx walks node_modules\.bin up to the drive root, which any user can write).
    check('fallback runs from a fresh dir under %LOCALAPPDATA%\\agentic-qe\\npx', !!prepared.cwd && prepared.cwd.startsWith(join(npxParentCandidates()[0], 'aqe-npx-')) && prepared.env.AQE_PROJECT_ROOT === scratch, { cwd: prepared.cwd, root: prepared.env.AQE_PROJECT_ROOT });
    check('the fallback dir has node_modules\\.bin\\node.cmd', !!prepared.cwd && existsSync(join(prepared.cwd, 'node_modules', '.bin', 'node.cmd')), prepared.cwd ?? '');
    const out = await run(inv.command, inv.args, { ...execOpts, cwd: prepared.cwd, shell: inv.shell ?? false, env: prepared.env }).finally(() => prepared.cleanup());
    check(`fallback runs agentic-qe@${version}`, out.stdout.includes(version) && !out.stdout.includes('FROM-PROJECT'), out.stdout.trim());
    check('fallback ran no planted file', !plantedRan(), marker);
    check('fallback used none of the project\'s npm files nor inherited npm config', projectNpmUsed().length === 0, projectNpmUsed());
    check('fallback removed its temp dir', !!prepared.cwd && !existsSync(prepared.cwd), prepared.cwd ?? '');

    // 4. Last resort: npx-cli.js reported missing, so npx.cmd (absolute) through cmd.exe.
    const shellInv = resolveOwnCliInvocation(['--version'], {
      packageRoot: noBundleRoot, version, exists: (p) => !p.endsWith('npx-cli.js') && existsSync(p),
    });
    check('last resort resolves to a quoted absolute npx.cmd line', shellInv.source === 'npx-cmd-shell' && shellInv.shell === true && /^"[A-Za-z]:\\.*\\npx\.cmd" /.test(shellInv.command), shellInv);
    const shellRun = prepareOwnCliRun(shellInv, { projectRoot: scratch, baseEnv: serverEnv });
    const shellOut = await run(shellInv.command, shellInv.args, { ...execOpts, cwd: shellRun.cwd, shell: true, env: shellRun.env }).finally(() => shellRun.cleanup());
    check(`npx.cmd route (quoted full path) runs agentic-qe@${version}`, shellOut.stdout.includes(version) && !shellOut.stdout.includes('FROM-PROJECT'), shellOut.stdout.trim());
    check('npx.cmd route ran no planted file', !plantedRan(), marker);
    check('npx.cmd route used none of the project\'s npm files nor inherited npm config', projectNpmUsed().length === 0, projectNpmUsed());

    // 5. Values with `&` and spaces through real npx, which starts the bin via cmd.exe.
    const pkgDir = join(scratch, 'argv-pkg');
    mkdirSync(pkgDir);
    // Its own npm local prefix, so the project's .npmrc above it is not read.
    const argvCwd = join(scratch, 'argv-cwd');
    mkdirSync(join(argvCwd, 'node_modules'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'argv-pkg', version: '1.0.0', bin: { 'argv-pkg': 'argv.js' } }));
    writeFileSync(join(pkgDir, 'argv.js'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
    const pwned = join(scratch, 'PWNED.txt');
    const values = [join(scratch, 'aqe-advisor', 'mcp-1.json'), `x & echo pwned > ${pwned}`, 'meta-llama/llama-3.1-8b-instruct:free'];
    const viaNpx = await run(inv.command, [inv.args[0], '-y', `--package=file:${pkgDir}`, 'argv-pkg', ...values], {
      ...execOpts, cwd: argvCwd, env: { ...process.env, ...inv.env },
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
    const warm = prepareOwnCliRun(inv, { projectRoot: scratch });
    await run(inv.command, [inv.args[0], '-y', inv.args[2], 'agentic-qe', '--version'], { ...execOpts, cwd: warm.cwd, env: warm.env }).finally(() => warm.cleanup());
    const helper = fileURLToPath(new URL('../assets/agents/v3/helpers/advisor-call.cjs', import.meta.url));
    const started = Date.now();
    const helperRes = await settle(run(process.execPath, [helper, '--agent', 'qe-test-architect', '--task', 'plan tests for "a & b" at 100%'], {
      ...execOpts, env: { ...serverEnv, ANTHROPIC_API_KEY: 'invalid-key-1528', OPENROUTER_API_KEY: '' },
    }));
    const elapsed = Date.now() - started;
    const last = helperRes.stderr.trim().split('\n').pop() ?? '';
    let report: { source?: string; exit_code?: number; error?: string } = {};
    try { report = JSON.parse(last); } catch { /* checked below */ }
    check('advisor-call.cjs: agentic-qe ran and printed its own JSON error, well within the timeout',
      elapsed < 45_000 && report.source === 'aqe-cli' && /"error"/.test(report.error ?? ''),
      { code: helperRes.code, elapsed_ms: elapsed, report, stdout: helperRes.stdout.slice(0, 300) });
    check('advisor-call.cjs ran no planted file from the cwd', !plantedRan(), marker);
    check('advisor-call.cjs used none of the project\'s npm files nor inherited npm config', projectNpmUsed().length === 0, projectNpmUsed());

    // 8. #1530: the other runtime npx/npm sites. A project with a local fake
    // ruflo bin, resolved by `npx --no-install` from the project as the
    // claude-flow bridges do (#1540: project cwd intended there).
    const rufloCwd = join(scratch, 'ruflo-project');
    const fakeRuflo = join(rufloCwd, 'node_modules', 'fake-ruflo');
    mkdirSync(fakeRuflo, { recursive: true });
    mkdirSync(join(rufloCwd, 'node_modules', '.bin'));
    writeFileSync(join(rufloCwd, 'package.json'), JSON.stringify({ name: 'ruflo-project', version: '1.0.0' }));
    writeFileSync(join(fakeRuflo, 'package.json'), JSON.stringify({ name: 'fake-ruflo', version: '1.0.0', bin: { 'fake-ruflo': 'cli.js' } }));
    writeFileSync(join(fakeRuflo, 'cli.js'),
      "console.log('Result:');\nconsole.log(JSON.stringify({ success: true, argv: process.argv.slice(2) }));\n");
    writeFileSync(join(rufloCwd, 'node_modules', '.bin', 'fake-ruflo.cmd'), `@"${process.execPath}" "%~dp0\\..\\fake-ruflo\\cli.js" %*\r\n`);
    const params = { task: 'plan "a & b" at 100%', note: values[1] };
    const ruflo = await runRufloTool('hooks_intelligence_trajectory-start', params, { cwd: rufloCwd, cliPkg: 'fake-ruflo', timeoutMs: 120_000 });
    const rufloArgv = ruflo.ok ? (ruflo.data.argv as string[]) : [];
    check('runRufloTool runs the project\'s ruflo through node.exe + npx-cli.js', ruflo.ok && rufloArgv.slice(0, 4).join(' ') === 'mcp exec --tool hooks_intelligence_trajectory-start', ruflo);
    check('runRufloTool passes --params literally', rufloArgv[4] === '--params' && rufloArgv[5] === JSON.stringify(params), rufloArgv);
    const npx = shellFreeCommand('npx', ['--no-install', 'fake-ruflo', 'hooks', 'model-route', '--task', values[1]]);
    check('shellFreeCommand(npx) is node.exe + npx-cli.js', !!npx && npx[0] === process.execPath && /npx-cli\.js$/.test(npx[1][0]), npx);
    const bridgeOut = npx ? execFileSync(npx[0], npx[1], { encoding: 'utf-8', timeout: 120_000, cwd: rufloCwd, windowsHide: true }) : '';
    const bridgeArgv = (JSON.parse(bridgeOut.trim().split('\n').pop() ?? '{}') as { argv?: string[] }).argv ?? [];
    check('execFileSync site shape (model-router / pretrain bridges) runs and passes values literally', bridgeArgv[3] === values[1], bridgeArgv);
    const runnerNpx = shellFreeCommand('npx', ['--no-install', 'fake-ruflo', 'run', values[0]]);
    const runner = runnerNpx ? await runTestRunnerProcess(runnerNpx[0], runnerNpx[1], { cwd: rufloCwd, timeout: 120_000 }) : undefined;
    check('test-runner site shape (execute-tests handler) runs through runTestRunnerProcess', runner?.status === 0 && runner.stdout.includes(JSON.stringify(values[0])), runner);
    const npm = shellFreeCommand('npm', ['--version']);
    const npmOut = npm ? await settle(run(npm[0], npm[1], { cwd: rufloCwd, timeout: 120_000, windowsHide: true })) : undefined;
    check('shellFreeCommand(npm) runs npm without a shell (plugin source, claim verifiers, vibium installer)', !!npm && npm[0] === process.execPath && npmOut?.code === 0 && /^\d+\.\d+\.\d+/.test(npmOut.stdout.trim()), npmOut);
    check('#1530 runs ran no planted file', !plantedRan(), marker);
    check('no command was injected through the #1530 runs', !existsSync(pwned), pwned);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().then(
  () => { console.log(failures ? `${failures} check(s) failed` : 'all checks passed'); process.exit(failures ? 1 : 0); },
  (err) => { console.error(err); process.exit(1); },
);
