/**
 * Skill eval prompt assembly (#1547, eval plan A1 / goal G1).
 *
 * An LLM-mode skill eval must send the skill's own SKILL.md to the model, not a
 * generic prompt. This module reads SKILL.md, strips its frontmatter, appends
 * the files it references (see skill-eval-references.ts), caps the total size
 * deterministically, and combines it with the test case input — or with a
 * per-case `prompt_template` when the eval YAML provides one.
 *
 * Size cap: one combined budget (`maxChars`, default
 * {@link DEFAULT_SKILL_PROMPT_MAX_CHARS}) covers the SKILL.md body plus the
 * reference blocks. SKILL.md has priority; references fill what is left in
 * order of first mention, the last one that partly fits is truncated, and the
 * rest are omitted. Truncation/omission notes are not counted in the budget.
 *
 * @module validation/skill-eval-prompt
 */

import * as fs from 'fs';
import * as path from 'path';
import type { EvalTestCase } from './parallel-eval-runner.js';
import { resolveSkillReferences, type SkippedSkillReference } from './skill-eval-references.js';

/** Default cap on SKILL.md + referenced-file characters placed in the prompt (~8K tokens). */
export const DEFAULT_SKILL_PROMPT_MAX_CHARS = 32_000;

/** A cut only backs off to a line break if that keeps at least this share of the cap. */
const LINE_BOUNDARY_MIN_RATIO = 0.8;

/** A reference is only included if at least this many of its characters fit. */
const MIN_REFERENCE_CHARS = 200;

/** A referenced file as included in the prompt. */
export interface SkillPromptReference {
  /** Path relative to the skill directory. */
  path: string;
  /** Characters in the file after normalisation. */
  chars: number;
  /** Characters of the file included. */
  includedChars: number;
  truncated: boolean;
  /** Budget used by this reference: wrapper tags plus included characters. */
  blockChars: number;
}

/** The skill content that goes into an eval prompt. */
export interface SkillPromptBody {
  skillName: string;
  /**
   * What `{{skill_body}}` expands to: the SKILL.md instructions followed by
   * `<skill_reference path="...">` blocks and any truncation/omission notes.
   */
  body: string;
  /** SKILL.md body only: no frontmatter, LF line endings, capped (with a note if cut). */
  instructions: string;
  /** Whether the SKILL.md body itself was truncated. */
  truncated: boolean;
  /** Character count of the full SKILL.md body before capping. */
  originalChars: number;
  /** Referenced files included (fully or truncated), in order of first mention. */
  references: SkillPromptReference[];
  /** Referenced files left out because the size cap was reached. */
  omittedReferences: string[];
  /** References rejected by confinement/type checks (not mentioned in the prompt). */
  skippedReferences: SkippedSkillReference[];
}

/**
 * Remove a leading BOM, normalise line endings to LF, and drop a YAML
 * frontmatter block (`---` … `---`) at the start of the file.
 * Leading/trailing whitespace of the result is trimmed.
 */
export function stripSkillFrontmatter(raw: string): string {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  return body.trim();
}

/**
 * Cap `body` at `maxChars` characters. Deterministic: the same input always
 * gives the same output. Prefers to cut at a line break, never splits a
 * surrogate pair, and appends a note saying how much was kept.
 */
export function capSkillBody(
  body: string,
  maxChars: number,
  label = 'Skill instructions'
): { text: string; truncated: boolean; originalChars: number; keptChars: number } {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error(`maxChars must be a positive integer, got ${maxChars}`);
  }
  const originalChars = body.length;
  if (originalChars <= maxChars) {
    return { text: body, truncated: false, originalChars, keptChars: originalChars };
  }

  let cut = maxChars;
  const code = body.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // don't end on a high surrogate

  const lastBreak = body.lastIndexOf('\n', cut);
  if (lastBreak >= Math.floor(maxChars * LINE_BOUNDARY_MIN_RATIO)) cut = lastBreak;

  const kept = body.slice(0, cut).trimEnd();
  const note = `[${label} truncated: showing the first ${kept.length} of ${originalChars} characters.]`;
  return { text: `${kept}\n\n${note}`, truncated: true, originalChars, keptChars: kept.length };
}

