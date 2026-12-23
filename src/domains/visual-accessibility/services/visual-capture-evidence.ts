/**
 * Agentic QE v3 - Visual capture evidence (#1696)
 *
 * A screenshot is evidence only when its image file exists, and a visual diff
 * is evidence only when two real images were compared. These helpers let the
 * visual services and the coordinator say "not captured" / "not measured"
 * instead of inventing paths, load times, pixel counts or diff regions.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ok, err, type Result } from '../../../shared/types/index.js';
import type { Screenshot, VisualDiff } from '../interfaces.js';

/** A screenshot was requested but no image was taken. */
export class ScreenshotNotCapturedError extends Error {
  readonly code = 'SCREENSHOT_NOT_CAPTURED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ScreenshotNotCapturedError';
  }
}

/** Two screenshots could not be compared, so no diff was measured. */
export class VisualDiffNotMeasuredError extends Error {
  readonly code = 'VISUAL_DIFF_NOT_MEASURED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'VisualDiffNotMeasuredError';
  }
}

/** Why the image at `path` is not evidence, or null when the file exists. */
export function missingImageReason(path: string | undefined, label: string): string | null {
  if (!path) return `${label} has no image path`;
  if (!existsSync(path)) return `${label} image ${path} does not exist`;
  return null;
}

/**
 * True when both image files hold exactly the same bytes. Equal bytes are a
 * real measurement (identical); different bytes say nothing about how much
 * changed, so callers must not turn them into a percentage.
 */
export async function imagesByteIdentical(pathA: string, pathB: string): Promise<boolean> {
  const [a, b] = await Promise.all([readFile(pathA), readFile(pathB)]);
  return a.equals(b);
}

/** #1696: overall status of a visual run from its test and not-measured counts. */
export function visualReportStatus(
  total: number,
  notMeasured: number
): 'measured' | 'partial' | 'not-measured' {
  if (notMeasured === 0 && total > 0) return 'measured';
  if (notMeasured < total) return 'partial';
  return 'not-measured';
}

/**
 * #1696: compare two captured images on disk. Byte-identical images are
 * 'identical'; a missing image or differing bytes are not measured, never a
 * guessed percentage, pixel count or region.
 */
export async function compareCapturedImages(
  baseline: Screenshot,
  comparison: Screenshot
): Promise<Result<VisualDiff, Error>> {
  const missing =
    missingImageReason(baseline.path?.value, `Baseline ${baseline.id}`) ??
    missingImageReason(comparison.path?.value, `Screenshot ${comparison.id}`);
  if (missing) {
    return err(new VisualDiffNotMeasuredError(`Visual diff not measured: ${missing}; nothing was compared.`));
  }

  if (await imagesByteIdentical(baseline.path.value, comparison.path.value)) {
    return ok({
      baselineId: baseline.id,
      comparisonId: comparison.id,
      diffPercentage: 0,
      diffPixels: 0,
      regions: [],
      status: 'identical',
    });
  }

  return err(new VisualDiffNotMeasuredError(
    `Visual diff not measured: ${baseline.path.value} and ${comparison.path.value} differ, ` +
    'but no pixel-diff backend is available to measure how much.'
  ));
}

/**
 * #1696: where a captured image is on disk. A file path from the browser client
 * is used as is; base64 image data is written to a temp file; no image data is
 * an error, never an invented file name.
 */
export async function persistCapturedImage(
  result: { path?: string; base64?: string; format?: string },
  dir: string = join(tmpdir(), 'aqe-swarm-screenshots')
): Promise<string> {
  if (result.path) return result.path;
  if (!result.base64) throw new ScreenshotNotCapturedError('Screenshot returned no image data');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.${result.format === 'jpeg' ? 'jpg' : 'png'}`);
  await writeFile(file, Buffer.from(result.base64, 'base64'));
  return file;
}
