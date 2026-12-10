// identity.mjs — stable test-case identity for the generated-suite grader (#1529).
//
// A mutant earns a kill only from THE SAME test case that passed on the
// reference. Name and ordinal cannot establish that: a suite may register a
// different callback under the same name depending on the implementation's
// behaviour, and closures with identical source may capture different data.
//
// A registration's identity is its provenance (lib/harness.mjs): the registering
// call in the test file, the callback source, the test.each row, a snapshot of
// the outside variables the callback reads, and the active beforeEach hooks
// (with their own snapshots). Static analysis decides which reads are allowed:
//   * static: the implementation's own bindings (loaded as frozen consts; a
//     property may only be read as a method call), harness names, standard
//     builtins, primitive constants, and helpers whose own reads are static and
//     that are never written, aliased or passed around (only called, or used for a
//     method call) — function declarations, function-literal / alias constants,
//     and method-only classes without `extends` whose `this` is only an instance;
//   * snapshotted: any other outside variable (const, let, var, parameter,
//     destructured binding). The grader inserts a branded __aqeProbe(() => [...])
//     argument after the last argument of the registering call (same scope) and
//     the harness records a strict repr of the values before any hook runs. A
//     value that is not plain data (function, class instance, proxy...) makes the
//     case unidentifiable, as does an async test that reads snapshotted data;
//   * never allowed: `this`, `super`, `arguments`, `new.target` that the callback
//     does not bind itself, `import()`, `import.meta`, `.constructor`, the RegExp
//     legacy statics (`RegExp.$1`...), and any other global.
// A suite that mentions a harness-reserved name (`__aqe*`, `__h<Upper>*`), `eval`
// or `Function` anywhere is not analysable at all. The probe binding has a fresh
// random name per analysis, so a suite cannot shadow or call it.
// The identity must also be unique in the run. Anything else is reported with a
// typed issue and earns no kill credit. Analysis failures (parser errors, an AST
// deeper than MAX_AST_DEPTH, any exception) fail closed: nothing is identifiable.
//
// Assumption: the implementation keeps no module-level state. analyzeSuite only
// accepts declarations-only implementations (functions and classes), which
// lib/execute.mjs loads as const bindings the suite cannot reassign.
import ts from 'typescript';
import { randomBytes } from 'node:crypto';

export const IDENTITY_ISSUE = Object.freeze({
  analysisUnavailable: 'static_analysis_unavailable',
  noSite: 'no_site',                     // not registered by a direct call in the test file
  noStaticCall: 'no_static_call',        // site is not a test/it/each/beforeEach call
  notInline: 'callback_not_inline',      // callback is not a function literal at the call
  sourceMismatch: 'source_mismatch',     // runtime callback is not the literal at the site
  captures: 'captures_external_data',    // reads something that can be neither proven static nor snapshotted
  argsNotCapturable: 'args_not_capturable',
  dataNotCapturable: 'data_not_capturable',
  asyncSharedData: 'async_shared_data',
  hookUnstable: 'hook_unstable',
  duplicate: 'duplicate_identity',
  nondeterministic: 'nondeterministic',  // outcome or identity differed between two reference runs
});

export const MAX_AST_DEPTH = 256;
export const PROBE = '__aqeProbe';

const HARNESS_NAMES = ['expect', 'assert', 'test', 'it', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'AssertionError'];
// Standard builtins only. globalThis, global, process, require, eval, Function and
// arguments are deliberately absent.
const BUILTINS = ['undefined', 'NaN', 'Infinity', 'Math', 'JSON', 'Number', 'String', 'Boolean',
  'Array', 'Object', 'Symbol', 'BigInt', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'EvalError', 'URIError', 'AggregateError', 'Promise', 'Set', 'Map', 'WeakMap', 'WeakSet', 'Date', 'RegExp',
  'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI',
  'decodeURI', 'Reflect', 'Proxy', 'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
  'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
  'BigUint64Array', 'structuredClone', 'Intl', 'console', 'setTimeout', 'clearTimeout', 'queueMicrotask'];

const FILE = 'suite.mjs';

