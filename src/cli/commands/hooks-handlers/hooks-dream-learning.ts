/**
 * Agentic QE v3 - Hooks Dream Scheduler & Learning Persistence
 *
 * Dream cycle scheduling, experience recording, and experience-to-pattern
 * consolidation. Extracted from hooks-shared.ts to keep files under 500 lines.
 */

import { randomUUID } from 'crypto';
import chalk from 'chalk';
import type { MemoryBackend } from '../../../kernel/interfaces.js';
import {
  recordPatternUsage,
  recordPatternUsageBatch,
} from '../../../learning/pattern-usage-recorder.js';
import { OBSERVED_HOOK_OUTCOME_TAG } from '../../../routing/routing-outcomes-migration.js';
import {
  HOOK_OBSERVED_OUTCOME_BASIS,
  LEGACY_HOOK_PATTERN_SQL,
  LEGACY_HOOK_USAGE_SQL,
  OBSERVED_EXPERIENCE_SQL,
  OBSERVED_HOOK_TASK_SOURCE,
  OBSERVED_PATTERN_NAME_SUFFIX,
} from '../../../learning/hook-outcome-provenance.js';

// ============================================================================
// Dream Scheduler State (persisted in kv_store between hook invocations)
// ============================================================================

export const DREAM_STATE_KEY = 'dream-scheduler:hook-state';
export const DREAM_INTERVAL_MS = 3600000; // 1 hour between auto-dreams
export const DREAM_EXPERIENCE_THRESHOLD = 20; // experiences before triggering
export const DREAM_MIN_GAP_MS = 300000; // 5 minutes minimum between dreams

export interface DreamHookState {
  lastDreamTime: string | null;
  experienceCount: number;
  sessionStartTime: string;
  totalDreamsThisSession: number;
}

type EmbeddingWritableDatabase = {
  prepare(sql: string): { run(...params: unknown[]): unknown };
};

/** Persist the vector before a short-lived hook process is allowed to exit. */
async function persistCapturedExperienceEmbedding(
  db: EmbeddingWritableDatabase,
  id: string,
  text: string,
): Promise<void> {
  try {
    const { computeRealEmbedding, getActiveEmbeddingSpaceIdentity } = await import('../../../learning/real-embeddings.js');
    const { recordExperienceEmbeddingSpace } = await import('../../../learning/embedding-space.js');
    const { writeWhenUnlockedOn } = await import('../../../kernel/unified-memory.js');
    const embedding = await computeRealEmbedding(text.slice(0, 512));
    // #1274: queued behind other writes on the shared connection.
    await writeWhenUnlockedOn(db as unknown as Parameters<typeof writeWhenUnlockedOn>[0], () => {
      db.prepare(
        'UPDATE captured_experiences SET embedding = ?, embedding_dimension = ? WHERE id = ?'
      ).run(Buffer.from(new Float32Array(embedding).buffer), embedding.length, id);
      // #1217 (ADR-097): store the vector's embedding space with it.
      recordExperienceEmbeddingSpace(db, id, getActiveEmbeddingSpaceIdentity()?.spaceId);
    });
  } catch (error) {
    // Capture remains fail-soft, but the failure is observable for diagnostics.
    console.error(
      chalk.dim(
        `[hooks] embedding persistence: ${error instanceof Error ? error.message : 'unknown'}`
      )
    );
  }
}

/**
 * Check if a dream cycle should be triggered and run it if so.
 * Called from post-task hook after recording each experience.
 *
 * Trigger conditions (any of):
 * 1. Time-based: >1hr since last dream
 * 2. Experience-based: >20 experiences since last dream
 *
 * Guard: minimum 5 minutes between dreams
 */
/**
 * #1581: whether automatic dreams (and the hook-side insight apply) may run.
 * Loaded on demand: dream-policy only reads the environment.
 */
async function automaticDreamingEnabled(): Promise<boolean> {
  const { isAutomaticDreamingEnabled } = await import('../../../learning/dream/dream-policy.js');
  return isAutomaticDreamingEnabled();
}

