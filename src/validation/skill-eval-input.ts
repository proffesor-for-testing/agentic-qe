/**
 * Render an eval case's input for the skill eval prompt (#1547).
 *
 * Eval YAMLs keep case data under many keys besides `code`/`prompt`/`context`
 * (html, findings, target_url, telemetry_data, scenario, metrics, ...). Every
 * non-empty input value must reach the model, so keys outside the known ones
 * are rendered too, sorted by key: short single-line scalars inline as
 * `key: value`, everything else in a fenced block (objects and arrays as YAML
 * with sorted keys). Each value is capped at {@link MAX_INPUT_VALUE_CHARS}
 * with a truncation note.
 *
 * @module validation/skill-eval-input
 */

import * as yaml from 'yaml';

/** Input keys the prompt renders in their own sections. */
export const KNOWN_INPUT_KEYS: readonly string[] = ['code', 'prompt', 'file_path', 'url', 'context'];

/** Per-value cap for rendered input fields. */
export const MAX_INPUT_VALUE_CHARS = 16_000;

/** Scalars up to this length without line breaks render inline. */
const INLINE_MAX_CHARS = 200;

/** Is `v` worth rendering (not null/undefined/empty string/empty object or array)? */
export function hasInputValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
}

/** Fence `text` with more backticks than any run inside it. */
export function fenceBlock(text: string, lang = ''): string {
  const longestRun = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(longestRun + 1);
  const safeLang = lang.replace(/[^A-Za-z0-9_+-]/g, '');
  return `${fence}${safeLang}\n${text}\n${fence}`;
}

/** Text form of one value: strings as-is, other scalars via String(), objects/arrays as sorted YAML. */
export function inputValueText(v: unknown): { text: string; lang: string } {
  if (typeof v === 'string') return { text: v.replace(/\r\n?/g, '\n'), lang: '' };
  if (typeof v !== 'object' || v === null) return { text: String(v), lang: '' };
  const text = yaml
    .stringify(v, { sortMapEntries: true, lineWidth: 0, minContentWidth: 0 })
    .trimEnd();
  return { text, lang: 'yaml' };
}

function capValue(text: string, label: string): { text: string; note: string } {
  if (text.length <= MAX_INPUT_VALUE_CHARS) return { text, note: '' };
  let cut = MAX_INPUT_VALUE_CHARS;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return {
    text: text.slice(0, cut),
    note: `[${label} truncated: showing the first ${cut} of ${text.length} characters.]`,
  };
}

/** Render one `key: value` entry (inline or fenced). */
export function renderInputField(key: string, v: unknown): string {
  const { text, lang } = inputValueText(v);
  if (!lang && text.length <= INLINE_MAX_CHARS && !text.includes('\n')) return `${key}: ${text}`;
  const capped = capValue(text, `Input field "${key}"`);
  return `${key}:\n${fenceBlock(capped.text, lang)}${capped.note ? `\n${capped.note}` : ''}`;
}

/** Render every non-empty entry of `record`, sorted by key, skipping `exclude`. */
export function renderFields(
  record: Record<string, unknown> | undefined,
  exclude: readonly string[] = []
): string {
  if (!record || typeof record !== 'object') return '';
  return Object.keys(record)
    .filter((k) => !exclude.includes(k) && hasInputValue(record[k]))
    .sort()
    .map((k) => renderInputField(k, record[k]))
    .join('\n');
}

/** The case's input keys outside {@link KNOWN_INPUT_KEYS}, rendered. */
export function renderExtraInput(input: Record<string, unknown> | undefined): string {
  return renderFields(input, KNOWN_INPUT_KEYS);
}
