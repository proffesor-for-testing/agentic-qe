// cognitum.mjs — a thin, transparent client for api.cognitum.one's inference API.
// Deliberately a DIRECT fetch (not AQE's CognitumProvider) so the benchmark
// measures the raw API surface, not a wrapper's behavior — the same choice
// ruflo's own benchmark-models.mjs makes. It reads the ground-truth cost off the
// `x_cognitum.price_usd` receipt (the provider never estimates; the receipt is
// the truth — confirmed in src/shared/llm/providers/cognitum.ts).
//
// mock mode returns SYNTHETIC tokens/price/latency per tier for pipeline
// validation only — clearly not real model output (mirrors AQE's MockLLMExecutor
// honesty label). Real quality numbers require a live run.

const DEFAULT_BASE = process.env.COGNITUM_BASE_URL || 'https://api.cognitum.one';

// #1608: every provider call has a deadline. It covers the whole call (request,
// response headers and body), so neither a hung connection nor a stalled body
// can block a sample, and with it the run, forever. A timed-out call is reported
// as `timedOut` with an unknown price: the provider may still have billed it.
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const MAX_CALL_TIMEOUT_MS = 2_147_483_647; // the largest delay a Node timer honors

/** A call timeout is a whole number of milliseconds in 1..MAX_CALL_TIMEOUT_MS. */
export function isValidCallTimeout(ms) {
  return Number.isInteger(ms) && ms >= 1 && ms <= MAX_CALL_TIMEOUT_MS;
}

// Synthetic per-tier unit costs for --mock, so the cost axis is exercised in a
// dry-run. Order-of-magnitude only; NOT real Cognitum prices. Real runs read
// price_usd off the receipt and ignore these entirely.
const MOCK_TIER = {
  low:  { inPerM: 0.10, outPerM: 0.30, latMs: 700 },
  mid:  { inPerM: 0.60, outPerM: 1.80, latMs: 1400 },
  high: { inPerM: 3.00, outPerM: 15.0, latMs: 3200 },
};

