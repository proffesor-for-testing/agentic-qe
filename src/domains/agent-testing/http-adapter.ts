/**
 * Agentic QE v3 — HTTP AgentTargetAdapter (ADR-135)
 *
 * Invokes external HTTP/JSON agent endpoints. Maps HTTP 429/502/503/504 and
 * network unavailability to `status: 'infra-error'` (model-change-eval-plan.md A28).
 *
 * @module domains/agent-testing/http-adapter
 */

import { randomUUID } from 'node:crypto';
import {
  combineSignals,
  isAbortError,
  normalizeSteps,
  validateInvocationRequest,
} from './adapter-helpers.js';
import type { InProcessAgentOutput } from './adapters.js';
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

export interface HttpAgentResponseBody {
  readonly output?: string;
  readonly finalOutput?: string;
  readonly steps?: readonly Partial<AgentTrajectoryStep>[];
  readonly environment?: AgentEnvironmentSnapshot;
  readonly usage?: Partial<AgentExecutionUsage>;
  readonly error?: string;
}

export interface HttpAgentAdapterConfig {
  readonly id: string;
  readonly endpointUrl: string;
  readonly healthUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly defaultTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly mapRequest?: (request: AgentInvocationRequest) => Record<string, unknown>;
  readonly mapResponse?: (body: unknown) => InProcessAgentOutput;
  readonly capabilities?: Partial<AgentTargetCapabilities>;
}

const TRANSIENT_INFRA_STATUS_CODES = new Set([429, 502, 503, 504]);

/** Strips credentials, query string and fragment so tokens in URLs never reach error strings. */
export function redactUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}${u.pathname}${u.search || u.hash ? '?[redacted]' : ''}`;
  } catch {
    return '[unparseable url]';
  }
}

/**
 * Usage in an HTTP response body is self-reported by the agent under test, so
 * it is labelled host-reported / host-output, never provider-reported.
 */
function labelSelfReportedUsage(usage: Partial<AgentExecutionUsage> | undefined): Partial<AgentExecutionUsage> {
  if (!usage) return {};
  return {
    ...usage,
    tokenSource: 'host-reported',
    costSource: 'host-reported',
    ...(usage.servedModel ? { servedModelSource: 'host-output' as const } : {}),
  };
}

function assertValidHttpUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL: ${redactUrl(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https protocol: ${parsed.protocol}`);
  }
  return parsed;
}

export class HttpAgentAdapter implements AgentTargetAdapter {
  readonly id: string;
  readonly kind: AgentTargetKind = 'http-endpoint';
  readonly capabilities: AgentTargetCapabilities;
  private readonly endpointUrl: string;
  private readonly healthUrl?: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly mapRequest: (request: AgentInvocationRequest) => Record<string, unknown>;
  private readonly mapResponse: (body: unknown) => InProcessAgentOutput;

  constructor(config: HttpAgentAdapterConfig) {
    if (!config.id || config.id.trim().length === 0) {
      throw new Error('HttpAgentAdapter requires a non-empty id');
    }
    assertValidHttpUrl(config.endpointUrl, 'HttpAgentAdapter.endpointUrl');
    if (config.healthUrl) {
      assertValidHttpUrl(config.healthUrl, 'HttpAgentAdapter.healthUrl');
    }
    this.id = config.id;
    this.endpointUrl = config.endpointUrl;
    this.healthUrl = config.healthUrl;
    this.headers = config.headers ?? {};
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.mapRequest =
      config.mapRequest ??
      ((req) => ({
        caseId: req.caseId,
        trialIndex: req.trialIndex,
        prompt: req.prompt,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ...(req.conversationHistory ? { conversationHistory: req.conversationHistory } : {}),
        ...(req.allowedTools ? { allowedTools: req.allowedTools } : {}),
        ...(req.maxSteps !== undefined ? { maxSteps: req.maxSteps } : {}),
        ...(req.metadata ? { metadata: req.metadata } : {}),
      }));
    this.mapResponse =
      config.mapResponse ??
      ((raw) => {
        const body = (raw ?? {}) as HttpAgentResponseBody;
        return {
          steps: body.steps ?? [],
          finalOutput: body.finalOutput ?? body.output ?? '',
          ...(body.environment ? { environment: body.environment } : {}),
          ...(body.usage ? { usage: labelSelfReportedUsage(body.usage) } : {}),
          ...(body.error ? { error: body.error, status: 'error' as const } : {}),
        };
      });
    this.capabilities = {
      multiTurn: config.capabilities?.multiTurn ?? true,
      toolUse: config.capabilities?.toolUse ?? true,
      mcpSupport: config.capabilities?.mcpSupport ?? false,
      sandboxed: config.capabilities?.sandboxed ?? false,
      streamingTraces: config.capabilities?.streamingTraces ?? false,
    };
  }

