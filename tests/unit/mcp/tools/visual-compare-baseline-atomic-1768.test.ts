/**
 * #1768: an interrupted baseline creation must never turn later identical
 * captures into 100% visual failures.
 *
 * Real VisualCompareTool and VisualTesterService over one shared
 * InMemoryBackend; only capture is injected (valid opaque 32x32 PNGs, a unique
 * ID and path per call). A wrapper around memory.set throws once at a chosen
 * write, either before forwarding it (the write never happened) or after
 * forwarding it (the write happened but the acknowledgement was lost). The
 * tool and service are recreated for every call, as a new process would.
 *
 * Every sequence checks measured verdicts too (passed with 0 pixels, failed
 * with 1,024 real changed pixels), so always abstaining cannot satisfy it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { VisualCompareTool } from '../../../../src/mcp/tools';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { baselineRecordKey } from '../../../../src/domains/visual-accessibility/services/visual-baseline-store';
import { InMemoryBackend } from '../../../../src/kernel/memory-backend';
import { VisualRegressionService } from '../../../../src/domains/visual-accessibility/services/visual-regression';
import { FilePath } from '../../../../src/shared/value-objects/index';
import { ok } from '../../../../src/shared/types/index';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';

const URL = 'http://127.0.0.1:9/fixed';
const VIEWPORT = { width: 32, height: 32, name: 'tiny' };
const DOMAIN_VIEWPORT = { width: 32, height: 32, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const NS = { namespace: 'visual-accessibility' };
const SCREENSHOT_PREFIX = 'visual-accessibility:screenshot:';
const SCOPED_PREFIX = 'visual-accessibility:baseline:v2:';
const DIFF_PREFIX = 'visual-accessibility:diff:';
type Colour = 'black' | 'white';
type Fault = { prefix: string; when: 'before' | 'after' } | undefined;

let dir: string;
let shotCounter = 0;

function solidPng(colour: Colour): Buffer {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(colour === 'black' ? 0 : 255);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255; // opaque
  return PNG.sync.write(png);
}

/** One shared InMemoryBackend whose next write to `fault.prefix` throws once. */
function faultyBackend() {
  const backend = new InMemoryBackend();
  let fault: Fault;
  const realSet = backend.set.bind(backend);
  backend.set = async (key, value, options) => {
    if (fault && key.startsWith(fault.prefix)) {
      const { when } = fault;
      fault = undefined;
      if (when === 'after') await realSet(key, value, options);
      throw new Error(`injected storage fault ${when} writing ${key}`);
    }
    return realSet(key, value, options);
  };
  return { backend, armOnce(next: Fault) { fault = next; } };
}

function newCapture(colour: Colour, fullPage: boolean): Screenshot {
  const id = `shot-${++shotCounter}`;
  const path = join(dir, `${id}-${colour}.png`);
  writeFileSync(path, solidPng(colour));
  return {
    id, url: URL, viewport: DOMAIN_VIEWPORT, timestamp: new Date(), path: FilePath.create(path),
    metadata: { browser: 'chromium', os: 'linux', fullPage, loadTime: 1, captureBackend: 'agent-browser', imageWidth: 32, imageHeight: 32, imageFormat: 'png' },
  } as Screenshot;
}

/** One qe/visual/compare call through a freshly created tool and service. */
async function run(backend: InMemoryBackend, baselineDir: string, colour: Colour, fullPage = true) {
  const tool = new VisualCompareTool();
  const service = new VisualTesterService({ memory: backend }, { enableLLMAnalysis: false });
  vi.spyOn(service, 'openCaptureRun').mockImplementation(async () => ({
    backend: 'agent-browser',
    captureScreenshot: async () => ok(newCapture(colour, fullPage)),
    captureElement: vi.fn(),
    close: async () => undefined,
  }) as never);
  (tool as unknown as { visualTester: unknown }).visualTester = service;
  const result = await tool.invoke({ urls: [URL], viewports: [VIEWPORT], threshold: 0, fullPage, baselineDir });
  expect(result.success, result.error).toBe(true);
  return { comparison: result.data!.comparisons[0], data: result.data! };
}

async function scopedRecord(backend: InMemoryBackend, baselineDir: string) {
  return backend.get<{ screenshot: { id: string } }>(baselineRecordKey(baselineDir, URL, DOMAIN_VIEWPORT), NS);
}

