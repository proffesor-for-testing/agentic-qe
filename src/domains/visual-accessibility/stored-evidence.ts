/**
 * Rebuild screenshots and diffs read back from memory (#1716).
 *
 * The SQLite-backed memory stores values as JSON, so a FilePath comes back as
 * a plain `{ _value }` object with no `.value`, and a Date comes back as a
 * string. A stored baseline read without this has no image path, and every
 * comparison against it is reported as not measured. The in-memory store
 * returns the original object, which is why tests that use it missed this.
 */

import { FilePath } from '../../shared/value-objects/index.js';
import type { Screenshot, VisualDiff } from './interfaces.js';

/** A FilePath from a FilePath, a path string, or its JSON form `{ _value }`. */
export function reviveFilePath(raw: unknown): FilePath | undefined {
  if (raw instanceof FilePath) return raw;
  const path = typeof raw === 'string'
    ? raw
    : (raw as { _value?: unknown } | null | undefined)?._value;
  return typeof path === 'string' && path.trim() !== '' ? FilePath.create(path) : undefined;
}

function reviveDate(raw: unknown): Date {
  return raw instanceof Date ? raw : new Date(raw as string | number);
}

/** A stored screenshot with its FilePath and timestamp restored; null if absent. */
export function reviveScreenshot(raw: Screenshot | null | undefined): Screenshot | null {
  if (!raw) return null;
  // A missing path stays missing, so image validation reports it as not captured.
  return { ...raw, timestamp: reviveDate(raw.timestamp), path: reviveFilePath(raw.path) as FilePath };
}

/** A stored diff with its diff image FilePath restored; null if absent. */
export function reviveVisualDiff(raw: VisualDiff | null | undefined): VisualDiff | null {
  if (!raw) return null;
  const diffImagePath = reviveFilePath(raw.diffImagePath);
  const { diffImagePath: _stored, ...rest } = raw;
  return diffImagePath ? { ...rest, diffImagePath } : rest;
}
