/**
 * #1547 (eval plan A1): the eval prompt carries SKILL.md plus the files it
 * references, confined to the skill's own directory and under one size cap.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractReferenceCandidates,
  resolveSkillReferences,
} from '../../../src/validation/skill-eval-references.js';
import {
  buildSkillEvalPrompt,
  loadSkillPromptBody,
} from '../../../src/validation/skill-eval-prompt.js';
import type { EvalTestCase } from '../../../src/validation/parallel-eval-runner.js';

const ROOT = path.resolve(__dirname, '../../..');
const SKILLS_DIR = path.join(ROOT, '.claude/skills');

function normalise(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

const CASE: EvalTestCase = {
  id: 'tc001_example',
  description: 'Do the task',
  category: 'core',
  priority: 'high',
  input: { prompt: 'Go', context: {} },
  expected_output: {},
};

describe('extractReferenceCandidates', () => {
  it('finds markdown links and backticked relative paths in order of first mention', () => {
    const body = [
      'Read `steps/01-a.md` first.',
      'See [the guide](references/guide.md "Guide") and [anchor](references/b.md#part).',
      'Then [again](references/guide.md) and `steps/01-a.md`.',
    ].join('\n');
    expect(extractReferenceCandidates(body)).toEqual([
      'steps/01-a.md',
      'references/guide.md',
      'references/b.md',
    ]);
  });

  it('ignores URLs, bare backticked words and fragments-only links', () => {
    const body = [
      '[web](https://example.com/a.md) [mail](mailto:x@y.z) [ftp](file:///etc/passwd)',
      '[top](#top) `run-history.json` `config.json` `npm test`',
      '`https://example.com/x.md`',
    ].join('\n');
    expect(extractReferenceCandidates(body)).toEqual([]);
  });

  it('keeps absolute and parent paths as candidates so resolution can reject them', () => {
    expect(extractReferenceCandidates('[a](/etc/hosts.md) [b](../other/SKILL.md)')).toEqual([
      '/etc/hosts.md',
      '../other/SKILL.md',
    ]);
  });
});

describe('resolveSkillReferences confinement', () => {
  let tmp: string;
  let skillDir: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-refs-')));
    skillDir = path.join(tmp, 'skill');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'references', 'ok.md'), '# ok');
    fs.writeFileSync(path.join(skillDir, 'references', 'data.json'), '{"a":1}');
    fs.writeFileSync(path.join(skillDir, 'references', 'my file.md'), 'spaced');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'echo hi');
    fs.writeFileSync(path.join(tmp, 'outside.md'), 'SECRET OUTSIDE');
    fs.symlinkSync(path.join(tmp, 'outside.md'), path.join(skillDir, 'references', 'escape.md'));
    fs.symlinkSync(path.join(skillDir, 'references', 'ok.md'), path.join(skillDir, 'references', 'alias.md'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('accepts text files inside the skill directory', () => {
    const r = resolveSkillReferences(
      skillDir,
      '[a](references/ok.md) `references/data.json` [s](references/my%20file.md)'
    );
    expect(r.files.map((f) => f.relPath)).toEqual([
      'references/ok.md',
      'references/data.json',
      'references/my file.md',
    ]);
    expect(r.skipped).toEqual([]);
  });

  it('rejects ../, absolute paths, escaping symlinks, other file types, missing files and SKILL.md', () => {
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'x');
    const body = [
      '[up](../outside.md)',
      `[abs](${path.join(tmp, 'outside.md')})`,
      '[sneaky](references/../../outside.md)',
      '[link](references/escape.md)',
      '`scripts/run.sh`',
      '[gone](references/missing.md)',
      '[dir](references/)',
      '[self](SKILL.md)',
    ].join('\n');
    const r = resolveSkillReferences(skillDir, body);
    expect(r.files).toEqual([]);
    const reasons = Object.fromEntries(r.skipped.map((s) => [s.ref, s.reason]));
    expect(reasons['../outside.md']).toMatch(/outside/);
    expect(reasons[path.join(tmp, 'outside.md')]).toMatch(/absolute/);
    expect(reasons['references/../../outside.md']).toMatch(/outside/);
    expect(reasons['references/escape.md']).toMatch(/outside/);
    expect(reasons['scripts/run.sh']).toMatch(/type/);
    expect(reasons['references/missing.md']).toMatch(/not found/);
    expect(reasons['references/']).toBeDefined();
    expect(reasons['SKILL.md']).toMatch(/SKILL\.md/);
  });

  it('dedupes by real path, keeping the first mention', () => {
    const r = resolveSkillReferences(
      skillDir,
      '[a](references/alias.md) [b](./references/ok.md) [c](references/ok.md)'
    );
    expect(r.files.map((f) => f.relPath)).toEqual(['references/alias.md']);
  });

  it('never puts escaped content into the prompt', () => {
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '# Skill\n[link](references/escape.md) [up](../outside.md) [ok](references/ok.md)\n'
    );
    const skill = loadSkillPromptBody(skillDir, 'skill');
    const prompt = buildSkillEvalPrompt(skill, CASE);
    expect(prompt).not.toContain('SECRET OUTSIDE');
    expect(prompt).toContain('<skill_reference path="references/ok.md">\n# ok\n</skill_reference>');
    expect(skill.skippedReferences.map((s) => s.ref)).toEqual([
      'references/escape.md',
      '../outside.md',
    ]);
  });
});

describe('reference size cap (shared with SKILL.md, SKILL.md first)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-refs-cap-'));
    fs.mkdirSync(path.join(tmp, 'references'));
    const lines = (tag: string) =>
      Array.from({ length: 50 }, (_, i) => `${tag} line ${String(i).padStart(2, '0')}`).join('\n');
    fs.writeFileSync(path.join(tmp, 'references', 'a.md'), lines('A')); // 499 chars
    fs.writeFileSync(path.join(tmp, 'references', 'b.md'), lines('B'));
    fs.writeFileSync(path.join(tmp, 'references', 'c.md'), lines('C'));
    fs.writeFileSync(
      path.join(tmp, 'SKILL.md'),
      '---\nname: cap\n---\n# Cap skill\nSee [a](references/a.md), [b](references/b.md), [c](references/c.md).\n'
    );
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('includes everything when it fits', () => {
    const s = loadSkillPromptBody(tmp, 'cap', 10_000);
    expect(s.references.map((r) => [r.path, r.truncated])).toEqual([
      ['references/a.md', false],
      ['references/b.md', false],
      ['references/c.md', false],
    ]);
    expect(s.omittedReferences).toEqual([]);
    expect(s.body).not.toMatch(/truncated|omitted/);
  });

  it('truncates then omits references once the shared budget runs out, and says so', () => {
    const s = loadSkillPromptBody(tmp, 'cap', 1000);
    expect(s.truncated).toBe(false); // SKILL.md itself fits
    expect(s.references.map((r) => [r.path, r.truncated])).toEqual([
      ['references/a.md', false],
      ['references/b.md', true],
    ]);
    expect(s.omittedReferences).toEqual(['references/c.md']);
    expect(s.body).toMatch(/\[Reference truncated: showing the first \d+ of 499 characters\.\]/);
    expect(s.body).toContain('[Skill references omitted to fit the 1000-character prompt cap: references/c.md]');
    expect(s.body).not.toContain('C line 00');
    // budget: instructions + reference blocks stay within the cap (notes excluded)
    const used = s.instructions.length + s.references.reduce((n, r) => n + r.blockChars, 0);
    expect(used).toBeLessThanOrEqual(1000);
  });

  it('gives SKILL.md priority: a truncated SKILL.md leaves no room for references', () => {
    const s = loadSkillPromptBody(tmp, 'cap', 40);
    expect(s.truncated).toBe(true);
    expect(s.references).toEqual([]);
    expect(s.omittedReferences).toEqual(['references/a.md', 'references/b.md', 'references/c.md']);
  });

  it('is deterministic', () => {
    expect(loadSkillPromptBody(tmp, 'cap', 1000)).toEqual(loadSkillPromptBody(tmp, 'cap', 1000));
  });

  it('folds references into {{skill_body}} for prompt_template', () => {
    const s = loadSkillPromptBody(tmp, 'cap', 10_000);
    const prompt = buildSkillEvalPrompt(s, { ...CASE, prompt_template: '{{skill_body}}' });
    expect(prompt).toBe(s.body);
    expect(prompt).toContain('<skill_reference path="references/c.md">');
  });
});

describe('real skills with referenced files', () => {
  function load(name: string, max?: number) {
    return loadSkillPromptBody(path.join(SKILLS_DIR, name), name, max);
  }

  it('qe-browser: markdown-linked references and backticked schema/config files, in mention order', () => {
    const s = load('qe-browser');
    expect(s.references.map((r) => r.path)).toEqual([
      'references/assertion-kinds.md',
      'references/migration-from-playwright.md',
      'scripts/validate-config.json',
      'schemas/output.json',
    ]);
    const prompt = buildSkillEvalPrompt(s, CASE);
    const ref = normalise(path.join(SKILLS_DIR, 'qe-browser/references/assertion-kinds.md'));
    expect(prompt).toContain(
      `<skill_reference path="references/assertion-kinds.md">\n${ref}\n</skill_reference>`
    );
  });

  it('contract-testing: includes the linked reference only, not unlinked files', () => {
    const s = load('contract-testing');
    const paths = s.references.map((r) => r.path);
    expect(paths).toContain('references/agent-commands.md');
    expect(paths).not.toContain('references/provider-states.md');
    expect(s.body).toContain(normalise(path.join(SKILLS_DIR, 'contract-testing/references/agent-commands.md')));
  });

  it('security-testing: includes its compliance reference', () => {
    const s = load('security-testing');
    expect(s.references.map((r) => r.path)).toContain('references/compliance-agent-commands.md');
  });

  it('qcsd-cicd-swarm: includes all nine step files in order', () => {
    const s = load('qcsd-cicd-swarm');
    const steps = s.references.map((r) => r.path).filter((p) => p.startsWith('steps/'));
    expect(steps).toEqual(
      fs.readdirSync(path.join(SKILLS_DIR, 'qcsd-cicd-swarm/steps')).sort().map((f) => `steps/${f}`)
    );
  });

  it('sibling-skill links stay out of the prompt', () => {
    const s = load('api-testing-patterns');
    expect(s.references.every((r) => !r.path.startsWith('..'))).toBe(true);
    expect(s.skippedReferences.some((r) => r.ref.startsWith('../'))).toBe(true);
  });

  it('qcsd-production-swarm: steps beyond the default cap are truncated or omitted, with a note', () => {
    const s = load('qcsd-production-swarm');
    expect(s.omittedReferences.length + s.references.filter((r) => r.truncated).length).toBeGreaterThan(0);
    expect(s.body).toMatch(/Reference truncated|Skill references omitted/);
  });
});
