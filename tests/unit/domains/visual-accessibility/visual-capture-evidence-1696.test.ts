/**
 * #1696/#1713: capture/diff evidence helpers. A path is evidence only when it
 * holds a valid image; only byte-identical valid images are a measured
 * (identical) diff.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  missingImageReason,
  imageEvidenceReason,
  imagesByteIdentical,
  persistCapturedImage,
  visualReportStatus,
  compareCapturedImages,
  ScreenshotNotCapturedError,
  VisualDiffNotMeasuredError,
} from '../../../../src/domains/visual-accessibility/services/visual-capture-evidence';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';
import { rgbPng, tinyJpeg, tinyPng } from './image-fixtures';

describe('visual capture evidence (#1696, #1713)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-evidence-1696-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const shot = (id: string, path: string): Screenshot => ({
    id, url: 'https://example.com', timestamp: new Date(), path: FilePath.create(path),
    viewport: { width: 10, height: 10, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
  });

  /** Write `bytes` to `name` in the temp dir and return a screenshot for it. */
  const onDisk = (name: string, bytes: Buffer | string): Screenshot => {
    writeFileSync(join(dir, name), bytes);
    return shot(name, join(dir, name));
  };

  describe('missingImageReason / imageEvidenceReason', () => {
    it.each([
      ['a valid PNG', 'a.png', tinyPng(1, 2, 3)],
      ['a valid JPEG', 'a.jpg', tinyJpeg()],
    ])('is null for %s', async (_name, file, bytes) => {
      writeFileSync(join(dir, file), bytes);
      expect(missingImageReason(join(dir, file), 'Screenshot')).toBeNull();
      expect(await imageEvidenceReason(join(dir, file), 'Screenshot')).toBeNull();
    });

    it.each([
      ['an empty file', Buffer.alloc(0), /image file is empty/],
      ['text named .png', 'x', /not a PNG or JPEG/],
      ['a truncated PNG', tinyPng().subarray(0, 20), /PNG is truncated/],
    ])('names %s as not a valid image', async (_name, bytes, reason) => {
      const path = join(dir, 'a.png');
      writeFileSync(path, bytes);
      expect(missingImageReason(path, 'Screenshot')).toMatch(reason);
      expect(await imageEvidenceReason(path, 'Screenshot')).toMatch(reason);
    });

    it('names a path with no file', async () => {
      expect(missingImageReason(join(dir, 'ghost.png'), 'Screenshot')).toMatch(/ghost\.png does not exist/);
      expect(await imageEvidenceReason(join(dir, 'ghost.png'), 'Screenshot')).toMatch(/ghost\.png does not exist/);
    });

    it('names a directory as unreadable evidence', async () => {
      expect(await imageEvidenceReason(dir, 'Screenshot')).toMatch(/is not a regular file/);
    });

    it('rejects an empty path', async () => {
      expect(missingImageReason(undefined, 'Screenshot')).toMatch(/no image path/);
      expect(await imageEvidenceReason(undefined, 'Screenshot')).toMatch(/no image path/);
    });
  });

  describe('visualReportStatus', () => {
    it.each([
      [3, 0, 'measured'],
      [3, 1, 'partial'],
      [3, 3, 'not-measured'],
      [0, 0, 'not-measured'],
    ] as const)('total %i, not measured %i -> %s', (total, notMeasured, expected) => {
      expect(visualReportStatus(total, notMeasured)).toBe(expected);
    });
  });

  describe('compareCapturedImages', () => {
    it.each([
      ['PNG', tinyPng(1, 2, 3)],
      ['JPEG', tinyJpeg()],
    ])('measures byte-identical valid %s images as identical', async (_format, bytes) => {
      const result = await compareCapturedImages(onDisk('a', bytes), onDisk('b', bytes));

      expect(result.success && result.value).toMatchObject({ status: 'identical', diffPercentage: 0, diffPixels: 0, regions: [] });
    });

    it.each([
      ['PNGs of different sizes', rgbPng(4, 4), rgbPng(4, 5), /images of different sizes are not compared/],
      ['JPEGs that differ', tinyJpeg(1), tinyJpeg(2), /only PNG images are diffed/],
    ])('does not put a number on %s (#1710)', async (_name, first, second, reason) => {
      const result = await compareCapturedImages(onDisk('a.img', first), onDisk('b.img', second));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBeInstanceOf(VisualDiffNotMeasuredError);
        expect(result.error.message).toMatch(reason);
      }
    });

    it.each([
      ['empty files', Buffer.alloc(0), /image file is empty/],
      ['equal text files named .png', 'same', /not a PNG or JPEG/],
      ['equal truncated PNGs', tinyPng().subarray(0, 20), /PNG is truncated/],
      ['equal truncated JPEGs', tinyJpeg().subarray(0, 100), /JPEG is truncated/],
    ])('does not measure %s as identical', async (_name, bytes, reason) => {
      const result = await compareCapturedImages(onDisk('a.png', bytes), onDisk('b.png', bytes));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBeInstanceOf(VisualDiffNotMeasuredError);
        expect(result.error.message).toMatch(reason);
        expect(result.error.message).toMatch(/nothing was compared/);
      }
    });

    it('does not measure when only the comparison image is invalid', async () => {
      const result = await compareCapturedImages(onDisk('a.png', tinyPng()), onDisk('b.png', 'not an image'));

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/Screenshot b\.png image .* not a valid image/);
    });

    it('does not measure a missing path', async () => {
      const result = await compareCapturedImages(shot('a', join(dir, 'ghost-a.png')), onDisk('b.png', tinyPng()));

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/ghost-a\.png does not exist/);
    });
  });

  describe('imagesByteIdentical', () => {
    it('is true only for equal valid images', async () => {
      writeFileSync(join(dir, 'a.png'), tinyPng());
      writeFileSync(join(dir, 'b.png'), tinyPng());
      writeFileSync(join(dir, 'c.png'), 'same');
      writeFileSync(join(dir, 'd.png'), 'same');

      expect(await imagesByteIdentical(join(dir, 'a.png'), join(dir, 'b.png'))).toBe(true);
      expect(await imagesByteIdentical(join(dir, 'c.png'), join(dir, 'd.png'))).toBe(false);
    });
  });

  describe('persistCapturedImage', () => {
    it('keeps a path the browser client wrote when it holds a valid image', async () => {
      const path = join(dir, 'client.png');
      writeFileSync(path, tinyPng());
      expect(await persistCapturedImage({ path, base64: 'eA==' }, dir)).toBe(path);
    });

    it.each([
      ['a missing file', null, /does not exist/],
      ['an empty file', Buffer.alloc(0), /image file is empty/],
      ['a partial write', tinyPng().subarray(0, 40), /PNG is truncated/],
    ])('refuses a client path holding %s', async (_name, bytes, reason) => {
      const path = join(dir, 'client.png');
      if (bytes !== null) writeFileSync(path, bytes);

      const attempt = persistCapturedImage({ path }, dir);

      await expect(attempt).rejects.toBeInstanceOf(ScreenshotNotCapturedError);
      await expect(attempt).rejects.toThrow(reason);
    });

    it.each([
      ['PNG', tinyPng(4, 5, 6), '.png'],
      ['JPEG', tinyJpeg(), '.jpg'],
    ])('writes valid base64 %s data to a real file', async (_format, bytes, extension) => {
      const file = await persistCapturedImage({ base64: bytes.toString('base64'), format: 'png' }, dir);

      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file).equals(bytes)).toBe(true);
      expect(file.endsWith(extension)).toBe(true);
      expect(readdirSync(dir).filter((f) => f.endsWith('.partial'))).toHaveLength(0);
    });

    it.each([
      ['invalid base64', '!!!!', /not valid base64/],
      ['base64 text, not an image', Buffer.from('png-bytes').toString('base64'), /not a PNG or JPEG/],
      ['a truncated PNG', tinyPng().subarray(0, 20).toString('base64'), /PNG is truncated/],
    ])('refuses %s and writes no file', async (_name, base64, reason) => {
      const attempt = persistCapturedImage({ base64, format: 'png' }, dir);

      await expect(attempt).rejects.toBeInstanceOf(ScreenshotNotCapturedError);
      await expect(attempt).rejects.toThrow(reason);
      expect(readdirSync(dir)).toHaveLength(0);
    });

    it('refuses when the client returned no image data', async () => {
      await expect(persistCapturedImage({}, dir)).rejects.toBeInstanceOf(ScreenshotNotCapturedError);
    });
  });
});
