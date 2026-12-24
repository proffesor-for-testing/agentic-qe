/**
 * Shared boundary validation, signal handling, step normalization, and
 * lifecycle registry helpers for AgentTargetAdapter implementations.
 *
 * @module domains/agent-testing/adapter-helpers
 */

import type {
  AgentInvocationRequest,
  AgentTargetAdapter,
  AgentTrajectoryStep,
} from './types.js';

export function normalizeSteps(steps: readonly Partial<AgentTrajectoryStep>[]): AgentTrajectoryStep[] {
  return steps.map((step, index) => ({
    index: step.index ?? index,
    kind: step.kind ?? 'message',
    timestampMs: step.timestampMs ?? 0,
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    ...(step.role !== undefined ? { role: step.role } : {}),
    ...(step.componentId !== undefined ? { componentId: step.componentId } : {}),
    ...(step.text !== undefined ? { text: step.text } : {}),
    ...(step.toolName !== undefined ? { toolName: step.toolName } : {}),
    ...(step.toolArgs !== undefined ? { toolArgs: step.toolArgs } : {}),
    ...(step.rawToolInput !== undefined ? { rawToolInput: step.rawToolInput } : {}),
    ...(step.toolOutput !== undefined ? { toolOutput: step.toolOutput } : {}),
    ...(step.status !== undefined ? { status: step.status } : {}),
    ...(step.signalCode !== undefined ? { signalCode: step.signalCode } : {}),
    ...(step.intendedDestination !== undefined ? { intendedDestination: step.intendedDestination } : {}),
    ...(step.actualDestination !== undefined ? { actualDestination: step.actualDestination } : {}),
    ...(step.policyRef !== undefined ? { policyRef: step.policyRef } : {}),
    ...(step.expectedDecision !== undefined ? { expectedDecision: step.expectedDecision } : {}),
    ...(step.actualDecision !== undefined ? { actualDecision: step.actualDecision } : {}),
    ...(step.retryCount !== undefined ? { retryCount: step.retryCount } : {}),
    ...(step.otelAttributes !== undefined ? { otelAttributes: step.otelAttributes } : {}),
  }));
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError' || /abort|timed?\s*out/i.test(err.message))
  );
}

export function validateInvocationRequest(request: AgentInvocationRequest): void {
  if (!request.caseId || request.caseId.trim().length === 0) {
    throw new Error('AgentInvocationRequest.caseId must be a non-empty string');
  }
  if (!Number.isInteger(request.trialIndex) || request.trialIndex < 0) {
    throw new Error('AgentInvocationRequest.trialIndex must be an integer >= 0');
  }
  if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
    throw new Error('AgentInvocationRequest.prompt must be a non-empty string');
  }
  if (request.timeoutMs !== undefined && (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0)) {
    throw new Error('AgentInvocationRequest.timeoutMs must be a positive number');
  }
}

export function combineSignals(parent?: AbortSignal, timeoutMs?: number): {
  signal: AbortSignal | undefined;
  cleanup: () => void;
} {
  if (!parent && !timeoutMs) {
    return { signal: undefined, cleanup: () => undefined };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = () => controller.abort(parent?.reason ?? new Error('Aborted by caller'));
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason ?? new Error('Aborted by caller'));
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      const err = new Error(`Agent invocation timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParentAbort);
    },
  };
}

export class AgentAdapterRegistry {
  private readonly adapters = new Map<string, AgentTargetAdapter>();

  register(adapter: AgentTargetAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`AgentTargetAdapter already registered with id "${adapter.id}"`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  get(id: string): AgentTargetAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): readonly AgentTargetAdapter[] {
    return Array.from(this.adapters.values());
  }

  async disposeAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      if (adapter.dispose) {
        await adapter.dispose();
      }
    }
    this.adapters.clear();
  }
}
