/**
 * Agentic QE v3 - Scoped visual baseline records (#1760)
 *
 * A baseline belongs to one baseline scope (the `baselineDir` of
 * qe/visual/compare). Two suites that capture the same URL at the same
 * viewport but use different scopes each get their own reference; neither is
 * ever compared against the other's image.
 *
 * The scope is a logical store name, not a physical directory: records live
 * in AQE memory and no image is copied into a directory of that name.
 * Equivalent spellings (`./a/`, `a`, `a\`) normalize to one scope.
 *
 * Identity: one versioned key built from the scope, the URL and the viewport
 * (size and scale), used by both read and write. The record stores the scope,
 * URL and viewport key; a read that finds a record for anything else (a hash
 * collision or a hand-edited record) returns no baseline.
 *
 * Legacy policy: records under the pre-#1760 key (`visual-accessibility:
 * baseline:<url-hash>_<w>x<h>_<scale>`) carry no scope, and any baselineDir
 * could have written them, so they are never used as a reference in any scope,
 * the default included. They are left in place, not deleted; the first run in
 * each scope records a new baseline ('new', never 'passed').
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { MemoryBackend } from '../../../kernel/interfaces.js';
import { LoggerFactory } from '../../../logging/index.js';
import { VISUAL_ACCESSIBILITY_NAMESPACE, VISUAL_ACCESSIBILITY_READ } from '../memory-namespaces.js';
import { reviveScreenshot } from '../stored-evidence.js';
import type { Screenshot, Viewport } from '../interfaces.js';

const logger = LoggerFactory.create('visual-accessibility/visual-baseline-store');

/** The scope used when no baselineDir is given (the documented qe/visual/compare default). */
export const DEFAULT_BASELINE_SCOPE = '.visual-baselines';
export const MAX_BASELINE_SCOPE_LENGTH = 1024;
const RECORD_VERSION = 2;

export class InvalidBaselineScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBaselineScopeError';
  }
}

interface StoredBaselineRecord {
  readonly version: number;
  readonly scope: string;
  readonly url: string;
  readonly viewportKey: string;
  readonly screenshot: Screenshot;
}

/**
 * The normalized scope for a baselineDir; undefined means the default scope.
 * Throws InvalidBaselineScopeError for an empty, over-long or control-character
 * value, so an unusable directory never falls back to another scope.
 */
export function normalizeBaselineScope(raw?: unknown): string {
  if (raw === undefined) return DEFAULT_BASELINE_SCOPE;
  if (typeof raw !== 'string') throw new InvalidBaselineScopeError('baselineDir must be a string');
  const trimmed = raw.trim();
  if (trimmed === '') throw new InvalidBaselineScopeError('baselineDir must not be empty');
  if (trimmed.length > MAX_BASELINE_SCOPE_LENGTH) {
    throw new InvalidBaselineScopeError(`baselineDir must be at most ${MAX_BASELINE_SCOPE_LENGTH} characters`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new InvalidBaselineScopeError('baselineDir must not contain control characters');
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/'));
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function viewportKey(viewport: Viewport): string {
  return `${viewport.width}x${viewport.height}_${viewport.deviceScaleFactor}`;
}

/** The one memory key for a scoped baseline, used by both read and write. */
export function baselineRecordKey(scope: string, url: string, viewport: Viewport): string {
  return `visual-accessibility:baseline:v${RECORD_VERSION}:${sha(scope)}:${sha(url)}_${viewportKey(viewport)}`;
}

/** Store a screenshot as the baseline for its URL and viewport in one scope; returns the key. */
export async function writeScopedBaseline(memory: MemoryBackend, scope: string, screenshot: Screenshot): Promise<string> {
  const key = baselineRecordKey(scope, screenshot.url, screenshot.viewport);
  const record: StoredBaselineRecord = {
    version: RECORD_VERSION,
    scope,
    url: screenshot.url,
    viewportKey: viewportKey(screenshot.viewport),
    screenshot,
  };
  await memory.set(key, record, { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, persist: true });
  return key;
}

/** The baseline for a URL and viewport in one scope, or null; a record for another identity is refused. */
export async function readScopedBaseline(
  memory: MemoryBackend,
  scope: string,
  url: string,
  viewport: Viewport
): Promise<Screenshot | null> {
  const key = baselineRecordKey(scope, url, viewport);
  const record = await memory.get<StoredBaselineRecord>(key, VISUAL_ACCESSIBILITY_READ);
  if (!record) return null;
  const matches = record.version === RECORD_VERSION && record.scope === scope
    && record.url === url && record.viewportKey === viewportKey(viewport);
  if (!matches) {
    logger.warn(`Ignoring baseline record ${key}: it was recorded for another scope, URL or viewport`);
    return null;
  }
  return reviveScreenshot(record.screenshot);
}

/**
 * Why a stored baseline cannot be the reference for a capture, or undefined.
 * A full-page capture and a viewport-only capture are different images, so a
 * comparison between them is not measured (never a pass or a 100% failure).
 */
export function baselineIncompatibilityReason(baseline: Screenshot, capture: Screenshot): string | undefined {
  const recorded = baseline.metadata?.fullPage;
  const current = capture.metadata?.fullPage;
  if (typeof recorded === 'boolean' && typeof current === 'boolean' && recorded !== current) {
    return `Visual diff not measured: the baseline ${baseline.id} was captured with fullPage=${recorded} ` +
      `and this capture used fullPage=${current}; use the same fullPage setting or another baselineDir`;
  }
  return undefined;
}
