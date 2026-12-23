/**
 * Agentic QE v3 - Invocation-level view of a session journal (#1510)
 *
 * Derives pending and settled tool calls from matched start/terminal pairs.
 * A terminal record settles only the start that carries the same invocation
 * ID. Read-only: it inspects records and never initiates execution.
 *
 * - A start with no terminal is `pending` when the journal is complete after
 *   it, and `unknown` when evidence may be missing (a gap marker after the
 *   start, or a torn/incomplete tail).
 * - Duplicate starts, duplicate terminals, terminals with no start and records
 *   that contradict their start are reported as diagnostics; they never
 *   settle or reopen another call.
 * - Legacy (version 1) records carry no invocation ID and are counted as
 *   uncorrelated history.
 *
 * @module mcp/services/session-invocations
 */

import type { InvocationDisposition, SessionEntry } from './session-store';

// ============================================================================
// Types
// ============================================================================

export interface InvocationRef {
  invocationId: string;
  toolName?: string;
  /** Zero-based index of the start record in the inspected entries. */
  startPosition: number;
  /** Zero-based index of the terminal record, when one was seen. */
  terminalPosition?: number;
  disposition?: InvocationDisposition;
}

export type InvocationDiagnosticKind =
  | 'duplicate-start'
  | 'duplicate-terminal'
  | 'unpaired-terminal'
  | 'contradictory-terminal'
  | 'malformed';

export interface InvocationDiagnostic {
  kind: InvocationDiagnosticKind;
  position: number;
  invocationId?: string;
  /** True when a journal gap precedes the record, so a missing start may have been dropped. */
  afterGap?: boolean;
}

export interface InvocationSummary {
  /** Started, not settled, and the journal is complete after the start. */
  pending: InvocationRef[];
  /** Started, not settled, and a terminal may have been lost. */
  unknown: InvocationRef[];
  settled: InvocationRef[];
  counts: Record<InvocationDisposition, number>;
  /** Tool-call lifecycle records without an invocation ID (legacy history). */
  legacyUncorrelated: number;
  diagnostics: InvocationDiagnostic[];
  /** `idle` only when nothing is pending or unknown. */
  state: 'idle' | 'running' | 'unknown';
}

export interface SummarizeOptions {
  /**
   * False when the inspected entries may be missing records at the end (for
   * example a discarded torn tail). Unsettled starts then become `unknown`.
   */
  complete?: boolean;
}

const DISPOSITIONS: ReadonlySet<string> = new Set(['completed', 'cache-served', 'failed', 'error']);
const LIFECYCLE_TYPES: ReadonlySet<string> = new Set(['tool_call', 'tool_result', 'error']);

function isGapMarker(entry: SessionEntry): boolean {
  if (entry.type !== 'state_change' || !entry.result || typeof entry.result !== 'object') return false;
  return 'journalGap' in (entry.result as Record<string, unknown>);
}

function emptyCounts(): Record<InvocationDisposition, number> {
  return { completed: 0, 'cache-served': 0, failed: 0, error: 0 };
}

// ============================================================================
// Summary
// ============================================================================

interface OpenStart {
  ref: InvocationRef;
  gapsBefore: number;
}

/** Derive the invocation-level state of a journal from its records. */
export function summarizeInvocations(
  entries: ReadonlyArray<SessionEntry>,
  options: SummarizeOptions = {},
): InvocationSummary {
  const complete = options.complete !== false;
  const open = new Map<string, OpenStart>();
  const settled = new Map<string, InvocationRef>();
  const diagnostics: InvocationDiagnostic[] = [];
  const counts = emptyCounts();
  let legacyUncorrelated = 0;
  let gapsSeen = 0;

  entries.forEach((entry, position) => {
    if (isGapMarker(entry)) {
      gapsSeen++;
      return;
    }
    if (!LIFECYCLE_TYPES.has(entry.type)) return;
    const id = entry.invocationId;
    if (id === undefined) {
      if (entry.schemaVersion !== undefined && entry.schemaVersion >= 2) {
        diagnostics.push({ kind: 'malformed', position });
      } else {
        legacyUncorrelated++;
      }
      return;
    }
    if (typeof id !== 'string' || id.length === 0) {
      diagnostics.push({ kind: 'malformed', position });
      return;
    }

    if (entry.type === 'tool_call') {
      if (open.has(id) || settled.has(id)) {
        diagnostics.push({ kind: 'duplicate-start', position, invocationId: id });
        return;
      }
      open.set(id, { ref: { invocationId: id, toolName: entry.toolName, startPosition: position }, gapsBefore: gapsSeen });
      return;
    }

    // Terminal record.
    if (settled.has(id)) {
      diagnostics.push({ kind: 'duplicate-terminal', position, invocationId: id });
      return;
    }
    const start = open.get(id);
    if (!start) {
      diagnostics.push({ kind: 'unpaired-terminal', position, invocationId: id, ...(gapsSeen > 0 ? { afterGap: true } : {}) });
      return;
    }
    const disposition = entry.disposition;
    const expectedType = disposition === 'error' ? 'error' : 'tool_result';
    if (disposition === undefined || !DISPOSITIONS.has(disposition) || entry.type !== expectedType
      || (entry.toolName !== undefined && start.ref.toolName !== undefined && entry.toolName !== start.ref.toolName)) {
      diagnostics.push({ kind: 'contradictory-terminal', position, invocationId: id });
      return;
    }
    open.delete(id);
    const ref: InvocationRef = { ...start.ref, terminalPosition: position, disposition };
    settled.set(id, ref);
    counts[disposition]++;
  });

  const pending: InvocationRef[] = [];
  const unknown: InvocationRef[] = [];
  for (const { ref, gapsBefore } of open.values()) {
    // A gap after the start may have swallowed its terminal.
    if (!complete || gapsSeen > gapsBefore) unknown.push(ref);
    else pending.push(ref);
  }

  return {
    pending,
    unknown,
    settled: [...settled.values()],
    counts,
    legacyUncorrelated,
    diagnostics,
    state: unknown.length > 0 ? 'unknown' : pending.length > 0 ? 'running' : 'idle',
  };
}
