/**
 * Agentic QE v3 — OTel GenAI single-trial contract (ADR-135, #1719)
 *
 * `fromOtelGenAiSpans` maps exactly one trial. Before any step is built, this
 * module checks that the spans form one tree: a single trace ID, unique span
 * IDs, exactly one root, and every other span reachable from that root through
 * parent links. Ambiguous input (two trials concatenated, a foreign child, a
 * second root in the same trace, an orphan) is rejected with a typed
 * `OtelTrialImportError`, so a trial is never credited or failed for another
 * trial's tool calls.
 *
 * Incomplete exports are rejected rather than repaired: a child whose parent is
 * missing is an `orphan-span`. When the agent's root span itself has a parent
 * outside the export (a remote caller), pass `rootSpanId` to select it
 * explicitly; spans outside that root's subtree are still rejected.
 *
 * @module domains/agent-testing/otel-trial-validation
 */

import type { OtelGenAiSpan } from './otel-bridge.js';
import type { AgentTrialStatus } from './types.js';

export type OtelTrialImportErrorCode =
  | 'empty'
  | 'invalid-span'
  | 'duplicate-span-id'
  | 'mixed-trace'
  | 'missing-root'
  | 'multiple-roots'
  | 'orphan-span'
  | 'unreachable-span'
  | 'metadata-mismatch'
  | 'invalid-status';

/**
 * Raised when spans do not describe exactly one trial. This is an import
 * (infrastructure) failure, not evidence about the agent: callers must not
 * score it as a pass or a failure.
 */
export class OtelTrialImportError extends Error {
  readonly code: OtelTrialImportErrorCode;
  readonly spanIds: readonly string[];

  constructor(code: OtelTrialImportErrorCode, message: string, spanIds: readonly string[] = []) {
    super(`OTel trial import rejected (${code}): ${message}`);
    this.name = 'OtelTrialImportError';
    this.code = code;
    this.spanIds = spanIds;
  }
}

export interface SingleTrialExpectations {
  readonly caseId: string;
  readonly trialIndex?: number;
  /** Explicit trial root; required when the root's parent is outside the export. */
  readonly rootSpanId?: string;
}

export interface ValidatedOtelTrial {
  readonly root: OtelGenAiSpan;
  /** Every non-root span, all reachable from `root`. */
  readonly descendants: readonly OtelGenAiSpan[];
  /** Terminal trial status, resolved from the root span only (#1733). */
  readonly status: AgentTrialStatus;
}

const MAX_LISTED_IDS = 5;

function listIds(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_LISTED_IDS).map((id) => `"${id}"`).join(', ');
  return ids.length > MAX_LISTED_IDS ? `${shown} (+${ids.length - MAX_LISTED_IDS} more)` : shown;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function indexSpans(spans: readonly OtelGenAiSpan[]): Map<string, OtelGenAiSpan> {
  const byId = new Map<string, OtelGenAiSpan>();
  const duplicates = new Set<string>();
  for (const s of spans) {
    if (s === null || typeof s !== 'object' || !isNonEmptyString(s.spanId) || !isNonEmptyString(s.traceId)) {
      throw new OtelTrialImportError('invalid-span', 'every span needs a non-empty traceId and spanId');
    }
    if (s.attributes === null || typeof s.attributes !== 'object' || Array.isArray(s.attributes)) {
      throw new OtelTrialImportError('invalid-span', `span "${s.spanId}" has no attributes object`, [s.spanId]);
    }
    if (!Number.isFinite(s.startTimeUnixMs) || !Number.isFinite(s.endTimeUnixMs)) {
      throw new OtelTrialImportError('invalid-span', `span "${s.spanId}" needs finite start/end times`, [s.spanId]);
    }
    if (s.parentSpanId !== undefined && typeof s.parentSpanId !== 'string') {
      throw new OtelTrialImportError('invalid-span', `span "${s.spanId}" has a non-string parentSpanId`, [s.spanId]);
    }
    if (byId.has(s.spanId)) duplicates.add(s.spanId);
    byId.set(s.spanId, s);
  }
  if (duplicates.size > 0) {
    const ids = [...duplicates];
    throw new OtelTrialImportError('duplicate-span-id', `duplicate span IDs ${listIds(ids)}`, ids);
  }
  return byId;
}

function assertSingleTrace(spans: readonly OtelGenAiSpan[]): void {
  const traceIds = [...new Set(spans.map((s) => s.traceId))];
  if (traceIds.length > 1) {
    throw new OtelTrialImportError(
      'mixed-trace',
      `spans come from ${traceIds.length} traces (${listIds(traceIds)}); import one trial at a time`,
    );
  }
}

function selectRoot(spans: readonly OtelGenAiSpan[], byId: Map<string, OtelGenAiSpan>, rootSpanId?: string): OtelGenAiSpan {
  if (rootSpanId !== undefined) {
    const root = byId.get(rootSpanId);
    if (!root) {
      throw new OtelTrialImportError('missing-root', `rootSpanId "${rootSpanId}" is not in the span list`, [rootSpanId]);
    }
    return root;
  }
  const roots = spans.filter((s) => !s.parentSpanId);
  if (roots.length === 0) {
    throw new OtelTrialImportError(
      'missing-root',
      'no parentless span; pass rootSpanId if the trial root has a parent outside this export',
    );
  }
  if (roots.length > 1) {
    const ids = roots.map((r) => r.spanId);
    throw new OtelTrialImportError('multiple-roots', `found ${roots.length} root spans ${listIds(ids)}`, ids);
  }
  return roots[0];
}

