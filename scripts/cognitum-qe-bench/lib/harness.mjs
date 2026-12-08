// harness.mjs — the child-side test harness for lib/execute.mjs (#1522, #1529).
//
// The child module is laid out as
//   harness → [phase impl] implementation → [phase tests] test file
//           → [phase settle] await async tests → results line
// Phase markers and the results line carry a per-run NONCE that the harness reads
// from stdin (then drained, so suite code cannot read it again) before any
// implementation or suite code runs, and every harness-internal binding (`__h*`)
// gets a per-run random suffix, so a suite cannot write the result array or print
// a results line the parent accepts.
//
// Every registration records its provenance for lib/identity.mjs:
//   via   't' test/it · 'e' test.each/it.each row
//   site  [line, column] of the registering call (null: eval, Function, tampered stack)
//   src   the callback source (Function.prototype.toString)
//   args  test.each row as a type-tagged repr, or false when not capturable
//   data  repr of the outside variables the callback reads, taken before any hook
//         runs (the parent inserts a branded __aqeProbe(() => [...]) argument), or
//         false when not capturable; '' when the callback reads none
//   hooks active beforeEach hooks as { site, src, data }
//   async the callback returned a thenable
// #1542 — the supported lifecycle subset is a SYNCHRONOUS beforeEach (lib/lifecycle.mjs).
// afterEach, beforeAll and afterAll are never executed; each registration is
// recorded instead, as is every beforeEach that returns a promise/thenable (a
// native promise's rejection is observed through the captured then, so it cannot
// crash the child) or calls the "done" callback it is given. The record is encoded
// from primitives only (no JSON.stringify, toJSON, Set or Array methods) and goes
// out on a nonce-authenticated lifecycle line just before the results.
// Determinism: Math.random is a fixed-seed PRNG per test (AsyncLocalStorage, so
// awaits keep their own stream), Date is frozen, setTimeout runs on a virtual
// clock, the RegExp legacy statics are reset before each test, stack traces are
// sanitized (no paths, harness frames or impl positions; Error.prepareStackTrace is
// frozen), and the Function constructors are unreachable through `.constructor`.
// Implementation functions are frozen and Function.prototype.toString hides their
// source (and the harness's), so a test cannot compare source text.
export const PHASE = '__AQE_PHASE__';
export const RESULTS = '__AQE_RESULTS__';
export const LIFECYCLE = '__AQE_LIFECYCLE__';
export const TAMPER = '__AQE_TAMPER__';
export const PROBE_NAME = '__aqeProbe';

