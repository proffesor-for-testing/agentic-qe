/**
 * #1545: OpenRouter provider in benchmarks/lib/llm-client.mjs. fetch is
 * mocked; no network, no paid call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error — .mjs sibling, no types
import { chat, estimateCostUsd, hasVerifiedRate } from '../../../benchmarks/lib/llm-client.mjs';

const KEY = 'sk-or-v1-test-SECRET-0123456789';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const okBody = {
  id: 'gen-1',
  model: 'anthropic/claude-haiku-5.5',
  provider: 'Anthropic',
  choices: [{ message: { role: 'assistant', content: 'ACTIONS: []' } }],
  usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cost: 0.000027 },
};

describe('llm-client openrouter provider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv('OPENROUTER_API_KEY', KEY);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('should_postOpenAiStyleBodyWithUsageAccounting_when_providerIsOpenrouter', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, okBody));

    await chat({
      provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', system: 'SYS',
      messages: [{ role: 'user', content: 'hi' }], maxTokens: 400, temperature: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init.body)).toEqual({
      model: 'anthropic/claude-haiku-5.5',
      messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }],
      max_tokens: 400,
      temperature: 0,
      usage: { include: true },
    });
  });

  it('should_returnReportedCostAndServingProvider_when_responseHasUsageCost', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, okBody));

    const res = await chat({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', messages: [] });

    expect(res).toMatchObject({
      text: 'ACTIONS: []',
      cost: 0.000027,
      servedProvider: 'Anthropic',
      servedModel: 'anthropic/claude-haiku-5.5',
      id: 'gen-1',
    });
  });

  it('should_leaveCostUndefined_when_responseHasNoUsageCost', async () => {
    const { cost: _drop, ...usage } = okBody.usage;
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...okBody, usage }));

    const res = await chat({ provider: 'openrouter', model: 'm', messages: [] });

    expect(res.cost).toBeUndefined();
  });

  it('should_retryTransient429_when_openrouterRateLimits', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(429, { error: { code: 429, message: 'rate limited' } }))
        .mockResolvedValueOnce(jsonResponse(200, okBody));

      const p = chat({ provider: 'openrouter', model: 'm', messages: [] });
      await vi.runAllTimersAsync();
      const res = await p;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(res.cost).toBe(0.000027);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should_throwWithoutKey_when_errorBodyEchoesTheKey', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: { code: 401, message: `bad key ${KEY}` } }));

    const err = await chat({ provider: 'openrouter', model: 'm', messages: [] }).catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('openrouter 401');
    expect(err.message).toContain('[REDACTED]');
    expect(err.message).not.toContain(KEY);
  });

  it('should_throwUpstreamError_when_200BodyCarriesError', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { error: { code: 400, message: 'bad model' } }));

    await expect(chat({ provider: 'openrouter', model: 'm', messages: [] })).rejects.toThrow('openrouter 400');
  });

  it('should_failFast_when_openrouterKeyMissing', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');

    await expect(chat({ provider: 'openrouter', model: 'm', messages: [] })).rejects.toThrow(
      'OPENROUTER_API_KEY is not set',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('estimateCostUsd verified Claude 5.x rates', () => {
  it('should_haveVerifiedRates_when_modelIsCurrentClaudeTier', () => {
    expect(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'].every(hasVerifiedRate)).toBe(true);
    expect(hasVerifiedRate('claude-made-up-9')).toBe(false);
  });

  it('should_priceOpusPerMillionTokens_when_usageIsAnthropicShape', () => {
    expect(estimateCostUsd('anthropic', 'claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6 })).toBe(24);
  });

  it('should_useLongPromptRate_when_haikuPromptExceeds100k', () => {
    const short = estimateCostUsd('anthropic', 'claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 0 });
    const long = estimateCostUsd('anthropic', 'claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 0 });
    expect(short).toBeCloseTo(0.01, 10);
    expect(long).toBeCloseTo(0.0500005, 10);
  });
});
