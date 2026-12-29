/**
 * Agentic QE v3 - Visual Tester Service Unit Tests
 *
 * #1696: the service has no browser capture backend. Captures are refused
 * (never metadata with an invented path and load time), and compare() only
 * measures real images on disk.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rgbPng, tinyPng } from './image-fixtures';
import { VisualTesterService, VisualTesterConfig } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { FilePath } from '../../../../src/shared/value-objects';
import { MemoryBackend, StoreOptions, VectorSearchResult } from '../../../../src/kernel/interfaces';
import { Screenshot, Viewport } from '../../../../src/domains/visual-accessibility/interfaces';

/** A 1x1 PNG whose colour comes from `label`, so different labels differ in bytes. */
const pngFor = (label: string): Buffer =>
  tinyPng(label.charCodeAt(0) || 0, label.charCodeAt(1) || 0, label.charCodeAt(2) || 0);

/**
 * Mock MemoryBackend implementation for testing
 */
class MockMemoryBackend implements MemoryBackend {
  private store: Map<string, unknown> = new Map();

  async initialize(): Promise<void> {}
  async dispose(): Promise<void> {}

  async set<T>(key: string, value: T, _options?: StoreOptions): Promise<void> {
    this.store.set(key, value);
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined;
  }

  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }

  async has(key: string): Promise<boolean> {
    return this.store.has(key);
  }

  async search(pattern: string, _limit?: number): Promise<string[]> {
    const regex = new RegExp(pattern.replace(/\*/g, '.*'));
    return Array.from(this.store.keys()).filter((key) => regex.test(key));
  }

  async vectorSearch(_embedding: number[], _k: number): Promise<VectorSearchResult[]> {
    return [];
  }

  async storeVector(_key: string, _embedding: number[], _metadata?: unknown): Promise<void> {}

  // Test helper methods
  clear(): void {
    this.store.clear();
  }

  getAll(): Map<string, unknown> {
    return new Map(this.store);
  }
}

