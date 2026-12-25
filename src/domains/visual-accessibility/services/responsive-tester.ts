/**
 * Agentic QE v3 - Responsive Testing Service
 *
 * #1708: this service has no browser. It used to report a made-up screenshot
 * path, a load time and render time derived from a URL hash, layout issues
 * guessed from words in the URL, a pass from those guesses, a "structural"
 * diff from viewport sizes and content breaks from a hash. None of that was
 * measured. Every viewport is now reported as not measured with a reason;
 * no path, timing, score, breakpoint, diff or pass is invented. Real
 * capture and layout analysis are tracked in #1710.
 */

import { v4 as uuidv4 } from 'uuid';
import { Result, ok, err } from '../../../shared/types/index.js';
import { MemoryBackend } from '../../../kernel/interfaces.js';
import { VISUAL_ACCESSIBILITY_NAMESPACE } from '../memory-namespaces.js';
import {
  Viewport,
  Screenshot,
  VisualDiff,
} from '../interfaces.js';
import { toError } from '../../../shared/error-utils.js';
import { VisualDiffNotMeasuredError, visualReportStatus } from './visual-capture-evidence.js';

/** Why a viewport has no measured result: there is no browser in this service. */
export const RESPONSIVE_NOT_MEASURED_REASON =
  'Not measured: ResponsiveTesterService has no browser, so no screenshot was captured, ' +
  'no render time was timed and no layout check ran.';

/** Why a simulation-mode viewport is not measured either. */
export const RESPONSIVE_SIMULATION_REASON =
  'Not measured: simulation mode returns synthetic layout issues; no browser loaded the page.';

/**
 * Responsive testing interfaces
 */
export interface ResponsiveTestResult {
  readonly url: string;
  readonly timestamp: Date;
  readonly viewports: ViewportResult[];
  readonly breakpointIssues: BreakpointIssue[];
  /** 0-100 when measured; -1 when no viewport was measured (#1708). */
  readonly layoutScore: number;
  readonly recommendations: string[];
  /** #1708: `measured` when every viewport was measured, `partial` when some were, `not-measured` when none were. */
  readonly status: 'measured' | 'partial' | 'not-measured';
  /** #1708: viewports with no measured layout result. */
  readonly notMeasured: number;
  /** #1708: says which viewports were not measured and why. */
  readonly message?: string;
}

export interface ViewportResult {
  readonly viewport: Viewport;
  /** Absent when no screenshot was captured (#1708). */
  readonly screenshot?: Screenshot;
  /** Measured issues; synthetic in simulation mode, where `measured` stays false. */
  readonly layoutIssues: LayoutIssue[];
  /** Milliseconds when measured; -1 when not measured (#1708). */
  readonly renderTime: number;
  /** Only true for a measured layout check with no critical issue (#1708). */
  readonly passed: boolean;
  /** #1708: true only when a browser rendered the viewport and the layout was checked. */
  readonly measured: boolean;
  /** #1708: why the viewport was not measured. */
  readonly notMeasuredReason?: string;
}

export interface LayoutIssue {
  readonly type: LayoutIssueType;
  readonly severity: 'critical' | 'warning' | 'info';
  readonly element: string;
  readonly description: string;
  readonly viewport: Viewport;
}

export type LayoutIssueType =
  | 'horizontal-overflow'
  | 'text-overflow'
  | 'overlapping-elements'
  | 'hidden-content'
  | 'touch-target-size'
  | 'font-size-too-small'
  | 'image-not-responsive';

export interface BreakpointIssue {
  readonly breakpoint: number;
  readonly description: string;
  readonly affectedElements: string[];
  readonly suggestion: string;
}

export interface ResponsiveTestConfig {
  viewports: Viewport[];
  breakpoints: number[];
  checkTouchTargets: boolean;
  minFontSize: number;
  minTouchTargetSize: number;
  /**
   * Enable simulation mode for testing purposes only.
   * When true, returns deterministic synthetic layout issues, still labelled
   * not measured (#1708). When false (default), no layout issues are
   * reported because no browser is available.
   */
  simulationMode: boolean;
}

/**
 * Predefined device viewports
 */
const device = (width: number, height: number, deviceScaleFactor: number, touch: boolean): Viewport =>
  ({ width, height, deviceScaleFactor, isMobile: touch, hasTouch: touch });

