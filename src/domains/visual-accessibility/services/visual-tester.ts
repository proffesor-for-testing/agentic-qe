/**
 * Agentic QE v3 - Visual Testing Service
 * Implements visual regression testing with screenshot comparison
 */

import { LoggerFactory } from '../../../logging/index.js';
import { Result, ok, err } from '../../../shared/types/index.js';
import { FilePath } from '../../../shared/value-objects/index.js';
import { MemoryBackend } from '../../../kernel/interfaces.js';
import { VISUAL_ACCESSIBILITY_NAMESPACE, VISUAL_ACCESSIBILITY_READ } from '../memory-namespaces.js';
import { reviveScreenshot } from '../stored-evidence.js';
import type { HybridRouter } from '../../../shared/llm/index.js';
import {
  IVisualTestingService,
  Screenshot,
  Viewport,
  VisualDiff,
  DiffRegion,
  DiffStatus,
  CaptureOptions,
} from '../interfaces.js';
import { toError } from '../../../shared/error-utils.js';
import type {
  VibiumClient,
  VisualComparisonResult,
} from '../../../integrations/vibium/types.js';
import { getClaudeModelForTier } from '../../../shared/llm/model-registry.js';
import type { IBrowserClient } from '../../../integrations/browser/types.js';
import { explicitRunLaunchesBrowser, openVisualCaptureRun, type VisualCaptureRun } from './visual-capture-session.js';
import {
  ScreenshotNotCapturedError,
  compareCapturedImages,
  type CompareCapturedImagesOptions,
  imageEvidenceReason,
} from './visual-capture-evidence.js';

/**
 * Configuration for the visual tester
 */
export interface VisualTesterConfig {
  baselineDirectory: string;
  diffDirectory: string;
  defaultViewport: Viewport;
  diffThreshold: number; // 0-100, percentage of difference allowed
  antialiasDetection: boolean;
  captureTimeout: number;
  /** ADR-051: Enable LLM-powered visual diff analysis */
  enableLLMAnalysis: boolean;
  /** ADR-051: Model tier for LLM calls (1=Haiku, 2=Sonnet, 4=Opus) */
  llmModelTier: number;
  /** ADR-051: Max tokens for LLM responses */
  llmMaxTokens: number;
  /** #1710: where captured screenshots are written (resolved against the working directory) */
  screenshotDirectory: string;
  /** #1710: explicit visual runs launch a browser unless this is false */
  launchBrowser: boolean;
}

const DEFAULT_CONFIG: VisualTesterConfig = {
  baselineDirectory: '.visual-tests/baselines',
  diffDirectory: '.visual-tests/diffs',
  defaultViewport: {
    width: 1280,
    height: 720,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  },
  diffThreshold: 0.1,
  antialiasDetection: true,
  captureTimeout: 30000,
  enableLLMAnalysis: true, // On by default - opt-out (ADR-051)
  llmModelTier: 2, // Sonnet for balanced analysis
  llmMaxTokens: 2048,
  screenshotDirectory: '.visual-tests/screenshots',
  launchBrowser: true,
};

/**
 * Dependencies for VisualTesterService
 */
export interface VisualTesterDependencies {
  memory: MemoryBackend;
  llmRouter?: HybridRouter;
  /** #1710: capture with this client instead of launching one per explicit run */
  browserClient?: IBrowserClient;
}

/**
 * Visual Testing Service Implementation
 * Provides screenshot capture and comparison capabilities
 */
const logger = LoggerFactory.create('visual-accessibility/visual-tester');

export class VisualTesterService implements IVisualTestingService {
  private readonly config: VisualTesterConfig;
  private readonly memory: MemoryBackend;
  private readonly llmRouter?: HybridRouter;
  private readonly browserClient?: IBrowserClient;
  private vibiumClient: VibiumClient | null = null;
  private browserAvailable: boolean | null = null;

