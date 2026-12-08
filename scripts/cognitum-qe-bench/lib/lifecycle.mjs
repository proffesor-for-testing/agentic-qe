// lifecycle.mjs — the lifecycle subset the generated-suite grader supports (#1542).
//
// The prompt asks for plain test(...) calls with expect(...). The child harness
// (lib/harness.mjs) executes exactly one lifecycle hook faithfully: a SYNCHRONOUS
// beforeEach, scoped by describe and run before every test it covers. Everything
// else is UNSUPPORTED and must never be silently absorbed into validity or
// mutation credit:
//   afterEach / afterAll   teardown is not executed, so a failing teardown could
//                          not fail its test (pre-#1542 afterEach was a no-op)
//   beforeAll              suite-level setup is not executed
//   async setup            a beforeEach that returns a promise/thenable or uses the
//                          `done` callback: the harness cannot await and attribute it
// A beforeEach may DECLARE a parameter (vitest passes a test context) as long as it
// never uses it and returns synchronously.
// A suite that uses any of them gets the row outcome `unsupported_lifecycle`
// (scored, zero credit, typed diagnostic). Detection is two-sided:
//   static   any reference to afterEach / beforeAll / afterAll that does not resolve
//            to a binding the suite declares itself (calls, aliases, nesting,
//            unexecuted branches), and a beforeEach whose callback literal is
//            async, a generator, or reads its first parameter (done / context)
//   runtime  the harness records every unsupported registration, every beforeEach
//            that returns a promise/thenable, and every call of the `done` callback,
//            in every child (reference, repeat and each mutant). The record is
//            encoded from primitives, so suite code cannot rewrite it.
// Either side alone marks the suite unsupported. A static use decides the row even
// when the suite's own reference run fails (timeout, crash, exit code): only a
// grader-side spawn failure or an unloadable fixture stays unscored.
//
// Known evasions that are NOT flagged, and why they earn no extra credit:
//   * fire-and-forget async work inside a synchronous hook (`beforeEach(() => {
//     (async () => { ... })(); })`): nothing awaits it, so its failures can never
//     fail a test; it is equivalent to not asserting at all.
//   * a hook that calls `done` only later (e.g. setTimeout(done)) through a
//     non-literal callback: the synchronous part ran, the rest is fire-and-forget.
//   * a literal `(done) => { ... }` that never uses `done`: the harness runs it as
//     synchronous setup (jest/vitest would wait for done and time out).
// The harness writes through output primitives it captured before any suite code
// ran; a suite that replaces fs.writeSync anyway is reported as `tampered`.
//   * a rest-parameter or otherwise non-literal alias of a hook callback: the
//     hook has no stable identity (lib/identity.mjs hook_unstable), so no case
//     it covers can earn a kill.
//   * `eval` together with prototype poisoning: a suite that mentions `eval` is
//     not analysable (lib/identity.mjs), so nothing it registers earns a kill.
import ts from 'typescript';

export const SUPPORTED_LIFECYCLE = 'synchronous beforeEach (describe-scoped) only';

export const LIFECYCLE_ISSUE = Object.freeze({
  teardown: 'unsupported_teardown',     // afterEach / afterAll
  suiteSetup: 'unsupported_suite_hook', // beforeAll
  asyncSetup: 'async_setup',            // beforeEach returning a thenable / taking a callback
});

const UNSUPPORTED_HOOKS = Object.freeze({
  afterEach: LIFECYCLE_ISSUE.teardown,
  afterAll: LIFECYCLE_ISSUE.teardown,
  beforeAll: LIFECYCLE_ISSUE.suiteSetup,
});
export const UNSUPPORTED_HOOK_NAMES = Object.freeze(Object.keys(UNSUPPORTED_HOOKS));

const USES_CAP = 8;

const skipParens = (n) => { while (n && ts.isParenthesizedExpression(n)) n = n.expression; return n; };

// An identifier in a position that reads a binding (not a property name, object
// key, destructuring key, label or the name being declared).
function isBindingReference(n) {
  const p = n.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === n) return false;
  if (ts.isBindingElement(p) && p.propertyName === n) return false;
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)
    || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isBindingElement(p)) && p.name === n) return false;
  return true;
}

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
  return { sf, checker: ts.createProgram({ rootNames: [FILE], options, host }).getTypeChecker() };
}

// Does this reference resolve to the harness hook (no declaration in the suite)?
// Fails closed: if the checker cannot tell, the name counts as the hook.
function resolvesToHarness(n, checker) {
  if (!checker) return true;
  try {
    const sym = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return !sym?.declarations?.length;
  } catch { return true; }
}

// `arguments` read by this function itself (arrows inherit it; nested functions have their own).
function readsOwnArguments(fn) {
  const stack = [fn.body];
  while (stack.length) {
    const n = stack.pop();
    if (ts.isIdentifier(n) && n.text === 'arguments') return true;
    if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)
      || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n)) continue;
    ts.forEachChild(n, (c) => { stack.push(c); });
  }
  return false;
}

