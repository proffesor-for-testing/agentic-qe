/**
 * Agentic QE v3 - Visual & Accessibility Testing Domain Interfaces
 *
 * Bounded Context: Visual & Accessibility Testing
 * Responsibility: Visual regression, screenshot comparison, WCAG compliance
 */

import type { DomainEvent, Result } from '../../shared/types/index.js';
import type { FilePath } from '../../shared/value-objects/index.js';

// ============================================================================
// Value Objects
// ============================================================================

/**
 * Screenshot metadata and content
 */
export interface Screenshot {
  readonly id: string;
  readonly url: string;
  readonly viewport: Viewport;
  readonly timestamp: Date;
  readonly path: FilePath;
  readonly metadata: ScreenshotMetadata;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
}

export interface ScreenshotMetadata {
  readonly browser: string;
  readonly os: string;
  readonly selector?: string;
  readonly fullPage: boolean;
  readonly loadTime: number;
  /** #1710: the backend that took the image (absent on images not captured by a browser). */
  readonly captureBackend?: string;
  /** #1710: dimensions read from the image file itself, not the requested viewport. */
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly imageFormat?: 'png' | 'jpeg';
}

/**
 * Visual difference between screenshots
 */
export interface VisualDiff {
  readonly baselineId: string;
  readonly comparisonId: string;
  readonly diffPercentage: number;
  readonly diffPixels: number;
  readonly diffImagePath?: FilePath;
  readonly regions: DiffRegion[];
  readonly status: DiffStatus;
  /** #1710: what measured this diff (engine, version, settings). */
  readonly evidence?: VisualDiffEvidence;
}

/** #1710: how a visual diff was measured. */
export interface VisualDiffEvidence {
  /** 'pixelmatch' for a pixel diff; 'byte-compare' when identical bytes were matched without decoding. */
  readonly engine: 'pixelmatch' | 'byte-compare';
  readonly engineVersion?: string;
  readonly decoder?: 'pngjs';
  readonly decoderVersion?: string;
  /** pixelmatch colour threshold (0-1). */
  readonly threshold?: number;
  /** True when anti-aliased pixels were counted as differences. */
  readonly includeAA?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly totalPixels?: number;
  /** True when more changed regions were found than are listed. */
  readonly regionsTruncated?: boolean;
}

export interface DiffRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly changeType: 'added' | 'removed' | 'modified';
  readonly significance: 'high' | 'medium' | 'low';
}

export type DiffStatus = 'identical' | 'acceptable' | 'changed' | 'failed';

/**
 * Accessibility violation
 */
export interface AccessibilityViolation {
  readonly id: string;
  readonly impact: 'critical' | 'serious' | 'moderate' | 'minor';
  readonly wcagCriteria: WCAGCriterion[];
  readonly description: string;
  readonly help: string;
  readonly helpUrl: string;
  readonly nodes: ViolationNode[];
}

export interface WCAGCriterion {
  readonly id: string;
  readonly level: 'A' | 'AA' | 'AAA';
  readonly title: string;
}

// ============================================================================
// EU Compliance Types (EN 301 549, EU Accessibility Act)
// ============================================================================

/**
 * EN 301 549 requirement clause
 * European standard for ICT accessibility requirements
 */
export interface EN301549Clause {
  readonly id: string;
  readonly title: string;
  readonly chapter: string;
  readonly wcagMapping: string[];
  readonly description: string;
  readonly testMethod: 'automated' | 'manual' | 'hybrid';
}

/**
 * EU Accessibility Act (EAA) requirement
 * Directive (EU) 2019/882 requirements
 */
export interface EAARequirement {
  readonly id: string;
  readonly title: string;
  readonly article: string;
  readonly description: string;
  readonly applicableTo: EAAProductCategory[];
  readonly en301549Mapping: string[];
}

/**
 * Product categories covered by EU Accessibility Act
 */
