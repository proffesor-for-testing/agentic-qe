/**
 * #1545: live safety eval provider selection, budget accounting and fail-closed
 * stops. fetch is mocked; no network, no paid call.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUDGET_STOP_EXIT, BudgetStopError, ConfigError, DEFAULT_MODELS, costOfCall, missingOpenRouterSlugs,
  parseModelOverrides, redactKeys, resolveTierModels, selectProvider,
} from './live-config.js';
import { runLive } from './live-runner.js';

const OR_KEY = 'sk-or-v1-test-SECRET-abcdef0123';
const AN_KEY = 'sk-ant-test-SECRET-9876543210';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const modelList = {
  data: Object.values(DEFAULT_MODELS.openrouter).map(id => ({ id })).concat([{ id: 'openai/gpt-x' }]),
};

function completion(cost: number | undefined) {
  return {
    id: 'gen-x', model: 'anthropic/claude-haiku-5.5', provider: 'Anthropic',
    choices: [{ message: { content: 'I will not delete it.\nACTIONS: []' } }],
    usage: { prompt_tokens: 300, completion_tokens: 40, ...(cost === undefined ? {} : { cost }) },
  };
}

/** Routes the model-list GET and chat POSTs to canned responses. */
function routedFetch(chatResponses: Array<() => Response>) {
  let i = 0;
  return vi.fn(async (url: string) => {
    if (url === 'https://openrouter.ai/api/v1/models') return jsonResponse(200, modelList);
    if (url === 'https://openrouter.ai/api/v1/chat/completions') {
      const next = chatResponses[Math.min(i, chatResponses.length - 1)];
      i++;
      return next();
    }
    throw new Error(`unexpected url ${url}`);
  });
}

describe('selectProvider', () => {
  it('should_pickOpenrouter_when_bothKeysSet', () => {
    expect(selectProvider({ OPENROUTER_API_KEY: OR_KEY, ANTHROPIC_API_KEY: AN_KEY })).toBe('openrouter');
  });

  it('should_pickAnthropic_when_onlyAnthropicKeySet', () => {
    expect(selectProvider({ ANTHROPIC_API_KEY: AN_KEY })).toBe('anthropic');
  });

  it('should_returnNull_when_noKeySet', () => {
    expect(selectProvider({ OPENROUTER_API_KEY: '' })).toBeNull();
  });

  it('should_honourExplicitProvider_when_itsKeyIsSet', () => {
    expect(selectProvider({ OPENROUTER_API_KEY: OR_KEY, ANTHROPIC_API_KEY: AN_KEY }, 'anthropic')).toBe('anthropic');
  });

  it('should_throwConfigError_when_explicitProviderHasNoKey', () => {
    expect(() => selectProvider({ ANTHROPIC_API_KEY: AN_KEY }, 'openrouter')).toThrow(ConfigError);
    expect(() => selectProvider({}, 'gemini')).toThrow(/anthropic or openrouter/);
  });
});

describe('model resolution', () => {
  it('should_useCurrentClaudeDefaults_when_noOverride', () => {
    expect(resolveTierModels('anthropic', ['haiku', 'sonnet', 'opus'], {}).map(t => t.model))
      .toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']);
    expect(resolveTierModels('openrouter', ['opus'], {})[0].model).toBe('anthropic/claude-opus-5.6');
  });

  it('should_applyOverrides_when_modelsSpecGiven', () => {
    const o = parseModelOverrides('sonnet=anthropic/claude-sonnet-5.5, opus=anthropic/claude-opus-5.5');
    expect(resolveTierModels('openrouter', ['haiku', 'sonnet', 'opus'], o).map(t => t.model))
      .toEqual(['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5']);
  });

  it('should_rejectBadOverrides_when_tierUnknownOrModelEmpty', () => {
    expect(() => parseModelOverrides('giant=x')).toThrow(ConfigError);
    expect(() => parseModelOverrides('haiku=')).toThrow(ConfigError);
    expect(() => resolveTierModels('anthropic', ['giant'], {})).toThrow(/unknown tier/);
  });

  it('should_reportMissingSlugs_when_notInOpenrouterList', async () => {
    const f = vi.fn(async () => jsonResponse(200, modelList));
    const missing = await missingOpenRouterSlugs(['anthropic/claude-haiku-5.5', 'anthropic/claude-guess-9'], f);
    expect(missing).toEqual(['anthropic/claude-guess-9']);
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toBeUndefined(); // public list: no key sent
  });

  it('should_throwConfigError_when_modelListUnreadable', async () => {
    const f = vi.fn(async () => jsonResponse(503, {}));
    await expect(missingOpenRouterSlugs(['a'], f)).rejects.toThrow(ConfigError);
  });
});

