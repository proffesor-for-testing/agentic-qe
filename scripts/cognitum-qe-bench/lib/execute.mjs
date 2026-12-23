// execute.mjs — the ONE place the benchmark runs untrusted test code (#1522).
//
// Every executable oracle goes through runSuite(), which returns a typed RUN
// STATUS plus per-test outcomes instead of collapsing "the child exited non-zero"
// into a kill. The child file is laid out in phases with markers written
// synchronously to stdout, so the parent can tell WHERE execution stopped:
//
//   harness → [phase impl] implementation → [phase tests] test file
//           → [phase settle] await async tests → results line
//
// Run statuses (one per child):
//   completed        results line emitted, exit 0 — per-test outcomes are valid
//   impl_syntax      implementation does not parse (malformed fixture/mutant)
//   impl_setup_error implementation threw while loading (top-level setup error)
//   suite_syntax     test file does not parse, or clashes with the impl
//   suite_error      test file threw OUTSIDE any test (top-level), async tests
//                    never settled, or it flooded stdout/stderr past maxBuffer
//   tampered         the suite replaced a harness primitive it detects (fs.writeSync,
//                    or a Promise species that breaks the captured then); the
//                    harness kept its own copy and said so on a TAMPER line
//   timeout          child exceeded timeoutMs
//   runner_error     anything else: signal, missing results, spawn failure,
//                    non-zero exit after results — never evidence of behaviour
//
// #1542 — a completed run also carries `lifecycle` ({ n, uses: [{ hook, reason, site }] }):
// the unsupported lifecycle uses the harness recorded (lib/lifecycle.mjs). Exactly
// one nonce-authenticated lifecycle line must accompany the results line, or the
// run is a runner_error; lines without the nonce are ignored.
//
// Per-test outcomes (only meaningful when status === 'completed'):
//   pass | assertion (a harness matcher / AssertionError failed) |
//   exception (the test body threw something else — e.g. the code under test
//   raised). Both non-pass outcomes happened INSIDE an executed test, so they are
//   behaviour evidence; setup errors and generic child exits never are.
//
// #1529 — the child harness (lib/harness.mjs) records each registration's
// provenance for lib/identity.mjs, authenticates its output with a per-run nonce
// (passed on stdin) and makes the run deterministic. The child gets a minimal
// environment (PATH, a private temp dir as cwd/TMPDIR, and the Windows system
// variables when present), so benchmark keys never reach suite code. This is NOT
// a security sandbox: suite code can still use node:fs and friends (#1532).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildChildSource, harnessFor, PHASE, RESULTS, LIFECYCLE, TAMPER, PROBE_NAME } from './harness.mjs';
import { implShape } from './identity.mjs';

export const RUN_STATUS = Object.freeze({
  completed: 'completed',
  implSyntax: 'impl_syntax',
  implSetupError: 'impl_setup_error',
  suiteSyntax: 'suite_syntax',
  suiteError: 'suite_error',
  tampered: 'tampered',
  timeout: 'timeout',
  runnerError: 'runner_error',
});

export const DEFAULT_TIMEOUT_MS = 8000;
/** The harness source (with placeholder binding names), kept for reference and tests. */
export const HARNESS = harnessFor('x');
// ECMAScript line terminators, as V8 and TypeScript count them.
export const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;

