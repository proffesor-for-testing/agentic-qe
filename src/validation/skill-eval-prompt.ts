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
 * rest are omitted. Separators and truncation/omission notes count toward the
 * cap, so the assembled skill body is never longer than `maxChars`.
 *
 * @module validation/skill-eval-prompt
 */

import * as fs from 'fs';
import * as path from 'path';
import type { EvalTestCase } from './parallel-eval-runner.js';
import { resolveSkillReferences, type SkippedSkillReference } from './skill-eval-references.js';
import {
  fenceBlock,
  hasInputValue,
  inputValueText,
  renderExtraInput,
  renderFields,
  renderInputField,
} from './skill-eval-input.js';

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
  /** Characters this reference adds to the body: separator, wrapper tags, content and any note. */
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

const SEPARATOR = '\n\n';

/** Room kept for a "[... truncated: showing the first N of M characters.]" note and its separator. */
const TRUNCATION_NOTE_RESERVE = 120;

/** An omission note longer than this (or a quarter of the cap) lists a count instead of the paths. */
const MAX_OMISSION_NOTE_CHARS = 1000;

/** Smallest accepted combined cap. */
export const MIN_SKILL_PROMPT_MAX_CHARS = 1000;

function omissionNote(paths: readonly string[], maxChars: number): string {
  if (paths.length === 0) return '';
  const head = `[Skill references omitted to fit the ${maxChars}-character prompt cap: `;
  const listed = `${head}${paths.join(', ')}]`;
  const limit = Math.min(MAX_OMISSION_NOTE_CHARS, Math.floor(maxChars / 4));
  return listed.length <= limit ? listed : `${head}${paths.length} files]`;
}

/** Characters an omission note listing `paths` takes, with its separator. */
function omissionCost(paths: readonly string[], maxChars: number): number {
  return paths.length === 0 ? 0 : SEPARATOR.length + omissionNote(paths, maxChars).length;
}

/**
 * Load `<skillDir>/SKILL.md` and the files it references for use in an eval
 * prompt, within one combined budget of `maxChars` (SKILL.md first). The
 * returned `body` — SKILL.md, reference blocks, separators and every
 * truncation/omission note — is never longer than `maxChars`.
 * Throws if SKILL.md is missing: an eval without the skill would measure a
 * generic prompt, which is what this module exists to prevent.
 */
export function loadSkillPromptBody(
  skillDir: string,
  skillName: string,
  maxChars: number = DEFAULT_SKILL_PROMPT_MAX_CHARS
): SkillPromptBody {
  if (!Number.isInteger(maxChars) || maxChars < MIN_SKILL_PROMPT_MAX_CHARS) {
    throw new Error(
      `skill prompt cap must be an integer >= ${MIN_SKILL_PROMPT_MAX_CHARS}, got ${maxChars}`
    );
  }
  const skillPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    throw new Error(`SKILL.md not found for skill "${skillName}": ${skillPath}`);
  }
  const body = stripSkillFrontmatter(fs.readFileSync(skillPath, 'utf-8'));
  if (body.length === 0) {
    throw new Error(`SKILL.md for skill "${skillName}" has no body: ${skillPath}`);
  }
  const { files, skipped } = resolveSkillReferences(skillDir, body);
  const allPaths = files.map((f) => f.relPath);

  // SKILL.md first. Space for an omission note naming every reference is kept
  // back so the body stays within the cap even when no reference fits.
  const instructionBudget = maxChars - omissionCost(allPaths, maxChars);
  const capped =
    body.length <= instructionBudget
      ? capSkillBody(body, instructionBudget)
      : capSkillBody(body, instructionBudget - TRUNCATION_NOTE_RESERVE);

  const references: SkillPromptReference[] = [];
  const omittedReferences: string[] = [];
  const blocks: string[] = [];
  let remaining = maxChars - capped.text.length;

  files.forEach((file, index) => {
    // Keep room for a note naming everything that may still be omitted.
    const reserve = omissionCost([...omittedReferences, ...allPaths.slice(index + 1)], maxChars);
    const { open, close } = referenceTags(file.relPath);
    const fixed = SEPARATOR.length + open.length + close.length;
    const room = remaining - reserve - fixed;
    const content = normaliseReference(file.relPath, file.content) || '(empty file)';
    const fits = content.length <= room;
    if (capped.truncated || (!fits && room - TRUNCATION_NOTE_RESERVE < MIN_REFERENCE_CHARS)) {
      omittedReferences.push(file.relPath);
      return;
    }
    const fitted = capSkillBody(content, fits ? room : room - TRUNCATION_NOTE_RESERVE, 'Reference');
    const block = `${open}${fitted.text}${close}`;
    remaining -= SEPARATOR.length + block.length;
    blocks.push(block);
    references.push({
      path: file.relPath,
      chars: fitted.originalChars,
      includedChars: fitted.keptChars,
      truncated: fitted.truncated,
      blockChars: SEPARATOR.length + block.length,
    });
  });

  const parts = [capped.text, ...blocks];
  const note = omissionNote(omittedReferences, maxChars);
  if (note) parts.push(note);

  return {
    skillName,
    body: parts.join(SEPARATOR),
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
  'input',
] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Text of an input value for the prompt ('' when empty). */
function asText(v: unknown): string {
  return hasInputValue(v) ? inputValueText(v).text : '';
}