function program(text) {
  const sf = ts.createSourceFile(FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const host = {
    getSourceFile: (f) => (f === FILE ? sf : undefined), getDefaultLibFileName: () => 'lib.d.ts', writeFile() {},
    getCurrentDirectory: () => '/', getCanonicalFileName: (f) => f, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', fileExists: (f) => f === FILE, readFile: () => undefined,
  };
  const options = { noLib: true, allowJs: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext, moduleDetection: ts.ModuleDetectionKind.Force };
  const p = ts.createProgram({ rootNames: [FILE], options, host });
  return { sf, checker: p.getTypeChecker(), syntaxErrors: p.getSyntacticDiagnostics(sf).length };
}

// Iterative traversal: a deep AST must not overflow the grader's stack.
function walk(root, fn) {
  const stack = [root];
  while (stack.length) { const n = stack.pop(); fn(n); ts.forEachChild(n, (c) => { stack.push(c); }); }
}
function astDepth(root) {
  let max = 0;
  const stack = [[root, 1]];
  while (stack.length) {
    const [n, d] = stack.pop();
    if (d > max) max = d;
    if (max > MAX_AST_DEPTH) return max;
    ts.forEachChild(n, (c) => { stack.push([c, d + 1]); });
  }
  return max;
}

/** Top-level names of an implementation, and whether it is only function/class declarations. */
export function implShape(implCode) {
  const sf = ts.createSourceFile('impl.mjs', String(implCode ?? ''), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = [];
  let declarationsOnly = (sf.parseDiagnostics?.length ?? 0) === 0;
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name && !st.modifiers?.length) names.push(st.name.text);
    else if (!ts.isEmptyStatement(st)) declarationsOnly = false;
  }
  return { names: [...new Set(names)], declarationsOnly };
}

const isFnLiteral = (n) => !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
const skipParens = (n) => { while (n && ts.isParenthesizedExpression(n)) n = n.expression; return n; };
const within = (d, f) => d.getStart() >= f.getStart() && d.end <= f.end;

function isPrimitiveLiteral(n) {
  n = skipParens(n);
  if (!n) return false;
  if (ts.isNumericLiteral(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isBigIntLiteral(n)) return true;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(n.kind)) return true;
  return ts.isPrefixUnaryExpression(n) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(n.operator) && (ts.isNumericLiteral(n.operand) || ts.isBigIntLiteral(n.operand));
}

// Identifiers that name a property, label or meta property rather than a binding.
function isReference(id) {
  const p = id.parent;
  if (!p) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isMetaProperty(p)) && p.name === id) return false;
  if (ts.isBindingElement(p) && p.propertyName === id) return false;
  if ((ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === id) return false;
  return true;
}
// `x = ...` only writes x; it is not a read of outside data.
const isPureWrite = (id) => ts.isBinaryExpression(id.parent) && id.parent.left === id && id.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;

const RESERVED = /^#?__(aqe|h[A-Z])/;
const isCall = (p, e) => (ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === e;
// `f(...)`, `new F(...)` or a method call `F.m(...)`: the binding itself is not read as a value.
function isCalleeUse(id) {
  const p = id.parent;
  return isCall(p, id) || (ts.isPropertyAccessExpression(p) && p.expression === id && isCall(p.parent, p));
}
const memberOf = (id) => (ts.isPropertyAccessExpression(id.parent) || ts.isElementAccessExpression(id.parent)) && id.parent.expression === id;
const isStatic = (m) => !!m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
// A class's `this` may only be an instance (never the class itself through a
// static member), and only as `this.name`, so a helper class keeps no shared state.
function instanceThisOnly(cls) {
  let ok = true;
  walk(cls, (n) => {
    if (!ok || n.kind !== ts.SyntaxKind.ThisKeyword) return;
    if (!(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)) { ok = false; return; }
    let p = n.parent;
    while (p && !binds(p, 'this')) p = p.parent;
    if (!p || (p.parent === cls && isStatic(p))) ok = false;
  });
  return ok;
}

// Does `p` give `this` / `arguments` / `super` / `new.target` its own binding?
function binds(p, what) {
  const fn = ts.isFunctionLike(p) && !ts.isArrowFunction(p);
  if (what === 'arguments') return fn;
  if (what === 'super') return ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)
    || ts.isConstructorDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isClassStaticBlockDeclaration(p);
  return fn || ts.isPropertyDeclaration(p) || ts.isClassStaticBlockDeclaration(p);
}
function boundWithin(node, fnNode, what) {
  for (let p = node.parent; p; p = p.parent) { if (binds(p, what)) return true; if (p === fnNode) return false; }
  return false;
}

