/**
 * #1696: the visual coordinator workflows never report a capture, diff, pass,
 * failure or baseline that did not happen.
 *
 * VisualTesterService has no browser capture backend, so every capture is
 * refused. The workflows report those steps as not measured. When a capture
 * does produce an image (stubbed here with real PNG files, #1713), only a
 * measured diff counts as passed or failed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VisualAccessibilityCoordinator } from '../../../../src/domains/visual-accessibility/coordinator';
import type { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import type { Screenshot, Viewport } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';
import { ok } from '../../../../src/shared/types';
import {
  createCoordinatorTestContext,
  resetTestContext,
  type CoordinatorTestContext,
} from '../coordinator-test-utils';
import { rgbPng, tinyPng } from './image-fixtures';

const desktop: Viewport = { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const mobile: Viewport = { width: 375, height: 667, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

describe('#1696 visual coordinator workflows report no fabricated captures', () => {
  let ctx: CoordinatorTestContext;
  let coordinator: VisualAccessibilityCoordinator;
  let imageDir: string;

  const tester = (): VisualTesterService =>
    (coordinator as unknown as { visualTester: VisualTesterService }).visualTester;

  /** Make the capture step produce a real image file holding `bytes` (#1713: a valid PNG). */
  function captureWritesImage(bytesFor: (url: string, call: number) => Buffer): void {
    let call = 0;
    vi.spyOn(tester(), 'captureScreenshot').mockImplementation(async (url, options) => {
      call++;
      const id = `shot-${call}`;
      const path = join(imageDir, `${id}.png`);
      writeFileSync(path, bytesFor(url, call));
      const shot: Screenshot = {
        id, url, viewport: options?.viewport ?? desktop, timestamp: new Date(),
        path: FilePath.create(path),
        metadata: { browser: 'chromium', os: process.platform, fullPage: false, loadTime: 50 },
      };
      // Mirror what a real capture backend would persist for compare() lookups
      await ctx.memory.set(`visual-accessibility:screenshot:${id}`, shot);
      return ok(shot);
    });
  }

  beforeEach(async () => {
    ctx = createCoordinatorTestContext();
    coordinator = new VisualAccessibilityCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      publishEvents: true,
      enableMinCutAwareness: false,
      enableConsensus: false,
      enableA2C: false,
    });
    await coordinator.initialize();
    imageDir = mkdtempSync(join(tmpdir(), 'aqe-visual-1696-'));
    // #1710: runVisualTests captures through one run's session; route that run
    // through the service's captureScreenshot so the capture spies below apply
    vi.spyOn(tester(), 'openCaptureRun').mockImplementation(async () => ({
      backend: null,
      captureScreenshot: (url, options) => tester().captureScreenshot(url, options),
      captureElement: (url, selector, options) => tester().captureElement(url, selector, options),
      close: async () => {},
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await coordinator.dispose();
    resetTestContext(ctx);
    rmSync(imageDir, { recursive: true, force: true });
  });

  describe('runVisualTests without a capture backend', () => {
    it('reports every URL/viewport as not measured, not failed or new', async () => {
      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop, mobile]);

      expect(result.success).toBe(true);
      if (!result.success) return;
      const report = result.value;
      expect(report.totalTests).toBe(2);
      expect(report.passed).toBe(0);
      expect(report.failed).toBe(0);
      expect(report.newBaselines).toBe(0);
      expect(report.notMeasured).toBe(2);
      expect(report.status).toBe('not-measured');
      expect(report.message).toMatch(/NOT MEASURED for 2 of 2/);
      for (const r of report.results) {
        expect(r.status).toBe('not-measured');
        expect(r.screenshot).toBeUndefined();
        expect(r.notMeasuredReason).toMatch(/not captured/i);
      }
    });

    it('records no baseline and no screenshot metadata', async () => {
      await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      const keys = Array.from((await ctx.memory.search('visual-accessibility:*')) ?? []);
      expect(keys.filter((k) => k.includes(':baseline:') || k.includes(':screenshot:'))).toEqual([]);
      expect(await tester().getBaseline('https://example.com/', desktop)).toBeNull();
    });

    it('publishes no visual regression event', async () => {
      await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      const published = (ctx.eventBus.publish as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => (c[0] as { type?: string }).type);
      expect(published.some((t) => typeof t === 'string' && t.includes('Regression'))).toBe(false);
    });

    it('treats a "successful" capture whose image file does not exist as not measured', async () => {
      vi.spyOn(tester(), 'captureScreenshot').mockResolvedValue(ok({
        id: 'ghost', url: 'https://example.com/', viewport: desktop, timestamp: new Date(),
        path: FilePath.create(join(imageDir, 'ghost.png')),
        metadata: { browser: 'chromium', os: process.platform, fullPage: false, loadTime: 1783 },
      }));
      const setBaseline = vi.spyOn(tester(), 'setBaseline');

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success && result.value.results[0].status).toBe('not-measured');
      expect(setBaseline).not.toHaveBeenCalled();
    });
  });

  describe('runVisualTests with real images', () => {
    it('records a first capture as a new baseline', async () => {
      captureWritesImage(() => tinyPng(10, 20, 30));

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success && result.value.newBaselines).toBe(1);
      expect(result.success && result.value.status).toBe('measured');
    });

    it.each([
      ['an empty file', Buffer.alloc(0), /image file is empty/],
      ['text named .png', Buffer.from('same'), /not a PNG or JPEG/],
      ['a truncated PNG', tinyPng().subarray(0, 20), /PNG is truncated/],
    ])('#1713: does not record a capture holding %s as a baseline', async (_name, bytes, reason) => {
      captureWritesImage(() => bytes);
      const setBaseline = vi.spyOn(tester(), 'setBaseline');

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.newBaselines).toBe(0);
      expect(result.value.results[0].status).toBe('not-measured');
      expect(result.value.results[0].notMeasuredReason).toMatch(reason);
      expect(setBaseline).not.toHaveBeenCalled();
      expect(await tester().getBaseline('https://example.com/', desktop)).toBeNull();
    });

    it('#1713: keeps the existing baseline when a recapture is truncated', async () => {
      captureWritesImage((_url, call) => (call === 1 ? tinyPng(10, 20, 30) : tinyPng(10, 20, 30).subarray(0, 40)));
      await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success && result.value.results[0].status).toBe('not-measured');
      expect(result.success && result.value.passed).toBe(0);
      expect((await tester().getBaseline('https://example.com/', desktop))?.id).toBe('shot-1');
    });

    it('passes a byte-identical recapture', async () => {
      captureWritesImage(() => tinyPng(10, 20, 30));
      await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success && result.value.passed).toBe(1);
      expect(result.success && result.value.results[0].diff?.status).toBe('identical');
    });

    it('reports a recapture of a different size as not measured, not a regression (#1710)', async () => {
      captureWritesImage((_url, call) => rgbPng(call, 1));
      await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop]);

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.failed).toBe(0);
      expect(result.value.notMeasured).toBe(1);
      expect(result.value.results[0].status).toBe('not-measured');
      expect(result.value.results[0].notMeasuredReason).toMatch(/images of different sizes are not compared/);
    });

    it('reports a partial run when only some captures produced images', async () => {
      let call = 0;
      const real = tester().captureScreenshot.bind(tester());
      captureWritesImage(() => tinyPng(10, 20, 30));
      const spy = vi.mocked(tester().captureScreenshot);
      const writes = spy.getMockImplementation()!;
      spy.mockImplementation(async (url, options) => (++call === 1 ? writes(url, options) : real(url, options)));

      const result = await coordinator.runVisualTests(['https://example.com/'], [desktop, mobile]);

      expect(result.success && result.value.status).toBe('partial');
      expect(result.success && result.value.notMeasured).toBe(1);
    });
  });

  describe('runVisualRegression', () => {
    it('reports pages as not measured (-1), never as a 100% diff', async () => {
      const result = await coordinator.runVisualRegression({
        baselineUrl: 'http://localhost:3000',
        compareUrl: 'http://localhost:3001',
        pages: ['/home', '/about'],
      });

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.status).toBe('not-measured');
      expect(result.value.notMeasured).toBe(2);
      for (const d of result.value.differences) {
        expect(d.measured).toBe(false);
        expect(d.diffPercentage).toBe(-1);
        expect(d.passed).toBe(false);
        expect(d.notMeasuredReason).toMatch(/not captured/i);
      }
    });

    it('measures identical baseline and compare images', async () => {
      captureWritesImage(() => tinyPng(10, 20, 30));

      const result = await coordinator.runVisualRegression({
        baselineUrl: 'http://a', compareUrl: 'http://b', pages: ['/'],
      });

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.status).toBe('measured');
      expect(result.value.differences[0]).toMatchObject({ measured: true, diffPercentage: 0, passed: true });
    });
  });

  describe('compareScreenshots', () => {
    it('refuses unknown screenshots instead of returning a simulated pass', async () => {
      const result = await coordinator.compareScreenshots({ baseline: 'nope-1', current: 'nope-2' });

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toMatch(/not measured.*baseline nope-1 and current nope-2/);
    });

    it('returns the compare error instead of a pass when the diff cannot be measured', async () => {
      captureWritesImage((_url, call) => rgbPng(call, 1));
      await tester().captureScreenshot('https://example.com/', { viewport: desktop });
      await tester().captureScreenshot('https://example.com/', { viewport: desktop });

      const result = await coordinator.compareScreenshots({ baseline: 'shot-1', current: 'shot-2' });

      expect(result.success).toBe(false);
    });

    it('passes byte-identical stored screenshots', async () => {
      captureWritesImage(() => tinyPng(10, 20, 30));
      await tester().captureScreenshot('https://example.com/', { viewport: desktop });
      await tester().captureScreenshot('https://example.com/', { viewport: desktop });

      const result = await coordinator.compareScreenshots({ baseline: 'shot-1', current: 'shot-2' });

      expect(result.success && result.value).toMatchObject({ diffPercentage: 0, passed: true });
    });
  });

  describe('testResponsiveDesign', () => {
    it('reports viewports as not measured, not passed', async () => {
      const result = await coordinator.testResponsiveDesign({
        url: 'http://localhost:3000',
        viewports: [{ width: 375, height: 667, name: 'mobile' }, { width: 1920, height: 1080 }],
      });

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.status).toBe('not-measured');
      expect(result.value.viewportResults.map((v) => v.viewport)).toEqual(['mobile', '1920x1080']);
      for (const v of result.value.viewportResults) {
        expect(v.passed).toBe(false);
        expect(v.measured).toBe(false);
        expect(v.notMeasuredReason).toMatch(/not captured/i);
      }
    });

    it('does not count a captured image as a passed layout check', async () => {
      captureWritesImage(() => tinyPng());

      const result = await coordinator.testResponsiveDesign({ url: 'http://x', viewports: [{ width: 800, height: 600 }] });

      expect(result.success && result.value.viewportResults[0]).toMatchObject({ passed: false, measured: false });
      expect(result.success && result.value.viewportResults[0].notMeasuredReason).toMatch(/no layout check/);
    });
  });

  describe('plugin runVisualTest workflow action (CLI `aqe visual test` / MCP pipeline_run)', () => {
    it('returns not-measured results with a reason instead of new baselines', async () => {
      const { VisualAccessibilityPlugin } = await import('../../../../src/domains/visual-accessibility/plugin.js');
      const plugin = new VisualAccessibilityPlugin(ctx.eventBus, ctx.memory, ctx.agentCoordinator);
      await plugin.initialize();
      const registerAction = vi.fn();
      plugin.getAPI<{ registerWorkflowActions: (o: unknown) => void }>()
        .registerWorkflowActions({ registerAction });
      const handler = registerAction.mock.calls.find((c) => c[1] === 'runVisualTest')![2] as
        (input: Record<string, unknown>, context: unknown) => Promise<{ success: boolean; value?: Record<string, unknown> }>;

      // #1710: a workflow visual step is explicit; launchBrowser: false (as pipeline YAML gives it) opts out
      const result = await handler({ url: 'https://example.com/', launchBrowser: 'false' }, {});

      expect(result.success).toBe(true);
      const out = result.value as {
        passed: number; failed: number; newBaselines: number; notMeasured: number; status: string; message: string;
        results: Array<{ status: string; notMeasuredReason?: string; diffPercentage?: number }>;
      };
      expect(out).toMatchObject({ passed: 0, failed: 0, newBaselines: 0, status: 'not-measured' });
      expect(out.notMeasured).toBe(out.results.length);
      expect(out.message).toMatch(/NOT MEASURED/);
      for (const r of out.results) {
        expect(r.status).toBe('not-measured');
        expect(r.notMeasuredReason).toMatch(/not captured.*browser launch is turned off/i);
        expect(r.diffPercentage).toBeUndefined();
      }
      await plugin.dispose();
    });
  });
});
