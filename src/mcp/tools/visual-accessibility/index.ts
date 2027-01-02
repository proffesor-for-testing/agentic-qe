/**
 * Agentic QE v3 - Visual & Accessibility MCP Tools
 *
 * qe/visual/compare - Visual regression testing
 * qe/a11y/audit - Accessibility auditing
 *
 * This module wraps the REAL visual-accessibility domain services:
 * - VisualTesterService for screenshot capture and comparison
 * - AccessibilityTesterService for WCAG compliance auditing
 */

import { MCPToolBase, MCPToolConfig, MCPToolContext, MCPToolSchema, getSharedMemoryBackend, getLLMRouter } from '../base';
import { ToolResult } from '../../types';
import { createVisualTesterServiceWithDependencies, VisualTesterService } from '../../../domains/visual-accessibility/services/visual-tester';
import { AccessibilityTesterService } from '../../../domains/visual-accessibility/services/accessibility-tester';
import { auditUrlProblem } from '../../../domains/visual-accessibility/services/audit-url-policy';
import { notRunEvidence, resolveAuditProfile, unreportedEvidence } from '../../../domains/visual-accessibility/services/audit-profile';
import { buildAuditOutcome } from '../../../domains/visual-accessibility/services/audit-outcome';
import type {
  AuditOutcome, AuditRuleProfile, AuditScanEvidence, ScreenshotMetadata,
} from '../../../domains/visual-accessibility/interfaces';
import type { VisualCaptureRun } from '../../../domains/visual-accessibility/services/visual-capture-session';
import { isCallerInputError, toErrorMessage } from '../../../shared/error-utils.js';
import { imageEvidenceReason } from '../../../domains/visual-accessibility/services/visual-capture-evidence.js';
import type { VisualDiffEvidence } from '../../../domains/visual-accessibility/interfaces.js';
import {
  MAX_BASELINE_SCOPE_LENGTH, baselineIncompatibilityReason, normalizeBaselineScope,
} from '../../../domains/visual-accessibility/services/visual-baseline-store.js';

// ============================================================================
// Visual Compare Types
// ============================================================================

export interface VisualCompareParams {
  urls: string[];
  viewports?: Viewport[];
  baselineDir?: string;
  /** #1710: acceptable changed pixels in percent, 0-100 (the diffPercentage scale). */
  threshold?: number;
  fullPage?: boolean;
  hideSelectors?: string[];
  waitForSelector?: string;
  /** #1710: launch an agent-browser session to capture (default true; AQE_VISUAL_LAUNCH_BROWSER=false turns it off) */
  launchBrowser?: boolean;
  [key: string]: unknown;
}

export interface Viewport {
  width: number;
  height: number;
  name?: string;
  isMobile?: boolean;
}

export interface VisualCompareResult {
  comparisons: VisualComparison[];
  summary: VisualSummary;
  newBaselines: string[];
  recommendations: string[];
}

export interface VisualComparison {
  url: string;
  viewport: Viewport;
  /** 'not-measured' (#1681/#1768): no pixel comparison ran (no screenshot, no baseline recorded, or the reference could not be compared); never a pass or failure. */
  status: 'passed' | 'failed' | 'new' | 'not-measured';
  /** 0-100 when measured; -1 when not measured (#1681). */
  diffPercentage: number;
  diffPixels: number;
  /** False when no screenshot image was captured (#1681). */
  measured?: boolean;
  notMeasuredReason?: string;
  screenshotPath?: string;
  diffImagePath?: string;
  baselinePath?: string;
  /** #1760: the stored baseline this comparison used. */
  baselineId?: string;
  /** #1760: the normalized baseline scope the reference was looked up and recorded in. */
  baselineDir?: string;
  regions?: DiffRegion[];
  /** #1710: engine, version and settings that measured the diff. */
  evidence?: VisualDiffEvidence;
  /** #1710: evidence of the captured image: which backend took it and its real size. */
  capture?: CaptureEvidence;
}

export interface CaptureEvidence {
  backend: string;
  imageWidth?: number;
  imageHeight?: number;
}

export interface DiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  changeType: 'added' | 'removed' | 'modified';
  significance: 'high' | 'medium' | 'low';
}