export function makeClient({ baseUrl = DEFAULT_BASE, mock = false, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
  if (!isValidCallTimeout(callTimeoutMs)) {
    throw new Error(`cognitum.makeClient: callTimeoutMs must be a whole number of milliseconds in 1..${MAX_CALL_TIMEOUT_MS} (got ${JSON.stringify(callTimeoutMs)})`);
  }
  return { complete, baseUrl, mock, callTimeoutMs };

  async function complete({ key, tier, messages, maxTokens = 1024, temperature = 0 }) {
    if (mock) return mockComplete({ tier, messages, maxTokens });

    if (!key) throw new Error(`cognitum.complete: no API key for tier ${tier} (set the worker/judge key)`);
    const t0 = performance.now();
    const { signal, clear } = deadline(callTimeoutMs);
    try {
      return await untilAborted(signal, callProvider({ key, tier, messages, maxTokens, temperature, signal, t0 }));
    } catch (e) {
      const latencyMs = performance.now() - t0;
      if (signal.aborted) {
        // #1608: the request may have reached the provider and been billed — its price is unknown, never $0.
        return { ok: false, timedOut: true, error: `timeout: no complete response within ${callTimeoutMs} ms`, tier, latencyMs, priceUsd: null, costSource: 'missing' };
      }
      return { ok: false, error: `network: ${e?.message ?? e}`, tier, latencyMs };
    } finally {
      clear();
    }
  }

  async function callProvider({ key, tier, messages, maxTokens, temperature, signal, t0 }) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ model: `cognitum-${tier}`, messages, max_tokens: maxTokens, temperature }),
      signal,
    });
    if (!res.ok) {
      // A body that never ends is cut off by the deadline like any other read.
      const body = await res.text().catch((e) => { if (signal.aborted) throw e; return ''; });
      // 402 = server-side budget cap reached (the subscription hard cap did its job).
      return { ok: false, status: res.status, error: `http ${res.status}: ${body.slice(0, 200)}`, tier, latencyMs: performance.now() - t0 };
    }
    let j;
    try {
      j = await res.json();
    } catch (e) {
      if (signal.aborted) throw e;
      // #1525: a 200 we cannot read may still be billed — its price is unknown, never $0.
      return { ok: false, error: `unparseable response body: ${e.message}`, tier, latencyMs: performance.now() - t0, priceUsd: null, costSource: 'missing' };
    }
    const latencyMs = performance.now() - t0;
    const text = j.choices?.[0]?.message?.content ?? '';
    const usage = j.usage ?? {};
    const rc = j.x_cognitum ?? {};
    return {
      ok: true,
      text,
      // Unknown token counts stay null (#1525), like an unknown price.
      promptTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      completionTokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null,
      // Ground-truth cost from the receipt; null if the API omitted it (we then
      // fall back to null rather than a fabricated number — honest gap).
      priceUsd: typeof rc.price_usd === 'number' ? rc.price_usd : null,
      costSource: typeof rc.price_usd === 'number' ? 'provider-receipt' : 'missing',
      resolvedModel: rc.resolved_model ?? j.model ?? `cognitum-${tier}`,
      resolvedTier: rc.resolved_tier ?? tier,
      // The id that keys usage_ledger/{requestId} — lets a row reconcile 1:1
      // against the server billing record.
      requestId: rc.request_id ?? j.id ?? null,
      escalated: !!rc.escalated,
      capDegraded: !!rc.cap_degraded,
      latencyMs,
    };
  }

  function mockComplete({ tier, messages, maxTokens }) {
    const m = MOCK_TIER[tier] || MOCK_TIER.low;
    // Deterministic synthetic token counts from prompt length (no RNG — scripts
    // must be reproducible; ruflo's benches seed everything for the same reason).
    const promptChars = messages.map((x) => x.content || '').join(' ').length;
    const promptTokens = Math.ceil(promptChars / 4);
    const completionTokens = Math.min(maxTokens, 120 + (promptChars % 200));
    const priceUsd = (promptTokens * m.inPerM + completionTokens * m.outPerM) / 1_000_000;
    return {
      ok: true,
      text: `[mock:${tier}] SYNTHETIC — not real model output`,
      promptTokens, completionTokens,
      priceUsd, costSource: 'mock-synthetic',
      resolvedModel: `mock-${tier}`, resolvedTier: tier,
      requestId: `mock-${tier}-${promptTokens}`,
      escalated: false, capDegraded: false,
      latencyMs: m.latMs,
    };
  }
}

// Like AbortSignal.timeout(ms), but the timer is REF'd: AbortSignal.timeout's
// timer does not keep Node alive, so a request that hangs without holding a
// socket (or any other handle) would let the process exit mid-run with the
// sample unresolved instead of timing out. Cleared as soon as the call settles.
function deadline(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`no complete response within ${ms} ms`, 'TimeoutError')), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

// Settle with `work`, or reject as soon as `signal` aborts — even when the
// work ignores the signal (a fetch implementation that never settles).
function untilAborted(signal, work) {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort;
  const aborted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

// A deterministic synthetic quality signal for --mock, so a dry-run produces a
// plausible-SHAPED Pareto (quality rising with tier) to validate the readout —
// explicitly NOT a real measurement. Real quality comes from the task oracles.
export function mockQuality(sampleId, tier) {
  const base = { low: 0.55, mid: 0.78, high: 0.94 }[tier] ?? 0.5;
  // stable per-sample jitter in [-0.12, +0.12] from a hash, no RNG
  let h = 0;
  const s = `${sampleId}:${tier}`;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) & 0xffff;
  const jitter = (h / 0xffff - 0.5) * 0.24;
  return Math.max(0, Math.min(1, base + jitter)) >= 0.5 ? 1 : 0; // pass/fail
}