export async function checkAndTriggerDream(memoryBackend: MemoryBackend): Promise<{
  triggered: boolean;
  reason?: string;
  insightsGenerated?: number;
  /** Number of insights that were applied to qe_patterns (#456). */
  insightsApplied?: number;
}> {
  try {
    // #1581: AQE_DREAM_SCHEDULER_ENABLED=false / AQE_DREAM_EXECUTION=disabled.
    if (!(await automaticDreamingEnabled())) {
      return { triggered: false, reason: 'disabled-by-policy' };
    }

    // Load persisted dream state
    const dreamState = await memoryBackend.get<DreamHookState>(DREAM_STATE_KEY);
    if (!dreamState) {
      return { triggered: false, reason: 'no-state' };
    }

    const now = Date.now();
    const lastDreamTime = dreamState.lastDreamTime ? new Date(dreamState.lastDreamTime).getTime() : 0;
    const timeSinceLastDream = now - lastDreamTime;

    // Guard: minimum gap
    if (timeSinceLastDream < DREAM_MIN_GAP_MS) {
      return { triggered: false, reason: 'too-soon' };
    }

    // Check triggers
    const timeTriggered = timeSinceLastDream >= DREAM_INTERVAL_MS;
    const experienceTriggered = dreamState.experienceCount >= DREAM_EXPERIENCE_THRESHOLD;

    if (!timeTriggered && !experienceTriggered) {
      return { triggered: false, reason: 'conditions-not-met' };
    }

    const reason = timeTriggered ? 'time-interval' : 'experience-threshold';
    console.log(chalk.dim(`[hooks] Dream trigger: ${reason} (${dreamState.experienceCount} experiences, ${Math.round(timeSinceLastDream / 60000)}min since last dream)`));

    // Issue #461: concurrent hook subprocesses all see the same stale
    // dreamState.lastDreamTime, race past the time/experience triggers, and
    // start ~10s dream cycles in parallel. They then all hit the WAL writer
    // at roughly the same time and 35% of cycles fail with
    // `database is locked` (duration_ms ≈ 10050ms — the full cycle ran, only
    // the write-back failed). `busy_timeout` doesn't help: it serializes
    // sequential contention, not simultaneous writers.
    //
    // Peek at dream_cycles before we open the engine — if another process
    // has started a cycle in the last 60s, bail out with reason='already-
    // running'. Fail-open: any error in the guard lets the dream proceed,
    // so this can never make things worse than they were before.
    try {
      const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
      const um = getUnifiedMemory();
      if (um.isInitialized()) {
        const db = um.getDatabase();
        const running = db
          .prepare(
            `SELECT COUNT(*) AS n FROM dream_cycles
             WHERE status = 'running'
               AND julianday(start_time) > julianday('now', '-60 seconds')`,
          )
          .get() as { n: number } | undefined;
        if (running && running.n > 0) {
          return { triggered: false, reason: 'already-running' };
        }
      }
    } catch {
      // fail-open — if dream_cycles table is missing or unified memory not
      // ready, we'd rather risk the rare lock than block dreaming entirely.
    }

    // Run a quick dream cycle
    const { createDreamEngine } = await import('../../../learning/dream/index.js');
    const { createQEReasoningBank: createRB } = await import('../../../learning/qe-reasoning-bank.js');

    const engine = createDreamEngine({
      maxDurationMs: 10000, // 10s for hook-triggered dreams
      minConceptsRequired: 3,
    });
    await engine.initialize();

    // Load patterns from ReasoningBank
    const rb = createRB(memoryBackend, undefined, {
      enableLearning: true,
      enableGuidance: false,
      enableRouting: false,
      embeddingDimension: 384,
      useONNXEmbeddings: true,
    });
    await rb.initialize();

    const patternsResult = await rb.searchPatterns('', { limit: 100, minConfidence: 0.3 });
    if (patternsResult.success && patternsResult.value.length > 0) {
      const importPatterns = patternsResult.value.map(r => ({
        id: r.pattern.id,
        name: r.pattern.name,
        description: r.pattern.description || `${r.pattern.patternType} pattern`,
        domain: r.pattern.qeDomain || 'learning-optimization',
        patternType: r.pattern.patternType,
        confidence: r.pattern.confidence,
        // A real 0% stays 0%; a pattern never used has no rate (#1142 review).
        successRate: r.pattern.usageCount > 0 ? r.pattern.successRate : undefined,
      }));
      await engine.loadPatternsAsConcepts(importPatterns);
    }

    const result = await engine.dream(10000);

    // Issue #456: apply actionable insights inline so the hook path doesn't
    // leave the backlog growing forever. DreamScheduler.autoApplyInsights()
    // wires this in the daemon path, but checkAndTriggerDream is the
    // hook-driven path and has no scheduler — without this block, every
    // hook-fired dream cycle writes insights with applied=0 and they
    // accumulate indefinitely (#456 evidence: 378 unapplied / 9 applied).
    // Threshold matches DreamSchedulerConfig.insightConfidenceThreshold
    // default (0.5) and InsightGenerator's `actionable` gate.
    let insightsApplied = 0;
    try {
      for (const insight of result.insights) {
        if (insight.actionable && insight.confidenceScore >= 0.5) {
          const applyResult = await engine.applyInsight(insight.id);
          if (applyResult.success) insightsApplied++;
        }
      }
    } catch (applyErr) {
      console.error(chalk.dim(`[hooks] Dream apply: ${applyErr instanceof Error ? applyErr.message : 'unknown'}`));
    }

    // Update state
    dreamState.lastDreamTime = new Date().toISOString();
    dreamState.experienceCount = 0;
    dreamState.totalDreamsThisSession++;
    await memoryBackend.set(DREAM_STATE_KEY, dreamState);

    await engine.close();

    return {
      triggered: true,
      reason,
      insightsGenerated: result.insights.length,
      insightsApplied,
    };
  } catch (error) {
    console.error(chalk.dim(`[hooks] Dream trigger failed: ${error instanceof Error ? error.message : 'unknown'}`));
    return { triggered: false, reason: 'error' };
  }
}

/**
 * Increment the experience counter in dream state.
 * Called from post-task hook.
 */
export async function incrementDreamExperience(memoryBackend: MemoryBackend): Promise<number> {
  try {
    let dreamState = await memoryBackend.get<DreamHookState>(DREAM_STATE_KEY);
    if (!dreamState) {
      dreamState = {
        lastDreamTime: null,
        experienceCount: 0,
        sessionStartTime: new Date().toISOString(),
        totalDreamsThisSession: 0,
      };
    }
    dreamState.experienceCount++;
    await memoryBackend.set(DREAM_STATE_KEY, dreamState);
    return dreamState.experienceCount;
  } catch {
    return 0;
  }
}

/**
 * Persist a command/edit experience directly to the captured_experiences table.
 * CLI hooks cannot use the MCP middleware wrapper, so they write directly.
 */