export interface VisualSummary {
  total: number;
  passed: number;
  failed: number;
  new: number;
  /** Comparisons with no captured screenshot (#1681); not counted as passed, failed or new. */
  notMeasured: number;
  /** Mean over measured comparisons; -1 when none was measured (#1681). */
  avgDiffPercentage: number;
}

// ============================================================================
// Accessibility Audit Types
// ============================================================================

export interface A11yAuditParams {
  urls: string[];
  standard?: 'wcag21-aa' | 'wcag21-aaa' | 'wcag22-aa' | 'section508';
  /** #1473: add axe-core best-practice rules (not WCAG requirements). Default false. */
  includeBestPractices?: boolean;
  includeWarnings?: boolean;
  checkContrast?: boolean;
  checkKeyboard?: boolean;
  rules?: string[];
  [key: string]: unknown;
}

export interface A11yAuditResult {
  /** #1473: the rule profile the standard resolved to, for every URL. */
  profile: AuditRuleProfile;
  audits: UrlAudit[];
  summary: A11ySummary;
  topIssues: TopIssue[];
  remediationPlan: RemediationItem[];
}

export interface UrlAudit {
  url: string;
  /** 0-100 when measured; -1 when the URL was not measured (#1145). */
  score: number;
  /** Legacy: the automated scan found no critical or serious violation. Not a conformance verdict (see outcome). */
  passed: boolean;
  violations: A11yViolation[];
  warnings: A11yWarning[];
  /** #1473: undecided axe-core checks that need a manual review, apart from violations. */
  needsReview: A11yReviewItem[];
  passedRules: number;
  /** False when no browser audited the URL; it is then neither passing nor failing (#1145). */
  measured?: boolean;
  notMeasuredReason?: string;
  /** #1473: what ran: effective profile, applied tags, backend, engine version, coverage. */
  scan: AuditScanEvidence;
  /** #1473: structured verdict and scope statement for summaries. */
  outcome: AuditOutcome;
}

export interface A11yReviewItem {
  id: string;
  description: string;
  reason: string;
  nodes: number;
}

export interface A11yViolation {
  id: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor';
  description: string;
  help: string;
  helpUrl: string;
  wcagCriteria: string[];
  nodes: ViolationNode[];
}

export interface ViolationNode {
  selector: string;
  html: string;
  failureSummary: string;
  fixSuggestion?: string;
}

export interface A11yWarning {
  id: string;
  description: string;
  nodes: number;
}

export interface A11ySummary {
  totalUrls: number;
  /** URLs a browser actually audited; passing/score/violation counts cover only these (#1145). */
  measuredUrls?: number;
  passingUrls: number;
  /** Mean over measured URLs; -1 when none was measured (#1145). */
  avgScore: number;
  criticalViolations: number;
  seriousViolations: number;
  totalViolations: number;
}

export interface TopIssue {
  ruleId: string;
  description: string;
  occurrences: number;
  impact: string;
  affectedUrls: string[];
}

export interface RemediationItem {
  violationId: string;
  description: string;
  fix: string;
  effort: 'trivial' | 'minor' | 'moderate' | 'major';
  priority: number;
}

// ============================================================================
// Visual Compare Tool
// ============================================================================

export class VisualCompareTool extends MCPToolBase<VisualCompareParams, VisualCompareResult> {
  readonly config: MCPToolConfig = {
    name: 'qe/visual/compare',
    description: 'Visual regression testing with screenshot comparison, diff detection, and baseline management.',
    domain: 'visual-accessibility',
    schema: VISUAL_COMPARE_SCHEMA,
    streaming: true,
    timeout: 300000,
  };

  private visualTester: VisualTesterService | null = null;

  /**
   * Get or create the visual tester service
   */
  private async getService(context: MCPToolContext): Promise<VisualTesterService> {
    if (!this.visualTester) {
      // ADR-043 wiring: dependencies factory accepts llmRouter so the
      // ADR-051 LLM-enhanced visual analysis branch is reachable in MCP mode.
      const memory = context.memory ?? await getSharedMemoryBackend();
      const llmRouter = await getLLMRouter(context);
      this.visualTester = createVisualTesterServiceWithDependencies({ memory, llmRouter });
    }
    return this.visualTester;
  }