/**
 * Statically analyse a generated suite once. Never throws: any failure returns
 * { ok: false, reason }. On success returns the registration calls and the
 * INSTRUMENTED suite text (probe arguments inserted) that must be executed.
 */
export function analyzeSuite(code, implCode) {
  try { return analyzeUnsafe(String(code ?? ''), implCode); }
  catch (e) { return { ok: false, reason: `static analysis failed: ${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 80)}` }; }
}

function analyzeUnsafe(text, implCode) {
  const shape = implShape(implCode);
  if (!shape.declarationsOnly) return { ok: false, reason: 'implementation is not declarations-only (it may keep module-level state)' };
  const { sf, checker, syntaxErrors } = program(text);
  if (syntaxErrors) return { ok: false, reason: `${syntaxErrors} syntax error(s) in the static view of the suite` };
  if (astDepth(sf) > MAX_AST_DEPTH) return { ok: false, reason: `suite AST is deeper than ${MAX_AST_DEPTH}` };
  const allowedGlobals = new Set([...HARNESS_NAMES, ...BUILTINS, ...shape.names]);
  const symOf = (id) => (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id));

  // Suite-level rejections, and how each binding is used (value uses vs calls).
  let rejected = null;
  const valueUsed = new Set();
  walk(sf, (n) => {
    if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) && RESERVED.test(n.text)) rejected ??= `suite uses harness-reserved name ${n.text}`;
    if (!ts.isIdentifier(n) || !isReference(n)) return;
    const sym = symOf(n);
    if (!sym?.declarations?.length) { if (n.text === 'eval' || n.text === 'Function') rejected ??= `suite uses ${n.text}`; return; }
    if (sym.declarations.some((d) => d.name === n) || isCalleeUse(n) || isPureWrite(n)) return;
    valueUsed.add(sym);
  });
  if (rejected) return { ok: false, reason: rejected };

  // Bindings written or mutated (x = …, x.y = …, delete x.y, x++) anywhere in the suite.
  const written = new Set();
  let implWrite = null;
  const markWritten = (t) => {
    t = skipParens(t);
    while (t && (ts.isPropertyAccessExpression(t) || ts.isElementAccessExpression(t))) t = skipParens(t.expression);
    if (!t) return;
    if (ts.isIdentifier(t)) { const s = symOf(t); if (s?.declarations?.length) written.add(s); else if (shape.names.includes(t.text)) implWrite = t.text; }
    else if (ts.isArrayLiteralExpression(t) || ts.isObjectLiteralExpression(t)) walk(t, (n) => { if (ts.isIdentifier(n) && isReference(n)) markWritten(n); });
  };
  walk(sf, (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) markWritten(n.left);
    else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator)) markWritten(n.operand);
    else if (ts.isDeleteExpression(n)) markWritten(n.expression);
    else if ((ts.isForInStatement(n) || ts.isForOfStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) markWritten(n.initializer);
  });
  if (implWrite) return { ok: false, reason: `suite writes implementation binding ${implWrite}` };

  const memo = new Map();
  const inProgress = new Set();
  // { hard, soft }: hard = reads that can be neither proven static nor snapshotted;
  // soft = outside variables to snapshot. Mutual recursion between helpers is hard.
  function captures(fnNode) {
    if (memo.has(fnNode)) return memo.get(fnNode);
    if (inProgress.has(fnNode)) return { hard: new Set(['<recursive helper>']), soft: new Set() };
    inProgress.add(fnNode);
    const hard = new Set(), soft = new Set();
    walk(fnNode, (n) => {
      if (n.kind === ts.SyntaxKind.ThisKeyword) { if (!boundWithin(n, fnNode, 'this')) hard.add('this'); return; }
      if (n.kind === ts.SyntaxKind.SuperKeyword) { if (!boundWithin(n, fnNode, 'super')) hard.add('super'); return; }
      if (ts.isMetaProperty(n)) { if (n.keywordToken === ts.SyntaxKind.ImportKeyword || !boundWithin(n, fnNode, 'this')) hard.add(n.getText()); return; }
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) { hard.add('import()'); return; }
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'constructor') { hard.add('.constructor'); return; }
      if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'constructor') { hard.add('.constructor'); return; }
      if (!ts.isIdentifier(n) || !isReference(n) || isPureWrite(n)) return;
      const sym = symOf(n);
      const decls = sym?.declarations || [];
      if (!decls.length) {
        if (n.text === 'arguments' ? !boundWithin(n, fnNode, 'arguments') : !allowedGlobals.has(n.text)) hard.add(n.text);
        else if (n.text === 'RegExp' && memberOf(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === 'prototype')) hard.add('RegExp statics');
        else if (shape.names.includes(n.text) && memberOf(n) && !isCalleeUse(n)) hard.add(`${n.text} property`);
        return;
      }
      if (decls.every((d) => within(d, fnNode))) return;
      if (staticHelper(sym)) return;
      if (decls.every((d) => ts.isVariableDeclaration(d) || ts.isBindingElement(d) || ts.isParameter(d))) soft.add(n.text);
      else hard.add(n.text);
    });
    inProgress.delete(fnNode);
    const out = { hard, soft };
    memo.set(fnNode, out);
    return out;
  }
  const empty = (c) => c.hard.size === 0 && c.soft.size === 0;
  const aliasing = new Set();
  // A binding outside the callback whose value is fixed by the suite text.
  function staticHelper(sym) {
    if (written.has(sym) || sym.declarations.length !== 1) return false;
    const d = sym.declarations[0];
    if (ts.isVariableDeclaration(d) && d.initializer && isPrimitiveLiteral(d.initializer)) return ts.isIdentifier(d.name);
    // A helper read as a value (aliased, passed, property read) could be mutated through it.
    if (valueUsed.has(sym)) return false;
    if (ts.isFunctionDeclaration(d) && d.body) return empty(captures(d));
    if (ts.isClassDeclaration(d)) {
      const methodsOnly = d.members.every((m) => (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)
        || ts.isConstructorDeclaration(m)) && m.body && !(m.name && ts.isComputedPropertyName(m.name)));
      return !d.heritageClauses?.length && methodsOnly && instanceThisOnly(d) && empty(captures(d));
    }
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer) return false;
    const init = skipParens(d.initializer);
    if (isFnLiteral(init)) return empty(captures(init));
    if (ts.isIdentifier(init) && !aliasing.has(sym)) {
      aliasing.add(sym);
      try {
        const s2 = symOf(init);
        if (!s2?.declarations?.length) return allowedGlobals.has(init.text);
        return s2 !== sym && staticHelper(s2);
      } finally { aliasing.delete(sym); }
    }
    return false;
  }

  const probeName = `${PROBE}_${randomBytes(6).toString('hex')}`;
  const calls = [];
  const insertions = [];
  walk(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    const c = n.expression;
    let kind = null, cb;
    if (ts.isIdentifier(c) && (c.text === 'test' || c.text === 'it')) { kind = 't'; cb = n.arguments[1]; }
    else if (ts.isIdentifier(c) && c.text === 'beforeEach') { kind = 'h'; cb = n.arguments[0]; }
    else if (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === 'each'
      && ts.isIdentifier(c.expression.expression) && ['test', 'it'].includes(c.expression.expression.text)) { kind = 'e'; cb = n.arguments[1]; }
    if (!kind) return;
    cb = skipParens(cb);
    const inline = isFnLiteral(cb);
    const cap = inline ? captures(cb) : { hard: new Set(), soft: new Set() };
    const vars = [...cap.soft].sort();
    calls.push({ kind, start: n.getStart(), end: n.end, inline, src: inline ? cb.getText(sf) : null, hard: [...cap.hard].sort(), vars });
    if (inline && vars.length && !cap.hard.size) {
      const last = n.arguments[n.arguments.length - 1];
      insertions.push({ pos: last.end, text: `, ${probeName}(() => [${vars.join(', ')}])` });
    }
  });
  insertions.sort((a, b) => a.pos - b.pos);
  let instrumented = '', at = 0;
  for (const ins of insertions) { instrumented += text.slice(at, ins.pos) + ins.text; at = ins.pos; }
  instrumented += text.slice(at);
  return {
    ok: true, calls, instrumented, probeName, lineStarts: ts.computeLineStarts(instrumented),
    insertions: insertions.map((i) => ({ pos: i.pos, len: i.text.length })),
  };
}