describe('VisualTesterService', () => {
  let service: VisualTesterService;
  let mockMemory: MockMemoryBackend;
  let imageDir: string;

  const defaultViewport: Viewport = {
    width: 1280,
    height: 720,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  };

  const mobileViewport: Viewport = {
    width: 375,
    height: 667,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  };

  /** A screenshot record whose image is (or is not) on disk. */
  function screenshot(id: string, bytes: string | Buffer | null, viewport: Viewport = defaultViewport): Screenshot {
    const path = join(imageDir, `${id}.png`);
    // #1713: each label is a distinct valid PNG; equal labels give equal bytes
    if (bytes !== null) writeFileSync(path, typeof bytes === 'string' ? pngFor(bytes) : bytes);
    return {
      id,
      url: 'https://example.com',
      viewport,
      timestamp: new Date(),
      path: FilePath.create(path),
      metadata: { browser: 'chromium', os: process.platform, fullPage: false, loadTime: 120 },
    };
  }

  beforeEach(() => {
    mockMemory = new MockMemoryBackend();
    service = new VisualTesterService({ memory: mockMemory });
    imageDir = mkdtempSync(join(tmpdir(), 'aqe-visual-tester-1696-'));
  });

  afterEach(() => {
    rmSync(imageDir, { recursive: true, force: true });
  });

  describe('captureScreenshot (#1696: no capture backend)', () => {
    it('should refuse to capture instead of inventing a screenshot', async () => {
      const result = await service.captureScreenshot('https://example.com');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.name).toBe('ScreenshotNotCapturedError');
        expect((result.error as Error & { code?: string }).code).toBe('SCREENSHOT_NOT_CAPTURED');
        expect(result.error.message).toMatch(/not captured/i);
        expect(result.error.message).toContain('1280x720');
      }
    });

    it('should name the requested viewport in the refusal', async () => {
      const result = await service.captureScreenshot('https://example.com', { viewport: mobileViewport, fullPage: true });

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain('375x667');
    });

    it('should store nothing in memory when nothing was captured', async () => {
      await service.captureScreenshot('https://example.com');
      await service.captureScreenshot('https://example.com', { viewport: mobileViewport });

      expect(mockMemory.getAll().size).toBe(0);
    });

    it('should still refuse when a Vibium client is set (its wrapper cannot honour the viewport)', async () => {
      service.setVibiumClient({ isAvailable: async () => true } as never);

      const result = await service.captureScreenshot('https://example.com');

      expect(result.success).toBe(false);
    });
  });

  describe('captureElement (#1696: no capture backend)', () => {
    it('should refuse to capture an element and store nothing', async () => {
      const result = await service.captureElement('https://example.com', '#header');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.message).toContain('#header');
        expect(result.error.message).toMatch(/not captured/i);
      }
      expect(mockMemory.getAll().size).toBe(0);
    });
  });

  describe('setBaseline / getBaseline', () => {
    it('should store a captured screenshot as baseline under URL and viewport', async () => {
      const shot = screenshot('base-1', 'png-bytes');

      const result = await service.setBaseline(shot);

      expect(result.success).toBe(true);
      const keys = Array.from(mockMemory.getAll().keys());
      expect(keys.some((k) => k.includes('baseline'))).toBe(true);
      expect(keys).toContain('visual-accessibility:screenshot:base-1');
    });

    it('should retrieve an existing baseline', async () => {
      await service.setBaseline(screenshot('base-1', 'png-bytes'));

      const baseline = await service.getBaseline('https://example.com', defaultViewport);

      expect(baseline?.id).toBe('base-1');
    });

    it('should return null for non-existent baseline', async () => {
      const baseline = await service.getBaseline('https://nonexistent.com', defaultViewport);

      expect(baseline).toBeNull();
    });

    it('should differentiate baselines by viewport', async () => {
      await service.setBaseline(screenshot('desktop', 'a', defaultViewport));
      await service.setBaseline(screenshot('mobile', 'b', mobileViewport));

      const desktop = await service.getBaseline('https://example.com', defaultViewport);
      const mobile = await service.getBaseline('https://example.com', mobileViewport);

      expect(desktop?.id).toBe('desktop');
      expect(mobile?.id).toBe('mobile');
    });
  });

  describe('compare (#1696: only real images are measured)', () => {
    it('should return error for non-existent baseline', async () => {
      const result = await service.compare(screenshot('current', 'png'), 'missing-baseline');

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain('Baseline not found');
    });

    it('should report byte-identical images as identical with a 0% diff', async () => {
      await service.setBaseline(screenshot('base', 'same-bytes'));

      const result = await service.compare(screenshot('current', 'same-bytes'), 'base');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe('identical');
        expect(result.value.diffPercentage).toBe(0);
        expect(result.value.diffPixels).toBe(0);
        expect(result.value.regions).toEqual([]);
        expect(result.value.diffImagePath).toBeUndefined();
      }
    });

    it('should store a measured diff in memory', async () => {
      await service.setBaseline(screenshot('base', 'same-bytes'));

      await service.compare(screenshot('current', 'same-bytes'), 'base');

      expect(mockMemory.getAll().has('visual-accessibility:diff:base_current')).toBe(true);
    });

    it('should not measure images of different sizes (#1710: never 100%), and store no diff', async () => {
      await service.setBaseline(screenshot('base', rgbPng(4, 4)));

      const result = await service.compare(screenshot('current', rgbPng(4, 3)), 'base');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.name).toBe('VisualDiffNotMeasuredError');
        expect(result.error.message).toMatch(/images of different sizes are not compared/);
      }
      expect(mockMemory.getAll().has('visual-accessibility:diff:base_current')).toBe(false);
    });

    it('should measure differing PNGs pixel by pixel and store the diff (#1710)', async () => {
      const oneDot = (x: number, y: number): [number, number, number] => (x === 9 && y === 9 ? [255, 255, 255] : [0, 0, 0]);
      await service.setBaseline(screenshot('base', rgbPng(10, 10)));

      const result = await service.compare(screenshot('current', rgbPng(10, 10, oneDot)), 'base');

      expect(result.success).toBe(true);
      if (result.success) {
        // 1 of 100 pixels: over the default 0.1% threshold, under 5%
        expect(result.value).toMatchObject({ diffPixels: 1, diffPercentage: 1, status: 'changed' });
        expect(result.value.regions).toEqual([
          { x: 9, y: 9, width: 1, height: 1, changeType: 'modified', significance: 'medium' },
        ]);
        expect(result.value.evidence).toMatchObject({ engine: 'pixelmatch', threshold: 0.1, includeAA: false });
      }
      expect(mockMemory.getAll().has('visual-accessibility:diff:base_current')).toBe(true);
    });

    it('should use the configured diff threshold for the status (#1710)', async () => {
      const lenient = new VisualTesterService({ memory: mockMemory }, { diffThreshold: 2, antialiasDetection: false });
      const oneDot = (x: number, y: number): [number, number, number] => (x === 0 && y === 0 ? [255, 255, 255] : [0, 0, 0]);
      await lenient.setBaseline(screenshot('base', rgbPng(10, 10)));

      const result = await lenient.compare(screenshot('current', rgbPng(10, 10, oneDot)), 'base');

      expect(result.success && result.value.status).toBe('acceptable');
      expect(result.success && result.value.evidence?.includeAA).toBe(true);
    });

    it('should not measure when the screenshot image does not exist', async () => {
      await service.setBaseline(screenshot('base', 'bytes'));

      const result = await service.compare(screenshot('current', null), 'base');

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/Screenshot current image .* does not exist/);
    });

    it('should not measure when the baseline image no longer exists', async () => {
      const base = screenshot('base', 'bytes');
      expect((await service.setBaseline(base)).success).toBe(true);
      rmSync(base.path.value);

      const result = await service.compare(screenshot('current', 'bytes'), 'base');

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/Baseline base image .* does not exist/);
    });
  });

  describe('setBaseline (#1713: only valid images become baselines)', () => {
    it.each([
      ['a missing file', null, /does not exist/],
      ['an empty file', '', /image file is empty/],
      ['text named .png', 'TEXT', /not a PNG or JPEG/],
    ] as const)('refuses %s and stores nothing', async (_name, bytes, reason) => {
      const shot = screenshot('bad', null);
      if (bytes !== null) writeFileSync(shot.path.value, bytes);

      const result = await service.setBaseline(shot);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.name).toBe('ScreenshotNotCapturedError');
        expect(result.error.message).toMatch(reason);
      }
      expect(await service.getBaseline(shot.url, shot.viewport)).toBeNull();
    });

    it('keeps an existing baseline when a truncated image is offered in its place', async () => {
      await service.setBaseline(screenshot('good', 'good'));
      const truncated = screenshot('truncated', null);
      writeFileSync(truncated.path.value, pngFor('new').subarray(0, 40));

      const result = await service.setBaseline(truncated);

      expect(result.success).toBe(false);
      expect((await service.getBaseline(truncated.url, truncated.viewport))?.id).toBe('good');
    });
  });

  describe('compareWithBrowser (#1696: no deterministic fallback)', () => {
    it('should not invent a diff when no browser is available and images cannot be measured', async () => {
      await service.setBaseline(screenshot('base', 'old'));

      const result = await service.compareWithBrowser(screenshot('current', rgbPng(2, 1)), 'base');

      expect(result.success).toBe(false);
    });

    it('should not invent a diff when the browser comparison fails', async () => {
      service.setVibiumClient({
        isAvailable: async () => true,
        compareScreenshots: async () => ({ success: false, error: new Error('boom') }),
      } as never);
      await service.setBaseline(screenshot('base', 'old'));

      const result = await service.compareWithBrowser(screenshot('current', rgbPng(2, 1)), 'base');

      expect(result.success).toBe(false);
    });

    it('should only report a diff image path that the browser comparison wrote', async () => {
      service.setVibiumClient({
        isAvailable: async () => true,
        compareScreenshots: async () => ({
          success: true,
          value: { matches: false, differencePercent: 40, diffRegions: [], comparedAt: new Date() },
        }),
      } as never);
      await service.setBaseline(screenshot('base', 'old'));

      const result = await service.compareWithBrowser(screenshot('current', 'new'), 'base');

      expect(result.success).toBe(true);
      if (result.success) expect(result.value.diffImagePath).toBeUndefined();
    });
  });

  describe('custom configuration', () => {
    it('should use custom config values', () => {
      const customConfig: Partial<VisualTesterConfig> = {
        diffThreshold: 5,
        baselineDirectory: 'custom/baselines',
        diffDirectory: 'custom/diffs',
      };

      const customService = new VisualTesterService({ memory: mockMemory }, customConfig);

      expect(customService).toBeDefined();
    });

    it('should name the custom default viewport when refusing a capture', async () => {
      const customService = new VisualTesterService({ memory: mockMemory }, {
        defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
      });

      const result = await customService.captureScreenshot('https://example.com');

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain('1920x1080');
    });
  });
});
