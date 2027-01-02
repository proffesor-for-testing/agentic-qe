/**
 * #1779: a qe/visual/compare call the caller withdrew must not publish the
 * references later runs are judged against.
 *
 * Real VisualCompareTool and VisualTesterService over an InMemoryBackend;
 * only capture is injected (valid opaque 32x32 PNGs, a unique ID and path per
 * call). Two URLs A and B, one viewport, threshold 0, a fresh backend per
 * case and a fresh tool and service per call. Every memory.set records
 * whether the signal was already aborted when the write started. Timing uses
 * deferred promises, never sleeps.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { VisualCompareTool } from '../../../../src/mcp/tools';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import {
  BaselineWriteCancelledError, baselineRecordKey, commitScopedBaseline,
} from '../../../../src/domains/visual-accessibility/services/visual-baseline-store';
import { InMemoryBackend } from '../../../../src/kernel/memory-backend';
import { FilePath } from '../../../../src/shared/value-objects/index';
import { ok } from '../../../../src/shared/types/index';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';

const A = 'http://127.0.0.1:9/a';
const B = 'http://127.0.0.1:9/b';
const VIEWPORT = { width: 32, height: 32, name: 'tiny' };
const DOMAIN_VIEWPORT = { width: 32, height: 32, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const NS = { namespace: 'visual-accessibility' };
const SCREENSHOT_PREFIX = 'visual-accessibility:screenshot:';
const SCOPED_PREFIX = 'visual-accessibility:baseline:v2:';
const SCOPE = 'suite';
type Colour = 'black' | 'white';
type Colours = Record<string, Colour>;

let dir: string;
let shotCounter = 0;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function solidPng(colour: Colour): Buffer {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(colour === 'black' ? 0 : 255);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255; // opaque
  return PNG.sync.write(png);
}

function newCapture(url: string, colour: Colour): Screenshot {
  const id = `shot-${++shotCounter}`;
  const path = join(dir, `${id}-${colour}.png`);
  writeFileSync(path, solidPng(colour));
  return {
    id, url, viewport: DOMAIN_VIEWPORT, timestamp: new Date(), path: FilePath.create(path),
    metadata: { browser: 'chromium', os: 'linux', fullPage: true, loadTime: 1, captureBackend: 'agent-browser', imageWidth: 32, imageHeight: 32, imageFormat: 'png' },
  } as Screenshot;
}

interface SetRecord { key: string; abortedAtStart: boolean }

/** An InMemoryBackend that records every write and can run a hook after one resolves. */
function recordingBackend() {
  const backend = new InMemoryBackend();
  const writes: SetRecord[] = [];
  let signal: AbortSignal | undefined;
  let afterSet: ((key: string) => void) | undefined;
  let lostAckPrefix: string | undefined;
  const realSet = backend.set.bind(backend);
  backend.set = async (key, value, options) => {
    writes.push({ key, abortedAtStart: signal?.aborted ?? false });
    await realSet(key, value, options);
    const hook = afterSet;
    if (hook) hook(key);
    if (lostAckPrefix && key.startsWith(lostAckPrefix)) {
      lostAckPrefix = undefined;
      throw new Error(`injected lost acknowledgement writing ${key}`);
    }
  };
  return {
    backend,
    writes,
    watch(next: AbortSignal | undefined) { signal = next; },
    onAfterSet(hook: ((key: string) => void) | undefined) { afterSet = hook; },
    loseAckOnce(prefix: string) { lostAckPrefix = prefix; },
  };
}
type Recorder = ReturnType<typeof recordingBackend>;

interface RunOptions {
  controller?: AbortController;
  /** Runs inside captureScreenshot before the image is returned. */
  duringCapture?: (url: string) => Promise<void> | void;
  onEvent?: (event: { status?: string }) => void;
}