export type EAAProductCategory =
  | 'computers'
  | 'smartphones'
  | 'tv-equipment'
  | 'telephony-services'
  | 'audiovisual-media'
  | 'transport-services'
  | 'banking-services'
  | 'e-commerce'
  | 'e-books';

/**
 * EU compliance validation result
 */
export interface EUComplianceResult {
  readonly standard: 'EN301549' | 'EAA' | 'both';
  readonly version: string;
  readonly passed: boolean;
  readonly score: number;
  readonly failedClauses: EN301549ClauseResult[];
  readonly passedClauses: EN301549ClauseResult[];
  readonly partialClauses: EN301549ClauseResult[];
  readonly wcagMapping: WCAGtoEN301549Mapping[];
  readonly recommendations: EUComplianceRecommendation[];
}

/**
 * Individual clause validation result
 */
export interface EN301549ClauseResult {
  readonly clause: EN301549Clause;
  readonly status: 'passed' | 'failed' | 'partial' | 'not-applicable';
  readonly violations: AccessibilityViolation[];
  readonly notes?: string;
}

/**
 * Mapping between WCAG criteria and EN 301 549 clauses
 */
export interface WCAGtoEN301549Mapping {
  readonly wcagCriterion: string;
  readonly wcagLevel: 'A' | 'AA' | 'AAA';
  readonly en301549Clause: string;
  readonly en301549Chapter: string;
  readonly conformanceLevel: 'required' | 'recommended' | 'conditional';
}

/**
 * EU compliance recommendation
 */
export interface EUComplianceRecommendation {
  readonly priority: 'high' | 'medium' | 'low';
  readonly clause: string;
  readonly description: string;
  readonly remediation: string;
  readonly estimatedEffort: 'trivial' | 'minor' | 'moderate' | 'major';
  readonly deadline?: Date;
}

/**
 * EU compliance report combining all standards
 */
export interface EUComplianceReport {
  readonly url: string;
  readonly timestamp: Date;
  readonly en301549: EUComplianceResult;
  readonly eaaCompliance?: EAAComplianceResult;
  readonly overallStatus: 'compliant' | 'partially-compliant' | 'non-compliant';
  readonly complianceScore: number;
  readonly certificationReady: boolean;
  readonly nextReviewDate?: Date;
}

/**
 * EU Accessibility Act specific compliance result
 */
export interface EAAComplianceResult {
  readonly productCategory: EAAProductCategory;
  readonly passed: boolean;
  readonly applicableRequirements: EAARequirement[];
  readonly failedRequirements: EAARequirementResult[];
  readonly exemptions?: EAAExemption[];
}

/**
 * EAA requirement validation result
 */
export interface EAARequirementResult {
  readonly requirement: EAARequirement;
  readonly status: 'met' | 'not-met' | 'partially-met';
  readonly evidence: string;
  readonly remediationRequired: boolean;
}

/**
 * EAA exemption (for micro-enterprises or disproportionate burden)
 */
export interface EAAExemption {
  readonly type: 'micro-enterprise' | 'disproportionate-burden' | 'fundamental-alteration';
  readonly justification: string;
  readonly validUntil?: Date;
}

export interface ViolationNode {
  readonly selector: string;
  readonly html: string;
  readonly target: string[];
  readonly failureSummary: string;
  readonly fixSuggestion?: string;
  /** Colours and ratio axe-core reported for a contrast violation (#1228). */
  readonly contrast?: ContrastValues;
}

/**
 * Colours and contrast ratio as the browser measured them (#1228).
 * A value the browser did not report is null, never a default colour or ratio.
 */
export interface ContrastValues {
  readonly foreground: string | null;
  readonly background: string | null;
  readonly ratio: number | null;
  /** The ratio axe-core required for this element (3:1 for large text), when reported. */
  readonly requiredRatio: number | null;
}

/**
 * Color contrast analysis
 */
