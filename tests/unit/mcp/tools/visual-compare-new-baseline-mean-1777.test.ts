/**
 * #1777: a URL without a baseline must not dilute the mean diff of the URLs
 * that were compared, or hide the advice that depends on it.
 *
 * Real VisualCompareTool and VisualTesterService over one InMemoryBackend per
 * test; only capture is injected (opaque 32x32 PNGs with a chosen number of
 * changed pixels, or a failed capture).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { VisualCompareTool } from '../../../../src/mcp/tools';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { InMemoryBackend } from '../../../../src/kernel/memory-backend';
import { FilePath } from '../../../../src/shared/value-objects/index';
import { err, ok } from '../../../../src/shared/types/index';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';

const VIEWPORT = { width: 32, height: 32, name: 'tiny' };
const DOMAIN_VIEWPORT = { width: 32, height: 32, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const A = 'http://127.0.0.1:9/a';
const B = 'http://127.0.0.1:9/b';
const CHANGED = 20;
const CHANGED_PERCENT = (CHANGED / 1024) * 100;
const ADVICE = 'Consider increasing diff threshold or reviewing major changes';
/** Changed pixels of the capture of a URL, or 'unavailable' for a failed capture. */
type Shot = number | 'unavailable';

let dir: string;
let shotCounter = 0;

/** A black image whose first `changed` pixels are white. */
function png(changed: number): Buffer {
  const image = new PNG({ width: 32, height: 32 });
  for (let i = 0; i < image.data.length; i += 4) {
    image.data.fill(i / 4 < changed ? 255 : 0, i, i + 3);
    image.data[i + 3] = 255; // opaque
  }
  return PNG.sync.write(image);
}

function capture(url: string, changed: number): Screenshot {
  const id = `shot-${++shotCounter}`;
  const path = join(dir, `${id}.png`);
  writeFileSync(path, png(changed));
  return {
    id, url, viewport: DOMAIN_VIEWPORT, timestamp: new Date(), path: FilePath.create(path),
    metadata: { browser: 'chromium', os: 'linux', fullPage: true, loadTime: 1, captureBackend: 'agent-browser', imageWidth: 32, imageHeight: 32, imageFormat: 'png' },
  } as Screenshot;
}

/** One qe/visual/compare call over the URLs in order. */
async function run(backend: InMemoryBackend, shots: Array<[url: string, shot: Shot]>) {
  const tool = new VisualCompareTool();
  const service = new VisualTesterService({ memory: backend }, { enableLLMAnalysis: false });
  const byUrl = new Map(shots);
  vi.spyOn(service, 'openCaptureRun').mockImplementation(async () => ({
    backend: 'agent-browser',
    captureScreenshot: async (url: string) => {
      const shot = byUrl.get(url)!;
      return shot === 'unavailable' ? err(new Error('no browser')) : ok(capture(url, shot));
    },
    captureElement: vi.fn(),
    close: async () => undefined,
  }) as never);
  (tool as unknown as { visualTester: unknown }).visualTester = service;
  const result = await tool.invoke({
    urls: shots.map(([url]) => url), viewports: [VIEWPORT], threshold: 0, fullPage: true, baselineDir: 'A',
  });
  expect(result.success, result.error).toBe(true);
  const { summary } = result.data!;
  expect(summary.passed + summary.failed + summary.new + summary.notMeasured).toBe(summary.total);
  expect(summary.compared).toBe(summary.passed + summary.failed);
  return result.data!;
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1777-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { vi.stubEnv('AQE_VISUAL_LAUNCH_BROWSER', 'false'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('qe/visual/compare mean diff with new baselines (#1777)', () => {
  it.each([
    ['after', (shots: Array<[string, Shot]>) => shots],
    ['before', (shots: Array<[string, Shot]>) => [...shots].reverse()],
  ])('a new URL listed %s a changed one leaves its mean and advice alone', async (_name, order) => {
    const backend = new InMemoryBackend();
    await run(backend, [[A, 0]]);

    const identical = await run(backend, [[A, 0]]);
    expect(identical.summary).toMatchObject({ passed: 1, compared: 1, avgDiffPercentage: 0 });
    expect(identical.recommendations).not.toContain(ADVICE);

    const seeded = await run(backend, order([[A, CHANGED], [B, 0]]));
    expect(seeded.summary).toMatchObject({ total: 2, failed: 1, new: 1, compared: 1, avgDiffPercentage: CHANGED_PERCENT });
    expect(seeded.recommendations).toContain(ADVICE);
    expect(seeded.comparisons.find((c) => c.url === A)).toMatchObject({ status: 'failed', diffPixels: CHANGED });
    expect(seeded.comparisons.find((c) => c.url === B)).toMatchObject({ status: 'new', measured: false });

    // Now B has a baseline, so its identical capture is a real 0.
    const compared = await run(backend, order([[A, CHANGED], [B, 0]]));
    expect(compared.summary).toMatchObject({ passed: 1, failed: 1, new: 0, compared: 2, avgDiffPercentage: CHANGED_PERCENT / 2 });
    expect(compared.recommendations).not.toContain(ADVICE);
  });

  it.each([0, 1, 10])('%i new URLs do not change the mean', async (count) => {
    const backend = new InMemoryBackend();
    await run(backend, [[A, 0]]);
    const fresh = Array.from({ length: count }, (_, i): [string, Shot] => [`${B}${i}`, 0]);

    const { summary, recommendations } = await run(backend, [[A, CHANGED], ...fresh]);

    expect(summary).toMatchObject({ failed: 1, new: count, compared: 1, avgDiffPercentage: CHANGED_PERCENT });
    expect(recommendations).toContain(ADVICE);
  });

  it.each([
    ['only new URLs', [[A, 0], [B, 0]], { new: 2, notMeasured: 0 }],
    ['only unavailable captures', [[A, 'unavailable'], [B, 'unavailable']], { new: 0, notMeasured: 2 }],
    ['new and unavailable', [[A, 0], [B, 'unavailable']], { new: 1, notMeasured: 1 }],
  ] as Array<[string, Array<[string, Shot]>, object]>)('reports -1 for %s', async (_name, shots, counts) => {
    const { comparisons, summary } = await run(new InMemoryBackend(), shots);

    expect(summary).toMatchObject({ ...counts, compared: 0, avgDiffPercentage: -1 });
    for (const c of comparisons.filter((c) => c.status === 'not-measured')) {
      expect(c.notMeasuredReason).toBeTruthy();
    }
  });
});