  async execute(
    params: VisualCompareParams,
    context: MCPToolContext
  ): Promise<ToolResult<VisualCompareResult>> {
    const {
      urls,
      viewports = [{ width: 1920, height: 1080, name: 'desktop' }],
      baselineDir,
      threshold = 0.1,
      fullPage = true,
      waitForSelector,
      launchBrowser,
    } = params;

    // #1760: baselines are keyed by their scope; an unusable baselineDir is
    // refused before any reference is read or written, never replaced by another.
    let scope: string;
    try {
      scope = normalizeBaselineScope(baselineDir);
    } catch (error) {
      return { success: false, error: `Validation failed: ${toErrorMessage(error)}` };
    }

    // #1710: an explicit visual run; one browser session for all captures, always closed
    let captureRun: VisualCaptureRun | undefined;
    try {
      this.emitStream(context, {
        status: 'capturing',
        message: `Capturing ${urls.length} URLs across ${viewports.length} viewports`,
      });

      // #1779: cancellation is checked after every callback and awaited step,
      // so a withdrawn run captures and publishes nothing more and never reports complete.
      const aborted = () => this.isAborted(context);
      const abortedResult: ToolResult<VisualCompareResult> = { success: false, error: 'Operation aborted' };
      if (aborted()) return abortedResult;

      // Mark as real data - this tool always uses real services
      this.markAsRealData();

      const service = await this.getService(context);
      captureRun = await service.openCaptureRun({ explicit: true, launchBrowser });
      if (aborted()) return abortedResult;
      const comparisons: VisualComparison[] = [];
      const push = (comparison: VisualComparison) => comparisons.push({ ...comparison, baselineDir: scope });
      const newBaselines: string[] = [];

      for (const url of urls) {
        for (const viewport of viewports) {
          this.emitStream(context, {
            status: 'comparing',
            message: `Comparing ${url} at ${viewport.width}x${viewport.height}`,
          });
          if (aborted()) return abortedResult;

          // Convert viewport format
          const domainViewport = {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: 1,
            isMobile: viewport.isMobile || false,
            hasTouch: viewport.isMobile || false,
          };

          // Capture screenshot using real service
          const captureResult = await captureRun.captureScreenshot(url, {
            viewport: domainViewport,
            fullPage,
            ...(waitForSelector ? { waitForSelector } : {}),
          });
          if (aborted()) return abortedResult;

          // #1681: only a screenshot image that exists is evidence. A failed
          // capture, or one that recorded metadata without an image, is not
          // measured: nothing is compared and no baseline is recorded.
          const notMeasuredReason = captureResult.success
            ? await screenshotNotCapturedReason(captureResult.value.path.value)
            : captureResult.error.name === 'ScreenshotNotCapturedError'
              ? captureResult.error.message // #1696: already says what was not captured and why
              : `Screenshot capture failed: ${captureResult.error.message}`;
          if (aborted()) return abortedResult;
          if (notMeasuredReason || !captureResult.success) {
            push({
              url,
              viewport,
              status: 'not-measured',
              diffPercentage: -1,
              diffPixels: 0,
              measured: false,
              notMeasuredReason: notMeasuredReason ?? 'Screenshot capture failed',
            });
            continue;
          }

          const screenshot = captureResult.value;
          const capture = captureEvidence(screenshot.metadata);

          // Check for existing baseline
          // #1760: only a baseline recorded in this baselineDir is a reference
          const existingBaseline = await service.getBaseline(url, domainViewport, scope);
          if (aborted()) return abortedResult;

          if (!existingBaseline) {
            // No baseline exists - set this as the new baseline.
            // #1713: setBaseline refuses an invalid image; then nothing is new.
            const baselineResult = await service.setBaseline(screenshot, scope, { signal: context.abortSignal });
            if (aborted()) return abortedResult;
            if (!baselineResult.success) {
              push({
                url,
                viewport,
                status: 'not-measured',
                diffPercentage: -1,
                diffPixels: 0,
                measured: false,
                notMeasuredReason: baselineResult.error.message,
                screenshotPath: screenshot.path.value,
              });
              continue;
            }
            newBaselines.push(screenshot.path.value);

            push({
              url,
              viewport,
              status: 'new',
              diffPercentage: 0,
              diffPixels: 0,
              screenshotPath: screenshot.path.value,
              ...(capture ? { capture } : {}),
            });
          } else {
            // #1760: a reference captured in the other fullPage mode is not
            // comparable; not measured, and the reference is kept.
            const incompatible = baselineIncompatibilityReason(existingBaseline, screenshot);
            if (incompatible) {
              push({
                url,
                viewport,
                status: 'not-measured',
                diffPercentage: -1,
                diffPixels: 0,
                measured: false,
                notMeasuredReason: incompatible,
                baselineId: existingBaseline.id,
              });
              continue;
            }

            // #1768: compare against the validated scoped record itself, not a
            // by-ID lookup that a split or interrupted write could have lost.
            const diffResult = await service.compare(screenshot, existingBaseline);
            if (aborted()) return abortedResult;

            if (!diffResult.success) {
              // #1713/#1768: no pixel comparison ran (invalid or missing reference
              // image, storage error, no pixel backend), so this is not measured,
              // never a 100% failure; the reference is kept and named.
              push({
                url,
                viewport,
                status: 'not-measured',
                diffPercentage: -1,
                diffPixels: 0,
                measured: false,
                notMeasuredReason: diffResult.error.message,
                screenshotPath: screenshot.path.value,
                baselineId: existingBaseline.id,
              });
              continue;
            }

            const diff = diffResult.value;
            const passed = diff.diffPercentage <= threshold;

            push({
              url,
              viewport,
              status: passed ? 'passed' : 'failed',
              diffPercentage: diff.diffPercentage,
              diffPixels: diff.diffPixels,
              screenshotPath: screenshot.path.value,
              baselinePath: existingBaseline.path.value,
              baselineId: existingBaseline.id,
              diffImagePath: diff.diffImagePath?.value,
              regions: diff.regions?.map((r) => ({
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                changeType: r.changeType,
                significance: r.significance,
              })),
              evidence: diff.evidence,
              ...(capture ? { capture } : {}),
            });
          }
        }
      }

      if (aborted()) return abortedResult;
      const measured = comparisons.filter((c) => c.status !== 'not-measured');
      const summary: VisualSummary = {
        total: comparisons.length,
        passed: comparisons.filter((c) => c.status === 'passed').length,
        failed: comparisons.filter((c) => c.status === 'failed').length,
        new: comparisons.filter((c) => c.status === 'new').length,
        notMeasured: comparisons.length - measured.length,
        avgDiffPercentage:
          measured.length > 0
            ? measured.reduce((sum, c) => sum + c.diffPercentage, 0) / measured.length
            : -1,
      };

      this.emitStream(context, {
        status: 'complete',
        message: `Visual comparison complete: ${summary.passed}/${summary.total} passed`,
        progress: 100,
      });

      return {
        success: true,
        data: {
          comparisons,
          summary,
          newBaselines,
          recommendations: generateVisualRecommendations(comparisons, summary),
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `Visual comparison failed: ${toErrorMessage(error)}`,
      };
    } finally {
      await captureRun?.close();
    }
  }
}

/** #1710: which backend captured an image and the size read from the file. */
function captureEvidence(metadata: ScreenshotMetadata): CaptureEvidence | undefined {
  if (!metadata.captureBackend) return undefined;
  return { backend: metadata.captureBackend, imageWidth: metadata.imageWidth, imageHeight: metadata.imageHeight };
}

// ============================================================================
// Accessibility Audit Tool
// ============================================================================

export class A11yAuditTool extends MCPToolBase<A11yAuditParams, A11yAuditResult> {
  readonly config: MCPToolConfig = {
    name: 'qe/a11y/audit',
    // #1473: `passed` is the automated scan's severity threshold, not a conformance verdict
    description: 'Automated axe-core scan by WCAG 2.1/2.2 or Section 508 rule profile, plus contrast and keyboard checks. ' +
      'passed = no critical/serious automated finding, not conformance; see outcome and needsReview.',
    domain: 'visual-accessibility',
    schema: A11Y_AUDIT_SCHEMA,
    streaming: true,
    timeout: 180000,
  };

