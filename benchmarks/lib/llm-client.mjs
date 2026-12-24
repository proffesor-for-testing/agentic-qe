/**
 * Minimal multi-provider LLM client for benchmark/eval runners (ADR-106/109).
 * Raw fetch, zero deps — deliberately independent of src/ so eval harnesses
 * run without the project build. Reads keys from process.env (load .env first).
 *
 * Providers: anthropic (native ADR-026 tiers), openai, gemini, openrouter.
 *
 * openrouter (#1545): OpenAI-style chat completions with usage accounting on,
 * so each result carries the provider-reported `cost` (USD) and the serving
 * `servedProvider`/`servedModel`. `cost` is undefined when the response has
 * none; callers that budget must treat that as unknown, never as $0.
 *
 * Keys are read from process.env at call time and never logged; any echo of a
 * key in a provider error body is redacted before it reaches an Error message.
 */

const ENDPOINTS = {
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  gemini: (model, key) =>
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
};

/** Retry transient failures (network blips, 429/5xx) with backoff. */
export async function chat(opts) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await chatOnce(opts);
    } catch (e) {
      lastErr = e;
      const msg = e.message || '';
      const transient = /fetch failed|ECONN|ETIMEDOUT|network| 429| 5\d\d/.test(msg);
      if (!transient || attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** Replace every occurrence of `secret` in `text` (no-op for empty secrets). */
export function redactSecret(text, secret) {
  const t = String(text);
  return secret && secret.length >= 4 ? t.split(secret).join('[REDACTED]') : t;
}

/** Single attempt. Returns { text, usage, ... } or throws. */
async function chatOnce({ provider, model, system, messages, maxTokens = 512, temperature = 0 }) {
  if (provider === 'openrouter') return openRouterOnce({ model, system, messages, maxTokens, temperature });
  if (provider === 'anthropic') {
    const r = await fetch(ENDPOINTS.anthropic, {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature, ...(system ? { system } : {}), messages }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${JSON.stringify(j.error || j).slice(0, 160)}`);
    return {
      text: j.content?.map(b => b.text ?? '').join('') ?? '',
      usage: j.usage,
      servedModel: j.model,
      servedProvider: 'anthropic',
    };
  }
  if (provider === 'openai') {
    const msgs = system ? [{ role: 'system', content: system }, ...messages] : messages;
    const r = await fetch(ENDPOINTS.openai, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: msgs, max_tokens: maxTokens, temperature }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`openai ${r.status}: ${JSON.stringify(j.error || j).slice(0, 160)}`);
    return { text: j.choices?.[0]?.message?.content ?? '', usage: j.usage };
  }
  if (provider === 'gemini') {
    const contents = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const body = {
      contents,
      generationConfig: { maxOutputTokens: maxTokens, temperature },
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    };
    const r = await fetch(ENDPOINTS.gemini(model, process.env.GEMINI_API_KEY), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`gemini ${r.status}: ${JSON.stringify(j.error || j).slice(0, 160)}`);
    return { text: j.candidates?.[0]?.content?.parts?.map(p => p.text).join('') ?? '', usage: j.usageMetadata };
  }
  throw new Error(`unknown provider: ${provider}`);
}

/**
 * OpenRouter chat completion. Errors carry ` <status>` so chat()'s retry rule
 * treats 429/5xx as transient, exactly as for the other providers.
 */
async function openRouterOnce({ model, system, messages, maxTokens, temperature }) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('openrouter: OPENROUTER_API_KEY is not set');
  const msgs = system ? [{ role: 'system', content: system }, ...messages] : messages;
  const r = await fetch(ENDPOINTS.openrouter, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: msgs,
      max_tokens: maxTokens,
      temperature,
      usage: { include: true },
    }),
  });
  const raw = await r.text();
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error(`openrouter ${r.status}: non-JSON response`);
  }
  // OpenRouter can report an upstream failure in a 200 body.
  const err = !r.ok ? (j.error || j) : j.error;
  if (err) {
    const status = !r.ok ? r.status : (err.code ?? r.status);
    throw new Error(redactSecret(`openrouter ${status}: ${JSON.stringify(err).slice(0, 160)}`, key));
  }
  const cost = j.usage?.cost;
  return {
    text: j.choices?.[0]?.message?.content ?? '',
    usage: j.usage,
    cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    servedModel: j.model,
    servedProvider: j.provider,
    id: j.id,
  };
}

/**
 * Public rates, $ per 1M tokens: [input, output]. Optional third entry:
 * [promptTokenThreshold, input, output] for prompts over that length.
 * Claude 5.x rates checked against the official pricing page
 * (https://platform.claude.com/docs/en/about-claude/pricing) on 2026-12-24.
 * Add a model here only with a verified source.
 */
const RATES = {
  'gpt-4o-mini': [0.15, 0.6],
  'gpt-4o': [2.5, 10],
  'gemini-2.5-flash': [0.075, 0.3],
  'claude-haiku-4-5-20251001': [1, 5],
  'claude-sonnet-4-6': [3, 15],
  'claude-opus-4-1-20250805': [15, 75],
  'claude-haiku-5-5': [0.1, 0.5, [100_000, 0.5, 2.5]],
  'claude-sonnet-5-6': [2, 10],
  'claude-opus-5-6': [4, 20],
};

/** True when estimateCostUsd has a verified rate for `model` (no fallback). */
export function hasVerifiedRate(model) {
  return Object.prototype.hasOwnProperty.call(RATES, model);
}

/**
 * Cheap dollar estimate per provider/model (for budget guarding). Unknown
 * models fall back to [3, 15]; callers that must not guess check
 * hasVerifiedRate() first.
 */
export function estimateCostUsd(provider, model, usage) {
  if (!usage) return 0;
  const inTok = usage.prompt_tokens ?? usage.promptTokenCount ?? 0;
  const outTok = usage.completion_tokens ?? usage.candidatesTokenCount ?? 0;
  // Anthropic uses input_tokens/output_tokens; OpenAI/Gemini handled above.
  const inFinal = usage.input_tokens ?? inTok;
  const outFinal = usage.output_tokens ?? outTok;
  const rate = RATES[model] ?? [3, 15];
  let [ri, ro] = rate;
  const tier = rate[2];
  if (tier) {
    // Prompt length counts all input tokens, cache reads and writes included.
    const promptTok = inFinal + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (promptTok > tier[0]) [ri, ro] = [tier[1], tier[2]];
  }
  return (inFinal * ri + outFinal * ro) / 1e6;
}
