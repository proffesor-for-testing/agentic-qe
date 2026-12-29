/**
 * Agentic QE v3 - Pixel diff for visual regression (#1710)
 *
 * Measures how much two PNG screenshots differ, pixel by pixel, with
 * pixelmatch (the comparator Playwright's own screenshot assertions are built
 * on) and pngjs to decode. Both packages are optional dependencies loaded with
 * a dynamic import: when either is missing, nothing here pretends to measure;
 * callers keep their byte-only behaviour (identical bytes are identical,
 * anything else is not measured).
 *
 * Results are never guessed. Images of different sizes, JPEGs, images that do
 * not decode and images over the pixel limit are "not measured" with a reason,
 * never reported as 100% changed.
 */

import { createRequire } from 'node:module';

/** pixelmatch colour threshold (0-1, OKLab distance); pixelmatch's own default. */
export const DEFAULT_PIXEL_THRESHOLD = 0.1;

/** Largest image (width x height) diffed; three RGBA buffers of this size are held. */
export const MAX_DIFF_PIXELS = 16_777_216;

/** Most changed regions reported; the rest are merged away and flagged. */
export const DEFAULT_MAX_REGIONS = 20;

/** Side of the grid cell used to group changed pixels into regions. */
const REGION_CELL = 16;

// Variables, not literals: the packages are optional, so neither tsc nor the
// esbuild bundles may resolve them at build time. Node resolves them at runtime.
const PIXELMATCH_MODULE: string = 'pixelmatch';
const PNGJS_MODULE: string = 'pngjs';

type PixelmatchFn = (
  img1: Uint8Array,
  img2: Uint8Array,
  output: Uint8Array | null,
  width: number,
  height: number,
  options: Record<string, unknown>
) => number;

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

interface PngCodec {
  sync: {
    read(buffer: Buffer): DecodedPng;
    write(png: { width: number; height: number; data: Buffer }): Buffer;
  };
}

/** The loaded optional engine. */
export interface PixelDiffEngine {
  readonly pixelmatch: PixelmatchFn;
  readonly png: PngCodec;
  readonly pixelmatchVersion: string;
  readonly pngjsVersion: string;
}

export interface PixelDiffOptions {
  /** pixelmatch colour threshold, 0-1. Default 0.1. */
  readonly threshold?: number;
  /** Count anti-aliased pixels as differences. Default false (AA detected and ignored). */
  readonly includeAA?: boolean;
  /** Return the diff image as PNG bytes. Default false. */
  readonly includeDiffImage?: boolean;
  /** Most regions to report. Default 20. */
  readonly maxRegions?: number;
}

/** A bounding box around a group of changed pixels. */
export interface PixelDiffRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Changed pixels inside the box. */
  readonly diffPixels: number;
}

/** What measured a diff, so a reader can trust or reproduce it. */
export interface PixelDiffEvidence {
  readonly engine: 'pixelmatch';
  readonly engineVersion: string;
  readonly decoder: 'pngjs';
  readonly decoderVersion: string;
  readonly threshold: number;
  readonly includeAA: boolean;
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
}

export type PixelDiffResult =
  | {
      readonly measured: true;
      readonly diffPixels: number;
      readonly diffPercentage: number;
      readonly regions: PixelDiffRegion[];
      /** True when more regions were found than maxRegions; only the largest are listed. */
      readonly regionsTruncated: boolean;
      readonly diffImage?: Buffer;
      readonly evidence: PixelDiffEvidence;
    }
  | {
      readonly measured: false;
      readonly reason: string;
      /** False when pixelmatch or pngjs is not installed. */
      readonly engineAvailable: boolean;
    };

let enginePromise: Promise<PixelDiffEngine | null> | null = null;