  private accessibilityTester: AccessibilityTesterService | null = null;

  /**
   * Get or create the accessibility tester service
   */
  private async getService(context: MCPToolContext): Promise<AccessibilityTesterService> {
    if (!this.accessibilityTester) {
      const memory = context.memory;
      this.accessibilityTester = new AccessibilityTesterService(
        memory || await getSharedMemoryBackend(),
        {
          enableColorContrastCheck: true,
          enableKeyboardCheck: true,
        }
      );
    }
    return this.accessibilityTester;
  }

  async execute(
    params: A11yAuditParams,
    context: MCPToolContext
  ): Promise<ToolResult<A11yAuditResult>> {
    const {
      urls,
      includeWarnings = true,
      checkContrast = true,
      checkKeyboard = true,
    } = params;

    // #1465: only http(s) pages are audited; reject the whole call before any browser work
    const badUrl = (urls ?? []).map((u) => ({ u, problem: auditUrlProblem(u) })).find((x) => x.problem);
    if (badUrl) return { success: false, error: `Invalid input: ${badUrl.problem}` };

    // #1473: resolve the standard once into the rule profile the backend runs
    let profile: AuditRuleProfile;
    try {
      profile = resolveAuditProfile(params.standard, { includeBestPractices: params.includeBestPractices === true });
    } catch (error) {
      if (isCallerInputError(error)) return { success: false, error: `Invalid input: ${toErrorMessage(error)}` };
      throw error;
    }
    const { standard, wcagLevel } = profile;

    try {
      this.emitStream(context, {
        status: 'auditing',
        message: `Auditing ${urls.length} URLs against ${standard}`,
      });

      if (this.isAborted(context)) {
        return { success: false, error: 'Operation aborted' };
      }

      // Mark as real data - this tool always uses real services
      this.markAsRealData();

      const service = await this.getService(context);
      const audits: UrlAudit[] = [];

      for (const url of urls) {
        this.emitStream(context, {
          status: 'scanning',
          message: `Scanning ${url}`,
        });

        // Use real accessibility audit service
        const auditResult = await service.audit(url, {
          wcagLevel,
          includeWarnings,
          profile,
        });

        if (!auditResult.success || auditResult.value.measured !== true) {
          // #1145: an unmeasured URL carries no findings and no verdict
          const notMeasuredReason = auditResult.success
            ? auditResult.value.notMeasuredReason ?? 'not measured'
            : auditResult.error.message;
          const scan = (auditResult.success ? auditResult.value.scan : undefined) ?? notRunEvidence('none', profile);
          audits.push({
            url,
            score: -1,
            passed: false,
            violations: [],
            warnings: [],
            needsReview: [],
            passedRules: 0,
            measured: false,
            notMeasuredReason,
            scan,
            outcome: buildAuditOutcome({ measured: false, scan, violations: [], needsReview: 0, notMeasuredReason }),
          });
          continue;
        }

        const report = auditResult.value;
        const notMeasuredWarnings: A11yWarning[] = [];

        // Optionally check contrast
        let contrastViolations: A11yViolation[] = [];
        if (checkContrast) {
          const contrastResult = await service.checkContrast(url);
          if (contrastResult.success) {
            const failingContrast = contrastResult.value.filter((c) => !c.passes);
            if (failingContrast.length > 0) {
              // #1228: a ratio the browser did not report (-1) is shown as not measured
              const ratioText = (c: { ratio: number }) => (c.ratio >= 1 ? `${c.ratio}:1` : 'not measured');
              contrastViolations = failingContrast.map((c) => ({
                id: 'color-contrast',
                impact: 'serious' as const,
                description: 'Elements must have sufficient color contrast',
                help: `Element ${c.element} has contrast ratio ${ratioText(c)} but requires ${c.requiredRatio}:1`,
                helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum',
                wcagCriteria: ['1.4.3'],
                nodes: [
                  {
                    selector: c.element,
                    html: `<${c.element.replace('.', ' class="')}>...</${c.element.split('.')[0]}>`,
                    failureSummary: `Contrast ratio ${ratioText(c)} is below required ${c.requiredRatio}:1`,
                    fixSuggestion: `Change foreground color to achieve at least ${c.requiredRatio}:1 contrast`,
                  },
                ],
              }));
            }
          } else {
            notMeasuredWarnings.push({ id: 'color-contrast-not-measured', description: contrastResult.error.message, nodes: 0 });
          }
        }

        // Optionally check keyboard navigation
        const keyboardViolations: A11yViolation[] = [];
        if (checkKeyboard) {
          const keyboardResult = await service.checkKeyboardNavigation(url);
          if (keyboardResult.success) {
            const kbReport = keyboardResult.value;
            if (kbReport.notMeasured && kbReport.notMeasured.length > 0) {
              // #1228: no keyboard finding here is not a clean result for these aspects
              notMeasuredWarnings.push({ id: 'keyboard-not-measured', description: `Keyboard check did not measure: ${kbReport.notMeasured.join('; ')}`, nodes: 0 });
            }

            // Convert keyboard issues to violations
            for (const issue of kbReport.issues) {
              keyboardViolations.push({
                id: issue.type,
                impact: issue.type === 'no-focus-indicator' ? 'serious' : 'moderate',
                description: issue.description,
                help: 'Ensure keyboard navigation is fully supported',
                helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/focus-visible',
                wcagCriteria: ['2.4.7'],
                nodes: [
                  {
                    selector: issue.selector,
                    html: `<element>${issue.selector}</element>`,
                    failureSummary: issue.description,
                    fixSuggestion: 'Add visible focus styles with :focus or :focus-visible',
                  },
                ],
              });
            }

            // Add focus trap issues
            for (const trap of kbReport.traps) {
              keyboardViolations.push({
                id: 'keyboard-trap',
                impact: 'critical' as const,
                description: trap.description,
                help: trap.escapePath || 'No escape path available',
                helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/no-keyboard-trap',
                wcagCriteria: ['2.1.2'],
                nodes: [
                  {
                    selector: trap.selector,
                    html: `<element>${trap.selector}</element>`,
                    failureSummary: trap.description,
                    fixSuggestion: trap.escapePath,
                  },
                ],
              });
            }
          } else {
            notMeasuredWarnings.push({ id: 'keyboard-not-measured', description: keyboardResult.error.message, nodes: 0 });
          }
        }

        // Convert report violations to output format
        const violations: A11yViolation[] = [
          ...report.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            description: v.description,
            help: v.help,
            helpUrl: v.helpUrl,
            wcagCriteria: v.wcagCriteria.map((c) => c.id),
            nodes: v.nodes.map((n) => ({
              selector: n.selector,
              html: n.html,
              failureSummary: n.failureSummary,
              fixSuggestion: n.fixSuggestion,
            })),
          })),
          ...contrastViolations,
          ...keyboardViolations,
        ];

