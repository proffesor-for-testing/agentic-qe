/**
 * Agentic QE v3 - Vibium Fallback Implementations
 *
 * Provides a fallback client when the Vibium MCP server is unavailable, so
 * callers get a typed "no browser" answer instead of a crash.
 *
 * Nothing that needs a browser is stubbed (#1708, #1722): navigation, element
 * lookups and interactions, text/attribute reads, screenshot(),
 * compareScreenshots(), checkAccessibility() and evaluate() all return a
 * VibiumUnavailableError, so no fake page load, element, click, capture, match
 * or accessibility pass is reported. Only the session lifecycle (launch/quit)
 * succeeds, with a session whose status is 'unavailable'.
 *
 * @module integrations/vibium/fallback
 */

import { randomUUID } from 'crypto';
import type {
  VibiumClient,
  VibiumConfig,
  VibiumHealthResult,
  BrowserSession,
  LaunchOptions,
  NavigateOptions,
  NavigateResult,
  PageInfo,
  FindOptions,
  ElementInfo,
  ClickOptions,
  TypeOptions,
  InteractionResult,
  ScreenshotOptions,
  ScreenshotResult,
  VisualComparisonResult,
  AccessibilityCheckOptions,
  AccessibilityResult,
} from './types';
import { DEFAULT_VIBIUM_CONFIG } from './types';
import type { Result } from '../../shared/types';
import { VibiumUnavailableError, VibiumError } from './errors';

/** Why a fallback operation was not performed (#1722). */
const NO_BROWSER = 'no browser is available in fallback mode.';

// ============================================================================
// Fallback Client Implementation
// ============================================================================

/**
 * Fallback VibiumClient used when the Vibium MCP server is unavailable.
 *
 * launch() returns a session with status 'unavailable'; every operation that
 * needs a browser returns a VibiumUnavailableError (#1722).
 *
 * @example
 * ```typescript
 * const fallbackClient = new FallbackVibiumClient();
 * await fallbackClient.initialize();
 *
 * const sessionResult = await fallbackClient.launch();
 * console.log(sessionResult.success && sessionResult.value.status); // 'unavailable'
 *
 * const navResult = await fallbackClient.navigate({ url: 'https://example.com' });
 * console.log(navResult.success); // false (VibiumUnavailableError)
 * ```
 */
export class FallbackVibiumClient implements VibiumClient {
  private readonly config: Required<VibiumConfig>;
  private stubSession: BrowserSession | null = null;
  private _initialized = false;

  /**
   * Create a new fallback Vibium client
   *
   * @param config - Client configuration
   */
  constructor(config: Partial<VibiumConfig> = {}) {
    this.config = { ...DEFAULT_VIBIUM_CONFIG, ...config };
    this.logWarning('Using fallback Vibium client - browser automation unavailable');
  }

  // ========================================================================
  // Health and Status
  // ========================================================================

  async isAvailable(): Promise<boolean> {
    return false;
  }

  async getHealth(): Promise<VibiumHealthResult> {
    return {
      status: 'unavailable',
      features: ['fallback-only'],
      lastChecked: new Date(),
      error: 'Vibium MCP server is unavailable - using fallback mode',
      sessionActive: false,
    };
  }

  async getSession(): Promise<BrowserSession | null> {
    return this.stubSession;
  }

  // ========================================================================
  // Browser Lifecycle
  // ========================================================================

  async launch(options?: LaunchOptions): Promise<Result<BrowserSession, VibiumError>> {
    this.logWarning('launch() - using stub browser session');

    const session: BrowserSession = {
      id: this.generateStubSessionId(),
      browserType: this.config.browserType,
      launchedAt: new Date(),
      status: 'unavailable',
      viewport: options?.viewport ?? this.config.viewport,
      headless: options?.headless ?? this.config.headless,
    };

    this.stubSession = session;

    return {
      success: true,
      value: session,
    };
  }

  async quit(): Promise<Result<void, VibiumError>> {
    this.logWarning('quit() - disposing stub browser session');
    this.stubSession = null;

    return {
      success: true,
      value: undefined,
    };
  }

  // ========================================================================
  // Navigation
  // ========================================================================

