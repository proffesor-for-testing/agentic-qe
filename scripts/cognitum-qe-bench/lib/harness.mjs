// harness.mjs — the child-side test harness for lib/execute.mjs (#1522, #1529).
//
// The child module is laid out as
//   harness → [phase impl] implementation → [phase tests] test file
//           → [phase settle] await async tests → results line
// Phase markers and the results line carry a per-run NONCE that the harness reads
// from the environment and deletes before any fixture or suite code runs, and
// every harness-internal binding (`__h*`) gets a per-run random suffix, so a
// suite cannot write the result array or print a results line the parent accepts.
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
// Determinism: Math.random is a fixed-seed PRNG per test (AsyncLocalStorage, so
// awaits keep their own stream), Date is frozen, and the Function constructors
// are unreachable through `.constructor`.
export const PHASE = '__AQE_PHASE__';
export const RESULTS = '__AQE_RESULTS__';
export const NONCE_ENV = 'COGQE_RUN_NONCE';

const TEMPLATE = `
import { writeSync as __hWrite } from 'node:fs';
import { AsyncLocalStorage as __hALS } from 'node:async_hooks';
import { types as __hTypes } from 'node:util';
const __hEmit = ((n) => (tag, payload) => __hWrite(1, '\\n' + tag + n + payload + '\\n'))((() => { const n = process.env.${NONCE_ENV} || ''; delete process.env.${NONCE_ENV}; return n; })());
class AssertionError extends Error { constructor(m){ super(m || 'assertion failed'); this.name = 'AssertionError'; } }
const __hR = []; const __hP = []; let __hBefore = [];
const __hKind = (e) => (e && (e.name === 'AssertionError' || e.code === 'ERR_ASSERTION')) ? 'assertion' : 'exception';
const __hCst = Error.captureStackTrace, __hApply = Reflect.apply, __hConstruct = Reflect.construct, __hFts = Function.prototype.toString;
const __hJstr = JSON.stringify, __hIsArr = Array.isArray, __hProto = Object.getPrototypeOf, __hOwn = Reflect.ownKeys;
const __hDesc = Object.getOwnPropertyDescriptor, __hOP = Object.prototype, __hAP = Array.prototype, __hIsProxy = __hTypes.isProxy;
const __hRng = (s) => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const __hStore = new __hALS(); const __hTop = __hRng(7);
Math.random = () => { const s = __hStore.getStore(); return s ? s.rng() : __hTop(); };
const __hDate = Date, __hNow = 1700000000000;
const __hFixedDate = function Date(...a) { if (!new.target) return new __hDate(__hNow).toString(); return __hConstruct(__hDate, a.length ? a : [__hNow], new.target); };
__hFixedDate.prototype = __hDate.prototype; __hFixedDate.now = () => __hNow; __hFixedDate.parse = __hDate.parse; __hFixedDate.UTC = __hDate.UTC;
globalThis.Date = __hFixedDate;
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(__hProto(f), 'constructor', { value: undefined, writable: false, configurable: false });
function __hSite(above) {
  const P = Error.prepareStackTrace, L = Error.stackTraceLimit;
  try {
    Error.prepareStackTrace = (_e, cs) => cs; Error.stackTraceLimit = 1;
    const o = {}; __hCst(o, above); const c = __hIsArr(o.stack) ? o.stack[0] : null;
    if (!c || c.isEval() || c.getFileName() !== import.meta.url) return null;
    return [c.getLineNumber(), c.getColumnNumber()];
  } catch { return null; } finally { try { Error.prepareStackTrace = P; Error.stackTraceLimit = L; } catch {} }
}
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
  try { r = __hStore.run({ rng: __hRng(7) }, () => { for (const b of __hBefore) (0, b.fn)(); return fn(); }); }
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
function beforeEach(fn, ...rest) { __hBefore.push({ fn, site: __hSite(beforeEach), src: __hSrc(fn), probe: __hProbe(rest) }); }
function afterEach() {}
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

/** The harness with this run's private binding names. */
export const harnessFor = (suffix) => TEMPLATE.replace(/\b__h([A-Za-z]\w*)/g, `__h$1_${suffix}`);

/**
 * Build the child module. implNames, when given, wraps a declarations-only
 * implementation so its bindings are const: the suite cannot reassign them.
 * Returns { head, src } (head = everything before the first test-file line).
 */
export function buildChildSource({ impl, tests, suffix, implNames = null }) {
  const n = (s) => s.replace(/\b__h([A-Za-z]\w*)/g, `__h$1_${suffix}`);
  const implCode = String(impl ?? '');
  const implPart = implNames && implNames.length
    ? `const { ${implNames.join(', ')} } = (() => {\n${implCode}\n;return { ${implNames.join(', ')} }; })();`
    : implCode;
  const head = [harnessFor(suffix), n(`__hEmit('${PHASE}', 'impl');`), implPart, n(`;__hEmit('${PHASE}', 'tests');`), ''].join('\n');
  const src = head + [String(tests ?? ''), n(`;__hEmit('${PHASE}', 'settle');`), n('await Promise.all(__hP);'), n(`__hEmit('${RESULTS}', __hJstr(__hR));`), ''].join('\n');
  return { head, src };
}
