/**
 * #1544 (eval plan A0): scripts/run-skill-eval.ts must not report a result from
 * fabricated output unless --mock is passed, and mock results must be labelled
 * as not valid evidence.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  SkillEvaluationRunner,
  MockSkillEvaluationRunner,
} from '../../../scripts/run-skill-eval';

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(ROOT, 'scripts', 'run-skill-eval.ts');
const EVAL = path.join(ROOT, '.claude/skills/security-testing/evals/security-testing.yaml');

function suite() {
  return {
    skill: 'mock-gate',
    version: '1.0.0',
    models_to_test: ['m'],
    test_cases: [
      {
        id: 'tc001_keyword',
        description: 'keyword case',
        priority: 'critical',
        category: 'injection',
        input: { code: 'x' },
        expected_output: { must_contain: ['SQL injection'] },
      },
    ],
    success_criteria: { pass_rate: 1.0 },
  };
}

function runCli(...args: string[]) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return spawnSync(TSX, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env, timeout: 60_000 });
}

describe('run-skill-eval mock gate', () => {
  it('should_refuseToFabricateOutput_inTheBaseRunner', async () => {
    const result = await new SkillEvaluationRunner(suite() as never, false).runFull();

    expect(result.overall_passed).toBe(false);
    expect(result.model_results[0].test_results[0].error).toMatch(/refusing to fabricate/);
    expect(result.evidence.valid_evidence).toBe(false);
  });

  it('should_labelMockResults_asNotValidEvidence', async () => {
    const result = await new MockSkillEvaluationRunner(suite() as never, false).runFull();

    expect(result.evidence).toMatchObject({ mode: 'mock', valid_evidence: false });
    expect(result.evidence.note).toMatch(/NOT valid evidence/);
  });

  it('should_exitNonZero_when_runWithoutProviderOrMock', () => {
    const res = runCli('--eval-file', EVAL);

    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/Refusing to run/);
  }, 60_000);

  it('should_allowDryRun_withoutMock', () => {
    expect(runCli('--eval-file', EVAL, '--dry-run').status).toBe(0);
  }, 60_000);

  it('should_allowDryRun_forASuiteWithoutModelsToTest', () => {
    // qe-court is a command-mode suite with no models_to_test; the CI eval job
    // dry-runs every tier-3 skill, so this must not crash.
    const res = runCli('--skill', 'qe-court', '--dry-run');

    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Models: \(none\)/);
  }, 60_000);
});
