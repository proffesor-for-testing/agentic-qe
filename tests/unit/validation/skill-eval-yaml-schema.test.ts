/**
 * #1544 (eval plan A0): every skill eval YAML must validate against
 * skill-eval.schema.json, so schema drift is caught in `npm test` instead of
 * at eval time.
 *
 * Covers every `evals/*.yaml|yml` under `.claude/skills/<skill>/` and the
 * shipped copies under `assets/skills/<skill>/`.
 *
 * Command-mode suites (first case has `input.command`, run by
 * src/validation/command-eval-runner.ts) are a different format that
 * skill-eval.schema.json does not describe; they get a structural check instead.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

const ROOT = path.resolve(__dirname, '../../..');
const SCHEMA_PATH = path.join(ROOT, '.claude/skills/.validation/schemas/skill-eval.schema.json');
const SKILL_ROOTS = ['.claude/skills', 'assets/skills', 'plugins/agentic-qe-fleet/skills'];

/**
 * Known schema violations, keyed by `<skill>/<file>`. Each needs a content
 * decision rather than a mechanical fix, so they are tracked here explicitly.
 * The test fails if a listed file starts validating (remove it) or if any
 * unlisted file fails.
 */
const KNOWN_INVALID: Record<string, string> = {
  'accessibility-testing/accessibility-testing.yaml':
    'expected_output.severity_classification uses axe-core "serious", not in the schema enum',
  'contract-testing/contract-testing.yaml':
    'input.context.environment is "ci", not in the schema enum (development|staging|production)',
  'testability-scoring/testability-scoring.yaml':
    'input.url is a relative fixture path, schema requires format "uri"',
};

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

function isCommandSuite(doc: { test_cases?: Array<{ input?: { command?: unknown } }> }): boolean {
  return typeof doc?.test_cases?.[0]?.input?.command === 'string';
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')));
const files = findEvalFiles();
const parsed = files.map((f) => ({
  ...f,
  doc: YAML.parse(fs.readFileSync(path.join(ROOT, f.rel), 'utf8')),
}));
const schemaSuites = parsed.filter((p) => !isCommandSuite(p.doc));
const commandSuites = parsed.filter((p) => isCommandSuite(p.doc));

function errorsFor(doc: unknown): string[] {
  return validate(doc)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}

describe('skill eval YAMLs vs skill-eval.schema.json', () => {
  it('should_findEvalFiles_inBothSkillTrees', () => {
    expect(files.some((f) => f.rel.startsWith('.claude/skills/'))).toBe(true);
    expect(files.some((f) => f.rel.startsWith('assets/skills/'))).toBe(true);
    expect(schemaSuites.length).toBeGreaterThan(40);
  });

  it.each(schemaSuites.filter((s) => !(s.key in KNOWN_INVALID)).map((s) => [s.rel, s.doc]))(
    'should_validate_%s',
    (_rel, doc) => {
      expect(errorsFor(doc)).toEqual([]);
    }
  );

  it.each(Object.entries(KNOWN_INVALID))(
    'should_stillFail_knownInvalid_%s (remove from KNOWN_INVALID once fixed)',
    (key) => {
      const copies = schemaSuites.filter((s) => s.key === key);
      expect(copies.length).toBeGreaterThan(0);
      for (const c of copies) expect(errorsFor(c.doc).length).toBeGreaterThan(0);
    }
  );

  it('should_matchSkillField_toDirectoryName', () => {
    const mismatched = parsed
      .filter((p) => p.doc?.skill !== path.basename(path.dirname(path.dirname(p.rel))))
      .map((p) => `${p.rel}: skill=${p.doc?.skill}`);
    expect(mismatched).toEqual([]);
  });

  it.each(commandSuites.map((s) => [s.rel, s.doc]))(
    'should_haveCommandSuiteShape_%s',
    (_rel, doc) => {
      expect(typeof doc.skill).toBe('string');
      expect(typeof doc.version).toBe('string');
      expect(Array.isArray(doc.test_cases)).toBe(true);
      for (const tc of doc.test_cases) {
        expect(typeof tc.id).toBe('string');
        expect(typeof tc.input?.command).toBe('string');
        expect(tc.expected).toBeTypeOf('object');
      }
    }
  );
});
