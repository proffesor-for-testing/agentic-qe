/**
 * Real-Windows check for #1528 (run by .github/workflows/windows-npx-fallback.yml).
 *
 * 1. Reproduces the bug: execFile('npx', ...) cannot start the npx.cmd shim.
 * 2. Runs the MCP server's npx fallback (no CLI bundle) for real: node.exe + npx-cli.js.
 * 3. Runs the last-resort route for real: a quoted npx.cmd command line with shell:true.
 * 4. Proves the cmd.exe quoting keeps hostile-looking arguments literal through a
 *    .cmd shim that forwards %* (as npx.cmd does), and that unsafe ones are refused.
 * 5. Runs advisor-call.cjs for real: it must start agentic-qe through npx-cli.js
 *    (an invalid provider key makes the CLI itself fail, after it started).
 *
 * Usage: npx tsx scripts/windows-npx-fallback-smoke.ts <published agentic-qe version>
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

async function main(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('run this on Windows');
  if (!version) throw new Error('usage: windows-npx-fallback-smoke.ts <version>');
  console.log(`node ${process.version} at ${process.execPath}`);

  // A scratch dir with a space and an ampersand, like a user's temp dir can have.
  const scratch = mkdtempSync(join(tmpdir(), 'aqe 1528 & x-'));
  const noBundleRoot = join(scratch, 'pkg');
  try {
    // 1. The bug: what the code did before #1528.
    try {
      await run('npx', ['--version'], { timeout: 60_000 });
      check('old execFile(npx) fails on Windows', false, 'it started');
    } catch (err) {
      check('old execFile(npx) fails on Windows', true, `${(err as NodeJS.ErrnoException).code}: ${(err as Error).message.split('\n')[0]}`);
    }

    // 2. The fallback the MCP server now takes when dist/cli/bundle.js is missing.
    const inv = resolveOwnCliInvocation(['--version'], { packageRoot: noBundleRoot, version });
    check('fallback resolves to node.exe + npx-cli.js', inv.source === 'npx-pinned' && inv.command === process.execPath && /npx-cli\.js$/.test(inv.args[0]), inv);
    // cwd outside this checkout: inside it, npx resolves agentic-qe to the checkout itself.
    const execOpts = { cwd: scratch, timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
    const out = await run(inv.command, inv.args, { ...execOpts, shell: inv.shell ?? false });
    check(`fallback runs agentic-qe@${version}`, out.stdout.includes(version), out.stdout.trim());

    // 3. Last resort: npx-cli.js reported missing, so npx.cmd through cmd.exe.
    const shellInv = resolveOwnCliInvocation(['--version'], {
      packageRoot: noBundleRoot, version, exists: (p) => !p.endsWith('npx-cli.js') && existsSync(p),
    });
    check('last resort resolves to a quoted npx.cmd line', shellInv.source === 'npx-cmd-shell' && shellInv.shell === true, shellInv);
    const shellOut = await run(shellInv.command, shellInv.args, { ...execOpts, shell: true });
    check(`npx.cmd route runs agentic-qe@${version}`, shellOut.stdout.includes(version), shellOut.stdout.trim());

    // 4. Quoting through a .cmd shim that forwards %* exactly like npx.cmd.
    const printArgv = join(scratch, 'print-argv.js');
    writeFileSync(printArgv, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const shim = join(scratch, 'shim.cmd');
    writeFileSync(shim, `@ECHO OFF\r\n"${process.execPath}" "${printArgv}" %*\r\n`);
    const marker = join(scratch, 'INJECTED.txt');
    const literal = [
      join(scratch, 'aqe-advisor', 'mcp-1.json'),
      `x & echo pwned > "${marker}"`.replace(/"/g, ''),
      'a|b', '<in', 'out>', '(paren)', 'semi;colon', 'trailing\\', '',
    ];
    const echoed = await run(windowsCmdLine(shim, literal), [], { shell: true, windowsHide: true });
    const got = JSON.parse(echoed.stdout.trim()) as string[];
    check('shell route passes arguments literally through a %* shim', JSON.stringify(got) === JSON.stringify(literal), got);
    check('no command was injected', !existsSync(marker), marker);

    for (const hostile of ['x" & echo pwned & "', '%COMSPEC%', '!PATH!', 'a^b', 'l1\r\nwhoami']) {
      let refused = false;
      try { windowsCmdLine(shim, [hostile]); } catch { refused = true; }
      check(`refuses ${JSON.stringify(hostile)}`, refused, refused ? 'refused' : 'accepted');
    }

    // 5. The advisor helper agents call (ADR-092), with a task cmd.exe would mangle.
    const helper = fileURLToPath(new URL('../assets/agents/v3/helpers/advisor-call.cjs', import.meta.url));
    const helperRes = await run(process.execPath, [helper, '--agent', 'qe-test-architect', '--task', 'plan tests for "a & b" at 100%'], {
      ...execOpts, env: { ...process.env, ANTHROPIC_API_KEY: 'invalid-key-1528', OPENROUTER_API_KEY: '' },
    }).then((r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }), (e: { code?: number; stdout?: string; stderr?: string }) => ({
      code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '',
    }));
    const helperOut = `${helperRes.stdout}${helperRes.stderr}`.trim();
    check('advisor-call.cjs starts agentic-qe through npx-cli.js (no spawn error, not exit 7)',
      helperRes.code !== 7 && !/ENOENT|EINVAL|is not recognized/.test(helperOut), { code: helperRes.code, output: helperOut.slice(0, 600) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().then(
  () => { console.log(failures ? `${failures} check(s) failed` : 'all checks passed'); process.exit(failures ? 1 : 0); },
  (err) => { console.error(err); process.exit(1); },
);