  /** Removes raw endpoint/health URLs (which may carry query tokens) from error text. */
  private scrub(message: string): string {
    let out = message;
    for (const url of [this.endpointUrl, this.healthUrl]) {
      if (url) out = out.split(url).join(redactUrl(url));
    }
    return out;
  }

  async healthCheck(): Promise<AgentTargetHealth> {
    const checkedAt = new Date().toISOString();
    if (!this.healthUrl) {
      return { healthy: true, checkedAt };
    }
    try {
      const res = await this.fetchImpl(this.healthUrl, {
        method: 'GET',
        headers: this.headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        return { healthy: false, checkedAt, reason: `Health endpoint returned HTTP ${res.status}` };
      }
      return { healthy: true, checkedAt };
    } catch (err) {
      return {
        healthy: false,
        checkedAt,
        reason: this.scrub(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async invoke(request: AgentInvocationRequest, parentSignal?: AbortSignal): Promise<AgentTrialTrajectory> {
    validateInvocationRequest(request);
    const trialId = randomUUID();
    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const { signal, cleanup } = combineSignals(parentSignal, timeoutMs);

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.headers },
        body: JSON.stringify(this.mapRequest(request)),
        signal,
      });

      const latencyMs = Math.max(0, Date.now() - startMs);
      if (TRANSIENT_INFRA_STATUS_CODES.has(response.status)) {
        return {
          schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
          trialId,
          caseId: request.caseId,
          trialIndex: request.trialIndex,
          targetId: this.id,
          startedAt,
          completedAt: new Date().toISOString(),
          status: 'infra-error',
          steps: [],
          finalOutput: '',
          usage: { latencyMs, host: this.id },
          error: `Transient upstream HTTP ${response.status} from ${redactUrl(this.endpointUrl)}`,
        };
      }

      if (!response.ok) {
        return {
          schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
          trialId,
          caseId: request.caseId,
          trialIndex: request.trialIndex,
          targetId: this.id,
          startedAt,
          completedAt: new Date().toISOString(),
          status: 'error',
          steps: [],
          finalOutput: '',
          usage: { latencyMs, host: this.id },
          error: `HTTP ${response.status} from ${redactUrl(this.endpointUrl)}`,
        };
      }

      const body = await response.json();
      const mapped = this.mapResponse(body);
      // Budgets use measured wall time (request sent -> body parsed), never the agent's own claim.
      const measuredLatencyMs = Math.max(0, Date.now() - startMs);
      const reportedLatency = mapped.usage?.latencyMs;
      return {
        schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
        trialId,
        caseId: request.caseId,
        trialIndex: request.trialIndex,
        targetId: this.id,
        startedAt,
        completedAt: new Date().toISOString(),
        status: mapped.status ?? 'completed',
        steps: normalizeSteps(mapped.steps),
        finalOutput: mapped.finalOutput,
        ...(mapped.environment ? { environment: mapped.environment } : {}),
        usage: {
          ...mapped.usage,
          latencyMs: measuredLatencyMs,
          host: mapped.usage?.host ?? this.id,
        },
        ...(mapped.error ? { error: mapped.error } : {}),
        ...(typeof reportedLatency === 'number' ? { metadata: { agentReportedLatencyMs: reportedLatency } } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const status: AgentTrialStatus = isAbortError(err) ? 'timeout' : 'infra-error';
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
        error: this.scrub(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      cleanup();
    }
  }
}
