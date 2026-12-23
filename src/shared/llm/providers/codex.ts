/**
 * Agentic QE v3 — Codex CLI (subscription) Provider (ADR-123 / ADR-124 M3.5)
 *
 * Runs QE analysis on the user's ChatGPT subscription by shelling out to the
 * Codex CLI (`codex exec`) instead of calling the OpenAI API with a paid key.
 * The CLI authenticates with the user's existing ChatGPT login (~/.codex/auth.json)
 * and draws from the subscription allowance, so the worst case is "hit the plan
 * limit and pause" rather than a per-token bill. Mirrors the claude-code provider.
 *
 * WHY: gives AQE a cross-vendor (GPT-family) engine — used as a provider fallback
 * and, crucially, as an independent prosecutor/juror in qe-court (ADR-124), where
 * a non-Claude, non-Cognitum brain is the strongest form of writer≠juror.
 *
 * LOAD-BEARING: the child process env has OPENAI_API_KEY / CODEX_API_KEY stripped.
 * If present, the CLI could revert to API-key billing and this provider would be
 * a lie. `parity` test coverage asserts the strip.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LLMProvider,
  LLMProviderType,
  BillingMode,
  CodexConfig,
  Message,
  GenerateOptions,
  EmbedOptions,
  CompleteOptions,
  LLMResponse,
  EmbeddingResponse,
  CompletionResponse,
  HealthCheckResult,
  createLLMError,
} from '../interfaces';
import { TokenMetricsCollector } from '../../../learning/token-tracker.js';
import { buildCodexResult, parseCodexExecEvents, readCodexSession } from './codex-exec-output';

export type { CodexConfig };

/** Env vars whose presence could flip the CLI from subscription to API billing. */
export const API_BILLING_ENV_VARS = ['OPENAI_API_KEY', 'CODEX_API_KEY'] as const;

/** Sentinel meaning "let Codex use its own configured default model". */
export const CODEX_DEFAULT_MODEL = 'default';

/**
 * Default `codex exec` deadline (#1687). `codex exec` starts every MCP server in
 * ~/.codex/config.toml before it sends the prompt; on a machine with many
 * servers that alone was measured at ~400 s, and the process then took ~110 s
 * more to exit. The old 180 s default killed such runs before the model was
 * ever called. 10 minutes covers that measured worst case and is still bounded.
 */
export const DEFAULT_CODEX_TIMEOUT_MS = 600_000;

/** Env override for the default deadline, in ms (positive integer). */
export const CODEX_TIMEOUT_ENV_VAR = 'AQE_CODEX_TIMEOUT_MS';

/**
 * Parse a positive integer millisecond value from the environment. Returns
 * undefined for unset, non-numeric, zero or negative values, so a typo falls
 * back to the configured default instead of disabling the deadline.
 */