const PASS_ENV = ['SystemRoot', 'windir'];
function childEnv(dir) {
  const env = { PATH: process.env.PATH || '' };
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k];
  if (dir) { env.TMPDIR = dir; env.TMP = dir; env.TEMP = dir; }
  else for (const k of ['TMPDIR', 'TMP', 'TEMP']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

/**
 * Run a test file against an implementation in a fresh child process.
 * A declarations-only implementation is loaded as const bindings (#1529), so the
 * suite cannot reassign it; anything else is loaded as written.
 * @returns {{ status: string, results: object[], detail: string, exitCode: number|null, signal: string|null }}
 */
export function runSuite({ impl, tests, timeoutMs = DEFAULT_TIMEOUT_MS, probeName = PROBE_NAME }) {
  const dir = mkdtempSync(join(tmpdir(), 'qe-run-'));
  const file = join(dir, 'case.mjs');
  const nonce = randomBytes(12).toString('hex');
  let shape = null;
  try { shape = implShape(impl); } catch { shape = null; }
  const { head, src } = buildChildSource({ impl, tests, suffix: randomBytes(4).toString('hex'), probeName, lineBreak: LINE_BREAK,
    implNames: shape?.declarationsOnly ? shape.names : null, sealNames: shape?.names ?? null });
  try {
    writeFileSync(file, src);
    const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, cwd: dir, env: childEnv(dir), input: nonce });
    return relativizeSites(classifyChild(r, { impl, tests, dir, nonce }), head.split(LINE_BREAK).length, String(tests ?? '').split(LINE_BREAK).length);
  } catch (e) {
    return { ...outcome(RUN_STATUS.runnerError, `spawn failed: ${e?.message || e}`, null, null), errorCode: 'spawn_failed' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Classify a spawnSync result into a run status (exported for unit tests). */
export function classifyChild(r, { impl, tests, dir, nonce = '' } = {}) {
  const exitCode = typeof r.status === 'number' ? r.status : null;
  const signal = r.signal || null;
  const stderr = String(r.stderr || '').slice(0, 400);
  if (r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message)))) {
    return outcome(RUN_STATUS.timeout, 'child exceeded timeout', exitCode, signal);
  }
  // Output past maxBuffer is the suite's doing (it printed too much), not the grader's.
  if (r.error && (r.error.code === 'ENOBUFS' || /ENOBUFS|maxBuffer/.test(String(r.error.message)))) {
    return outcome(RUN_STATUS.suiteError, 'suite output exceeded the grader buffer (ENOBUFS)', exitCode, signal);
  }
  if (r.error) return { ...outcome(RUN_STATUS.runnerError, `spawn error: ${r.error.message}`, exitCode, signal), errorCode: r.error.code ?? null };

  const lines = String(r.stdout || '').split(/\r?\n/);
  // Only nonce-authenticated markers count; exactly one results line is accepted.
  const phases = lines.filter((l) => l.startsWith(PHASE + nonce)).map((l) => l.slice(PHASE.length + nonce.length));
  const resultLines = lines.filter((l) => l.startsWith(RESULTS));
  if (resultLines.length > 1) return outcome(RUN_STATUS.runnerError, `${resultLines.length} results lines (only the harness may report)`, exitCode, signal);
  if (resultLines.length === 1 && !resultLines[0].startsWith(RESULTS + nonce)) return outcome(RUN_STATUS.runnerError, 'unauthenticated results line', exitCode, signal);
  const resultLine = resultLines[0] ? RESULTS + resultLines[0].slice(RESULTS.length + nonce.length) : undefined;
  const last = phases[phases.length - 1];
  const tamper = lines.find((l) => l.startsWith(TAMPER + nonce));
  if (tamper !== undefined) return outcome(RUN_STATUS.tampered, tamperDetail(tamper.slice(TAMPER.length + nonce.length)), exitCode, signal);

  if (resultLine && exitCode === 0 && !signal) {
    const lifeLines = lines.filter((l) => l.startsWith(LIFECYCLE + nonce));
    if (lifeLines.length !== 1) return outcome(RUN_STATUS.runnerError, `${lifeLines.length} lifecycle lines (expected exactly one from the harness)`, exitCode, signal);
    try {
      const results = JSON.parse(resultLine.slice(RESULTS.length));
      const lifecycle = JSON.parse(lifeLines[0].slice(LIFECYCLE.length + nonce.length));
      if (!Array.isArray(results) || !lifecycle || !Array.isArray(lifecycle.uses)) throw new Error('shape');
      if (results.some((t) => t.outcome === 'pending')) return outcome(RUN_STATUS.suiteError, 'async tests never settled', exitCode, signal);
      return { ...outcome(RUN_STATUS.completed, `${results.length} test(s) executed`, exitCode, signal), results, lifecycle };
    } catch {
      return outcome(RUN_STATUS.runnerError, 'unparseable results line', exitCode, signal);
    }
  }
  if (signal) return outcome(RUN_STATUS.runnerError, `child killed by ${signal}`, exitCode, signal);
  if (resultLine) return outcome(RUN_STATUS.runnerError, `child exited ${exitCode} after reporting results`, exitCode, signal);
  if (last === 'impl') return outcome(RUN_STATUS.implSetupError, `implementation threw while loading: ${firstErrorLine(stderr)}`, exitCode, signal);
  if (last === 'tests') return outcome(RUN_STATUS.suiteError, `test file threw outside a test: ${firstErrorLine(stderr)}`, exitCode, signal);
  // Exit 13 = Node's "unsettled top-level await": a test promise never resolved.
  if (last === 'settle' && exitCode === 13) return outcome(RUN_STATUS.suiteError, 'async tests never settled', exitCode, signal);
  if (last === 'settle') return outcome(RUN_STATUS.runnerError, `missing results line (exit ${exitCode})`, exitCode, signal);
  // A module that does not parse (or overflows the parser's stack) never reaches a phase.
  if (phases.length === 0 && /SyntaxError|Maximum call stack size exceeded/.test(stderr) && dir) {
    // The combined module did not parse. Attribute it by checking each part alone.
    if (!parses(String(impl ?? ''), dir, 'impl')) return outcome(RUN_STATUS.implSyntax, `implementation does not parse: ${firstErrorLine(stderr)}`, exitCode, signal);
    if (!parses(String(tests ?? ''), dir, 'tests')) return outcome(RUN_STATUS.suiteSyntax, `test file does not parse: ${firstErrorLine(stderr)}`, exitCode, signal);
    return outcome(RUN_STATUS.suiteSyntax, `test file conflicts with the implementation: ${firstErrorLine(stderr)}`, exitCode, signal);
  }
  return outcome(RUN_STATUS.runnerError, `no results (exit ${exitCode}): ${firstErrorLine(stderr) || 'no diagnostics'}`, exitCode, signal);
}

