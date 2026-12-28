/**
 * #1722: the Vibium fallback client performs nothing that needs a browser,
 * and a failed viewport capture carries no screenshot path.
 *
 * Kept outside tests/** /vibium/** so test:ci (which excludes that glob) runs it.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FallbackVibiumClient } from '../../../src/integrations/vibium/fallback';
import { VibiumUnavailableError } from '../../../src/integrations/vibium/errors';
import type { VibiumClient } from '../../../src/integrations/vibium/types';
import { createE2ETestRunnerService } from '../../../src/domains/test-execution';
import type { E2ETestCase } from '../../../src/domains/test-execution/types/e2e-step.types';
import { ViewportCaptureService } from '../../../src/domains/visual-accessibility/services/viewport-capture';
import type { Viewport } from '../../../src/domains/visual-accessibility/interfaces';
import { MockMemoryBackend } from '../domains/plugin-test-utils';

const mobile: Viewport = { width: 375, height: 667, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
// No real agent-browser in unit tests
const noAgentBrowser = { preferAgentBrowser: false };

describe('#1722 FallbackVibiumClient reports no browser work it did not do', () => {
  let client: FallbackVibiumClient;

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    client = new FallbackVibiumClient();
    await client.initialize();
    await client.launch();
  });

  const operations: Array<[string, (c: FallbackVibiumClient) => Promise<{ success: boolean; error?: Error }>, string]> = [
    ['navigate', (c) => c.navigate({ url: 'https://example.com' }), 'Navigation to https://example.com not performed'],
    ['getPageInfo', (c) => c.getPageInfo(), 'Page info not available'],
    ['goBack', (c) => c.goBack(), 'Back navigation not performed'],
    ['goForward', (c) => c.goForward(), 'Forward navigation not performed'],
    ['reload', (c) => c.reload(), 'Reload not performed'],
    ['findElement', (c) => c.findElement({ selector: '#a' }), 'Element #a not looked up'],
    ['findElements', (c) => c.findElements({ selector: '.a' }), 'Elements .a not looked up'],
    ['waitForElement', (c) => c.waitForElement('#a'), 'Wait for #a not performed'],
    ['click', (c) => c.click({ selector: '#a' }), 'Click on #a not performed'],
    ['type', (c) => c.type({ selector: '#a', text: 'x' }), 'Typing into #a not performed'],
    ['getText', (c) => c.getText('#a'), 'Text of #a not read'],
    ['getAttribute', (c) => c.getAttribute('#a', 'href'), 'Attribute href of #a not read'],
  ];

  it.each(operations)('%s returns VibiumUnavailableError with the reason', async (_name, op, reason) => {
    const result = await op(client);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(VibiumUnavailableError);
    expect(result.error?.message).toContain(reason);
    expect(result.error?.message).toContain('no browser is available in fallback mode');
  });

  it('returns no stub values ("Fallback Page", "Fallback Text", "fallback-value")', async () => {
    const results = await Promise.all(operations.map(([, op]) => op(client)));

    const serialized = JSON.stringify(results);
    expect(serialized).not.toMatch(/Fallback Page|Fallback Text|Fallback Element|fallback-value|statusCode/);
  });

  it('does not record a URL that was never loaded', async () => {
    await client.navigate({ url: 'https://example.com' });

    expect((await client.getSession())?.currentUrl).toBeUndefined();
  });

  it('still starts a session, marked unavailable', async () => {
    const session = await client.getSession();

    expect(session?.status).toBe('unavailable');
    expect(await client.isAvailable()).toBe(false);
  });
});

describe('#1722 an E2E test run on the fallback client does not pass', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  const testCase = (required: boolean): E2ETestCase => ({
    id: 'login',
    name: 'login',
    description: 'open login and submit',
    baseUrl: 'https://example.com',
    steps: [
      { id: 'open', type: 'navigate', description: 'open', target: '/login', required },
      { id: 'submit', type: 'click', description: 'submit', target: '#submit', required },
    ],
  } as unknown as E2ETestCase);

  it('fails required steps with the no-browser reason', async () => {
    const client = new FallbackVibiumClient();
    await client.initialize();
    const runner = createE2ETestRunnerService(client as VibiumClient, { stopOnFirstFailure: false });

    const result = await runner.runTestCase(testCase(true));

    expect(result.success).toBe(false);
    expect(result.stepResults.map((s) => s.success)).toEqual([false, false]);
    for (const step of result.stepResults) {
      expect(String(step.error?.message)).toContain('no browser is available in fallback mode');
    }
  });

  it('marks optional steps failed with the reason (the case keeps the optional-step rule)', async () => {
    const client = new FallbackVibiumClient();
    await client.initialize();
    const runner = createE2ETestRunnerService(client as VibiumClient, { stopOnFirstFailure: false });

    const result = await runner.runTestCase(testCase(false));

    expect(result.stepResults.map((s) => s.success)).toEqual([false, false]);
    for (const step of result.stepResults) {
      expect(String(step.error?.message)).toContain('no browser is available in fallback mode');
    }
  });
});

describe('#1722 a failed viewport capture has no screenshot path', () => {
  let memory: MockMemoryBackend;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    memory = new MockMemoryBackend();
  });

  it('without any capture backend', async () => {
    const result = await new ViewportCaptureService(memory, undefined, noAgentBrowser).captureAtViewport('https://example.com', mobile);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.success).toBe(false);
    expect(result.value.screenshot).toBeUndefined();
    expect(result.value.error).toContain('Screenshot not captured');
  });

  it('with a fallback Vibium session', async () => {
    const fallback = new FallbackVibiumClient();
    await fallback.initialize();
    await fallback.launch();

    const result = await new ViewportCaptureService(memory, fallback, noAgentBrowser).captureAtViewport('https://example.com', mobile);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.success).toBe(false);
    expect(result.value.screenshot).toBeUndefined();
    expect(result.value.error).toContain('no browser is available in fallback mode');
  });

  it('when the capture throws', async () => {
    const broken = { getSession: async () => { throw new Error('session lookup broke'); } } as unknown as VibiumClient;

    const result = await new ViewportCaptureService(memory, broken, noAgentBrowser).captureAtViewport('https://example.com', mobile);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.success).toBe(false);
    expect(result.value.screenshot).toBeUndefined();
    expect(result.value.error).toContain('session lookup broke');
  });

  it('across multiple viewports, and stores no screenshot record', async () => {
    const result = await new ViewportCaptureService(memory, undefined, noAgentBrowser).captureAllViewports('https://example.com', [
      mobile,
      { ...mobile, width: 1280, height: 720, isMobile: false, hasTouch: false },
    ]);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.successCount).toBe(0);
    expect(result.value.failedCount).toBe(2);
    for (const capture of result.value.captures) {
      expect(capture.success).toBe(false);
      expect(capture.screenshot).toBeUndefined();
    }
    const keys = await memory.search('visual-accessibility:viewport-capture:screenshot:*');
    expect(keys).toEqual([]);
  });
});
