/**
 * ADR-124 M3.5 — Codex CLI (subscription) provider unit tests.
 *
 * The LOAD-BEARING guarantee: the spawned CLI must NOT inherit an OpenAI API
 * key, or it could revert to per-token API billing instead of the user's
 * ChatGPT subscription. Mirrors the claude-code env-strip parity test.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CodexProvider,
  API_BILLING_ENV_VARS,
  CODEX_DEFAULT_MODEL,
  CODEX_TIMEOUT_ENV_VAR,
  DEFAULT_CODEX_CONFIG,
  DEFAULT_CODEX_TIMEOUT_MS,
  parseCodexTimeoutEnv,
} from '../../../../../src/shared/llm/providers/codex';
import { billingModeForType } from '../../../../../src/shared/llm/billing-modes';

describe('CodexProvider.childEnv (env-strip)', () => {
  it('should_stripEveryApiBillingKey_when_presentInParentEnv', () => {
    const parent = {
      OPENAI_API_KEY: 'sk-openai-should-be-removed',
      CODEX_API_KEY: 'also-removed',
      PATH: '/usr/bin',
      HOME: '/home/user',
    };

    const child = CodexProvider.childEnv(parent);

    for (const key of API_BILLING_ENV_VARS) {
      expect(child[key]).toBeUndefined();
    }
    // Non-billing env is preserved so the CLI still works.
    expect(child.PATH).toBe('/usr/bin');
    expect(child.HOME).toBe('/home/user');
  });

  it('should_notMutateTheParentEnv', () => {
    const parent = { OPENAI_API_KEY: 'sk-x', PATH: '/bin' };

    CodexProvider.childEnv(parent);

    expect(parent.OPENAI_API_KEY).toBe('sk-x');
  });
});

describe('CodexProvider metadata', () => {
  it('should_declareSubscriptionBilling', () => {
    const provider = new CodexProvider();
    expect(provider.type).toBe('codex');
    expect(provider.billingMode).toBe('subscription');
  });

  it('should_resolveSubscriptionBillingFromBareType', () => {
    expect(billingModeForType('codex')).toBe('subscription');
  });

  it('should_reportZeroPerTokenCost', () => {
    const provider = new CodexProvider();
    expect(provider.getCostPerToken()).toEqual({ input: 0, output: 0 });
  });

  it('should_defaultToTheCliConfiguredModelSentinel', () => {
    expect(DEFAULT_CODEX_CONFIG.model).toBe(CODEX_DEFAULT_MODEL);
    const provider = new CodexProvider();
    expect(provider.getSupportedModels()).toContain(CODEX_DEFAULT_MODEL);
  });

  it('should_listCurrentModelIds_withSentinelFirst', () => {
    const models = new CodexProvider().getSupportedModels();
    expect(models[0]).toBe(CODEX_DEFAULT_MODEL);
    expect(models).toContain('gpt-6-sol');
    expect(models).not.toContain('o4-mini');
    expect(models).not.toContain('o3');
  });

  it('should_rejectEmbeddings_withActionableError', async () => {
    const provider = new CodexProvider();
    await expect(provider.embed('x')).rejects.toThrow(/does not support embeddings/i);
  });
});

describe('CodexProvider timeout (#1687)', () => {
  const saved = process.env[CODEX_TIMEOUT_ENV_VAR];
  afterEach(() => {
    if (saved === undefined) delete process.env[CODEX_TIMEOUT_ENV_VAR];
    else process.env[CODEX_TIMEOUT_ENV_VAR] = saved;
  });

  it('should_defaultToTenMinutes_coveringMeasuredMcpStartup', () => {
    delete process.env[CODEX_TIMEOUT_ENV_VAR];
    // Measured: ~400 s of MCP startup + ~110 s to exit; 180 s killed the run.
    expect(DEFAULT_CODEX_TIMEOUT_MS).toBe(600_000);
    expect(DEFAULT_CODEX_CONFIG.timeoutMs).toBe(DEFAULT_CODEX_TIMEOUT_MS);
    expect(new CodexProvider().resolveTimeoutMs()).toBe(600_000);
  });

  it('should_useEnvOverride_when_AQE_CODEX_TIMEOUT_MS_isPositiveInteger', () => {
    process.env[CODEX_TIMEOUT_ENV_VAR] = '900000';
    expect(new CodexProvider().resolveTimeoutMs()).toBe(900_000);
  });

  it('should_preferEnvOverConstructorConfig_likeConcurrencyEnv', () => {
    process.env[CODEX_TIMEOUT_ENV_VAR] = '1234';
    expect(new CodexProvider({ timeoutMs: 5000 }).resolveTimeoutMs()).toBe(1234);
  });

  it('should_useConstructorConfig_when_envUnset', () => {
    delete process.env[CODEX_TIMEOUT_ENV_VAR];
    expect(new CodexProvider({ timeoutMs: 5000 }).resolveTimeoutMs()).toBe(5000);
  });

  it('should_preferPerCallOption_overEnvAndConfig', () => {
    process.env[CODEX_TIMEOUT_ENV_VAR] = '1234';
    expect(new CodexProvider({ timeoutMs: 5000 }).resolveTimeoutMs({ timeoutMs: 42 })).toBe(42);
  });

  it.each(['', 'abc', '0', '-5', '1.5', '10s', '99999999999999999999'])(
    'should_ignoreInvalidEnvValue_%j_andKeepDefault',
    (value) => {
      expect(parseCodexTimeoutEnv(value)).toBeUndefined();
      process.env[CODEX_TIMEOUT_ENV_VAR] = value;
      expect(new CodexProvider().resolveTimeoutMs()).toBe(DEFAULT_CODEX_TIMEOUT_MS);
    }
  );

  it('should_parseValidEnvValue_withSurroundingWhitespace', () => {
    expect(parseCodexTimeoutEnv(' 300000 ')).toBe(300_000);
    expect(parseCodexTimeoutEnv(undefined)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'should_killCodexExec_andThrowTimeout_atTheEnvDeadline',
    async () => {
      // A stand-in `codex` that never answers, so only the deadline ends it.
      const dir = mkdtempSync(join(tmpdir(), 'aqe-codex-timeout-'));
      const bin = join(dir, 'codex');
      writeFileSync(bin, '#!/bin/sh\nsleep 30\n');
      chmodSync(bin, 0o755);
      process.env[CODEX_TIMEOUT_ENV_VAR] = '300';
      try {
        const provider = new CodexProvider({ binaryPath: bin });
        const start = Date.now();
        await expect(provider.generate('hi')).rejects.toMatchObject({ code: 'TIMEOUT' });
        expect(Date.now() - start).toBeLessThan(10_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
