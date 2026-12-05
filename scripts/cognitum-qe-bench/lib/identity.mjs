// identity.mjs — stable test-case identity for the generated-suite grader (#1529).
//
// A mutant earns a kill only from a test case that is THE SAME case that passed
// on the reference. Name and ordinal cannot establish that: a suite may register
// a different callback under the same name depending on the implementation's
// behaviour, and two closures with identical source may capture different data.
//
// A registration's identity is its provenance (lib/execute.mjs): the registering
// call site in the test file, the callback source, the test.each row, the active
// beforeEach hooks, and the display name. That identity is STABLE only when static
// analysis of the suite shows the provenance determines the case completely:
//   * the site maps to a test/it/test.each/beforeEach call in the test file;
//   * the callback is a function literal written at that call, and its runtime
//     source equals that literal;
//   * the callback (and every hook) reads no data from outside itself except
//     the implementation's own bindings, harness globals, standard builtins,
//     never-reassigned helper functions that obey the same rule, and
//     never-reassigned primitive literal constants;
//   * a test.each row is capturable as a type-tagged repr;
//   * the identity occurs exactly once in the run.
// Anything else is reported with a typed issue and earns no kill credit.
//
// Assumption: the implementation under test keeps no module-level state that
// top-level suite code can change (all test-generation fixtures are pure
// functions; tests/unit/scripts/cognitum-qe-bench/test-identity.test.ts checks it).
import ts from 'typescript';

export const IDENTITY_ISSUE = Object.freeze({
  analysisUnavailable: 'static_analysis_unavailable',
  noSite: 'no_site',                     // not registered by a direct call in the test file
  noStaticCall: 'no_static_call',        // site is not a test/it/each/beforeEach call
  notInline: 'callback_not_inline',      // callback is not a function literal at the call
  sourceMismatch: 'source_mismatch',     // runtime callback is not the literal at the site
  captures: 'captures_external_data',    // callback reads data from outside itself
  argsNotCapturable: 'args_not_capturable',
  hookUnstable: 'hook_unstable',
  duplicate: 'duplicate_identity',
});

const HARNESS_NAMES = ['expect', 'assert', 'test', 'it', 'describe', 'beforeEach', 'afterEach', 'AssertionError'];
// Standard builtins only. globalThis, global, process and require are deliberately
// absent: a callback reading them can reach data the suite stored at load time.
const BUILTINS = ['undefined', 'NaN', 'Infinity', 'arguments', 'Math', 'JSON', 'Number', 'String', 'Boolean',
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

/** Top-level binding names declared by an implementation (they may be read by tests). */
export function implBindings(implCode) {
  const sf = ts.createSourceFile('impl.mjs', String(implCode ?? ''), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = [];
  const bind = (n) => { if (ts.isIdentifier(n)) names.push(n.text); else if (n.elements) for (const e of n.elements) if (!ts.isOmittedExpression(e)) bind(e.name); };
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.push(st.name.text);
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bind(d.name);
  }
  return names;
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

function walk(node, fn) { fn(node); ts.forEachChild(node, (c) => walk(c, fn)); }

/**
 * Statically analyse a generated suite once. Returns the registration calls with
 * their callback stability, ready for identify().
 */
export function analyzeSuite(code, implCode) {
  const text = String(code ?? '');
  let prog;
  try { prog = program(text); } catch (e) { return { ok: false, reason: `parser failed: ${e?.message || e}` }; }
  const { sf, checker, syntaxErrors } = prog;
  if (syntaxErrors) return { ok: false, reason: `${syntaxErrors} syntax error(s) in the static view of the suite` };
  const allowedGlobals = new Set([...HARNESS_NAMES, ...BUILTINS, ...implBindings(implCode)]);
  const symOf = (id) => (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id));

  // Bindings written anywhere in the suite (a reassigned helper is not static).
  const written = new Set();
  const markWritten = (t) => {
    t = skipParens(t);
    if (!t) return;
    if (ts.isIdentifier(t)) { const s = symOf(t); if (s) written.add(s); }
    else if (ts.isArrayLiteralExpression(t) || ts.isObjectLiteralExpression(t)) walk(t, (n) => { if (ts.isIdentifier(n) && isReference(n)) markWritten(n); });
  };
  walk(sf, (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) markWritten(n.left);
    else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator)) markWritten(n.operand);
    else if ((ts.isForInStatement(n) || ts.isForOfStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) markWritten(n.initializer);
  });

  const memo = new Map();
  const inProgress = new Set();
  // Names a function literal reads from outside itself that are not allowed.
  // Mutual recursion between helpers is not followed: it counts as a capture.
  function captures(fnNode) {
    if (memo.has(fnNode)) return memo.get(fnNode);
    if (inProgress.has(fnNode)) return new Set(['<recursive helper>']);
    inProgress.add(fnNode);
    const out = new Set();
    walk(fnNode, (n) => {
      if (!ts.isIdentifier(n) || !isReference(n)) return;
      const sym = symOf(n);
      const decls = sym?.declarations || [];
      if (!decls.length) { if (!allowedGlobals.has(n.text)) out.add(n.text); return; }
      if (decls.every((d) => within(d, fnNode))) return;
      if (!staticHelper(sym)) out.add(n.text);
    });
    inProgress.delete(fnNode);
    memo.set(fnNode, out);
    return out;
  }
  // A binding outside the callback whose value is fixed by the suite text.
  function staticHelper(sym) {
    if (written.has(sym) || sym.declarations.length !== 1) return false;
    const d = sym.declarations[0];
    if (ts.isFunctionDeclaration(d) && d.body) return captures(d).size === 0;
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer) return false;
    const init = skipParens(d.initializer);
    if (isFnLiteral(init)) return captures(init).size === 0;
    return isPrimitiveLiteral(init);
  }

  const calls = [];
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
    calls.push({ kind, start: n.getStart(), end: n.end, inline, src: inline ? cb.getText(sf) : null, captures: inline ? [...captures(cb)].sort() : [] });
  });
  return { ok: true, calls, lineStarts: sf.getLineStarts() };
}