const TEMPLATE = `
import __hFsMod, { writeSync as __hWrite, readFileSync as __hReadFile } from 'node:fs';
import { AsyncLocalStorage as __hALS } from 'node:async_hooks';
import { types as __hTypes } from 'node:util';
// Output goes through values captured NOW, before any suite code runs: an ESM import
// binding is live (node:module syncBuiltinESMExports rebinds it), a const is not.
const __hW = __hWrite, __hApplyW = Reflect.apply;
const __hIoIntact = () => __hWrite === __hW && __hFsMod.writeSync === __hW;
const __hEmit = ((n) => (tag, payload) => __hApplyW(__hW, undefined, [1, '\\n' + tag + n + payload + '\\n']))((() => { try { return __hReadFile(0, 'utf8').trim(); } catch { return ''; } })());
class AssertionError extends Error { constructor(m){ super(m || 'assertion failed'); this.name = 'AssertionError'; } }
const __hR = []; const __hP = []; let __hBefore = [];
const __hKind = (e) => (e && (e.name === 'AssertionError' || e.code === 'ERR_ASSERTION')) ? 'assertion' : 'exception';
const __hCst = Error.captureStackTrace, __hApply = Reflect.apply, __hConstruct = Reflect.construct, __hFts = Function.prototype.toString;
const __hJstr = JSON.stringify, __hIsArr = Array.isArray, __hProto = Object.getPrototypeOf, __hOwn = Reflect.ownKeys;
const __hDesc = Object.getOwnPropertyDescriptor, __hOP = Object.prototype, __hAP = Array.prototype, __hIsProxy = __hTypes.isProxy;
const __hIsPromise = __hTypes.isPromise, __hThen = Promise.prototype.then, __hCreate = Object.create;
const __hRng = (s) => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const __hStore = new __hALS(); const __hTop = __hRng(7);
const __hALSRun = __hALS.prototype.run, __hALSGet = __hALS.prototype.getStore, __hALSExit = __hALS.prototype.exit;
Math.random = () => { const s = __hApply(__hALSGet, __hStore, []); return s ? s.rng() : __hTop(); };
const __hDate = Date, __hNow = 1700000000000;
const __hFixedDate = function Date(...a) { if (!new.target) return new __hDate(__hNow).toString(); return __hConstruct(__hDate, a.length ? a : [__hNow], new.target); };
__hFixedDate.prototype = __hDate.prototype; __hFixedDate.now = () => __hNow; __hFixedDate.parse = __hDate.parse; __hFixedDate.UTC = __hDate.UTC;
globalThis.Date = __hFixedDate;
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(__hProto(f), 'constructor', { value: undefined, writable: false, configurable: false });
// Virtual clock: timers fire one per macrotask in (time, sequence) order, never on wall time.
const __hSetImm = setImmediate; const __hTq = []; let __hVt = 0, __hSeq = 0, __hPumping = false;
const __hPump = () => { if (!__hPumping && __hTq.length) { __hPumping = true; __hSetImm(__hTick); } };
function __hTick() {
  __hPumping = false; let b = 0;
  for (let i = 1; i < __hTq.length; i++) { const a = __hTq[i], c = __hTq[b]; if (a.t < c.t || (a.t === c.t && a.id < c.id)) b = i; }
  const e = __hTq.splice(b, 1)[0]; __hPump(); if (e.t > __hVt) __hVt = e.t;
  return e.st ? __hApply(__hALSRun, __hStore, [e.st, () => e.fn(...e.a)]) : __hApply(__hALSExit, __hStore, [() => e.fn(...e.a)]);
}
globalThis.setTimeout = function setTimeout(fn, ms, ...a) {
  if (typeof fn !== 'function') throw new TypeError('setTimeout callback must be a function');
  const id = ++__hSeq;
  let d = Number(ms); if (!(d >= 1 && d <= 2147483647)) d = 1; // as Node clamps
  __hTq.push({ t: __hVt + d, id, fn, a, st: __hApply(__hALSGet, __hStore, []) }); __hPump(); return id;
};
globalThis.clearTimeout = function clearTimeout(id) { const i = __hTq.findIndex((e) => e.id === id); if (i >= 0) __hTq.splice(i, 1); };
// Stack traces: only test-file frames keep a position (relative to the test file);
// implementation frames keep only their name; harness and runtime frames are dropped.
let __hRawStack = false; const __hUrl = import.meta.url;
function __hStackText(e, cs) {
  if (__hRawStack) return cs;
  try {
    let head = 'Error';
    try { const n = e && e.name, m = e && e.message; head = (n === undefined ? 'Error' : String(n)) + (m === undefined || m === '' ? '' : ': ' + String(m)); } catch {}
    const out = [head];
    for (const c of cs) {
      const f = c.getFileName(), l = c.getLineNumber(), fn = c.getFunctionName() || '<anonymous>';
      if (f !== __hUrl || l < __IMPL_FIRST__) continue;
      out.push(l < __TESTS_FIRST__ ? '    at ' + fn + ' (impl)' : '    at ' + fn + ' (suite.mjs:' + (l - __TESTS_FIRST__ + 1) + ':' + c.getColumnNumber() + ')');
    }
    return out.join('\\n');
  } catch { return 'Error'; }
}
Object.defineProperty(Error, 'prepareStackTrace', { value: __hStackText, writable: false, configurable: false, enumerable: false });
function __hSite(above) {
  const L = Error.stackTraceLimit;
  try {
    __hRawStack = true; Error.stackTraceLimit = 1;
    const o = {}; __hCst(o, above); const c = __hIsArr(o.stack) ? o.stack[0] : null;
    if (!c || c.isEval() || c.getFileName() !== __hUrl) return null;
    return [c.getLineNumber(), c.getColumnNumber()];
  } catch { return null; } finally { __hRawStack = false; try { Error.stackTraceLimit = L; } catch {} }
}
// Source text of implementation and harness functions is hidden from the suite.
const __hHidden = new WeakSet(); const __hFreeze = Object.freeze;
const __hToString = { toString() {
  const s = __hApply(__hFts, this, []);
  if (!__hHidden.has(this) && !s.includes('__SFX__')) return s;
  let n = ''; try { const d = __hDesc(this, 'name'); n = d && typeof d.value === 'string' ? d.value : ''; } catch {}
  return 'function ' + n + '() { [native code] }';
} }.toString;
Object.defineProperty(Function.prototype, 'toString', { value: __hToString, writable: true, configurable: true, enumerable: false });
function __hSeal(f) {
  if (typeof f !== 'function') return;
  __hHidden.add(f);
  for (const o of [f, f.prototype]) {
    if (!o || (typeof o !== 'object' && typeof o !== 'function')) continue;
    for (const k of __hOwn(o)) { const d = __hDesc(o, k); for (const v of [d.value, d.get, d.set]) if (typeof v === 'function') __hHidden.add(v); }
    __hFreeze(o);
  }
}
const __hRxExec = RegExp.prototype.exec, __hRxEmpty = /(?:)/;
const __hSrc = (fn) => { try { return typeof fn === 'function' ? __hApply(__hFts, fn, []) : null; } catch { return null; } };
// Type-tagged repr of plain data; null = not capturable. Arrays must be plain
// (Array.prototype, only index keys + length); objects must be plain (Object.prototype
// or null prototype, enumerable string-keyed data properties only); no proxies.
function __hRepr(v, d) {
  if (d > 8) return null;
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') return Object.is(v, -0) ? 'n:-0' : 'n:' + v;
  if (t === 'string') return 's:' + __hJstr(v);
  if (t === 'boolean' || t === 'bigint') return t[0] + ':' + v;
  if (t === 'undefined') return 'u';
  if (t !== 'object' || __hIsProxy(v)) return null;
  const pr = __hProto(v), keys = __hOwn(v), out = [];
  const val = (k) => { const ds = __hDesc(v, k); return ds && ds.enumerable && 'value' in ds ? __hRepr(ds.value, d + 1) : null; };
  if (__hIsArr(v)) {
    if (pr !== __hAP || keys.length !== v.length + 1) return null;
    for (let i = 0; i < v.length; i++) { const p = val(String(i)); if (p === null) return null; out.push(p); }
    return '[' + out.join(',') + ']';
  }
  if (pr !== __hOP && pr !== null) return null;
  if (keys.some((k) => typeof k !== 'string')) return null;
  for (const k of keys.slice().sort()) { const p = val(k); if (p === null) return null; out.push(__hJstr(k) + ':' + p); }
  return (pr === null ? 'N{' : '{') + out.join(',') + '}';
}
const __hBrand = Symbol('probe');
function __aqeProbe(fn) { return { [__hBrand]: fn }; }
const __hProbe = (rest) => { const p = rest.length ? rest[rest.length - 1] : null; return p && typeof p === 'object' && typeof p[__hBrand] === 'function' ? p[__hBrand] : null; };
const __hSnap = (p) => { if (!p) return ''; try { const r = __hRepr(p(), 0); return r === null ? false : r; } catch { return false; } };
function __hRun(name, fn, prov, probe) {
  const rec = { name: String(name), outcome: 'pending', ...prov, data: __hSnap(probe), async: false,
    hooks: __hBefore.map((h) => ({ site: h.site, src: h.src, data: __hSnap(h.probe) })) };
  __hR.push(rec);
  let r;
  try { r = __hApply(__hALSRun, __hStore, [{ rng: __hRng(7) }, () => { __hApply(__hRxExec, __hRxEmpty, ['']); for (const b of __hBefore) __hRunHook(b); return fn(); }]); }
  catch (e) { rec.outcome = __hKind(e); return; }
  if (r && typeof r.then === 'function') {
    rec.async = true;
    __hP.push(Promise.resolve(r).then(() => { rec.outcome = 'pass'; }, (e) => { rec.outcome = __hKind(e); }));
  } else { rec.outcome = 'pass'; }
}
function test(n, fn, ...rest) { __hRun(n, fn, { via: 't', site: __hSite(test), src: __hSrc(fn) }, __hProbe(rest)); }
function it(n, fn, ...rest) { __hRun(n, fn, { via: 't', site: __hSite(it), src: __hSrc(fn) }, __hProbe(rest)); }
// Minimal test.each/it.each: array rows are spread, other rows passed as one argument.
const __hFmt = (n, a, k) => { let i = 0; return String(n).replace(/%[sdifjop#%]/g, (m) => (m === '%%' ? '%' : m === '%#' ? String(k) : (i < a.length ? String(a[i++]) : m))); };
function __hEach(table) {
  const rows = __hIsArr(table) ? table.slice() : [];
  return function __hEachReg(n, fn, ...rest) {
    const site = __hSite(__hEachReg), src = __hSrc(fn), probe = __hProbe(rest);
    rows.forEach((row, k) => { const a = __hIsArr(row) ? row : [row]; const args = __hRepr(a, 0);
      __hRun(__hFmt(n, a, k), () => fn(...a), { via: 'e', site, src, args: args === null ? false : args }, probe); });
  };
}
test.each = __hEach; it.each = __hEach;
function describe(_n, fn) { const s = __hBefore.slice(); try { fn(); } finally { __hBefore = s; } }
// Unsupported lifecycle uses (#1542). The record is built ONLY from primitives held in
// harness bindings: a null-prototype map for deduplication and a pre-encoded JSON
// string, so no suite-reachable prototype method (Set/Array/JSON/toJSON...) touches it.
// hook and reason are always harness string literals without characters JSON escapes.
const __hLifeSeen = __hCreate(null); let __hLifeN = 0, __hLifeK = 0, __hLifeEnc = '';
const __hNum = (x) => (typeof x === 'number' && x === x && x !== Infinity && x !== -Infinity ? '' + x : 'null');
function __hLifeNote(hook, reason, site) {
  const ss = site ? '[' + __hNum(site[0]) + ',' + __hNum(site[1]) + ']' : 'null';
  const k = hook + '|' + reason + '|' + ss;
  if (__hLifeSeen[k] === true) return;
  __hLifeSeen[k] = true; __hLifeN += 1;
  if (__hLifeK >= 32) return;
  __hLifeEnc += (__hLifeK ? ',' : '') + '{"hook":"' + hook + '","reason":"' + reason + '","site":' + ss + '}'; __hLifeK += 1;
}
const __hLifeLine = () => '{"n":' + __hLifeN + ',"uses":[' + __hLifeEnc + ']}';
function beforeEach(fn, ...rest) { __hBefore.push({ fn, site: __hSite(beforeEach), src: __hSrc(fn), probe: __hProbe(rest) }); }
// A hook may declare a parameter (vitest passes a context); it receives a "done"
// function, and calling it marks callback-style async setup.
function __hRunHook(b) {
  const done = function done() { __hLifeNote('beforeEach', 'called its done callback (callback-style async setup)', b.site); };
  const r = (0, b.fn)(done);
  if (r === undefined || r === null || (typeof r !== 'object' && typeof r !== 'function')) return;
  if (__hIsPromise(r)) {
    __hLifeNote('beforeEach', 'returned a promise (async setup)', b.site);
    try { __hApply(__hThen, r, [undefined, () => {}]); } catch {}
    return;
  }
  let then; try { then = r.then; } catch { then = null; __hLifeNote('beforeEach', 'returned an object with a throwing then (async setup)', b.site); }
  if (typeof then === 'function') __hLifeNote('beforeEach', 'returned a thenable (async setup)', b.site);
}
function afterEach() { __hLifeNote('afterEach', 'teardown is not executed', __hSite(afterEach)); }
function afterAll() { __hLifeNote('afterAll', 'teardown is not executed', __hSite(afterAll)); }
function beforeAll() { __hLifeNote('beforeAll', 'suite-level setup is not executed', __hSite(beforeAll)); }
const __hFail = (m) => { throw new AssertionError(m); };
const __hEq = (a, b) => __hJstr(a) === __hJstr(b);
function expect(actual) { return {
  toBe(e) { if (actual !== e) __hFail('expected ' + e + ' got ' + actual); },
  toEqual(e) { if (!__hEq(actual, e)) __hFail('toEqual'); },
  toStrictEqual(e) { if (!__hEq(actual, e)) __hFail('toStrictEqual'); },
  toThrow() { let t = false; try { actual(); } catch { t = true; } if (!t) __hFail('expected throw'); },
  toBeTruthy() { if (!actual) __hFail('expected truthy'); },
  toBeFalsy() { if (actual) __hFail('expected falsy'); },
  toBeCloseTo(e, d = 2) { if (!(Math.abs(actual - e) < Math.pow(10, -d) / 2)) __hFail('toBeCloseTo'); },
  toBeNaN() { if (!Number.isNaN(actual)) __hFail('toBeNaN'); },
  get not() { return {
    toBe(e) { if (actual === e) __hFail('expected not ' + e); },
    toEqual(e) { if (__hEq(actual, e)) __hFail('not.toEqual'); },
    toThrow() { let t = false; try { actual(); } catch { t = true; } if (t) __hFail('expected no throw'); },
  }; },
}; }
function assert(c, m) { if (!c) __hFail(m); }
assert.equal = (a, b) => { if (a !== b) __hFail(a + ' !== ' + b); };
assert.strictEqual = assert.equal;
assert.deepEqual = (a, b) => { if (!__hEq(a, b)) __hFail('deepEqual'); };
assert.deepStrictEqual = assert.deepEqual;
assert.throws = (fn) => { let t = false; try { fn(); } catch { t = true; } if (!t) __hFail('expected throw'); };
assert.ok = (c, m) => { if (!c) __hFail(m); };
`;