export const DEVICE_VIEWPORTS: Record<string, Viewport> = {
  'iphone-se': device(375, 667, 2, true),
  'iphone-14': device(390, 844, 3, true),
  'iphone-14-pro-max': device(430, 932, 3, true),
  'ipad-mini': device(768, 1024, 2, true),
  'ipad-pro': device(1024, 1366, 2, true),
  'pixel-7': device(412, 915, 2.625, true),
  'galaxy-s21': device(360, 800, 3, true),
  'desktop-hd': device(1920, 1080, 1, false),
  'desktop-2k': device(2560, 1440, 1, false),
  'laptop': device(1366, 768, 1, false),
};

const DEFAULT_CONFIG: ResponsiveTestConfig = {
  viewports: [
    DEVICE_VIEWPORTS['iphone-14'],
    DEVICE_VIEWPORTS['ipad-mini'],
    DEVICE_VIEWPORTS['laptop'],
    DEVICE_VIEWPORTS['desktop-hd'],
  ],
  breakpoints: [320, 480, 768, 1024, 1280, 1920],
  checkTouchTargets: true,
  minFontSize: 12,
  minTouchTargetSize: 44,
  simulationMode: false,
};

/**
 * Responsive Tester Service
 */
export interface IResponsiveTestingService {
  /**
   * Test responsive design across viewports
   */
  testResponsiveness(url: string, options?: Partial<ResponsiveTestConfig>): Promise<Result<ResponsiveTestResult, Error>>;

  /**
   * Compare layouts between viewports. #1708: returns a
   * VisualDiffNotMeasuredError, since nothing is captured to compare.
   */
  compareViewports(url: string, viewport1: Viewport, viewport2: Viewport): Promise<Result<VisualDiff, Error>>;

  /**
   * Test specific breakpoint
   */
  testBreakpoint(url: string, breakpoint: number): Promise<Result<ViewportResult, Error>>;

  /**
   * Get recommended breakpoints based on content
   */
  analyzeBreakpoints(url: string): Promise<Result<BreakpointAnalysis, Error>>;
}

export interface BreakpointAnalysis {
  readonly currentBreakpoints: number[];
  /** Breakpoints suggested from measured content breaks; empty when not measured (#1708). */
  readonly suggestedBreakpoints: number[];
  /** Widths where the content was seen to break; empty when not measured (#1708). */
  readonly contentBreaks: ContentBreak[];
  /** 0-100 when measured; -1 when not measured (#1708). */
  readonly coverageScore: number;
  /** #1708: true only when the page was rendered across widths and its content breaks found. */
  readonly measured: boolean;
  /** #1708: why the breakpoints were not analyzed. */
  readonly notMeasuredReason?: string;
}

export interface ContentBreak {
  readonly width: number;
  readonly reason: string;
  readonly affectedElements: string[];
}

/**
 * Responsive Testing Service Implementation
 */
export class ResponsiveTesterService implements IResponsiveTestingService {
  private readonly config: ResponsiveTestConfig;