export async function persistCommandExperience(opts: {
  task: string;
  agent: string;
  domain: string;
  success: boolean;
  durationMs?: number;
  source: string;
}): Promise<void> {
  try {
    const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
    const um = getUnifiedMemory();
    if (!um.isInitialized()) {
      await um.initialize();
    }
    // Ensure captured_experiences and consolidation columns exist. Without
    // this, CLI-only projects (`aqe init` with no MCP server ever started)
    // silently lose every hook-fired experience because the table is only
    // created during MCP startup. Idempotent — guarded by an internal lock.
    const { initializeExperienceCapture } = await import('../../../learning/experience-capture-middleware.js');
    await initializeExperienceCapture();
    const db = um.getDatabase();
    try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout (ADR-001 / patch 260) */ }
    const id = `cli-${Date.now()}-${randomUUID().slice(0, 8)}`;

    // Compute quality based on context rather than binary success/fail.
    // Duration-aware: fast successful ops get higher quality.
    // Source-aware: post-task and post-edit are higher signal than post-command.
    const durationMs = opts.durationMs || 0;
    let quality: number;
    if (opts.success) {
      // Successful: base 0.7, bonus for fast execution (< 5s), bonus for high-signal sources
      const speedBonus = durationMs > 0 && durationMs < 5000 ? 0.1 : 0;
      const sourceBonus = opts.source.includes('post-task') ? 0.1 : opts.source.includes('post-edit') ? 0.05 : 0;
      quality = Math.min(0.95, 0.7 + speedBonus + sourceBonus);
    } else {
      // Failed: base 0.3, but higher for post-task (still learned something)
      const sourceBonus = opts.source.includes('post-task') ? 0.15 : opts.source.includes('post-edit') ? 0.1 : 0;
      quality = Math.min(0.6, 0.3 + sourceBonus);
    }

    db.prepare(`
      INSERT OR REPLACE INTO captured_experiences
        (id, task, agent, domain, success, quality, duration_ms,
         started_at, completed_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?)
    `).run(
      id,
      opts.task.slice(0, 500),
      opts.agent,
      opts.domain,
      opts.success ? 1 : 0,
      quality,
      durationMs,
      opts.source
    );

    // Hook processes are short-lived, so this must settle before returning.
    await persistCapturedExperienceEmbedding(db, id, `${opts.domain}: ${opts.task}`);
  } catch (error) {
    // Best-effort — don't fail the hook
    console.error(chalk.dim(`[hooks] persistCommandExperience: ${error instanceof Error ? error.message : 'unknown'}`));
  }
}

/**
 * Bridge payload written by pre-task into kv_store namespace='task-bridge'.
 * Read by persistTaskOutcome to fan out per-pattern apps + derive q-learning state.
 */
export interface TaskBridgePayload {
  selectedPatternIds: string[];
  agent: string | null;
  description: string;
  taskType: string;
  priority: string;
  domain: string;
  complexityBucket: number;
  estimatedTokenSavings: number;
  ts: number;
}

/**
 * Result of persistTaskOutcome — surfaces fields the q-learning post-task
 * integration needs (patch 280 / Stream F).
 */
export interface TaskOutcomeResult {
  /** captured_experiences row id (FK target for experience_applications) */
  experienceId: string;
  /** Outcome quality computed via the 6-dim formula */
  qualityScore: number;
  /** Bridge payload that was consumed (null if no bridge entry found) */
  bridge: TaskBridgePayload | null;
  /** Number of multi-step siblings stitched into the trajectory (0 if single-step) */
  stitchedSiblings: number;
  /** Number of dream_insights rows whose applied counter was incremented */
  insightsApplied: number;
}

/**
 * Persist a Task() outcome through the full experience pipeline.
 *
 * Pipeline rolled into one helper that:
 *
 *   1. Writes captured_experiences (source='cli-hook-post-task-observed')
 *   2. Reads this task's kv_store task-bridge entry, by key (#1501)
 *      (selectedPatternIds + estimatedTokenSavings)
 *   3. Writes experience_applications: 1 base row + 1 per pattern_id (160/300)
 *   4. Deletes the bridge entry to prevent double-consumption
 *   5. Writes a single-step qe_trajectories row (120)
 *   6. Looks for sibling captured_experiences with task LIKE '%:taskId' in the
 *      last hour; if ≥2, creates a multi-step traj-multi-... row and marks
 *      siblings consolidated_into = traj-multi-id (180)
 *   7. Increments dream_insights.applied for top-3 most-recent actionable rows
 *      when the task succeeded (110)
 *
 * All steps run inside a single transaction so partial failures don't leave
 * inconsistent state. Returns the experience_id and derived fields for the
 * q-learning post-task integration (Stream F / patch 280).
 *
 * #1493: call this only for an OBSERVED outcome (`post-task --outcome`).
 * Every row it writes is marked as observed; rows from before #1493 carry the
 * legacy source 'cli-hook-post-task' and are excluded at read time.
 */
