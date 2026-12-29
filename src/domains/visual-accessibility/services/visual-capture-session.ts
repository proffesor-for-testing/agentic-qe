/**
 * Agentic QE v3 - Browser capture session for visual regression (#1710)
 *
 * One visual-regression run opens at most one agent-browser session, captures
 * every URL/viewport through it, and always closes it. A run without a browser
 * (passive stages, launch turned off, agent-browser not runnable, launch
 * failed) captures nothing: each capture returns ScreenshotNotCapturedError
 * with the reason, never an invented image.
 *
 * Capture applies the requested viewport and fullPage, can capture a single
 * element by CSS selector, and records the dimensions read from the image file
 * itself plus the backend that took it.
 */

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { LoggerFactory } from '../../../logging/index.js';
import { Result, ok, err } from '../../../shared/types/index.js';
import { FilePath } from '../../../shared/value-objects/index.js';
import { toErrorMessage } from '../../../shared/error-utils.js';
import type { IAgentBrowserClient, IBrowserClient } from '../../../integrations/browser/types.js';
import { getBrowserClientForUseCase } from '../../../integrations/browser/client-factory.js';
import { newAuditSessionName, reapOrphanedAuditSessions } from '../../../integrations/browser/agent-browser/audit-sessions.js';
import type { CaptureOptions, Screenshot, Viewport } from '../interfaces.js';
import { auditUrlProblem } from './audit-url-policy.js';
import { ScreenshotNotCapturedError, readImageEvidence } from './visual-capture-evidence.js';

const logger = LoggerFactory.create('visual-accessibility/visual-capture-session');

/** The capture backends of this version: agent-browser only (#1710 decision 3). */
export type VisualCaptureBackend = 'agent-browser';

/** Turns browser launch off for explicit visual runs when set to 0/false/off/no. */
export const VISUAL_LAUNCH_BROWSER_ENV = 'AQE_VISUAL_LAUNCH_BROWSER';

/** The reason a run without any capture backend gives (passive stages). */
export const NO_CAPTURE_BACKEND_REASON =
  'no browser capture backend is available to VisualTesterService, so no image was taken and nothing was recorded.';

export const LAUNCH_OFF_REASON =
  `browser launch is turned off for this visual run (launchBrowser: false or ${VISUAL_LAUNCH_BROWSER_ENV}=false), ` +
  'so no image was taken and nothing was recorded.';

