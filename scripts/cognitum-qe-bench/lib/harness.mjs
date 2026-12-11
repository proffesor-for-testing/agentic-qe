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
// #1578 — the per-test records get the same treatment: harness-owned null-prototype
// structures, intrinsics captured before any suite code runs, test promises settled
// through the captured then, and a results line encoded by hand from primitives.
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
const __hCst = Error.captureStackTrace, __hApply = Reflect.apply, __hConstruct = Reflect.construct, __hFts = Function.prototype.toString;
const __hJstr = JSON.stringify, __hIsArr = Array.isArray, __hProto = Object.getPrototypeOf, __hOwn = Reflect.ownKeys;
const __hDesc = Object.getOwnPropertyDescriptor, __hOP = Object.prototype, __hAP = Array.prototype, __hIsProxy = __hTypes.isProxy;
const __hIsPromise = __hTypes.isPromise, __hThen = Promise.prototype.then, __hCreate = Object.create;
const __hPromise = Promise, __hPResolve = Promise.resolve, __hDefine = Object.defineProperty, __hHasOwn = Object.prototype.hasOwnProperty;
const __hStr = String, __hNumber = Number, __hErr = Error, __hIncludes = String.prototype.includes;
const __hWsHas = WeakSet.prototype.has, __hWsAdd = WeakSet.prototype.add;
const __hImul = Math.imul, __hAbs = Math.abs, __hPow = Math.pow, __hIsNaN = Number.isNaN, __hIsDate = __hTypes.isDate, __hGetTime = Date.prototype.getTime;
const __hIso = Date.prototype.toISOString, __hNumVal = Number.prototype.valueOf, __hStrVal = String.prototype.valueOf, __hBoolVal = Boolean.prototype.valueOf;
const __hIsNumObj = __hTypes.isNumberObject, __hIsStrObj = __hTypes.isStringObject, __hIsBoolObj = __hTypes.isBooleanObject, __hIsBigObj = __hTypes.isBigIntObject;
// One TAMPER line for a harness primitive that a suite broke (the row becomes an invalid suite).
let __hTampered = false;
const __hTamper = (what) => { if (!__hTampered) { __hTampered = true; __hEmit('${TAMPER}', what); } };
// #1578 — harness state never goes through a suite-reachable hook once suite code runs:
// lists are null-prototype objects with a count (index writes cannot hit an inherited
// setter, no Array.prototype method or iterator is called), every intrinsic is called
// through a copy captured above, and the results line is encoded by hand from
// primitives (JSON.stringify is applied only to string primitives, which have no toJSON).
const __hList = () => { const l = __hCreate(null); l.n = 0; return l; };
const __hAdd = (l, v) => { l[l.n] = v; l.n += 1; };
const __hR = __hList(); let __hBefore = __hList(); let __hPending = 0, __hSettleRes = null;
const __hKind = (e) => { try { return (e && (e.name === 'AssertionError' || e.code === 'ERR_ASSERTION')) ? 'assertion' : 'exception'; } catch { return 'exception'; } };
const __hRng = (s) => () => { s = (s + 0x6D2B79F5) | 0; let t = __hImul(s ^ (s >>> 15), 1 | s); t = (t + __hImul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const __hStore = new __hALS(); const __hTop = __hRng(7);
// AsyncLocalStorage.prototype.run/exit look up this.getStore and this.enterWith as
// ordinary properties, so the harness never calls them: it does run() inline through
// getStore/enterWith captured now. A throw from either is the suite breaking the
// primitive (the instance is unreachable to it), reported as tampering, never as a
// test failure.
const __hALSGet = __hALS.prototype.getStore, __hALSEnter = __hALS.prototype.enterWith;
const __hGet = () => { try { return __hApply(__hALSGet, __hStore, []); } catch { __hTamper('AsyncLocalStorage'); return undefined; } };
function __hWith(store, fn) {
  const prior = __hGet();
  try { __hApply(__hALSEnter, __hStore, [store]); } catch { __hTamper('AsyncLocalStorage'); }
  try { return fn(); } finally { try { __hApply(__hALSEnter, __hStore, [prior]); } catch { __hTamper('AsyncLocalStorage'); } }
}
Math.random = () => { const s = __hGet(); return s ? s.rng() : __hTop(); };
const __hDate = Date, __hNow = 1700000000000;
const __hFixedDate = function Date(...a) { if (!new.target) return new __hDate(__hNow).toString(); return __hConstruct(__hDate, a.length ? a : [__hNow], new.target); };
__hFixedDate.prototype = __hDate.prototype; __hFixedDate.now = () => __hNow; __hFixedDate.parse = __hDate.parse; __hFixedDate.UTC = __hDate.UTC;
globalThis.Date = __hFixedDate;
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(__hProto(f), 'constructor', { value: undefined, writable: false, configurable: false });
// Virtual clock: timers fire one per macrotask in (time, sequence) order, never on wall time.
const __hSetImm = setImmediate; const __hTq = __hList(); let __hVt = 0, __hSeq = 0, __hPumping = false;
const __hPump = () => { if (!__hPumping && __hTq.n) { __hPumping = true; __hSetImm(__hTick); } };
const __hDel = (l, i) => { for (let j = i + 1; j < l.n; j++) l[j - 1] = l[j]; l.n -= 1; l[l.n] = undefined; };
function __hTick() {
  __hPumping = false; if (!__hTq.n) return; let b = 0;
  for (let i = 1; i < __hTq.n; i++) { const a = __hTq[i], c = __hTq[b]; if (a.t < c.t || (a.t === c.t && a.id < c.id)) b = i; }
  const e = __hTq[b]; __hDel(__hTq, b); __hPump(); if (e.t > __hVt) __hVt = e.t;
  return __hWith(e.st, () => __hApply(e.fn, undefined, e.a));
}
globalThis.setTimeout = function setTimeout(fn, ms, ...a) {
  if (typeof fn !== 'function') throw new TypeError('setTimeout callback must be a function');
  const id = ++__hSeq;
  let d = __hNumber(ms); if (!(d >= 1 && d <= 2147483647)) d = 1; // as Node clamps
  const e = __hCreate(null); e.t = __hVt + d; e.id = id; e.fn = fn; e.a = a; e.st = __hGet();
  __hAdd(__hTq, e); __hPump(); return id;
};
globalThis.clearTimeout = function clearTimeout(id) { for (let i = 0; i < __hTq.n; i++) if (__hTq[i].id === id) { __hDel(__hTq, i); return; } };
// Stack traces: only test-file frames keep a position (relative to the test file);
// implementation frames keep only their name; harness and runtime frames are dropped.
let __hRawStack = false; const __hUrl = import.meta.url;
function __hStackText(e, cs) {
  if (__hRawStack) return cs;
  try {
    let head = 'Error';
    try { const n = e && e.name, m = e && e.message; head = (n === undefined ? 'Error' : __hStr(n)) + (m === undefined || m === '' ? '' : ': ' + __hStr(m)); } catch {}
    // Index loop, no iterator: a suite-defined Array.prototype[Symbol.iterator] would
    // otherwise receive the raw call sites (harness function names carry the suffix).
    let out = head;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i], f = c.getFileName(), l = c.getLineNumber(), fn = c.getFunctionName() || '<anonymous>';
      if (f !== __hUrl || l < __IMPL_FIRST__) continue;
      out += '\\n' + (l < __TESTS_FIRST__ ? '    at ' + fn + ' (impl)' : '    at ' + fn + ' (suite.mjs:' + (l - __TESTS_FIRST__ + 1) + ':' + c.getColumnNumber() + ')');
    }
    return out;
  } catch { return 'Error'; }
}
__hDefine(__hStackText, 'name', { value: 'prepareStackTrace' }); __hDefine(__hTick, 'name', { value: 'tick' });
Object.defineProperty(Error, 'prepareStackTrace', { value: __hStackText, writable: false, configurable: false, enumerable: false });
function __hSite(above) {
  // The limit is read and written OUTSIDE the raw window: a suite-defined
  // Error.stackTraceLimit accessor runs suite code, which must never see raw call sites.
  let L, c = null;
  try { L = __hErr.stackTraceLimit; __hErr.stackTraceLimit = 1; } catch {}
  try { __hRawStack = true; const o = __hCreate(null); __hCst(o, above); const s = o.stack; c = __hIsArr(s) ? s[0] : null; }
  catch { c = null; } finally { __hRawStack = false; }
  try { __hErr.stackTraceLimit = L; } catch {}
  try {
    if (!c || c.isEval() || c.getFileName() !== __hUrl) return null;
    return [c.getLineNumber(), c.getColumnNumber()];
  } catch { return null; }
}
// Source text of implementation and harness functions is hidden from the suite.
const __hHidden = new WeakSet(); const __hFreeze = Object.freeze;
const __hToString = { toString() {
  const s = __hApply(__hFts, this, []);
  if (!__hApply(__hWsHas, __hHidden, [this]) && !__hApply(__hIncludes, s, ['__SFX__'])) return s;
  let n = ''; try { const d = __hDesc(this, 'name'); n = d && typeof d.value === 'string' ? d.value : ''; } catch {}
  if (__hApply(__hIncludes, n, ['__SFX__'])) n = '';
  return 'function ' + n + '() { [native code] }';
} }.toString;
Object.defineProperty(Function.prototype, 'toString', { value: __hToString, writable: true, configurable: true, enumerable: false });
function __hSeal(f) {
  if (typeof f !== 'function') return;
  __hApply(__hWsAdd, __hHidden, [f]);
  for (const o of [f, f.prototype]) {
    if (!o || (typeof o !== 'object' && typeof o !== 'function')) continue;
    for (const k of __hOwn(o)) { const d = __hDesc(o, k); for (const v of [d.value, d.get, d.set]) if (typeof v === 'function') __hApply(__hWsAdd, __hHidden, [v]); }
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
  if (t === 'number') return v === 0 && 1 / v < 0 ? 'n:-0' : 'n:' + v;
  if (t === 'string') return 's:' + __hJstr(v);
  if (t === 'boolean' || t === 'bigint') return t[0] + ':' + v;
  if (t === 'undefined') return 'u';
  if (t !== 'object' || __hIsProxy(v)) return null;
  const pr = __hProto(v), keys = __hOwn(v);
  // hasOwnProperty, not "in": an inherited Object.prototype.value must not turn an accessor into data.
  const val = (k) => { const ds = __hDesc(v, k); return ds && ds.enumerable && __hApply(__hHasOwn, ds, ['value']) ? __hRepr(ds.value, d + 1) : null; };
  let out = '';
  if (__hIsArr(v)) {
    if (pr !== __hAP || keys.length !== v.length + 1) return null;
    for (let i = 0; i < v.length; i++) { const p = val('' + i); if (p === null) return null; out += (i ? ',' : '') + p; }
    return '[' + out + ']';
  }
  if (pr !== __hOP && pr !== null) return null;
  // Keys sorted by insertion into a harness-owned list (string < is code-unit order, as sort()).
  const ks = __hList();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]; if (typeof k !== 'string') return null;
    let j = ks.n; __hAdd(ks, k); while (j > 0 && ks[j - 1] > k) { ks[j] = ks[j - 1]; j -= 1; } ks[j] = k;
  }
  for (let i = 0; i < ks.n; i++) { const p = val(ks[i]); if (p === null) return null; out += (i ? ',' : '') + __hJstr(ks[i]) + ':' + p; }
  return (pr === null ? 'N{' : '{') + out + '}';
}
const __hBrand = Symbol('probe');
function __aqeProbe(fn) { return { [__hBrand]: fn }; }
const __hProbe = (rest) => { const p = rest.length ? rest[rest.length - 1] : null; return p && typeof p === 'object' && typeof p[__hBrand] === 'function' ? p[__hBrand] : null; };
const __hSnap = (p) => { if (!p) return ''; try { const r = __hRepr(p(), 0); return r === null ? false : r; } catch { return false; } };
// A record is a null-prototype object reachable only from harness bindings; its
// outcome is written by harness code alone and encoded by __hResultsLine.
function __hRun(name, fn, via, site, src, args, probe) {
  const rec = __hCreate(null);
  rec.name = __hStr(name); rec.outcome = 'pending'; rec.via = via; rec.site = site; rec.src = src; rec.args = args;
  rec.data = __hSnap(probe); rec.async = false;
  const hooks = __hList();
  for (let i = 0; i < __hBefore.n; i++) { const h = __hBefore[i], e = __hCreate(null); e.site = h.site; e.src = h.src; e.data = __hSnap(h.probe); __hAdd(hooks, e); }
  rec.hooks = hooks;
  __hAdd(__hR, rec);
  let r;
  try { r = __hWith({ rng: __hRng(7) }, () => { __hApply(__hRxExec, __hRxEmpty, ['']); for (let i = 0; i < __hBefore.n; i++) __hRunHook(__hBefore[i]); return fn(); }); }
  catch (e) { rec.outcome = __hKind(e); return; }
  // A native promise is settled through the captured then, whatever Promise.prototype.then
  // now is (a suite could replace it, or make it a non-function so the test looked sync).
  let native = false; try { native = __hIsPromise(r); } catch {}
  if (native) return __hAwait(rec, r);
  if (r !== null && (typeof r === 'object' || typeof r === 'function')) {
    let then; try { then = r.then; } catch (e) { rec.outcome = __hKind(e); return; }
    if (typeof then === 'function') { let p; try { p = __hApply(__hPResolve, __hPromise, [r]); } catch (e) { rec.outcome = __hKind(e); return; } return __hAwait(rec, p); }
  }
  rec.outcome = 'pass';
}
// Settlement uses the captured Promise and then only. The final await is on a harness
// promise with an own constructor, so await never looks up Promise.prototype.
function __hSettled() { __hPending -= 1; if (__hPending === 0 && __hSettleRes !== null) { const f = __hSettleRes; __hSettleRes = null; f(); } }
function __hAwait(rec, p) {
  rec.async = true; __hPending += 1;
  try { __hApply(__hThen, p, [() => { rec.outcome = 'pass'; __hSettled(); }, (e) => { rec.outcome = __hKind(e); __hSettled(); }]); }
  catch { __hTamper('Promise species'); __hSettled(); }
}
function __hSettle() {
  const p = new __hPromise((res) => { if (__hPending === 0) res(); else __hSettleRes = res; });
  __hDefine(p, 'constructor', { value: __hPromise });
  return p;
}
function test(n, fn, ...rest) { __hRun(n, fn, 't', __hSite(test), __hSrc(fn), false, __hProbe(rest)); }
function it(n, fn, ...rest) { __hRun(n, fn, 't', __hSite(it), __hSrc(fn), false, __hProbe(rest)); }
// Minimal test.each/it.each: array rows are spread, other rows passed as one argument.
// The name format (%s %d %i %f %j %o %p take the next argument, %# the row index,
// %% a percent sign) is expanded by hand, not through String/RegExp prototype methods.
const __hFmt = (n, a, k) => {
  const s = __hStr(n); let out = '', i = 0;
  for (let j = 0; j < s.length; j++) {
    const c = s[j], m = j + 1 < s.length ? s[j + 1] : '';
    if (c === '%' && m === '%') { out += '%'; j += 1; }
    else if (c === '%' && m === '#') { out += __hStr(k); j += 1; }
    else if (c === '%' && (m === 's' || m === 'd' || m === 'i' || m === 'f' || m === 'j' || m === 'o' || m === 'p')) { out += i < a.length ? __hStr(a[i++]) : c + m; j += 1; }
    else out += c;
  }
  return out;
};
function __hEach(table) {
  const rows = __hList();
  if (__hIsArr(table)) for (let i = 0, L = table.length; i < L; i++) __hAdd(rows, table[i]);
  const reg = function (n, fn, ...rest) {
    const site = __hSite(reg), src = __hSrc(fn), probe = __hProbe(rest);
    for (let k = 0; k < rows.n; k++) { const row = rows[k]; const a = __hIsArr(row) ? row : [row]; const args = __hRepr(a, 0);
      __hRun(__hFmt(n, a, k), () => __hApply(fn, undefined, a), 'e', site, src, args === null ? false : args, probe); }
  };
  __hDefine(reg, 'name', { value: 'each' });
  return reg;
}
// Harness functions a suite can reach carry plain names: a suffixed name is the key to
// every harness binding.
__hDefine(__hEach, 'name', { value: 'each' });
test.each = __hEach; it.each = __hEach;
function describe(_n, fn) { const s = __hBefore.n; try { fn(); } finally { __hBefore.n = s; } }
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
// #1578 — the results line, encoded by hand like the lifecycle line. Every value is a
// harness literal, a number, a boolean or a string primitive (JSON.stringify on a string
// primitive never consults toJSON); lists are walked by index over harness-owned objects.
const __hQ = (v) => (typeof v === 'string' ? __hJstr(v) : v === false ? 'false' : 'null');
const __hSiteEnc = (s) => (s ? '[' + __hNum(s[0]) + ',' + __hNum(s[1]) + ']' : 'null');
function __hRecEnc(r) {
  let s = '{"name":' + __hQ(r.name) + ',"outcome":' + __hQ(r.outcome) + ',"via":' + __hQ(r.via) + ',"site":' + __hSiteEnc(r.site) + ',"src":' + __hQ(r.src);
  if (r.via === 'e') s += ',"args":' + __hQ(r.args);
  s += ',"data":' + __hQ(r.data) + ',"async":' + (r.async === true ? 'true' : 'false') + ',"hooks":[';
  const h = r.hooks;
  for (let i = 0; i < h.n; i++) { const e = h[i]; s += (i ? ',' : '') + '{"site":' + __hSiteEnc(e.site) + ',"src":' + __hQ(e.src) + ',"data":' + __hQ(e.data) + '}'; }
  return s + ']}';
}
const __hResultsLine = () => { let s = '['; for (let i = 0; i < __hR.n; i++) s += (i ? ',' : '') + __hRecEnc(__hR[i]); return s + ']'; };
function beforeEach(fn, ...rest) { const h = __hCreate(null); h.fn = fn; h.site = __hSite(beforeEach); h.src = __hSrc(fn); h.probe = __hProbe(rest); __hAdd(__hBefore, h); }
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
// #1578 review — toEqual/deepEqual compare a harness-built canonical text with the
// semantics JSON.stringify had (own enumerable string keys in own-key order, undefined,
// functions and symbols omitted in objects and null in arrays, non-finite numbers as
// null, Dates as ISO text, boxed primitives unwrapped, cycles and BigInts throw) but
// read no suite-overridable hook: no toJSON, no getter, no prototype method. A Proxy
// or an own accessor cannot be read without running suite code, so it fails closed.
function __hCanon(v, st) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return __hJstr(v);
  if (t === 'number') return v === v && v !== Infinity && v !== -Infinity ? '' + v : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (t !== 'object') return undefined;
  if (__hIsProxy(v)) throw new TypeError('toEqual cannot compare a Proxy');
  if (__hIsDate(v)) { const tv = __hApply(__hGetTime, v, []); return tv === tv ? __hJstr(__hApply(__hIso, v, [])) : 'null'; }
  if (__hIsNumObj(v)) return __hCanon(__hApply(__hNumVal, v, []), st);
  if (__hIsStrObj(v)) return __hJstr(__hApply(__hStrVal, v, []));
  if (__hIsBoolObj(v)) return __hApply(__hBoolVal, v, []) ? 'true' : 'false';
  if (__hIsBigObj(v)) throw new TypeError('Do not know how to serialize a BigInt');
  for (let i = 0; i < st.n; i++) if (st[i] === v) throw new TypeError('Converting circular structure to JSON');
  __hAdd(st, v);
  // Own enumerable data properties only; a non-enumerable one is skipped (as by JSON).
  const own = (k) => { const d = __hDesc(v, k); if (!d || !d.enumerable) return undefined; if (!__hApply(__hHasOwn, d, ['value'])) throw new TypeError('toEqual cannot compare an accessor property'); return d; };
  let out = '';
  if (__hIsArr(v)) {
    for (let i = 0; i < v.length; i++) { const d = own('' + i); const c = d ? __hCanon(d.value, st) : undefined; out += (i ? ',' : '') + (c === undefined ? 'null' : c); }
    out = '[' + out + ']';
  } else {
    const keys = __hOwn(v); let k1 = 0;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]; if (typeof k !== 'string') continue;
      const d = own(k); if (!d) continue;
      const c = __hCanon(d.value, st); if (c === undefined) continue;
      out += (k1++ ? ',' : '') + __hJstr(k) + ':' + c;
    }
    out = '{' + out + '}';
  }
  st.n -= 1; st[st.n] = undefined;
  return out;
}
const __hEq = (a, b) => __hCanon(a, __hList()) === __hCanon(b, __hList());
function expect(actual) { return {
  toBe(e) { if (actual !== e) __hFail('expected ' + e + ' got ' + actual); },
  toEqual(e) { if (!__hEq(actual, e)) __hFail('toEqual'); },
  toStrictEqual(e) { if (!__hEq(actual, e)) __hFail('toStrictEqual'); },
  toThrow() { let t = false; try { actual(); } catch { t = true; } if (!t) __hFail('expected throw'); },
  toBeTruthy() { if (!actual) __hFail('expected truthy'); },
  toBeFalsy() { if (actual) __hFail('expected falsy'); },
  toBeCloseTo(e, d = 2) { if (!(__hAbs(actual - e) < __hPow(10, -d) / 2)) __hFail('toBeCloseTo'); },
  toBeNaN() { if (!__hIsNaN(actual)) __hFail('toBeNaN'); },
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
  const src = head + [String(tests ?? ''), n(`;__hEmit('${PHASE}', 'settle');`), n('await __hSettle();'), n(`if (!__hIoIntact()) __hEmit('${TAMPER}', 'fs.writeSync');`), n(`__hEmit('${LIFECYCLE}', __hLifeLine());`), n(`__hEmit('${RESULTS}', __hResultsLine());`), ''].join('\n');
  return { head, src };
}