// Innermost registration call containing a relative [line, column] site.
function callAt(analysis, site) {
  if (!Array.isArray(site)) return null;
  const ls = analysis.lineStarts;
  if (site[0] < 1 || site[0] > ls.length) return null;
  const off = ls[site[0] - 1] + site[1] - 1;
  let best = null;
  for (const c of analysis.calls) if (c.start <= off && off < c.end && (!best || c.end - c.start < best.end - best.start)) best = c;
  return best;
}

function checkCallback(analysis, via, site, src) {
  if (!Array.isArray(site)) return IDENTITY_ISSUE.noSite;
  const call = callAt(analysis, site);
  if (!call || call.kind !== via) return IDENTITY_ISSUE.noStaticCall;
  if (!call.inline) return IDENTITY_ISSUE.notInline;
  if (call.src !== src) return IDENTITY_ISSUE.sourceMismatch;
  if (call.captures.length) return IDENTITY_ISSUE.captures;
  return null;
}

/**
 * Identify each registration of one run. Returns, per result (same order):
 * { key, stable, issue, captures } — key is null when the identity is unstable.
 */
export function identify(results, analysis) {
  const ids = results.map((r) => {
    if (!analysis?.ok) return { key: null, stable: false, issue: IDENTITY_ISSUE.analysisUnavailable };
    const issue = checkCallback(analysis, r.via, r.site, r.src);
    if (issue) return { key: null, stable: false, issue, captures: issue === IDENTITY_ISSUE.captures ? callAt(analysis, r.site).captures : undefined };
    if (r.via === 'e' && typeof r.args !== 'string') return { key: null, stable: false, issue: IDENTITY_ISSUE.argsNotCapturable };
    const hooks = Array.isArray(r.hooks) ? r.hooks : [];
    if (hooks.some((h) => checkCallback(analysis, 'h', h?.site, h?.src))) return { key: null, stable: false, issue: IDENTITY_ISSUE.hookUnstable };
    const key = JSON.stringify([r.via, r.site, r.name, r.via === 'e' ? r.args : null, hooks.map((h) => h.site)]);
    return { key, stable: true, issue: null };
  });
  const seen = new Map();
  for (const id of ids) if (id.key) seen.set(id.key, (seen.get(id.key) || 0) + 1);
  return ids.map((id) => (id.key && seen.get(id.key) > 1 ? { key: null, stable: false, issue: IDENTITY_ISSUE.duplicate, dupKey: id.key } : id));
}