/** Captures screenshots for one run. */
export interface VisualCapturer {
  /** The backend that captures in this run, or null when nothing can be captured. */
  readonly backend: VisualCaptureBackend | null;
  captureScreenshot(url: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>>;
  captureElement(url: string, selector: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>>;
}

/** A run's capturer plus the close that ends its browser session. Close is idempotent. */
export interface VisualCaptureRun extends VisualCapturer {
  close(): Promise<void>;
}

export interface VisualCaptureRunOptions {
  /** Launch a browser for this run. Passive stages leave it unset (no launch). */
  readonly launchBrowser?: boolean;
  /** A client to capture with instead of one from the browser factory. */
  readonly client?: IBrowserClient;
  /** Factory override (tests); defaults to getBrowserClientForUseCase('visual-regression'). */
  readonly acquireClient?: () => Promise<IBrowserClient>;
  readonly screenshotDirectory: string;
  readonly defaultViewport: Viewport;
  /** Upper bound for launching the session and for each capture, in ms. */
  readonly captureTimeout: number;
}

/**
 * Whether an explicit visual run launches a browser: the caller's own choice
 * wins, then AQE_VISUAL_LAUNCH_BROWSER, then the configured default.
 */
export function explicitRunLaunchesBrowser(
  requested: boolean | undefined,
  configured: boolean = true,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (typeof requested === 'boolean') return requested;
  const fromEnv = env[VISUAL_LAUNCH_BROWSER_ENV]?.trim().toLowerCase();
  if (fromEnv && ['0', 'false', 'off', 'no'].includes(fromEnv)) return false;
  return configured;
}

const isAgentBrowser = (client: IBrowserClient): client is IAgentBrowserClient => client.tool === 'agent-browser';

class TimeoutError extends Error {}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function noBackendRun(reason: string, defaultViewport: Viewport): VisualCaptureRun {
  const refuse = (target: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>> => {
    const viewport = options?.viewport ?? defaultViewport;
    return Promise.resolve(err(new ScreenshotNotCapturedError(
      `${target} at ${viewport.width}x${viewport.height}: ${reason}`
    )));
  };
  return {
    backend: null,
    captureScreenshot: (url, options) => refuse(`Screenshot not captured for ${url}`, options),
    captureElement: (url, selector, options) => refuse(`Element screenshot not captured for ${selector} on ${url}`, options),
    close: async () => {},
  };
}

async function quietQuit(client: IBrowserClient): Promise<void> {
  try {
    const result = await client.quit();
    if (!result.success) logger.warn(`agent-browser session close failed: ${result.error.message}`);
  } catch (error) {
    logger.warn(`agent-browser session close failed: ${toErrorMessage(error)}`);
  }
}

/** Open the capture run for one visual-regression run. Never throws. */
export async function openVisualCaptureRun(options: VisualCaptureRunOptions): Promise<VisualCaptureRun> {
  if (!options.client && options.launchBrowser !== true) {
    return noBackendRun(options.launchBrowser === false ? LAUNCH_OFF_REASON : NO_CAPTURE_BACKEND_REASON, options.defaultViewport);
  }

  let client: IBrowserClient;
  try {
    client = options.client ?? await (options.acquireClient ?? (() => getBrowserClientForUseCase('visual-regression')))();
  } catch (error) {
    return noBackendRun(`no browser client could be created (${toErrorMessage(error)}), so no image was taken.`, options.defaultViewport);
  }
  if (!isAgentBrowser(client)) {
    return noBackendRun(
      `the browser client is ${client.tool}, and only agent-browser can capture screenshots in this version, so no image was taken.`,
      options.defaultViewport
    );
  }
  let available = false;
  try { available = await client.isAvailable(); } catch { available = false; }
  if (!available) {
    return noBackendRun(
      'agent-browser is not available (npx agent-browser could not be run), so no image was taken and nothing was recorded.',
      options.defaultViewport
    );
  }

  // #1465: close sessions a killed process left behind (throttled, never throws)
  void reapOrphanedAuditSessions();
  try {
    const launch = await withTimeout(
      client.launch({ headless: true, sessionName: newAuditSessionName() }),
      options.captureTimeout, 'agent-browser launch'
    );
    if (!launch.success) throw launch.error;
  } catch (error) {
    await quietQuit(client);
    return noBackendRun(`the agent-browser session could not be launched (${toErrorMessage(error)}), so no image was taken.`, options.defaultViewport);
  }
  return new AgentBrowserCaptureRun(client, options);
}

/** One open agent-browser session. Captures run one at a time: the session has one page. */
class AgentBrowserCaptureRun implements VisualCaptureRun {
  readonly backend = 'agent-browser' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private brokenReason: string | null = null;
  private closed = false;

  constructor(private readonly client: IAgentBrowserClient, private readonly options: VisualCaptureRunOptions) {}

  captureScreenshot(url: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    return this.enqueue(url, undefined, options);
  }

  captureElement(url: string, selector: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    return this.enqueue(url, selector, options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await quietQuit(this.client);
  }

  private enqueue(url: string, selector: string | undefined, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    const next = this.queue.then(() => this.captureOnce(url, selector, options));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async captureOnce(url: string, selector: string | undefined, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    const viewport = options?.viewport ?? this.options.defaultViewport;
    const label = selector
      ? `Element screenshot not captured for ${selector} on ${url} at ${viewport.width}x${viewport.height}`
      : `Screenshot not captured for ${url} at ${viewport.width}x${viewport.height}`;
    const refuse = (why: string): Result<Screenshot, Error> => err(new ScreenshotNotCapturedError(`${label}: ${why}`));

    if (this.closed) return refuse('the capture session is already closed.');
    if (this.brokenReason) return refuse(this.brokenReason);
    const urlProblem = auditUrlProblem(url);
    if (urlProblem) return refuse(urlProblem.replace('can be audited', 'can be captured'));
    if (selector !== undefined && (selector.trim() === '' || selector.trim().startsWith('-'))) {
      return refuse(`the element selector ${JSON.stringify(selector)} is empty or starts with "-".`);
    }

    try {
      return await withTimeout(this.capture(url, selector?.trim(), viewport, options, refuse), this.options.captureTimeout, 'capture');
    } catch (error) {
      if (error instanceof TimeoutError) {
        // The timed-out command may still drive the page; nothing more runs in this session.
        this.brokenReason = `an earlier capture in this session ${error.message}, so the session was not used again.`;
      }
      return refuse(toErrorMessage(error));
    }
  }

  private async capture(
    url: string,
    selector: string | undefined,
    viewport: Viewport,
    options: CaptureOptions | undefined,
    refuse: (why: string) => Result<Screenshot, Error>
  ): Promise<Result<Screenshot, Error>> {
    const sized = await this.client.setViewport(viewport.width, viewport.height);
    if (!sized.success) return refuse(`the viewport could not be set (${sized.error.message}).`);

    const startedAt = Date.now();
    const nav = await this.client.navigate(url);
    if (!nav.success) return refuse(`the page could not be loaded (${nav.error.message}).`);
    const loadTime = Date.now() - startedAt;

    if (options?.waitForSelector) {
      const waited = await this.client.waitForElement(options.waitForSelector, options.waitForTimeout ?? 5000);
      if (!waited.success) return refuse(`${options.waitForSelector} did not appear (${waited.error.message}).`);
    }

    const dir = resolve(this.options.screenshotDirectory);
    await mkdir(dir, { recursive: true });
    const id = uuidv4();
    const path = join(dir, `${id}.png`);
    const fullPage = selector ? false : (options?.fullPage ?? false);
    const shot = await this.client.screenshot({ path, fullPage, ...(selector ? { selector } : {}) });
    if (!shot.success) return refuse(`the browser did not take the screenshot (${shot.error.message}).`);

    // #1713: the client reporting success is not an image; read the file itself
    const evidence = await readImageEvidence(path, 'Screenshot');
    if (!evidence.ok) return refuse(`${evidence.reason}.`);

    return ok({
      id,
      url,
      viewport,
      timestamp: new Date(),
      path: FilePath.create(path),
      metadata: {
        browser: 'chromium',
        os: process.platform,
        ...(selector ? { selector } : {}),
        fullPage,
        loadTime,
        captureBackend: this.backend,
        imageWidth: evidence.image.width,
        imageHeight: evidence.image.height,
        imageFormat: evidence.image.format,
      },
    });
  }
}
