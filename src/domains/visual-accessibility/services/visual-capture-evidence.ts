/**
 * Agentic QE v3 - Visual capture evidence (#1696, #1713)
 *
 * A screenshot is evidence only when its file holds a complete, supported
 * image (#1713: existing is not enough), and a visual diff is evidence only
 * when two such images were compared. These helpers let the visual services
 * and the coordinator say "not captured" / "not measured" instead of
 * inventing paths, load times, pixel counts or diff regions, or comparing
 * empty, text or truncated files as if they were screenshots.
 */

import { readFileSync, statSync, type Stats } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ok, err, type Result } from '../../../shared/types/index.js';
import type { DiffRegion, DiffStatus, Screenshot, VisualDiff } from '../interfaces.js';
import { FilePath } from '../../../shared/value-objects/index.js';
import { diffPngImages } from './pixel-diff.js';
import { MAX_IMAGE_BYTES, validateImageBytes, type ValidImage } from './image-artifact-validation.js';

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

/** The validated bytes of an image file, or why the file is not image evidence. */
export type ImageEvidence =
  | { readonly ok: true; readonly bytes: Buffer; readonly image: ValidImage }
  | { readonly ok: false; readonly reason: string };

const fsReason = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'does not exist';
  return `could not be read (${code ?? (error instanceof Error ? error.message : String(error))})`;
};

function sizeReason(stats: Stats): string | null {
  if (!stats.isFile()) return 'is not a regular file';
  if (stats.size > MAX_IMAGE_BYTES) return `is ${stats.size} bytes, over the ${MAX_IMAGE_BYTES}-byte limit`;
  return null;
}

function toEvidence(bytes: Buffer, path: string, label: string): ImageEvidence {
  const image = validateImageBytes(bytes);
  if (!image.valid) return { ok: false, reason: `${label} image ${path} is not a valid image: ${image.reason}` };
  return { ok: true, bytes, image };
}

/**
 * #1713: read and validate the image at `path` once. Callers compare or keep
 * the returned bytes, never reopen the path after validation.
 */
export async function readImageEvidence(path: string | undefined, label: string): Promise<ImageEvidence> {
  if (!path) return { ok: false, reason: `${label} has no image path` };
  try {
    const bad = sizeReason(await stat(path));
    if (bad) return { ok: false, reason: `${label} image ${path} ${bad}` };
    return toEvidence(await readFile(path), path, label);
  } catch (error) {
    return { ok: false, reason: `${label} image ${path} ${fsReason(error)}` };
  }
}

/** Why the image at `path` is not evidence, or null when it is a valid image. */
export async function imageEvidenceReason(path: string | undefined, label: string): Promise<string | null> {
  const evidence = await readImageEvidence(path, label);
  return evidence.ok ? null : evidence.reason;
}

/**
 * Synchronous form of {@link imageEvidenceReason}. #1713: a path that exists
 * but holds an empty, non-image or truncated file is not evidence either.
 */
export function missingImageReason(path: string | undefined, label: string): string | null {
  if (!path) return `${label} has no image path`;
  try {
    const bad = sizeReason(statSync(path));
    if (bad) return `${label} image ${path} ${bad}`;
    const evidence = toEvidence(readFileSync(path), path, label);
    return evidence.ok ? null : evidence.reason;
  } catch (error) {
    return `${label} image ${path} ${fsReason(error)}`;
  }
}

/**
 * True when both files are valid images holding exactly the same bytes.
 * Invalid or unreadable files are never identical (#1713).
 */
export async function imagesByteIdentical(pathA: string, pathB: string): Promise<boolean> {
  const [a, b] = await Promise.all([readImageEvidence(pathA, 'Image A'), readImageEvidence(pathB, 'Image B')]);
  return a.ok && b.ok && a.bytes.equals(b.bytes);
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

/** #1710: options for {@link compareCapturedImages}. */
export interface CompareCapturedImagesOptions {
  /** Changed-pixel percentage (0-100) still 'acceptable'. Default 0.1. */
  readonly diffThresholdPercent?: number;
  /** pixelmatch colour threshold (0-1). Default 0.1. */
  readonly pixelThreshold?: number;
  /** Count anti-aliased pixels as differences. Default false (anti-alias detection on). */
  readonly includeAA?: boolean;
  /** When set, write the diff image (PNG) into this directory and report its path. */
  readonly diffImageDir?: string;
}

/** #1710: status of a measured diff; mirrors the browser-comparison mapping. */
export function diffStatusFor(diffPixels: number, diffPercentage: number, thresholdPercent: number): DiffStatus {
  if (diffPixels === 0) return 'identical';
  if (diffPercentage <= thresholdPercent) return 'acceptable';
  if (diffPercentage <= 5) return 'changed';
  return 'failed';
}

function significanceFor(regionPixels: number, totalPixels: number): DiffRegion['significance'] {
  const share = (regionPixels / totalPixels) * 100;
  return share > 1 ? 'high' : share > 0.1 ? 'medium' : 'low';
}

async function writeDiffImage(dir: string, image: Buffer): Promise<FilePath> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `diff-${randomUUID()}.png`);
  const partial = `${file}.partial`;
  await writeFile(partial, image);
  await rename(partial, file);
  return FilePath.create(file);
}