/** The harness with this run's private binding names (line placeholders left as 0). */
export const harnessFor = (suffix, probeName = PROBE_NAME, implFirst = 0, testsFirst = 0) => TEMPLATE
  .replace(/\b__h([A-Za-z]\w*)/g, `__h$1_${suffix}`).replace(/__SFX__/g, suffix)
  .replace(/\b__aqeProbe\b/g, probeName).replace(/__IMPL_FIRST__/g, String(implFirst)).replace(/__TESTS_FIRST__/g, String(testsFirst));

/**
 * Build the child module. implNames, when given, wraps a declarations-only
 * implementation so its bindings are const: the suite cannot reassign them.
 * sealNames (the implementation's top-level names) are frozen and their source
 * hidden. probeName is the per-suite probe binding chosen by lib/identity.mjs.
 * Returns { head, src } (head = everything before the first test-file line).
 */
export function buildChildSource({ impl, tests, suffix, implNames = null, sealNames = implNames, probeName = PROBE_NAME, lineBreak = /\r\n|[\n\r\u2028\u2029]/ }) {
  const n = (s) => s.replace(/\b__h([A-Za-z]\w*)/g, `__h$1_${suffix}`);
  const implCode = String(impl ?? '');
  const implPart = implNames && implNames.length
    ? `const { ${implNames.join(', ')} } = (() => {\n${implCode}\n;return { ${implNames.join(', ')} }; })();`
    : implCode;
  const seal = sealNames && sealNames.length ? n(`;for (const __hF of [${sealNames.join(', ')}]) __hSeal(__hF);`) : '';
  const build = (h) => {
    const pre = [h, n(`__hEmit('${PHASE}', 'impl');`), ''].join('\n');
    const head = pre + [implPart, seal, n(`;__hEmit('${PHASE}', 'tests');`), ''].join('\n');
    return { pre, head };
  };
  // Line numbers are placeholder-independent: measure once, then substitute.
  const probe = build(harnessFor(suffix, probeName));
  const implFirst = probe.pre.split(lineBreak).length;
  const testsFirst = probe.head.split(lineBreak).length;
  const { head } = build(harnessFor(suffix, probeName, implFirst, testsFirst));
  const src = head + [String(tests ?? ''), n(`;__hEmit('${PHASE}', 'settle');`), n('await Promise.all(__hP);'), n(`if (!__hIoIntact()) __hEmit('${TAMPER}', 'fs.writeSync');`), n(`__hEmit('${LIFECYCLE}', __hLifeLine());`), n(`__hEmit('${RESULTS}', __hJstr(__hR));`), ''].join('\n');
  return { head, src };
}
