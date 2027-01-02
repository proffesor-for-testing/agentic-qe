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
 * collision or a hand-edited record) returns no baseline. The record embeds
 * the whole screenshot, so a comparison needs nothing else (#1768): a record
 * written before #1768 whose by-ID entry is missing is still compared.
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

/** #1779: a baseline write the caller withdrew before its reference was published. */
export class BaselineWriteCancelledError extends Error {
  constructor(message = 'Baseline not recorded: the operation was cancelled before the reference was published') {
    super(message);
    this.name = 'BaselineWriteCancelledError';
  }
}

/** #1779: a caller's cancellation, checked before a baseline write starts. */
export interface BaselineWriteOptions {
  readonly signal?: AbortSignal;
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

/** The by-ID entry of a screenshot (explicit lookup, e.g. VisualTesterService.compare by ID). */
export function screenshotRecordKey(id: string): string {
  return `visual-accessibility:screenshot:${id}`;
}

/** A screenshot by ID, or null when no entry exists. */
export async function readScreenshotRecord(memory: MemoryBackend, id: string): Promise<Screenshot | null> {
  return reviveScreenshot(await memory.get<Screenshot>(screenshotRecordKey(id), VISUAL_ACCESSIBILITY_READ));
}

const sameShot = (stored: Screenshot | null | undefined, screenshot: Screenshot): boolean =>
  !!stored && stored.id === screenshot.id && stored.url === screenshot.url;

/**
 * Write one entry. A write that throws may still have been committed (a lost
 * acknowledgement): the entry is read back, and the write counts as done only
 * when the stored value is this screenshot's; otherwise the error is rethrown.
 */
async function setReconciled(memory: MemoryBackend, key: string, value: unknown, committed: () => Promise<boolean>): Promise<void> {
  try {
    await memory.set(key, value, { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, persist: true });
  } catch (error) {
    let readable = false;
    try { readable = await committed(); } catch { /* the readback failed too: not committed */ }
    if (!readable) throw error;
    logger.warn(`Write of ${key} reported an error but the entry was committed; continuing`);
  }
}

/**
 * #1768: store a screenshot as the baseline for its URL and viewport in one
 * scope; returns the key. The by-ID entry is staged first and the scoped
 * record, the only thing a comparison looks up, is published last: it is the
 * commit point. A failure before it leaves the previous reference (or none)
 * in place, never a published reference whose screenshot entry is missing.
 */
/**
 * #1779: cancellation is checked before staging and again immediately before
 * the scoped write starts; a withdrawn call throws BaselineWriteCancelledError
 * and publishes nothing (a staged by-ID entry is unreferenced and left as is).
 * Once the scoped write has started it is reconciled as above, not undone.
 */
export async function commitScopedBaseline(
  memory: MemoryBackend, scope: string, screenshot: Screenshot, options: BaselineWriteOptions = {}
): Promise<string> {
  const throwIfCancelled = () => { if (options.signal?.aborted) throw new BaselineWriteCancelledError(); };
  throwIfCancelled();
  await setReconciled(memory, screenshotRecordKey(screenshot.id), screenshot,
    async () => sameShot(await readScreenshotRecord(memory, screenshot.id), screenshot));
  const key = baselineRecordKey(scope, screenshot.url, screenshot.viewport);
  const record: StoredBaselineRecord = {
    version: RECORD_VERSION,
    scope,
    url: screenshot.url,
    viewportKey: viewportKey(screenshot.viewport),
    screenshot,
  };
  throwIfCancelled();
  await setReconciled(memory, key, record,
    async () => sameShot(await readScopedBaseline(memory, scope, screenshot.url, screenshot.viewport), screenshot));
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
