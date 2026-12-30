/**
 * #1760: qe/visual/compare keys each baseline by its baselineDir.
 *
 * Two suites with the same URL and viewport but different baselineDir values
 * share one memory backend. Each must record and compare against its own
 * reference; neither may pass against the other's image. The memory backend
 * round-trips values through JSON, as the SQLite store does (#1716). Captures
 * are real solid-colour PNGs; the diff is the real pixelmatch/pngjs path.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { VisualCompareTool } from '../../../../src/mcp/tools';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { FilePath } from '../../../../src/shared/value-objects/index';
import { ok } from '../../../../src/shared/types/index';
import type { Screenshot } from '../../../../src/domains/visual-accessibility/interfaces';

const URL = 'http://127.0.0.1:9/fixed';
const VIEWPORT = { width: 32, height: 32, name: 'tiny' };
type Colour = 'black' | 'white';

let dir: string;
let shotCounter = 0;

function solidPng(colour: Colour): Buffer {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(colour === 'black' ? 0 : 255);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255; // opaque
  return PNG.sync.write(png);
}

/** A JSON round-tripping store shared by every tool and service in a test. */
function jsonStore(entries = new Map<string, string>()) {
  const k = (key: string, ns?: string) => `${ns ?? 'default'}::${key}`;
  return {
    entries,
    async set(key: string, value: unknown, options?: { namespace?: string }) { entries.set(k(key, options?.namespace), JSON.stringify(value)); },
    async get(key: string, options?: { namespace?: string }) {
      const raw = entries.get(k(key, options?.namespace));
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    async delete(key: string, options?: { namespace?: string }) { return entries.delete(k(key, options?.namespace)); },
    async has(key: string, options?: { namespace?: string }) { return entries.has(k(key, options?.namespace)); },
    async search() { return []; },
  };
}

/** A tool over a real VisualTesterService whose capture returns the next fixture colour. */
function toolOver(store: ReturnType<typeof jsonStore>, fullPage = true) {
  const tool = new VisualCompareTool();
  const service = new VisualTesterService({ memory: store as never }, { enableLLMAnalysis: false });
  const queue: Colour[] = [];
  vi.spyOn(service, 'openCaptureRun').mockImplementation(async () => ({
    backend: 'agent-browser',
    captureScreenshot: async (url: string, options?: { viewport?: Screenshot['viewport'] }) => {
      const colour = queue.shift() ?? 'black';
      const path = join(dir, `shot-${++shotCounter}-${colour}.png`);
      writeFileSync(path, solidPng(colour));
      return ok({
        id: `shot-${shotCounter}`,
        url,
        viewport: options!.viewport!,
        timestamp: new Date(),
        path: FilePath.create(path),
        metadata: { browser: 'chromium', os: 'linux', fullPage, loadTime: 1, captureBackend: 'agent-browser', imageWidth: 32, imageHeight: 32, imageFormat: 'png' },
      } as Screenshot);
    },
    captureElement: vi.fn(),
    close: async () => undefined,
  }) as never);
  (tool as unknown as { visualTester: unknown }).visualTester = service;
  return {
    async run(baselineDir: string | undefined, colour: Colour, extra: Record<string, unknown> = {}) {
      queue.push(colour);
      const result = await tool.invoke({
        urls: [URL], viewports: [VIEWPORT], threshold: 0, fullPage,
        ...(baselineDir === undefined ? {} : { baselineDir }), ...extra,
      });
      return result;
    },
  };
}

async function step(t: ReturnType<typeof toolOver>, baselineDir: string | undefined, colour: Colour) {
  const result = await t.run(baselineDir, colour);
  expect(result.success, result.error).toBe(true);
  return result.data!.comparisons[0];
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1760-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { vi.stubEnv('AQE_VISUAL_LAUNCH_BROWSER', 'false'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('qe/visual/compare baselineDir isolation (#1760)', () => {
  // The issue's matrix: A and B are two suites; each needs its own reference.
  const MATRIX: Array<[string, Colour, string]> = [
    ['A', 'black', 'new'],
    ['B', 'white', 'new'],
    ['B', 'black', 'failed'],
    ['A', 'black', 'passed'],
    ['A', 'white', 'failed'],
  ];
  const dirs = { A: 'suites/a/baselines', B: 'suites/b/baselines' } as Record<string, string>;

  it('gives each baselineDir its own reference with one reused tool', async () => {
    const t = toolOver(jsonStore());
    for (const [suite, colour, expected] of MATRIX) {
      const c = await step(t, dirs[suite], colour);
      expect(c.status, `${suite} ${colour}`).toBe(expected);
      if (expected === 'failed') expect(c).toMatchObject({ diffPixels: 1024, diffPercentage: 100 });
      if (expected === 'passed') expect(c).toMatchObject({ diffPixels: 0, diffPercentage: 0 });
    }
  });

  it('gives the same verdicts with separate tool instances over one store, and with the directories swapped', async () => {
    for (const order of [['A', 'B'], ['B', 'A']]) {
      const store = jsonStore();
      const tools = { A: toolOver(store), B: toolOver(store) } as Record<string, ReturnType<typeof toolOver>>;
      const swapped = { A: dirs[order[0]], B: dirs[order[1]] } as Record<string, string>;
      for (const [suite, colour, expected] of MATRIX) {
        expect((await step(tools[suite], swapped[suite], colour)).status, `${order} ${suite} ${colour}`).toBe(expected);
      }
    }
  });

  it('reports which baseline and baselineDir each comparison used, and never another suite\'s reference', async () => {
    const t = toolOver(jsonStore());
    const a = await step(t, dirs.A, 'black');
    const b = await step(t, dirs.B, 'white');
    const bAgain = await step(t, dirs.B, 'white');
    expect(a).toMatchObject({ status: 'new', baselineDir: dirs.A });
    expect(b).toMatchObject({ status: 'new', baselineDir: dirs.B });
    expect(bAgain).toMatchObject({ status: 'passed', baselineDir: dirs.B, baselinePath: b.screenshotPath });
    expect(bAgain.baselineId).toBeDefined();
    expect(bAgain.baselinePath).not.toBe(a.screenshotPath);
  });

  it('keeps scoped references after a reload (new services over the same serialized entries)', async () => {
    const entries = new Map<string, string>();
    await step(toolOver(jsonStore(entries)), dirs.A, 'black');
    await step(toolOver(jsonStore(entries)), dirs.B, 'white');
    const reloaded = new Map(JSON.parse(JSON.stringify([...entries])) as Array<[string, string]>);
    const t = toolOver(jsonStore(reloaded));
    expect((await step(t, dirs.A, 'black')).status).toBe('passed');
    expect((await step(t, dirs.B, 'white')).status).toBe('passed');
    expect((await step(t, dirs.B, 'black')).status).toBe('failed');
  });

  it('creates two references when A and B run concurrently', async () => {
    const store = jsonStore();
    const [a, b] = await Promise.all([step(toolOver(store), dirs.A, 'black'), step(toolOver(store), dirs.B, 'white')]);
    expect([a.status, b.status]).toEqual(['new', 'new']);
    const t = toolOver(store);
    expect((await step(t, dirs.A, 'black')).status).toBe('passed');
    expect((await step(t, dirs.B, 'white')).status).toBe('passed');
  });

  it('treats equivalent spellings of one directory as one scope', async () => {
    const t = toolOver(jsonStore());
    expect((await step(t, 'suites/a/baselines', 'black')).status).toBe('new');
    expect((await step(t, './suites/a/baselines/', 'black')).status).toBe('passed');
    expect((await step(t, 'suites\\a\\baselines', 'black')).status).toBe('passed');
  });

  it('keeps the default scope usable: omitted and the documented default are the same store', async () => {
    const t = toolOver(jsonStore());
    expect((await step(t, undefined, 'black'))).toMatchObject({ status: 'new', baselineDir: '.visual-baselines' });
    expect((await step(t, '.visual-baselines', 'black')).status).toBe('passed');
    expect((await step(t, undefined, 'white')).status).toBe('failed');
    expect((await step(t, dirs.A, 'white')).status).toBe('new');
  });

  it('does not compare against a legacy unscoped baseline record, in the default scope or any other', async () => {
    const store = jsonStore();
    // Seed a record the way the pre-#1760 key did: no scope, any directory could have written it.
    const legacy = toolOver(store);
    await step(legacy, dirs.A, 'black');
    const [scopedKey] = [...store.entries.keys()].filter((key) => key.includes(':baseline:'));
    const legacyKey = scopedKey.replace(/:baseline:v2:[^:]+:/, ':baseline:');
    expect(legacyKey).not.toBe(scopedKey);
    store.entries.set(legacyKey, store.entries.get(scopedKey)!.replace(/.*"screenshot":(\{.*\})\}$/, '$1'));
    store.entries.delete(scopedKey);

    const t = toolOver(store);
    expect((await step(t, undefined, 'black')).status).toBe('new');
    expect((await step(t, dirs.B, 'black')).status).toBe('new');
    expect(store.entries.has(legacyKey)).toBe(true); // ignored, not deleted
  });

  it('refuses a stored reference whose recorded scope or URL does not match the lookup', async () => {
    const store = jsonStore();
    const t = toolOver(store);
    await step(t, dirs.A, 'black');
    const [key] = [...store.entries.keys()].filter((k) => k.includes(':baseline:'));
    store.entries.set(key, store.entries.get(key)!.replace(`"scope":"${dirs.A}"`, '"scope":"elsewhere"'));
    const c = await step(t, dirs.A, 'black');
    expect(c.status).toBe('new');
  });

  it('reports not-measured, not a pass, when the reference was captured in the other fullPage mode', async () => {
    const store = jsonStore();
    expect((await step(toolOver(store, true), dirs.A, 'black')).status).toBe('new');
    const viewportOnly = await step(toolOver(store, false), dirs.A, 'black');
    expect(viewportOnly).toMatchObject({ status: 'not-measured', measured: false, diffPercentage: -1 });
    expect(viewportOnly.notMeasuredReason).toMatch(/fullPage/);
    // The full-page reference is kept.
    expect((await step(toolOver(store, true), dirs.A, 'black')).status).toBe('passed');
  });

  it.each([
    ['empty', ''], ['whitespace only', '   '], ['holding a NUL character', 'a\u0000b'], ['over 1024 characters', 'x'.repeat(1025)],
  ])('rejects a baselineDir that is %s before reading or writing a reference', async (_label, baselineDir) => {
    const store = jsonStore();
    const result = await toolOver(store).run(baselineDir, 'black');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/baselineDir/);
    expect([...store.entries.keys()].filter((k) => k.includes(':baseline:'))).toEqual([]);
  });
});
