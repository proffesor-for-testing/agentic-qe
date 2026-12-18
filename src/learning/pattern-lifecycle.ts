/**
 * Agentic QE v3 - Pattern Lifecycle Management
 * Phase 7: Continuous Learning Loop
 *
 * Manages the full lifecycle of QE patterns including:
 * - Pattern promotion from short-term to long-term
 * - Pattern deprecation after failures
 * - Quality feedback loops
 * - Confidence decay over time
 */

import type { SqliteDatabase as DatabaseType } from '../shared/sqlite-types.js';
import { PROMOTION_THRESHOLD, type QEPattern, type QEDomain, type QEPatternType } from './qe-patterns.js';
import { AsymmetricLearningEngine, type AsymmetricLearningConfig } from './asymmetric-learning.js';
import { safeJsonParse } from '../shared/safe-json.js';
import { tierAllowsPromotion, DEFAULT_PROVENANCE_TIER } from './provenance-tier.js';
import {
  reExecutePathGate,
  pathGateFingerprint,
  pathSealedHash,
  verifyPathPromotion,
  type PathSealedInputs,
  type PathPromotionReceipt,
} from '../validation/gate-reexecute.js';
import { LoggerFactory } from '../logging/index.js';
import type { WitnessChain } from '../audit/witness-chain.js';
import type { TemporalCompressionService, CompressedVector } from '../integrations/ruvector/temporal-compression.js';
import { isTemporalCompressionEnabled } from '../integrations/ruvector/feature-flags.js';
import { writeWhenUnlockedOn } from '../shared/sqlite-write-queue.js';
import {
  OBSERVED_EXPERIENCE_SQL,
  LEGACY_HOOK_USAGE_SQL,
  isLegacyHookDerivedPattern,
  observedPromotionCounts,
  type LegacyHookUsage,
} from './hook-outcome-provenance.js';

const logger = LoggerFactory.create('pattern-lifecycle');

// ============================================================================
// Configuration
// ============================================================================

/**
 * Pattern lifecycle configuration
 */
export interface PatternLifecycleConfig {
  /** Minimum reward threshold for pattern promotion (0-1) */
  promotionRewardThreshold: number;

  /** Minimum occurrence count for pattern promotion */
  promotionMinOccurrences: number;

  /** Minimum success rate for pattern promotion (0-1) */
  promotionMinSuccessRate: number;

  /** Number of consecutive failures before deprecation */
  deprecationFailureThreshold: number;

  /** Days without use before pattern becomes stale */
  staleDaysThreshold: number;

  /** Daily confidence decay rate (0-1) */
  confidenceDecayRate: number;

  /** Minimum confidence to keep pattern active */
  minActiveConfidence: number;

  /** Maximum age in days before automatic deprecation review */
  maxAgeForActivePatterns: number;

  /** Days of activity window required for pattern promotion (default: 30) */
  promotionActivityWindowDays: number;

  /** ADR-061: Asymmetric learning config */
  asymmetricLearning: Partial<AsymmetricLearningConfig>;

  /**
   * ADR-121: allow `judge:llm`-tier evidence to promote patterns. A single LLM
   * judgment is noisy (ADR-119), so judge-tier promotion is an explicit,
   * cost-bearing opt-in. Default false — only `oracle:test-exec` promotes.
   */
  allowJudgeTierPromotion: boolean;
}

/**
 * Default lifecycle configuration
 */
export const DEFAULT_LIFECYCLE_CONFIG: PatternLifecycleConfig = {
  promotionRewardThreshold: 0.7,
  promotionMinOccurrences: PROMOTION_THRESHOLD,
  promotionMinSuccessRate: 0.7,
  deprecationFailureThreshold: 3,
  staleDaysThreshold: 30,
  confidenceDecayRate: 0.01, // 1% per day
  minActiveConfidence: 0.3,
  maxAgeForActivePatterns: 90,
  promotionActivityWindowDays: 30,
  asymmetricLearning: {},
  allowJudgeTierPromotion: false,
};

// ============================================================================
// EWC++ catastrophic-forgetting protection (#510 item 6)
// ----------------------------------------------------------------------------
// Confidence decay and stale/age deprecation were uniform: a proven,
// high-success pattern was forgotten at the same rate as noise, so an influx
// of new low-value patterns could crowd out historically valuable ones.
// Inspired by Elastic Weight Consolidation, we protect HIGH-IMPORTANCE
// patterns from being clobbered, weighted by an importance proxy.
//
// Honest framing (as in ruflo's EWC adapter): this is NOT true Fisher
// information — there are no model gradients here. Importance is a heuristic:
// success_rate gated on enough usage to trust it (and recency is already
// implied because only unused patterns decay / go stale).
//
// Protection applies ONLY to stale/age/decay forgetting. A high-importance
// pattern that STARTS failing or drops below minActiveConfidence is still
// deprecated — we blend retention, we don't permanently shield dead weight.
// ============================================================================

/** Minimum usage_count before success_rate is trusted as an importance signal. */
export const EWC_MIN_USAGE_FOR_PROTECTION = 5;

/**
 * Fraction of the base decay rate a fully-important pattern is shielded from.
 * 0.9 => a success_rate=1.0 pattern decays at 10% of the base rate.
 * Low-importance patterns (importance 0) decay EXACTLY as before (no regression).
 */
export const EWC_DECAY_PROTECTION = 0.9;

/**
 * Multiplier extending the stale window by importance.
 * effectiveStaleDays = staleDaysThreshold * (1 + importance * EWC_STALE_PROTECTION_BONUS).
 * 2 => a fully-important pattern survives 3x longer unused (e.g. 30d -> 90d)
 * before stale-deprecation; importance-0 patterns are unchanged.
 */
export const EWC_STALE_PROTECTION_BONUS = 2;

/**
 * Importance proxy in [0,1] for EWC++ forgetting protection.
 * Returns 0 (no protection) until a pattern has been used enough to trust its
 * success rate, then equals the clamped success rate.
 */
