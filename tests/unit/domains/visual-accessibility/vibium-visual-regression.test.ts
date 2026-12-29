/**
 * Visual Regression Service Tests
 * Split from vibium-visual-testing.test.ts
 * GOAP Action A2.4: Tests for visual-regression service
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rgbPng, tinyPng } from './image-fixtures';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok, err } from '../../../../src/shared/types/index.js';
import { FilePath } from '../../../../src/shared/value-objects/index.js';
import type { MemoryBackend } from '../../../../src/kernel/interfaces.js';
import type { VibiumClient } from '../../../../src/integrations/vibium/types.js';
import type {
  Screenshot,
  Viewport,
  VisualDiff,
  DiffStatus,
} from '../../../../src/domains/visual-accessibility/interfaces.js';

import {
  VisualRegressionService,
  createVisualRegressionService,
  type VisualRegressionConfig,
  type VisualRegressionResult,
  type BaselineMetadata,
} from '../../../../src/domains/visual-accessibility/services/visual-regression.js';

/** A 1x1 PNG whose colour comes from `label`, so different labels differ in bytes. */
const pngFor = (label: string): Buffer =>
  tinyPng(label.charCodeAt(0) || 0, label.charCodeAt(1) || 0, label.charCodeAt(2) || 0);

describe('visual-regression', () => {
  let mockMemory: MemoryBackend;
  let mockVibiumClient: VibiumClient;

  beforeEach(() => {
    mockMemory = {
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
      clear: vi.fn(),
    } as unknown as MemoryBackend;

    mockVibiumClient = {
      getSession: vi.fn().mockResolvedValue(null),
      launch: vi.fn().mockResolvedValue(ok({ sessionId: 'test-session' })),
      navigate: vi.fn().mockResolvedValue(ok({ success: true, durationMs: 1000 })),
      screenshot: vi.fn().mockResolvedValue(ok({ path: '/test/screenshot.png' })),
      compareScreenshots: vi.fn().mockResolvedValue(
        ok({
          differencePercent: 0.5,
          diffRegions: [],
          diffImagePath: '/test/diff.png',
        })
      ),
      close: vi.fn(),
      isAvailable: vi.fn().mockResolvedValue(false),
    } as unknown as VibiumClient;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createVisualRegressionService', () => {
    it('should create service with minimal dependencies', () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      expect(service).toBeInstanceOf(VisualRegressionService);
    });

    it('should create service with Vibium client', () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      expect(service).toBeInstanceOf(VisualRegressionService);
    });

    it('should create service with custom config', () => {
      const config: Partial<VisualRegressionConfig> = {
        diffThreshold: 1.0,
        captureTimeout: 60000,
      };

      const service = createVisualRegressionService(mockMemory, null, undefined, config);
      expect(service).toBeInstanceOf(VisualRegressionService);
    });
  });

  /** #1696: real (valid PNG, #1713) image files, so only measured comparisons pass or fail. */
  let imageDir: string;
  beforeEach(() => { imageDir = mkdtempSync(join(tmpdir(), 'aqe-vr-1696-')); });
  afterEach(() => { rmSync(imageDir, { recursive: true, force: true }); });

  function shotOnDisk(id: string, bytes: string | Buffer | null, url = 'https://example.com'): Screenshot {
    const path = join(imageDir, `${id}.png`);
    // #1713: each label is a distinct valid PNG; equal labels give equal bytes
    if (bytes !== null) writeFileSync(path, typeof bytes === 'string' ? pngFor(bytes) : bytes);
    return {
      id, url,
      viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
      timestamp: new Date(),
      path: FilePath.create(path),
      metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1000 },
    };
  }

  const baselineMetadata = (): BaselineMetadata => ({
    id: 'baseline-1',
    url: 'https://example.com',
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    createdAt: new Date(),
    updatedAt: new Date(),
    screenshotId: 'screenshot-baseline',
    version: 1,
  });

  /** Stub the capture step with an image on disk (a real backend would do this). */
  function stubCapture(service: VisualRegressionService, shot: Screenshot): void {
    vi.spyOn(service as unknown as { captureScreenshot: () => unknown }, 'captureScreenshot')
      .mockResolvedValue(ok(shot));
  }

  describe('runTest', () => {
    it('should refuse when no screenshot could be captured, instead of a metadata-only capture (#1696)', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.runTest('https://example.com');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.name).toBe('ScreenshotNotCapturedError');
        expect(result.error.message).toMatch(/useBrowserCapture: false/);
      }
      expect(mockMemory.set).not.toHaveBeenCalled();
    });

    it('should record a new baseline, which is not a pass', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', 'png'));

      const result = await service.runTest('https://example.com');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.newBaseline).toBe(true);
        expect(result.value.passed).toBe(false);
        expect(result.value.baseline).toBeNull();
      }
    });

    it('should not pass when no baseline exists and none was created', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', 'png'));

      const result = await service.runTest('https://example.com', { createBaselineIfMissing: false });

      expect(result.success && result.value.passed).toBe(false);
      expect(result.success && result.value.error).toMatch(/nothing was compared/);
    });

    it('should pass a byte-identical capture against its baseline', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(baselineMetadata())
        .mockResolvedValueOnce(shotOnDisk('screenshot-baseline', 'same'));
      const service = createVisualRegressionService(mockMemory, null, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', 'same'));

      const result = await service.runTest('https://example.com');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.passed).toBe(true);
        expect(result.value.diff?.status).toBe('identical');
        expect(result.value.newBaseline).toBe(false);
      }
    });

    it('should not measure a capture whose size differs from the baseline (#1710: never 100%)', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(baselineMetadata())
        .mockResolvedValueOnce(shotOnDisk('screenshot-baseline', 'old'));
      const service = createVisualRegressionService(mockMemory, null, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', rgbPng(2, 1)));

      const result = await service.runTest('https://example.com');

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.name).toBe('VisualDiffNotMeasuredError');
    });

    it('should support force update baseline option', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(baselineMetadata())
        .mockResolvedValueOnce(shotOnDisk('screenshot-baseline', 'same'))
        .mockResolvedValueOnce(baselineMetadata());
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', 'same'));

      const result = await service.runTest('https://example.com', { forceUpdateBaseline: true });

      expect(result.success).toBe(true);
      expect(mockMemory.set).toHaveBeenCalled();
    });
  });

  describe('runTests', () => {
    it('should report every test as not measured without a capture backend (#1696)', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.runTests(['https://example.com', 'https://example.com/about']);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.totalTests).toBe(2);
        expect(result.value.notMeasured).toBe(2);
        expect(result.value.status).toBe('not-measured');
        expect(result.value.passed + result.value.failed + result.value.newBaselines).toBe(0);
        for (const r of result.value.results) {
          expect(r.status).toBe('not-measured');
          expect(r.screenshot).toBeUndefined();
        }
      }
    });

    it('should run tests for multiple viewports', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const viewports: Viewport[] = [
        { width: 375, height: 667, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
        { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
      ];

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.runTests(['https://example.com'], viewports);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.totalTests).toBe(2);
        expect(result.value.results).toHaveLength(2);
      }
    });

    it('should count new baselines as new, not passed', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      stubCapture(service, shotOnDisk('current', 'png'));

      const result = await service.runTests(['https://example.com']);

      expect(result.success && result.value).toMatchObject({ newBaselines: 1, passed: 0, failed: 0, status: 'measured' });
    });

    it('should calculate duration', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.runTests(['https://example.com']);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.duration).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe('baseline management', () => {
    describe('setBaseline', () => {
      it('should create new baseline', async () => {
        const screenshot: Screenshot = {
          id: 'screenshot-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          timestamp: new Date(),
          path: shotOnDisk('screenshot-1', 'png').path,
          metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1000 },
        };

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.setBaseline(screenshot, 'Initial baseline');

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.value.url).toBe('https://example.com');
          expect(result.value.screenshotId).toBe('screenshot-1');
          expect(result.value.version).toBe(1);
          expect(result.value.reason).toBe('Initial baseline');
        }
      });

      it('should store baseline with approver', async () => {
        const screenshot: Screenshot = {
          id: 'screenshot-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          timestamp: new Date(),
          path: shotOnDisk('screenshot-1', 'png').path,
          metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1000 },
        };

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.setBaseline(screenshot, 'Approved baseline', 'qa-team');

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.value.approvedBy).toBe('qa-team');
        }
      });

      it.each([
        ['an empty file', ''],
        ['text named .png', 'not an image'],
      ])('should refuse %s and store nothing (#1713)', async (_name, bytes) => {
        const shot = shotOnDisk('screenshot-bad', null);
        writeFileSync(shot.path.value, bytes);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.setBaseline(shot, 'Initial baseline');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.name).toBe('ScreenshotNotCapturedError');
          expect(result.error.message).toMatch(/Baseline not recorded: .*not a valid image/);
        }
        expect(mockMemory.set).not.toHaveBeenCalled();
      });
    });

    describe('getBaseline', () => {
      it('should retrieve existing baseline', async () => {
        const baselineMetadata: BaselineMetadata = {
          id: 'baseline-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          createdAt: new Date(),
          updatedAt: new Date(),
          screenshotId: 'screenshot-1',
          version: 1,
        };

        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(baselineMetadata);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const viewport: Viewport = {
          width: 1280,
          height: 720,
          deviceScaleFactor: 1,
          isMobile: false,
          hasTouch: false,
        };

        const result = await service.getBaseline('https://example.com', viewport);

        expect(result).toEqual(baselineMetadata);
      });

      it('should return null for non-existent baseline', async () => {
        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const viewport: Viewport = {
          width: 1280,
          height: 720,
          deviceScaleFactor: 1,
          isMobile: false,
          hasTouch: false,
        };

        const result = await service.getBaseline('https://example.com', viewport);

        expect(result).toBeNull();
      });
    });

    describe('updateBaseline', () => {
      it('should update existing baseline', async () => {
        const existingBaseline: BaselineMetadata = {
          id: 'baseline-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          createdAt: new Date('2024-01-01'),
          updatedAt: new Date('2024-01-01'),
          screenshotId: 'screenshot-old',
          version: 1,
        };

        const newScreenshot: Screenshot = {
          id: 'screenshot-new',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          timestamp: new Date(),
          path: shotOnDisk('screenshot-new', 'new').path,
          metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1000 },
        };

        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(existingBaseline);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.updateBaseline('baseline-1', newScreenshot, 'Updated design');

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.value.screenshotId).toBe('screenshot-new');
          expect(result.value.version).toBe(2);
          expect(result.value.reason).toBe('Updated design');
        }
      });

      it('should keep the existing baseline when the new image is truncated (#1713)', async () => {
        const existingBaseline: BaselineMetadata = {
          id: 'baseline-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          createdAt: new Date('2024-01-01'),
          updatedAt: new Date('2024-01-01'),
          screenshotId: 'screenshot-old',
          version: 1,
        };
        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(existingBaseline);
        const truncated = shotOnDisk('screenshot-new', null);
        writeFileSync(truncated.path.value, tinyPng().subarray(0, 30));

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.updateBaseline('baseline-1', truncated, 'Updated design');

        expect(result.success).toBe(false);
        if (!result.success) expect(result.error.message).toMatch(/Baseline baseline-1 kept: .*PNG is truncated/);
        expect(mockMemory.set).not.toHaveBeenCalled();
      });

      it('should return error for non-existent baseline', async () => {
        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

        const screenshot: Screenshot = {
          id: 'screenshot-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          timestamp: new Date(),
          path: FilePath.create('/test/screenshot.png'),
          metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1000 },
        };

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.updateBaseline('non-existent', screenshot, 'Update');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.message).toContain('Baseline not found');
        }
      });
    });

    describe('deleteBaseline', () => {
      it('should delete existing baseline', async () => {
        const baselineMetadata: BaselineMetadata = {
          id: 'baseline-1',
          url: 'https://example.com',
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
          createdAt: new Date(),
          updatedAt: new Date(),
          screenshotId: 'screenshot-1',
          version: 1,
        };

        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(baselineMetadata);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.deleteBaseline('baseline-1');

        expect(result.success).toBe(true);
        expect(mockMemory.delete).toHaveBeenCalled();
      });

      it('should return error for non-existent baseline', async () => {
        (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

        const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
        const result = await service.deleteBaseline('non-existent');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.message).toContain('Baseline not found');
        }
      });
    });
  });

  describe('compareScreenshots', () => {
    it('should report byte-identical images as identical', async () => {
      const shot = shotOnDisk('screenshot-1', 'same');

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.compareScreenshots(shot, shot);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe('identical');
        expect(result.value.diffPercentage).toBe(0);
        expect(result.value.regions).toEqual([]);
      }
    });

    it('should not invent a diff percentage or regions for images it cannot measure (#1696, #1710)', async () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.compareScreenshots(
        shotOnDisk('screenshot-1', 'old'),
        shotOnDisk('screenshot-2', rgbPng(2, 1), 'https://different.com')
      );

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/images of different sizes are not compared/);
    });

    it('should measure a pixel diff with regions for PNGs that differ (#1710)', async () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const changed = (x: number, y: number): [number, number, number] =>
        x >= 2 && x < 5 && y >= 1 && y < 3 ? [255, 255, 255] : [0, 0, 0];
      const result = await service.compareScreenshots(
        shotOnDisk('screenshot-1', rgbPng(10, 10)),
        shotOnDisk('screenshot-2', rgbPng(10, 10, changed))
      );

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.diffPixels).toBe(6);
        expect(result.value.diffPercentage).toBe(6);
        expect(result.value.status).toBe('failed');
        expect(result.value.regions).toEqual([
          { x: 2, y: 1, width: 3, height: 2, changeType: 'modified', significance: 'high' },
        ]);
        expect(result.value.evidence?.engine).toBe('pixelmatch');
      }
    });

    it('should not measure images that do not exist', async () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.compareScreenshots(shotOnDisk('a', null), shotOnDisk('b', null));

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/does not exist/);
    });

    it('should use browser-based comparison when available', async () => {
      (mockVibiumClient.isAvailable as ReturnType<typeof vi.fn>).mockResolvedValue(true);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, {
        useBrowserCapture: true,
      });

      const result = await service.compareScreenshots(shotOnDisk('s1', 'a'), shotOnDisk('s2', rgbPng(2, 1)));

      expect(result.success).toBe(true);
      expect(mockVibiumClient.compareScreenshots).toHaveBeenCalled();
    });

    it('should not fall back to a deterministic diff when the browser comparison fails (#1696)', async () => {
      (mockVibiumClient.isAvailable as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (mockVibiumClient.compareScreenshots as ReturnType<typeof vi.fn>).mockResolvedValue(
        err(new Error('Comparison failed'))
      );

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, {
        useBrowserCapture: true,
      });

      const result = await service.compareScreenshots(shotOnDisk('s1', 'a'), shotOnDisk('s2', rgbPng(2, 1)));

      expect(result.success).toBe(false);
    });
  });

  describe('isBrowserAvailable', () => {
    it('should check browser availability', async () => {
      (mockVibiumClient.isAvailable as ReturnType<typeof vi.fn>).mockResolvedValue(true);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const available = await service.isBrowserAvailable();

      expect(available).toBe(true);
    });

    it('should return false when no client provided', async () => {
      const service = createVisualRegressionService(mockMemory, null);
      const available = await service.isBrowserAvailable();

      expect(available).toBe(false);
    });

    it('should cache availability result', async () => {
      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });

      await service.isBrowserAvailable();
      await service.isBrowserAvailable();

      expect(mockVibiumClient.isAvailable).toHaveBeenCalledTimes(1);
    });
  });

  describe('getDiff', () => {
    it('should retrieve stored diff', async () => {
      const diff: VisualDiff = {
        baselineId: 'screenshot-1',
        comparisonId: 'screenshot-2',
        diffPercentage: 1.5,
        diffPixels: 1000,
        regions: [],
        status: 'changed',
      };

      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(diff);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.getDiff('screenshot-1_screenshot-2');

      expect(result).toEqual(diff);
    });

    it('should return null for non-existent diff', async () => {
      (mockMemory.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const service = createVisualRegressionService(mockMemory, mockVibiumClient, undefined, { useBrowserCapture: false });
      const result = await service.getDiff('non-existent');

      expect(result).toBeNull();
    });
  });
});
