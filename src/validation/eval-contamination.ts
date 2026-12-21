/**
 * Eval contamination guards (#1548, eval plan A21).
 *
 * Three deterministic checks keep a skill from passing its own evals by
 * echoing itself:
 *
 * 1. **N-gram overlap.** Each case's input strings and expected strings are
 *    normalised to lower-case word sequences and cut into word n-grams. The
 *    share of those n-grams that also occur in the reference text (SKILL.md,
 *    the files it references, and the qe-* agent files the suite targets) is
 *    the case's overlap. A case over the threshold fails unless it is listed
 *    in the committed baseline.
 * 2. **Canary.** Every suite carries a unique `canary` string. It must not
 *    appear in any skill or agent text; a model output that contains it shows
 *    the eval file itself leaked into training data or the prompt.
 * 3. **Held-out split.** About 20% of each suite's cases are recorded as
 *    held out. Day-to-day tuning runs exclude them; only release or
 *    model-change gates run them.
 *
 * Everything here is pure (no I/O) so CLI and tests share the same logic.
 *
 * @module validation/eval-contamination
 */

import { createHash } from 'crypto';

// =============================================================================
// Normalisation and n-grams
// =============================================================================

/**
 * Lower-cased words: NFKC-normalised, every run of characters that is not a
 * letter or digit treated as a separator. Markdown, YAML and code punctuation
 * therefore do not hide a copy.
 */
export function normalizeWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** Distinct word n-grams of `words` (none when there are fewer than n words). */
export function wordNgrams(words: readonly string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
  return out;
}

/** N-grams of every text, computed per text so no n-gram spans two strings. */
export function ngramsOfTexts(texts: readonly string[], n: number): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const g of wordNgrams(normalizeWords(t), n)) out.add(g);
  return out;
}

/** Every string leaf of a YAML value, depth first (object keys are not included). */
export function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === 'object')
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  return out;
}

// =============================================================================
// Case overlap
// =============================================================================

/** The parts of a case that the guard compares against skill/agent text. */
export interface EvalCaseLike {
  id: string;
  input?: unknown;
  expected_output?: unknown;
  /** Command-mode suites use `expected` instead of `expected_output`. */
  expected?: unknown;
}

export interface CaseOverlap {
  caseId: string;
  /** Distinct n-grams in the case's input and expected strings. */
  totalNgrams: number;
  /** How many of them also occur in the reference text. */
  sharedNgrams: number;
  /** sharedNgrams / totalNgrams, 0 when the case has no n-grams. */
  ratio: number;
  /** Up to three shared n-grams, for the report. */
  examples: string[];
}

/** Input and expected strings of a case, the text a grader or model would see. */
export function caseTexts(tc: EvalCaseLike): string[] {
  return [
    ...collectStrings(tc.input),
    ...collectStrings(tc.expected_output),
    ...collectStrings(tc.expected),
  ];
}

export function measureCaseOverlap(
  tc: EvalCaseLike,
  reference: ReadonlySet<string>,
  n: number
): CaseOverlap {
  const grams = ngramsOfTexts(caseTexts(tc), n);
  const shared = [...grams].filter((g) => reference.has(g));
  return {
    caseId: tc.id,
    totalNgrams: grams.size,
    sharedNgrams: shared.length,
    ratio: grams.size === 0 ? 0 : shared.length / grams.size,
    examples: shared.slice(0, 3),
  };
}

export interface ContaminationSettings {
  /** Word n-gram length. */
  n: number;
  /** A case fails when its overlap ratio is at or above this. */
  threshold: number;
  /** ...and it shares at least this many n-grams (keeps tiny cases from flapping). */
  minSharedNgrams: number;
}

export function isContaminated(o: CaseOverlap, s: ContaminationSettings): boolean {
  return o.ratio >= s.threshold && o.sharedNgrams >= s.minSharedNgrams;
}

// =============================================================================
// Canary
// =============================================================================

/** `aqe-eval-canary:` followed by a lower-case RFC 4122 v4 UUID. */
export const CANARY_PATTERN =
  /^aqe-eval-canary:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isValidCanary(value: unknown): value is string {
  return typeof value === 'string' && CANARY_PATTERN.test(value);
}

/** True when a model output (or any text) contains the suite's canary. */
export function containsCanary(text: string, canary: string): boolean {
  return canary.length > 0 && text.includes(canary);
}

// =============================================================================
// Held-out split
// =============================================================================

export const DEFAULT_HOLDOUT_FRACTION = 0.2;

/** Stable rank key of a case: sha256 of `<skill>:<caseId>`, hex. */
export function holdoutRankKey(skill: string, caseId: string): string {
  return createHash('sha256').update(`${skill}:${caseId}`).digest('hex');
}

/** How many of `total` cases a suite should hold out. */
export function heldOutTarget(total: number, fraction: number = DEFAULT_HOLDOUT_FRACTION): number {
  if (total < 3) return 0;
  return Math.max(1, Math.round(total * fraction));
}

/**
 * Held-out ids for a suite. Existing assignments never move: a case that was
 * held out stays held out and a tuning case stays tuning, so nothing tuned on
 * can later be scored as unseen. Only new case ids are assigned, lowest rank
 * key first, until the suite reaches its target.
 */
export function assignHoldout(
  skill: string,
  caseIds: readonly string[],
  previous?: { heldOut: readonly string[]; tuning: readonly string[] },
  fraction: number = DEFAULT_HOLDOUT_FRACTION
): { heldOut: string[]; tuning: string[] } {
  const present = new Set(caseIds);
  const heldOut = new Set((previous?.heldOut ?? []).filter((id) => present.has(id)));
  const tuning = new Set((previous?.tuning ?? []).filter((id) => present.has(id)));
  const fresh = caseIds
    .filter((id) => !heldOut.has(id) && !tuning.has(id))
    .sort((a, b) => holdoutRankKey(skill, a).localeCompare(holdoutRankKey(skill, b)));
  let need = heldOutTarget(caseIds.length, fraction) - heldOut.size;
  for (const id of fresh) {
    if (need > 0) {
      heldOut.add(id);
      need--;
    } else tuning.add(id);
  }
  const order = (s: Set<string>) => caseIds.filter((id) => s.has(id));
  return { heldOut: order(heldOut), tuning: order(tuning) };
}

/** Which cases a run includes. */
export type HoldoutMode = 'all' | 'tuning' | 'held-out';

export function selectCasesForMode<T extends { id: string }>(
  cases: readonly T[],
  heldOutIds: ReadonlySet<string>,
  mode: HoldoutMode
): T[] {
  if (mode === 'all') return [...cases];
  if (mode === 'tuning') return cases.filter((c) => !heldOutIds.has(c.id));
  return cases.filter((c) => heldOutIds.has(c.id));
}