export function patternImportance(successRate: number, usageCount: number): number {
  if (usageCount < EWC_MIN_USAGE_FOR_PROTECTION) return 0;
  if (!Number.isFinite(successRate)) return 0;
  return Math.min(Math.max(successRate, 0), 1);
}

// ============================================================================
// Pattern Candidate Types
// ============================================================================

/**
 * Experience aggregation for pattern candidate identification
 */
export interface ExperienceAggregate {
  taskType: string;
  domain: QEDomain | null;
  count: number;
  avgReward: number;
  maxReward: number;
  minReward: number;
  actions: string[];
  successCount: number;
  latestAt: Date;
}

/**
 * Pattern candidate identified from experiences
 */
export interface PatternCandidate {
  name: string;
  domain: QEDomain;
  patternType: QEPatternType;
  confidence: number;
  sourceExperiences: number;
  avgReward: number;
  successRate: number;
  actions: string[];
  templateContent: string;
}

/**
 * Result of pattern promotion check
 */
export interface PromotionCheckResult {
  shouldPromote: boolean;
  meetsRewardThreshold: boolean;
  meetsOccurrenceThreshold: boolean;
  meetsSuccessRateThreshold: boolean;
  meetsActivityWindow: boolean;
  currentReward: number;
  currentOccurrences: number;
  currentSuccessRate: number;
  /** ADR-121: evidence tier of the pattern (gates promotion). */
  provenanceTier: string;
  /** ADR-121: whether the pattern's evidence tier is strong enough to promote. */
  meetsProvenanceTier: boolean;
}

/**
 * Result of deprecation check
 */
export interface DeprecationCheckResult {
  shouldDeprecate: boolean;
  reason: 'failures' | 'stale' | 'low_confidence' | 'age' | null;
  consecutiveFailures?: number;
  daysSinceLastUse?: number;
  currentConfidence?: number;
  ageInDays?: number;
}

/**
 * Pattern lifecycle statistics
 */
export interface PatternLifecycleStats {
  totalPatterns: number;
  activePatterns: number;
  deprecatedPatterns: number;
  promotedPatterns: number;
  shortTermPatterns: number;
  longTermPatterns: number;
  avgConfidence: number;
  avgSuccessRate: number;
  patternsNearDeprecation: number;
}

// ============================================================================
// Pattern Lifecycle Manager
// ============================================================================

/**
 * Pattern Lifecycle Manager
 *
 * Handles pattern promotion, deprecation, and quality tracking
 * as part of the continuous learning loop.
 */
export class PatternLifecycleManager {
  private readonly config: PatternLifecycleConfig;
  private readonly asymmetricEngine: AsymmetricLearningEngine;

  /** Optional witness chain for audit trail of lifecycle events (ADR-070) */
  private _witnessChain: WitnessChain | null = null;
  set witnessChain(wc: WitnessChain | null) { this._witnessChain = wc; }

  /** Optional temporal compression service for embedding compression (ADR-085) */
  private _compressionService: TemporalCompressionService | null = null;
  set compressionService(svc: TemporalCompressionService | null) { this._compressionService = svc; }

  constructor(
    private readonly db: DatabaseType,
    config: Partial<PatternLifecycleConfig> = {}
  ) {
    this.config = { ...DEFAULT_LIFECYCLE_CONFIG, ...config };
    this.asymmetricEngine = new AsymmetricLearningEngine(this.config.asymmetricLearning);
    ensurePatternLifecycleSchema(this.db);
  }

  // ============================================================================
  // Experience Extraction
  // ============================================================================

  /**
   * Get recent experiences from captured_experiences table.
   */
  getRecentExperiences(options: {
    minReward?: number;
    limit?: number;
    sinceDays?: number;
  } = {}): ExperienceAggregate[] {
    const minReward = options.minReward ?? this.config.promotionRewardThreshold;
    const limit = options.limit ?? 100;
    const sinceDays = options.sinceDays ?? 7;

    const tableExists = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='captured_experiences'"
    ).get();

    if (!tableExists) {
      logger.debug('captured_experiences table not found');
      return [];
    }

    const sinceDate = new Date(Date.now() - sinceDays * 86400000)
      .toISOString().replace('T', ' ').slice(0, 19);

    const aggregates = this.db.prepare(`
      SELECT
        domain as task_type,
        COUNT(*) as count,
        AVG(quality) as avg_reward,
        MAX(quality) as max_reward,
        MIN(quality) as min_reward,
        SUM(CASE WHEN quality >= ? THEN 1 ELSE 0 END) as success_count,
        GROUP_CONCAT(DISTINCT agent) as actions,
        MAX(started_at) as latest_at
      FROM captured_experiences
      -- #1606: started_at is ISO text or datetime('now') text by writer
      WHERE julianday(started_at) >= julianday(?)
        AND quality >= ?
        AND agent != 'cli-hook'
        AND ${OBSERVED_EXPERIENCE_SQL}
      GROUP BY domain
      HAVING COUNT(*) >= ?
      ORDER BY avg_reward DESC
      LIMIT ?
    `).all(
      minReward,
      sinceDate,
      minReward * 0.5,
      this.config.promotionMinOccurrences,
      limit
    ) as Array<{
      task_type: string;
      count: number;
      avg_reward: number;
      max_reward: number;
      min_reward: number;
      success_count: number;
      actions: string | null;
      latest_at: string;
    }>;