/** One qe/visual/compare call through a freshly created tool and service. */
async function run(rec: Recorder, colours: Colours, opts: RunOptions = {}) {
  const tool = new VisualCompareTool();
  const service = new VisualTesterService({ memory: rec.backend }, { enableLLMAnalysis: false });
  const attempts: string[] = [];
  let closes = 0;
  vi.spyOn(service, 'openCaptureRun').mockImplementation(async () => ({
    backend: 'agent-browser',
    captureScreenshot: async (url: string) => {
      attempts.push(url);
      await opts.duringCapture?.(url);
      return ok(newCapture(url, colours[url]));
    },
    captureElement: vi.fn(),
    close: async () => { closes++; },
  }) as never);
  (tool as unknown as { visualTester: unknown }).visualTester = service;
  const events: Array<{ status?: string }> = [];
  rec.watch(opts.controller?.signal);
  const result = await tool.invoke(
    { urls: [A, B], viewports: [VIEWPORT], threshold: 0, baselineDir: SCOPE },
    {
      abortSignal: opts.controller?.signal,
      streaming: true,
      onStream: (event) => { events.push(event as { status?: string }); opts.onEvent?.(event as { status?: string }); },
    },
  );
  rec.watch(undefined);
  return { result, attempts, closes, events, statuses: result.data?.comparisons.map((c) => c.status) };
}

async function scopedRecord(rec: Recorder, url: string) {
  return rec.backend.get<{ screenshot: { id: string } }>(baselineRecordKey(SCOPE, url, DOMAIN_VIEWPORT), NS);
}

const scopedWrites = (rec: Recorder) => rec.writes.filter((w) => w.key.startsWith(SCOPED_PREFIX));

/** The acceptance for a cancelled seed: aborted, nothing published, B never attempted, an opened session closed once, no complete. */
async function expectWithdrawn(rec: Recorder, seed: Awaited<ReturnType<typeof run>>, closes = 1) {
  expect(seed.result).toMatchObject({ success: false, error: 'Operation aborted' });
  expect(scopedWrites(rec).filter((w) => w.abortedAtStart)).toEqual([]);
  expect(scopedWrites(rec)).toEqual([]);
  expect(seed.attempts.filter((u) => u === B)).toEqual([]);
  expect(seed.closes).toBe(closes);
  expect(seed.events.some((e) => e.status === 'complete')).toBe(false);
  expect(await scopedRecord(rec, A)).toBeUndefined();
  expect(await scopedRecord(rec, B)).toBeUndefined();

  // The next clean run establishes the references, and an identical run passes.
  const retry = await run(rec, { [A]: 'white', [B]: 'black' });
  expect(retry.result.success, retry.result.error).toBe(true);
  expect(retry.statuses).toEqual(['new', 'new']);
  const again = await run(rec, { [A]: 'white', [B]: 'black' });
  expect(again.statuses).toEqual(['passed', 'passed']);
  expect(again.result.data!.comparisons.map((c) => c.diffPixels)).toEqual([0, 0]);
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1779-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { vi.stubEnv('AQE_VISUAL_LAUNCH_BROWSER', 'false'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('qe/visual/compare after the caller withdraws (#1779)', () => {
  it('abort before invoke: aborted with no capture and no writes', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    controller.abort();
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, { controller });
    expect(seed.attempts).toEqual([]);
    expect(rec.writes).toEqual([]);
    await expectWithdrawn(rec, seed, 0); // no session was opened
  });

  it('abort in the first comparing callback: nothing captured further or published', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, {
      controller,
      onEvent: (e) => { if (e.status === 'comparing' && !controller.signal.aborted) controller.abort(); },
    });
    expect(seed.attempts).toEqual([]);
    await expectWithdrawn(rec, seed);
  });

  it('abort inside the first capture, before it returns its image', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    const started = deferred();
    const gate = deferred();
    const pending = run(rec, { [A]: 'black', [B]: 'black' }, {
      controller,
      duringCapture: async (url) => { if (url === A) { started.resolve(); await gate.promise; } },
    });
    await started.promise;
    controller.abort();
    gate.resolve();
    const seed = await pending;
    expect(seed.attempts).toEqual([A]);
    await expectWithdrawn(rec, seed);
  });

  it('abort right after the first by-ID write resolves: the scoped reference is never written', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    rec.onAfterSet((key) => { if (key.startsWith(SCREENSHOT_PREFIX)) controller.abort(); });
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, { controller });
    rec.onAfterSet(undefined);
    expect(rec.writes.filter((w) => w.key.startsWith(SCREENSHOT_PREFIX))).toHaveLength(1);
    await expectWithdrawn(rec, seed);
  });

  it('abort after A has committed: A survives, B stays absent and is never attempted', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    rec.onAfterSet((key) => { if (key.startsWith(SCOPED_PREFIX)) controller.abort(); });
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, { controller });
    rec.onAfterSet(undefined);

    expect(seed.result).toMatchObject({ success: false, error: 'Operation aborted' });
    expect(scopedWrites(rec)).toEqual([{ key: baselineRecordKey(SCOPE, A, DOMAIN_VIEWPORT), abortedAtStart: false }]);
    expect(seed.attempts).toEqual([A]);
    expect(seed.closes).toBe(1);
    expect(seed.events.some((e) => e.status === 'complete')).toBe(false);
    const a = await scopedRecord(rec, A);
    expect(a).toBeDefined();
    expect(await rec.backend.get(`${SCREENSHOT_PREFIX}${a!.screenshot.id}`, NS)).toBeDefined();
    expect(await scopedRecord(rec, B)).toBeUndefined();

    const retry = await run(rec, { [A]: 'white', [B]: 'black' });
    expect(retry.statuses).toEqual(['failed', 'new']);
    expect(retry.result.data!.comparisons[0].diffPixels).toBe(1024);
    expect(retry.result.data!.comparisons[0].baselineId).toBe(a!.screenshot.id);
  });

  it('control: a clean run seeds both, reports complete once and closes once', async () => {
    const rec = recordingBackend();
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, { controller: new AbortController() });
    expect(seed.result.success, seed.result.error).toBe(true);
    expect(seed.statuses).toEqual(['new', 'new']);
    expect(seed.closes).toBe(1);
    expect(seed.events.filter((e) => e.status === 'complete')).toHaveLength(1);

    const retry = await run(rec, { [A]: 'white', [B]: 'black' });
    expect(retry.statuses).toEqual(['failed', 'passed']);
    expect(retry.result.data!.comparisons.map((c) => c.diffPixels)).toEqual([1024, 0]);
  });

  it('control: a lost acknowledgement of the scoped write still publishes a usable reference', async () => {
    const rec = recordingBackend();
    rec.loseAckOnce(SCOPED_PREFIX);
    const seed = await run(rec, { [A]: 'black', [B]: 'black' }, { controller: new AbortController() });
    expect(seed.statuses).toEqual(['new', 'new']);
    const retry = await run(rec, { [A]: 'white', [B]: 'black' });
    expect(retry.statuses).toEqual(['failed', 'passed']);
  });
});

