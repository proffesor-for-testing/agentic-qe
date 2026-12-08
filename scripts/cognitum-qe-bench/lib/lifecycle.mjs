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
//   async setup            a beforeEach that returns a thenable or takes a `done`
//                          callback: the harness cannot await and attribute it
// A suite that uses any of them gets the row outcome `unsupported_lifecycle`
// (scored, zero credit, typed diagnostic). Detection is two-sided:
//   static   any reference to afterEach / beforeAll / afterAll (calls, aliases,
//            nesting, unexecuted branches), and a beforeEach whose callback
//            literal is async, a generator, or declares a parameter
//   runtime  the harness records every unsupported registration and every
//            beforeEach that returns a thenable or declares a parameter, in every
//            child (reference, repeat and each mutant)
// Either side alone marks the suite unsupported.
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

// An identifier that names a binding (not a property name or object key).
function isBindingReference(n) {
  const p = n.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === n) return false;
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false;
  return true;
}

const skipParens = (n) => { while (n && ts.isParenthesizedExpression(n)) n = n.expression; return n; };

function asyncSetupReason(cb) {
  cb = skipParens(cb);
  if (!cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return null;
  if (cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return 'async callback';
  if (cb.asteriskToken) return 'generator callback';
  if (cb.parameters.length) return 'callback takes a parameter (done-style setup)';
  return null;
}

/**
 * Static lifecycle scan of the suite text that is actually executed.
 * @returns {{ ok: boolean, uses: Array<{ hook: string, issue: string, site: [number, number], note?: string }> }}
 */
export function scanLifecycle(code) {
  const text = String(code ?? '');
  const uses = [];
  let sf;
  try { sf = ts.createSourceFile('suite.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS); } catch { return { ok: false, uses }; }
  const site = (n) => { const p = sf.getLineAndCharacterOfPosition(n.getStart(sf)); return [p.line + 1, p.character + 1]; };
  const stack = [sf];
  while (stack.length) {
    const n = stack.pop();
    if (ts.isIdentifier(n) && Object.hasOwn(UNSUPPORTED_HOOKS, n.text) && isBindingReference(n)) {
      uses.push({ hook: n.text, issue: UNSUPPORTED_HOOKS[n.text], site: site(n) });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(skipParens(n.expression)) && skipParens(n.expression).text === 'beforeEach') {
      const why = asyncSetupReason(n.arguments[0]);
      if (why) uses.push({ hook: 'beforeEach', issue: LIFECYCLE_ISSUE.asyncSetup, site: site(n), note: why });
    }
    ts.forEachChild(n, (c) => { stack.push(c); });
  }
  uses.sort((a, b) => a.site[0] - b.site[0] || a.site[1] - b.site[1]);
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
 * @param {string} code   the suite text that was executed (after any truncation)
 * @param {Array<{ source: string, run: object }>} runs  completed children to inspect
 * @returns {null | { supported: false, subset: string, issues: Record<string, number>, uses: object[], detail: string }}
 */
export function assessLifecycle(code, runs = []) {
  const uses = scanLifecycle(code).uses.map((u) => ({ ...u, source: 'static' }));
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
      + 'The grader executes only plain test(...) bodies and synchronous beforeEach hooks; teardown, suite-level and async setup hooks are not run, '
      + 'so the suite earns no validity or mutation credit. Move the checks into test bodies.',
  };
}