function asyncSetupReason(cb, checker) {
  cb = skipParens(cb);
  if (!cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return null;
  if (cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return 'async callback';
  if (cb.asteriskToken) return 'generator callback';
  if (ts.isFunctionExpression(cb) && readsOwnArguments(cb)) return 'callback reads `arguments` (done-style setup)';
  const first = cb.parameters[0];
  if (first && !checker) return 'callback declares a parameter (could not check its use)';
  if (first) {
    if (!ts.isIdentifier(first.name) || first.dotDotDotToken) return 'callback destructures or spreads its parameters (done-style setup)';
    const sym = checker.getSymbolAtLocation(first.name);
    let used = false;
    const stack = [cb.body];
    while (stack.length && !used) {
      const n = stack.pop();
      if (ts.isIdentifier(n) && n.text === first.name.text && checker.getSymbolAtLocation(n) === sym) used = true;
      ts.forEachChild(n, (c) => { stack.push(c); });
    }
    if (used) return 'callback uses its done/context parameter (callback-style setup)';
  }
  return null;
}

/**
 * Static lifecycle scan of the suite text that is actually executed.
 * @returns {{ ok: boolean, uses: Array<{ hook: string, issue: string, site: [number, number], note?: string }> }}
 */
export function scanLifecycle(code) {
  const text = String(code ?? '');
  const uses = [];
  let sf, checker;
  // Without a checker every hook-named reference counts and any declared hook parameter is flagged (fail closed).
  try { ({ sf, checker } = program(text)); } catch { sf = ts.createSourceFile(FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS); checker = null; }
  const site = (n) => { const p = sf.getLineAndCharacterOfPosition(n.getStart(sf)); return [p.line + 1, p.character + 1]; };
  const stack = [sf];
  while (stack.length) {
    const n = stack.pop();
    if (ts.isIdentifier(n) && Object.hasOwn(UNSUPPORTED_HOOKS, n.text) && isBindingReference(n) && resolvesToHarness(n, checker)) {
      uses.push({ hook: n.text, issue: UNSUPPORTED_HOOKS[n.text], site: site(n) });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(skipParens(n.expression)) && skipParens(n.expression).text === 'beforeEach'
      && resolvesToHarness(skipParens(n.expression), checker)) {
      let why;
      try { why = asyncSetupReason(n.arguments[0], checker); } catch { why = 'callback could not be analysed'; }
      if (why) uses.push({ hook: 'beforeEach', issue: LIFECYCLE_ISSUE.asyncSetup, site: site(n), note: why });
    }
    ts.forEachChild(n, (c) => { stack.push(c); });
  }
  uses.sort((a, b) => (a.site?.[0] ?? 0) - (b.site?.[0] ?? 0) || (a.site?.[1] ?? 0) - (b.site?.[1] ?? 0));
  return { ok: (sf.parseDiagnostics?.length ?? 0) === 0, uses };
}

// Runtime uses recorded by the harness: { hook, reason, site }.
function runtimeUses(run, source) {
  const l = run?.lifecycle;
  if (!l || !Array.isArray(l.uses)) return [];
  return l.uses.map((u) => {
    const hook = String(u?.hook ?? '');
    const issue = hook === 'beforeEach' ? LIFECYCLE_ISSUE.asyncSetup : UNSUPPORTED_HOOKS[hook] ?? LIFECYCLE_ISSUE.asyncSetup;
    return { hook, issue, site: Array.isArray(u?.site) ? u.site : null, source, ...(u?.reason ? { note: String(u.reason) } : {}) };
  });
}

/**
 * Lifecycle verdict for one generated suite.
 * @param {string|object[]} code  the suite text that was executed (after any truncation), or its scanLifecycle().uses
 * @param {Array<{ source: string, run: object }>} runs  completed children to inspect
 * @returns {null | { supported: false, subset: string, issues: Record<string, number>, uses: object[], detail: string }}
 */
export function assessLifecycle(code, runs = []) {
  const uses = (Array.isArray(code) ? code : scanLifecycle(code).uses).map((u) => ({ ...u, source: 'static' }));
  for (const { source, run } of runs) uses.push(...runtimeUses(run, source));
  if (!uses.length) return null;
  const issues = {};
  for (const u of uses) issues[u.issue] = (issues[u.issue] || 0) + 1;
  const hooks = [...new Set(uses.map((u) => u.hook))];
  const first = uses[0];
  const at = first.site ? ` at suite line ${first.site[0]}:${first.site[1]}` : '';
  return {
    supported: false, subset: SUPPORTED_LIFECYCLE, issues, uses: uses.slice(0, USES_CAP), totalUses: uses.length,
    detail: `unsupported lifecycle: ${hooks.join(', ')} (${first.issue}${first.note ? `, ${first.note}` : ''}${at}, seen by ${first.source}). `
      + 'The grader executes only plain test(...) bodies and synchronous beforeEach hooks; teardown, suite-level, async and done-callback setup hooks are not run, '
      + 'so the suite earns no validity or mutation credit. Move the checks into test bodies.',
  };
}
