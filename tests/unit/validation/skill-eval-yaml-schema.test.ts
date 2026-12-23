/**
 * #1544 (eval plan A0), #1591: every skill eval YAML must validate against its
 * schema, so schema drift is caught in `npm test` instead of at eval time.
 *
 * Covers every `evals/*.yaml|yml` under `.claude/skills/<skill>/`, the shipped
 * copies under `assets/skills/<skill>/` and the fleet plugin's skills.
 *
 * LLM-graded suites validate against skill-eval.schema.json. Command-mode
 * suites (cases with `input.command`, run by src/validation/command-eval-runner.ts)
 * validate against skill-command-eval.schema.json. A suite must be one or the
 * other: mixing command and prompt cases is an error.
 *
 * The schemas have one source of truth, `.claude/skills/.validation/schemas/`;
 * every file there has `assets/` and `docs/schemas/` copies that must be
 * byte-identical to it (line endings included), and a copy with no source is
 * an error (#1689).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

const ROOT = path.resolve(__dirname, '../../..');
const SCHEMA_DIR = '.claude/skills/.validation/schemas';
const SCHEMA_COPIES = ['assets/skills/.validation/schemas', 'docs/schemas'];
const listJson = (dir: string) =>
  fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.json')).sort();
const SCHEMA_FILES = listJson(SCHEMA_DIR);
const SKILL_ROOTS = ['.claude/skills', 'assets/skills', 'plugins/agentic-qe-fleet/skills'];

interface EvalFile {
  rel: string; // e.g. .claude/skills/foo/evals/foo.yaml
  key: string; // e.g. foo/foo.yaml
}

function findEvalFiles(): EvalFile[] {
  const out: EvalFile[] = [];
  for (const base of SKILL_ROOTS) {
    const dir = path.join(ROOT, base);
    if (!fs.existsSync(dir)) continue;
    for (const skill of fs.readdirSync(dir).sort()) {
      const evalDir = path.join(dir, skill, 'evals');
      if (!fs.existsSync(evalDir) || !fs.statSync(evalDir).isDirectory()) continue;
      for (const f of fs.readdirSync(evalDir).sort()) {
        if (!/\.ya?ml$/.test(f)) continue;
        out.push({ rel: path.join(base, skill, 'evals', f), key: `${skill}/${f}` });
      }
    }
  }
  return out;
}

type Doc = { test_cases?: Array<{ input?: { command?: unknown } }> };
const hasCommand = (tc: { input?: { command?: unknown } }) => typeof tc?.input?.command === 'string';
function isCommandSuite(doc: Doc): boolean {
  return (doc?.test_cases ?? []).some(hasCommand);
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(ROOT, SCHEMA_DIR, f), 'utf8'));
const validatePrompt = ajv.compile(load('skill-eval.schema.json'));
const validateCommand = ajv.compile(load('skill-command-eval.schema.json'));
const files = findEvalFiles();
const parsed = files.map((f) => ({
  ...f,
  doc: YAML.parse(fs.readFileSync(path.join(ROOT, f.rel), 'utf8')),
}));
const schemaSuites = parsed.filter((p) => !isCommandSuite(p.doc));
const commandSuites = parsed.filter((p) => isCommandSuite(p.doc));

function errorsFor(validate: typeof validatePrompt, doc: unknown): string[] {
  return validate(doc)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}

describe('skill validation schema copies', () => {
  it('should_coverEverySourceSchema', () => {
    expect(SCHEMA_FILES).toEqual(
      expect.arrayContaining([
        'skill-eval.schema.json',
        'skill-command-eval.schema.json',
        'skill-frontmatter.schema.json',
        'skill-output-meta.schema.json',
        'skill-output.template.json',
      ])
    );
  });

  it.each(SCHEMA_COPIES.flatMap((dir) => SCHEMA_FILES.map((f) => [path.join(dir, f), f])))(
    'should_beByteIdenticalToSource_%s',
    (copy, file) => {
      const copyPath = path.join(ROOT, copy);
      expect(fs.existsSync(copyPath), `${copy} is missing`).toBe(true);
      const actual = fs.readFileSync(copyPath);
      const expected = fs.readFileSync(path.join(ROOT, SCHEMA_DIR, file));
      // Compare bytes, not decoded text, so a CRLF/LF flip is a failure too.
      expect(actual.equals(expected), `${copy} differs from ${SCHEMA_DIR}/${file}`).toBe(true);
    }
  );

  it.each(SCHEMA_COPIES)('should_haveNoCopyWithoutSource_%s', (dir) => {
    const orphans = listJson(dir).filter((f) => !SCHEMA_FILES.includes(f));
    expect(orphans).toEqual([]);
  });
});

describe('skill eval YAMLs vs their schemas', () => {
  it('should_findEvalFiles_inBothSkillTrees', () => {
    expect(files.some((f) => f.rel.startsWith('.claude/skills/'))).toBe(true);
    expect(files.some((f) => f.rel.startsWith('assets/skills/'))).toBe(true);
    expect(schemaSuites.length).toBeGreaterThan(40);
    expect(commandSuites.map((s) => s.key)).toEqual(
      expect.arrayContaining(['qe-browser/qe-browser.yaml', 'qe-court/qe-court.yaml'])
    );
  });

  it.each(schemaSuites.map((s) => [s.rel, s.doc]))('should_validate_%s', (_rel, doc) => {
    expect(errorsFor(validatePrompt, doc)).toEqual([]);
  });

  it.each(commandSuites.map((s) => [s.rel, s.doc]))(
    'should_validateCommandSuite_%s',
    (_rel, doc) => {
      expect(errorsFor(validateCommand, doc)).toEqual([]);
      expect((doc as Doc).test_cases?.every(hasCommand)).toBe(true);
    }
  );

  it('should_matchSkillField_toDirectoryName', () => {
    const mismatched = parsed
      .filter((p) => p.doc?.skill !== path.basename(path.dirname(path.dirname(p.rel))))
      .map((p) => `${p.rel}: skill=${p.doc?.skill}`);
    expect(mismatched).toEqual([]);
  });

  it('should_rejectCommandSuite_withUnknownAssertion', () => {
    const doc = {
      skill: 'x',
      version: '1.0.0',
      test_cases: [{ id: 'a', input: { command: 'true' }, expected: { exit_codee: 0 } }],
    };
    expect(errorsFor(validateCommand, doc).join('\n')).toMatch(/additional properties/);
  });

  it.each(['serious', 'moderate', 'minor'])('should_acceptAxeSeverity_%s', (severity) => {
    const doc = {
      skill: 'x',
      version: '1.0.0',
      test_cases: [
        { id: 'tc001_x', description: 'd', input: { code: 'x' }, expected_output: { severity_classification: severity } },
      ],
      success_criteria: { pass_rate: 1 },
    };
    expect(errorsFor(validatePrompt, doc)).toEqual([]);
  });

  it('should_acceptRelativeFixtureUrl_ciEnvironment_andSeriousSeverity', () => {
    const doc = {
      skill: 'x',
      version: '1.0.0',
      test_cases: [
        {
          id: 'tc001_x',
          description: 'd',
          input: { url: 'fixtures/page.html', context: { environment: 'ci' } },
          expected_output: { severity_classification: 'serious' },
        },
      ],
      success_criteria: { pass_rate: 1 },
    };
    expect(errorsFor(validatePrompt, doc)).toEqual([]);
  });
});