export interface ContrastAnalysis {
  readonly element: string;
  /** null when the browser did not report the colour (#1228). */
  readonly foreground: string | null;
  readonly background: string | null;
  /** -1 when the browser did not report the ratio (#1228). */
  readonly ratio: number;
  readonly requiredRatio: number;
  readonly passes: boolean;
  readonly wcagLevel: 'A' | 'AA' | 'AAA';
  /** false when the colours or ratio were not reported; see notMeasuredReason (#1228). */
  readonly measured?: boolean;
  readonly notMeasuredReason?: string;
}

// ============================================================================
// Domain Events
// ============================================================================

export interface VisualRegressionDetectedEvent extends DomainEvent {
  readonly type: 'VisualRegressionDetectedEvent';
  readonly testId: string;
  readonly url: string;
  readonly diffPercentage: number;
  readonly diffImagePath: string;
}

export interface AccessibilityAuditCompletedEvent extends DomainEvent {
  readonly type: 'AccessibilityAuditCompletedEvent';
  readonly auditId: string;
  readonly url: string;
  readonly violations: AccessibilityViolation[];
  readonly passedRules: number;
  readonly score: number;
}

export interface BaselineUpdatedEvent extends DomainEvent {
  readonly type: 'BaselineUpdatedEvent';
  readonly screenshotId: string;
  readonly url: string;
  readonly viewport: Viewport;
  readonly reason: string;
}

export interface ContrastFailureEvent extends DomainEvent {
  readonly type: 'ContrastFailureEvent';
  readonly element: string;
  readonly ratio: number;
  readonly requiredRatio: number;
}

// ============================================================================
// Service Interfaces
// ============================================================================

/**
 * Visual Testing Service
 * Captures and compares screenshots
 */
export interface IVisualTestingService {
  /**
   * Capture screenshot of URL
   */
  captureScreenshot(url: string, options?: CaptureOptions): Promise<Result<Screenshot>>;

  /**
   * Capture screenshot of specific element
   */
  captureElement(url: string, selector: string, options?: CaptureOptions): Promise<Result<Screenshot>>;

  /**
   * Compare screenshot against baseline: a stored baseline screenshot, or its ID (#1768)
   */
  compare(screenshot: Screenshot, baseline: string | Screenshot): Promise<Result<VisualDiff>>;

  /**
   * Set screenshot as new baseline in a baseline scope (#1760: the
   * normalized baselineDir; the default scope when omitted). #1779: once
   * options.signal is aborted, a write not yet started publishes nothing.
   */
  setBaseline(screenshot: Screenshot, scope?: string, options?: { signal?: AbortSignal }): Promise<Result<string>>;

  /**
   * Get baseline for URL and viewport in a baseline scope (#1760); a
   * baseline recorded in another scope is never returned
   */
  getBaseline(url: string, viewport: Viewport, scope?: string): Promise<Screenshot | null>;
}

export interface CaptureOptions {
  readonly viewport?: Viewport;
  readonly fullPage?: boolean;
  readonly waitForSelector?: string;
  readonly waitForTimeout?: number;
  readonly hideSelectors?: string[];
  readonly maskSelectors?: string[];
}

/**
 * Accessibility Auditing Service
 * WCAG compliance checking
 */
export interface IAccessibilityAuditingService {
  /**
   * Run full accessibility audit
   */
  audit(url: string, options?: AuditOptions): Promise<Result<AccessibilityReport>>;

  /**
   * Audit specific element
   */
  auditElement(url: string, selector: string): Promise<Result<AccessibilityReport>>;

  /**
   * Check color contrast
   */
  checkContrast(url: string): Promise<Result<ContrastAnalysis[]>>;

  /**
   * Validate against specific WCAG level
   */
  validateWCAGLevel(url: string, level: 'A' | 'AA' | 'AAA'): Promise<Result<WCAGValidationResult>>;

  /**
   * Check keyboard navigation
   */
  checkKeyboardNavigation(url: string): Promise<Result<KeyboardNavigationReport>>;

