/**
 * Agentic QE v3 - Task Hooks (pre-task, post-task)
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * Handles task lifecycle hooks for pattern learning.
 */

import { Command } from 'commander';
import { createHash, randomUUID } from 'node:crypto';
import chalk from 'chalk';
import path from 'node:path';
import { QE_HOOK_EVENTS } from '../../../learning/qe-hooks.js';
import { findProjectRoot, getUnifiedMemory } from '../../../kernel/unified-memory.js';
import { getNagualClient, type NagualPattern } from '../../../learning/nagual-client.js';
import {
  applyHookBusyTimeout,
  getHooksSystem,
  createHybridBackendWithTimeout,
  incrementDreamExperience,
  persistTaskOutcome,
  discardTaskBridge,
  updateHookRouterQValue,
  updateRoutingOutcomeQuality,
  printJson,
  printSuccess,
  extractAgentFromEvent,
  readStdinJsonEvent,
} from './hooks-shared.js';
import {
  ensureRoutingOutcomesAdr095Columns,
  OBSERVED_ROUTING_OUTCOME_SQL,
} from '../../../routing/routing-outcomes-migration.js';
import { parseHookPayload, payloadInputString, resolveHookOutcome, type HookPayload } from './hook-payload.js';
import { deriveTaskType } from '../../../learning/agent-routing.js';
import { detectQEDomains } from '../../../learning/qe-patterns.js';
import { parseNestingProvenance } from './nesting-provenance.js';
import { sanitizeUntrustedText } from '../../../shared/security/untrusted-text.js';
import { HOOK_OBSERVED_OUTCOME_BASIS } from '../../../learning/hook-outcome-provenance.js';

// ============================================================================
// Constants — task-bridge / routing-quality / q-learning
// ============================================================================

/** kv_store namespace key for cross-subprocess pre-task → post-task bridge */
const TASK_BRIDGE_NAMESPACE = 'task-bridge';
/** Bridge TTL: a Task() invocation rarely exceeds this — older entries are stale */
const TASK_BRIDGE_TTL_MS = 600_000; // 10 minutes
/** Confidence floor below which we flag the route as low-confidence (patch 320) */
const LOW_CONFIDENCE_THRESHOLD = 0.5;

// ============================================================================
// Helpers
// ============================================================================

// ADR-095: deriveTaskType moved to learning/agent-routing.ts so the routing
// path (QEReasoningBank.routeTask) and the post-task Q-update path share
// the same state_key derivation. Imported above.

/** Hash a description to a stable short bridge key. */
function hashDescription(description: string): string {
  return createHash('sha256').update(description).digest('hex').slice(0, 16);
}

/**
 * kv_store key of the task-bridge entry pre-task writes for a task, and
 * post-task reads back for the same task.
 *
 * #1507: keyed by the Claude Code `tool_use_id` when the hook payload has
 * one (PreToolUse and PostToolUse of one Task/Agent call share it), so two
 * parallel tasks with the same prompt each get their own entry. Otherwise
 * by a hash of the description (#1501); both hooks get the Task prompt as
 * `--description`. Null without a description: pre-task then writes no
 * entry.
 */
export function taskBridgeKey(description: unknown, toolUseId?: string | null): string | null {
  if (description === undefined || description === null) return null;
  const text = String(description);
  if (!text) return null;
  return toolUseId ? `task:use:${toolUseId}` : `task:${hashDescription(text)}`;
}

/** Read the hook event on stdin once; '' when there is none. Never throws. */
async function readHookEvent(): Promise<string> {
  try {
    return (await readStdinJsonEvent()) || '';
  } catch {
    return '';
  }
}

/**
 * QE domains where nagual patterns add meaningful context.
 * Skipped for trivial/short tasks to avoid latency with no benefit.
 */
const NAGUAL_SEARCH_DOMAINS = new Set([
  'test-generation',
  'coverage-analysis',
  'defect-intelligence',
  'security-compliance',
  'quality-assessment',
  'requirements-validation',
]);

const NAGUAL_SEARCH_MIN_DESCRIPTION_LENGTH = 80;

/**
 * Search nagual for relevant patterns when the task is complex enough to benefit.
 * Returns empty array silently on any failure — always best-effort.
 */
