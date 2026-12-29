/**
 * #1710: real screenshot capture for visual regression through agent-browser.
 * The browser client is mocked (London style): these tests check which calls
 * the capture session makes, never a real browser.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';
import {
  LAUNCH_OFF_REASON,
  NO_CAPTURE_BACKEND_REASON,
  explicitRunLaunchesBrowser,
  openVisualCaptureRun,
  type VisualCaptureRunOptions,
} from '../../../../src/domains/visual-accessibility/services/visual-capture-session';
import { VisualTesterService } from '../../../../src/domains/visual-accessibility/services/visual-tester';
import { explicitVisualRun } from '../../../../src/domains/visual-accessibility/plugin';
import type { IAgentBrowserClient, IBrowserClient } from '../../../../src/integrations/browser/types';
import type { Viewport } from '../../../../src/domains/visual-accessibility/interfaces';
import { ok, err } from '../../../../src/shared/types';
import { PNG_SIGNATURE, pngChunk, pngHeader } from './image-fixtures';
import { VisualAccessibilityCoordinator } from '../../../../src/domains/visual-accessibility/coordinator';
import { AgentBrowserCommandExecutor } from '../../../../src/integrations/browser/agent-browser/command-executor';
import { createCoordinatorTestContext, resetTestContext, type CoordinatorTestContext } from '../coordinator-test-utils';

const viewport: Viewport = { width: 800, height: 600, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

/** A valid RGB PNG of the given size (all black). */
function png(width: number, height: number): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3)]);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', pngHeader(width, height)),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

type MockClient = IAgentBrowserClient & Record<string, ReturnType<typeof vi.fn>>;

/** A mocked agent-browser client whose screenshot writes a `w`x`h` PNG to the requested path. */
function mockClient(image = { width: 3, height: 2 }): MockClient {
  return {
    tool: 'agent-browser',
    isAvailable: vi.fn().mockResolvedValue(true),
    launch: vi.fn().mockResolvedValue(ok({ id: 's', tool: 'agent-browser', status: 'active', createdAt: new Date() })),
    quit: vi.fn().mockResolvedValue(ok(undefined)),
    setViewport: vi.fn().mockResolvedValue(ok(undefined)),
    navigate: vi.fn().mockResolvedValue(ok({ url: 'http://x/', title: '', success: true, durationMs: 1 })),
    waitForElement: vi.fn().mockResolvedValue(ok(undefined)),
    screenshot: vi.fn().mockImplementation(async (opts: { path: string }) => {
      writeFileSync(opts.path, png(image.width, image.height));
      return ok({ path: opts.path, format: 'png', dimensions: { width: 1280, height: 720 } });
    }),
  } as unknown as MockClient;
}