describe('commitScopedBaseline cancellation (#1779)', () => {
  it('an already-aborted signal stages and publishes nothing', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    controller.abort();
    await expect(commitScopedBaseline(rec.backend, SCOPE, newCapture(A, 'black'), { signal: controller.signal }))
      .rejects.toBeInstanceOf(BaselineWriteCancelledError);
    expect(rec.writes).toEqual([]);
  });

  it('an abort during staging stops before the scoped write starts', async () => {
    const rec = recordingBackend();
    const controller = new AbortController();
    rec.onAfterSet(() => controller.abort());
    await expect(commitScopedBaseline(rec.backend, SCOPE, newCapture(A, 'black'), { signal: controller.signal }))
      .rejects.toBeInstanceOf(BaselineWriteCancelledError);
    expect(rec.writes.map((w) => w.key.startsWith(SCREENSHOT_PREFIX))).toEqual([true]);
  });

  it('setBaseline reports the cancellation and keeps an existing reference', async () => {
    const rec = recordingBackend();
    const service = new VisualTesterService({ memory: rec.backend }, { enableLLMAnalysis: false });
    const first = newCapture(A, 'black');
    expect((await service.setBaseline(first, SCOPE)).success).toBe(true);
    const controller = new AbortController();
    controller.abort();
    const result = await service.setBaseline(newCapture(A, 'white'), SCOPE, { signal: controller.signal });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.name).toBe('BaselineWriteCancelledError');
    expect((await scopedRecord(rec, A))!.screenshot.id).toBe(first.id);
  });
});
