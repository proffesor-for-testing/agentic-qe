/**
 * #1716: visual-accessibility services read back what they wrote, through a
 * real HybridMemoryBackend (SQLite) on a temp fixture directory.
 *
 * The SQLite backend honours namespaces and stores values as JSON. Tests that
 * use an in-memory store missed both: a read with no namespace looked in the
 * default namespace, and a screenshot read back lost its FilePath.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HybridMemoryBackend } from '../../../../src/kernel/hybrid-backend';
import { resetUnifiedMemory } from '../../../../src/kernel/unified-memory';
import { VisualRegressionService } from '../../../../src/domains/visual-accessibility/services/visual-regression';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { EUComplianceService } from '../../../../src/domains/visual-accessibility/services/eu-compliance';
import { ViewportCaptureService } from '../../../../src/domains/visual-accessibility/services/viewport-capture';
import { AccessibilityTesterService } from '../../../../src/domains/visual-accessibility/services/accessibility-tester';
import { VisualAccessibilityCoordinator } from '../../../../src/domains/visual-accessibility/coordinator';
import {
  VISUAL_ACCESSIBILITY_NAMESPACE,
  VISUAL_REGRESSION_NAMESPACE,
} from '../../../../src/domains/visual-accessibility/memory-namespaces';
import { reviveFilePath, reviveScreenshot, reviveVisualDiff } from '../../../../src/domains/visual-accessibility/stored-evidence';
import type { Screenshot, VisualDiff } from '../../../../src/domains/visual-accessibility/interfaces';
import { FilePath } from '../../../../src/shared/value-objects';
import { createCoordinatorTestContext, resetTestContext, type CoordinatorTestContext } from '../coordinator-test-utils';
import { tinyPng } from './image-fixtures';
import { hashUrl } from '../../../../src/domains/visual-accessibility/services/accessibility-tester-heuristics';
import { DEFAULT_BASELINE_SCOPE, baselineRecordKey } from '../../../../src/domains/visual-accessibility/services/visual-baseline-store';

const URL = 'https://example.com';
const VIEWPORT = { width: 1, height: 1, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const VR_NS = { namespace: VISUAL_REGRESSION_NAMESPACE };
const VA_NS = { namespace: VISUAL_ACCESSIBILITY_NAMESPACE };

describe('visual-accessibility memory namespaces on HybridMemoryBackend (#1716)', () => {
  let dir: string;
  let memory: HybridMemoryBackend;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-visual-ns-1716-'));
    memory = new HybridMemoryBackend({ sqlite: { path: join(dir, 'memory.db') } });
    await memory.initialize();
  });
  afterEach(async () => {
    await memory.dispose();
    resetUnifiedMemory();
    rmSync(dir, { recursive: true, force: true });
  });

  const shot = (id: string, bytes: Buffer = tinyPng(7, 8, 9)): Screenshot => {
    const path = join(dir, `${id}.png`);
    writeFileSync(path, bytes);
    return {
      id, url: URL, timestamp: new Date(), path: FilePath.create(path), viewport: VIEWPORT,
      metadata: { browser: 'chromium', os: 'linux', fullPage: false, loadTime: 1 },
    };
  };

  describe('VisualRegressionService', () => {
    let service: VisualRegressionService;
    beforeEach(() => {
      service = new VisualRegressionService(memory, null, undefined, undefined, { useBrowserCapture: false });
    });

    it('reads back a baseline written by setBaseline', async () => {
      const set = await service.setBaseline(shot('a'), 'first', 'reviewer');
      expect(set.success).toBe(true);

      const baseline = await service.getBaseline(URL, VIEWPORT);

      expect(baseline).toMatchObject({ screenshotId: 'a', approvedBy: 'reviewer', version: 1 });
    });

    it('updates a baseline found by id (update path)', async () => {
      const set = await service.setBaseline(shot('a'), 'first');
      if (!set.success) throw set.error;

      const update = await service.updateBaseline(set.value.id, shot('b'), 'second');

      expect(update.success && update.value).toMatchObject({ screenshotId: 'b', version: 2 });
      expect(await service.getBaseline(URL, VIEWPORT)).toMatchObject({ screenshotId: 'b', version: 2 });
    });

    it('deletes a baseline found by id from both indexes', async () => {
      const set = await service.setBaseline(shot('a'), 'first');
      if (!set.success) throw set.error;

      const removed = await service.deleteBaseline(set.value.id);

      expect(removed.success).toBe(true);
      expect(await service.getBaseline(URL, VIEWPORT)).toBeNull();
      expect(await memory.get(`visual-regression:baseline-by-id:${set.value.id}`, VR_NS)).toBeUndefined();
    });

    it('reads back a diff written by compareScreenshots', async () => {
      const compared = await service.compareScreenshots(shot('x'), shot('y'));
      expect(compared.success).toBe(true);

      expect(await service.getDiff('x_y')).toMatchObject({ status: 'identical', diffPercentage: 0 });
    });

    it('reads back the baseline screenshot with a usable image path', async () => {
      const original = shot('a');
      await service.setBaseline(original, 'first');

      const stored = await (service as unknown as { getScreenshotById(id: string): Promise<Screenshot | null> })
        .getScreenshotById('a');

      expect(stored?.path.value).toBe(original.path.value);
      expect(stored?.timestamp).toBeInstanceOf(Date);
    });

    it('finds rows the old code wrote, so no migration is needed', async () => {
      // Exactly what the pre-fix setBaseline/storeDiff wrote
      const metadata = { id: 'legacy-1', url: URL, viewport: VIEWPORT, createdAt: new Date(), updatedAt: new Date(),
        screenshotId: 'legacy-shot', version: 3 };
      const key = (service as unknown as { getBaselineKey(u: string, v: typeof VIEWPORT): string }).getBaselineKey(URL, VIEWPORT);
      await memory.set(`visual-regression:baseline:${key}`, metadata, { namespace: 'visual-regression', persist: true });
      await memory.set('visual-regression:baseline-by-id:legacy-1', metadata, { namespace: 'visual-regression', persist: true });
      await memory.set('visual-regression:diff:old_new', { baselineId: 'old', comparisonId: 'new', diffPercentage: 0,
        diffPixels: 0, regions: [], status: 'identical' }, { namespace: 'visual-regression', ttl: 86400 * 30 });

      expect(await service.getBaseline(URL, VIEWPORT)).toMatchObject({ id: 'legacy-1', version: 3 });
      expect(await service.getDiff('old_new')).toMatchObject({ status: 'identical' });
      const update = await service.updateBaseline('legacy-1', shot('next'), 'update');
      expect(update.success && update.value).toMatchObject({ screenshotId: 'next', version: 4 });
    });

    it('does not read rows from another namespace (control)', async () => {
      const metadata = { id: 'other-1', url: URL, viewport: VIEWPORT, screenshotId: 's', version: 1 };
      const key = (service as unknown as { getBaselineKey(u: string, v: typeof VIEWPORT): string }).getBaselineKey(URL, VIEWPORT);
      await memory.set(`visual-regression:baseline:${key}`, metadata);
      await memory.set('visual-regression:baseline-by-id:other-1', metadata, { namespace: 'visual-accessibility' });
      await memory.set('visual-regression:diff:a_b', { status: 'identical' });

      expect(await service.getBaseline(URL, VIEWPORT)).toBeNull();
      expect(await service.getDiff('a_b')).toBeNull();
      const update = await service.updateBaseline('other-1', shot('next'), 'update');
      expect(!update.success && update.error.message).toBe('Baseline not found: other-1');
    });
  });

  describe('VisualTesterService (used by qe/visual/compare)', () => {
    let service: VisualTesterService;
    beforeEach(() => {
      service = new VisualTesterService({ memory });
    });

    it('reads back a baseline with a usable image path', async () => {
      const original = shot('base');
      await service.setBaseline(original);

      const baseline = await service.getBaseline(URL, VIEWPORT);

      expect(baseline?.id).toBe('base');
      expect(baseline?.path.value).toBe(original.path.value);
    });

    it('compares a new screenshot against the stored baseline', async () => {
      await service.setBaseline(shot('base', tinyPng(4, 4, 4)));
      const baseline = await service.getBaseline(URL, VIEWPORT);
      if (!baseline) throw new Error('baseline not found');

      const diff = await service.compare(shot('next', tinyPng(4, 4, 4)), baseline.id);

      expect(diff.success && diff.value).toMatchObject({ status: 'identical', diffPercentage: 0 });
    });

    it('does not read a baseline from the default namespace (control)', async () => {
      // #1760: the scoped key and record the service itself would write, in the wrong namespace
      const key = baselineRecordKey(DEFAULT_BASELINE_SCOPE, URL, VIEWPORT);
      await memory.set(key, { version: 2, scope: DEFAULT_BASELINE_SCOPE, url: URL, viewportKey: '1x1_1', screenshot: shot('elsewhere') });

      expect(await service.getBaseline(URL, VIEWPORT)).toBeNull();
    });
  });

  describe('other services', () => {
    it('EUComplianceService reads back its cached report', async () => {
      const eu = new EUComplianceService(memory);
      await (eu as unknown as { cacheReport(r: unknown): Promise<void> }).cacheReport({ url: URL, marker: 'cached' });

      expect(await eu.getCachedReport(URL)).toMatchObject({ marker: 'cached' });
    });

    it('ViewportCaptureService reads back a stored screenshot with its path', async () => {
      const vc = new ViewportCaptureService(memory);
      const original = shot('vc');
      await (vc as unknown as { storeScreenshot(s: Screenshot): Promise<void> }).storeScreenshot(original);

      expect((await vc.getScreenshot('vc'))?.path.value).toBe(original.path.value);
    });

    it('AccessibilityTesterService serves a cached contrast result from its namespace', async () => {
      const tester = new AccessibilityTesterService(memory, { useBrowserMode: false });
      const cached = [{ element: 'p', ratio: 21 }];
      await memory.set(`visual-accessibility:contrast:v3:${hashUrl(URL)}`, cached, VA_NS);

      const result = await tester.checkContrast(URL);

      expect(result.success && result.value).toEqual(cached);
    });

    it('AccessibilityTesterService ignores a contrast result in the default namespace (control)', async () => {
      const tester = new AccessibilityTesterService(memory, { useBrowserMode: false });
      await memory.set(`visual-accessibility:contrast:v3:${hashUrl(URL)}`, [{ element: 'p', ratio: 21 }]);

      const result = await tester.checkContrast(URL);

      expect(result.success).toBe(false); // no browser, so not measured
    });
  });

  describe('VisualAccessibilityCoordinator', () => {
    let ctx: CoordinatorTestContext;
    let coordinator: VisualAccessibilityCoordinator;
    beforeEach(async () => {
      ctx = createCoordinatorTestContext();
      coordinator = new VisualAccessibilityCoordinator(ctx.eventBus, memory, ctx.agentCoordinator, {
        publishEvents: false, enableMinCutAwareness: false, enableConsensus: false,
      });
    });
    afterEach(async () => {
      await coordinator.dispose();
      resetTestContext(ctx);
    });

    it('approveVisualChanges reads the stored diff and screenshot and sets the baseline', async () => {
      const next = shot('next');
      const diff: VisualDiff = { baselineId: 'base', comparisonId: 'next', diffPercentage: 5, diffPixels: 10, regions: [], status: 'changed' };
      await memory.set('visual-accessibility:diff:base_next', diff, VA_NS);
      await memory.set('visual-accessibility:screenshot:next', next, VA_NS);

      const approved = await coordinator.approveVisualChanges(['base_next'], 'looks right');

      expect(approved.success).toBe(true);
      const keys = await memory.search('visual-accessibility:baseline:*', 10, VA_NS);
      expect(keys).toHaveLength(1);
      // #1760: a scoped record; approval writes the default scope
      expect(keys[0]).toBe(baselineRecordKey(DEFAULT_BASELINE_SCOPE, URL, VIEWPORT));
      expect((await memory.get<{ screenshot: Screenshot }>(keys[0], VA_NS))?.screenshot.id).toBe('next');
    });

    it('getVisualTestingStatus counts baselines and pending diffs in its namespace only', async () => {
      await memory.set(baselineRecordKey(DEFAULT_BASELINE_SCOPE, URL, VIEWPORT), { screenshot: shot('a') }, VA_NS);
      await memory.set('visual-accessibility:baseline:legacy', shot('l'), VA_NS); // #1760: unscoped, never a reference
      await memory.set('visual-accessibility:diff:a_b', { status: 'changed' }, VA_NS);
      await memory.set('visual-accessibility:diff:a_c', { status: 'identical' }, VA_NS);
      await memory.set('visual-accessibility:baseline:ignored', shot('z')); // default namespace (control)

      const status = await coordinator.getVisualTestingStatus();

      expect(status.success && status.value).toMatchObject({ baselineCount: 1, pendingReviews: 1 });
      // #1760: the viewport is parsed from the scoped key (1x1 is a mobile width)
      expect(status.success && status.value.coverageByViewport.get('mobile')).toBe(100);
    });

    it('restores saved workflow state on initialize', async () => {
      await memory.set('visual-accessibility:coordinator:workflows', [
        { id: 'wf-1', type: 'visual', status: 'running', startedAt: new Date() },
      ], { namespace: 'visual-accessibility', persist: true });

      await coordinator.initialize();

      const restored = (coordinator as unknown as { workflows: Map<string, { status: string; error?: string }> }).workflows.get('wf-1');
      expect(restored).toMatchObject({ status: 'failed', error: 'Coordinator restarted' });
    });
  });

  describe('stored-evidence revivers', () => {
    it('rebuilds a FilePath from its JSON form, a string, or a FilePath', () => {
      const fp = FilePath.create('/x/a.png');
      expect(reviveFilePath(JSON.parse(JSON.stringify(fp)))?.value).toBe('/x/a.png');
      expect(reviveFilePath('/x/b.png')?.value).toBe('/x/b.png');
      expect(reviveFilePath(fp)).toBe(fp);
      expect(reviveFilePath(undefined)).toBeUndefined();
      expect(reviveFilePath({ _value: '' })).toBeUndefined();
      expect(reviveFilePath({})).toBeUndefined();
    });

    it('leaves a missing screenshot path missing, so validation still refuses it', () => {
      const raw = { id: 's', url: URL, viewport: VIEWPORT, timestamp: '2026-01-01T00:00:00.000Z', metadata: {} } as unknown as Screenshot;
      const revived = reviveScreenshot(raw);
      expect(revived?.path).toBeUndefined();
      expect(revived?.timestamp.toISOString()).toBe('2026-01-01T00:00:00.000Z');
      expect(reviveScreenshot(undefined)).toBeNull();
    });

    it('rebuilds a diff image path and omits an absent one', () => {
      const base = { baselineId: 'a', comparisonId: 'b', diffPercentage: 1, diffPixels: 1, regions: [], status: 'changed' as const };
      expect(reviveVisualDiff({ ...base, diffImagePath: { _value: '/d.png' } } as unknown as VisualDiff)?.diffImagePath?.value).toBe('/d.png');
      expect(reviveVisualDiff(base)).not.toHaveProperty('diffImagePath');
      expect(reviveVisualDiff(null)).toBeNull();
    });
  });
});