export function parseCodexTimeoutEnv(value: string | undefined): number | undefined {
  if (value === undefined || !/^\s*\d+\s*$/.test(value)) return undefined;
  const ms = Number.parseInt(value, 10);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

export const DEFAULT_CODEX_CONFIG: CodexConfig = {
  model: CODEX_DEFAULT_MODEL,
  maxTokens: 4096,
  temperature: 0.7,
  timeoutMs: DEFAULT_CODEX_TIMEOUT_MS,
  maxRetries: 1,
  binaryPath: 'codex',
  maxConcurrency: 2,
};

export class CodexProvider implements LLMProvider {
  readonly type: LLMProviderType = 'codex';
  readonly name: string = 'Codex CLI (subscription)';
  readonly billingMode: BillingMode = 'subscription';

  private config: CodexConfig;
  private requestId = 0;
  private availabilityCache?: { at: number; available: boolean };
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(config: Partial<CodexConfig> = {}) {
    this.config = { ...DEFAULT_CODEX_CONFIG, ...config };
    const envConc = Number.parseInt(process.env.AQE_CODEX_CONCURRENCY ?? '', 10);
    if (Number.isFinite(envConc) && envConc > 0) {
      this.config.maxConcurrency = envConc;
    }
    const envTimeout = parseCodexTimeoutEnv(process.env[CODEX_TIMEOUT_ENV_VAR]);
    if (envTimeout !== undefined) {
      this.config.timeoutMs = envTimeout;
    }
  }

  /** Deadline for one `codex exec` call: per-call option, then config/env, then default. */
  resolveTimeoutMs(options?: { timeoutMs?: number }): number {
    return options?.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_CODEX_TIMEOUT_MS;
  }

  async isAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.availabilityCache && now - this.availabilityCache.at < 60_000) {
      return this.availabilityCache.available;
    }
    let available = false;
    try {
      const { code } = await this.runProcess(['--version'], undefined, undefined, 5000);
      available = code === 0;
    } catch {
      available = false;
    }
    this.availabilityCache = { at: now, available };
    return available;
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const start = Date.now();
    const available = await this.isAvailable();
    const latencyMs = Date.now() - start;
    if (!available) {
      return {
        healthy: false,
        latencyMs,
        error:
          `Codex CLI ("${this.config.binaryPath}") not found or not runnable. ` +
          `Install Codex and log in with your ChatGPT account (\`codex login\`).`,
      };
    }
    return {
      healthy: true,
      latencyMs,
      models: this.getSupportedModels(),
      details: { binaryPath: this.config.binaryPath, billing: 'subscription' },
    };
  }

  async generate(
    input: string | Message[],
    options?: GenerateOptions
  ): Promise<LLMResponse> {
    const model = options?.model ?? this.config.model ?? CODEX_DEFAULT_MODEL;
    const requestId = `codex-${++this.requestId}-${Date.now()}`;
    const { prompt } = this.flatten(input, options?.systemPrompt);

    // `codex exec` is agentic; keep it read-only and non-interactive. The final
    // assistant message comes from -o <file>; --json puts the event stream on
    // stdout so usage, tool calls and the thread id can be read (#1550).
    const tmp = mkdtempSync(join(tmpdir(), 'aqe-codex-'));
    const outFile = join(tmp, 'last-message.txt');
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--sandbox', 'read-only',
      '--json',
      '-o', outFile,
    ];
    if (model && model !== CODEX_DEFAULT_MODEL) {
      args.push('-m', model);
    }

    const start = Date.now();
    const timeoutMs = this.resolveTimeoutMs(options);

    try {
      const { code, stdout, stderr } = await this.withConcurrency(() =>
        this.runProcess(args, prompt, undefined, timeoutMs)
      );
      const latencyMs = Date.now() - start;

      let content = '';
      try {
        content = readFileSync(outFile, 'utf8').trim();
      } catch {
        content = '';
      }

      if (code !== 0 && !content) {
        throw this.classifyError(stderr || `codex exited with code ${code}`, model);
      }

      // Usage and tool calls from the --json events; the served model from the
      // session log Codex writes for the thread. Falls back to a labelled
      // ~4 chars/token estimate only when the host reported no usage at all.
      const events = parseCodexExecEvents(stdout);
      const session = events.threadId
        ? readCodexSession(events.threadId, [new Date(start), new Date()])
        : null;
      const requested = model && model !== CODEX_DEFAULT_MODEL ? model : null;
      const { usage, model: reportedModel, host } = buildCodexResult(
        events,
        session,
        requested,
        prompt,
        content
      );

      TokenMetricsCollector.recordTokenUsage(
        requestId,
        'codex-provider',
        'llm',
        'generate',
        {
          inputTokens: usage.promptTokens,
          outputTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          estimatedCostUsd: 0,
        }
      );

      return {
        content,
        model: reportedModel,
        provider: 'codex',
        usage,
        // Subscription billing: marginal cost is $0 and we know it authoritatively.
        cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: 'USD', source: 'provider-receipt' },
        latencyMs,
        finishReason: 'stop',
        cached: false,
        requestId,
        host,
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  async embed(_text: string, _options?: EmbedOptions): Promise<EmbeddingResponse> {
    throw createLLMError(
      'Codex provider does not support embeddings. Use openai, ollama, or cognitum.',
      'MODEL_NOT_FOUND',
      { provider: 'codex', retryable: false }
    );
  }

  async complete(prompt: string, options?: CompleteOptions): Promise<CompletionResponse> {
    const response = await this.generate(prompt, {
      model: options?.model,
      temperature: options?.temperature ?? 0.2,
      maxTokens: options?.maxTokens ?? 256,
    });
    return {
      completion: response.content,
      model: response.model,
      provider: 'codex',
      usage: response.usage,
      latencyMs: response.latencyMs,
      cached: response.cached,
    };
  }

  getConfig(): CodexConfig {
    return { ...this.config };
  }

  getSupportedModels(): string[] {
    // Informational only — not used to validate. Codex resolves the concrete
    // model from its profile/login and validates any id passed via -m itself.
    // `default` = whatever the CLI is configured to.
    return [CODEX_DEFAULT_MODEL, 'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.3-codex'];
  }

  getCostPerToken(): { input: number; output: number } {
    return { input: 0, output: 0 };
  }

  async dispose(): Promise<void> {
    // No persistent resources.
  }

  // -- internals -------------------------------------------------------------

  private flatten(
    input: string | Message[],
    systemPromptOpt?: string
  ): { prompt: string } {
    if (typeof input === 'string') {
      return { prompt: systemPromptOpt ? `${systemPromptOpt}\n\n${input}` : input };
    }
    const systemParts = input.filter((m) => m.role === 'system').map((m) => m.content);
    if (systemPromptOpt) systemParts.unshift(systemPromptOpt);
    const convo = input
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
      .join('\n\n');
    const preamble = systemParts.length > 0 ? `${systemParts.join('\n\n')}\n\n` : '';
    return { prompt: `${preamble}${convo}` };
  }

  private classifyError(message: string, model: string) {
    const lower = message.toLowerCase();
    if (
      lower.includes('rate limit') ||
      lower.includes('usage limit') ||
      lower.includes('429') ||
      lower.includes('quota')
    ) {
      return createLLMError(message, 'RATE_LIMITED', {
        provider: 'codex',
        model,
        retryable: true,
        retryAfterMs: 60_000,
      });
    }
    return createLLMError(message, 'PROVIDER_UNAVAILABLE', {
      provider: 'codex',
      model,
      retryable: true,
    });
  }

  /**
   * Build the child env with API-billing keys stripped (LOAD-BEARING).
   * Exported logic tested by parity/env-strip tests.
   */
  static childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...base };
    for (const key of API_BILLING_ENV_VARS) {
      delete env[key];
    }
    return env;
  }

  private runProcess(
    args: string[],
    stdin: string | undefined,
    _unused: undefined,
    timeoutMs: number
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.config.binaryPath ?? 'codex', args, {
        env: CodexProvider.childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(
          createLLMError('codex exec timed out', 'TIMEOUT', {
            provider: 'codex',
            retryable: true,
          })
        );
      }, timeoutMs);

      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          createLLMError(`Failed to spawn codex: ${err.message}`, 'PROVIDER_UNAVAILABLE', {
            provider: 'codex',
            retryable: false,
            cause: err,
          })
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 0, stdout, stderr });
      });

      // EPIPE guard: if codex exits before reading stdin (e.g. not logged in),
      // the write/end can emit 'error' on the stdin stream. Without a listener
      // Node throws an uncaught exception that crashes the calling process. The
      // 'close'/'error' handlers above already capture the real outcome.
      child.stdin.on('error', () => { /* swallow EPIPE — outcome handled via close/error */ });
      try {
        if (stdin !== undefined) {
          child.stdin.write(stdin);
        }
        child.stdin.end();
      } catch {
        /* stream already torn down — the process handlers report the failure */
      }
    });
  }

  /** Simple semaphore so we don't spawn unbounded `codex` subprocesses. */
  private async withConcurrency<T>(fn: () => Promise<T>): Promise<T> {
    const limit = this.config.maxConcurrency ?? 2;
    if (this.active >= limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}
