/**
 * Before/after comparison of saved skill eval results (#1702).
 *
 * `scripts/eval-driven-workflow.ts compare` prints the summary and exits with
 * the status of ONE verdict computed here, so the two can never disagree:
 *
 *   REGRESSION  exit 1  a matched critical case went PASS→FAIL, the critical
 *                       pass rate dropped, the pass rate dropped, or a matched
 *                       case went PASS→FAIL at an unchanged pass rate
 *   MIXED       exit 1  a non-critical matched case went PASS→FAIL while the
 *                       pass rate rose: the gain does not cancel the loss
 *   IMPROVEMENT exit 0  the pass rate rose and no matched case regressed
 *   NO CHANGE   exit 0  equal pass rates and no matched case regressed
 *
 * IMPROVEMENT is never printed while any matched case regressed.
 */

export interface TestCaseResult {
  id: string;
  passed: boolean;
  skipped: boolean;
  execution_time_ms: number;
  /** Per-case priority, when the result format carries it. */
  priority?: string;
}

export interface ModelEvalResult {
  model: string;
  skill: string;
  pass_rate: number;
  /** Undefined when the result cannot establish a critical pass rate. */
  critical_pass_rate?: number;
  total_execution_time_ms: number;
  test_results: TestCaseResult[];
}

export interface EvalRunResult {
  skill: string;
  model_results: ModelEvalResult[];
  summary: { avg_pass_rate: number };
}

/** Per-test result as written by `aqe eval run --output` (ParallelEvalResult.testResults). */
interface CliTestResult {
  testId: string;
  passed: boolean;
  skipped?: boolean;
  priority?: string;
  executionTimeMs?: number;
}

/**
 * Accept both result formats: scripts/run-skill-eval.ts (`model_results`) and
 * `aqe eval run --output` (ParallelEvalResult: `testResults`, `passRate`).
 * Returns undefined for anything else.
 */
export function normalizeRunResult(raw: unknown): EvalRunResult | undefined {
  const r = raw as Partial<EvalRunResult> & {
    model?: string;
    passRate?: number;
    totalDurationMs?: number;
    testResults?: CliTestResult[];
  };
  if (!r || typeof r !== 'object') return undefined;
  if (Array.isArray(r.model_results)) return r as EvalRunResult;
  if (!Array.isArray(r.testResults)) return undefined;
  const tests = r.testResults;
  const havePriority = tests.some((t) => typeof t.priority === 'string');
  const critical = tests.filter((t) => t.priority === 'critical' && !t.skipped);
  const passRate = typeof r.passRate === 'number' ? r.passRate : 0;
  const model: ModelEvalResult = {
    model: r.model ?? 'unknown',
    skill: r.skill ?? 'unknown',
    pass_rate: passRate,
    critical_pass_rate: !havePriority
      ? undefined
      : critical.length === 0 ? 1 : critical.filter((t) => t.passed).length / critical.length,
    total_execution_time_ms: r.totalDurationMs ?? 0,
    test_results: tests.map((t) => ({
      id: t.testId,
      passed: t.passed,
      skipped: t.skipped === true,
      execution_time_ms: t.executionTimeMs ?? 0,
      ...(typeof t.priority === 'string' ? { priority: t.priority } : {}),
    })),
  };
  return { skill: model.skill, model_results: [model], summary: { avg_pass_rate: passRate } };
}

export type VerdictKind = 'REGRESSION' | 'MIXED' | 'IMPROVEMENT' | 'NO CHANGE';

export interface TestChange {
  id: string;
  before: string;
  after: string;
  label: string;
  critical: boolean;
}

export interface Comparison {
  verdict: VerdictKind;
  exitCode: 0 | 1;
  /** One-line summary printed after `Result: <verdict>`. */
  detail: string;
  notes: string[];
  changes: TestChange[];
  passRate: { before: number; after: number; delta: number };
  criticalPassRate: { before?: number; after?: number; delta?: number };
}

/** Percentages are compared after rounding away float noise (1/3 vs 2/6). */
const EPSILON = 1e-9;
const pct = (v: number) => `${v.toFixed(1)}%`;
const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const status = (t: TestCaseResult) => (t.skipped ? 'SKIP' : t.passed ? 'PASS' : 'FAIL');

function diffCases(before: ModelEvalResult, after: ModelEvalResult): TestChange[] {
  const beforeById = new Map((before.test_results ?? []).map((t) => [t.id, t]));
  const afterIds = new Set<string>();
  const changes: TestChange[] = [];
  for (const a of after.test_results ?? []) {
    afterIds.add(a.id);
    const b = beforeById.get(a.id);
    const bStatus = b ? status(b) : 'NEW';
    const aStatus = status(a);
    // A case is critical only when a result says so; never inferred.
    const critical = a.priority === 'critical' || b?.priority === 'critical';
    let label: string;
    if (bStatus === 'NEW') label = '(new test)';
    else if (bStatus === 'FAIL' && aStatus === 'PASS') label = '(improved)';
    else if (bStatus === 'PASS' && aStatus === 'FAIL') label = critical ? '(REGRESSION, critical)' : '(REGRESSION)';
    else if (bStatus === aStatus) label = '(stable)';
    else label = '(changed)';
    changes.push({ id: a.id, before: bStatus, after: aStatus, label, critical });
  }
  for (const [id, b] of beforeById) {
    if (!afterIds.has(id)) changes.push({ id, before: status(b), after: 'REMOVED', label: '(removed)', critical: b.priority === 'critical' });
  }
  return changes;
}

