/**
 * #1708: the responsive tester, breakpoint analysis and the Vibium compare
 * and fallback paths report "not measured" with a reason instead of an
 * invented path, timing, score, breakpoint, diff percentage or pass.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ResponsiveTesterService,
  RESPONSIVE_NOT_MEASURED_REASON,
  RESPONSIVE_SIMULATION_REASON,
} from '../../../../src/domains/visual-accessibility/services/responsive-tester';
import { ViewportCaptureService } from '../../../../src/domains/visual-accessibility/services/viewport-capture';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { VisualDiffNotMeasuredError } from '../../../../src/domains/visual-accessibility/services/visual-capture-evidence';
import { VisualAccessibilityPlugin } from '../../../../src/domains/visual-accessibility/plugin';
import type { Screenshot, Viewport } from '../../../../src/domains/visual-accessibility/interfaces';
import { VibiumClientImpl } from '../../../../src/integrations/vibium/client';
import { FallbackVibiumClient } from '../../../../src/integrations/vibium/fallback';
import type { VibiumClient } from '../../../../src/integrations/vibium/types';
import type { IAgentBrowserClient } from '../../../../src/integrations/browser';
import { FilePath } from '../../../../src/shared/value-objects';
import { ok } from '../../../../src/shared/types';
import {
  MockEventBus,
  MockMemoryBackend,
  MockAgentCoordinator,
  createMockTaskRequest,
  createMockCallback,
} from '../plugin-test-utils';
import { rgbPng, tinyJpeg, tinyPng } from './image-fixtures';

const mobile: Viewport = { width: 375, height: 667, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const desktop: Viewport = { width: 1920, height: 1080, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
// Words the old URL heuristics turned into layout issues
const heuristicUrl = 'https://example.com/dashboard/table/form/nav/gallery/modal';

describe('#1708 ResponsiveTesterService reports nothing it did not measure', () => {
  let memory: MockMemoryBackend;

  beforeEach(() => {
    memory = new MockMemoryBackend();
  });

  it('testResponsiveness: no screenshot, timing, issue, score or pass without a browser', async () => {
    const result = await new ResponsiveTesterService(memory).testResponsiveness(heuristicUrl);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const r = result.value;
    expect(r.status).toBe('not-measured');
    expect(r.notMeasured).toBe(r.viewports.length);
    expect(r.layoutScore).toBe(-1);
    expect(r.breakpointIssues).toEqual([]);
    expect(r.recommendations).toEqual([]);
    expect(r.message).toContain(RESPONSIVE_NOT_MEASURED_REASON);
    for (const vp of r.viewports) {
      expect(vp.screenshot).toBeUndefined();
      expect(vp.renderTime).toBe(-1);
      expect(vp.passed).toBe(false);
      expect(vp.measured).toBe(false);
      expect(vp.layoutIssues).toEqual([]);
      expect(vp.notMeasuredReason).toBe(RESPONSIVE_NOT_MEASURED_REASON);
    }
  });

  it('stores the not-measured result, not a fabricated one', async () => {
    await new ResponsiveTesterService(memory).testResponsiveness('https://example.com');

    const keys = await memory.search('visual-accessibility:responsive:*');
    expect(keys).toHaveLength(1);
    const stored = await memory.get<{ status: string; layoutScore: number }>(keys[0]);
    expect(stored).toMatchObject({ status: 'not-measured', layoutScore: -1 });
  });

  it('simulation mode issues are synthetic and never measured, passed or scored', async () => {
    const service = new ResponsiveTesterService(memory, { simulationMode: true });
    const result = await service.testResponsiveness('https://example.com/a');

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.status).toBe('not-measured');
    expect(result.value.layoutScore).toBe(-1);
    expect(result.value.message).toContain(RESPONSIVE_SIMULATION_REASON);
    for (const vp of result.value.viewports) {
      expect(vp).toMatchObject({ measured: false, passed: false, renderTime: -1 });
      expect(vp.notMeasuredReason).toBe(RESPONSIVE_SIMULATION_REASON);
    }
  });

  it('testBreakpoint is not measured', async () => {
    const result = await new ResponsiveTesterService(memory).testBreakpoint(heuristicUrl, 375);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toMatchObject({ measured: false, passed: false, renderTime: -1, layoutIssues: [] });
    expect(result.value.viewport.width).toBe(375);
    expect(result.value.screenshot).toBeUndefined();
  });

  it('compareViewports returns a not-measured error, not a percentage from viewport sizes', async () => {
    const result = await new ResponsiveTesterService(memory).compareViewports('https://example.com', mobile, desktop);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(VisualDiffNotMeasuredError);
    expect(result.error.message).toMatch(/not measured.*no browser/i);
  });

  it('analyzeBreakpoints finds no content breaks and no coverage score without a browser', async () => {
    const result = await new ResponsiveTesterService(memory).analyzeBreakpoints('https://example.com/shop/product');

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toMatchObject({
      contentBreaks: [],
      suggestedBreakpoints: [],
      coverageScore: -1,
      measured: false,
    });
    expect(result.value.currentBreakpoints.length).toBeGreaterThan(0);
    expect(result.value.notMeasuredReason).toMatch(/not analyzed/);
  });
});

describe('#1708 visual-accessibility plugin responsive path', () => {
  let plugin: VisualAccessibilityPlugin;
  let eventBus: MockEventBus;
  let memory: MockMemoryBackend;
  let agents: MockAgentCoordinator;

  beforeEach(async () => {
    eventBus = new MockEventBus();
    memory = new MockMemoryBackend();
    agents = new MockAgentCoordinator();
    plugin = new VisualAccessibilityPlugin(eventBus, memory, agents);
    await plugin.initialize();
  });

  afterEach(async () => {
    await plugin.dispose();
    await eventBus.dispose();
    await memory.dispose();
    await agents.dispose();
  });

  it('test-responsiveness task returns a not-measured result', async () => {
    const { callback, waitForResult } = createMockCallback();
    const accepted = await plugin.executeTask(
      createMockTaskRequest('test-responsiveness', { url: heuristicUrl }),
      callback
    );
    expect(accepted.success).toBe(true);

    const result = await waitForResult();
    expect(result.success).toBe(true);
    const data = result.data as { status: string; layoutScore: number; viewports: Array<{ passed: boolean; measured: boolean }> };
    expect(data.status).toBe('not-measured');
    expect(data.layoutScore).toBe(-1);
    expect(data.viewports.every((v) => !v.passed && !v.measured)).toBe(true);
  });

  it('testResponsiveness and analyzeBreakpoints API methods are not measured', async () => {
    const api = plugin.getAPI<{
      testResponsiveness: ResponsiveTesterService['testResponsiveness'];
      analyzeBreakpoints: ResponsiveTesterService['analyzeBreakpoints'];
    }>();

    const tested = await api.testResponsiveness('https://example.com');
    const analyzed = await api.analyzeBreakpoints('https://example.com');

    expect(tested.success && tested.value.status).toBe('not-measured');
    expect(analyzed.success && analyzed.value.measured).toBe(false);
  });
});

/** An agent-browser stand-in whose screenshot is a valid PNG. */
function capturingBrowser(): IAgentBrowserClient {
  const done = vi.fn().mockResolvedValue(ok(undefined));
  return {
    tool: 'agent-browser',
    launch: vi.fn().mockResolvedValue(ok({ id: 's', tool: 'agent-browser', status: 'active', createdAt: new Date() })),
    quit: done,
    isAvailable: vi.fn().mockResolvedValue(true),
    navigate: vi.fn().mockResolvedValue(ok({ url: 'https://example.com', title: 't', success: true, durationMs: 1 })),
    setViewport: done,
    setDevice: done,
    waitForElement: done,
    screenshot: vi.fn().mockResolvedValue(ok({ base64: tinyPng().toString('base64'), format: 'png', dimensions: { width: 1, height: 1 } })),
    dispose: vi.fn().mockResolvedValue(undefined),
  } as unknown as IAgentBrowserClient;
}

