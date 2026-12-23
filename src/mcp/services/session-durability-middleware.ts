/**
 * Agentic QE v3 - Session Durability Middleware
 *
 * IMP-04: Transcript-First Session Durability
 * Journals the lifecycle of every admitted MCP tool call into the SessionStore.
 *
 * #1510: each admitted call carries an opaque, server-generated invocation ID.
 * The start record is written by a pre-hook (which also runs on the cache
 * path, before the cache lookup). The terminal record is written by the
 * protocol server at the response boundary, after the response has been
 * classified, so a cache hit, a domain failure, a thrown error and a
 * serialization failure each settle exactly the call they belong to. The
 * journal state is derived from the set of still-pending invocations: a result
 * writes `idle` only when no other admitted call is outstanding.
 *
 * Calls refused before admission (unknown tool, loop-detection block) are not
 * journaled: they never reach the pre-hooks and get no invocation ID.
 *
 * @module mcp/services/session-durability-middleware
 */

import { randomUUID } from 'crypto';
import type { ToolMiddleware, ToolCallContext } from '../middleware/middleware-chain';
import {
  SESSION_ENTRY_SCHEMA_VERSION,
  type InvocationDisposition,
  type SessionStore,
} from './session-store';

// ============================================================================
// Types
// ============================================================================

/** Terminal outcome of one admitted call, classified at the response boundary. */
export interface InvocationOutcome {
  disposition: InvocationDisposition;
  /** Result value the response was built from (completed / cache-served / failed). */
  result?: unknown;
  /** The thrown error (disposition 'error'). */
  error?: Error;
  /** Distinguishes a serialization failure from a thrown handler/middleware error. */
  errorKind?: 'thrown' | 'serialization';
}

type JournalSink = Pick<SessionStore, 'append'>;

// ============================================================================
// Invocation Recorder
// ============================================================================

/**
 * Writes correlated start/terminal records and tracks which admitted calls are
 * still pending. A terminal settles only its own start; a second terminal for
 * the same invocation, or one for an invocation never started, is not written.
 */
export class SessionInvocationRecorder {
  private readonly pending = new Map<string, string>();
  private readonly disabled: boolean;
  private settleWarned = false;

  constructor(private readonly store: JournalSink) {
    this.disabled = process.env.AQE_SESSION_DURABILITY === 'false';
  }

  /**
   * Journal the start of an admitted call. A store failure propagates, so a
   * call whose start could not be journaled is not tracked as pending.
   */
  begin(context: ToolCallContext & { invocationId: string }): void {
    if (this.disabled) return;
    if (this.pending.has(context.invocationId)) return;
    this.store.append({
      schemaVersion: SESSION_ENTRY_SCHEMA_VERSION,
      invocationId: context.invocationId,
      timestamp: context.timestamp,
      type: 'tool_call',
      toolName: context.toolName,
      params: context.params,
      state: 'running',
    });
    this.pending.set(context.invocationId, context.toolName);
  }

  /**
   * Journal the terminal record of a pending call. Returns false when nothing
   * was written (disabled, unknown or already-settled invocation, or a store
   * failure). Never throws: the response has already been decided.
   */
  settle(invocationId: string | undefined, outcome: InvocationOutcome): boolean {
    if (this.disabled || !invocationId) return false;
    const toolName = this.pending.get(invocationId);
    if (toolName === undefined) return false;
    this.pending.delete(invocationId);

    const isError = outcome.disposition === 'error';
    const state = this.pending.size > 0 ? 'running' : isError ? 'requires_action' : 'idle';
    const result = isError
      ? {
        message: outcome.error?.message ?? 'Tool execution failed',
        stack: outcome.error?.stack,
        kind: outcome.errorKind ?? 'thrown',
      }
      : outcome.result;
    try {
      this.store.append({
        schemaVersion: SESSION_ENTRY_SCHEMA_VERSION,
        invocationId,
        timestamp: Date.now(),
        type: isError ? 'error' : 'tool_result',
        toolName,
        result,
        state,
        disposition: outcome.disposition,
      });
      return true;
    } catch (error) {
      if (!this.settleWarned) {
        this.settleWarned = true;
        console.error(`[AQE] WARN session journal: terminal record not written: ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }

  /** Number of admitted calls with a start record and no terminal yet. */
  pendingCount(): number {
    return this.pending.size;
  }
}

// ============================================================================
// Middleware Factory
// ============================================================================

/**
 * Creates the pre-hook middleware (priority 50) that journals the start of
 * every admitted call. Terminal records are written by the protocol server
 * through `recorder.settle()` at the response boundary.
 */
export function createSessionDurabilityMiddleware(recorder: SessionInvocationRecorder): ToolMiddleware {
  return {
    name: 'session-durability',
    priority: 50,

    async preToolCall(context: ToolCallContext): Promise<ToolCallContext> {
      const admitted = context.invocationId ? context : { ...context, invocationId: randomUUID() };
      recorder.begin(admitted as ToolCallContext & { invocationId: string });
      return admitted;
    },
  };
}
