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
//   suite_error      test file threw OUTSIDE any test (top-level), or async tests
//                    never settled
//   timeout          child exceeded timeoutMs
//   runner_error     anything else: signal, missing results, spawn failure,
//                    non-zero exit after results — never evidence of behaviour
//
// Per-test outcomes (only meaningful when status === 'completed'):
//   pass | assertion (a harness matcher / AssertionError failed) |
//   exception (the test body threw something else — e.g. the code under test
//   raised). Both non-pass outcomes happened INSIDE an executed test, so they are
//   behaviour evidence; setup errors and generic child exits never are.
//
// #1529 — every registration also carries its PROVENANCE so the grader can bind
// a mutant result to the exact test case that passed on the reference:
//   via   't' test/it · 'e' test.each/it.each row
//   site  [line, column] of the registering call, RELATIVE to the test file
//         (null when it is not a direct call in the test file: eval, Function,
//         a stack the suite tampered with, ...)
//   src   the callback source (Function.prototype.toString)
//   args  test.each row as a type-tagged repr, or false when not capturable
//   hooks the active beforeEach hooks as { site, src }
// lib/identity.mjs decides whether that provenance identifies the case.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUN_STATUS = Object.freeze({
  completed: 'completed',
  implSyntax: 'impl_syntax',
  implSetupError: 'impl_setup_error',
  suiteSyntax: 'suite_syntax',
  suiteError: 'suite_error',
  timeout: 'timeout',
  runnerError: 'runner_error',
});

export const DEFAULT_TIMEOUT_MS = 8000;
const PHASE = '__AQE_PHASE__';
const RESULTS = '__AQE_RESULTS__';

// Zero-dependency instrumented harness. test/it record pass/fail independently
// (a throwing test does not abort the rest); matcher failures throw a tagged
// AssertionError so the parent can tell an assertion from any other throw.
export const HARNESS = `
import { writeSync as __aqeWrite } from 'node:fs';
class AssertionError extends Error { constructor(m){ super(m || 'assertion failed'); this.name = 'AssertionError'; } }
const __R = []; const __P = []; let __before = [];
const __kind = (e) => (e && (e.name === 'AssertionError' || e.code === 'ERR_ASSERTION')) ? 'assertion' : 'exception';
// Provenance helpers bind the platform functions before any fixture or suite code runs.
const __cst = Error.captureStackTrace, __apply = Reflect.apply, __fts = Function.prototype.toString;
const __jstr = JSON.stringify, __isArr = Array.isArray, __proto = Object.getPrototypeOf, __keys = Object.keys;
const __desc = Object.getOwnPropertyDescriptor, __syms = Object.getOwnPropertySymbols, __OP = Object.prototype;
function __site(above) {
  const P = Error.prepareStackTrace, L = Error.stackTraceLimit;
  try {
    Error.prepareStackTrace = (_e, cs) => cs; Error.stackTraceLimit = 1;
    const o = {}; __cst(o, above); const c = __isArr(o.stack) ? o.stack[0] : null;
    if (!c || c.isEval() || c.getFileName() !== import.meta.url) return null;
    return [c.getLineNumber(), c.getColumnNumber()];
  } catch { return null; } finally { try { Error.prepareStackTrace = P; Error.stackTraceLimit = L; } catch {} }
}
const __src = (fn) => { try { return typeof fn === 'function' ? __apply(__fts, fn, []) : null; } catch { return null; } };
// Type-tagged repr of test.each data; null = not capturable (functions, class instances, accessors, cycles...).
function __repr(v, d) {
  if (d > 8) return null;
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') return Object.is(v, -0) ? 'n:-0' : 'n:' + v;
  if (t === 'string') return 's:' + __jstr(v);
  if (t === 'boolean' || t === 'bigint') return t[0] + ':' + v;
  if (t === 'undefined') return 'u';
  if (t !== 'object' || __syms(v).length) return null;
  const arr = __isArr(v);
  if (!arr && __proto(v) !== __OP && __proto(v) !== null) return null;
  const ks = arr ? null : __keys(v).sort(); const out = [];
  if (arr) { for (let i = 0; i < v.length; i++) { if (!(i in v)) return null; const p = __repr(v[i], d + 1); if (p === null) return null; out.push(p); } }
  else for (const k of ks) { const ds = __desc(v, k); if (!ds || !('value' in ds)) return null; const p = __repr(ds.value, d + 1); if (p === null) return null; out.push(__jstr(k) + ':' + p); }
  return arr ? '[' + out.join(',') + ']' : '{' + out.join(',') + '}';
}
function __run(name, fn, prov) {
  const slot = __R.length;
  __R.push({ name: String(name), outcome: 'pending', ...prov, hooks: __before.map((h) => ({ site: h.site, src: h.src })) });
  let r;
  try { for (const b of __before) b.fn(); r = fn(); }
  catch (e) { __R[slot].outcome = __kind(e); return; }
  if (r && typeof r.then === 'function') {
    __P.push(Promise.resolve(r).then(() => { __R[slot].outcome = 'pass'; }, (e) => { __R[slot].outcome = __kind(e); }));
  } else { __R[slot].outcome = 'pass'; }
}
function test(n, fn) { __run(n, fn, { via: 't', site: __site(test), src: __src(fn) }); }
function it(n, fn) { __run(n, fn, { via: 't', site: __site(it), src: __src(fn) }); }
// Minimal test.each/it.each: array rows are spread, other rows passed as one argument.
const __fmt = (n, a, k) => { let i = 0; return String(n).replace(/%[sdifjop#%]/g, (m) => (m === '%%' ? '%' : m === '%#' ? String(k) : (i < a.length ? String(a[i++]) : m))); };
function __each(table) {
  const rows = __isArr(table) ? table.slice() : [];
  return function __eachReg(n, fn) {
    const site = __site(__eachReg), src = __src(fn);
    rows.forEach((row, k) => { const a = __isArr(row) ? row : [row]; const args = __repr(a, 0);
      __run(__fmt(n, a, k), () => fn(...a), { via: 'e', site, src, args: args === null ? false : args }); });
  };
}
test.each = __each; it.each = __each;
function describe(_n, fn) { const s = __before.slice(); try { fn(); } finally { __before = s; } }
function beforeEach(fn) { __before.push({ fn, site: __site(beforeEach), src: __src(fn) }); }
function afterEach() {}
const __fail = (m) => { throw new AssertionError(m); };
const __eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function expect(actual) { return {
  toBe(e) { if (actual !== e) __fail('expected ' + e + ' got ' + actual); },
  toEqual(e) { if (!__eq(actual, e)) __fail('toEqual'); },
  toStrictEqual(e) { if (!__eq(actual, e)) __fail('toStrictEqual'); },
  toThrow() { let t = false; try { actual(); } catch { t = true; } if (!t) __fail('expected throw'); },
  toBeTruthy() { if (!actual) __fail('expected truthy'); },
  toBeFalsy() { if (actual) __fail('expected falsy'); },
  toBeCloseTo(e, d = 2) { if (!(Math.abs(actual - e) < Math.pow(10, -d) / 2)) __fail('toBeCloseTo'); },
  toBeNaN() { if (!Number.isNaN(actual)) __fail('toBeNaN'); },
  get not() { return {
    toBe(e) { if (actual === e) __fail('expected not ' + e); },
    toEqual(e) { if (__eq(actual, e)) __fail('not.toEqual'); },
    toThrow() { let t = false; try { actual(); } catch { t = true; } if (t) __fail('expected no throw'); },
  }; },
}; }
function assert(c, m) { if (!c) __fail(m); }
assert.equal = (a, b) => { if (a !== b) __fail(a + ' !== ' + b); };
assert.strictEqual = assert.equal;
assert.deepEqual = (a, b) => { if (!__eq(a, b)) __fail('deepEqual'); };
assert.deepStrictEqual = assert.deepEqual;
assert.throws = (fn) => { let t = false; try { fn(); } catch { t = true; } if (!t) __fail('expected throw'); };
assert.ok = (c, m) => { if (!c) __fail(m); };
`;

