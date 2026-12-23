/**
 * #1548 (eval plan A21): contamination guard, canaries and held-out split.
 *
 * The seeded-fixture tests build a throwaway skill tree, copy a SKILL.md
 * paragraph into an eval case, and prove scripts/check-eval-guards.ts fails on
 * it, both through the exported check and through the CLI that CI runs.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assignHoldout,
  containsCanary,
  heldOutTarget,
  isContaminated,
  isValidCanary,
  measureCaseOverlap,
  ngramsOfTexts,
  normalizeWords,
  selectCasesForMode,
  wordNgrams,
} from '../../../src/validation/eval-contamination';
import { insertCanary, runChecks } from '../../../scripts/check-eval-guards';
import { applyHoldoutMode } from '../../../scripts/run-skill-eval';

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(ROOT, 'scripts', 'check-eval-guards.ts');

const SKILL_PARAGRAPH =
  'Always verify that the transaction rolls back on error, then assert the row count is unchanged after the rollback completes.';
const CANARY_A = 'aqe-eval-canary:0b5c2f9e-3a41-4d2b-9c77-1e2f3a4b5c6d';

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

function seedTree(opts: { caseText: string; canary?: string; holdout?: boolean; skillExtra?: string }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-guards-'));
  temps.push(root);
  const skillDir = path.join(root, '.claude/skills/demo-skill');
  fs.mkdirSync(path.join(skillDir, 'evals'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: demo-skill\n---\n\n# Demo\n\n${SKILL_PARAGRAPH}\n${opts.skillExtra ?? ''}\n`
  );
  const canaryLine = opts.canary === undefined ? '' : `canary: "${opts.canary}"\n`;
  fs.writeFileSync(
    path.join(skillDir, 'evals/demo-skill.yaml'),
    `skill: demo-skill\nversion: 1.0.0\n${canaryLine}test_cases:\n` +
      `  - id: tc001_seeded\n    description: seeded\n    input:\n      prompt: ${JSON.stringify(opts.caseText)}\n` +
      `    expected_output:\n      must_contain: ["rollback"]\n` +
      `success_criteria:\n  pass_rate: 1\n`
  );
  fs.writeFileSync(
    path.join(root, 'config/eval-contamination-baseline.json'),
    JSON.stringify({ settings: { n: 5, threshold: 0.25, minSharedNgrams: 3 }, allowlist: [] })
  );
  if (opts.holdout !== false)
    fs.writeFileSync(
      path.join(root, 'config/eval-holdout.json'),
      JSON.stringify({
        fraction: 0.2,
        suites: { 'demo-skill/demo-skill.yaml': { heldOut: [], tuning: ['tc001_seeded'] } },
      })
    );
  return root;
}

describe('eval contamination primitives', () => {
  it('should_normalizeWords_ignoringCaseAndPunctuation', () => {
    expect(normalizeWords('Hello, **World**! `rolls_back()`')).toEqual(['hello', 'world', 'rolls', 'back']);
  });

  it('should_buildNgrams_onlyWithinOneText', () => {
    expect([...wordNgrams(['a', 'b', 'c'], 2)]).toEqual(['a b', 'b c']);
    expect(ngramsOfTexts(['a b', 'c d'], 2).has('b c')).toBe(false);
  });

  it('should_scoreFullOverlap_when_caseCopiesReference', () => {
    const ref = ngramsOfTexts([SKILL_PARAGRAPH], 5);
    const o = measureCaseOverlap({ id: 'x', input: { prompt: SKILL_PARAGRAPH } }, ref, 5);
    expect(o.ratio).toBe(1);
    expect(isContaminated(o, { n: 5, threshold: 0.25, minSharedNgrams: 3 })).toBe(true);
  });

  it('should_notFlag_when_sharedNgramsBelowMinimum', () => {
    const ref = ngramsOfTexts(['one two three four five'], 5);
    const o = measureCaseOverlap({ id: 'x', input: { prompt: 'one two three four five' } }, ref, 5);
    expect(o.ratio).toBe(1);
    expect(isContaminated(o, { n: 5, threshold: 0.25, minSharedNgrams: 3 })).toBe(false);
  });

  it('should_validateCanaryFormat_andDetectItInOutput', () => {
    expect(isValidCanary(CANARY_A)).toBe(true);
    expect(isValidCanary('aqe-eval-canary:not-a-uuid')).toBe(false);
    expect(containsCanary(`model said ${CANARY_A}`, CANARY_A)).toBe(true);
  });

  it('should_insertCanaryAfterVersion_keepingCrlf', () => {
    const out = insertCanary('skill: a\r\nversion: 1.0.0\r\ntest_cases: []\r\n', CANARY_A);
    expect(out.split('\r\n')[2]).toMatch(/^canary: "aqe-eval-canary:/);
    expect(out.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });
});

describe('held-out split', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `tc${String(i).padStart(3, '0')}_c`);

  it('should_holdOutAboutTwentyPercent_deterministically', () => {
    const a = assignHoldout('s', ids);
    expect(a.heldOut).toHaveLength(2);
    expect(assignHoldout('s', ids)).toEqual(a);
    expect(heldOutTarget(2)).toBe(0);
    expect(heldOutTarget(3)).toBe(1);
  });

  it('should_neverMoveExistingAssignments_when_casesAreAdded', () => {
    const first = assignHoldout('s', ids.slice(0, 5));
    const next = assignHoldout('s', ids, first);
    for (const id of first.heldOut) expect(next.heldOut).toContain(id);
    for (const id of first.tuning) expect(next.tuning).toContain(id);
    expect(next.heldOut.length).toBe(2);
  });

  it('should_selectTuningOrHeldOutCases', () => {
    const cases = ids.map((id) => ({ id }));
    const held = new Set(['tc001_c']);
    expect(selectCasesForMode(cases, held, 'tuning').map((c) => c.id)).not.toContain('tc001_c');
    expect(selectCasesForMode(cases, held, 'held-out').map((c) => c.id)).toEqual(['tc001_c']);
    expect(selectCasesForMode(cases, held, 'all')).toHaveLength(10);
  });

  it('should_excludeHeldOutCases_inRunnerTuningMode', () => {
    const suite = { skill: 'security-testing', test_cases: [{ id: 'a' }, { id: 'b' }] };
    const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-')), 'h.json');
    temps.push(path.dirname(record));
    fs.writeFileSync(
      record,
      JSON.stringify({ suites: { 'security-testing/security-testing.yaml': { heldOut: ['b'], tuning: ['a'] } } })
    );
    const evalPath = 'x/security-testing.yaml';
    expect(applyHoldoutMode(suite, evalPath, 'tuning', record).test_cases).toEqual([{ id: 'a' }]);
    expect(applyHoldoutMode(suite, evalPath, 'held-out', record).test_cases).toEqual([{ id: 'b' }]);
    expect(() => applyHoldoutMode({ ...suite, skill: 'other' }, evalPath, 'tuning', record)).toThrow(
      /no held-out split/
    );
  });
});

describe('check-eval-guards on a seeded tree', () => {
  it('should_fail_when_aCaseCopiesItsSkillText', () => {
    const root = seedTree({ caseText: SKILL_PARAGRAPH, canary: CANARY_A });
    const { errors } = runChecks(root);
    expect(errors.some((e) => e.startsWith('contamination: demo-skill/demo-skill.yaml#tc001_seeded'))).toBe(true);
  });

  it('should_exitNonZero_fromTheCli_onASeededOverlappingCase', () => {
    const root = seedTree({ caseText: SKILL_PARAGRAPH, canary: CANARY_A });
    const r = spawnSync(TSX, [SCRIPT, '--root', root], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL contamination: demo-skill\/demo-skill\.yaml#tc001_seeded/);
  });

  it('should_pass_when_theCaseIsWrittenInFreshWords', () => {
    const root = seedTree({
      caseText: 'Here is a knex test that inserts two users inside one unit of work and throws midway. Review it.',
      canary: CANARY_A,
    });
    expect(runChecks(root).errors).toEqual([]);
  });

  it('should_fail_when_canaryIsMissingOrLeaked', () => {
    const fresh = 'Review this knex test that inserts two users and throws.';
    expect(runChecks(seedTree({ caseText: fresh })).errors.join('\n')).toMatch(/has no canary/);
    const leaked = seedTree({ caseText: fresh, canary: CANARY_A, skillExtra: CANARY_A });
    expect(runChecks(leaked).errors.join('\n')).toMatch(/canary leaked into \.claude\/skills\/demo-skill\/SKILL\.md/);
  });

  it('should_fail_when_heldOutSplitIsNotRecorded', () => {
    const root = seedTree({ caseText: 'Review this knex test.', canary: CANARY_A, holdout: false });
    expect(runChecks(root).errors.join('\n')).toMatch(/no held-out split recorded/);
  });
});

describe('check-eval-guards on this repository', () => {
  it('should_passOnTheCommittedCorpus', () => {
    expect(runChecks(ROOT).errors).toEqual([]);
  });
});