  constructor(
    private readonly memory: MemoryBackend,
    config: Partial<ResponsiveTestConfig> = {}
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Test responsive design across viewports.
   * #1708: without a browser every viewport is not measured.
   */
  async testResponsiveness(
    url: string,
    options?: Partial<ResponsiveTestConfig>
  ): Promise<Result<ResponsiveTestResult, Error>> {
    try {
      const testConfig = { ...this.config, ...options };
      const viewportResults = testConfig.viewports.map((viewport) =>
        this.testViewport(url, viewport, testConfig)
      );
      const allIssues = viewportResults.flatMap((r) => r.layoutIssues);
      const breakpointIssues = this.detectBreakpointIssues(url, viewportResults, testConfig);
      const notMeasured = viewportResults.filter((r) => !r.measured).length;

      const result: ResponsiveTestResult = {
        url,
        timestamp: new Date(),
        viewports: viewportResults,
        breakpointIssues,
        layoutScore: this.calculateLayoutScore(viewportResults),
        recommendations: this.generateRecommendations(allIssues, breakpointIssues),
        status: visualReportStatus(viewportResults.length, notMeasured),
        notMeasured,
        message: notMeasured > 0
          ? `${notMeasured} of ${viewportResults.length} viewports not measured: ` +
            (testConfig.simulationMode ? RESPONSIVE_SIMULATION_REASON : RESPONSIVE_NOT_MEASURED_REASON)
          : undefined,
      };

      await this.storeResult(result);

      return ok(result);
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Compare layouts between viewports.
   * #1708: no screenshots are captured here, so there is nothing to compare.
   * This used to report a percentage computed from the viewport sizes.
   */
  async compareViewports(
    url: string,
    viewport1: Viewport,
    viewport2: Viewport
  ): Promise<Result<VisualDiff, Error>> {
    return err(new VisualDiffNotMeasuredError(
      `Visual diff not measured for ${url} at ${viewport1.width}x${viewport1.height} vs ` +
      `${viewport2.width}x${viewport2.height}: ResponsiveTesterService has no browser, so no ` +
      'screenshots were captured to compare.'
    ));
  }

  /**
   * Test specific breakpoint
   */
  async testBreakpoint(
    url: string,
    breakpoint: number
  ): Promise<Result<ViewportResult, Error>> {
    try {
      const viewport: Viewport = {
        width: breakpoint,
        height: 800,
        deviceScaleFactor: 1,
        isMobile: breakpoint < 768,
        hasTouch: breakpoint < 1024,
      };

      return ok(this.testViewport(url, viewport, this.config));
    } catch (error) {
      return err(toError(error));
    }
  }

  /**
   * Analyze breakpoints based on content.
   * #1708: finding content breaks needs the page rendered at many widths.
   * This used to pick "content breaks" from a URL hash and URL keywords.
   */
  async analyzeBreakpoints(url: string): Promise<Result<BreakpointAnalysis, Error>> {
    return ok({
      currentBreakpoints: [...this.config.breakpoints],
      suggestedBreakpoints: [],
      contentBreaks: [],
      coverageScore: -1,
      measured: false,
      notMeasuredReason:
        `Not measured: breakpoints for ${url} were not analyzed. ResponsiveTesterService has no ` +
        'browser to render the page across widths, so no content breaks were found.',
    });
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  /** #1708: no screenshot, no timing, no pass; synthetic issues only in simulation mode. */
  private testViewport(
    url: string,
    viewport: Viewport,
    config: ResponsiveTestConfig
  ): ViewportResult {
    return {
      viewport,
      layoutIssues: config.simulationMode
        ? this.detectLayoutIssuesSimulation(url, viewport, config)
        : [],
      renderTime: -1,
      passed: false,
      measured: false,
      notMeasuredReason: config.simulationMode
        ? RESPONSIVE_SIMULATION_REASON
        : RESPONSIVE_NOT_MEASURED_REASON,
    };
  }

  /**
   * Simulation mode layout issue detection with deterministic results.
   */
  private detectLayoutIssuesSimulation(
    url: string,
    viewport: Viewport,
    config: ResponsiveTestConfig
  ): LayoutIssue[] {
    const issues: LayoutIssue[] = [];
    const urlHash = this.hashUrl(url);
    const hashNum = parseInt(urlHash, 36);

    // Deterministic check for horizontal overflow (more likely on small screens)
    // Use hash + viewport width for determinism
    const overflowDeterminant = ((hashNum + viewport.width) % 100) / 100;
    if (viewport.width < 768 && overflowDeterminant < 0.2) {
      issues.push({
        type: 'horizontal-overflow',
        severity: 'critical',
        element: '.container',
        description: 'Content overflows horizontally causing horizontal scroll',
        viewport,
      });
    }

    // Deterministic check for text overflow
    const textOverflowDeterminant = ((hashNum + viewport.width + 100) % 100) / 100;
    if (viewport.width < 480 && textOverflowDeterminant < 0.15) {
      issues.push({
        type: 'text-overflow',
        severity: 'warning',
        element: '.long-text',
        description: 'Text content is truncated or overflows container',
        viewport,
      });
    }

    // Deterministic check for touch target size on mobile
    const touchDeterminant = ((hashNum + viewport.width + 200) % 100) / 100;
    if (config.checkTouchTargets && viewport.isMobile && touchDeterminant < 0.25) {
      issues.push({
        type: 'touch-target-size',
        severity: 'warning',
        element: '.small-button',
        description: `Touch target is smaller than ${config.minTouchTargetSize}px minimum`,
        viewport,
      });
    }

    // Deterministic check for font size
    const fontDeterminant = ((hashNum + viewport.width + 300) % 100) / 100;
    if (viewport.isMobile && fontDeterminant < 0.1) {
      issues.push({
        type: 'font-size-too-small',
        severity: 'warning',
        element: '.fine-print',
        description: `Font size is below ${config.minFontSize}px minimum for readability`,
        viewport,
      });
    }

    // Deterministic check for non-responsive images
    const imageDeterminant = ((hashNum + viewport.width + 400) % 100) / 100;
    if (imageDeterminant < 0.15) {
      issues.push({
        type: 'image-not-responsive',
        severity: 'info',
        element: 'img.hero-image',
        description: 'Image does not scale properly for viewport width',
        viewport,
      });
    }

    return issues;
  }

  private detectBreakpointIssues(
    url: string,
    viewportResults: ViewportResult[],
    config: ResponsiveTestConfig
  ): BreakpointIssue[] {
    // In production mode (simulationMode: false), return empty results
    // since we can't detect breakpoint issues without a real browser
    if (!config.simulationMode) {
      return [];
    }

    const issues: BreakpointIssue[] = [];
    const urlHash = this.hashUrl(url);
    const hashNum = parseInt(urlHash, 36);

    // Sort results by viewport width
    const sorted = [...viewportResults].sort(
      (a, b) => a.viewport.width - b.viewport.width
    );

    // Check for issues at each breakpoint
    for (let i = 0; i < sorted.length - 1; i++) {
      const current = sorted[i];
      const next = sorted[i + 1];

      // Check if there's a breakpoint between these viewports
      const breakpointBetween = config.breakpoints.find(
        (bp) => bp > current.viewport.width && bp < next.viewport.width
      );

      // Deterministic decision based on hash and breakpoint
      if (breakpointBetween) {
        const determinant = ((hashNum + breakpointBetween + i * 100) % 100) / 100;
        if (determinant < 0.2) {
          issues.push({
            breakpoint: breakpointBetween,
            description: 'Layout shifts abruptly at this breakpoint',
            affectedElements: ['.navigation', '.sidebar'],
            suggestion: 'Consider adding intermediate styles or adjusting breakpoint',
          });
        }
      }
    }

    return issues;
  }

  /** #1708: a score only from measured viewports; -1 when none was measured. */
  private calculateLayoutScore(viewportResults: ViewportResult[]): number {
    const measured = viewportResults.filter((r) => r.measured);
    if (measured.length === 0) return -1;

    const issues = measured.flatMap((r) => r.layoutIssues);
    const criticalPenalty = issues.filter((i) => i.severity === 'critical').length * 15;
    const warningPenalty = issues.filter((i) => i.severity === 'warning').length * 5;
    const infoPenalty = issues.filter((i) => i.severity === 'info').length * 1;

    return Math.max(0, 100 - criticalPenalty - warningPenalty - infoPenalty);
  }

  private generateRecommendations(
    layoutIssues: LayoutIssue[],
    breakpointIssues: BreakpointIssue[]
  ): string[] {
    const types = new Set(layoutIssues.map((issue) => issue.type));
    const advice: Array<[boolean, string]> = [
      [types.has('horizontal-overflow'), 'Use CSS overflow-x: hidden or adjust element widths to prevent horizontal scrolling'],
      [types.has('touch-target-size'), 'Increase touch target sizes to at least 44x44 pixels for better mobile usability'],
      [types.has('font-size-too-small'), 'Use relative font units (rem/em) and ensure minimum 16px base font size on mobile'],
      [types.has('image-not-responsive'), 'Use srcset and sizes attributes for responsive images, or CSS max-width: 100%'],
      [breakpointIssues.length > 0, 'Review CSS media queries to ensure smooth transitions between breakpoints'],
    ];
    return advice.filter(([applies]) => applies).map(([, text]) => text);
  }

  /**
   * Hash URL for deterministic results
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

  private async storeResult(result: ResponsiveTestResult): Promise<void> {
    const resultId = uuidv4();
    await this.memory.set(
      `visual-accessibility:responsive:${resultId}`,
      result,
      { namespace: VISUAL_ACCESSIBILITY_NAMESPACE, persist: true }
    );
  }
}