        // Convert warnings (from incomplete checks)
        const warnings: A11yWarning[] = [...report.incomplete.map((i) => ({
          id: i.id,
          description: i.description,
          nodes: i.nodes.length,
        })), ...notMeasuredWarnings];

        const needsReview = report.incomplete.map((i) => ({
          id: i.id, description: i.description, reason: i.reason, nodes: i.nodes.length,
        }));
        const scan = withExtraChecks(report.scan ?? unreportedEvidence(profile), checkContrast, checkKeyboard);
        const outcome = buildAuditOutcome({ measured: true, scan, violations, needsReview: needsReview.length });

        audits.push({
          url,
          score: report.score,
          // no critical or serious violation, and some rule ran (#1473)
          passed: outcome.severityThresholdMet,
          violations,
          warnings,
          needsReview,
          passedRules: report.passes.length,
          measured: true,
          scan,
          outcome,
        });
      }

      const measuredAudits = audits.filter((a) => a.measured === true);
      const summary: A11ySummary = {
        totalUrls: audits.length,
        measuredUrls: measuredAudits.length,
        passingUrls: measuredAudits.filter((a) => a.passed).length,
        avgScore: measuredAudits.length > 0
          ? Math.round(measuredAudits.reduce((sum, a) => sum + a.score, 0) / measuredAudits.length)
          : -1,
        criticalViolations: audits.reduce(
          (sum, a) => sum + a.violations.filter((v) => v.impact === 'critical').length,
          0
        ),
        seriousViolations: audits.reduce(
          (sum, a) => sum + a.violations.filter((v) => v.impact === 'serious').length,
          0
        ),
        totalViolations: audits.reduce((sum, a) => sum + a.violations.length, 0),
      };

