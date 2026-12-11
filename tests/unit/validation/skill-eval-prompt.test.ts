/**
 * #1547 (eval plan A1, goal G1): the eval prompt must carry the skill's own
 * SKILL.md body, not a hard-coded accessibility/WCAG prompt.
 */
import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SKILL_PROMPT_MAX_CHARS,
  buildSkillEvalPrompt,
  capSkillBody,
  loadSkillPromptBody,
  stripSkillFrontmatter,
} from '../../../src/validation/skill-eval-prompt.js';
import {
  createParallelEvalRunner,
  type EvalSuite,
  type EvalTestCase,
  type LLMExecutor,
} from '../../../src/validation/parallel-eval-runner.js';
import type { SkillValidationLearner } from '../../../src/learning/skill-validation-learner.js';
import { hasInputValue } from '../../../src/validation/skill-eval-input.js';
import YAML from 'yaml';

const ROOT = path.resolve(__dirname, '../../..');
const SKILLS_DIR = path.join(ROOT, '.claude/skills');

// The old hard-coded prompt's signature lines.
const OLD_PROMPT_MARKERS = [
  'for accessibility issues',
  'WCAG Level:',
  'WCAG success criteria violated',
];

function testCase(overrides: Partial<EvalTestCase> = {}): EvalTestCase {
  return {
    id: 'tc001_example',
    description: 'Find the bug in this function',
    category: 'core',
    priority: 'high',
    input: {
      code: 'function add(a, b) { return a - b; }',
      context: { language: 'javascript' },
    },
    expected_output: { must_contain: ['add'] },
    ...overrides,
  };
}

describe('stripSkillFrontmatter', () => {
  it('removes YAML frontmatter', () => {
    expect(stripSkillFrontmatter('---\nname: x\n---\n# Body\ntext\n')).toBe('# Body\ntext');
  });

  it('handles CRLF line endings and normalises them to LF', () => {
    expect(stripSkillFrontmatter('---\r\nname: x\r\n---\r\n# Body\r\ntext\r\n')).toBe(
      '# Body\ntext'
    );
  });

  it('handles a leading BOM', () => {
    expect(stripSkillFrontmatter('\uFEFF---\nname: x\n---\n# Body\n')).toBe('# Body');
  });

  it('leaves a file without frontmatter intact (BOM stripped)', () => {
    expect(stripSkillFrontmatter('\uFEFF# Title\n\n---\n\nmore\n')).toBe('# Title\n\n---\n\nmore');
  });

  it('does not treat an unterminated frontmatter block as frontmatter', () => {
    expect(stripSkillFrontmatter('---\nname: x\nno end')).toBe('---\nname: x\nno end');
  });
});

describe('capSkillBody', () => {
  it('returns the body unchanged when within the cap', () => {
    const r = capSkillBody('short body', 100);
    expect(r).toEqual({ text: 'short body', truncated: false, originalChars: 10, keptChars: 10 });
  });

  it('truncates deterministically and says so', () => {
    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const a = capSkillBody(body, 300);
    const b = capSkillBody(body, 300);
    expect(a).toEqual(b);
    expect(a.truncated).toBe(true);
    expect(a.originalChars).toBe(body.length);
    const [kept] = a.text.split('\n\n[Skill instructions truncated');
    expect(kept.length).toBeLessThanOrEqual(300);
    expect(body.startsWith(kept)).toBe(true);
    // cut lands on a line boundary
    expect(body[kept.length]).toBe('\n');
    expect(a.text).toMatch(/truncated: showing the first \d+ of \d+ characters/);
  });

  it('never splits a surrogate pair', () => {
    const body = 'a'.repeat(9) + '\u{1F600}' + 'b'.repeat(50);
    const r = capSkillBody(body, 10);
    const [kept] = r.text.split('\n\n[Skill instructions truncated');
    expect(kept).toBe('a'.repeat(9));
  });

  it('rejects a non-positive cap', () => {
    expect(() => capSkillBody('x', 0)).toThrow();
  });
});

describe('loadSkillPromptBody', () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('throws when SKILL.md is missing instead of falling back to a generic prompt', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-prompt-'));
    fs.mkdirSync(path.join(tmp, 'ghost'));
    expect(() => loadSkillPromptBody(path.join(tmp, 'ghost'), 'ghost')).toThrow(/SKILL\.md/);
  });

  it('reads a CRLF + BOM SKILL.md and strips frontmatter', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-prompt-'));
    fs.writeFileSync(
      path.join(tmp, 'SKILL.md'),
      '\uFEFF---\r\nname: demo\r\n---\r\n# Demo skill\r\nDo the thing.\r\n'
    );
    const s = loadSkillPromptBody(tmp, 'demo');
    expect(s).toMatchObject({ skillName: 'demo', body: '# Demo skill\nDo the thing.', truncated: false });
  });

  it('defaults to DEFAULT_SKILL_PROMPT_MAX_CHARS', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-prompt-'));
    fs.writeFileSync(path.join(tmp, 'SKILL.md'), 'x'.repeat(DEFAULT_SKILL_PROMPT_MAX_CHARS + 10));
    const s = loadSkillPromptBody(tmp, 'big');
    expect(s.truncated).toBe(true);
    expect(s.originalChars).toBe(DEFAULT_SKILL_PROMPT_MAX_CHARS + 10);
  });
});