function expectMeasured(c: { status: string; diffPixels: number; diffPercentage: number }, status: 'passed' | 'failed') {
  expect(c.status).toBe(status);
  expect(c).toMatchObject(status === 'passed' ? { diffPixels: 0, diffPercentage: 0 } : { diffPixels: 1024, diffPercentage: 100 });
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1768-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { vi.stubEnv('AQE_VISUAL_LAUNCH_BROWSER', 'false'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('qe/visual/compare after an interrupted baseline write (#1768)', () => {
  it('the issue sequence: a fault before the screenshot write leaves no dangling reference; identical retries are measured', async () => {
    const { backend, armOnce } = faultyBackend();
    armOnce({ prefix: SCREENSHOT_PREFIX, when: 'before' });

    const seed = await run(backend, 'A', 'black');
    expect(seed.comparison).toMatchObject({ status: 'not-measured', measured: false, diffPercentage: -1 });
    expect(seed.comparison.notMeasuredReason).toMatch(/injected storage fault/);
    expect(await scopedRecord(backend, 'A')).toBeUndefined(); // nothing published

    expect((await run(backend, 'A', 'black')).comparison.status).toBe('new'); // clean re-seed
    expectMeasured((await run(backend, 'A', 'black')).comparison, 'passed');
    expectMeasured((await run(backend, 'A', 'white')).comparison, 'failed');
  });

  it('distinguishes identical and opposite first retries after the same fault', async () => {
    const { backend, armOnce } = faultyBackend();
    armOnce({ prefix: SCREENSHOT_PREFIX, when: 'before' });
    await run(backend, 'A', 'black');

    expect((await run(backend, 'A', 'white')).comparison.status).toBe('new');
    expectMeasured((await run(backend, 'A', 'black')).comparison, 'failed');
    expectMeasured((await run(backend, 'A', 'white')).comparison, 'passed');
  });

  it.each([
    ['before the screenshot write', SCREENSHOT_PREFIX, 'before', 'not-measured'],
    ['after the screenshot write (lost acknowledgement)', SCREENSHOT_PREFIX, 'after', 'new'],
    ['before the scoped reference write', SCOPED_PREFIX, 'before', 'not-measured'],
    ['after the scoped reference write (lost acknowledgement)', SCOPED_PREFIX, 'after', 'new'],
  ] as const)('a fault %s yields a usable reference or none, never a dangling one', async (_name, prefix, when, seedStatus) => {
    const { backend, armOnce } = faultyBackend();
    armOnce({ prefix, when });

    const seed = await run(backend, 'A', 'black');
    expect(seed.comparison.status).toBe(seedStatus);
    const record = await scopedRecord(backend, 'A');
    if (record) {
      // A published reference always has its screenshot entry too.
      expect(await backend.get(`${SCREENSHOT_PREFIX}${record.screenshot.id}`, NS)).toBeDefined();
    }

    const first = await run(backend, 'A', 'black');
    expect(first.comparison.status).toBe(seedStatus === 'new' ? 'passed' : 'new');
    expectMeasured((await run(backend, 'A', 'black')).comparison, 'passed');
    expectMeasured((await run(backend, 'A', 'white')).comparison, 'failed');
  });

  it('a fault while persisting the diff keeps the measured verdict', async () => {
    const { backend, armOnce } = faultyBackend();
    await run(backend, 'A', 'black');
    armOnce({ prefix: DIFF_PREFIX, when: 'before' });
    expectMeasured((await run(backend, 'A', 'black')).comparison, 'passed');
    armOnce({ prefix: DIFF_PREFIX, when: 'before' });
    expectMeasured((await run(backend, 'A', 'white')).comparison, 'failed');
  });

  it('a fault re-recording an existing reference keeps the old approved reference', async () => {
    const { backend, armOnce } = faultyBackend();
    await run(backend, 'A', 'black');
    const before = await scopedRecord(backend, 'A');
    // The tool never overwrites an existing reference; a failed service-level
    // re-record must leave the old one in place too.
    const service = new VisualTesterService({ memory: backend }, { enableLLMAnalysis: false });
    armOnce({ prefix: SCOPED_PREFIX, when: 'before' });
    const result = await service.setBaseline(newCapture('white', true), 'A');
    expect(result.success).toBe(false);
    expect(await scopedRecord(backend, 'A')).toEqual(before);
    expectMeasured((await run(backend, 'A', 'black')).comparison, 'passed');
  });

  it('two concurrent first writers leave one fully readable reference', async () => {
    const { backend } = faultyBackend();
    const writer = () => new VisualTesterService({ memory: backend }, { enableLLMAnalysis: false });
    const black = newCapture('black', true);
    const white = newCapture('white', true);
    const results = await Promise.all([writer().setBaseline(black, 'A'), writer().setBaseline(white, 'A')]);
    expect(results.every((r) => r.success)).toBe(true);

    const record = await scopedRecord(backend, 'A');
    expect([black.id, white.id]).toContain(record!.screenshot.id);
    expect(await backend.get(`${SCREENSHOT_PREFIX}${record!.screenshot.id}`, NS)).toBeDefined();
    const winner: Colour = record!.screenshot.id === black.id ? 'black' : 'white';
    expectMeasured((await run(backend, 'A', winner)).comparison, 'passed');
    expectMeasured((await run(backend, 'A', winner === 'black' ? 'white' : 'black')).comparison, 'failed');
  });

  it('compares a pre-fix dangling reference (scoped record, no screenshot entry) against its embedded screenshot', async () => {
    const { backend } = faultyBackend();
    await run(backend, 'A', 'black');
    const record = await scopedRecord(backend, 'A');
    await backend.delete(`${SCREENSHOT_PREFIX}${record!.screenshot.id}`, NS); // the v3.17.3 split state

    expectMeasured((await run(backend, 'A', 'black')).comparison, 'passed');
    const white = (await run(backend, 'A', 'white')).comparison;
    expectMeasured(white, 'failed');
    expect(white.baselineId).toBe(record!.screenshot.id);
  });

  it('reports a reference whose image is gone as not-measured, keeps the reference and never re-seeds over it', async () => {
    const { backend } = faultyBackend();
    await run(backend, 'A', 'black');
    const record = await scopedRecord(backend, 'A') as { screenshot: { id: string; path: { value?: string } | string } };
    const path = typeof record.screenshot.path === 'string' ? record.screenshot.path : record.screenshot.path.value!;
    unlinkSync(path);

    for (let i = 0; i < 2; i++) {
      const { comparison, data } = await run(backend, 'A', 'black');
      expect(comparison).toMatchObject({ status: 'not-measured', measured: false, diffPercentage: -1, baselineId: record.screenshot.id });
      expect(comparison.notMeasuredReason).toMatch(/does not exist/);
      expect(data.summary).toMatchObject({ failed: 0, passed: 0, notMeasured: 1, avgDiffPercentage: -1 });
      expect(data.recommendations.join(' ')).toMatch(/reference|baseline/i);
      expect(data.recommendations.join(' ')).not.toMatch(/no screenshot was captured/);
    }
    expect(await scopedRecord(backend, 'A')).toEqual(record);
  });

  it('keeps scopes separate and fullPage mismatches unmeasured under the same backend', async () => {
    const { backend, armOnce } = faultyBackend();
    armOnce({ prefix: SCREENSHOT_PREFIX, when: 'before' });
    await run(backend, 'A', 'black');
    expect((await run(backend, 'B', 'white')).comparison.status).toBe('new');
    expectMeasured((await run(backend, 'B', 'white')).comparison, 'passed');
    expectMeasured((await run(backend, 'B', 'black')).comparison, 'failed');
    expect((await run(backend, 'B', 'white', false)).comparison.status).toBe('not-measured');
  });
});

describe('VisualTesterService.compare by ID (#1768)', () => {
  it('reports a baseline ID with no screenshot record as not measured, not a generic error', async () => {
    const service = new VisualTesterService({ memory: new InMemoryBackend() }, { enableLLMAnalysis: false });
    const result = await service.compare(newCapture('black', true), 'missing-id');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.name).toBe('VisualDiffNotMeasuredError');
      expect(result.error.message).toMatch(/missing-id/);
    }
  });

  it('reports a storage read failure as not measured', async () => {
    const backend = new InMemoryBackend();
    backend.get = async () => { throw new Error('disk I/O error'); };
    const service = new VisualTesterService({ memory: backend }, { enableLLMAnalysis: false });
    const result = await service.compare(newCapture('black', true), 'any');
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.name).toBe('VisualDiffNotMeasuredError');
  });
});