      const topIssues = aggregateTopIssues(audits);
      const remediationPlan = generateRemediationPlan(topIssues);

      this.emitStream(context, {
        status: 'complete',
        message: summary.avgScore < 0
          ? `Audit complete: no URL measured (0/${summary.totalUrls}); no score`
          : `Audit complete: ${summary.measuredUrls}/${summary.totalUrls} URL(s) measured, avg score ${summary.avgScore}%`,
        progress: 100,
      });

      return {
        success: true,
        data: {
          profile,
          audits,
          summary,
          topIssues,
          remediationPlan,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `Accessibility audit failed: ${toErrorMessage(error)}`,
      };
    }
  }
}

// ============================================================================
// Schemas
// ============================================================================

const VISUAL_COMPARE_SCHEMA: MCPToolSchema = {
  type: 'object',
  properties: {
    urls: {
      type: 'array',
      description: 'URLs to capture and compare',
      items: { type: 'string', description: 'URL' },
    },
    viewports: {
      type: 'array',
      description: 'Viewport configurations',
      items: {
        type: 'object',
        description: 'Viewport',
        properties: {
          width: { type: 'number', description: 'Width in pixels' },
          height: { type: 'number', description: 'Height in pixels' },
          name: { type: 'string', description: 'Viewport name' },
        },
      },
    },
    baselineDir: {
      type: 'string',
      // #1760: a logical baseline store; each value keeps its own references
      description: 'Baseline store name. A comparison only uses a baseline recorded under the same baselineDir ' +
        '(./a/ and a are the same). Baselines are kept in AQE memory; no images are written to this directory.',
      default: '.visual-baselines',
      minLength: 1,
      maxLength: MAX_BASELINE_SCOPE_LENGTH,
    },
    threshold: {
      type: 'number',
      // #1710: same scale as diffPercentage: percent of changed pixels, 0-100 (0.1 = 0.1%)
      description: 'Acceptable share of changed pixels, in percent (0-100; 0.1 means 0.1%)',
      minimum: 0,
      maximum: 100,
      default: 0.1,
    },
    fullPage: {
      type: 'boolean',
      description: 'Capture full page',
      default: true,
    },
    hideSelectors: {
      type: 'array',
      description: 'CSS selectors to hide before capture',
      items: { type: 'string', description: 'Selector' },
    },
    waitForSelector: {
      type: 'string',
      description: 'Wait for selector before capture',
    },
    launchBrowser: {
      type: 'boolean',
      description: 'Launch an agent-browser session to capture screenshots (npx may download agent-browser on first use). ' +
        'false, or AQE_VISUAL_LAUNCH_BROWSER=false, captures nothing and reports not-measured.',
      default: true,
    },
  },
  required: ['urls'],
};