describe('buildSkillEvalPrompt with real skills', () => {
  const skills = ['security-testing', 'api-testing-patterns', 'mutation-testing', 'contract-testing'];

  for (const name of skills) {
    it(`${name}: prompt carries its SKILL.md body and no hard-coded WCAG text`, () => {
      const skill = loadSkillPromptBody(path.join(SKILLS_DIR, name), name);
      const raw = fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
      const prompt = buildSkillEvalPrompt(skill, testCase());

      expect(skill.body.length).toBeGreaterThan(200);
      expect(prompt).toContain(skill.body);
      // body really is the file minus frontmatter
      expect(raw.replace(/\r\n/g, '\n')).toContain(skill.instructions.split('\n\n[Skill instructions truncated')[0]);
      const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(raw.replace(/\r\n/g, '\n'))?.[0];
      expect(frontmatter).toBeDefined();
      expect(prompt).not.toContain(frontmatter);
      expect(prompt).toContain(`"${name}"`);
      expect(prompt).toContain('function add(a, b) { return a - b; }');
      expect(prompt).toContain('Find the bug in this function');
      for (const marker of OLD_PROMPT_MARKERS) expect(prompt).not.toContain(marker);
      if (!raw.includes('WCAG')) expect(prompt).not.toContain('WCAG');
    });
  }

  it('different skills give different prompts for the same case', () => {
    const prompts = skills.map((n) =>
      buildSkillEvalPrompt(loadSkillPromptBody(path.join(SKILLS_DIR, n), n), testCase())
    );
    expect(new Set(prompts).size).toBe(skills.length);
  });

  it('a truncated skill body says it was truncated', () => {
    const name = 'a11y-ally'; // largest SKILL.md in the repo
    const skill = loadSkillPromptBody(path.join(SKILLS_DIR, name), name, 4000);
    expect(skill.truncated).toBe(true);
    expect(buildSkillEvalPrompt(skill, testCase())).toMatch(/Skill instructions truncated/);
  });
});

describe('buildSkillEvalPrompt input handling', () => {
  const skill = { skillName: 'demo', body: '# Demo\nRules.', truncated: false, originalChars: 13 };

  it('includes input.prompt, file_path, url and context fields', () => {
    const prompt = buildSkillEvalPrompt(
      skill,
      testCase({
        input: {
          prompt: 'Write a contract test for GET /users',
          file_path: 'src/users.ts',
          url: 'https://example.test/api',
          context: { framework: 'pact', environment: 'staging' },
        },
      })
    );
    expect(prompt).toContain('Write a contract test for GET /users');
    expect(prompt).toContain('src/users.ts');
    expect(prompt).toContain('https://example.test/api');
    expect(prompt).toContain('framework: pact');
    expect(prompt).toContain('environment: staging');
    expect(prompt).not.toContain('```');
  });

  it('is deterministic', () => {
    expect(buildSkillEvalPrompt(skill, testCase())).toBe(buildSkillEvalPrompt(skill, testCase()));
  });
});

describe('prompt_template override', () => {
  const skill = { skillName: 'demo', body: '# Demo\nRules.', truncated: false, originalChars: 13 };

  it('renders the per-case template with placeholders', () => {
    const prompt = buildSkillEvalPrompt(
      skill,
      testCase({
        prompt_template:
          'SKILL {{skill_name}}\n{{ skill_body }}\nTASK {{description}}\nLANG {{language}}\nCODE {{code}}\nASK {{prompt}}.',
      })
    );
    expect(prompt).toBe(
      'SKILL demo\n# Demo\nRules.\nTASK Find the bug in this function\nLANG javascript\nCODE function add(a, b) { return a - b; }\nASK .'
    );
  });

  it('rejects an unknown placeholder', () => {
    expect(() =>
      buildSkillEvalPrompt(skill, testCase({ prompt_template: '{{skill_body}} {{nope}}' }))
    ).toThrow(/nope/);
  });

  it('rejects a template that drops the skill body (G1)', () => {
    expect(() =>
      buildSkillEvalPrompt(skill, testCase({ prompt_template: 'Just {{code}}' }))
    ).toThrow(/skill_body/);
  });

  it('does not re-expand placeholders found inside substituted values', () => {
    const prompt = buildSkillEvalPrompt(
      skill,
      testCase({
        input: { code: 'x = "{{skill_body}}"', context: {} },
        prompt_template: '{{skill_body}}|{{code}}',
      })
    );
    expect(prompt).toBe('# Demo\nRules.|x = "{{skill_body}}"');
  });
});