/** Compute the single verdict that drives both the summary and the exit code. */
export function compareModels(before: ModelEvalResult, after: ModelEvalResult): Comparison {
  const changes = diffCases(before, after);
  const passBefore = before.pass_rate * 100;
  const passAfter = after.pass_rate * 100;
  const passDelta = passAfter - passBefore;
  const critBefore = typeof before.critical_pass_rate === 'number' ? before.critical_pass_rate * 100 : undefined;
  const critAfter = typeof after.critical_pass_rate === 'number' ? after.critical_pass_rate * 100 : undefined;
  const critDelta = critBefore !== undefined && critAfter !== undefined ? critAfter - critBefore : undefined;

  const regressed = changes.filter((c) => c.before === 'PASS' && c.after === 'FAIL');
  const criticalRegressed = regressed.filter((c) => c.critical);
  const otherRegressed = regressed.filter((c) => !c.critical);
  const criticalDrop = critDelta !== undefined && critDelta < -EPSILON;
  const notes: string[] = [];
  const priorityKnown = [...(before.test_results ?? []), ...(after.test_results ?? [])].some((t) => typeof t.priority === 'string');
  if (!priorityKnown) {
    notes.push('per-case priority unavailable in these results: critical regressions are judged from the aggregate critical pass rate only');
  }
  if (critDelta === undefined) {
    notes.push('critical pass rate unavailable in at least one result: no critical comparison was possible');
  }

  const parts: string[] = [];
  if (criticalRegressed.length) parts.push(`${criticalRegressed.length} critical case(s) regressed: ${criticalRegressed.map((c) => c.id).join(', ')}`);
  if (criticalDrop) parts.push(`critical pass rate ${pct(critBefore!)} → ${pct(critAfter!)}`);
  const passPart = `pass rate ${signed(passDelta)}`;
  const otherPart = otherRegressed.length ? `${otherRegressed.length} test(s) regressed: ${otherRegressed.map((c) => c.id).join(', ')}` : '';

  let verdict: VerdictKind;
  let detail: string;
  if (criticalRegressed.length || criticalDrop) {
    verdict = 'REGRESSION';
    detail = [...parts, passPart, otherPart].filter(Boolean).join('; ');
  } else if (passDelta < -EPSILON || (otherRegressed.length && Math.abs(passDelta) <= EPSILON)) {
    verdict = 'REGRESSION';
    detail = [passPart, otherPart].filter(Boolean).join(', ');
  } else if (otherRegressed.length) {
    verdict = 'MIXED';
    detail = `${passPart}, ${otherPart}`;
  } else if (passDelta > EPSILON) {
    verdict = 'IMPROVEMENT';
    detail = passPart;
  } else {
    verdict = 'NO CHANGE';
    detail = '';
  }
  return {
    verdict,
    exitCode: verdict === 'REGRESSION' || verdict === 'MIXED' ? 1 : 0,
    detail,
    notes,
    changes,
    passRate: { before: passBefore, after: passAfter, delta: passDelta },
    criticalPassRate: { before: critBefore, after: critAfter, delta: critDelta },
  };
}

/** Render the comparison table and the verdict line. */
export function formatComparison(skillName: string, cmp: Comparison, timeBeforeS: number, timeAfterS: number): string[] {
  const sep = '='.repeat(72);
  const arrow = (v: number) => (v > EPSILON ? ' \u2191' : v < -EPSILON ? ' \u2193' : '');
  const row = (name: string, b: string, a: string, d: string) => `${name.padEnd(26)}${b.padStart(10)}${a.padStart(10)}${d.padStart(10)}`;
  const { before: cb, after: ca, delta: cd } = cmp.criticalPassRate;
  const timeDelta = timeAfterS - timeBeforeS;
  const lines = [
    sep,
    `EVAL COMPARISON: ${skillName}`,
    sep,
    row('Metric', 'Before', 'After', 'Delta'),
    '-'.repeat(54),
    row('Pass rate', pct(cmp.passRate.before), pct(cmp.passRate.after), signed(cmp.passRate.delta) + arrow(cmp.passRate.delta)),
    row('Critical pass rate', cb === undefined ? 'n/a' : pct(cb), ca === undefined ? 'n/a' : pct(ca), cd === undefined ? 'n/a' : signed(cd) + arrow(cd)),
    row('Avg execution time', `${timeBeforeS.toFixed(1)}s`, `${timeAfterS.toFixed(1)}s`, `${timeDelta >= 0 ? '+' : ''}${timeDelta.toFixed(1)}s`),
    '',
    'Test Case Changes:',
    ...cmp.changes.map((c) => `  ${c.id.length > 30 ? c.id.slice(0, 27) + '...' : c.id.padEnd(30)} ${c.before} \u2192 ${c.after}  ${c.label}`),
    sep,
    ...cmp.notes.map((n) => `Note: ${n}`),
    `Result: ${cmp.verdict}${cmp.detail ? ` (${cmp.detail})` : ''}`,
    sep,
  ];
  return lines;
}