/**
 * Run a test file against an implementation in a fresh child process.
 * @returns {{ status: string, results: Array<{name:string,outcome:string}>, detail: string, exitCode: number|null, signal: string|null }}
 */
export function runSuite({ impl, tests, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const dir = mkdtempSync(join(tmpdir(), 'qe-run-'));
  const file = join(dir, 'case.mjs');
  const head = [
    HARNESS,
    `__aqeWrite(1, '\\n${PHASE}impl\\n');`,
    String(impl ?? ''),
    `;__aqeWrite(1, '\\n${PHASE}tests\\n');`,
    '',
  ].join('\n');
  const src = head + [
    String(tests ?? ''),
    `;__aqeWrite(1, '\\n${PHASE}settle\\n');`,
    'await Promise.all(__P);',
    `__aqeWrite(1, '\\n${RESULTS}' + __jstr(__R) + '\\n');`,
    '',
  ].join('\n');
  try {
    writeFileSync(file, src);
    const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return relativizeSites(classifyChild(r, { impl, tests, dir }), head.split('\n').length, String(tests ?? '').split('\n').length);
  } catch (e) {
    return outcome(RUN_STATUS.runnerError, `spawn failed: ${e?.message || e}`, null, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Classify a spawnSync result into a run status (exported for unit tests). */
export function classifyChild(r, { impl, tests, dir } = {}) {
  const exitCode = typeof r.status === 'number' ? r.status : null;
  const signal = r.signal || null;
  const stderr = String(r.stderr || '').slice(0, 400);
  if (r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message)))) {
    return outcome(RUN_STATUS.timeout, 'child exceeded timeout', exitCode, signal);
  }
  if (r.error) return outcome(RUN_STATUS.runnerError, `spawn error: ${r.error.message}`, exitCode, signal);

  const lines = String(r.stdout || '').split('\n');
  const phases = lines.filter((l) => l.startsWith(PHASE)).map((l) => l.slice(PHASE.length));
  const resultLine = lines.filter((l) => l.startsWith(RESULTS)).pop();
  const last = phases[phases.length - 1];

  if (resultLine && exitCode === 0 && !signal) {
    try {
      const results = JSON.parse(resultLine.slice(RESULTS.length));
      if (results.some((t) => t.outcome === 'pending')) return outcome(RUN_STATUS.suiteError, 'async tests never settled', exitCode, signal);
      return { ...outcome(RUN_STATUS.completed, `${results.length} test(s) executed`, exitCode, signal), results };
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
  if (phases.length === 0 && /SyntaxError/.test(stderr) && dir) {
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
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', timeout: DEFAULT_TIMEOUT_MS });
  return r.status === 0;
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
    t.hooks = Array.isArray(t.hooks) ? t.hooks.map((h) => ({ site: rel(h?.site), src: h?.src ?? null })) : [];
  }
  return run;
}