describe('skill-eval.schema.json copies', () => {
  const copies = [
    '.claude/skills/.validation/schemas/skill-eval.schema.json',
    'assets/skills/.validation/schemas/skill-eval.schema.json',
    'docs/schemas/skill-eval.schema.json',
  ];

  for (const rel of copies) {
    it(`${rel} declares an optional string test_case.prompt_template`, () => {
      const schema = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      const tc = schema.$defs.test_case;
      expect(tc.properties.prompt_template.type).toBe('string');
      expect(tc.required).not.toContain('prompt_template');
    });
  }
});

describe('ParallelEvalRunner sends the skill prompt', () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  const learner = {
    recordValidationOutcome: async () => undefined,
  } as unknown as SkillValidationLearner;

  function writeSuite(dir: string, skill: string, withSkillMd: boolean): void {
    fs.mkdirSync(path.join(dir, skill, 'evals'), { recursive: true });
    const suite: EvalSuite = {
      skill,
      version: '1.0.0',
      description: 'demo',
      models_to_test: ['m'],
      test_cases: [testCase()],
      success_criteria: { pass_rate: 0.5, critical_pass_rate: 0.5 },
    };
    fs.writeFileSync(path.join(dir, skill, 'evals', `${skill}.yaml`), JSON.stringify(suite));
    if (withSkillMd) {
      fs.writeFileSync(
        path.join(dir, skill, 'SKILL.md'),
        '---\nname: demo\n---\n# Demo Skill\nAlways check arithmetic operators.\n'
      );
    }
  }

  it('executor receives the SKILL.md body', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-runner-'));
    writeSuite(tmp, 'demo', true);
    const prompts: string[] = [];
    const executor: LLMExecutor = {
      async execute(prompt) {
        prompts.push(prompt);
        return { output: 'add uses subtraction', tokensUsed: 1, durationMs: 1 };
      },
    };
    const runner = createParallelEvalRunner(
      learner,
      { skillsDir: tmp, maxWorkers: 1, retryFailedTests: false },
      executor
    );
    await runner.runEvalParallel('demo', 'm');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('# Demo Skill\nAlways check arithmetic operators.');
    for (const marker of OLD_PROMPT_MARKERS) expect(prompts[0]).not.toContain(marker);
  });

  it('refuses to run when the skill has no SKILL.md', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-runner-'));
    writeSuite(tmp, 'demo', false);
    const executor: LLMExecutor = {
      async execute() {
        throw new Error('should not be called');
      },
    };
    const runner = createParallelEvalRunner(learner, { skillsDir: tmp, maxWorkers: 1 }, executor);
    await expect(runner.runEvalParallel('demo', 'm')).rejects.toThrow(/SKILL\.md/);
  });
});