function normaliseReference(relPath: string, raw: string): string {
  if (relPath.toLowerCase().endsWith('.md')) return stripSkillFrontmatter(raw);
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

function referenceTags(relPath: string): { open: string; close: string } {
  const attr = relPath.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return { open: `<skill_reference path="${attr}">\n`, close: '\n</skill_reference>' };
}

/**
 * Load `<skillDir>/SKILL.md` and the files it references for use in an eval
 * prompt, within one combined budget of `maxChars` (SKILL.md first).
 * Throws if SKILL.md is missing: an eval without the skill would measure a
 * generic prompt, which is what this module exists to prevent.
 */
export function loadSkillPromptBody(
  skillDir: string,
  skillName: string,
  maxChars: number = DEFAULT_SKILL_PROMPT_MAX_CHARS
): SkillPromptBody {
  const skillPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    throw new Error(`SKILL.md not found for skill "${skillName}": ${skillPath}`);
  }
  const body = stripSkillFrontmatter(fs.readFileSync(skillPath, 'utf-8'));
  if (body.length === 0) {
    throw new Error(`SKILL.md for skill "${skillName}" has no body: ${skillPath}`);
  }
  const capped = capSkillBody(body, maxChars);
  const { files, skipped } = resolveSkillReferences(skillDir, body);

  const references: SkillPromptReference[] = [];
  const omittedReferences: string[] = [];
  const blocks: string[] = [];
  let remaining = capped.truncated ? 0 : maxChars - capped.keptChars;

  for (const file of files) {
    const { open, close } = referenceTags(file.relPath);
    const overhead = open.length + close.length;
    if (remaining < overhead + MIN_REFERENCE_CHARS) {
      omittedReferences.push(file.relPath);
      continue;
    }
    const content = normaliseReference(file.relPath, fs.readFileSync(file.absPath, 'utf-8'));
    const fitted = capSkillBody(content || '(empty file)', remaining - overhead, 'Reference');
    const blockChars = overhead + fitted.keptChars;
    remaining -= blockChars;
    blocks.push(`${open}${fitted.text}${close}`);
    references.push({
      path: file.relPath,
      chars: fitted.originalChars,
      includedChars: fitted.keptChars,
      truncated: fitted.truncated,
      blockChars,
    });
  }

  const parts = [capped.text, ...blocks];
  if (omittedReferences.length > 0) {
    parts.push(
      `[Skill references omitted to fit the ${maxChars}-character prompt cap: ${omittedReferences.join(', ')}]`
    );
  }

  return {
    skillName,
    body: parts.join('\n\n'),
    instructions: capped.text,
    truncated: capped.truncated,
    originalChars: capped.originalChars,
    references,
    omittedReferences,
    skippedReferences: skipped,
  };
}

type PlaceholderValues = Record<string, string>;

/** Placeholders a `prompt_template` may use. */
export const PROMPT_TEMPLATE_PLACEHOLDERS = [
  'skill_name',
  'skill_body',
  'description',
  'prompt',
  'code',
  'language',
  'file_path',
  'url',
  'context',
] as const;

function formatContext(context: Record<string, unknown> | undefined): string {
  if (!context) return '';
  return Object.keys(context)
    .sort()
    .filter((k) => context[k] !== undefined && context[k] !== null && context[k] !== '')
    .map((k) => {
      const v = context[k];
      return `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`;
    })
    .join('\n');
}

function placeholderValues(skill: SkillPromptBody, testCase: EvalTestCase): PlaceholderValues {
  const input = testCase.input ?? ({} as EvalTestCase['input']);
  const context = (input.context ?? {}) as Record<string, unknown>;
  return {
    skill_name: skill.skillName,
    skill_body: skill.body,
    description: (context.description as string | undefined) ?? testCase.description ?? '',
    prompt: input.prompt ?? '',
    code: input.code ?? '',
    language: (context.language as string | undefined) ?? '',
    file_path: input.file_path ?? '',
    url: input.url ?? '',
    context: formatContext(context),
  };
}

const PLACEHOLDER_RE = /\{\{\s*([a-z_]+)\s*\}\}/g;

function renderTemplate(template: string, values: PlaceholderValues, caseId: string): string {
  const allowed = new Set<string>(PROMPT_TEMPLATE_PLACEHOLDERS);
  const used = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER_RE)) used.add(m[1]);

  const unknown = [...used].filter((p) => !allowed.has(p));
  if (unknown.length > 0) {
    throw new Error(
      `prompt_template for ${caseId} uses unknown placeholder(s): ${unknown.join(', ')}. ` +
        `Allowed: ${PROMPT_TEMPLATE_PLACEHOLDERS.join(', ')}`
    );
  }
  if (!used.has('skill_body')) {
    throw new Error(
      `prompt_template for ${caseId} must include {{skill_body}} so the eval measures the skill`
    );
  }
  // Single pass: substituted values are never re-scanned for placeholders.
  return template.replace(PLACEHOLDER_RE, (_, name: string) => values[name]);
}

/**
 * Build the prompt for one eval case: the skill's SKILL.md body as skill
 * context, then the case input. A per-case `prompt_template` replaces the
 * default layout but must still include `{{skill_body}}`.
 */
export function buildSkillEvalPrompt(skill: SkillPromptBody, testCase: EvalTestCase): string {
  const values = placeholderValues(skill, testCase);
  if (typeof testCase.prompt_template === 'string') {
    return renderTemplate(testCase.prompt_template, values, testCase.id);
  }

  const sections: string[] = [
    `You are running the "${skill.skillName}" skill. Follow its instructions below to complete the task.`,
    `<skill_instructions>\n${skill.body}\n</skill_instructions>`,
  ];
  const task: string[] = [];
  if (values.description) task.push(`Task: ${values.description}`);
  if (values.prompt) task.push(values.prompt);
  if (values.context) task.push(`Context:\n${values.context}`);
  if (values.file_path) task.push(`File: ${values.file_path}`);
  if (values.url) task.push(`URL: ${values.url}`);
  if (values.code) {
    const lang = values.language.replace(/[^A-Za-z0-9_+-]/g, '');
    // Fence longer than any backtick run in the code, so the code can't close it.
    const longestRun = Math.max(2, ...(values.code.match(/`+/g) ?? []).map((r) => r.length));
    const fence = '`'.repeat(longestRun + 1);
    task.push(`Input:\n${fence}${lang}\n${values.code}\n${fence}`);
  }
  if (task.length > 0) sections.push(task.join('\n\n'));
  return sections.join('\n\n');
}