export async function persistTaskOutcome(opts: {
  taskId: string;
  agent: string;
  domain?: string;
  /** The observed result (#1493: never a default). */
  success: boolean;
  durationMs?: number;
  /** ADR-101: agent that spawned this task (nesting provenance) */
  parentAgentId?: string;
  /** ADR-101: nesting depth, 0 = top-level */
  depth?: number;
  /**
   * #1501: kv_store key of THIS task's pre-task bridge entry
   * (`task:<hash of the description>`, see taskBridgeKey). Without one no
   * bridge is read: the newest entry may belong to another, parallel task.
   */
  bridgeKey?: string | null;
}): Promise<TaskOutcomeResult> {
  const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
  const um = getUnifiedMemory();
  if (!um.isInitialized()) {
    await um.initialize();
  }
  const db = um.getDatabase();
  try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout (ADR-001 / patch 260) */ }

  // Fresh-project fix (found by ADR-101 E2E): captured_experiences is created
  // by the experience-capture middleware, not the unified schema — on a fresh
  // .agentic-qe the whole Stream B transaction silently failed against the
  // missing table. Same canonical DDL as experience-replay.ts ensureSchema.
  // Fail-soft: an unexpected legacy shape must not kill the learning txn —
  // the inserts below will surface real problems.
  try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS captured_experiences (
      id TEXT PRIMARY KEY,
      task TEXT NOT NULL,
      agent TEXT NOT NULL,
      domain TEXT NOT NULL DEFAULT '',
      success INTEGER NOT NULL DEFAULT 0,
      quality REAL NOT NULL DEFAULT 0.5,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      model_tier INTEGER,
      routing_json TEXT,
      steps_json TEXT,
      result_json TEXT,
      error TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT NOT NULL DEFAULT (datetime('now')),
      source TEXT DEFAULT 'middleware',
      application_count INTEGER DEFAULT 0,
      avg_token_savings REAL DEFAULT 0,
      embedding BLOB,
      embedding_dimension INTEGER,
      embedding_space_id TEXT,
      tags TEXT,
      last_applied_at TEXT
    );
    CREATE TABLE IF NOT EXISTS experience_applications (
      id TEXT PRIMARY KEY,
      experience_id TEXT NOT NULL,
      task TEXT NOT NULL,
      success INTEGER NOT NULL,
      tokens_saved INTEGER DEFAULT 0,
      feedback TEXT,
      applied_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (experience_id) REFERENCES captured_experiences(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_exp_apps_experience ON experience_applications(experience_id);
  `);
  } catch { /* legacy shape — inserts below report real failures */ }

  // ADR-101 hotfix (v3.10.5 publish gate): qe_trajectories created by older
  // versions (and minimal test fixtures) lacks metadata_json — naming it in
  // the INSERT threw and aborted the whole transaction. Migrate in place.
  try {
    const trajCols = db.prepare(`PRAGMA table_info(qe_trajectories)`).all() as Array<{ name: string }>;
    if (trajCols.length > 0 && !trajCols.some((c) => c.name === 'metadata_json')) {
      db.exec(`ALTER TABLE qe_trajectories ADD COLUMN metadata_json TEXT`);
    }
  } catch { /* fail-soft */ }

  const experienceId = `exp-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const taskField = `${opts.agent}:${opts.taskId}`;
  const durationMs = opts.durationMs ?? 0;

  // 6-dim outcome quality (patch 080/150 canonical formula)
  // 0.25 * effectiveness + 0.325 baseline + 0.10 * duration_tier
  // Other 4 dims default-0.5 weighted contribute via the 0.325 baseline term.
  const successScore = opts.success ? 1 : 0;
  const durationTier =
    durationMs < 100 ? 1.0 :
    durationMs < 500 ? 0.8 :
    durationMs < 2000 ? 0.6 :
    durationMs < 5000 ? 0.4 :
    durationMs < 10000 ? 0.2 : 0.1;
  const qualityScore = 0.25 * successScore + 0.325 + 0.10 * durationTier;

  let bridge: TaskBridgePayload | null = null;
  let stitchedSiblings = 0;
  let insightsApplied = 0;

  const txn = db.transaction(() => {
    // 1. captured_experiences row
    db.prepare(`
      INSERT INTO captured_experiences
        (id, task, agent, domain, success, quality, duration_ms,
         model_tier, started_at, completed_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, datetime('now'), datetime('now'), ?)
    `).run(
      experienceId,
      taskField.slice(0, 500),
      opts.agent,
      opts.domain ?? 'general',
      opts.success ? 1 : 0,
      qualityScore,
      durationMs,
      OBSERVED_HOOK_TASK_SOURCE,
    );

    // 2. Base experience_applications row.
    //
    // Issue #463: tokens_saved was hardcoded to 0 on every row, so the
    // learning-ROI column was permanently useless. qualityScore is already
    // computed above and ranges 0.34 (failure+slow) to 0.68 (success+fast).
    // Scale by 100 as a proxy until a real per-task token-delta calculation
    // is wired in — gives a non-trivial 34-68 signal that downstream
    // analytics can reason about.
    db.prepare(`
      INSERT INTO experience_applications
        (id, experience_id, task, success, tokens_saved, feedback, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(
      `app-${Date.now()}-${randomUUID().slice(0, 8)}`,
      experienceId,
      taskField,
      opts.success ? 1 : 0,
      Math.round(qualityScore * 100),
      `[Patch 060] post-task outcome: ${opts.success ? 'success' : 'failure'}`,
    );

    // 3. Read bridge → fan out per-pattern application rows + delete bridge
    try {
      // #1501: this task's entry, by key. The newest entry was read here
      // before, so with parallel Task spawns one task could be credited
      // with another's pattern selection.
      const bridgeRow = opts.bridgeKey
        ? db.prepare(`
            SELECT key, value FROM kv_store
            WHERE namespace = 'task-bridge' AND key = ?
              AND (expires_at IS NULL OR expires_at > strftime('%s','now') * 1000)
          `).get(opts.bridgeKey) as { key: string; value: string } | undefined
        : undefined;

      if (bridgeRow?.value) {
        try {
          bridge = JSON.parse(bridgeRow.value) as TaskBridgePayload;
        } catch {
          bridge = null;
        }
      }

      if (bridge && Array.isArray(bridge.selectedPatternIds) && bridge.selectedPatternIds.length > 0) {
        const perPatternTokens = bridge.estimatedTokenSavings && bridge.selectedPatternIds.length
          ? Math.round(bridge.estimatedTokenSavings / bridge.selectedPatternIds.length)
          : 0;
        const insertApp = db.prepare(`
          INSERT INTO experience_applications
            (id, experience_id, task, success, tokens_saved, feedback, applied_at)
          VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        `);
        // Issue #455: recordOutcome() is called with a synthetic
        // `task:agent:taskId` patternId that never matches qe_patterns.id, so
        // checkPatternPromotionWithCoherence() is skipped for the real UUIDs
        // updated here. Without an inline promotion check, short-term patterns
        // that cross the thresholds (successful_uses ≥ 3, success_rate ≥ 0.7,
        // confidence ≥ 0.6) stay short-term forever — qe_patterns.long-term
        // count never grows past zero.
        //
        // #1493: promotion counts only observed uses. It leaves out the
        // usage rows this fan-out wrote from the hooks' constant success
        // before #1493, and never promotes a pattern consolidated from
        // legacy hook experiences.
        // A minimal or legacy qe_patterns may lack context_json; it then
        // has no consolidation provenance to check.
        const hasContextJson = (db.prepare(`PRAGMA table_info(qe_patterns)`).all() as Array<{ name: string }>)
          .some((c) => c.name === 'context_json');
        const promotionSelectStmt = db.prepare(`
          SELECT p.tier, p.confidence,
                 p.usage_count - COALESCE(l.uses, 0) AS observed_uses,
                 p.successful_uses - COALESCE(l.successes, 0) AS observed_successes,
                 ${hasContextJson ? LEGACY_HOOK_PATTERN_SQL : '0'} AS legacy_pattern
          FROM qe_patterns p
          LEFT JOIN (
            SELECT pattern_id, COUNT(*) AS uses, SUM(success) AS successes
            FROM qe_pattern_usage
            WHERE pattern_id = ? AND ${LEGACY_HOOK_USAGE_SQL}
            GROUP BY pattern_id
          ) l ON l.pattern_id = p.id
          WHERE p.id = ?
        `);
        const promotionUpdateStmt = db.prepare(`
          UPDATE qe_patterns
          SET tier = 'long-term', updated_at = datetime('now')
          WHERE id = ?
            AND tier = 'short-term'
        `);
        for (const patternId of bridge.selectedPatternIds) {
          insertApp.run(
            `app-${Date.now()}-${randomUUID().slice(0, 8)}`,
            experienceId,
            `${taskField}:pattern:${patternId}`,
            opts.success ? 1 : 0,
            perPatternTokens,
            `[Patch 160+300] task-bridge pattern_id=${patternId} ts=${perPatternTokens}`,
          );
          // #486 Gap B: single-writer for pattern usage. Replaces the legacy
          // inline UPDATE that bumped qe_patterns columns but skipped the
          // qe_pattern_usage INSERT, leaving the audit table empty even as
          // usage_count climbed. recordPatternUsage() does both writes in
          // one transaction, matching SQLitePatternStore.recordUsage().
          try {
            recordPatternUsage(db, {
              patternId,
              success: opts.success,
              metrics: {
                tokens_saved: perPatternTokens,
                source: OBSERVED_HOOK_TASK_SOURCE,
                experience_id: experienceId,
                // #1129 / #1493: the hook caller observed this result.
                outcome: 'measured',
                outcomeBasis: HOOK_OBSERVED_OUTCOME_BASIS,
              },
              feedback: `[Patch 160+300] task-bridge pattern_id=${patternId} ts=${perPatternTokens}`,
            });
          } catch { /* fail-soft per pattern */ }
          // Issue #455: re-read post-UPDATE state and promote if thresholds met.
          // Guarded WHERE clause makes the UPDATE idempotent and no-op for
          // already-long-term rows or rows below threshold.
          try {
            const pm = promotionSelectStmt.get(patternId, patternId) as
              | {
                  tier: string;
                  confidence: number;
                  observed_uses: number;
                  observed_successes: number;
                  legacy_pattern: number;
                }
              | undefined;
            if (
              pm?.tier === 'short-term' &&
              !pm.legacy_pattern &&
              pm.observed_uses > 0 &&
              pm.observed_successes >= 3 &&
              pm.observed_successes / pm.observed_uses >= 0.7 &&
              pm.confidence >= 0.6
            ) {
              promotionUpdateStmt.run(patternId);
            }
          } catch { /* fail-soft per pattern */ }
        }
      }
      // 4. Delete bridge entry (one-shot consumption). #1501: also when it
      // selected no pattern, so it cannot be consumed a second time.
      if (bridgeRow) {
        db.prepare(`DELETE FROM kv_store WHERE namespace='task-bridge' AND key = ?`).run(bridgeRow.key);
      }
    } catch (bridgeErr) {
      console.error(chalk.dim(`[hooks] post-task bridge: ${bridgeErr instanceof Error ? bridgeErr.message : 'unknown'}`));
    }

    // 5. Single-step qe_trajectories row
    // ADR-101: nesting provenance lands in the metadata_json blob (stage 1 —
    // no dedicated columns / schema migration)
    const trajId = `traj-${Date.now()}-${randomUUID().slice(0, 8)}`;
    // #1493: `outcome: 'observed'` tells these rows apart from the ones the
    // hooks wrote from a constant success before #1493.
    const provenanceJson = JSON.stringify({
      outcome: OBSERVED_HOOK_OUTCOME_TAG,
      ...(opts.parentAgentId !== undefined ? { parentAgentId: opts.parentAgentId } : {}),
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
    });
    db.prepare(`
      INSERT INTO qe_trajectories (id, task, agent, domain, started_at, ended_at, success, steps_json, metadata_json)
      VALUES (?, ?, ?, ?, datetime('now'), datetime('now'), ?, ?, ?)
    `).run(
      trajId,
      taskField,
      opts.agent,
      opts.domain ?? 'general',
      opts.success ? 1 : 0,
      JSON.stringify([{ step: 1, task: opts.taskId, success: opts.success }]),
      provenanceJson,
    );

    // 6. Multi-step stitch — siblings sharing the same suffix taskId in the
    // last hour. Only fires when ≥2 unconsolidated siblings exist.
    try {
      const siblings = db.prepare(`
        SELECT id, task, agent, success, started_at, completed_at
        FROM captured_experiences
        WHERE consolidated_into IS NULL
          AND task LIKE ?
          -- #1606: started_at is ISO text from the capture middleware and
          -- datetime('now') text from the hooks; julianday() reads both.
          AND julianday(started_at) > julianday('now', '-1 hour')
          AND ${OBSERVED_EXPERIENCE_SQL}
        ORDER BY started_at ASC
      `).all(`%:${opts.taskId}`) as Array<{
        id: string; task: string; agent: string; success: number;
        started_at: string; completed_at: string;
      }>;

      if (siblings.length >= 2) {
        const multiTrajId = `traj-multi-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const stepsJson = JSON.stringify(
          siblings.map((s, i) => ({
            step: i + 1,
            task: s.task,
            agent: s.agent,
            success: !!s.success,
            started_at: s.started_at,
            completed_at: s.completed_at,
          })),
        );
        const allSuccess = siblings.every((s) => !!s.success);
        db.prepare(`
          INSERT INTO qe_trajectories (id, task, agent, domain, started_at, ended_at, success, steps_json, metadata_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          multiTrajId,
          `multi:${opts.taskId}`,
          opts.agent,
          opts.domain ?? 'general',
          siblings[0].started_at,
          siblings[siblings.length - 1].completed_at,
          allSuccess ? 1 : 0,
          stepsJson,
          // #1493: only observed siblings are stitched
          JSON.stringify({ outcome: OBSERVED_HOOK_OUTCOME_TAG, multiStep: true }),
        );
        const placeholders = siblings.map(() => '?').join(',');
        db.prepare(
          `UPDATE captured_experiences SET consolidated_into = ? WHERE id IN (${placeholders})`,
        ).run(multiTrajId, ...siblings.map((s) => s.id));
        stitchedSiblings = siblings.length;
      }
    } catch (stitchErr) {
      console.error(chalk.dim(`[hooks] post-task stitch: ${stitchErr instanceof Error ? stitchErr.message : 'unknown'}`));
    }

  });

  try {
    txn();
  } catch (error) {
    console.error(chalk.dim(`[hooks] persistTaskOutcome txn: ${error instanceof Error ? error.message : 'unknown'}`));
  }

  // 7. Apply real pending dream insights (system-integrity remediation
  // follow-up, 2026-07-06). Previously this unconditionally bumped
  // `dream_insights.applied = COALESCE(applied, 0) + 1` on the 3
  // most-recently-created actionable rows on every successful task,
  // regardless of whether any insight was genuinely promoted — proven still
  // live via production `applied` values up to 16 (only possible via
  // unconditional increment). That is semantically incompatible with
  // dream-engine.ts's real applyInsight(), which treats `applied` as a
  // boolean and sets it to exactly 1 on real qe_patterns promotion. It also
  // never touched the actual backlog: the query re-selected the same newest
  // 3 rows every time instead of draining older unapplied ones. Runs outside
  // the sqlite transaction (applyInsight is async and opens its own
  // ReasoningBank), calling the SAME genuine promotion path
  // checkAndTriggerDream already uses — no second, disconnected "applied"
  // writer. Self-limiting: short-circuits at the query below once the
  // backlog is drained, so steady-state cost is one indexed SELECT.
  // #1581: applying an insight writes dream_insights and qe_patterns on every
  // successful task, an automatic learning write; skipped while
  // AQE_DREAM_SCHEDULER_ENABLED or AQE_DREAM_EXECUTION turns automatic dreams off.
  if (opts.success && (await automaticDreamingEnabled())) {
    try {
      const pending = db.prepare(`
        SELECT id FROM dream_insights
        WHERE actionable = 1 AND (applied = 0 OR applied IS NULL)
        ORDER BY created_at DESC
        LIMIT 3
      `).all() as Array<{ id: string }>;

      if (pending.length > 0) {
        const { createDreamEngine } = await import('../../../learning/dream/index.js');
        const insightEngine = createDreamEngine();
        await insightEngine.initialize();
        try {
          for (const row of pending) {
            const applyResult = await insightEngine.applyInsight(row.id);
            if (applyResult.success && applyResult.patternId) {
              insightsApplied++;
            }
          }
        } finally {
          await insightEngine.close();
        }
      }
    } catch (err) {
      console.error(chalk.dim(`[hooks] post-task insight apply: ${err instanceof Error ? err.message : 'unknown'}`));
    }
  }

  // Hook processes are short-lived, so this must settle before returning.
  await persistCapturedExperienceEmbedding(
    db,
    experienceId,
    `${opts.domain ?? 'general'}: ${taskField}`,
  );

  return {
    experienceId,
    qualityScore,
    bridge,
    stitchedSiblings,
    insightsApplied,
  };
}

/**
 * Retire this task's pre-task bridge entry without recording anything
 * (#1493, keyed to the task in #1501).
 *
 * An unobserved post-task records no outcome, and the bridge pre-task wrote
 * for that task is dropped with it. Without a key nothing is removed: the
 * newest entry may be another, parallel task's. Best-effort, like the rest
 * of the hook learning path.
 */
export async function discardTaskBridge(bridgeKey?: string | null): Promise<boolean> {
  if (!bridgeKey) return false;
  try {
    const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
    const um = getUnifiedMemory();
    if (!um.isInitialized()) {
      await um.initialize();
    }
    const db = um.getDatabase();
    try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout */ }
    const result = db.prepare(`DELETE FROM kv_store WHERE namespace = 'task-bridge' AND key = ?`).run(bridgeKey);
    return result.changes > 0;
  } catch (error) {
    console.error(chalk.dim(`[hooks] discardTaskBridge: ${error instanceof Error ? error.message : 'unknown'}`));
    return false;
  }
}

/**
 * Q-learning Bellman update for the hook-router state-action pair.
 *
 * Aligned to ADR-061/087:
 *   - algorithm='q-learning' (not 'asymmetric-hebbian'; that label is for
 *     ReasoningBank confidence updates, not Q-learning)
 *   - agent_id='aqe-hook-router' (per-instance partition; persistent-q-router
 *     convention so we don't collide with canonical RuVector q-router writes
 *     at agent_id='q-router')
 *   - state_key='${taskType}|${priority}|${domain}'  (ADR-096; was 4-dim
 *     pre-issue-#499 — the 4th `complexityBucket` segment fragmented the
 *     Q-state space on raw description length so visits never accumulated)
 *   - action_key=agent name chosen
 *   - id='q-learning:aqe-hook-router:${stateKey}:${actionKey}'
 *
 * Update: Q ← Q + α(r + γ·max_a' Q(s',a') − Q) with α=0.1, γ=0.9.
 * Reward: success +0.1, failure −1.0 (asymmetric per ADR-061).
 *
 * Best-effort — failures swallowed to keep post-task hook responsive.
 */
export async function updateHookRouterQValue(opts: {
  taskType: string;
  priority: string;
  domain: string;
  agent: string;
  success: boolean;
}): Promise<void> {
  try {
    const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
    const um = getUnifiedMemory();
    if (!um.isInitialized()) {
      await um.initialize();
    }
    const db = um.getDatabase();
    try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout (ADR-001 / patch 260) */ }

    const stateKey = `${opts.taskType}|${opts.priority}|${opts.domain || 'any'}`;
    const actionKey = opts.agent;
    const id = `q-learning:aqe-hook-router:${stateKey}:${actionKey}`;
    const reward = opts.success ? 0.1 : -1.0;
    const alpha = 0.1;
    const gamma = 0.9;

    const existing = db.prepare(`
      SELECT q_value FROM rl_q_values WHERE id = ?
    `).get(id) as { q_value: number } | undefined;
    const oldQ = (existing && typeof existing.q_value === 'number') ? existing.q_value : 0;

    const futureRow = db.prepare(`
      SELECT MAX(q_value) AS m FROM rl_q_values WHERE state_key = ? AND algorithm <> 'cloud-sync'
    `).get(stateKey) as { m: number | null } | undefined;
    const futureMaxQ = (futureRow && typeof futureRow.m === 'number') ? futureRow.m : 0;

    // Bellman update
    const newQ = oldQ + alpha * (reward + gamma * futureMaxQ - oldQ);

    db.prepare(`
      INSERT INTO rl_q_values
        (id, algorithm, agent_id, state_key, action_key, q_value, visits, last_reward, domain, created_at, updated_at)
      VALUES (?, 'q-learning', 'aqe-hook-router', ?, ?, ?, 1, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(algorithm, agent_id, state_key, action_key) DO UPDATE SET
        q_value = excluded.q_value,
        visits = visits + 1,
        last_reward = excluded.last_reward,
        updated_at = datetime('now')
    `).run(id, stateKey, actionKey, newQ, reward, opts.domain || 'any');
  } catch (error) {
    console.error(chalk.dim(`[hooks] q-learning update: ${error instanceof Error ? error.message : 'unknown'}`));
  }
}

/**
 * Update the routing_outcomes sentinel row that pre-task wrote with
 * quality=-1, success=0. Patch 150: applies the 6-dim outcome quality and
 * success bit to the most-recent pending sentinel matching the agent.
 *
 * Best-effort — no-op when no sentinel found.
 */
export async function updateRoutingOutcomeQuality(opts: {
  agent: string;
  success: boolean;
  durationMs: number;
  qualityScore: number;
}): Promise<void> {
  try {
    const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
    const um = getUnifiedMemory();
    if (!um.isInitialized()) {
      await um.initialize();
    }
    const db = um.getDatabase();
    try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout (ADR-001 / patch 260) */ }
    // #451: explicit discriminator — only close PRE-TASK sentinels here.
    // The route hook (UserPromptSubmit) writes sentinels with no taskId field
    // in task_json. pre-task writes them with `"taskId"` in task_json. Without
    // this filter, post-task could accidentally grab a stale route sentinel
    // sitting from earlier in the session. Symmetric counterpart in
    // routing-hooks.ts's `post-route` command, which has the inverse filter.
    db.prepare(`
      UPDATE routing_outcomes
      SET success = ?, quality_score = ?, duration_ms = ?, error = ?
      WHERE id IN (
        SELECT id FROM routing_outcomes
        WHERE quality_score = -1
          AND task_json LIKE '%"taskId"%'
          AND created_at > datetime('now', '-30 minutes')
        ORDER BY (CASE WHEN used_agent = ? THEN 0 ELSE 1 END), created_at DESC
        LIMIT 1
      )
    `).run(
      opts.success ? 1 : 0,
      opts.qualityScore,
      opts.durationMs,
      // #1481: callers pass only observed results; the tag lets metric
      // readers count this hook row (OBSERVED_ROUTING_OUTCOME_SQL).
      OBSERVED_HOOK_OUTCOME_TAG,
      opts.agent,
    );
  } catch (error) {
    console.error(chalk.dim(`[hooks] routing UPDATE: ${error instanceof Error ? error.message : 'unknown'}`));
  }
}

/**
 * Lightweight experience-to-pattern consolidation.
 * Aggregates captured_experiences by domain+agent, and for clusters that meet
 * quality thresholds, creates new qe_patterns entries.
 * Called at session-end so patterns grow with each session.
 */
export async function consolidateExperiencesToPatterns(): Promise<number> {
  const { getUnifiedMemory } = await import('../../../kernel/unified-memory.js');
  const um = getUnifiedMemory();
  if (!um.isInitialized()) {
    await um.initialize();
  }
  const db = um.getDatabase();
  try { db.pragma('busy_timeout = 60000'); } catch { /* hook-side patient timeout (ADR-001 / patch 260) */ }

  // Ensure consolidation columns exist (may be missing on older DBs)
  const existingCols = new Set(
    (db.prepare('PRAGMA table_info(captured_experiences)').all() as Array<{ name: string }>).map(c => c.name)
  );
  const migrations: Array<[string, string]> = [
    ['consolidated_into', 'TEXT DEFAULT NULL'],
    ['consolidation_count', 'INTEGER DEFAULT 1'],
    ['quality_updated_at', 'TEXT DEFAULT NULL'],
    ['reuse_success_count', 'INTEGER DEFAULT 0'],
    ['reuse_failure_count', 'INTEGER DEFAULT 0'],
  ];
  for (const [col, def] of migrations) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE captured_experiences ADD COLUMN ${col} ${def}`);
    }
  }

  // Aggregate unprocessed experiences by domain+agent with quality thresholds.
  //
  // Issue #464: dropped the `AND agent != 'cli-hook'` filter. The original
  // exclusion (issue #348) was meant to keep low-quality Bash telemetry
  // (quality ~0.40, success_rate ~0.24) from flooding the pipeline — but
  // post-edit experiences also use agent='cli-hook' and have avg_quality
  // ~0.75 / success_rate ~1.0, well above the HAVING thresholds. Excluding
  // by agent name meant the dominant share of high-quality experiences was
  // ineligible and consolidation never produced patterns. The HAVING clause
  // below is the real quality gate; tighten it if #348's concern resurfaces
  // rather than filtering by agent name.
  const aggregates = db.prepare(`
    SELECT
      domain,
      agent,
      COUNT(*) as cnt,
      AVG(quality) as avg_quality,
      SUM(success) as successes,
      CAST(SUM(success) AS REAL) / COUNT(*) as success_rate,
      AVG(duration_ms) as avg_duration,
      GROUP_CONCAT(DISTINCT source) as sources
    FROM captured_experiences
    WHERE application_count = 0
      -- #1493: legacy post-task hook rows record a constant success
      AND ${OBSERVED_EXPERIENCE_SQL}
    GROUP BY domain, agent
    HAVING cnt >= 3 AND avg_quality >= 0.5 AND success_rate >= 0.6
    ORDER BY avg_quality DESC
    LIMIT 50
  `).all() as Array<{
    domain: string;
    agent: string;
    cnt: number;
    avg_quality: number;
    successes: number;
    success_rate: number;
    avg_duration: number;
    sources: string | null;
  }>;

  if (aggregates.length === 0) return 0;

  const { v4: uuidv4 } = await import('uuid');
  let created = 0;

  for (const agg of aggregates) {
    try {
      // Use date-bucketed names so new patterns emerge as usage evolves,
      // instead of silently reinforcing one static pattern forever.
      const dateBucket = new Date().toISOString().slice(0, 7); // YYYY-MM
      const baseName = `${agg.agent}-${agg.domain}-${dateBucket}`;
      const findByName = db.prepare(`
        SELECT id, ${LEGACY_HOOK_PATTERN_SQL} AS legacy FROM qe_patterns
        WHERE qe_domain = ? AND name = ?
        LIMIT 1
      `);

      // Check for existing pattern with same name this month.
      // #1493: a pattern consolidated from legacy post-task hook rows is not
      // reused: its counts are constant successes. (name, qe_domain,
      // pattern_type) is unique, so observed experiences go to a pattern
      // named `<base>-observed` instead.
      let patternName = baseName;
      let found = findByName.get(agg.domain, patternName) as { id: string; legacy: number } | undefined;
      if (found?.legacy) {
        patternName = `${baseName}${OBSERVED_PATTERN_NAME_SUFFIX}`;
        found = findByName.get(agg.domain, patternName) as { id: string; legacy: number } | undefined;
      }
      const existing = found && !found.legacy ? { id: found.id } : undefined;

      if (existing) {
        // Issue #618: the aggregate writer must use the same audited write
        // path as individual usage. The former inline UPDATE skipped every
        // qe_pattern_usage row and never evaluated promotion.
        recordPatternUsageBatch(db, {
          patternId: existing.id,
          usageCount: agg.cnt,
          successfulUses: agg.successes,
          // #1129: these aggregates are selected by success rate (HAVING
          // success_rate >= 0.6) from hook-reported success, so they are uses,
          // never measured outcomes.
          metrics: {
            source: 'session-consolidation', domain: agg.domain, agent: agg.agent,
            outcome: 'unmeasured', outcomeBasis: 'session-consolidation',
          },
        });
        db.prepare(`
          UPDATE qe_patterns
          SET confidence = MIN(0.99, confidence + 0.01), updated_at = datetime('now')
          WHERE id = ?
        `).run(existing.id);
        db.prepare(`
          UPDATE qe_patterns
          SET tier = 'long-term', updated_at = datetime('now')
          WHERE id = ? AND tier = 'short-term'
            AND successful_uses >= 3 AND success_rate >= 0.7 AND confidence >= 0.6
            AND NOT ${LEGACY_HOOK_PATTERN_SQL}
        `).run(existing.id);
      } else {
        const patternId = uuidv4();
        const confidence = Math.min(0.95, agg.avg_quality * 0.8 + agg.success_rate * 0.2);
        const qualityScore = confidence * 0.3 + (Math.min(agg.cnt, 100) / 100) * 0.2 + agg.success_rate * 0.5;
        const description = `Auto-consolidated from ${agg.cnt} experiences. Agent: ${agg.agent}, success rate: ${(agg.success_rate * 100).toFixed(0)}%`;
        const tags = (agg.sources || '').split(',').filter(Boolean);

        db.prepare(`
          INSERT INTO qe_patterns (
            id, pattern_type, qe_domain, domain, name, description,
            confidence, usage_count, success_rate, quality_score, tier,
            template_json, context_json, created_at, last_used_at, successful_uses
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?)
        `).run(
          patternId,
          'workflow',
          agg.domain,
          agg.domain,
          patternName,
          description,
          confidence,
          agg.cnt,
          agg.success_rate,
          qualityScore,
          'short-term',
          JSON.stringify({ type: 'workflow', content: `${agg.agent} pattern for ${agg.domain}`, variables: [] }),
          JSON.stringify({ tags, sourceType: 'session-consolidation', extractedAt: new Date().toISOString() }),
          agg.successes
        );

        // Pair the qe_patterns row with an embedding so HNSW pattern recall
        // doesn't see this as a "ghost" (ADR-058 embedding-locality). Fail-soft.
        const { ensurePatternEmbedding } = await import('../../../learning/embed-and-insert-pattern.js');
        await ensurePatternEmbedding(db, patternId, patternName, description, tags);

        created++;
      }

      // Mark experiences as processed
      db.prepare(`
        UPDATE captured_experiences
        SET application_count = application_count + 1
        WHERE domain = ? AND agent = ? AND application_count = 0
          AND ${OBSERVED_EXPERIENCE_SQL}
      `).run(agg.domain, agg.agent);
    } catch (error) {
      // Skip this aggregate; its rows stay unprocessed and retry next time.
      console.error(chalk.dim(
        `[hooks] consolidate ${agg.agent}/${agg.domain}: ${error instanceof Error ? error.message : 'unknown'}`,
      ));
    }
  }

  return created;
}