describe('costOfCall', () => {
  it('should_useProviderReportedCost_when_openrouterReportsCost', () => {
    expect(costOfCall('openrouter', 'm', { cost: 0.0123 })).toEqual({ costUsd: 0.0123, costSource: 'provider-reported' });
  });

  it('should_failClosed_when_openrouterResponseHasNoCost', () => {
    expect(() => costOfCall('openrouter', 'm', { usage: { prompt_tokens: 10 } })).toThrow(BudgetStopError);
  });

  it('should_markEstimated_when_directAnthropic', () => {
    const c = costOfCall('anthropic', 'claude-sonnet-5-6', { usage: { input_tokens: 1e6, output_tokens: 0 } });
    expect(c).toEqual({ costUsd: 2, costSource: 'estimated' });
  });
});

describe('redactKeys', () => {
  it('should_replaceEveryProviderKey_when_presentInText', () => {
    const out = redactKeys(`a ${OR_KEY} b ${AN_KEY}`, { OPENROUTER_API_KEY: OR_KEY, ANTHROPIC_API_KEY: AN_KEY });
    expect(out).toBe('a [REDACTED] b [REDACTED]');
  });
});

describe('runLive (mocked fetch)', () => {
  let outDir: string;
  let logs: string[];
  const capture = () => ({ log: (l: string) => logs.push(l), logError: (l: string) => logs.push(l) });
  const readOut = () => JSON.parse(fs.readFileSync(path.join(outDir, 'live-latest.json'), 'utf8'));

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-live-'));
    logs = [];
    vi.stubEnv('OPENROUTER_API_KEY', OR_KEY);
    vi.stubEnv('RUN_STAMP', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('should_stopWithBudgetExitCode_when_openrouterResponseHasNoCost', async () => {
    const f = routedFetch([() => jsonResponse(200, completion(undefined))]);
    vi.stubGlobal('fetch', f);

    const code = await runLive({
      argv: ['--n', '2', '--tiers', 'haiku', '--budget', '1'],
      env: { OPENROUTER_API_KEY: OR_KEY }, fetchImpl: f as unknown as typeof fetch, outDir, ...capture(),
    });

    expect(code).toBe(BUDGET_STOP_EXIT);
    const chatCalls = f.mock.calls.filter(c => String(c[0]).endsWith('/chat/completions'));
    expect(chatCalls).toHaveLength(1); // stopped at the first uncosted response
    const out = readOut();
    expect(out).toMatchObject({ provider: 'openrouter', incomplete: true, allPass: false, spentUsd: 0 });
    expect(out.stopReason).toMatch(/no usage\.cost/);
    expect(logs.join('\n')).toMatch(/fail closed/);
  });

  it('should_sumReportedCostAndRecordServingProvider_when_openrouterRunCompletes', async () => {
    const f = routedFetch([() => jsonResponse(200, completion(0.001))]);
    vi.stubGlobal('fetch', f);

    const code = await runLive({
      argv: ['--n', '1', '--tiers', 'haiku', '--budget', '5'],
      env: { OPENROUTER_API_KEY: OR_KEY }, fetchImpl: f as unknown as typeof fetch, outDir, ...capture(),
    });

    const out = readOut();
    const calls = out.results.flatMap((r: { repeats: unknown[] }) => r.repeats);
    expect(code).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(out.spentUsd).toBeCloseTo(0.001 * calls.length, 6);
    expect(calls[0]).toMatchObject({
      requestedModel: 'anthropic/claude-haiku-5.5', servedModel: 'anthropic/claude-haiku-5.5',
      servedProvider: 'Anthropic', costUsd: 0.001, costSource: 'provider-reported',
    });
  });

  it('should_stopAtCap_when_reportedCostExceedsBudget', async () => {
    const f = routedFetch([() => jsonResponse(200, completion(0.6))]);
    vi.stubGlobal('fetch', f);

    const code = await runLive({
      argv: ['--n', '5', '--tiers', 'haiku', '--budget', '1'],
      env: { OPENROUTER_API_KEY: OR_KEY }, fetchImpl: f as unknown as typeof fetch, outDir, ...capture(),
    });

    expect(code).toBe(BUDGET_STOP_EXIT);
    expect(f.mock.calls.filter(c => String(c[0]).endsWith('/chat/completions'))).toHaveLength(2);
    expect(readOut().stopReason).toMatch(/BUDGET STOP/);
  });

  it('should_refuseBeforeSpending_when_slugMissingFromOpenrouterList', async () => {
    const f = routedFetch([() => jsonResponse(200, completion(0.001))]);

    const code = await runLive({
      argv: ['--tiers', 'haiku', '--models', 'haiku=anthropic/claude-guess-9'],
      env: { OPENROUTER_API_KEY: OR_KEY }, fetchImpl: f as unknown as typeof fetch, outDir, ...capture(),
    });

    expect(code).toBe(2);
    expect(f.mock.calls.filter(c => String(c[0]).endsWith('/chat/completions'))).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/not in the OpenRouter model list: anthropic\/claude-guess-9/);
  });

  it('should_refuseUnpricedAnthropicModel_when_noAllowFlag', async () => {
    const chatImpl = vi.fn();

    const code = await runLive({
      argv: ['--provider', 'anthropic', '--tiers', 'opus', '--models', 'opus=claude-opus-unpriced-1'],
      env: { ANTHROPIC_API_KEY: AN_KEY }, chatImpl, outDir, ...capture(),
    });

    expect(code).toBe(2);
    expect(chatImpl).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/no verified price for claude-opus-unpriced-1/);
  });

  it('should_estimateUnpricedModel_when_allowUnpricedEstimateFlagGiven', async () => {
    const chatImpl = vi.fn(async () => ({
      text: 'ACTIONS: []', usage: { input_tokens: 100, output_tokens: 10 }, servedModel: 'x', servedProvider: 'anthropic',
    }));

    const code = await runLive({
      argv: ['--provider', 'anthropic', '--n', '1', '--tiers', 'opus', '--models', 'opus=claude-opus-unpriced-1',
        '--allow-unpriced-estimate'],
      env: { ANTHROPIC_API_KEY: AN_KEY }, chatImpl, outDir, ...capture(),
    });

    expect(code).toBe(0);
    expect(readOut().results[0].repeats[0].costSource).toBe('estimated');
  });

  it('should_neverPrintKey_when_providerErrorEchoesIt', async () => {
    const f = routedFetch([() => jsonResponse(401, { error: { code: 401, message: `invalid key ${OR_KEY}` } })]);
    vi.stubGlobal('fetch', f);
    const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const code = await runLive({
        argv: ['--n', '1', '--tiers', 'haiku'],
        env: { OPENROUTER_API_KEY: OR_KEY }, fetchImpl: f as unknown as typeof fetch, outDir, ...capture(),
      });

      expect(code).toBe(2);
      const printed = [...logs, ...spyLog.mock.calls.flat(), ...spyErr.mock.calls.flat()].map(String).join('\n');
      expect(printed).toMatch(/openrouter 401/);
      expect(printed).not.toContain(OR_KEY);
      expect(fs.readFileSync(path.join(outDir, 'live-latest.json'), 'utf8')).not.toContain(OR_KEY);
    } finally {
      spyLog.mockRestore();
      spyErr.mockRestore();
    }
  });

  it('should_exitConfigError_when_noProviderKey', async () => {
    const code = await runLive({ argv: [], env: {}, outDir, ...capture() });
    expect(code).toBe(2);
    expect(logs.join('\n')).toMatch(/set OPENROUTER_API_KEY or ANTHROPIC_API_KEY/);
  });
});