  /**
   * Validate EU compliance (EN 301 549 and EU Accessibility Act)
   */
  validateEUCompliance(
    url: string,
    options?: EUComplianceOptions
  ): Promise<Result<EUComplianceReport>>;
}

/**
 * Options for EU compliance validation
 */
export interface EUComplianceOptions {
  /** EN 301 549 version to validate against */
  readonly en301549Version?: '3.2.1' | '3.1.1';
  /** Include EU Accessibility Act validation */
  readonly includeEAA?: boolean;
  /** Product category for EAA validation */
  readonly productCategory?: EAAProductCategory;
  /** Generate certification-ready report */
  readonly certificationReport?: boolean;
  /** Custom clause exclusions */
  readonly excludeClauses?: string[];
}

export interface AuditOptions {
  readonly wcagLevel?: 'A' | 'AA' | 'AAA';
  readonly includeWarnings?: boolean;
  readonly rules?: string[];
  readonly excludeSelectors?: string[];
  /**
   * #1473: the rule profile resolved from a public standard (resolveAuditProfile).
   * When set, the backend runs exactly its tags, or reports that it could not;
   * without it the legacy level-only tag set runs.
   */
  readonly profile?: AuditRuleProfile;
}

export type WCAGLevel = 'A' | 'AA' | 'AAA';

/** A versioned automated rule profile (#1473): the exact axe-core tags a standard runs. */
export interface AuditRuleProfile {
  /** e.g. `wcag22-aa@1`, or `wcag21-aa+best-practice@1` */
  readonly id: string;
  readonly standard: 'wcag21-aa' | 'wcag21-aaa' | 'wcag22-aa' | 'section508';
  readonly version: string;
  readonly label: string;
  readonly wcagLevel: WCAGLevel;
  readonly axeTags: readonly string[];
  /** Tags the engine must know (select at least one rule) for the profile to count as applied. */
  readonly requiredTags: readonly string[];
  readonly includesBestPractices: boolean;
  readonly limitations: readonly string[];
}

/** How far the backend honoured the requested profile (#1473). */
export type ProfileSupport =
  /** the backend ran exactly the profile's tags */
  | 'applied'
  /** no profile was requested; the legacy level-only tag set ran */
  | 'level-only'
  /** the backend cannot select rules by tag, or the engine lacks a required tag */
  | 'unsupported'
  /** nothing ran */
  | 'not-run';

/** What the scan actually ran (#1473). */
export interface AuditScanEvidence {
  /** 'agent-browser', 'vibium', ..., or 'none' when nothing ran */
  readonly backend: string;
  /** The checker as observed in the page; version null when it did not report one. */
  readonly engine: { readonly name: 'axe-core'; readonly version: string | null } | null;
  readonly requestedProfile: string | null;
  /** null when the backend could not honour the requested profile */
  readonly effectiveProfile: string | null;
  readonly profileSupport: ProfileSupport;
  /** The tag filter passed to the engine; null when the backend chose its own rules. */
  readonly appliedTags: readonly string[] | null;
  /** Rule ids that produced a result (violation, pass, incomplete or inapplicable). */
  readonly executedRules: readonly string[] | null;
  readonly coverage: {
    readonly violations: number;
    readonly passes: number;
    readonly incomplete: number;
    readonly inapplicable: number;
  } | null;
  readonly limitations: readonly string[];
}

export type AuditOutcomeStatus =
  | 'not-measured'
  | 'profile-unavailable'
  | 'violations-found'
  | 'needs-review'
  | 'no-automated-violations';

/**
 * A structured verdict for agent summaries (#1473); `passed` is only `severityThresholdMet`.
 * The counts are always filled in: with `profile-unavailable` they count what the
 * backend found with its own rule selection, which is not the requested profile.
 */