const A11Y_AUDIT_SCHEMA: MCPToolSchema = {
  type: 'object',
  properties: {
    urls: {
      type: 'array',
      description: 'URLs to audit',
      items: { type: 'string', description: 'URL' },
    },
    standard: {
      type: 'string',
      description: 'Rule profile (default wcag21-aa). Each runs only its own axe-core WCAG tags; section508 runs the ' +
        'automated WCAG 2.0 A/AA subset of the 2018 baseline. Results report the effective profile and engine version; ' +
        'if the backend cannot apply it, outcome.status is profile-unavailable and outcome still counts the violations found.',
      enum: ['wcag21-aa', 'wcag21-aaa', 'wcag22-aa', 'section508'],
      default: 'wcag21-aa',
    },
    includeBestPractices: {
      type: 'boolean',
      description: 'Also run axe-core best-practice rules, which are not WCAG requirements',
      default: false,
    },
    includeWarnings: {
      type: 'boolean',
      description: 'Include warnings in results',
      default: true,
    },
    checkContrast: {
      type: 'boolean',
      description: 'Check color contrast',
      default: true,
    },
    checkKeyboard: {
      type: 'boolean',
      description: 'Check keyboard navigation',
      default: true,
    },
    rules: {
      type: 'array',
      description: 'Specific rules to check',
      items: { type: 'string', description: 'Rule ID' },
    },
  },
  required: ['urls'],
};