describe('VisualRegressionService baseline write order (#1768)', () => {
  const VR_SCREENSHOT = 'visual-regression:screenshot:';

  it('publishes no baseline when storing its screenshot fails', async () => {
    const { backend, armOnce } = faultyBackend();
    const service = new VisualRegressionService(backend, null);
    armOnce({ prefix: VR_SCREENSHOT, when: 'before' });
    expect((await service.setBaseline(newCapture('black', true))).success).toBe(false);
    expect(await service.getBaseline(URL, DOMAIN_VIEWPORT)).toBeNull();
  });

  it('keeps the last usable baseline when storing the update screenshot fails', async () => {
    const { backend, armOnce } = faultyBackend();
    const service = new VisualRegressionService(backend, null);
    const first = newCapture('black', true);
    const set = await service.setBaseline(first);
    expect(set.success).toBe(true);
    armOnce({ prefix: VR_SCREENSHOT, when: 'before' });
    expect((await service.updateBaseline(set.success ? set.value.id : '', newCapture('white', true), 'update')).success).toBe(false);
    expect((await service.getBaseline(URL, DOMAIN_VIEWPORT))?.screenshotId).toBe(first.id);
    expect(await backend.get(`${VR_SCREENSHOT}${first.id}`, { namespace: 'visual-regression' })).toBeDefined();
  });
});
