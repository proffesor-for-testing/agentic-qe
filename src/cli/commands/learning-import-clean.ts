/**
 * Import-time cleaning of pattern text (#1611).
 *
 * `aqe learning import` and `import-merge` store a file's pattern names and
 * descriptions, and hooks later print them into the model's context. Each
 * record's name and description are cleaned and bounded here (control,
 * bidirectional and zero-width characters removed, one line, name <= 80 and
 * description <= 300 characters) before storage. A record is never rejected
 * for its text alone: a name that is empty after cleaning reaches the store's
 * own validation and is skipped there, like any other invalid record.
 */

import chalk from 'chalk';
import { cleanImportedPatternText } from '../../shared/security/untrusted-text.js';

/** The text fields cleaning reads from an imported pattern record. */
export interface ImportedPatternText {
  name?: unknown;
  description?: unknown;
}

/** One cleaned record, for the import report. */
export interface CleanedPatternEntry {
  /** Position of the record in the file's `patterns` array. */
  index: number;
  /** The name as stored (already cleaned). */
  name: string;
  /** Fields whose stored value differs from the file's value. */
  fields: Array<'name' | 'description'>;
}

/** What an import cleaned. `patterns` lists at most {@link MAX_REPORTED} records. */
export interface ImportCleaningReport {
  count: number;
  patterns: CleanedPatternEntry[];
}

export const MAX_REPORTED = 10;

/**
 * Return copies of the records with cleaned names and descriptions, and a
 * report of the records that changed. An absent description stays absent.
 */
export function cleanImportedPatterns<T extends ImportedPatternText>(
  patterns: readonly T[],
): { patterns: T[]; report: ImportCleaningReport } {
  const report: ImportCleaningReport = { count: 0, patterns: [] };
  const cleaned = patterns.map((pattern, index) => {
    if (pattern === null || typeof pattern !== 'object') return pattern;
    const text = cleanImportedPatternText(pattern.name, pattern.description);
    if (text.changed.length > 0) {
      report.count++;
      if (report.patterns.length < MAX_REPORTED) {
        report.patterns.push({ index, name: text.name, fields: text.changed });
      }
    }
    const description = pattern.description === undefined || pattern.description === null
      ? pattern.description
      : text.description;
    return { ...pattern, name: text.name, description };
  });
  return { patterns: cleaned, report };
}

/** One line for the human-readable import summary, when anything was cleaned. */
export function formatCleaningSummary(report: ImportCleaningReport): string | null {
  if (report.count === 0) return null;
  return `Cleaned text: ${report.count} pattern(s) had control, bidirectional or zero-width `
    + 'characters removed, line breaks collapsed, or name/description shortened (80/300 characters)';
}

export function printCleaningSummary(report: ImportCleaningReport): void {
  const line = formatCleaningSummary(report);
  if (line) console.log(chalk.yellow(`  ${line}`));
}