function collectDescendants(
  spans: readonly OtelGenAiSpan[],
  byId: Map<string, OtelGenAiSpan>,
  root: OtelGenAiSpan,
): OtelGenAiSpan[] {
  const childrenOf = new Map<string, OtelGenAiSpan[]>();
  for (const s of spans) {
    if (s.spanId === root.spanId || !s.parentSpanId) continue;
    const list = childrenOf.get(s.parentSpanId);
    if (list) list.push(s);
    else childrenOf.set(s.parentSpanId, [s]);
  }

  const reached = new Set<string>([root.spanId]);
  const descendants: OtelGenAiSpan[] = [];
  const queue: string[] = [root.spanId];
  for (let head = 0; head < queue.length; head++) {
    for (const child of childrenOf.get(queue[head]) ?? []) {
      if (reached.has(child.spanId)) continue;
      reached.add(child.spanId);
      descendants.push(child);
      queue.push(child.spanId);
    }
  }

  const unreached = spans.filter((s) => !reached.has(s.spanId));
  if (unreached.length > 0) {
    const orphans = unreached.filter((s) => s.parentSpanId && !byId.has(s.parentSpanId));
    const bad = orphans.length > 0 ? orphans : unreached;
    const ids = bad.map((s) => s.spanId);
    throw new OtelTrialImportError(
      orphans.length > 0 ? 'orphan-span' : 'unreachable-span',
      orphans.length > 0
        ? `spans ${listIds(ids)} reference parents that are not in the export`
        : `spans ${listIds(ids)} are not reachable from root "${root.spanId}"`,
      ids,
    );
  }
  return descendants;
}

function assertMetadataMatchesRoot(root: OtelGenAiSpan, expected: SingleTrialExpectations): void {
  const rootCase = root.attributes['aqe.eval.case_id'];
  if (typeof rootCase === 'string' && rootCase !== expected.caseId) {
    throw new OtelTrialImportError(
      'metadata-mismatch',
      `caseId "${expected.caseId}" does not match root aqe.eval.case_id "${rootCase}"`,
      [root.spanId],
    );
  }
  const rootIndex = root.attributes['aqe.eval.trial_index'];
  if (expected.trialIndex !== undefined && typeof rootIndex === 'number' && rootIndex !== expected.trialIndex) {
    throw new OtelTrialImportError(
      'metadata-mismatch',
      `trialIndex ${expected.trialIndex} does not match root aqe.eval.trial_index ${rootIndex}`,
      [root.spanId],
    );
  }
}

const AQE_TRIAL_STATUSES: readonly AgentTrialStatus[] = ['completed', 'error', 'timeout', 'infra-error'];

/**
 * Resolves the trial's terminal status from the root span (#1733). The OTel
 * span code alone cannot say who is responsible for a failure, so an AQE
 * export also carries `aqe.eval.status`; when present it is authoritative, so
 * an `infra-error` (HTTP 429, upstream 5xx) or `timeout` survives the round
 * trip instead of collapsing to an agent `error`.
 *
 * - Attribute absent (generic OTel producers): legacy mapping, `ERROR` is
 *   `error` and anything else (`OK`, `UNSET`) is `completed`.
 * - `completed` must pair with `OK` or `UNSET` (OTel's default when the
 *   producer set no status). `error`, `timeout` and `infra-error` must pair
 *   with `ERROR`: an `UNSET` or `OK` root cannot vouch for a failure.
 * - A non-string or unknown value, or a pairing that contradicts the span
 *   code, is an `invalid-status` import error. The safe decoder turns it into
 *   an inconclusive `infra-error`, so it is never scored for or against the
 *   agent. Child spans are never consulted.
 */
function resolveRootStatus(root: OtelGenAiSpan): AgentTrialStatus {
  const code = root.statusCode;
  if (!Object.prototype.hasOwnProperty.call(root.attributes, 'aqe.eval.status')) {
    return code === 'ERROR' ? 'error' : 'completed';
  }
  const raw = root.attributes['aqe.eval.status'];
  const status = AQE_TRIAL_STATUSES.find((s) => s === raw);
  if (status === undefined) {
    throw new OtelTrialImportError(
      'invalid-status',
      typeof raw === 'string' ? 'root aqe.eval.status is not a known trial status' : 'root aqe.eval.status is not a string',
      [root.spanId],
    );
  }
  const consistent = status === 'completed' ? code === 'OK' || code === 'UNSET' : code === 'ERROR';
  if (!consistent) {
    throw new OtelTrialImportError(
      'invalid-status',
      `root aqe.eval.status "${status}" contradicts span status code ${String(code)}`,
      [root.spanId],
    );
  }
  return status;
}

/**
 * Validates that `spans` describe exactly one trial and returns its root and
 * descendants. Input order does not matter. Throws `OtelTrialImportError`.
 */
export function validateSingleOtelTrial(
  spans: readonly OtelGenAiSpan[],
  expected: SingleTrialExpectations,
): ValidatedOtelTrial {
  if (!Array.isArray(spans) || spans.length === 0) {
    throw new OtelTrialImportError('empty', 'fromOtelGenAiSpans requires at least one span');
  }
  const byId = indexSpans(spans);
  assertSingleTrace(spans);
  const root = selectRoot(spans, byId, expected.rootSpanId);
  const descendants = collectDescendants(spans, byId, root);
  assertMetadataMatchesRoot(root, expected);
  return { root, descendants, status: resolveRootStatus(root) };
}