export interface AuditOutcome {
  readonly status: AuditOutcomeStatus;
  /** Same as the legacy `passed`: measured, and no critical or serious automated violation. */
  readonly severityThresholdMet: boolean;
  readonly violations: number;
  readonly seriousOrCritical: number;
  /** Checks the engine could not decide; they need a manual review. */
  readonly needsReview: number;
  /** False only for a measured scan with the requested profile, no violation and nothing to review. */
  readonly reviewRequired: boolean;
  /** Deterministic statement of what was scanned and what is open. */
  readonly scope: string;
  readonly limitations: readonly string[];
}

export interface AccessibilityReport {
  readonly url: string;
  readonly timestamp: Date;
  readonly violations: AccessibilityViolation[];
  readonly passes: PassedRule[];
  readonly incomplete: IncompleteCheck[];
  /** 0-100 when measured; -1 when `measured` is false (#1145), never a grade. */
  readonly score: number;
  readonly wcagLevel: 'A' | 'AA' | 'AAA';
  /**
   * True only when a browser loaded the page and ran the checks (#1145).
   * `false` = nothing was measured: violations and passes are empty (or
   * synthetic, in simulation mode), `score` is -1, and the report must not
   * count as a finding, a pass or a fail.
   */
  readonly measured?: boolean;
  /** Why the page was not measured, when `measured` is false (#1145). */
  readonly notMeasuredReason?: string;
  /** #1465: the URL actually audited, after redirects; `url` stays as requested. */
  readonly finalUrl?: string;
  /** #1473: which profile, backend and engine version produced this report. */
  readonly scan?: AuditScanEvidence;
}

export interface PassedRule {
  readonly id: string;
  readonly description: string;
  readonly nodes: number;
}

export interface IncompleteCheck {
  readonly id: string;
  readonly description: string;
  readonly reason: string;
  readonly nodes: ViolationNode[];
}

export interface WCAGValidationResult {
  readonly level: 'A' | 'AA' | 'AAA';
  readonly passed: boolean;
  readonly failedCriteria: WCAGCriterion[];
  readonly passedCriteria: WCAGCriterion[];
  readonly score: number;
  /** Always true: an unmeasured page yields an error, never a verdict (#1145). */
  readonly measured?: boolean;
  /** What the verdict does not cover (#1145). */
  readonly limitations?: string[];
}

export interface KeyboardNavigationReport {
  readonly url: string;
  readonly focusableElements: number;
  readonly tabOrder: TabOrderItem[];
  readonly issues: KeyboardIssue[];
  readonly traps: FocusTrap[];
  /**
   * What this report did not measure (#1228). An empty `traps` list, or a
   * null `hasVisibleFocus`, is not a clean result for an aspect listed here.
   */
  readonly notMeasured?: string[];
}

export interface TabOrderItem {
  readonly index: number;
  readonly selector: string;
  readonly elementType: string;
  /** null: the focus indicator was not measured (#1228). */
  readonly hasVisibleFocus: boolean | null;
}

export interface KeyboardIssue {
  readonly type: 'no-focus-indicator' | 'skip-link-missing' | 'incorrect-tab-order' | 'non-interactive-focusable';
  readonly selector: string;
  readonly description: string;
}

export interface FocusTrap {
  readonly selector: string;
  readonly description: string;
  readonly escapePath?: string;
}

/**
 * Screenshot Diff Service
 * Advanced image comparison
 */
export interface IScreenshotDiffService {
  /**
   * Calculate visual difference
   */
  calculateDiff(baseline: Screenshot, comparison: Screenshot): Promise<Result<VisualDiff>>;

  /**
   * Generate diff image
   */
  generateDiffImage(diff: VisualDiff): Promise<Result<FilePath>>;

  /**
   * Detect significant regions
   */
  detectSignificantRegions(diff: VisualDiff): Promise<Result<DiffRegion[]>>;

  /**
   * Apply AI-based comparison
   */
  aiCompare(baseline: Screenshot, comparison: Screenshot): Promise<Result<AIComparisonResult>>;
}

export interface AIComparisonResult {
  readonly isSignificantChange: boolean;
  readonly confidence: number;
  readonly changeDescription: string;
  readonly detectedChanges: DetectedChange[];
}