/**
 * #1696/#1713/#1710: compare two captured images on disk. Both files are read
 * once and validated as PNG/JPEG; byte-identical valid images are 'identical'.
 * When the optional pixelmatch/pngjs packages are installed, differing PNGs
 * are diffed pixel by pixel: changed pixels, percentage and regions are
 * measured. A missing, unreadable or invalid image, images of different
 * sizes, JPEGs that differ, or differing bytes with no pixel-diff backend are
 * not measured, never a guessed percentage, pixel count or region.
 */
export async function compareCapturedImages(
  baseline: Screenshot,
  comparison: Screenshot,
  options: CompareCapturedImagesOptions = {}
): Promise<Result<VisualDiff, Error>> {
  const [a, b] = await Promise.all([
    readImageEvidence(baseline.path?.value, `Baseline ${baseline.id}`),
    readImageEvidence(comparison.path?.value, `Screenshot ${comparison.id}`),
  ]);
  const invalidReason = !a.ok ? a.reason : !b.ok ? b.reason : null;
  if (invalidReason || !a.ok || !b.ok) {
    return err(new VisualDiffNotMeasuredError(
      `Visual diff not measured: ${invalidReason ?? 'an image is not valid'}; nothing was compared.`
    ));
  }

  // Compare the same bytes that were validated; the paths are not reopened.
  if (a.bytes.equals(b.bytes)) {
    return ok({
      baselineId: baseline.id,
      comparisonId: comparison.id,
      diffPercentage: 0,
      diffPixels: 0,
      regions: [],
      status: 'identical',
      evidence: { engine: 'byte-compare' },
    });
  }

  const differ = `Visual diff not measured: ${baseline.path.value} and ${comparison.path.value} differ`;
  if (a.image.format !== 'png' || b.image.format !== 'png') {
    return err(new VisualDiffNotMeasuredError(
      `${differ}, but only PNG images are diffed pixel by pixel (got ${a.image.format} and ${b.image.format}).`
    ));
  }

  const pixel = await diffPngImages(a.bytes, b.bytes, {
    threshold: options.pixelThreshold,
    includeAA: options.includeAA,
    includeDiffImage: options.diffImageDir !== undefined,
  });
  if (!pixel.measured) {
    return err(new VisualDiffNotMeasuredError(
      pixel.engineAvailable
        ? `${differ}, and the pixel diff could not measure them: ${pixel.reason}.`
        : `${differ}, but no pixel-diff backend is available to measure how much ` +
          '(install the optional packages pixelmatch and pngjs).'
    ));
  }

  const { evidence } = pixel;
  const diffImagePath = pixel.diffImage && options.diffImageDir
    ? await writeDiffImage(options.diffImageDir, pixel.diffImage)
    : undefined;
  return ok({
    baselineId: baseline.id,
    comparisonId: comparison.id,
    diffPercentage: pixel.diffPercentage,
    diffPixels: pixel.diffPixels,
    ...(diffImagePath ? { diffImagePath } : {}),
    regions: pixel.regions.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      changeType: 'modified' as const,
      significance: significanceFor(r.diffPixels, evidence.totalPixels),
    })),
    status: diffStatusFor(pixel.diffPixels, pixel.diffPercentage, options.diffThresholdPercent ?? 0.1),
    evidence: { ...evidence, regionsTruncated: pixel.regionsTruncated },
  });
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** #1713: decode base64 strictly; Buffer.from silently drops invalid characters. */
function decodeBase64Strict(value: string): Buffer | string {
  const compact = value.replace(/\s+/g, '');
  if (compact.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) {
    return `the base64 data is over the ${MAX_IMAGE_BYTES}-byte image limit`;
  }
  if (compact.length === 0 || compact.length % 4 === 1 || !BASE64_PATTERN.test(compact)) {
    return 'the base64 data is not valid base64';
  }
  return Buffer.from(compact, 'base64');
}

/**
 * #1696/#1713: where a captured image is on disk. A file path from the browser
 * client is used only if it holds a valid image; base64 data is decoded
 * strictly, validated, and only then written to a temp file. Anything else
 * throws ScreenshotNotCapturedError with the reason, never an invented or
 * empty file.
 */
export async function persistCapturedImage(
  result: { path?: string; base64?: string; format?: string },
  dir: string = join(tmpdir(), 'aqe-swarm-screenshots')
): Promise<string> {
  if (result.path) {
    const reason = await imageEvidenceReason(result.path, 'Screenshot');
    if (reason) throw new ScreenshotNotCapturedError(`Screenshot not captured: ${reason}`);
    return result.path;
  }
  if (!result.base64) throw new ScreenshotNotCapturedError('Screenshot returned no image data');

  const decoded = decodeBase64Strict(result.base64);
  if (typeof decoded === 'string') throw new ScreenshotNotCapturedError(`Screenshot not captured: ${decoded}`);
  const image = validateImageBytes(decoded);
  if (!image.valid) {
    throw new ScreenshotNotCapturedError(`Screenshot not captured: the returned image data is not a valid image: ${image.reason}`);
  }

  await mkdir(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.${image.format === 'jpeg' ? 'jpg' : 'png'}`);
  // Write then rename, so a failed write never leaves a partial image at `file`.
  const partial = `${file}.partial`;
  await writeFile(partial, decoded);
  await rename(partial, file);
  return file;
}