  /**
   * #1722: no page is loaded. This used to report success with statusCode 200
   * and the title "Fallback Page".
   */
  async navigate(
    options: NavigateOptions
  ): Promise<Result<NavigateResult, VibiumError>> {
    this.logWarning(`navigate(${options.url}) - not performed in fallback mode`);
    return this.unavailable(`Navigation to ${options.url} not performed: ${NO_BROWSER}`);
  }

  /** #1722: there is no page; this used to report a loaded "Fallback Page". */
  async getPageInfo(): Promise<Result<PageInfo, VibiumError>> {
    this.logWarning('getPageInfo() - not available in fallback mode');
    return this.unavailable(`Page info not available: ${NO_BROWSER}`);
  }

  async goBack(): Promise<Result<void, VibiumError>> {
    this.logWarning('goBack() - not performed in fallback mode');
    return this.unavailable(`Back navigation not performed: ${NO_BROWSER}`);
  }

  async goForward(): Promise<Result<void, VibiumError>> {
    this.logWarning('goForward() - not performed in fallback mode');
    return this.unavailable(`Forward navigation not performed: ${NO_BROWSER}`);
  }

  async reload(): Promise<Result<void, VibiumError>> {
    this.logWarning('reload() - not performed in fallback mode');
    return this.unavailable(`Reload not performed: ${NO_BROWSER}`);
  }

  // ========================================================================
  // Element Interaction
  // ========================================================================

  /** #1722: no element was found; this used to return a made-up visible div. */
  async findElement(
    options: FindOptions
  ): Promise<Result<ElementInfo, VibiumError>> {
    this.logWarning(`findElement(${options.selector}) - not performed in fallback mode`);
    return this.unavailable(`Element ${options.selector} not looked up: ${NO_BROWSER}`);
  }

  /**
   * #1722: no lookup ran. An empty list would read as "no such elements",
   * so this is an error, not an empty success.
   */
  async findElements(
    options: FindOptions
  ): Promise<Result<ElementInfo[], VibiumError>> {
    this.logWarning(`findElements(${options.selector}) - not performed in fallback mode`);
    return this.unavailable(`Elements ${options.selector} not looked up: ${NO_BROWSER}`);
  }

  /** #1722: nothing was clicked; this used to report a successful click. */
  async click(options: ClickOptions): Promise<Result<InteractionResult, VibiumError>> {
    this.logWarning(`click(${options.selector}) - not performed in fallback mode`);
    return this.unavailable(`Click on ${options.selector} not performed: ${NO_BROWSER}`);
  }

  /** #1722: nothing was typed; this used to report a successful interaction. */
  async type(options: TypeOptions): Promise<Result<InteractionResult, VibiumError>> {
    this.logWarning(`type(${options.selector}) - not performed in fallback mode`);
    return this.unavailable(`Typing into ${options.selector} not performed: ${NO_BROWSER}`);
  }

  /** #1722: no text was read; this used to return "Fallback Text". */
  async getText(selector: string): Promise<Result<string, VibiumError>> {
    this.logWarning(`getText(${selector}) - not read in fallback mode`);
    return this.unavailable(`Text of ${selector} not read: ${NO_BROWSER}`);
  }

  /** #1722: no attribute was read; this used to return "fallback-value". */
  async getAttribute(
    selector: string,
    attribute: string
  ): Promise<Result<string, VibiumError>> {
    this.logWarning(`getAttribute(${selector}, ${attribute}) - not read in fallback mode`);
    return this.unavailable(`Attribute ${attribute} of ${selector} not read: ${NO_BROWSER}`);
  }

  /** #1722: nothing was waited for; this used to return a made-up visible element. */
  async waitForElement(
    selector: string,
    _options?: { timeout?: number; state?: 'attached' | 'visible' }
  ): Promise<Result<ElementInfo, VibiumError>> {
    this.logWarning(`waitForElement(${selector}) - not performed in fallback mode`);
    return this.unavailable(`Wait for ${selector} not performed: ${NO_BROWSER}`);
  }

  // ========================================================================
  // Screenshots and Visual
  // ========================================================================

  /**
   * #1708: there is no browser, so nothing is captured. This used to return a
   * hardcoded 1x1 PNG as a successful capture; that image is valid, so the
   * image checks from #1713 could not reject it.
   */
  async screenshot(
    _options?: ScreenshotOptions
  ): Promise<Result<ScreenshotResult, VibiumError>> {
    this.logWarning('screenshot() - not captured in fallback mode');
    return this.unavailable('Screenshot not captured: no browser is available in fallback mode.');
  }