describe('case input beyond code/prompt/context (#1601 review)', () => {
  const skill = { skillName: 'demo', body: '# Demo\nRules.', instructions: '# Demo\nRules.', truncated: false, originalChars: 13, references: [], omittedReferences: [], skippedReferences: [] };

  function realCase(skillName: string, id: string): EvalTestCase {
    const file = path.join(SKILLS_DIR, skillName, 'evals', `${skillName}.yaml`);
    const doc = YAML.parse(fs.readFileSync(file, 'utf8')) as EvalSuite;
    const tc = doc.test_cases.find((t) => t.id === id);
    if (!tc) throw new Error(`${id} not in ${file}`);
    return tc;
  }

  function realPrompt(skillName: string, id: string): string {
    return buildSkillEvalPrompt(
      loadSkillPromptBody(path.join(SKILLS_DIR, skillName), skillName),
      realCase(skillName, id)
    );
  }

  it('a11y-ally tc001: html and wcag_level reach the prompt', () => {
    const prompt = realPrompt('a11y-ally', 'tc001_wcag_color_contrast');
    expect(prompt).toContain('<div style="color: #999999; background-color: #ffffff;">');
    expect(prompt).toContain('Low contrast text that fails WCAG AA standards');
    expect(prompt).toContain('wcag_level: AA');
    expect(prompt).toContain('URL: https://example.com/test');
  });

  it('pentest-validation tc004: findings and target_url reach the prompt', () => {
    const prompt = realPrompt('pentest-validation', 'tc004_tier2_injection_payload_test');
    expect(prompt).toContain('target_url: https://staging.example.com');
    expect(prompt).toContain('exploitation_tier: 2');
    expect(prompt).toContain('location: src/api/users.ts:45');
    expect(prompt).toContain('pattern: string concatenation in SQL query');
    expect(prompt).toContain('type: sql-injection');
  });

  it('qcsd-production-swarm tc001: telemetry_data and project_type reach the prompt', () => {
    const prompt = realPrompt('qcsd-production-swarm', 'tc001_dora_metrics_analysis');
    expect(prompt).toContain('telemetry_data: Production metrics for v3.6.9 release');
    expect(prompt).toContain('project_type: web_application');
  });

  it('renders extra keys sorted, objects as fenced YAML, and skips empty values', () => {
    const prompt = buildSkillEvalPrompt(
      skill,
      testCase({
        input: {
          zeta: 'last',
          alpha: { b: 2, a: [1, 'two'] },
          empty: '',
          none: null,
          list: [],
          multi: 'line one\nline two',
        },
      })
    );
    const fields = prompt.slice(prompt.indexOf('Input fields:'));
    expect(fields).toBe(
      'Input fields:\nalpha:\n```yaml\na:\n  - 1\n  - two\nb: 2\n```\nmulti:\n```\nline one\nline two\n```\nzeta: last'
    );
  });

  it('caps a huge input value with a note', () => {
    const prompt = buildSkillEvalPrompt(skill, testCase({ input: { blob: 'x'.repeat(40_000) } }));
    expect(prompt).toMatch(/\[Input field "blob" truncated: showing the first 16000 of 40000 characters\.\]/);
    expect(prompt.length).toBeLessThan(20_000);
  });

  it('ignores a non-string context.description instead of rendering [object Object]', () => {
    const prompt = buildSkillEvalPrompt(
      skill,
      testCase({ input: { context: { description: { nested: true } } } })
    );
    expect(prompt).not.toContain('[object Object]');
    expect(prompt).toContain('Task: Find the bug in this function');
    expect(prompt).toContain('nested: true');
  });

  it('{{input}} and {{input.<key>}} placeholders reach extra keys', () => {
    const tc = testCase({
      input: { html: '<img src="a.png">', findings: [{ type: 'xss' }] },
      prompt_template: '{{skill_body}}\nHTML={{input.html}}\nALL:\n{{input}}',
    });
    expect(buildSkillEvalPrompt(skill, tc)).toBe(
      '# Demo\nRules.\nHTML=<img src="a.png">\nALL:\nfindings:\n```yaml\n- type: xss\n```\nhtml: <img src="a.png">'
    );
  });

  it('{{input.<key>}} for a key the case lacks is an error', () => {
    expect(() =>
      buildSkillEvalPrompt(skill, testCase({ prompt_template: '{{skill_body}} {{input.html}}' }))
    ).toThrow(/input\.html/);
  });

  it('every non-empty input value of every LLM-mode eval case reaches the prompt', () => {
    const misses: string[] = [];
    let cases = 0;
    for (const base of ['.claude/skills', 'assets/skills', 'plugins/agentic-qe-fleet/skills']) {
    const dir = path.join(ROOT, base);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      const evalDir = path.join(dir, name, 'evals');
      if (!fs.existsSync(evalDir) || !fs.existsSync(path.join(dir, name, 'SKILL.md'))) continue;
      const loaded = loadSkillPromptBody(path.join(dir, name), name);
      for (const f of fs.readdirSync(evalDir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
        const doc = YAML.parse(fs.readFileSync(path.join(evalDir, f), 'utf8'));
        const tcs: EvalTestCase[] = Array.isArray(doc?.test_cases) ? doc.test_cases : [];
        if (typeof (tcs[0]?.input as { command?: unknown } | undefined)?.command === 'string') continue;
        for (const tc of tcs) {
          if (typeof tc.prompt_template === 'string') continue;
          cases++;
          const prompt = buildSkillEvalPrompt(loaded, tc);
          // Known keys get their own section headers; extra keys are named in the prompt.
          const known = ['code', 'prompt', 'file_path', 'url', 'context'];
          const values = Object.entries((tc.input ?? {}) as Record<string, unknown>)
            .filter(([, x]) => hasInputValue(x))
            .flatMap(([k, x]) => (known.includes(k) ? leaves(x) : [k, ...leaves(x)]));
          for (const leaf of values) {
            for (const line of leaf.split('\n').map((l) => l.trim()).filter(Boolean)) {
              if (!prompt.includes(line)) misses.push(`${base}/${name}/${f} ${tc.id}: ${line.slice(0, 60)}`);
            }
          }
        }
      }
    }
    }
    expect(cases).toBeGreaterThan(1000);
    expect(misses).toEqual([]);
  });
});

/** Every scalar leaf of `v` as text (keys of objects included). */
function leaves(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.flatMap(leaves);
  if (typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) =>
      hasInputValue(x) ? [k, ...leaves(x)] : []
    );
  }
  return [String(v)];
}
