/**
 * #1713: matched positive and negative controls through the real
 * VisualRegressionService and an isolated in-memory store, reading back what
 * each comparison and baseline write left behind.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryBackend } from '../../../../src/kernel/memory-backend';
import { VisualRegressionService } from '../../../../src/domains/visual-accessibility/services/visual-regression';
import type { Screenshot, VisualDiff } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';
import { rgbPng, tinyJpeg, tinyPng } from './image-fixtures';

const NS = { namespace: 'visual-regression' };

describe('visual evidence persistence (#1713)', () => {
  let dir: string;
  let memory: InMemoryBackend;
  let service: VisualRegressionService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-evidence-1713-'));
    memory = new InMemoryBackend();
    await memory.initialize();
    service = new VisualRegressionService(memory, null, undefined, undefined, { useBrowserCapture: false });
  });
  afterEach(async () => {
    await memory.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const shot = (id: string, bytes: Buffer | string | null): Screenshot => {
    const path = join(dir, `${id}.png`);
    if (bytes !== null) writeFileSync(path, bytes);
    return {
      id, url: 'https://example.com', timestamp: new Date(), path: FilePath.create(path),
      viewport: { width: 1, height: 1, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
      metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
    };
  };

  const storedDiff = (a: Screenshot, b: Screenshot): Promise<VisualDiff | undefined> =>
    memory.get<VisualDiff>(`visual-regression:diff:${a.id}_${b.id}`, NS);

  describe('compareScreenshots', () => {
    it.each([
      ['PNG', tinyPng(7, 8, 9)],
      ['JPEG', tinyJpeg()],
    ])('persists a measured identical diff for equal valid %s images', async (_format, bytes) => {
      const a = shot('a', bytes);
      const b = shot('b', bytes);

      const result = await service.compareScreenshots(a, b);

      expect(result.success && result.value).toMatchObject({ status: 'identical', diffPercentage: 0, diffPixels: 0 });
      expect(await storedDiff(a, b)).toMatchObject({ status: 'identical', diffPercentage: 0, diffPixels: 0 });
    });

    it('persists nothing for valid images that cannot be measured (#1710: different sizes)', async () => {
      const a = shot('a', rgbPng(3, 3));
      const b = shot('b', rgbPng(3, 4));

      const result = await service.compareScreenshots(a, b);

      expect(!result.success && result.error.name).toBe('VisualDiffNotMeasuredError');
      expect(await storedDiff(a, b)).toBeUndefined();
    });

    it.each([
      ['empty files', Buffer.alloc(0)],
      ['equal text named .png', 'hello'],
      ['equal truncated PNGs', tinyPng().subarray(0, 20)],
      ['missing files', null],
    ])('persists nothing and reports not measured for %s', async (_name, bytes) => {
      const a = shot('a', bytes);
      const b = shot('b', bytes);

      const result = await service.compareScreenshots(a, b);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.name).toBe('VisualDiffNotMeasuredError');
        expect(result.error.message).toMatch(/nothing was compared/);
      }
      expect(await storedDiff(a, b)).toBeUndefined();
    });
  });

  describe('baselines', () => {
    it('records a valid image as a baseline and reads it back', async () => {
      const result = await service.setBaseline(shot('good', tinyPng()), 'first');

      expect(result.success).toBe(true);
      if (result.success) {
        const stored = await memory.get<{ screenshotId: string }>(`visual-regression:baseline-by-id:${result.value.id}`, NS);
        expect(stored?.screenshotId).toBe('good');
      }
    });

    it.each([
      ['an empty file', Buffer.alloc(0)],
      ['text named .png', 'hello'],
      ['a truncated PNG', tinyPng().subarray(0, 40)],
      ['a missing file', null],
    ])('never creates a baseline from %s', async (_name, bytes) => {
      const result = await service.setBaseline(shot('bad', bytes), 'first');

      expect(!result.success && result.error.name).toBe('ScreenshotNotCapturedError');
      expect(await memory.search('*baseline*')).toHaveLength(0);
      expect(await memory.get(`visual-regression:screenshot:bad`, NS)).toBeUndefined();
    });

    describe('updateBaseline', () => {
      // #1716: updateBaseline reads the baseline from the visual-regression namespace
      const existing = {
        id: 'baseline-1', url: 'https://example.com',
        viewport: { width: 1, height: 1, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
        createdAt: new Date(), updatedAt: new Date(), screenshotId: 'good', version: 1,
      };
      const readBack = () => memory.get<{ screenshotId: string; version: number }>('visual-regression:baseline-by-id:baseline-1', NS);

      it('replaces the baseline with a valid image', async () => {
        await memory.set('visual-regression:baseline-by-id:baseline-1', existing, NS);

        const update = await service.updateBaseline('baseline-1', shot('next', tinyPng(5, 5, 5)), 'update');

        expect(update.success && update.value).toMatchObject({ screenshotId: 'next', version: 2 });
      });

      it.each([
        ['text named .png', 'not an image'],
        ['a truncated PNG', tinyPng().subarray(0, 40)],
      ])('keeps the existing baseline when offered %s', async (_name, bytes) => {
        await memory.set('visual-regression:baseline-by-id:baseline-1', existing, NS);

        const update = await service.updateBaseline('baseline-1', shot('bad', bytes), 'update');

        expect(update.success).toBe(false);
        if (!update.success) expect(update.error.message).toMatch(/Baseline baseline-1 kept: .*not a valid image/);
        expect(await readBack()).toMatchObject({ screenshotId: 'good', version: 1 });
        expect(await memory.search('*baseline:*')).toHaveLength(0);
      });
    });
  });
});
