/**
 * #1702: `scripts/eval-driven-workflow.ts compare` must print one verdict and
 * exit with the status that verdict implies. A matched PASS→FAIL is never
 * reported as an improvement, and a critical regression wins over optional
 * gains in the aggregate pass rate.
 *
 * Child-process tests: every case runs the real script through tsx on saved
 * result files in both formats `compare` reads.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(ROOT, 'scripts', 'eval-driven-workflow.ts');

type Case = { id: string; passed: boolean; priority?: string };
type Format = 'cli' | 'script' | 'legacy';

const rate = (cases: Case[]) => cases.filter(c => c.passed).length / cases.length;
const criticalRate = (cases: Case[]) => {
  const critical = cases.filter(c => c.priority === 'critical');
  return critical.length === 0 ? 1 : rate(critical);
};

/** `aqe eval run --output` (ParallelEvalResult). */
function cliReport(cases: Case[]) {
  return {
    skill: 'demo', model: 'm', passRate: rate(cases), totalDurationMs: 1000,
    testResults: cases.map(c => ({ testId: c.id, passed: c.passed, skipped: false, priority: c.priority, executionTimeMs: 10 })),
  };
}

/** scripts/run-skill-eval.ts; `legacy` drops per-case priority, keeping only the aggregate. */
function scriptReport(cases: Case[], legacy = false) {
  return {
    skill: 'demo',
    model_results: [{
      model: 'm', skill: 'demo', pass_rate: rate(cases), critical_pass_rate: criticalRate(cases), total_execution_time_ms: 1000,
      test_results: cases.map(c => ({ id: c.id, passed: c.passed, skipped: false, execution_time_ms: 10, ...(legacy ? {} : { priority: c.priority }) })),
    }],
    summary: { avg_pass_rate: rate(cases) },
  };
}

let dir: string;
let counter = 0;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'eval-compare-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function write(report: unknown): string {
  const file = path.join(dir, `r${counter++}.json`);
  writeFileSync(file, JSON.stringify(report));
  return file;
}