describe('#1710 visual capture session', () => {
  let dir: string;
  const base = (): Omit<VisualCaptureRunOptions, 'launchBrowser'> => ({
    screenshotDirectory: dir, defaultViewport: viewport, captureTimeout: 2000,
  });

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aqe-1710-cap-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

  it('an explicit run launches one session for all captures and closes it', async () => {
    const client = mockClient();
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const a = await run.captureScreenshot('http://127.0.0.1:1/a', { viewport });
    const b = await run.captureScreenshot('http://127.0.0.1:1/b', { viewport });
    await run.close();
    await run.close();

    expect(a.success && b.success).toBe(true);
    expect(run.backend).toBe('agent-browser');
    expect(client.launch).toHaveBeenCalledTimes(1);
    expect(client.launch).toHaveBeenCalledWith({ headless: true, sessionName: expect.stringMatching(/^aqe-a11y-\d+-/) });
    expect(client.quit).toHaveBeenCalledTimes(1);
  });

  it('a passive stage does not acquire or launch a browser', async () => {
    const acquireClient = vi.fn();
    const run = await openVisualCaptureRun({ ...base(), acquireClient });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/', { viewport });

    expect(acquireClient).not.toHaveBeenCalled();
    expect(run.backend).toBeNull();
    expect(!shot.success && shot.error.name).toBe('ScreenshotNotCapturedError');
    expect(!shot.success && shot.error.message).toBe(`Screenshot not captured for http://127.0.0.1:1/ at 800x600: ${NO_CAPTURE_BACKEND_REASON}`);
  });

  it('respects the opt-out for an explicit run', async () => {
    const acquireClient = vi.fn();
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: false, acquireClient });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/');

    expect(acquireClient).not.toHaveBeenCalled();
    expect(!shot.success && shot.error.message).toContain(LAUNCH_OFF_REASON);
  });

  it('resolves launch for explicit runs: caller, then AQE_VISUAL_LAUNCH_BROWSER, then config', () => {
    expect(explicitRunLaunchesBrowser(undefined, true, {})).toBe(true);
    expect(explicitRunLaunchesBrowser(undefined, false, {})).toBe(false);
    expect(explicitRunLaunchesBrowser(undefined, true, { AQE_VISUAL_LAUNCH_BROWSER: 'false' })).toBe(false);
    expect(explicitRunLaunchesBrowser(undefined, true, { AQE_VISUAL_LAUNCH_BROWSER: '0' })).toBe(false);
    expect(explicitRunLaunchesBrowser(true, true, { AQE_VISUAL_LAUNCH_BROWSER: 'off' })).toBe(true);
    expect(explicitRunLaunchesBrowser(false, true, {})).toBe(false);
  });

  it('reports not captured when no browser is available, without launching', async () => {
    const client = mockClient();
    client.isAvailable.mockResolvedValue(false);
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/', { viewport });

    expect(client.launch).not.toHaveBeenCalled();
    expect(!shot.success && shot.error.message).toMatch(/at 800x600: agent-browser is not available/);
  });

  it('reports not captured when the factory gives a client other than agent-browser', async () => {
    const other = { tool: 'vibium', launch: vi.fn() } as unknown as IBrowserClient;
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => other });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/');

    expect(other.launch).not.toHaveBeenCalled();
    expect(!shot.success && shot.error.message).toMatch(/only agent-browser can capture/);
  });

  it('closes the session when launch fails and reports not captured', async () => {
    const client = mockClient();
    client.launch.mockResolvedValue(err(new Error('chromium missing')));
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/');

    expect(client.quit).toHaveBeenCalledTimes(1);
    expect(!shot.success && shot.error.message).toMatch(/session could not be launched \(chromium missing\)/);
  });

  it('closes the session after a failed capture and records nothing', async () => {
    const client = mockClient();
    client.navigate.mockResolvedValue(err(new Error('net::ERR_CONNECTION_REFUSED')));
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/', { viewport });
    await run.close();

    expect(!shot.success && shot.error.message).toMatch(/page could not be loaded \(net::ERR_CONNECTION_REFUSED\)/);
    expect(client.screenshot).not.toHaveBeenCalled();
    expect(client.quit).toHaveBeenCalledTimes(1);
  });

  it('a timed-out capture is not captured, the session is not reused, and close still quits', async () => {
    const client = mockClient();
    client.navigate.mockReturnValue(new Promise(() => {}));
    const run = await openVisualCaptureRun({ ...base(), captureTimeout: 50, launchBrowser: true, acquireClient: async () => client });

    const first = await run.captureScreenshot('http://127.0.0.1:1/a');
    const second = await run.captureScreenshot('http://127.0.0.1:1/b');
    await run.close();

    expect(!first.success && first.error.message).toMatch(/timed out after 50ms/);
    expect(!second.success && second.error.message).toMatch(/session was not used again/);
    expect(client.navigate).toHaveBeenCalledTimes(1);
    expect(client.quit).toHaveBeenCalledTimes(1);
  });

  it('passes the viewport and fullPage through to the browser', async () => {
    const client = mockClient();
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    await run.captureScreenshot('http://127.0.0.1:1/', { viewport, fullPage: true, waitForSelector: '#ready' });

    expect(client.setViewport).toHaveBeenCalledWith(800, 600);
    expect(client.waitForElement).toHaveBeenCalledWith('#ready', 5000);
    expect(client.screenshot).toHaveBeenCalledWith({ path: expect.stringMatching(/\.png$/), fullPage: true });
  });

  it('records the dimensions read from the image and the capturing backend', async () => {
    const client = mockClient({ width: 3, height: 2 });
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/', { viewport });

    expect(shot.success).toBe(true);
    if (!shot.success) return;
    expect(shot.value.viewport).toEqual(viewport);
    expect(shot.value.path.value.startsWith(dir)).toBe(true);
    expect(shot.value.metadata).toMatchObject({
      captureBackend: 'agent-browser', imageWidth: 3, imageHeight: 2, imageFormat: 'png', fullPage: false,
    });
  });

  it('refuses an image the browser reported but did not write', async () => {
    const client = mockClient();
    client.screenshot.mockResolvedValue(ok({ path: join(dir, 'never.png'), format: 'png', dimensions: { width: 1, height: 1 } }));
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/');

    expect(!shot.success && shot.error.message).toMatch(/does not exist/);
  });

  it('captures one element by selector, never full page', async () => {
    const client = mockClient();
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = await run.captureElement('http://127.0.0.1:1/', '#box', { viewport, fullPage: true });

    expect(client.screenshot).toHaveBeenCalledWith({ path: expect.any(String), fullPage: false, selector: '#box' });
    expect(shot.success && shot.value.metadata.selector).toBe('#box');
  });

  it.each([
    ['a file: URL', 'file:///etc/hosts', undefined, /scheme file: is not allowed/],
    ['a selector starting with "-"', 'http://127.0.0.1:1/', '--full', /starts with "-"/],
  ])('refuses %s without driving the browser', async (_name, url, selector, reason) => {
    const client = mockClient();
    const run = await openVisualCaptureRun({ ...base(), launchBrowser: true, acquireClient: async () => client });

    const shot = selector ? await run.captureElement(url, selector) : await run.captureScreenshot(url);

    expect(!shot.success && shot.error.message).toMatch(reason);
    expect(client.navigate).not.toHaveBeenCalled();
  });
});