// Syntax-only check of one part in module context (node --check never executes).
function parses(code, dir, name) {
  const f = join(dir, `${name}-check.mjs`);
  writeFileSync(f, code);
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', timeout: DEFAULT_TIMEOUT_MS, env: childEnv(dir) });
  return r.status === 0;
}

// The TAMPER payload is a harness literal; anything else is reduced to a safe token.
function tamperDetail(what) {
  const w = String(what).replace(/[^\w. -]/g, '').slice(0, 40);
  return w === 'fs.writeSync' || !w ? 'suite replaced fs.writeSync (harness output channel)' : `suite tampered with a harness primitive (${w})`;
}

function firstErrorLine(stderr) {
  const ls = String(stderr).split('\n');
  const l = ls.find((x) => /^\s*[A-Za-z]*Error\b:/.test(x)) || ls.find((x) => /Error\b/.test(x));
  return (l || '').trim().slice(0, 160);
}

function outcome(status, detail, exitCode, signal) {
  return { status, results: [], detail, exitCode, signal };
}

// Child sites are absolute lines of case.mjs, whose implementation part differs
// between the reference and a mutant. Re-base them on the test file (line 1 =
// first test-file line); a site outside the test file becomes null.
function relativizeSites(run, firstTestLine, testLines) {
  const rel = (site) => {
    if (!Array.isArray(site)) return null;
    const line = site[0] - firstTestLine + 1;
    return line >= 1 && line <= testLines ? [line, site[1]] : null;
  };
  for (const t of run.results) {
    t.site = rel(t.site);
    t.hooks = Array.isArray(t.hooks) ? t.hooks.map((h) => ({ ...h, site: rel(h?.site), src: h?.src ?? null })) : [];
  }
  if (run.lifecycle) run.lifecycle = { n: run.lifecycle.n, uses: run.lifecycle.uses.map((u) => ({ ...u, site: rel(u?.site) })) };
  return run;
}