describe('#1708 ViewportCaptureService.captureResponsiveBreakpoints', () => {
  let memory: MockMemoryBackend;

  beforeEach(() => {
    memory = new MockMemoryBackend();
  });

  it('reports no breakpoints, shifts or score when nothing was captured', async () => {
    const service = new ViewportCaptureService(memory, undefined, { preferAgentBrowser: false });
    const result = await service.captureResponsiveBreakpoints('https://example.com', 320, 1280);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.captures.every((c) => !c.success)).toBe(true);
    expect(result.value).toMatchObject({
      detectedBreakpoints: [],
      layoutShifts: [],
      responsiveScore: -1,
      measured: false,
      capturedCount: 0,
    });
    expect(result.value.notMeasuredReason).toMatch(/none of the \d+ viewports was captured/);
  });

  it('captured viewports are not a breakpoint analysis: still not measured, with the captures kept', async () => {
    const service = new ViewportCaptureService(memory, undefined, { browserClient: capturingBrowser() });
    const result = await service.captureResponsiveBreakpoints('https://example.com', 320, 1024, {
      stepSize: 1000,
      includeStandardBreakpoints: false,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.capturedCount).toBe(2);
    expect(result.value.captures.filter((c) => c.success)).toHaveLength(2);
    expect(result.value).toMatchObject({ detectedBreakpoints: [], layoutShifts: [], responsiveScore: -1, measured: false });
    expect(result.value.notMeasuredReason).toMatch(/2 of 2 viewports were captured, but no layout-analysis backend/);
  });
});