  constructor(
    dependencies: VisualTesterDependencies,
    config: Partial<VisualTesterConfig> = {}
  ) {
    this.memory = dependencies.memory;
    this.llmRouter = dependencies.llmRouter;
    this.browserClient = dependencies.browserClient;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Set the Vibium client for browser-based operations
   * Enables real screenshot capture and pixel-perfect comparison
   *
   * @param client - The VibiumClient instance to use
   */
  setVibiumClient(client: VibiumClient | null): void {
    this.vibiumClient = client;
    this.browserAvailable = null; // Reset availability cache
  }

  /**
   * Get the current Vibium client
   * @returns The VibiumClient instance or null if not set
   */
  getVibiumClient(): VibiumClient | null {
    return this.vibiumClient;
  }

  /**
   * Check if browser-based comparison is available
   * @returns Promise resolving to true if Vibium is available and working
   */
  async isBrowserAvailable(): Promise<boolean> {
    if (this.browserAvailable !== null) {
      return this.browserAvailable;
    }

    if (!this.vibiumClient) {
      this.browserAvailable = false;
      return false;
    }

    try {
      this.browserAvailable = await this.vibiumClient.isAvailable();
      return this.browserAvailable;
    } catch {
      this.browserAvailable = false;
      return false;
    }
  }

  /**
   * ADR-051: Check if LLM analysis is available
   */
  private isLLMAnalysisAvailable(): boolean {
    return this.config.enableLLMAnalysis && this.llmRouter !== undefined;
  }

  /**
   * ADR-051: Get model name for specified tier
   */
  private getModelForTier(tier: number): string {
    return getClaudeModelForTier(tier);
  }

  /**
   * #1710: the capture session of one visual-regression run, closed by the
   * caller. An explicit run launches one agent-browser session for all its
   * captures (unless launchBrowser / AQE_VISUAL_LAUNCH_BROWSER / config turn it
   * off); a passive stage, without an injected client, captures nothing.
   */
  openCaptureRun(options: { explicit?: boolean; launchBrowser?: boolean } = {}): Promise<VisualCaptureRun> {
    return this.newCaptureRun(options.explicit ? explicitRunLaunchesBrowser(options.launchBrowser, this.config.launchBrowser) : undefined);
  }

  private newCaptureRun(launchBrowser: boolean | undefined): Promise<VisualCaptureRun> {
    return openVisualCaptureRun({
      launchBrowser,
      client: this.browserClient,
      screenshotDirectory: this.config.screenshotDirectory,
      defaultViewport: this.config.defaultViewport,
      captureTimeout: this.config.captureTimeout,
    });
  }

  /** Capture screenshot of URL; #1696: not captured (an error) without a browser backend. */
  captureScreenshot(url: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    return this.captureOnce((run) => run.captureScreenshot(url, options));
  }

  /** Capture screenshot of a specific element; not captured without a browser backend. */
  captureElement(url: string, selector: string, options?: CaptureOptions): Promise<Result<Screenshot, Error>> {
    return this.captureOnce((run) => run.captureElement(url, selector, options));
  }

  private async captureOnce(capture: (run: VisualCaptureRun) => Promise<Result<Screenshot, Error>>): Promise<Result<Screenshot, Error>> {
    const run = await this.newCaptureRun(undefined);
    try { return await capture(run); } finally { await run.close(); }
  }

  /**
   * Compare screenshot against baseline.
   *
   * #1696: only real images are compared. Both image files must exist. Files
   * with identical bytes are 'identical'. #1710: differing PNGs are diffed
   * pixel by pixel when the optional pixelmatch/pngjs packages are installed;
   * otherwise they are not measured. The old metadata diff (URL similarity,
   * timestamps, hash noise) is gone.
   */
  async compare(
    screenshot: Screenshot,
    baselineId: string
  ): Promise<Result<VisualDiff, Error>> {
    try {
      const baseline = await this.getScreenshotById(baselineId);
      if (!baseline) {
        return err(new Error(`Baseline not found: ${baselineId}`));
      }

      const diffResult = await compareCapturedImages(baseline, screenshot, this.pixelDiffOptions());
      if (diffResult.success) await this.storeDiffResult(diffResult.value);
      return diffResult;
    } catch (error) {
      return err(toError(error));
    }
  }

  /** #1710: pixel-diff settings from this service's config. */
  private pixelDiffOptions(thresholdPercent: number = this.config.diffThreshold): CompareCapturedImagesOptions {
    return { diffThresholdPercent: thresholdPercent, includeAA: !this.config.antialiasDetection };
  }

  /**
   * Compare screenshots using Vibium browser-based pixel comparison
   *
   * This method uses the VibiumClient's compareScreenshots capability
   * for image comparison. Without it, only byte-identical images are
   * measured (identical); anything else is not measured (#1696).
   *
   * @param screenshot - The current screenshot to compare
   * @param baselineId - ID of the baseline screenshot to compare against
   * @param threshold - Optional diff threshold (0-100), defaults to config value
   * @returns Result containing VisualDiff or Error
   *
   * @example
   * ```typescript
   * const service = new VisualTesterService(memory);
   * service.setVibiumClient(vibiumClient);
   *
   * const result = await service.compareWithBrowser(currentScreenshot, 'baseline-123', 0.5);
   * if (result.success) {
   *   console.log(`Diff: ${result.value.diffPercentage}%`);
   *   console.log(`Status: ${result.value.status}`);
   * }
   * ```
   */
  async compareWithBrowser(
    screenshot: Screenshot,
    baselineId: string,
    threshold?: number
  ): Promise<Result<VisualDiff, Error>> {
    try {
      // Retrieve baseline
      const baseline = await this.getScreenshotById(baselineId);
      if (!baseline) {
        return err(new Error(`Baseline not found: ${baselineId}`));
      }

      const effectiveThreshold = threshold ?? this.config.diffThreshold;

      // Try browser-based comparison if available
      if (this.vibiumClient && await this.isBrowserAvailable()) {
        const browserResult = await this.executeBrowserComparison(
          baseline,
          screenshot,
          effectiveThreshold
        );

        if (browserResult.success) {
          // Store diff result
          await this.storeDiffResult(browserResult.value);
          return browserResult;
        }

        // #1696: no invented fallback diff; try the local byte check below
        logger.warn(`Browser comparison failed: ${browserResult.error.message}`);
      }

      const diffResult = await compareCapturedImages(baseline, screenshot, this.pixelDiffOptions(effectiveThreshold));
      if (diffResult.success) await this.storeDiffResult(diffResult.value);
      return diffResult;
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Execute browser-based screenshot comparison via Vibium
   * @internal
   */
  private async executeBrowserComparison(
    baseline: Screenshot,
    comparison: Screenshot,
    threshold: number
  ): Promise<Result<VisualDiff, Error>> {
    if (!this.vibiumClient) {
      return err(new Error('Vibium client not available'));
    }

    try {
      // Call Vibium's screenshot comparison
      const result = await this.vibiumClient.compareScreenshots(
        baseline.path.value,
        comparison.path.value,
        threshold / 100 // Convert percentage to decimal for Vibium
      );

      if (!result.success) {
        return err(result.error);
      }

      // Convert Vibium result to VisualDiff
      const vibiumResult = result.value;
      const diff = this.convertVibiumResult(baseline, comparison, vibiumResult, threshold);

      return ok(diff);
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Convert Vibium comparison result to VisualDiff format
   * @internal
   */
  private convertVibiumResult(
    baseline: Screenshot,
    comparison: Screenshot,
    result: VisualComparisonResult,
    threshold: number
  ): VisualDiff {
    const diffPercentage = result.differencePercent;

    // Determine status based on threshold
    let status: DiffStatus;
    if (diffPercentage === 0) {
      status = 'identical';
    } else if (diffPercentage <= threshold) {
      status = 'acceptable';
    } else if (diffPercentage <= 5) {
      status = 'changed';
    } else {
      status = 'failed';
    }

    // Calculate pixel count
    const totalPixels = baseline.viewport.width * baseline.viewport.height;
    const diffPixels = Math.floor((totalPixels * diffPercentage) / 100);

    // Convert Vibium diff regions to our format
    const regions: DiffRegion[] = result.diffRegions.map((region, _index) => ({
      x: region.x,
      y: region.y,
      width: region.width,
      height: region.height,
      changeType: 'modified' as const,
      significance: diffPercentage > 2 ? 'high' : diffPercentage > 0.5 ? 'medium' : 'low',
    }));

    // #1696: only a diff image Vibium actually wrote
    const diffImagePath = result.diffImagePath
      ? FilePath.create(result.diffImagePath)
      : undefined;

    return {
      baselineId: baseline.id,
      comparisonId: comparison.id,
      diffPercentage,
      diffPixels,
      diffImagePath,
      regions,
      status,
    };
  }

  /**
   * Set screenshot as new baseline.
   *
   * #1713: only a valid PNG/JPEG image becomes a baseline. An empty, missing,
   * non-image or truncated file is refused and nothing is stored, so an
   * invalid capture can neither create nor overwrite a baseline.
   */
  async setBaseline(screenshot: Screenshot): Promise<Result<string, Error>> {
    try {
      const invalidReason = await imageEvidenceReason(screenshot.path?.value, `Screenshot ${screenshot.id}`);
      if (invalidReason) {
        return err(new ScreenshotNotCapturedError(`Baseline not recorded: ${invalidReason}.`));
      }

      const baselineKey = this.getBaselineKey(screenshot.url, screenshot.viewport);

      await this.memory.set(
        `visual-accessibility:baseline:${baselineKey}`,
        screenshot,
        { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, persist: true }
      );

      // Also index by ID for direct lookup
      await this.memory.set(
        `visual-accessibility:screenshot:${screenshot.id}`,
        screenshot,
        { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, persist: true }
      );

      return ok(baselineKey);
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Get baseline for URL and viewport
   */
  async getBaseline(url: string, viewport: Viewport): Promise<Screenshot | null> {
    const baselineKey = this.getBaselineKey(url, viewport);
    return reviveScreenshot(await this.memory.get<Screenshot>(
      `visual-accessibility:baseline:${baselineKey}`,
      VISUAL_ACCESSIBILITY_READ
    ));
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  /**
   * ADR-051: LLM-powered visual diff analysis
   */
  private async analyzeDiffWithLLM(diff: VisualDiff): Promise<string | null> {
    if (!this.isLLMAnalysisAvailable()) return null;

    try {
      const regionSummary = diff.regions.slice(0, 5).map(r => {
        const pixelCount = r.width * r.height;
        return `- Region at (${r.x}, ${r.y}): ${r.width}x${r.height}, ${pixelCount} pixels changed, ${r.changeType} (${r.significance} significance)`;
      }).join('\n');

      const response = await this.llmRouter!.chat({
        model: this.getModelForTier(this.config.llmModelTier),
        messages: [{
          role: 'user',
          content: `Analyze this visual regression diff:
Screenshot: ${diff.comparisonId}
Total difference: ${diff.diffPercentage}%
Status: ${diff.status}
Regions:
${regionSummary}

Provide:
1. Likely cause of visual changes
2. Impact assessment
3. Recommendations (approve/reject/investigate)`
        }],
        maxTokens: this.config.llmMaxTokens,
      });
      return response.content;
    } catch (error) {
      logger.warn('LLM analysis failed:');
      return null;
    }
  }

  private async getScreenshotById(id: string): Promise<Screenshot | null> {
    return reviveScreenshot(await this.memory.get<Screenshot>(
      `visual-accessibility:screenshot:${id}`,
      VISUAL_ACCESSIBILITY_READ
    ));
  }

  private async storeDiffResult(diff: VisualDiff): Promise<void> {
    const diffId = `${diff.baselineId}_${diff.comparisonId}`;
    await this.memory.set(
      `visual-accessibility:diff:${diffId}`,
      diff,
      { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, ttl: 86400 * 30 } // 30 days
    );
  }

  private getBaselineKey(url: string, viewport: Viewport): string {
    const urlHash = this.hashUrl(url);
    return `${urlHash}_${viewport.width}x${viewport.height}_${viewport.deviceScaleFactor}`;
  }

  /**
   * Hash URL for deterministic key generation
   */
  private hashUrl(url: string): string {
    let hash = 0;
    for (let i = 0; i < url.length; i++) {
      const char = url.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a VisualTesterService instance with default dependencies
 * Uses only memory backend, no LLM integration
 *
 * @param memory - Memory backend for persistence
 * @param config - Optional configuration overrides
 * @returns Configured VisualTesterService instance
 */
export function createVisualTesterService(
  memory: MemoryBackend,
  config: Partial<VisualTesterConfig> = {}
): VisualTesterService {
  return new VisualTesterService({ memory }, config);
}

/**
 * Create a VisualTesterService instance with custom dependencies
 * Used for testing or when LLM integration is needed
 *
 * @param dependencies - All service dependencies including optional llmRouter
 * @param config - Optional configuration overrides
 * @returns Configured VisualTesterService instance
 */
export function createVisualTesterServiceWithDependencies(
  dependencies: VisualTesterDependencies,
  config: Partial<VisualTesterConfig> = {}
): VisualTesterService {
  return new VisualTesterService(dependencies, config);
}