// Innermost registration call containing a [line, column] site of the INSTRUMENTED text.
function callAt(analysis, site) {
  if (!Array.isArray(site)) return null;
  const ls = analysis.lineStarts;
  if (site[0] < 1 || site[0] > ls.length) return null;
  let off = ls[site[0] - 1] + site[1] - 1, shift = 0;
  for (const ins of analysis.insertions) {
    const s = ins.pos + shift;
    if (off >= s + ins.len) shift += ins.len;
    else if (off >= s) return null; // inside an inserted probe
    else break;
  }
  off -= shift;
  let best = null;
  for (const c of analysis.calls) if (c.start <= off && off < c.end && (!best || c.end - c.start < best.end - best.start)) best = c;
  return best;
}

function checkCallback(analysis, via, site, src) {
  if (!Array.isArray(site)) return { issue: IDENTITY_ISSUE.noSite };
  const call = callAt(analysis, site);
  if (!call || call.kind !== via) return { issue: IDENTITY_ISSUE.noStaticCall };
  if (!call.inline) return { issue: IDENTITY_ISSUE.notInline };
  if (call.src !== src) return { issue: IDENTITY_ISSUE.sourceMismatch };
  if (call.hard.length) return { issue: IDENTITY_ISSUE.captures, captures: call.hard };
  return { call };
}
const snapOk = (call, data) => !call.vars.length || (typeof data === 'string' && data !== '');