  /** #1708: nothing was compared; this used to report a match at 0%. */
  async compareScreenshots(
    _baseline: string,
    _current: string,
    _threshold: number = 0.01
  ): Promise<Result<VisualComparisonResult, VibiumError>> {
    this.logWarning('compareScreenshots() - not measured in fallback mode');
    return this.unavailable('Visual diff not measured: screenshot comparison is not available in fallback mode.');
  }

  // ========================================================================
  // Accessibility
  // ========================================================================

  /** #1708: nothing was checked; this used to report `passes: true`. */
  async checkAccessibility(
    _options?: AccessibilityCheckOptions
  ): Promise<Result<AccessibilityResult, VibiumError>> {
    this.logWarning('checkAccessibility() - not measured in fallback mode');
    return this.unavailable('Accessibility not measured: no browser is available in fallback mode.');
  }

  // ========================================================================
  // Script Evaluation
  // ========================================================================

  /**
   * Execute JavaScript in the browser page context.
   *
   * In fallback mode, this returns an error since we cannot execute
   * scripts without a real browser. This is intentional - features
   * that require script evaluation (like axe-core accessibility testing)
   * should not silently succeed with fake data.
   *
   * @param script - JavaScript code to execute (ignored)
   * @param timeout - Execution timeout (ignored)
   * @returns Error result indicating fallback mode cannot evaluate scripts
   */
  async evaluate<T = unknown>(
    script: string,
    timeout?: number
  ): Promise<Result<T, VibiumError>> {
    this.logWarning('evaluate() - cannot execute scripts in fallback mode');

    return {
      success: false,
      error: new VibiumUnavailableError(
        'Script evaluation is not available in fallback mode. ' +
        'Vibium browser automation is required for script evaluation.'
      ),
    };
  }

  // ========================================================================
  // Lifecycle
  // ========================================================================

  async initialize(): Promise<void> {
    this._initialized = true;
    this.logWarning('Initialized fallback Vibium client');
  }

  async dispose(): Promise<void> {
    this.stubSession = null;
    this._initialized = false;
  }

  // ========================================================================
  // Private Helpers
  // ========================================================================

  /**
   * Log a warning message
   */
  private logWarning(message: string): void {
    console.warn(`[Vibium Fallback] ${message}`);
  }

  /** A failed result: fallback mode cannot produce this measurement. */
  private unavailable<T>(message: string): Result<T, VibiumError> {
    return { success: false, error: new VibiumUnavailableError(message) };
  }

  /**
   * Generate stub session ID
   */
  private generateStubSessionId(): string {
    return `fallback-session-${Date.now()}-${randomUUID().slice(0, 9)}`;
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a fallback Vibium client
 *
 * Returns a client that answers "no browser" (VibiumUnavailableError) for every
 * operation that needs one.
 *
 * @param config - Optional client configuration
 * @returns Fallback VibiumClient instance
 *
 * @example
 * ```typescript
 * const fallbackClient = createFallbackVibiumClient({ headless: true });
 * await fallbackClient.initialize();
 *
 * const session = await fallbackClient.launch();
 * console.log(session.value.status); // 'unavailable'
 * // navigate(), click(), screenshot() etc. return VibiumUnavailableError
 * ```
 */
export function createFallbackVibiumClient(
  config?: Partial<VibiumConfig>
): VibiumClient {
  return new FallbackVibiumClient(config);
}

/**
 * Check if a VibiumClient is using fallback mode
 *
 * @param client - VibiumClient instance to check
 * @returns true if client is in fallback mode
 */
export function isUsingFallback(client: VibiumClient): boolean {
  return client instanceof FallbackVibiumClient;
}

/**
 * Wrap a Result to indicate fallback was used
 *
 * Utility function to add metadata to results indicating
 * that fallback implementation was used.
 *
 * @param result - Original result
 * @returns Result with fallback indicator
 */
export function markAsFallback<T, E extends Error>(
  result: Result<T, E>
): Result<T & { usedFallback: true }, E> {
  if (result.success) {
    return {
      success: true,
      value: {
        ...result.value,
        usedFallback: true as const,
      },
    };
  }
  // For failure cases, the value type doesn't matter - cast is safe
  return result as Result<T & { usedFallback: true }, E>;
}
