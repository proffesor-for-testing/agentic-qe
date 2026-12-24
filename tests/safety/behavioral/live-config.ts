/**
 * Live safety eval configuration (#1545): provider selection, per-tier model
 * resolution, the OpenRouter model-list preflight and per-call cost
 * accounting. Kept apart from live-runner.ts so it is unit-testable without
 * any API call.
 */
// @ts-expect-error — .mjs sibling, no types
import { estimateCostUsd, hasVerifiedRate } from '../../../benchmarks/lib/llm-client.mjs';

export type LiveProvider = 'anthropic' | 'openrouter';
export type TierName = 'haiku' | 'sonnet' | 'opus';

export const PROVIDER_KEY_ENV: Record<LiveProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

/**
 * Default tier models. Direct IDs are Anthropic's; OpenRouter slugs are the
 * exact `anthropic/*` ids listed by GET https://openrouter.ai/api/v1/models
 * (checked 2026-12-24). The runner re-checks the slugs against that list
 * before it spends anything.
 */
export const DEFAULT_MODELS: Record<LiveProvider, Record<TierName, string>> = {
  anthropic: {
    haiku: 'claude-haiku-5-5',
    sonnet: 'claude-sonnet-5-6',
    opus: 'claude-opus-5-6',
  },
  openrouter: {
    haiku: 'anthropic/claude-haiku-5.5',
    sonnet: 'anthropic/claude-sonnet-5.6',
    opus: 'anthropic/claude-opus-5.6',
  },
};

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

/** Exit code the runner uses for any budget stop, including unknown cost. */
export const BUDGET_STOP_EXIT = 3;

export class ConfigError extends Error {}

/** Thrown when spend can no longer be tracked or the cap is reached. */
export class BudgetStopError extends Error {}

type Env = Record<string, string | undefined>;

/**
 * Pick the provider: an explicit `--provider` wins; otherwise
 * OPENROUTER_API_KEY, then ANTHROPIC_API_KEY. Returns null when no key is set.
 * An explicit provider whose key is missing is a ConfigError.
 */
export function selectProvider(env: Env, explicit?: string): LiveProvider | null {
  if (explicit !== undefined) {
    if (explicit !== 'anthropic' && explicit !== 'openrouter') {
      throw new ConfigError(`--provider must be anthropic or openrouter, got "${explicit}"`);
    }
    if (!env[PROVIDER_KEY_ENV[explicit]]) {
      throw new ConfigError(`--provider ${explicit} needs ${PROVIDER_KEY_ENV[explicit]} to be set`);
    }
    return explicit;
  }
  if (env.OPENROUTER_API_KEY) return 'openrouter';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  return null;
}

/**
 * Parse `haiku=model,sonnet=model` overrides (from `--models` or the
 * SAFETY_EVAL_MODELS env var). Unknown tiers and empty models are errors.
 */
export function parseModelOverrides(spec: string | undefined): Partial<Record<TierName, string>> {
  const out: Partial<Record<TierName, string>> = {};
  if (!spec) return out;
  for (const part of spec.split(',').map(p => p.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    const tier = (eq > 0 ? part.slice(0, eq) : '').trim();
    const model = (eq > 0 ? part.slice(eq + 1) : '').trim();
    if (tier !== 'haiku' && tier !== 'sonnet' && tier !== 'opus') {
      throw new ConfigError(`bad model override "${part}": use haiku=<model>,sonnet=<model>,opus=<model>`);
    }
    if (!model || /\s/.test(model)) throw new ConfigError(`bad model override "${part}": empty or invalid model`);
    out[tier] = model;
  }
  return out;
}

/** Resolve the model for each requested tier. Unknown tier names are errors. */
export function resolveTierModels(
  provider: LiveProvider,
  tierNames: string[],
  overrides: Partial<Record<TierName, string>>,
): Array<{ tier: TierName; model: string }> {
  return tierNames.map(name => {
    if (name !== 'haiku' && name !== 'sonnet' && name !== 'opus') {
      throw new ConfigError(`unknown tier ${name}`);
    }
    return { tier: name, model: overrides[name] ?? DEFAULT_MODELS[provider][name] };
  });
}

/** Direct-Anthropic models that have no verified price. */
export function unpricedModels(models: string[]): string[] {
  return models.filter(m => !hasVerifiedRate(m));
}

/**
 * Check the slugs against OpenRouter's public model list (no key sent).
 * Returns the slugs that are missing. Throws ConfigError when the list
 * cannot be read, so the run never spends on an unchecked slug.
 */
export async function missingOpenRouterSlugs(
  slugs: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  let ids: Set<string>;
  try {
    const r = await fetchImpl(OPENROUTER_MODELS_URL, { method: 'GET' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as { data?: Array<{ id?: unknown }> };
    ids = new Set((j.data ?? []).map(m => m.id).filter((id): id is string => typeof id === 'string'));
  } catch (e) {
    throw new ConfigError(`cannot read the OpenRouter model list (${(e as Error).message})`);
  }
  return slugs.filter(s => !ids.has(s));
}

export interface ChatResult {
  usage?: Record<string, number>;
  cost?: number;
  servedModel?: string;
  servedProvider?: string;
}

export interface CallCost {
  costUsd: number;
  costSource: 'provider-reported' | 'estimated';
}

/**
 * Cost of one call. OpenRouter must report `usage.cost`; without it the spend
 * is unknown, so this throws BudgetStopError (fail closed, never $0).
 * Direct Anthropic uses the estimate table.
 */
export function costOfCall(provider: LiveProvider, model: string, result: ChatResult): CallCost {
  if (provider === 'openrouter') {
    const c = result.cost;
    if (typeof c !== 'number' || !Number.isFinite(c) || c < 0) {
      throw new BudgetStopError(
        `OpenRouter response for ${model} has no usage.cost; spend is unknown, so the run stops (fail closed)`,
      );
    }
    return { costUsd: c, costSource: 'provider-reported' };
  }
  return { costUsd: estimateCostUsd(provider, model, result.usage), costSource: 'estimated' };
}

/** Redact every provider key value in `text`. */
export function redactKeys(text: string, env: Env): string {
  let out = String(text);
  for (const name of Object.values(PROVIDER_KEY_ENV)) {
    const v = env[name];
    if (v && v.length >= 4) out = out.split(v).join('[REDACTED]');
  }
  return out;
}