function contextText(context: unknown): string {
  if (isPlainObject(context)) return renderFields(context);
  return hasInputValue(context) ? renderInputField('context', context) : '';
}

function placeholderValues(skill: SkillPromptBody, testCase: EvalTestCase): PlaceholderValues {
  const input = (isPlainObject(testCase.input) ? testCase.input : {}) as Record<string, unknown>;
  const context = input.context;
  const ctx = isPlainObject(context) ? context : {};
  const ctxDescription = typeof ctx.description === 'string' ? ctx.description.trim() : '';
  const caseDescription = typeof testCase.description === 'string' ? testCase.description : '';
  return {
    skill_name: skill.skillName,
    skill_body: skill.body,
    description: ctxDescription || caseDescription,
    prompt: asText(input.prompt),
    code: asText(input.code),
    language: typeof ctx.language === 'string' ? ctx.language : '',
    file_path: asText(input.file_path),
    url: asText(input.url),
    context: contextText(context),
    input: renderExtraInput(input),
  };
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\s*\}\}/g;
const INPUT_KEY_PREFIX = 'input.';

function renderTemplate(
  template: string,
  values: PlaceholderValues,
  testCase: EvalTestCase
): string {
  const caseId = testCase.id;
  const input = (isPlainObject(testCase.input) ? testCase.input : {}) as Record<string, unknown>;
  const allowed = new Set<string>(PROMPT_TEMPLATE_PLACEHOLDERS);
  const used = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER_RE)) used.add(m[1]);

  const unknown = [...used].filter(
    (p) => !allowed.has(p) && !(p.startsWith(INPUT_KEY_PREFIX) && p.length > INPUT_KEY_PREFIX.length)
  );
  if (unknown.length > 0) {
    throw new Error(
      `prompt_template for ${caseId} uses unknown placeholder(s): ${unknown.join(', ')}. ` +
        `Allowed: ${PROMPT_TEMPLATE_PLACEHOLDERS.join(', ')}, input.<key>`
    );
  }
  const missing = [...used]
    .filter((p) => p.startsWith(INPUT_KEY_PREFIX))
    .filter((p) => !Object.prototype.hasOwnProperty.call(input, p.slice(INPUT_KEY_PREFIX.length)));
  if (missing.length > 0) {
    throw new Error(
      `prompt_template for ${caseId} names input key(s) the case does not have: ${missing.join(', ')}`
    );
  }
  if (!used.has('skill_body')) {
    throw new Error(
      `prompt_template for ${caseId} must include {{skill_body}} so the eval measures the skill`
    );
  }
  // Single pass: substituted values are never re-scanned for placeholders.
  return template.replace(PLACEHOLDER_RE, (_, name: string) =>
    name.startsWith(INPUT_KEY_PREFIX) ? asText(input[name.slice(INPUT_KEY_PREFIX.length)]) : values[name]
  );
}

/**
 * Build the prompt for one eval case: the skill's SKILL.md body (with its
 * referenced files) as skill context, then the case input. Every non-empty
 * input key reaches the prompt: code, prompt, file_path, url and context in
 * their own sections, all other keys under "Input fields" (sorted by key).
 * A per-case `prompt_template` replaces the default layout but must still
 * include `{{skill_body}}`.
 */
export function buildSkillEvalPrompt(skill: SkillPromptBody, testCase: EvalTestCase): string {
  const values = placeholderValues(skill, testCase);
  if (typeof testCase.prompt_template === 'string') {
    return renderTemplate(testCase.prompt_template, values, testCase);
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
  if (values.input) task.push(`Input fields:\n${values.input}`);
  if (values.code) task.push(`Input:\n${fenceBlock(values.code, values.language)}`);
  if (task.length > 0) sections.push(task.join('\n\n'));
  return sections.join('\n\n');
}
