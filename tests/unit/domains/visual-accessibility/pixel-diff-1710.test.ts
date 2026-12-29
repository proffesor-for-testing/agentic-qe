/**
 * #1710: real pixel diff for visual regression (pixelmatch + pngjs, optional).
 * Images are built as real PNG bytes in the test; nothing about the diff is mocked
 * except the "packages not installed" case, which fails the dynamic import.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_DIFF_PIXELS,
  diffPngImages,
  findChangedRegions,
} from '../../../../src/domains/visual-accessibility/services/pixel-diff';
import { compareCapturedImages } from '../../../../src/domains/visual-accessibility/services/visual-capture-evidence';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';
import { PNG_SIGNATURE, pngChunk, pngHeader, rgbPng, tinyPng } from './image-fixtures';

type Rgb = [number, number, number];
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const box = (x0: number, y0: number, x1: number, y1: number) =>
  (x: number, y: number): Rgb => (x >= x0 && x < x1 && y >= y0 && y < y1 ? WHITE : BLACK);

describe('diffPngImages (#1710)', () => {
  it('measures zero changed pixels for equal pixels in different bytes', async () => {
    // Same pixels plus a text chunk: bytes differ, pixels do not.
    const a = rgbPng(8, 8);
    const b = Buffer.concat([a.subarray(0, 33), pngChunk('tEXt', Buffer.from('k\0v', 'latin1')), a.subarray(33)]);
    expect(a.equals(b)).toBe(false);
    const result = await diffPngImages(a, b);

    expect(result).toMatchObject({ measured: true, diffPixels: 0, diffPercentage: 0, regions: [] });
  });

  it('counts the changed pixels and boxes the changed region', async () => {
    const result = await diffPngImages(rgbPng(20, 10), rgbPng(20, 10, box(3, 2, 7, 5)));

    expect(result.measured).toBe(true);
    if (!result.measured) return;
    expect(result.diffPixels).toBe(12);
    expect(result.diffPercentage).toBe(6);
    expect(result.regions).toEqual([{ x: 3, y: 2, width: 4, height: 3, diffPixels: 12 }]);
    expect(result.regionsTruncated).toBe(false);
    expect(result.evidence).toMatchObject({
      engine: 'pixelmatch',
      decoder: 'pngjs',
      threshold: 0.1,
      includeAA: false,
      width: 20,
      height: 10,
      totalPixels: 200,
    });
    expect(result.evidence.engineVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.evidence.decoderVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('reports separate changes as separate regions, largest first, and caps them', async () => {
    const two = (x: number, y: number): Rgb =>
      (x < 2 && y < 2) || (x >= 50 && x < 53 && y >= 50 && y < 53) ? WHITE : BLACK;
    const all = await diffPngImages(rgbPng(64, 64), rgbPng(64, 64, two));
    const capped = await diffPngImages(rgbPng(64, 64), rgbPng(64, 64, two), { maxRegions: 1 });

    expect(all.measured && all.regions).toEqual([
      { x: 50, y: 50, width: 3, height: 3, diffPixels: 9 },
      { x: 0, y: 0, width: 2, height: 2, diffPixels: 4 },
    ]);
    expect(capped.measured && capped.regions).toHaveLength(1);
    expect(capped.measured && capped.regionsTruncated).toBe(true);
  });

  it('does not count an anti-aliased edge as a change by default', async () => {
    // A hard black/white edge at x=5; the current image softens it with a grey column.
    const sharp = (x: number): Rgb => (x < 5 ? BLACK : WHITE);
    const soft = (x: number): Rgb => (x === 5 ? [128, 128, 128] : sharp(x));
    const baseline = rgbPng(10, 10, (x) => sharp(x));
    const current = rgbPng(10, 10, (x) => soft(x));

    const detected = await diffPngImages(baseline, current);
    const counted = await diffPngImages(baseline, current, { includeAA: true });

    expect(detected.measured && detected.diffPixels).toBe(0);
    expect(counted.measured && counted.diffPixels).toBe(10);
  });

  it('does not measure images of different sizes, and never reports 100%', async () => {
    const result = await diffPngImages(rgbPng(10, 10), rgbPng(10, 12));

    expect(result).toEqual({
      measured: false,
      engineAvailable: true,
      reason: expect.stringMatching(/10x10 .* 10x12; images of different sizes are not compared/),
    });
  });

  it('does not decode or measure images over the pixel limit', async () => {
    // Only the IHDR is read: a 5000x5000 header is rejected before any pixel is inflated.
    const huge = Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', pngHeader(5000, 5000))]);
    expect(5000 * 5000).toBeGreaterThan(MAX_DIFF_PIXELS);

    const result = await diffPngImages(rgbPng(2, 2), huge);

    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toMatch(/current image is 5000x5000, over the 16777216-pixel diff limit/);
  });

  it('does not measure a PNG that does not decode', async () => {
    const broken = Buffer.from(rgbPng(4, 4));
    broken[broken.length - 20] ^= 0xff; // corrupt the IDAT data

    const result = await diffPngImages(rgbPng(4, 4), broken);

    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toMatch(/could not be decoded/);
  });

  it('does not measure bytes that are not a PNG', async () => {
    const result = await diffPngImages(rgbPng(4, 4), Buffer.from('not an image'));

    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toMatch(/Current PNG could not be decoded/);
  });

  it.each([
    [{ threshold: 2 }, /pixel threshold must be a number from 0 to 1/],
    [{ threshold: Number.NaN }, /pixel threshold must be a number from 0 to 1/],
    [{ maxRegions: -1 }, /maxRegions must be a non-negative integer/],
  ])('rejects invalid options %o instead of guessing', async (options, reason) => {
    const result = await diffPngImages(rgbPng(2, 2), rgbPng(2, 2), options);

    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toMatch(reason);
  });

  it('returns a decodable diff image only when asked', async () => {
    const without = await diffPngImages(rgbPng(6, 6), rgbPng(6, 6, box(0, 0, 1, 1)));
    const withImage = await diffPngImages(rgbPng(6, 6), rgbPng(6, 6, box(0, 0, 1, 1)), { includeDiffImage: true });

    expect(without.measured && without.diffImage).toBeUndefined();
    expect(withImage.measured).toBe(true);
    if (!withImage.measured || !withImage.diffImage) return;
    const { PNG } = await import('pngjs');
    const decoded = PNG.sync.read(withImage.diffImage);
    expect([decoded.width, decoded.height]).toEqual([6, 6]);
    expect([...decoded.data.subarray(0, 4)]).toEqual([255, 0, 0, 255]); // changed pixel drawn red
  });
});

describe('findChangedRegions (#1710)', () => {
  it('joins changed pixels in touching grid cells into one box', () => {
    const width = 40, height = 4;
    const out = new Uint8Array(width * height * 4);
    for (const x of [14, 17]) out.set([255, 0, 0, 255], (1 * width + x) * 4); // cells 0 and 1
    out.set([0, 0, 255, 255], (2 * width + 38) * 4); // cell 2, touching cell 1

    expect(findChangedRegions(out, width, height, 20)).toEqual({
      regions: [{ x: 14, y: 1, width: 25, height: 2, diffPixels: 3 }],
      truncated: false,
    });
  });
});

describe('compareCapturedImages with the pixel diff (#1710)', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  const shot = (id: string, bytes: Buffer): Screenshot => {
    dir ??= mkdtempSync(join(tmpdir(), 'aqe-pixel-diff-1710-'));
    const path = join(dir, `${id}.png`);
    writeFileSync(path, bytes);
    return {
      id, url: 'https://example.com', timestamp: new Date(), path: FilePath.create(path),
      viewport: { width: 10, height: 10, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
      metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
    };
  };

  it('writes the diff image only when a directory is given, and reports its path', async () => {
    const base = shot('base', rgbPng(10, 10));
    const current = shot('current', rgbPng(10, 10, box(0, 0, 10, 10)));

    const plain = await compareCapturedImages(base, current);
    const withImage = await compareCapturedImages(base, current, { diffImageDir: join(dir!, 'diffs') });

    expect(plain.success && plain.value).toMatchObject({ diffPixels: 100, diffPercentage: 100, status: 'failed' });
    expect(plain.success && plain.value.diffImagePath).toBeUndefined();
    expect(withImage.success).toBe(true);
    if (!withImage.success) return;
    const written = withImage.value.diffImagePath?.value;
    expect(written).toMatch(/diffs[/\\]diff-.*\.png$/);
    expect(readFileSync(written!).subarray(1, 4).toString('latin1')).toBe('PNG');
  });

  it('marks byte-identical images with byte-compare evidence', async () => {
    const result = await compareCapturedImages(shot('a', tinyPng(1, 2, 3)), shot('b', tinyPng(1, 2, 3)));

    expect(result.success && result.value).toMatchObject({ status: 'identical', evidence: { engine: 'byte-compare' } });
  });
});

describe('when pixelmatch or pngjs is not installed (#1710 fallback)', () => {
  afterEach(() => {
    vi.doUnmock('pixelmatch');
    vi.resetModules();
  });

  async function loadWithoutPixelmatch() {
    vi.resetModules();
    vi.doMock('pixelmatch', () => { throw new Error("Cannot find package 'pixelmatch'"); });
    const pixelDiff = await import('../../../../src/domains/visual-accessibility/services/pixel-diff');
    const evidence = await import('../../../../src/domains/visual-accessibility/services/visual-capture-evidence');
    return { ...pixelDiff, ...evidence };
  }

  it('reports the engine as unavailable instead of measuring', async () => {
    const { diffPngImages: diff, loadPixelDiffEngine } = await loadWithoutPixelmatch();

    expect(await loadPixelDiffEngine()).toBeNull();
    expect(await diff(rgbPng(4, 4), rgbPng(4, 4, box(0, 0, 1, 1)))).toEqual({
      measured: false,
      engineAvailable: false,
      reason: expect.stringMatching(/pixelmatch and pngjs are not installed/),
    });
  });

  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  it('keeps the byte-only behaviour: identical bytes are identical, anything else is not measured', async () => {
    const { compareCapturedImages: compare, VisualDiffNotMeasuredError } = await loadWithoutPixelmatch();
    const tmp = mkdtempSync(join(tmpdir(), 'aqe-pixel-diff-1710-'));
    dir = tmp;
    const write = (id: string, bytes: Buffer): Screenshot => {
      const path = join(tmp, `${id}.png`);
      writeFileSync(path, bytes);
      return {
        id, url: 'https://example.com', timestamp: new Date(), path: FilePath.create(path),
        viewport: { width: 4, height: 4, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
        metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
      };
    };

    const same = await compare(write('a', rgbPng(4, 4)), write('b', rgbPng(4, 4)));
    const differ = await compare(write('c', rgbPng(4, 4)), write('d', rgbPng(4, 4, box(0, 0, 1, 1))));

    expect(same.success && same.value).toMatchObject({ status: 'identical', diffPixels: 0, diffPercentage: 0 });
    expect(differ.success).toBe(false);
    if (differ.success) return;
    expect(differ.error).toBeInstanceOf(VisualDiffNotMeasuredError);
    expect(differ.error.message).toMatch(/no pixel-diff backend is available/);
  });
});