    return aggregates.map(agg => ({
      taskType: agg.task_type,
      domain: this.taskTypeToQEDomain(agg.task_type),
      count: agg.count,
      avgReward: agg.avg_reward,
      maxReward: agg.max_reward,
      minReward: agg.min_reward,
      actions: agg.actions ? agg.actions.split(',').filter(Boolean) : [],
      successCount: agg.success_count,
      latestAt: new Date(agg.latest_at),
    }));
  }

  /**
   * Map task type to QE domain
   */
  private taskTypeToQEDomain(taskType: string): QEDomain | null {
    const mapping: Record<string, QEDomain> = {
      'generate': 'test-generation',
      'test-generation': 'test-generation',
      'test': 'test-generation',
      'analyze': 'coverage-analysis',
      'coverage': 'coverage-analysis',
      'coverage-analysis': 'coverage-analysis',
      'run': 'test-execution',
      'execute': 'test-execution',
      'test-execution': 'test-execution',
      'report': 'quality-assessment',
      'quality': 'quality-assessment',
      'assessment': 'quality-assessment',
      'security': 'security-compliance',
      'sast': 'security-compliance',
      'audit': 'security-compliance',
      'defect': 'defect-intelligence',
      'predict': 'defect-intelligence',
      'bug': 'defect-intelligence',
      'requirements': 'requirements-validation',
      'validation': 'requirements-validation',
      'code': 'code-intelligence',
      'complexity': 'code-intelligence',
      'contract': 'contract-testing',
      'api': 'contract-testing',
      'visual': 'visual-accessibility',
      'a11y': 'visual-accessibility',
      'accessibility': 'visual-accessibility',
      'chaos': 'chaos-resilience',
      'resilience': 'chaos-resilience',
      'flaky': 'chaos-resilience',
      'learning': 'learning-optimization',
      'optimize': 'learning-optimization',
    };

    const lowerType = taskType.toLowerCase();
    for (const [key, domain] of Object.entries(mapping)) {
      if (lowerType.includes(key)) {
        return domain;
      }
    }
    return null;
  }

  /**
   * Map task type to pattern type
   */
  private taskTypeToPatternType(taskType: string): QEPatternType {
    const mapping: Record<string, QEPatternType> = {
      'generate': 'test-template',
      'test': 'test-template',
      'coverage': 'coverage-strategy',
      'analyze': 'coverage-strategy',
      'mock': 'mock-pattern',
      'stub': 'mock-pattern',
      'assert': 'assertion-pattern',
      'expect': 'assertion-pattern',
      'security': 'assertion-pattern',
      'contract': 'api-contract',
      'api': 'api-contract',
      'visual': 'visual-baseline',
      'screenshot': 'visual-baseline',
      'a11y': 'a11y-check',
      'accessibility': 'a11y-check',
      'perf': 'perf-benchmark',
      'load': 'perf-benchmark',
      'stress': 'perf-benchmark',
      'flaky': 'flaky-fix',
      'retry': 'flaky-fix',
      'refactor': 'refactor-safe',
      'error': 'error-handling',
      'exception': 'error-handling',
    };

    const lowerType = taskType.toLowerCase();
    for (const [key, patternType] of Object.entries(mapping)) {
      if (lowerType.includes(key)) {
        return patternType;
      }
    }
    return 'test-template';
  }

  // ============================================================================
  // Pattern Candidate Identification
  // ============================================================================

  /**
   * Find pattern candidates from experience aggregates
   */
  findPatternCandidates(experiences: ExperienceAggregate[]): PatternCandidate[] {
    const candidates: PatternCandidate[] = [];

    for (const exp of experiences) {
      // Check if meets promotion thresholds
      const meetsReward = exp.avgReward >= this.config.promotionRewardThreshold;
      const meetsOccurrences = exp.count >= this.config.promotionMinOccurrences;
      const successRate = exp.successCount / exp.count;
      const meetsSuccessRate = successRate >= this.config.promotionMinSuccessRate;

      if (meetsReward && meetsOccurrences && meetsSuccessRate) {
        const domain = exp.domain || 'code-intelligence';
        const patternType = this.taskTypeToPatternType(exp.taskType);

        // Check if pattern already exists
        const existingPattern = this.findExistingPattern(exp.taskType, domain);
        if (existingPattern) {
          // Pattern exists, will be reinforced instead
          continue;
        }

        candidates.push({
          name: `${exp.taskType}-success-pattern`,
          domain,
          patternType,
          confidence: Math.min(0.95, exp.avgReward * 0.9),
          sourceExperiences: exp.count,
          avgReward: exp.avgReward,
          successRate,
          actions: exp.actions.slice(0, 5),
          templateContent: this.generateTemplateContent(exp),
        });
      }
    }

    return candidates;
  }

  /**
   * Find existing pattern by task type and domain
   */
  private findExistingPattern(taskType: string, domain: QEDomain): QEPattern | null {
    const pattern = this.db.prepare(`
      SELECT * FROM qe_patterns
      WHERE name LIKE ? AND qe_domain = ? AND deprecated_at IS NULL
      LIMIT 1
    `).get(`%${taskType}%`, domain) as PatternRow | undefined;

    return pattern ? this.rowToPattern(pattern) : null;
  }

  /**
   * Generate template content from experience aggregate
   */
  private generateTemplateContent(exp: ExperienceAggregate): string {
    const actionSteps = exp.actions
      .map((a, i) => `${i + 1}. ${a}`)
      .join('\n');

    return `Task Type: ${exp.taskType}
Domain: ${exp.domain || 'general'}
Average Reward: ${exp.avgReward.toFixed(3)}
Success Rate: ${(exp.successCount / exp.count * 100).toFixed(1)}%

Typical Actions:
${actionSteps || 'N/A'}

Pattern extracted from ${exp.count} successful experiences.`;
  }

  // ============================================================================
  // Pattern Promotion
  // ============================================================================

  /**
   * ADR-121: read a pattern's provenance tier. Tolerant of an un-migrated DB
   * (column absent) and of a NULL/unknown value — both degrade to the
   * conservative default so the gate can never be bypassed by a missing tier.
   */
  private getProvenanceTier(patternId: string): string {
    try {
      const row = this.db.prepare(
        `SELECT provenance_tier FROM qe_patterns WHERE id = ?`
      ).get(patternId) as { provenance_tier?: string | null } | undefined;
      return row?.provenance_tier ?? DEFAULT_PROVENANCE_TIER;
    } catch {
      return DEFAULT_PROVENANCE_TIER;
    }
  }

  /**
   * Check if a pattern should be promoted
   */
  checkPromotion(patternId: string): PromotionCheckResult {
    const pattern = this.getPattern(patternId);
    if (!pattern) {
      return {
        shouldPromote: false,
        meetsRewardThreshold: false,
        meetsOccurrenceThreshold: false,
        meetsSuccessRateThreshold: false,
        meetsActivityWindow: false,
        currentReward: 0,
        currentOccurrences: 0,
        currentSuccessRate: 0,
        provenanceTier: DEFAULT_PROVENANCE_TIER,
        meetsProvenanceTier: false,
      };
    }

    const avgReward = pattern.qualityScore;
    const meetsReward = avgReward >= this.config.promotionRewardThreshold;
    // #1501: only observed uses count. Uses the task-bridge fan-out wrote
    // from the hooks' constant success are left out, and a pattern
    // consolidated from legacy hook experiences has no observed uses at all.
    const observed = observedPromotionCounts({
      ...pattern,
      legacyHookUsage: this.getLegacyHookUsage(patternId),
    });
    const meetsOccurrences = !isLegacyHookDerivedPattern(pattern)
      && observed.usageCount >= this.config.promotionMinOccurrences;
    const meetsSuccessRate = observed.successRate >= this.config.promotionMinSuccessRate;

    // ADR-121: evidence-tier gate. Only oracle:test-exec (or judge:llm under an
    // explicit budget flag) may promote; proxy:structural is never auto-promoted.
    // Read the tier directly — the column is additive and may be absent on an
    // un-migrated DB, in which case it defaults to the conservative tier.
    const provenanceTier = this.getProvenanceTier(patternId);
    const meetsProvenanceTier = tierAllowsPromotion(provenanceTier, {
      allowJudgeTier: this.config.allowJudgeTierPromotion,
    });

    // Temporal window: require activity within configured window to prevent
    // promoting stale patterns that haven't been validated recently
    const PROMOTION_ACTIVITY_WINDOW_MS = this.config.promotionActivityWindowDays * 24 * 60 * 60 * 1000;
    const lastActivity = pattern.lastUsedAt?.getTime() ?? pattern.createdAt.getTime();
    const meetsActivityWindow = (Date.now() - lastActivity) < PROMOTION_ACTIVITY_WINDOW_MS;

    return {
      shouldPromote: pattern.tier === 'short-term' && meetsProvenanceTier && meetsReward && meetsOccurrences && meetsSuccessRate && meetsActivityWindow,
      meetsRewardThreshold: meetsReward,
      meetsOccurrenceThreshold: meetsOccurrences,
      meetsSuccessRateThreshold: meetsSuccessRate,
      meetsActivityWindow,
      provenanceTier,
      meetsProvenanceTier,
      currentReward: avgReward,
      currentOccurrences: observed.usageCount,
      currentSuccessRate: observed.successRate,
    };
  }

  /** Legacy hook fan-out uses of a pattern (#1501); none when unreadable. */
  private getLegacyHookUsage(patternId: string): LegacyHookUsage | undefined {
    try {
      const row = this.db.prepare(`
        SELECT COUNT(*) AS uses, COALESCE(SUM(success), 0) AS successes
        FROM qe_pattern_usage
        WHERE pattern_id = ? AND ${LEGACY_HOOK_USAGE_SQL}
      `).get(patternId) as { uses: number; successes: number } | undefined;
      return row && row.uses > 0 ? row : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Promote pattern to long-term tier
   */
  promotePattern(patternId: string): boolean {
    if (!this.promotionVerified(patternId)) return false;
    this.writePromotion(patternId);
    console.log(`[PatternLifecycle] Promoted pattern ${patternId} to long-term`);
    return true;
  }

  /** Whether `patternId` passes the advisory check and the frozen promote rule. */
  private promotionVerified(patternId: string): boolean {
    const check = this.checkPromotion(patternId);
    if (!check.shouldPromote) {
      return false;
    }

    // ADR-120: re-execute the frozen `pattern-promote/v1` rule on the sealed
    // check result before writing. `checkPromotion` is advisory; the frozen
    // rule is authoritative. A forged/stale promote (proxy-tier or sub-threshold
    // inputs logged as `promote`) fails `verifyPathPromotion` and the UPDATE is
    // skipped — the same defense the flywheel accept path gets (ADR-120 §5).
    const sealed: PathSealedInputs = {
      provenanceTier: check.provenanceTier,
      allowJudgeTier: this.config.allowJudgeTierPromotion,
      reward: check.currentReward,
      rewardThreshold: this.config.promotionRewardThreshold,
      occurrences: check.currentOccurrences,
      occurrenceThreshold: this.config.promotionMinOccurrences,
      successRate: check.currentSuccessRate,
      successRateThreshold: this.config.promotionMinSuccessRate,
      withinActivityWindow: check.meetsActivityWindow,
    };
    const rerun = reExecutePathGate('pattern-promote/v1', sealed);
    const receipt: PathPromotionReceipt = {
      ruleVersion: 'pattern-promote/v1',
      ruleFingerprint: pathGateFingerprint('pattern-promote/v1'),
      sealedHash: pathSealedHash(sealed),
      sealed,
      recordedVerdict: rerun.promote ? 'promote' : 'reject',
    };
    const verdict = verifyPathPromotion(receipt);
    if (!verdict.valid || !rerun.promote) {
      // The advisory verdict is not reproducible under the frozen rule — refuse.
      console.warn(
        `[PatternLifecycle] Refusing to promote ${patternId}: ${rerun.reason} (${verdict.reason})`
      );
      return false;
    }
    return true;
  }

  private writePromotion(patternId: string): void {
    this.db.prepare(`
      UPDATE qe_patterns
      SET tier = 'long-term',
          promotion_date = datetime('now'),
          confidence = MIN(1.0, confidence + 0.1),
          updated_at = datetime('now')
      WHERE id = ?
    `).run(patternId);
  }

  /**
   * Promote all eligible patterns
   */
  promoteEligiblePatterns(): { promoted: number; checked: number } {
    const shortTermPatterns = this.selectShortTermPatternIds();

    let promoted = 0;
    for (const { id } of shortTermPatterns) {
      if (this.promotePattern(id)) {
        promoted++;
      }
    }

    return { promoted, checked: shortTermPatterns.length };
  }

  /**
   * promoteEligiblePatterns for the MCP server's background workers (#1283):
   * each promotion is queued on the shared connection, so a locked memory.db
   * does not freeze the event loop. Same selection, rule and result.
   */
  async promoteEligiblePatternsWhenUnlocked(): Promise<{ promoted: number; checked: number }> {
    const shortTermPatterns = this.selectShortTermPatternIds();

    let promoted = 0;
    for (const { id } of shortTermPatterns) {
      if (!this.promotionVerified(id)) continue;
      await writeWhenUnlockedOn(this.db, () => this.writePromotion(id));
      console.log(`[PatternLifecycle] Promoted pattern ${id} to long-term`);
      promoted++;
    }

    return { promoted, checked: shortTermPatterns.length };
  }

  private selectShortTermPatternIds(): Array<{ id: string }> {
    return this.db.prepare(`
      SELECT id FROM qe_patterns
      WHERE tier = 'short-term' AND deprecated_at IS NULL
    `).all() as Array<{ id: string }>;
  }

  /**
   * Run a promotion sweep — convenience alias for pre-compaction hook.
   * Iterates short-term patterns, checks promotion criteria, promotes eligible ones.
   */
  runPromotionSweep(): { promoted: number; checked: number } {
    return this.promoteEligiblePatterns();
  }

  // ============================================================================
  // Pattern Deprecation
  // ============================================================================

  /**
   * Check if a pattern should be deprecated
   */
  checkDeprecation(patternId: string): DeprecationCheckResult {
    const pattern = this.getPattern(patternId);
    if (!pattern) {
      return { shouldDeprecate: false, reason: null };
    }

    // Already deprecated
    if ((pattern as PatternWithDeprecation).deprecated_at) {
      return { shouldDeprecate: false, reason: null };
    }

    // Check consecutive failures
    const consecutiveFailures = (pattern as PatternWithDeprecation).consecutive_failures || 0;
    if (consecutiveFailures >= this.config.deprecationFailureThreshold) {
      return {
        shouldDeprecate: true,
        reason: 'failures',
        consecutiveFailures,
      };
    }

    // Check staleness (EWC++ #510 item 6: high-importance patterns get a
    // longer grace period before stale-deprecation, so a proven pattern that
    // simply went unused isn't forgotten like noise. importance=0 => unchanged.)
    const lastUsedTime = pattern.lastUsedAt instanceof Date
      ? pattern.lastUsedAt.getTime()
      : new Date(pattern.lastUsedAt).getTime();
    const daysSinceLastUse = (Date.now() - lastUsedTime) / (1000 * 60 * 60 * 24);
    const importance = patternImportance(pattern.successRate, pattern.usageCount);
    const effectiveStaleDays =
      this.config.staleDaysThreshold * (1 + importance * EWC_STALE_PROTECTION_BONUS);
    if (daysSinceLastUse >= effectiveStaleDays) {
      return {
        shouldDeprecate: true,
        reason: 'stale',
        daysSinceLastUse,
      };
    }

    // Check low confidence
    if (pattern.confidence < this.config.minActiveConfidence) {
      return {
        shouldDeprecate: true,
        reason: 'low_confidence',
        currentConfidence: pattern.confidence,
      };
    }

    // Check age
    const createdTime = pattern.createdAt instanceof Date
      ? pattern.createdAt.getTime()
      : new Date(pattern.createdAt).getTime();
    const ageInDays = (Date.now() - createdTime) / (1000 * 60 * 60 * 24);
    if (ageInDays >= this.config.maxAgeForActivePatterns && pattern.usageCount < 5) {
      return {
        shouldDeprecate: true,
        reason: 'age',
        ageInDays,
      };
    }

    return { shouldDeprecate: false, reason: null };
  }

  /**
   * Deprecate a pattern (soft delete)
   */
  deprecatePattern(patternId: string, reason?: string): boolean {
    const check = this.checkDeprecation(patternId);
    if (!check.shouldDeprecate && !reason) {
      return false;
    }

    const actualReason = reason || check.reason || 'manual';
    this.writeDeprecation(patternId, actualReason);
    console.log(`[PatternLifecycle] Deprecated pattern ${patternId}: ${actualReason}`);
    return true;
  }

  /** Soft-delete a pattern and record why, in one unit so a queued retry repeats both. */
  private writeDeprecation(patternId: string, actualReason: string): void {
    // Move to deprecated state (soft delete)
    this.db.prepare(`
      UPDATE qe_patterns
      SET deprecated_at = datetime('now'),
          updated_at = datetime('now')
      WHERE id = ?
    `).run(patternId);

    // Store deprecation reason in metadata
    const pattern = this.getPattern(patternId);
    if (pattern) {
      const metadata = {
        deprecation_reason: actualReason,
        deprecated_at: new Date().toISOString(),
        final_confidence: pattern.confidence,
        final_success_rate: pattern.successRate,
        total_usage: pattern.usageCount,
      };

      this.db.prepare(`
        UPDATE qe_patterns
        SET context_json = json_patch(COALESCE(context_json, '{}'), ?)
        WHERE id = ?
      `).run(JSON.stringify({ deprecation_metadata: metadata }), patternId);
    }
  }

  /**
   * Deprecate all patterns that meet deprecation criteria
   */
  deprecateStalePatterns(): { deprecated: number; checked: number } {
    const activePatterns = this.selectActivePatternIds();

    let deprecated = 0;
    for (const { id } of activePatterns) {
      const check = this.checkDeprecation(id);
      if (check.shouldDeprecate) {
        this.deprecatePattern(id, check.reason || undefined);
        deprecated++;
      }
    }

    return { deprecated, checked: activePatterns.length };
  }

  /**
   * deprecateStalePatterns for the MCP server's background workers (#1283):
   * each deprecation is queued on the shared connection. Same criteria and result.
   */
  async deprecateStalePatternsWhenUnlocked(): Promise<{ deprecated: number; checked: number }> {
    const activePatterns = this.selectActivePatternIds();

    let deprecated = 0;
    for (const { id } of activePatterns) {
      const check = this.checkDeprecation(id);
      if (check.shouldDeprecate) {
        const actualReason = check.reason || 'manual';
        await writeWhenUnlockedOn(this.db, () => this.writeDeprecation(id, actualReason));
        console.log(`[PatternLifecycle] Deprecated pattern ${id}: ${actualReason}`);
        deprecated++;
      }
    }

    return { deprecated, checked: activePatterns.length };
  }

  private selectActivePatternIds(): Array<{ id: string }> {
    return this.db.prepare(`
      SELECT id FROM qe_patterns
      WHERE deprecated_at IS NULL
    `).all() as Array<{ id: string }>;
  }

  // ============================================================================
  // Confidence Decay
  // ============================================================================

  /**
   * Apply confidence decay to patterns that haven't been used recently
   */
  applyConfidenceDecay(daysSinceLastRun: number = 1): { updated: number; decayed: number } {
    return this.writeConfidenceDecay(daysSinceLastRun, Date.now());
  }

  /**
   * applyConfidenceDecay for the MCP server's background workers (#1283): the
   * decay UPDATE is queued on the shared connection. Same cutoff and result.
   */
  async applyConfidenceDecayWhenUnlocked(daysSinceLastRun: number = 1): Promise<{ updated: number; decayed: number }> {
    const now = Date.now();
    return writeWhenUnlockedOn(this.db, () => this.writeConfidenceDecay(daysSinceLastRun, now));
  }

  private writeConfidenceDecay(daysSinceLastRun: number, now: number): { updated: number; decayed: number } {
    // EWC++ (#510 item 6): per-row importance-weighted decay. The base decay
    // amount is shielded by `EWC_DECAY_PROTECTION * importance`, where
    // importance = success_rate (clamped) once usage_count >= the trust
    // threshold, else 0. A pattern with importance 0 decays EXACTLY as before
    // (1 - baseDecayAmount); a fully-proven pattern decays up to 10x slower,
    // so it isn't forgotten as fast as new low-value patterns.
    const baseDecayAmount = this.config.confidenceDecayRate * daysSinceLastRun;

    // Get patterns that haven't been used in the decay period
    const cutoffTime = now - (daysSinceLastRun * 24 * 60 * 60 * 1000);

    const result = this.db.prepare(`
      UPDATE qe_patterns
      SET confidence = MAX(?, confidence * (1 - ? * (1 - ? *
            (CASE WHEN usage_count >= ?
                  THEN MIN(MAX(COALESCE(success_rate, 0.0), 0.0), 1.0)
                  ELSE 0.0 END)))),
          updated_at = datetime('now')
      WHERE deprecated_at IS NULL
        AND datetime(COALESCE(last_used_at, created_at)) < datetime(?, 'unixepoch')
    `).run(
      this.config.minActiveConfidence,
      baseDecayAmount,
      EWC_DECAY_PROTECTION,
      EWC_MIN_USAGE_FOR_PROTECTION,
      cutoffTime / 1000
    );

    return {
      updated: result.changes,
      decayed: result.changes,
    };
  }

  // ============================================================================
  // Pattern Usage Feedback
  // ============================================================================

  /**
   * Record pattern usage success/failure
   */
  recordUsage(patternId: string, success: boolean): void {
    if (success) {
      // Reset consecutive failures on success
      this.db.prepare(`
        UPDATE qe_patterns
        SET usage_count = usage_count + 1,
            successful_uses = successful_uses + 1,
            consecutive_failures = 0,
            confidence = MIN(1.0, confidence + 0.02),
            success_rate = CAST(successful_uses + 1 AS REAL) / CAST(usage_count + 1 AS REAL),
            last_used_at = datetime('now'),
            updated_at = datetime('now')
        WHERE id = ?
      `).run(patternId);
    } else {
      // Increment consecutive failures
      this.db.prepare(`
        UPDATE qe_patterns
        SET usage_count = usage_count + 1,
            consecutive_failures = consecutive_failures + 1,
            confidence = MAX(0.1, confidence - 0.05),
            success_rate = CAST(successful_uses AS REAL) / CAST(usage_count + 1 AS REAL),
            last_used_at = datetime('now'),
            updated_at = datetime('now')
        WHERE id = ?
      `).run(patternId);
    }

    // Recalculate quality score
    this.db.prepare(`
      UPDATE qe_patterns
      SET quality_score = confidence * 0.3 + (MIN(usage_count, 100) / 100.0) * 0.2 + success_rate * 0.5
      WHERE id = ?
    `).run(patternId);
  }

  // ============================================================================
  // ADR-061: Asymmetric Learning — Quarantine & Rehabilitation
  // ============================================================================

  /**
   * Record pattern outcome with asymmetric learning (ADR-061)
   * A single failure costs 10x more confidence than a success gains.
   */
  recordAsymmetricOutcome(patternId: string, success: boolean, domain?: string): void {
    const pattern = this.getPattern(patternId);
    if (!pattern) return;

    const currentConfidence = pattern.confidence;
    const newConfidence = this.asymmetricEngine.computeConfidenceUpdate(
      currentConfidence,
      success ? 'success' : 'failure',
      domain
    );

    // Update confidence with asymmetric rate
    this.db.prepare(`
      UPDATE qe_patterns
      SET confidence = ?,
          usage_count = usage_count + 1,
          successful_uses = CASE WHEN ? THEN successful_uses + 1 ELSE successful_uses END,
          consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures + 1 END,
          success_rate = CAST(CASE WHEN ? THEN successful_uses + 1 ELSE successful_uses END AS REAL) / CAST(usage_count + 1 AS REAL),
          last_used_at = datetime('now'),
          updated_at = datetime('now')
      WHERE id = ?
    `).run(newConfidence, success ? 1 : 0, success ? 1 : 0, success ? 1 : 0, patternId);

    // Check if pattern should be quarantined
    const decision = this.asymmetricEngine.shouldQuarantine(newConfidence, domain);
    if (decision.shouldQuarantine) {
      this.quarantinePattern(patternId);
    }
  }

  /**
   * Quarantine a pattern — removes it from active use (ADR-061)
   */
  quarantinePattern(patternId: string): boolean {
    const result = this.db.prepare(`
      UPDATE qe_patterns
      SET deprecated_at = datetime('now'),
          updated_at = datetime('now')
      WHERE id = ? AND deprecated_at IS NULL
    `).run(patternId);

    if (result.changes > 0) {
      console.log(`[PatternLifecycle] Quarantined pattern ${patternId} (asymmetric confidence drop)`);
      // Queued (#1283) so a locked memory.db does not freeze the event loop.
      this._witnessChain?.appendWhenUnlocked('PATTERN_QUARANTINE', {
        patternId,
      }, 'pattern-lifecycle').catch(() => { /* best-effort witness */ });
      return true;
    }
    return false;
  }

  /**
   * Check if a quarantined pattern can be rehabilitated (ADR-061)
   * Requires 10 consecutive successes (configurable) from similar patterns
   */
  checkRehabilitation(patternId: string, consecutiveSuccesses: number): boolean {
    const result = this.asymmetricEngine.checkRehabilitation(consecutiveSuccesses);
    return result.canRehabilitate;
  }

  /**
   * Rehabilitate a quarantined pattern — return it to active use (ADR-061)
   */
  rehabilitatePattern(patternId: string): boolean {
    const result = this.db.prepare(`
      UPDATE qe_patterns
      SET deprecated_at = NULL,
          consecutive_failures = 0,
          confidence = 0.5,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(patternId);

    if (result.changes > 0) {
      console.log(`[PatternLifecycle] Rehabilitated pattern ${patternId} (10+ consecutive successes)`);
      return true;
    }
    return false;
  }

  /**
   * Get the asymmetric learning engine for external use (ADR-061)
   */
  getAsymmetricEngine(): AsymmetricLearningEngine {
    return this.asymmetricEngine;
  }

  // ============================================================================
  // ADR-085: Temporal Tensor Compression
  // ============================================================================

  /**
   * Compress a pattern's embedding based on its access recency (ADR-085).
   *
   * Only operates when the temporal compression feature flag is enabled
   * and a compression service has been injected. Returns null when
   * compression is not active, allowing callers to fall back gracefully.
   */
  compressPatternEmbedding(patternId: string): CompressedVector | null {
    if (!isTemporalCompressionEnabled() || !this._compressionService) {
      return null;
    }

    const pattern = this.getPattern(patternId);
    if (!pattern || !pattern.embedding || pattern.embedding.length === 0) {
      return null;
    }

    const lastAccess = pattern.lastUsedAt ?? pattern.createdAt;
    const tier = this._compressionService.classifyTier(lastAccess);
    const vector = new Float32Array(pattern.embedding);
    const compressed = this._compressionService.compress(vector, tier);

    logger.debug('Compressed pattern embedding', {
      patternId,
      tier,
      ratio: (compressed.originalByteSize / compressed.compressedByteSize).toFixed(1),
    });

    return compressed;
  }

  /**
   * Decompress a compressed embedding back to Float32Array (ADR-085).
   *
   * Returns null when the compression service is not available.
   * Consumers receive a standard Float32Array transparently.
   */
  decompressPatternEmbedding(compressed: CompressedVector): Float32Array | null {
    if (!this._compressionService) {
      return null;
    }
    return this._compressionService.decompress(compressed);
  }

  /**
   * Sweep all active patterns and compress their embeddings (ADR-085).
   *
   * Intended to be called periodically (e.g., during maintenance windows)
   * to apply tier-appropriate compression to pattern embeddings. Only
   * operates when the feature flag is on and a compression service is set.
   *
   * @returns Count of patterns compressed, or 0 if compression is disabled.
   */
  compressAllPatternEmbeddings(): number {
    if (!isTemporalCompressionEnabled() || !this._compressionService) {
      return 0;
    }

    const patterns = this.db.prepare(`
      SELECT id FROM qe_patterns
      WHERE deprecated_at IS NULL
    `).all() as Array<{ id: string }>;

    let compressed = 0;
    for (const { id } of patterns) {
      const result = this.compressPatternEmbedding(id);
      if (result) compressed++;
    }

    logger.info('Bulk pattern embedding compression complete', {
      total: patterns.length,
      compressed,
    });

    return compressed;
  }

  // ============================================================================
  // Statistics
  // ============================================================================

  /**
   * Get pattern lifecycle statistics
   */
  getStats(): PatternLifecycleStats {
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN deprecated_at IS NULL THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN deprecated_at IS NOT NULL THEN 1 ELSE 0 END) as deprecated,
        SUM(CASE WHEN tier = 'long-term' AND deprecated_at IS NULL THEN 1 ELSE 0 END) as promoted,
        SUM(CASE WHEN tier = 'short-term' AND deprecated_at IS NULL THEN 1 ELSE 0 END) as short_term,
        SUM(CASE WHEN tier = 'long-term' THEN 1 ELSE 0 END) as long_term,
        AVG(CASE WHEN deprecated_at IS NULL THEN confidence ELSE NULL END) as avg_confidence,
        AVG(CASE WHEN deprecated_at IS NULL THEN success_rate ELSE NULL END) as avg_success_rate
      FROM qe_patterns
    `).get() as {
      total: number;
      active: number;
      deprecated: number;
      promoted: number;
      short_term: number;
      long_term: number;
      avg_confidence: number | null;
      avg_success_rate: number | null;
    };

    // Count patterns near deprecation threshold
    const nearDeprecation = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM qe_patterns
      WHERE deprecated_at IS NULL
        AND (
          consecutive_failures >= ?
          OR confidence < ?
          OR (julianday('now') - julianday(COALESCE(last_used_at, created_at))) >= ?
        )
    `).get(
      this.config.deprecationFailureThreshold - 1,
      this.config.minActiveConfidence + 0.1,
      this.config.staleDaysThreshold - 7
    ) as { count: number };

    return {
      totalPatterns: stats.total || 0,
      activePatterns: stats.active || 0,
      deprecatedPatterns: stats.deprecated || 0,
      promotedPatterns: stats.promoted || 0,
      shortTermPatterns: stats.short_term || 0,
      longTermPatterns: stats.long_term || 0,
      avgConfidence: stats.avg_confidence || 0,
      avgSuccessRate: stats.avg_success_rate || 0,
      patternsNearDeprecation: nearDeprecation.count || 0,
    };
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Get a pattern by ID
   */
  private getPattern(id: string): QEPattern | null {
    const row = this.db.prepare(`
      SELECT * FROM qe_patterns WHERE id = ?
    `).get(id) as PatternRow | undefined;

    return row ? this.rowToPattern(row) : null;
  }

  /**
   * Convert database row to QEPattern
   */
  private rowToPattern(row: PatternRow): QEPattern {
    const pattern: PatternWithDeprecation = {
      id: row.id,
      patternType: row.pattern_type as QEPatternType,
      qeDomain: row.qe_domain as QEDomain,
      domain: row.domain as import('../shared/types/index.js').DomainName,
      name: row.name,
      description: row.description || '',
      confidence: row.confidence,
      usageCount: row.usage_count,
      successRate: row.success_rate,
      qualityScore: row.quality_score,
      tier: row.tier as 'short-term' | 'long-term',
      template: safeJsonParse(row.template_json || '{}'),
      context: safeJsonParse(row.context_json || '{}'),
      createdAt: new Date(row.created_at),
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : new Date(row.created_at),
      successfulUses: row.successful_uses,
      reusable: row.reusable === 1,
      reuseCount: row.reuse_count || 0,
      averageTokenSavings: row.average_token_savings || 0,
      // Surface deprecation/failure columns so checkDeprecation() can read them
      // (these live on qe_patterns via ensureSchema ALTERs but aren't part of
      // the base QEPattern shape — see PatternWithDeprecation).
      deprecated_at: row.deprecated_at ?? null,
      consecutive_failures: row.consecutive_failures ?? 0,
    };
    return pattern;
  }
}

// ============================================================================
// Types
// ============================================================================

interface PatternRow {
  id: string;
  pattern_type: string;
  qe_domain: string;
  domain: string;
  name: string;
  description: string | null;
  confidence: number;
  usage_count: number;
  success_rate: number;
  quality_score: number;
  tier: string;
  template_json: string | null;
  context_json: string | null;
  created_at: string;
  last_used_at: string | null;
  successful_uses: number;
  reusable: number;
  reuse_count: number;
  average_token_savings: number;
  deprecated_at: string | null;
  consecutive_failures: number;
}

interface PatternWithDeprecation extends QEPattern {
  deprecated_at?: string | null;
  consecutive_failures?: number;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Add the lifecycle columns to qe_patterns if they are missing. Only writes
 * (ALTER TABLE) on a database that predates them.
 */
function ensurePatternLifecycleSchema(db: DatabaseType): void {
  // Add deprecated_at column if not exists
  try {
    db.prepare(`
      SELECT deprecated_at FROM qe_patterns LIMIT 1
    `).get();
  } catch (e) {
    // Column doesn't exist, add it
    logger.debug('Adding missing deprecated_at column', { error: e instanceof Error ? e.message : String(e) });
    db.exec(`
      ALTER TABLE qe_patterns ADD COLUMN deprecated_at TEXT DEFAULT NULL
    `);
    console.log('[PatternLifecycle] Added deprecated_at column to qe_patterns');
  }

  // Add consecutive_failures column if not exists
  try {
    db.prepare(`
      SELECT consecutive_failures FROM qe_patterns LIMIT 1
    `).get();
  } catch (e) {
    logger.debug('Adding missing consecutive_failures column', { error: e instanceof Error ? e.message : String(e) });
    db.exec(`
      ALTER TABLE qe_patterns ADD COLUMN consecutive_failures INTEGER DEFAULT 0
    `);
    console.log('[PatternLifecycle] Added consecutive_failures column to qe_patterns');
  }

  // Add promotion_date column if not exists
  try {
    db.prepare(`
      SELECT promotion_date FROM qe_patterns LIMIT 1
    `).get();
  } catch (e) {
    logger.debug('Adding missing promotion_date column', { error: e instanceof Error ? e.message : String(e) });
    db.exec(`
      ALTER TABLE qe_patterns ADD COLUMN promotion_date TEXT DEFAULT NULL
    `);
    console.log('[PatternLifecycle] Added promotion_date column to qe_patterns');
  }

  // ADR-121: provenance_tier — additive, conservative-default migration.
  // The DEFAULT backfills every existing row as 'proxy:structural', which can
  // never over-credit legacy history. Rows re-derived from execution evidence
  // are re-tiered upward through the normal write path (never up-tiered here).
  // Distinct from the lifecycle `tier` (short-term/long-term) column.
  try {
    db.prepare(`
      SELECT provenance_tier FROM qe_patterns LIMIT 1
    `).get();
  } catch (e) {
    logger.debug('Adding missing provenance_tier column', { error: e instanceof Error ? e.message : String(e) });
    db.exec(`
      ALTER TABLE qe_patterns ADD COLUMN provenance_tier TEXT DEFAULT '${DEFAULT_PROVENANCE_TIER}'
    `);
    console.log(`[PatternLifecycle] Added provenance_tier column to qe_patterns (backfilled '${DEFAULT_PROVENANCE_TIER}')`);
  }
}

/**
 * Create a pattern lifecycle manager for the MCP server's background workers
 * (#1283). A database that predates the lifecycle columns gets its ALTER
 * TABLEs through the shared connection's write queue first, so a locked
 * memory.db does not freeze the event loop on the worker's first tick.
 */
export async function createPatternLifecycleManagerWhenUnlocked(
  db: DatabaseType,
  config?: Partial<PatternLifecycleConfig>
): Promise<PatternLifecycleManager> {
  await writeWhenUnlockedOn(db, () => ensurePatternLifecycleSchema(db));
  return new PatternLifecycleManager(db, config);
}

/**
 * Create a pattern lifecycle manager
 */
export function createPatternLifecycleManager(
  db: DatabaseType,
  config?: Partial<PatternLifecycleConfig>
): PatternLifecycleManager {
  return new PatternLifecycleManager(db, config);
}