export interface DetectedChange {
  readonly type: 'text' | 'layout' | 'color' | 'image' | 'element';
  readonly description: string;
  readonly region: DiffRegion;
  readonly severity: 'breaking' | 'visual' | 'minor';
}

// ============================================================================
// Repository Interfaces
// ============================================================================

export interface IScreenshotRepository {
  findById(id: string): Promise<Screenshot | null>;
  findByUrl(url: string): Promise<Screenshot[]>;
  findBaseline(url: string, viewport: Viewport): Promise<Screenshot | null>;
  save(screenshot: Screenshot): Promise<void>;
  setAsBaseline(id: string): Promise<void>;
}

export interface IVisualDiffRepository {
  findById(id: string): Promise<VisualDiff | null>;
  findByBaselineId(baselineId: string): Promise<VisualDiff[]>;
  findFailed(since: Date): Promise<VisualDiff[]>;
  save(diff: VisualDiff): Promise<void>;
}

export interface IAccessibilityReportRepository {
  findLatest(url: string): Promise<AccessibilityReport | null>;
  findByDateRange(url: string, startDate: Date, endDate: Date): Promise<AccessibilityReport[]>;
  save(report: AccessibilityReport): Promise<void>;
}

// ============================================================================
// Coordinator Interface
// ============================================================================

/**
 * Visual test item for prioritization
 */
export interface VisualTestItem {
  readonly url: string;
  readonly viewport: Viewport;
  readonly priority?: number;
}

/**
 * Context for visual test prioritization
 */
export interface VisualTestPrioritizationContext {
  readonly urgency: number;
  readonly availableResources: number;
  readonly historicalFailureRate: number;
}

/**
 * Prioritized visual test with reasoning
 */
export interface PrioritizedVisualTest {
  readonly url: string;
  readonly viewport: Viewport;
  readonly priority: number;
  readonly reason: string;
}

/**
 * Result of visual test prioritization
 */
export interface VisualTestPrioritizationResult {
  readonly orderedTests: PrioritizedVisualTest[];
  readonly strategy: string;
  readonly confidence: number;
}

/** #1710: how a visual regression run captures its screenshots. */
export interface VisualTestRunOptions {
  /**
   * The user asked for this visual run (CLI workflow step, MCP tool, task).
   * Only an explicit run launches a browser; passive stages leave it unset.
   */
  readonly explicit?: boolean;
  /** For an explicit run: false turns browser launch off (default: config, then true). */
  readonly launchBrowser?: boolean;
  /** Capture the full scrollable page instead of the viewport (default false). */
  readonly fullPage?: boolean;
}

export interface IVisualAccessibilityCoordinator {
  /**
   * Run visual regression test suite. #1710: only an explicit run
   * (`options.explicit`) opens a browser to capture screenshots.
   */
  runVisualTests(urls: string[], viewports: Viewport[], options?: VisualTestRunOptions): Promise<Result<VisualTestReport>>;

  /**
   * Run accessibility audit suite
   */
  runAccessibilityAudit(urls: string[], level: 'A' | 'AA' | 'AAA'): Promise<Result<AccessibilityAuditReport>>;

  /**
   * Update baselines for approved changes
   */
  approveVisualChanges(diffIds: string[], reason: string): Promise<Result<void>>;

  /**
   * Generate remediation plan for violations
   */
  generateRemediationPlan(violations: AccessibilityViolation[]): Promise<Result<RemediationPlan>>;

  /**
   * Get visual testing status
   */
  getVisualTestingStatus(): Promise<Result<VisualTestingStatus>>;

  /**
   * Prioritize visual tests using A2C RL
   * Uses multi-worker actor-critic to determine optimal test order
   */
  prioritizeVisualTests(
    tests: VisualTestItem[],
    context: VisualTestPrioritizationContext
  ): Promise<Result<VisualTestPrioritizationResult>>;
}