async function fetchNagualContext(
  description: string,
  domain: string | undefined,
): Promise<NagualPattern[]> {
  if (!process.env['NAGUAL_URL'] && !process.env['NAGUAL_CLOUD_URL'] && !process.env['NAGUAL_CLOUD_KEY']) {
    return [];
  }
  if (description.length < NAGUAL_SEARCH_MIN_DESCRIPTION_LENGTH) {
    return [];
  }
  if (domain && !NAGUAL_SEARCH_DOMAINS.has(domain)) {
    return [];
  }
  const client = getNagualClient();
  return client.search(description.slice(0, 300), domain, 3);
}

/**
 * Register pre-task and post-task subcommands on the hooks command.
 */
export function registerTaskHooks(hooks: Command): void {
  // -------------------------------------------------------------------------
  // pre-task: Get guidance before spawning a Task (called by PreToolUse hook)
  // -------------------------------------------------------------------------
  hooks
    .command('pre-task')
    .description('Get context and guidance before spawning a Task agent')
    .option('--task-id <id>', 'Task identifier')
    .option('-d, --description <desc>', 'Task description')
    .option('--from-hook-payload', 'Read the Claude Code hook event on stdin: the prompt and tool_use_id (#1507)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // #1507: the payload's tool_use_id keys this task's bridge entry.
        const payload = options.fromHookPayload ? parseHookPayload(await readHookEvent()) : null;
        if (!options.description) options.description = payloadInputString(payload, 'prompt') || undefined;
        const toolUseId = payload?.toolUseId ?? null;
        const { reasoningBank } = await getHooksSystem();

        // Route the task to get agent recommendation
        let routing = null;
        if (options.description) {
          const result = await reasoningBank.routeTask({
            task: options.description,
          });
          if (result.success) {
            routing = result.value;
          }
        }

        // Patch 050: top-5 selectedPatternIds for downstream per-pattern feedback
        const selectedPatternIds = (routing?.patterns ?? [])
          .slice(0, 5)
          .map((p) => p?.id)
          .filter((id): id is string => typeof id === 'string');

        // Nagual context: search cross-project knowledge hub for complex tasks
        const nagualDomain = routing?.domains?.[0];
        const nagualPatterns = options.description
          ? await fetchNagualContext(String(options.description), nagualDomain)
          : [];

        // Patches 090/100/160/300/320: signals derived from memory.db.
        // All best-effort: failures fall through to empty/default values.
        let historicalBest: { agent: string; avgQuality: number; n: number } | null = null;
        let priorVerdicts: Array<{ key: string; summary: string }> = [];
        let estimatedTokenSavings = 0;
        let bridgeKey: string | null = null;

        try {
          const um = getUnifiedMemory();
          if (!um.isInitialized()) {
            await um.initialize();
          }
          const db = um.getDatabase();
          applyHookBusyTimeout(db);

          // Patch 090: best-historical-agent across past successful routes
          try {
            const row = db.prepare(`
              SELECT used_agent AS agent,
                     ROUND(AVG(quality_score), 3) AS avgQuality,
                     COUNT(*) AS n
              FROM routing_outcomes
              WHERE success = 1 AND ${OBSERVED_ROUTING_OUTCOME_SQL}
              GROUP BY used_agent
              ORDER BY avgQuality DESC, n DESC
              LIMIT 1
            `).get() as { agent: string; avgQuality: number; n: number } | undefined;
            if (row) historicalBest = row;
          } catch { /* table may be empty */ }

          // Patch 100: surface recent verdicts namespace for context reuse
          try {
            const rows = db.prepare(`
              SELECT key, value
              FROM kv_store
              WHERE namespace = 'verdicts'
                -- #1606: created_at is epoch ms (INTEGER); compare as ms.
                AND created_at > CAST(strftime('%s', 'now', '-7 days') AS INTEGER) * 1000
              ORDER BY created_at DESC
              LIMIT 3
            `).all() as Array<{ key: string; value: string }>;
            priorVerdicts = rows.map((r) => ({
              key: r.key,
              summary: String(r.value).slice(0, 200),
            }));
          } catch { /* table may be empty */ }

          // Patch 300: bootstrap estimatedTokenSavings from selected patterns
          if (selectedPatternIds.length > 0) {
            try {
              const placeholders = selectedPatternIds.map(() => '?').join(',');
              const tokRow = db.prepare(`
                SELECT COALESCE(SUM(average_token_savings), 0) AS sum
                FROM qe_patterns
                WHERE id IN (${placeholders})
              `).get(...selectedPatternIds) as { sum: number } | undefined;
              estimatedTokenSavings = Math.max(0, Math.round(tokRow?.sum ?? 0));
            } catch { /* column may not exist on older schemas */ }
          }

          // Patch 160 + 280-bridge: write the task-bridge entry that post-task
          // will consume to fan out experience_applications per pattern_id and
          // derive a structural q-learning state_key.
          //
          // The bridge MUST write even when selectedPatternIds is empty: the
          // Q-learning Bellman update at task-hooks.ts post-task site uses a
          // state_key derived from (taskType|priority|domain|complexityBucket)
          // and an action_key from routing.recommendedAgent — neither requires
          // non-empty patterns. Gating on patterns starves rl_q_values for
          // low-confidence prompts. (#487)
          if (options.description) {
            try {
              const description = String(options.description);
              const taskType = deriveTaskType(description);
              const priority = 'normal';
              const domain = routing?.domains?.[0] ?? 'any';
              const complexityBucket = Math.max(
                0,
                Math.min(10, Math.round(Math.min(description.length / 200, 1) * 10)),
              );
              bridgeKey = taskBridgeKey(description, toolUseId);
              const payload = JSON.stringify({
                selectedPatternIds,
                agent: routing?.recommendedAgent ?? null,
                description: description.slice(0, 200),
                taskType,
                priority,
                domain,
                complexityBucket,
                estimatedTokenSavings,
                ts: Date.now(),
              });
              const expiresAt = Date.now() + TASK_BRIDGE_TTL_MS;
              db.prepare(`
                INSERT OR REPLACE INTO kv_store (key, namespace, value, expires_at, created_at)
                VALUES (?, ?, ?, ?, strftime('%s','now')*1000)
              `).run(bridgeKey, TASK_BRIDGE_NAMESPACE, payload, expiresAt);
            } catch (bridgeErr) {
              console.error(chalk.dim(`[hooks] pre-task bridge: ${bridgeErr instanceof Error ? bridgeErr.message : 'unknown'}`));
            }
          }

          // Patch 150: write a routing_outcomes sentinel that post-task UPDATEs
          // with the 6-dim outcome quality. Pre-task cannot know quality yet.
          // success=0/quality=-1 sentinel pair makes the row easy to find later.
          //
          // Issue #449: PreToolUse hook command sends --description but no
          // --task-id, so the original `&& options.taskId` clause prevented
          // the sentinel from ever being written. Without the sentinel the
          // post-task UPDATE has no row to fill, breaking Stream D. Use the
          // same `hook-${ts}` fallback as post-task.
          if (routing?.recommendedAgent) {
            try {
              // ADR-095: ensure routing_outcomes has the new columns before
              // INSERTing them. Idempotent (process-local flag).
              ensureRoutingOutcomesAdr095Columns(db);

              const effectivePreTaskId = (options.taskId as string | undefined) || `hook-${Date.now()}`;
              const outcomeId = `route-${Date.now()}-${randomUUID().slice(0, 8)}`;
              const lowConfidence = routing.confidence < LOW_CONFIDENCE_THRESHOLD;
              const routingWithTelemetry = routing as typeof routing & {
                exploration?: boolean;
                criticality?: number;
                qWeight?: number;
              };
              db.prepare(`
                INSERT INTO routing_outcomes (
                  id, task_json, decision_json, used_agent,
                  followed_recommendation, success, quality_score,
                  duration_ms, error,
                  exploration, criticality, q_weight
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                outcomeId,
                JSON.stringify({ description: options.description, taskId: effectivePreTaskId }),
                JSON.stringify({
                  recommended: routing.recommendedAgent,
                  confidence: routing.confidence,
                  alternatives: routing.alternatives,
                  lowConfidence,
                  // Preserve telemetry in decision_json too for callers that
                  // read just the JSON blob.
                  exploration: routingWithTelemetry.exploration ?? false,
                  criticality: routingWithTelemetry.criticality ?? null,
                  qWeight: routingWithTelemetry.qWeight ?? null,
                }),
                routing.recommendedAgent,
                // Placeholder: which agent ran is unknown at decide time.
                // Readers never use followed_recommendation from hook rows (#1481).
                1,
                0,    // success = 0 (sentinel — post-task UPDATEs to actual)
                -1,   // quality_score = -1 sentinel
                0,
                lowConfidence ? 'low-confidence' : null,
                routingWithTelemetry.exploration ? 1 : 0,
                routingWithTelemetry.criticality ?? null,
                routingWithTelemetry.qWeight ?? null,
              );
            } catch (sentinelErr) {
              console.error(chalk.dim(`[hooks] pre-task sentinel: ${sentinelErr instanceof Error ? sentinelErr.message : 'unknown'}`));
            }
          }
        } catch (memErr) {
          console.error(chalk.dim(`[hooks] pre-task memory: ${memErr instanceof Error ? memErr.message : 'unknown'}`));
        }

        const lowConfidence = routing ? routing.confidence < LOW_CONFIDENCE_THRESHOLD : false;

        if (options.json) {
          printJson({
            success: true,
            taskId: options.taskId,
            description: options.description,
            recommendedAgent: routing?.recommendedAgent,
            confidence: routing?.confidence,
            guidance: routing?.guidance || [],
            // Patch 050
            selectedPatternIds,
            // Patch 090
            historicalBest,
            // Patch 100
            priorVerdicts,
            // Patch 300
            estimatedTokenSavings,
            // Patch 320
            lowConfidence,
            // Bridge identifier so post-task can correlate (debug aid)
            bridgeKey,
            toolUseId,
            // Nagual cross-project context
            nagualPatterns: nagualPatterns.map((p) => ({
              id: p.id,
              // #1611: cross-project text is untrusted; one clean line each
              problem: sanitizeUntrustedText(p.problem, 300),
              solution: sanitizeUntrustedText(p.solution, 400),
              domain: p.domain,
              reward: p.reward,
            })),
          });
        } else {
          console.log(chalk.bold('\n🚀 Pre-Task Analysis'));
          console.log(chalk.dim(`  Task ID: ${options.taskId || 'N/A'}`));
          if (routing) {
            console.log(chalk.bold('\n🎯 Recommended:'), chalk.cyan(routing.recommendedAgent));
            console.log(chalk.dim(`  Confidence: ${(routing.confidence * 100).toFixed(1)}%`));
            if (lowConfidence) {
              console.log(chalk.yellow('  ⚠  Low confidence — consider providing more context'));
            }
          }
          if (nagualPatterns.length > 0) {
            console.log(chalk.bold('\n📚 Nagual context (cross-project):'));
            for (const p of nagualPatterns) {
              console.log(chalk.dim(`  [${p.domain}] ${p.problem.slice(0, 80)} (reward: ${p.reward.toFixed(2)})`));
            }
          }
        }

        return;
      } catch (error) {
        if (options.json) {
          printJson({ success: false, error: error instanceof Error ? error.message : 'unknown' });
        }
        return;
      }
    });

  // -------------------------------------------------------------------------
  // post-task: Record task outcome for learning (called by PostToolUse hook)
  // -------------------------------------------------------------------------
  hooks
    .command('post-task')
    .description('Record task outcome for pattern learning')
    .option('--task-id <id>', 'Task identifier')
    .option('--outcome <result>', 'Observed task result: success | failure. Only this records a task outcome for learning (#1481, #1493)')
    .option('--success [bool]', 'Deprecated and ignored: installed hooks passed a constant value. Use --outcome (#1481, #1493)')
    .option('--agent <name>', 'Agent that executed the task')
    .option('--duration <ms>', 'Task duration in milliseconds')
    .option('-d, --description <desc>', 'Task description — fallback Q-state source when pre-task bridge is absent (issue #499)')
    .option('--parent-agent-id <id>', 'Agent that spawned this task (ADR-101 nesting provenance)')
    .option('--depth <n>', 'Nesting depth of this task, 0 = top-level (ADR-101)')
    .option('--from-hook-payload', 'Read the Claude Code hook event on stdin: prompt, agent, tool_use_id, and an observable failure (#1507)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // stdin is read once: for the payload (#1507) and the agent fallback.
        const needsAgent = !options.agent || !String(options.agent).trim();
        const rawEvent = options.fromHookPayload || needsAgent ? await readHookEvent() : '';
        const payload: HookPayload | null = options.fromHookPayload ? parseHookPayload(rawEvent) : null;
        if (!options.description) options.description = payloadInputString(payload, 'prompt') || undefined;
        const bridgeKey = taskBridgeKey(options.description, payload?.toolUseId);

        // #1481: the installed PostToolUse hook passed a constant
        // `--success true`. Routing outcomes (the routing_outcomes sentinel
        // and the hook-router Q-value) record only an --outcome result, or
        // (#1507) an observable failure in the hook payload. A Task/Agent
        // payload never shows success (see hook-payload.ts).
        const { observed, basis: outcomeBasis } = resolveHookOutcome(options, payload);
        // #1493: the same holds for every other learning stream post-task
        // feeds (QEAgentCompletion handlers, ReasoningBank pattern outcomes,
        // captured_experiences and the experience pipeline). `--success` is
        // ignored, whatever its value, and an unobserved task records no
        // outcome anywhere. `success` is null then, never a default true.
        const success: boolean | null = observed === null ? null : observed === 'success';

        // Issue #460 fix: `$TOOL_INPUT_subagent_type` env-var substitution is
        // not reliable on every hook surface (same class of problem as
        // #453's file-path fallback) — fall back to the Claude Code hook
        // event JSON on stdin when --agent resolves empty. Without this,
        // `agent` collapses to 'unknown' below and every Q-value lands in
        // the same bucket, so the router can never learn per-agent
        // differentiation (rl_q_values stuck near-empty vs. routing_outcomes).
        if (needsAgent) {
          try {
            const eventAgent = extractAgentFromEvent(rawEvent);
            if (eventAgent) options.agent = eventAgent;
          } catch {
            // best-effort — never crash the hook host
          }
        }

        // ADR-101: validate nesting provenance before any persistence
        const provenance = parseNestingProvenance(options.parentAgentId, options.depth);
        if (provenance.error) {
          if (options.json) {
            console.log(JSON.stringify({ success: false, error: provenance.error }));
          } else {
            console.error(chalk.red(`  ✗ ${provenance.error}`));
          }
          process.exitCode = 1;
          return;
        }

        // Initialize hooks system and record learning outcome
        // BUG FIX: Must call getHooksSystem() FIRST to initialize, not check state.initialized
        let patternsLearned = 0;

        try {
          if (success === null) {
            // #1493: no result was observed, so there is no outcome to learn
            // from. Only retire this task's pre-task bridge entry, so a later
            // observed post-task cannot pick up its pattern selection.
            await discardTaskBridge(bridgeKey);
          } else {
            // Initialize system (creates ReasoningBank and HookRegistry)
            const { hookRegistry, reasoningBank } = await getHooksSystem();

            // Emit learning event for task completion
            const results = await hookRegistry.emit(QE_HOOK_EVENTS.QEAgentCompletion, {
              taskId: options.taskId,
              success,
              agent: options.agent,
              duration: options.duration ? parseInt(options.duration, 10) : undefined,
              timestamp: Date.now(),
            });
            patternsLearned = results.reduce((sum, r) => sum + (r.patternsLearned || 0), 0);

            // Record as learning experience for every observed post-task.
            //
            // Issue #449 / patch 030 (reintroduced in v3.9.23): the PostToolUse
            // hook context for Task/Agent does NOT populate $TOOL_RESULT_agent_id,
            // so the shipped `--task-id "$TOOL_RESULT_agent_id"` arrives empty
            // and `options.taskId` is falsy. The original `if (options.taskId)`
            // gate therefore killed the entire Stream B/D/F learning chain on
            // every real hook invocation (rl_q_values stayed empty forever).
            // Use a synthetic `hook-${ts}` fallback so the pipeline always runs.
            // DO NOT REINTRODUCE the if(options.taskId) gate — see #449.
            {
              const effectiveTaskId = (options.taskId as string | undefined) || `hook-${Date.now()}`;
              const agent = options.agent || 'unknown';
              const durationMs = options.duration ? parseInt(options.duration, 10) : 0;

              // ADR-101: provenance rides in the feedback string so the
              // learning loop can segment patterns per hierarchy level
              const provenanceSuffix =
                (provenance.parentAgentId ? `, Parent: ${provenance.parentAgentId}` : '') +
                (provenance.depth !== undefined ? `, Depth: ${provenance.depth}` : '');
              await reasoningBank.recordOutcome({
                patternId: `task:${agent}:${effectiveTaskId}`,
                success,
                // #1493: an --outcome result was observed by the caller, so it
                // is a measured outcome in the #1129 sense.
                metrics: { executionTimeMs: durationMs, outcome: 'measured', outcomeBasis: HOOK_OBSERVED_OUTCOME_BASIS },
                feedback: `Agent: ${agent}, Task: ${effectiveTaskId}${provenanceSuffix}`,
              });

              // Stream B: full experience pipeline (captured_experiences,
              // experience_applications + per-pattern fan-out, qe_trajectories
              // single-step + multi-step stitch, dream_insights.applied bump).
              // Patches 060/110/120/160/180/300.
              const outcome = await persistTaskOutcome({
                taskId: effectiveTaskId,
                agent,
                durationMs,
                success,
                parentAgentId: provenance.parentAgentId,
                depth: provenance.depth,
                // #1501/#1507: this task's bridge entry, not the newest one
                bridgeKey,
              });

              // Issue #460: when --agent arrives empty (Claude Code does not
              // expose $TOOL_RESULT_agent_id in PostToolUse context), `agent`
              // resolves to 'unknown' and every Q-value lands in the same
              // bucket — the router can never learn per-agent differentiation.
              // The pre-task bridge already carries `agent: routing.recommendedAgent`
              // which is the correct action key, so prefer that over 'unknown'.
              const effectiveAgent =
                agent === 'unknown' && outcome.bridge?.agent
                  ? outcome.bridge.agent
                  : agent;

              // Stream D (patch 150): apply 6-dim outcome quality to the
              // routing_outcomes sentinel that pre-task wrote with quality=-1.
              // #1481: only an observed result closes it; an unobserved one
              // leaves the sentinel open, which metrics already exclude. This
              // whole branch runs only for an observed result (#1493).
              await updateRoutingOutcomeQuality({
                agent: effectiveAgent,
                success,
                durationMs,
                qualityScore: outcome.qualityScore,
              });

              // Stream F (patch 280): Bellman Q-update for the hook-router state.
              //
              // Issue #499: the original `if (outcome.bridge)` gate silently
              // dropped the Q-update whenever the pre-task bridge wasn't matched
              // (direct Bash/Edit work without a Task tool spawn, or pre-task
              // hook didn't fire). On real projects, `rl_q_values` stayed at ~2
              // rows while `routing_outcomes` reached 139, so the consumer side
              // ADR-095 wired up (qe-reasoning-bank.ts:530) had nothing to read.
              //
              // When bridge is absent, derive the state_key components from the
              // task description directly — same derivation the route hook uses
              // (qe-reasoning-bank.ts:530-535) so writer and reader address the
              // same row in `rl_q_values`. Skip only when we have no description
              // to work from (would land every update at a single "unknown"
              // sentinel state, polluting the table).
              //
              // ADR-096: state_key is 3-dim (taskType|priority|domain); the
              // bridge still carries `complexityBucket` for kv_store schema
              // compatibility but we don't read it here.
              const taskDescription = String(options.description ?? '');
              if (outcome.bridge || taskDescription) {
                const taskType =
                  outcome.bridge?.taskType ?? deriveTaskType(taskDescription);
                const priority = outcome.bridge?.priority ?? 'normal';
                const domain =
                  outcome.bridge?.domain ??
                  detectQEDomains(taskDescription)[0] ??
                  'any';
                await updateHookRouterQValue({
                  taskType,
                  priority,
                  domain,
                  agent: effectiveAgent,
                  success,
                });
              }
            }

            // ADR-094: post-task bumps the experience counter but DOES NOT
            // trigger dream cycles inline. Dream cycles run in the long-lived
            // kernel's DreamScheduler so the 10-second SQLite write transaction
            // doesn't block other writers from this short-lived hook subprocess.
            // #1493: counted only when an experience was recorded.
            const projectRoot = findProjectRoot();
            const dataDir = path.join(projectRoot, '.agentic-qe');
            const memoryBackend = await createHybridBackendWithTimeout(dataDir);
            await incrementDreamExperience(memoryBackend);
          }
        } catch (initError) {
          // Log but don't fail - learning is best-effort
          console.error(chalk.dim(`[hooks] Learning init: ${initError instanceof Error ? initError.message : 'unknown'}`));
        }

        if (options.json) {
          // dreamTriggered/dreamReason retained for backwards-compat with
          // operator scripts; the kernel-side scheduler is the authoritative
          // trigger now (ADR-094).
          printJson({
            success: true,
            taskId: options.taskId,
            // null when no result was observed (#1493)
            taskSuccess: success,
            routingOutcomeObserved: observed !== null,
            outcomeObserved: observed !== null,
            outcomeBasis,
            bridgeKey,
            patternsLearned,
            dreamTriggered: false,
            // #1581: 'disabled-by-policy' while automatic dreams are off
            dreamReason: (await import('../../../learning/dream/dream-policy.js')).hookDreamReason(),
          });
        } else {
          printSuccess(`Task completed: ${options.taskId || 'unknown'}`);
          console.log(chalk.dim(`  Success: ${success === null ? 'not observed (pass --outcome success|failure to record one)' : success}`));
          if (patternsLearned > 0) {
            console.log(chalk.green(`  Patterns learned: ${patternsLearned}`));
          }
        }

        return;
      } catch (error) {
        if (options.json) {
          printJson({ success: false, error: error instanceof Error ? error.message : 'unknown' });
        }
        return;
      }
    });
}