function identifyOne(r, analysis) {
  if (!analysis?.ok) return { issue: IDENTITY_ISSUE.analysisUnavailable };
  const { call, issue, captures } = checkCallback(analysis, r.via, r.site, r.src);
  if (issue) return { issue, captures };
  if (r.via === 'e' && typeof r.args !== 'string') return { issue: IDENTITY_ISSUE.argsNotCapturable };
  if (!snapOk(call, r.data)) return { issue: IDENTITY_ISSUE.dataNotCapturable };
  if (call.vars.length && r.async) return { issue: IDENTITY_ISSUE.asyncSharedData };
  const hooks = [];
  for (const h of Array.isArray(r.hooks) ? r.hooks : []) {
    const hc = checkCallback(analysis, 'h', h?.site, h?.src);
    if (hc.issue || !snapOk(hc.call, h.data)) return { issue: IDENTITY_ISSUE.hookUnstable };
    hooks.push([hc.call.start, hc.call.vars.length ? h.data : null]);
  }
  return { key: JSON.stringify([r.via, call.start, r.name, r.via === 'e' ? r.args : null, call.vars.length ? [call.vars, r.data] : null, hooks]) };
}

/**
 * Identify each registration of one run. Returns, per result (same order):
 * { key, stable, issue, captures?, dupKey? } — key is null when unstable.
 */
export function identify(results, analysis) {
  const ids = results.map((r) => {
    let id;
    try { id = identifyOne(r, analysis); } catch { id = { issue: IDENTITY_ISSUE.analysisUnavailable }; }
    return id.key ? { key: id.key, stable: true, issue: null } : { key: null, stable: false, issue: id.issue, captures: id.captures };
  });
  const seen = new Map();
  for (const id of ids) if (id.key) seen.set(id.key, (seen.get(id.key) || 0) + 1);
  return ids.map((id) => (id.key && seen.get(id.key) > 1 ? { key: null, stable: false, issue: IDENTITY_ISSUE.duplicate, dupKey: id.key } : id));
}