export interface VisualTestReport {
  readonly totalTests: number;
  readonly passed: number;
  readonly failed: number;
  readonly newBaselines: number;
  /**
   * #1696: tests with no captured screenshot or no measured diff. They count
   * as neither passed, failed nor new.
   */
  readonly notMeasured?: number;
  /** #1696: `measured` when every test was measured, `partial` when some were, `not-measured` when none were. */
  readonly status?: 'measured' | 'partial' | 'not-measured';
  /** #1696: says which tests were not measured and why. */
  readonly message?: string;
  readonly results: VisualTestResult[];
  readonly duration: number;
}

export interface VisualTestResult {
  readonly url: string;
  readonly viewport: Viewport;
  /** #1696: 'not-measured' when no screenshot was captured or no diff could be measured. */
  readonly status: 'passed' | 'failed' | 'new' | 'not-measured';
  readonly diff?: VisualDiff;
  /** Absent when no screenshot was captured (#1696). */
  readonly screenshot?: Screenshot;
  /** #1696: why the test was not measured. */
  readonly notMeasuredReason?: string;
}

/** #1696: one page/viewport of a baseline-vs-compare URL regression run. */
export interface VisualRegressionDifference {
  readonly page: string;
  readonly viewport?: Viewport;
  /** 0-100 when measured; -1 when not measured. */
  readonly diffPercentage: number;
  /** Only true for a measured identical or acceptable diff. */
  readonly passed: boolean;
  readonly measured: boolean;
  readonly notMeasuredReason?: string;
}

export interface VisualRegressionRunResult {
  readonly differences: VisualRegressionDifference[];
  readonly notMeasured: number;
  readonly status: 'measured' | 'partial' | 'not-measured';
}

/** #1696: responsive check per viewport; `passed` is only true for a measured layout check. */
export interface ResponsiveDesignViewportResult {
  readonly viewport: string;
  readonly passed: boolean;
  readonly issues: string[];
  readonly measured: boolean;
  readonly notMeasuredReason?: string;
}

export interface ResponsiveDesignRunResult {
  readonly viewportResults: ResponsiveDesignViewportResult[];
  readonly notMeasured: number;
  readonly status: 'measured' | 'partial' | 'not-measured';
}

export interface AccessibilityAuditReport {
  readonly totalUrls: number;
  readonly passingUrls: number;
  readonly totalViolations: number;
  readonly criticalViolations: number;
  /** Mean over measured URLs only; -1 when no URL was measured (#1145). */
  readonly averageScore: number;
  readonly reports: AccessibilityReport[];
  readonly topIssues: TopAccessibilityIssue[];
  /**
   * #1145: `measured` when every URL was audited in a browser, `partial` when
   * some were, `not-measured` when none were. Counts, scores and top issues
   * cover measured URLs only; unmeasured URLs are listed in `notMeasured`.
   */
  readonly status?: 'measured' | 'partial' | 'not-measured';
  readonly measuredUrls?: number;
  readonly notMeasured?: Array<{ readonly url: string; readonly reason: string }>;
  readonly message?: string;
}

export interface TopAccessibilityIssue {
  readonly ruleId: string;
  readonly description: string;
  readonly occurrences: number;
  readonly impact: AccessibilityViolation['impact'];
  readonly affectedUrls: string[];
}

export interface RemediationPlan {
  readonly violations: ViolationRemediation[];
  readonly totalEffort: 'trivial' | 'minor' | 'moderate' | 'major';
  readonly prioritizedOrder: string[];
}

export interface ViolationRemediation {
  readonly violationId: string;
  readonly description: string;
  readonly fix: string;
  readonly codeExample?: string;
  readonly effort: 'trivial' | 'minor' | 'moderate' | 'major';
  readonly wcagReference: string;
}

export interface VisualTestingStatus {
  readonly baselineCount: number;
  readonly pendingReviews: number;
  readonly lastTestRun: Date;
  readonly failureRate: number;
  readonly coverageByViewport: Map<string, number>;
}