describe('#1710 VisualTesterService capture wiring', () => {
  const memory = { get: vi.fn(), set: vi.fn() } as never;

  it('captureScreenshot without a backend stays honestly not captured', async () => {
    const shot = await new VisualTesterService({ memory }).captureScreenshot('http://127.0.0.1:1/');

    expect(!shot.success && shot.error.message).toMatch(/no browser capture backend is available to VisualTesterService/);
  });

  it('captureScreenshot with an injected client opens and closes one session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aqe-1710-svc-'));
    try {
      const client = mockClient();
      const service = new VisualTesterService({ memory, browserClient: client }, { screenshotDirectory: dir });

      const shot = await service.captureScreenshot('http://127.0.0.1:1/', { viewport });

      expect(shot.success).toBe(true);
      expect(client.launch).toHaveBeenCalledTimes(1);
      expect(client.quit).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('openCaptureRun honours config.launchBrowser = false for explicit runs', async () => {
    const run = await new VisualTesterService({ memory }, { launchBrowser: false }).openCaptureRun({ explicit: true });

    const shot = await run.captureScreenshot('http://127.0.0.1:1/');

    expect(!shot.success && shot.error.message).toContain(LAUNCH_OFF_REASON);
  });
});

describe('#1710 explicitVisualRun (workflow step and task input)', () => {
  it.each([
    [{}, { explicit: true }],
    [{ launchBrowser: false }, { explicit: true, launchBrowser: false }],
    [{ launchBrowser: 'false' }, { explicit: true, launchBrowser: false }],
    [{ launchBrowser: 'TRUE', fullPage: 'true' }, { explicit: true, launchBrowser: true, fullPage: true }],
    [{ launchBrowser: 'maybe' }, { explicit: true }],
  ])('reads %j as %j', (input, expected) => {
    expect(explicitVisualRun(input as Record<string, unknown>)).toEqual(expected);
  });
});

describe('#1710 coordinator runVisualTests opens one capture run and always closes it', () => {
  let ctx: CoordinatorTestContext;
  let coordinator: VisualAccessibilityCoordinator;
  const close = vi.fn();
  const capture = vi.fn();

  beforeEach(async () => {
    ctx = createCoordinatorTestContext();
    coordinator = new VisualAccessibilityCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
      publishEvents: false, enableMinCutAwareness: false, enableConsensus: false, enableA2C: false,
    });
    await coordinator.initialize();
    close.mockReset().mockResolvedValue(undefined);
    capture.mockReset().mockResolvedValue(err(new Error('Screenshot not captured: test')));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await coordinator.dispose();
    resetTestContext(ctx);
  });

  function spyRun(): ReturnType<typeof vi.fn> {
    const tester = (coordinator as unknown as { visualTester: VisualTesterService }).visualTester;
    return vi.spyOn(tester, 'openCaptureRun').mockResolvedValue({
      backend: 'agent-browser', captureScreenshot: capture, captureElement: vi.fn(), close,
    }) as unknown as ReturnType<typeof vi.fn>;
  }

  it('a passive call opens a run that launches nothing', async () => {
    const open = spyRun();

    await coordinator.runVisualTests(['http://127.0.0.1:1/'], [viewport]);

    expect(open).toHaveBeenCalledWith({ explicit: undefined, launchBrowser: undefined });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('an explicit call passes explicit, launchBrowser and fullPage, one run for all pairs', async () => {
    const open = spyRun();

    await coordinator.runVisualTests(['http://127.0.0.1:1/a', 'http://127.0.0.1:1/b'], [viewport],
      { explicit: true, launchBrowser: false, fullPage: true });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ explicit: true, launchBrowser: false });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledWith('http://127.0.0.1:1/a', { viewport, fullPage: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the run when a capture throws', async () => {
    spyRun();
    capture.mockRejectedValue(new Error('browser crashed'));

    const result = await coordinator.runVisualTests(['http://127.0.0.1:1/'], [viewport], { explicit: true });

    expect(result.success).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('#1710 agent-browser screenshot arguments', () => {
  it('puts the selector and path after "--" so neither is read as a flag', async () => {
    const executor = new AgentBrowserCommandExecutor({});
    const execute = vi.spyOn(executor, 'execute').mockResolvedValue({ success: true });

    await executor.screenshot('/tmp/a.png', true);
    await executor.screenshot('/tmp/b.png', false, '#box');
    await executor.screenshot();

    expect(execute.mock.calls).toEqual([
      ['screenshot', ['--full', '--', '/tmp/a.png']],
      ['screenshot', ['--', '#box', '/tmp/b.png']],
      ['screenshot', ['--json']],
    ]);
  });
});
