/**
 * #1696: capture/diff evidence helpers. A path is evidence only when the image
 * exists; only byte-identical images are a measured (identical) diff.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  missingImageReason,
  persistCapturedImage,
  visualReportStatus,
  compareCapturedImages,
  ScreenshotNotCapturedError,
} from '../../../../src/domains/visual-accessibility/services/visual-capture-evidence';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';

describe('visual capture evidence (#1696)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-evidence-1696-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const shot = (id: string, path: string): Screenshot => ({
    id, url: 'https://example.com', timestamp: new Date(), path: FilePath.create(path),
    viewport: { width: 10, height: 10, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
  });

  describe('missingImageReason', () => {
    it('is null for an image that exists', () => {
      const path = join(dir, 'a.png');
      writeFileSync(path, 'x');
      expect(missingImageReason(path, 'Screenshot')).toBeNull();
    });

    it('names a path with no file', () => {
      expect(missingImageReason(join(dir, 'ghost.png'), 'Screenshot')).toMatch(/ghost\.png does not exist/);
    });

    it('rejects an empty path', () => {
      expect(missingImageReason(undefined, 'Screenshot')).toMatch(/no image path/);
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
    it('measures byte-identical images as identical', async () => {
      writeFileSync(join(dir, 'a.png'), 'same');
      writeFileSync(join(dir, 'b.png'), 'same');

      const result = await compareCapturedImages(shot('a', join(dir, 'a.png')), shot('b', join(dir, 'b.png')));

      expect(result.success && result.value).toMatchObject({ status: 'identical', diffPercentage: 0, diffPixels: 0, regions: [] });
    });

    it('does not put a number on images that differ', async () => {
      writeFileSync(join(dir, 'a.png'), 'old');
      writeFileSync(join(dir, 'b.png'), 'new');

      const result = await compareCapturedImages(shot('a', join(dir, 'a.png')), shot('b', join(dir, 'b.png')));

      expect(result.success).toBe(false);
    });
  });

  describe('persistCapturedImage', () => {
    it('keeps a path the browser client wrote', async () => {
      expect(await persistCapturedImage({ path: '/real/file.png', base64: 'eA==' }, dir)).toBe('/real/file.png');
    });

    it('writes base64 image data to a real file instead of inventing a name', async () => {
      const file = await persistCapturedImage({ base64: Buffer.from('png-bytes').toString('base64'), format: 'png' }, dir);

      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('png-bytes');
      expect(file.endsWith('.png')).toBe(true);
    });

    it('refuses when the client returned no image data', async () => {
      await expect(persistCapturedImage({}, dir)).rejects.toBeInstanceOf(ScreenshotNotCapturedError);
    });
  });
});