function compare(format: Format, before: Case[], after: Case[]) {
  const build = (cases: Case[]) => (format === 'cli' ? cliReport(cases) : scriptReport(cases, format === 'legacy'));
  const run = spawnSync(TSX, [SCRIPT, 'compare', write(build(before)), write(build(after))], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  const result = /Result: ([A-Z ]+?)(?: \(|$)/m.exec(run.stdout)?.[1];
  return { status: run.status, result, stdout: run.stdout, stderr: run.stderr };
}

/** The issue's table: one critical case and two optional cases. */
const tc = (critical: boolean, a: boolean, b: boolean): Case[] => [
  { id: 'tc001_critical', passed: critical, priority: 'critical' },
  { id: 'tc002_optional', passed: a, priority: 'high' },
  { id: 'tc003_optional', passed: b, priority: 'medium' },
];
const BASELINE = tc(true, false, false);

const ISSUE_TABLE: Array<{ name: string; after: Case[]; result: string; status: number }> = [
  { name: 'pass, fail, fail', after: tc(true, false, false), result: 'NO CHANGE', status: 0 },
  { name: 'pass, pass, fail', after: tc(true, true, false), result: 'IMPROVEMENT', status: 0 },
  { name: 'fail, fail, fail', after: tc(false, false, false), result: 'REGRESSION', status: 1 },
  { name: 'fail, pass, fail (same rate)', after: tc(false, true, false), result: 'REGRESSION', status: 1 },
  { name: 'fail, pass, pass (higher rate)', after: tc(false, true, true), result: 'REGRESSION', status: 1 },
];

describe.each<Format>(['cli', 'script'])('compare verdict (%s result format)', (format) => {
  it.each(ISSUE_TABLE)('$name -> $result, exit $status', ({ after, result, status }) => {
    const run = compare(format, BASELINE, after);
    expect(run.stderr).toBe('');
    expect({ result: run.result, status: run.status }).toEqual({ result, status });
  });

  it('keeps row-level diagnostics and names the critical case', () => {
    const run = compare(format, BASELINE, tc(false, true, true));
    expect(run.stdout).toMatch(/tc001_critical\s+PASS → FAIL\s+\(REGRESSION, critical\)/);
    expect(run.stdout).toMatch(/tc002_optional\s+FAIL → PASS\s+\(improved\)/);
    expect(run.stdout).toMatch(/Critical pass rate\s+100\.0%\s+0\.0%/);
    expect(run.stdout).toMatch(/Result: REGRESSION \(1 critical case\(s\) regressed: tc001_critical; critical pass rate 100\.0% → 0\.0%; pass rate \+33\.3%\)/);
  });

  it('labels a non-critical PASS→FAIL with a higher pass rate MIXED and exits 1', () => {
    const before: Case[] = [
      { id: 'c1', passed: true, priority: 'critical' }, { id: 'o1', passed: true, priority: 'high' },
      { id: 'o2', passed: false, priority: 'high' }, { id: 'o3', passed: false, priority: 'low' },
    ];
    const after: Case[] = [
      { id: 'c1', passed: true, priority: 'critical' }, { id: 'o1', passed: false, priority: 'high' },
      { id: 'o2', passed: true, priority: 'high' }, { id: 'o3', passed: true, priority: 'low' },
    ];
    const run = compare(format, before, after);
    expect({ result: run.result, status: run.status }).toEqual({ result: 'MIXED', status: 1 });
    expect(run.stdout).toMatch(/Result: MIXED \(pass rate \+25\.0%, 1 test\(s\) regressed: o1\)/);
    expect(run.stdout).not.toMatch(/IMPROVEMENT/);
  });

  it('control: a same-rate swap between two critical cases is still a regression', () => {
    const before: Case[] = [{ id: 'c1', passed: true, priority: 'critical' }, { id: 'c2', passed: false, priority: 'critical' }];
    const after: Case[] = [{ id: 'c1', passed: false, priority: 'critical' }, { id: 'c2', passed: true, priority: 'critical' }];
    const run = compare(format, before, after);
    expect({ result: run.result, status: run.status }).toEqual({ result: 'REGRESSION', status: 1 });
    expect(run.stdout).toMatch(/Critical pass rate\s+50\.0%\s+50\.0%/);
    expect(run.stdout).toMatch(/c1\s+PASS → FAIL\s+\(REGRESSION, critical\)/);
  });
});

describe('legacy results without per-case priority', () => {
  it('reports the aggregate critical drop without attributing it to a case', () => {
    const run = compare('legacy', BASELINE, tc(false, true, true));
    expect({ result: run.result, status: run.status }).toEqual({ result: 'REGRESSION', status: 1 });
    expect(run.stdout).toMatch(/tc001_critical\s+PASS → FAIL\s+\(REGRESSION\)\s*$/m);
    expect(run.stdout).not.toMatch(/critical case\(s\) regressed/);
    expect(run.stdout).toMatch(/critical pass rate 100\.0% → 0\.0%/);
    expect(run.stdout).toMatch(/per-case priority unavailable/);
  });

  it('still exits 1 on a same-rate matched regression', () => {
    const run = compare('legacy', [{ id: 'a', passed: true }, { id: 'b', passed: false }], [{ id: 'a', passed: false }, { id: 'b', passed: true }]);
    expect({ result: run.result, status: run.status }).toEqual({ result: 'REGRESSION', status: 1 });
  });

  it('marks the critical pass rate unavailable for CLI results without priorities', () => {
    const strip = (cases: Case[]) => cases.map(({ id, passed }) => ({ id, passed }));
    const run = compare('cli', strip(BASELINE), strip(tc(false, true, true)));
    expect(run.stdout).toMatch(/Critical pass rate\s+n\/a\s+n\/a\s+n\/a/);
    expect(run.stdout).toMatch(/no critical comparison was possible/);
    expect({ result: run.result, status: run.status }).toEqual({ result: 'MIXED', status: 1 });
  });

  it('reports NO CHANGE and exits 0 for identical results', () => {
    const run = compare('legacy', BASELINE, BASELINE);
    expect({ result: run.result, status: run.status }).toEqual({ result: 'NO CHANGE', status: 0 });
  });
});