describe('#1708 Vibium compare and fallback', () => {
  let dir: string;
  const write = (name: string, bytes: Buffer): string => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1708-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const compare = (a: string, b: string, threshold?: number) => new VibiumClientImpl({}).compareScreenshots(a, b, threshold);

  it('byte-identical valid images match at 0%', async () => {
    const result = await compare(write('a.png', tinyPng(1, 2, 3)), write('b.png', tinyPng(1, 2, 3)));

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toMatchObject({ matches: true, differencePercent: 0, diffRegions: [] });
  });

  it('#1710: differing PNGs are measured pixel by pixel, not reported as 100%', async () => {
    const changed = (x: number, y: number): [number, number, number] => (x < 2 && y < 2 ? [255, 255, 255] : [0, 0, 0]);
    const result = await compare(write('a.png', rgbPng(10, 10)), write('b.png', rgbPng(10, 10, changed)), 0.01);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toMatchObject({
      matches: false,
      differencePercent: 4,
      diffRegions: [{ x: 0, y: 0, width: 2, height: 2 }],
    });
  });

  it('#1710: valid images of different sizes are not measured, never differencePercent 100', async () => {
    const result = await compare(write('a.png', rgbPng(10, 10)), write('b.png', rgbPng(10, 11)));

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('VISUAL_DIFF_NOT_MEASURED');
    expect(result.error.message).toMatch(/images of different sizes are not compared/);
  });

  it('#1710: differing JPEGs are not measured (pixel diff is PNG only)', async () => {
    const result = await compare(write('a.jpg', tinyJpeg(1)), write('b.jpg', tinyJpeg(2)));

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toMatch(/only PNG images are diffed/);
  });

  it('identical non-image files are not a match', async () => {
    const result = await compare(write('a.png', Buffer.from('text')), write('b.png', Buffer.from('text')));

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('VISUAL_DIFF_NOT_MEASURED');
    expect(result.error.message).toMatch(/not a valid image/);
  });

  it('a missing file is an error, not a diff', async () => {
    const result = await compare(join(dir, 'missing.png'), write('b.png', tinyPng()));

    expect(result.success).toBe(false);
  });

  it('VisualTesterService.compareWithBrowser does not turn an unmeasurable difference into a 100% failed diff', async () => {
    const memory = new MockMemoryBackend();
    const service = new VisualTesterService({ memory });
    const vibium = {
      isAvailable: vi.fn().mockResolvedValue(true),
      compareScreenshots: (a: string, b: string, t?: number) => new VibiumClientImpl({}).compareScreenshots(a, b, t),
    } as unknown as VibiumClient;
    service.setVibiumClient(vibium);
    const shot = (id: string, path: string): Screenshot => ({
      id, url: 'https://example.com', viewport: desktop, timestamp: new Date(), path: FilePath.create(path),
      metadata: { browser: 'chromium', os: process.platform, fullPage: false, loadTime: 10 },
    });
    const baseline = shot('base', write('base.png', tinyPng(0, 0, 0)));
    await memory.set('visual-accessibility:screenshot:base', baseline, { namespace: 'visual-accessibility' });

    const result = await service.compareWithBrowser(shot('cur', write('cur.png', rgbPng(2, 1))), 'base');

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(VisualDiffNotMeasuredError);
  });

  it('fallback client captures, compares and checks nothing', async () => {
    const fallback = new FallbackVibiumClient();
    const a = write('a.png', tinyPng());

    const results = [
      await fallback.screenshot(),
      await fallback.screenshot({ path: join(dir, 'out.png') }),
      await fallback.compareScreenshots(a, a),
      await fallback.checkAccessibility(),
    ];

    for (const r of results) {
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.code).toBe('VIBIUM_UNAVAILABLE');
    }
  });
});