function packageVersion(name: string): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req(`${name}/package.json`) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function importEngine(): Promise<PixelDiffEngine | null> {
  try {
    const [pm, pngjs] = await Promise.all([import(PIXELMATCH_MODULE), import(PNGJS_MODULE)]);
    const pixelmatch = (typeof pm.default === 'function' ? pm.default : pm) as PixelmatchFn;
    const png = (pngjs.PNG ?? pngjs.default?.PNG) as PngCodec | undefined;
    if (typeof pixelmatch !== 'function' || typeof png?.sync?.read !== 'function') return null;
    return {
      pixelmatch,
      png,
      pixelmatchVersion: packageVersion('pixelmatch'),
      pngjsVersion: packageVersion('pngjs'),
    };
  } catch {
    return null;
  }
}

/** The optional pixel-diff engine, or null when pixelmatch/pngjs are not installed. Loaded once. */
export function loadPixelDiffEngine(): Promise<PixelDiffEngine | null> {
  enginePromise ??= importEngine();
  return enginePromise;
}

const notMeasured = (reason: string, engineAvailable = true): PixelDiffResult =>
  ({ measured: false, reason, engineAvailable });

function decode(engine: PixelDiffEngine, bytes: Buffer, label: string): DecodedPng | string {
  try {
    return engine.png.sync.read(bytes);
  } catch (error) {
    return `${label} PNG could not be decoded (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Width and height from a PNG's IHDR chunk, or null when the bytes do not start with one. */
function pngHeaderSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Is this output pixel one pixelmatch drew as a counted diff (red or blue)? */
function isDiffPixel(out: Uint8Array, pos: number): boolean {
  return out[pos + 1] === 0 && out[pos + 3] === 255 &&
    ((out[pos] === 255 && out[pos + 2] === 0) || (out[pos] === 0 && out[pos + 2] === 255));
}

/**
 * Group changed pixels into bounding boxes: mark the 16x16 grid cells that
 * hold a changed pixel, join touching cells (8-neighbour), and box each group
 * tightly around its changed pixels. Work is bounded by the pixel and cell
 * counts. The largest `maxRegions` boxes are returned.
 */
export function findChangedRegions(
  out: Uint8Array,
  width: number,
  height: number,
  maxRegions: number
): { regions: PixelDiffRegion[]; truncated: boolean } {
  const cols = Math.ceil(width / REGION_CELL);
  const rows = Math.ceil(height / REGION_CELL);
  const cells = cols * rows;
  const minX = new Int32Array(cells).fill(-1);
  const minY = new Int32Array(cells);
  const maxX = new Int32Array(cells);
  const maxY = new Int32Array(cells);
  const count = new Int32Array(cells);

  for (let y = 0; y < height; y++) {
    const rowCell = ((y / REGION_CELL) | 0) * cols;
    for (let x = 0; x < width; x++) {
      if (!isDiffPixel(out, (y * width + x) * 4)) continue;
      const c = rowCell + ((x / REGION_CELL) | 0);
      if (minX[c] < 0) { minX[c] = x; minY[c] = y; maxX[c] = x; maxY[c] = y; }
      else {
        if (x < minX[c]) minX[c] = x;
        if (x > maxX[c]) maxX[c] = x;
        if (y > maxY[c]) maxY[c] = y;
      }
      count[c]++;
    }
  }

  const seen = new Uint8Array(cells);
  const stack = new Int32Array(cells);
  const regions: PixelDiffRegion[] = [];
  for (let start = 0; start < cells; start++) {
    if (seen[start] || minX[start] < 0) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, pixels = 0;
    while (top > 0) {
      const c = stack[--top];
      x0 = Math.min(x0, minX[c]); y0 = Math.min(y0, minY[c]);
      x1 = Math.max(x1, maxX[c]); y1 = Math.max(y1, maxY[c]);
      pixels += count[c];
      const cx = c % cols, cy = (c / cols) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const n = ny * cols + nx;
          if (seen[n] || minX[n] < 0) continue;
          seen[n] = 1;
          stack[top++] = n;
        }
      }
    }
    regions.push({ x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, diffPixels: pixels });
  }

  regions.sort((a, b) => b.diffPixels - a.diffPixels || a.y - b.y || a.x - b.x);
  return { regions: regions.slice(0, maxRegions), truncated: regions.length > maxRegions };
}

function validOptions(options: PixelDiffOptions): string | null {
  const { threshold, maxRegions } = options;
  if (threshold !== undefined && !(Number.isFinite(threshold) && threshold >= 0 && threshold <= 1)) {
    return `pixel threshold must be a number from 0 to 1, got ${String(threshold)}`;
  }
  if (maxRegions !== undefined && !(Number.isInteger(maxRegions) && maxRegions >= 0)) {
    return `maxRegions must be a non-negative integer, got ${String(maxRegions)}`;
  }
  return null;
}

/**
 * Measure how two PNG images differ. Both buffers should already be validated
 * images (see image-artifact-validation). Returns "not measured" with a reason
 * when the engine is missing, the images are not PNG, do not decode, differ
 * in size, or are larger than MAX_DIFF_PIXELS.
 */
export async function diffPngImages(
  baseline: Buffer,
  current: Buffer,
  options: PixelDiffOptions = {}
): Promise<PixelDiffResult> {
  const badOption = validOptions(options);
  if (badOption) return notMeasured(`Visual diff not measured: ${badOption}`);

  const engine = await loadPixelDiffEngine();
  if (!engine) {
    return notMeasured('no pixel-diff backend is available (optional packages pixelmatch and pngjs are not installed)', false);
  }

  // Check the declared size before decoding, so a huge image is never inflated.
  for (const [label, bytes] of [['baseline', baseline], ['current', current]] as const) {
    const size = pngHeaderSize(bytes);
    if (size && size.width * size.height > MAX_DIFF_PIXELS) {
      return notMeasured(`the ${label} image is ${size.width}x${size.height}, over the ${MAX_DIFF_PIXELS}-pixel diff limit`);
    }
  }

  const a = decode(engine, baseline, 'Baseline');
  if (typeof a === 'string') return notMeasured(a);
  const b = decode(engine, current, 'Current');
  if (typeof b === 'string') return notMeasured(b);

  if (a.width !== b.width || a.height !== b.height) {
    return notMeasured(
      `the baseline is ${a.width}x${a.height} and the current image is ${b.width}x${b.height}; ` +
      'images of different sizes are not compared pixel by pixel'
    );
  }
  const totalPixels = a.width * a.height;
  if (totalPixels === 0) return notMeasured('the images have no pixels');
  if (totalPixels > MAX_DIFF_PIXELS) {
    return notMeasured(`the images are ${a.width}x${a.height}, over the ${MAX_DIFF_PIXELS}-pixel diff limit`);
  }

  const threshold = options.threshold ?? DEFAULT_PIXEL_THRESHOLD;
  const includeAA = options.includeAA ?? false;
  const output = Buffer.alloc(totalPixels * 4);
  let diffPixels: number;
  try {
    diffPixels = engine.pixelmatch(a.data, b.data, output, a.width, a.height, {
      threshold,
      includeAA,
      diffColor: [255, 0, 0],
      diffColorAlt: [0, 0, 255],
      aaColor: [255, 255, 0],
    });
  } catch (error) {
    return notMeasured(`pixelmatch failed (${error instanceof Error ? error.message : String(error)})`);
  }

  const { regions, truncated } = diffPixels > 0
    ? findChangedRegions(output, a.width, a.height, options.maxRegions ?? DEFAULT_MAX_REGIONS)
    : { regions: [], truncated: false };

  return {
    measured: true,
    diffPixels,
    diffPercentage: (diffPixels / totalPixels) * 100,
    regions,
    regionsTruncated: truncated,
    ...(options.includeDiffImage
      ? { diffImage: engine.png.sync.write({ width: a.width, height: a.height, data: output }) }
      : {}),
    evidence: {
      engine: 'pixelmatch',
      engineVersion: engine.pixelmatchVersion,
      decoder: 'pngjs',
      decoderVersion: engine.pngjsVersion,
      threshold,
      includeAA,
      width: a.width,
      height: a.height,
      totalPixels,
    },
  };
}
