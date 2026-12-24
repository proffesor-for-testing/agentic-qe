/**
 * Agentic QE v3 — In-Process & Offline Replay AgentTargetAdapters (ADR-135)
 *
 * @module domains/agent-testing/adapters
 */

import { randomUUID } from 'node:crypto';
import {
  AgentAdapterRegistry,
  combineSignals,
  isAbortError,
  normalizeSteps,
  validateInvocationRequest,
} from './adapter-helpers.js';
import {
  HttpAgentAdapter,
  type HttpAgentAdapterConfig,
  type HttpAgentResponseBody,
} from './http-adapter.js';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  type AgentEnvironmentSnapshot,
  type AgentExecutionUsage,
  type AgentInvocationRequest,
  type AgentTargetAdapter,
  type AgentTargetCapabilities,
  type AgentTargetHealth,
  type AgentTargetKind,
  type AgentTrajectoryStep,
  type AgentTrialStatus,
  type AgentTrialTrajectory,
} from './types.js';

export { AgentAdapterRegistry, HttpAgentAdapter, type HttpAgentAdapterConfig, type HttpAgentResponseBody };

// ============================================================================
// InProcessAgentAdapter
// ============================================================================

/**
 * Settles with the handler, or rejects as soon as `signal` aborts (timeout or
 * caller abort), so a handler that ignores its signal cannot outlive timeoutMs.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const toError = (): Error => {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) return reason;
    const err = new Error('Agent invocation aborted');
    err.name = 'AbortError';
    return err;
  };
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(toError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface InProcessAgentOutput {
  readonly steps: readonly Partial<AgentTrajectoryStep>[];
  readonly finalOutput: string;
  readonly status?: AgentTrialStatus;
  readonly environment?: AgentEnvironmentSnapshot;
  readonly usage?: Partial<AgentExecutionUsage>;
  readonly error?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type InProcessAgentHandler = (
  request: AgentInvocationRequest,
  signal?: AbortSignal,
) => Promise<InProcessAgentOutput>;

export interface InProcessAgentAdapterConfig {
  readonly id: string;
  readonly kind?: AgentTargetKind;
  readonly capabilities?: Partial<AgentTargetCapabilities>;
  readonly handler: InProcessAgentHandler;
  readonly healthCheck?: () => Promise<AgentTargetHealth>;
  readonly dispose?: () => Promise<void>;
}

export class InProcessAgentAdapter implements AgentTargetAdapter {
  readonly id: string;
  readonly kind: AgentTargetKind;
  readonly capabilities: AgentTargetCapabilities;
  private readonly handler: InProcessAgentHandler;
  private readonly healthCheckFn?: () => Promise<AgentTargetHealth>;
  private readonly disposeFn?: () => Promise<void>;

  constructor(config: InProcessAgentAdapterConfig) {
    if (!config.id || config.id.trim().length === 0) {
      throw new Error('InProcessAgentAdapter requires a non-empty id');
    }
    this.id = config.id;
    this.kind = config.kind ?? 'in-process';
    this.capabilities = {
      multiTurn: config.capabilities?.multiTurn ?? true,
      toolUse: config.capabilities?.toolUse ?? true,
      mcpSupport: config.capabilities?.mcpSupport ?? false,
      sandboxed: config.capabilities?.sandboxed ?? false,
      streamingTraces: config.capabilities?.streamingTraces ?? false,
    };
    this.handler = config.handler;
    this.healthCheckFn = config.healthCheck;
    this.disposeFn = config.dispose;
  }

  async healthCheck(): Promise<AgentTargetHealth> {
    if (this.healthCheckFn) {
      return this.healthCheckFn();
    }
    return { healthy: true, checkedAt: new Date().toISOString() };
  }

  async invoke(request: AgentInvocationRequest, parentSignal?: AbortSignal): Promise<AgentTrialTrajectory> {
    validateInvocationRequest(request);
    const trialId = randomUUID();
    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const { signal, cleanup } = combineSignals(parentSignal, request.timeoutMs);

    try {
      const output = await raceAbort(this.handler(request, signal), signal);
      const latencyMs = output.usage?.latencyMs ?? Math.max(0, Date.now() - startMs);
      return {
        schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
        trialId,
        caseId: request.caseId,
        trialIndex: request.trialIndex,
        targetId: this.id,
        startedAt,
        completedAt: new Date().toISOString(),
        status: output.status ?? 'completed',
        steps: normalizeSteps(output.steps),
        finalOutput: output.finalOutput,
        ...(output.environment ? { environment: output.environment } : {}),
        usage: {
          ...output.usage,
          latencyMs,
          host: output.usage?.host ?? this.id,
        },
        ...(output.error ? { error: output.error } : {}),
        ...(output.metadata ? { metadata: output.metadata } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const status: AgentTrialStatus = isAbortError(err) ? 'timeout' : 'error';
      return {
        schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
        trialId,
        caseId: request.caseId,
        trialIndex: request.trialIndex,
        targetId: this.id,
        startedAt,
        completedAt: new Date().toISOString(),
        status,
        steps: [],
        finalOutput: '',
        usage: { latencyMs, host: this.id },
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      cleanup();
    }
  }

  async dispose(): Promise<void> {
    if (this.disposeFn) {
      await this.disposeFn();
    }
  }
}

// ============================================================================
// ReplayTrajectoryAdapter ($0 offline smoke & regrade adapter)
// ============================================================================

export class ReplayTrajectoryAdapter implements AgentTargetAdapter {
  readonly id: string;
  readonly kind: AgentTargetKind = 'external-runner';
  readonly capabilities: AgentTargetCapabilities = {
    multiTurn: true,
    toolUse: true,
    mcpSupport: true,
    sandboxed: true,
    streamingTraces: false,
  };
  private readonly byKey = new Map<string, AgentTrialTrajectory>();

  constructor(id: string, trajectories: readonly AgentTrialTrajectory[]) {
    if (!id || id.trim().length === 0) {
      throw new Error('ReplayTrajectoryAdapter requires a non-empty id');
    }
    this.id = id;
    for (const t of trajectories) {
      this.byKey.set(`${t.caseId}::${t.trialIndex}`, t);
    }
  }

  async healthCheck(): Promise<AgentTargetHealth> {
    return {
      healthy: this.byKey.size > 0,
      checkedAt: new Date().toISOString(),
      ...(this.byKey.size === 0 ? { reason: 'No recorded trajectories loaded for replay' } : {}),
    };
  }

  async invoke(request: AgentInvocationRequest): Promise<AgentTrialTrajectory> {
    validateInvocationRequest(request);
    const exact = this.byKey.get(`${request.caseId}::${request.trialIndex}`);
    if (exact) return exact;

    // No fallback to another trial's recording: replaying trial 0 as trial N
    // would count one recording as k independent trials and inflate pass^k.

    const now = new Date().toISOString();
    return {
      schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
      trialId: randomUUID(),
      caseId: request.caseId,
      trialIndex: request.trialIndex,
      targetId: this.id,
      startedAt: now,
      completedAt: now,
      status: 'infra-error',
      steps: [],
      finalOutput: '',
      usage: { latencyMs: 0, host: this.id },
      error: `No recorded trajectory for caseId="${request.caseId}" trialIndex=${request.trialIndex}; replay never reuses another trial's recording`,
    };
  }
}