// ============================================================================
// Helper Functions
// ============================================================================

/** Say that the contrast and keyboard passes ran outside the rule profile (#1473). */
function withExtraChecks(scan: AuditScanEvidence, contrast: boolean, keyboard: boolean): AuditScanEvidence {
  const extra = [contrast && 'color contrast', keyboard && 'keyboard'].filter(Boolean);
  if (extra.length === 0) return scan;
  return {
    ...scan,
    limitations: [...scan.limitations,
      `Separate ${extra.join(' and ')} checks ran outside the rule profile; their findings are included in violations.`],
  };
}

/**
 * #1681/#1713: why a capture is not evidence, or null when its file holds a
 * valid PNG/JPEG image. A path that exists but holds an empty, non-image or
 * truncated file is not a screenshot either.
 */
async function screenshotNotCapturedReason(screenshotPath: string): Promise<string | null> {
  const reason = await imageEvidenceReason(screenshotPath, 'Screenshot');
  if (reason === null) return null;
  return `No screenshot image was captured (${reason}); nothing was compared and no baseline was recorded.`;
}

function generateVisualRecommendations(comparisons: VisualComparison[], summary: VisualSummary): string[] {
  const recs: string[] = [];

  // #1768: a capture that was taken but could not be recorded or compared
  // (it names its screenshot or reference) is not a capture failure.
  const captured = comparisons.filter((c) => c.status === 'not-measured'
    && (c.baselineId !== undefined || c.screenshotPath !== undefined)).length;
  const notCaptured = summary.notMeasured - captured;
  if (notCaptured > 0) {
    recs.push(`${notCaptured} comparison(s) not measured: no screenshot was captured. Capture screenshots with a browser before comparing.`);
  }
  if (captured > 0) {
    recs.push(`${captured} comparison(s) not measured although a screenshot was captured: the baseline could not be recorded or compared (see notMeasuredReason). No existing baseline was replaced.`);
  }
  if (summary.total > 0 && summary.notMeasured === summary.total) {
    return recs;
  }

  if (summary.failed > 0) {
    recs.push(`Review ${summary.failed} failed comparisons for intentional vs unintentional changes`);
  }
  if (summary.new > 0) {
    recs.push(`${summary.new} new baselines created - review and approve if correct`);
  }
  if (summary.avgDiffPercentage > 1) {
    recs.push('Consider increasing diff threshold or reviewing major changes');
  }

  return recs.length > 0 ? recs : ['All visual tests passed'];
}

function aggregateTopIssues(audits: UrlAudit[]): TopIssue[] {
  const issueMap = new Map<string, TopIssue>();

  for (const audit of audits) {
    for (const v of audit.violations) {
      const existing = issueMap.get(v.id);
      if (existing) {
        existing.occurrences++;
        if (!existing.affectedUrls.includes(audit.url)) {
          existing.affectedUrls.push(audit.url);
        }
      } else {
        issueMap.set(v.id, {
          ruleId: v.id,
          description: v.description,
          occurrences: 1,
          impact: v.impact,
          affectedUrls: [audit.url],
        });
      }
    }
  }

  return Array.from(issueMap.values()).sort((a, b) => b.occurrences - a.occurrences);
}

function generateRemediationPlan(topIssues: TopIssue[]): RemediationItem[] {
  return topIssues.map((issue, idx) => ({
    violationId: issue.ruleId,
    description: issue.description,
    fix: `Fix ${issue.ruleId} across ${issue.occurrences} occurrences`,
    effort: issue.occurrences > 10 ? 'moderate' : 'minor',
    priority: idx + 1,
  }));
}

