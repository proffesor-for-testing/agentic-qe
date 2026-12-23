/**
 * `aqe eval run --timeout` must only override the provider's deadline when the
 * user passes it. Without the flag, each provider's own default (and its env
 * override, e.g. AQE_CODEX_TIMEOUT_MS) applies. No real LLM calls: the codex
 * provider's process spawn is stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'yaml';
import { Command } from 'commander';
import { createEvalCommand, parseTimeoutMs } from '../../../src/cli/commands/eval.js';
import {
  createParallelEvalRunner,
  DEFAULT_PARALLEL_EVAL_CONFIG,
  type LLMExecutor,
} from '../../../src/validation/parallel-eval-runner.js';
import type { SkillValidationLearner } from '../../../src/learning/skill-validation-learner.js';
import { ProviderLLMExecutor } from '../../../src/validation/provider-llm-executor.js';
import type { ProviderManager } from '../../../src/shared/llm/provider-manager.js';
import {
  CodexProvider,
  CODEX_TIMEOUT_ENV_VAR,
  DEFAULT_CODEX_TIMEOUT_MS,
} from '../../../src/shared/llm/providers/codex.js';
import { DEFAULT_AZURE_OPENAI_CONFIG } from '../../../src/shared/llm/providers/azure-openai.js';
import { DEFAULT_BEDROCK_CONFIG } from '../../../src/shared/llm/providers/bedrock.js';
import { DEFAULT_CLAUDE_CODE_CONFIG } from '../../../src/shared/llm/providers/claude-code.js';
import { DEFAULT_CLAUDE_CONFIG } from '../../../src/shared/llm/providers/claude.js';
import { DEFAULT_COGNITUM_CONFIG } from '../../../src/shared/llm/providers/cognitum.js';
import { DEFAULT_GEMINI_CONFIG } from '../../../src/shared/llm/providers/gemini.js';
import { DEFAULT_OLLAMA_CONFIG } from '../../../src/shared/llm/providers/ollama.js';
import { computeAdaptiveTimeoutMs } from '../../../src/shared/llm/providers/ollama-timeout.js';
import { DEFAULT_OPENAI_CONFIG } from '../../../src/shared/llm/providers/openai.js';
import { DEFAULT_OPENROUTER_CONFIG } from '../../../src/shared/llm/providers/openrouter.js';
import { DEFAULT_EXTERNAL_CLI_TIMEOUT_MS } from '../../../src/shared/llm/providers/external-cli.js';

// ----------------------------------------------------------------------------
// CLI flag parsing
// ----------------------------------------------------------------------------

/** Parse `eval run ...` and capture the options the action would receive. */
async function parseRunOpts(args: string[]): Promise<Record<string, unknown>> {
  const evalCmd = createEvalCommand();
  evalCmd.exitOverride();
  const run = evalCmd.commands.find((c) => c.name() === 'run') as Command;
  run.exitOverride();
  run.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  let captured: Record<string, unknown> = {};
  run.action((opts) => {
    captured = opts;
  });
  await evalCmd.parseAsync(['run', '-s', 'some-skill', '-m', 'some-model', ...args], {
    from: 'user',
  });
  return captured;
}

describe('aqe eval run --timeout', () => {
  it('leaves the per-case timeout unset when the flag is absent', async () => {
    const opts = await parseRunOpts([]);
    expect(opts.timeout).toBeUndefined();
  });

  it('applies an explicit --timeout', async () => {
    expect((await parseRunOpts(['--timeout', '600000'])).timeout).toBe(600000);
    expect((await parseRunOpts(['-t', '1500'])).timeout).toBe(1500);
  });

  it.each(['abc', '0', '-5', '30s', '1.5', ''])('rejects invalid --timeout %j with a clear error', async (bad) => {
    await expect(parseRunOpts(['--timeout', bad])).rejects.toMatchObject({
      code: 'commander.invalidArgument',
    });
    expect(() => parseTimeoutMs(bad)).toThrow(/milliseconds/);
  });

  it('says the default is the provider timeout in --help', () => {
    const run = createEvalCommand().commands.find((c) => c.name() === 'run') as Command;
    const help = run.helpInformation().replace(/\s+/g, ' ');
    expect(help).toContain("(default: provider's own timeout)");
    expect(help).not.toContain('30000');
  });
});

// ----------------------------------------------------------------------------
// Runner -> executor -> provider
// ----------------------------------------------------------------------------

describe('ParallelEvalRunner per-case timeout', () => {
  let skillsDir: string;
  const learner = {
    recordValidationOutcome: vi.fn(async () => undefined),
  } as unknown as SkillValidationLearner;

  beforeEach(() => {
    skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-eval-timeout-'));
    const evalsDir = path.join(skillsDir, 'slow-skill', 'evals');
    fs.mkdirSync(evalsDir, { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'slow-skill', 'SKILL.md'), '# slow-skill\n');
    fs.writeFileSync(
      path.join(evalsDir, 'slow-skill.yaml'),
      yaml.stringify({
        skill: 'slow-skill',
        version: '1.0.0',
        test_cases: [
          {
            id: 'tc001',
            description: 'one case',
            category: 'repro',
            priority: 'high',
            input: { code: 'noop' },
            expected_output: { must_contain: ['hello'] },
          },
        ],
        success_criteria: { pass_rate: 1 },
      })
    );
  });

  afterEach(() => {
    fs.rmSync(skillsDir, { recursive: true, force: true });
    delete process.env[CODEX_TIMEOUT_ENV_VAR];
  });

  function recordingExecutor() {
    const calls: Array<{ timeout?: number } | undefined> = [];
    const executor: LLMExecutor = {
      async execute(_prompt, _model, options) {
        calls.push(options);
        return { output: 'hello', tokensUsed: 1, durationMs: 1 };
      },
    };
    return { executor, calls };
  }

  it('has no per-case timeout in the default config', () => {
    expect(DEFAULT_PARALLEL_EVAL_CONFIG.timeout).toBeUndefined();
  });

  it('passes no timeout to the executor when none is configured', async () => {
    const { executor, calls } = recordingExecutor();
    const runner = createParallelEvalRunner(
      learner,
      { skillsDir, retryFailedTests: false, timeout: undefined },
      executor
    );
    const result = await runner.runEvalParallel('slow-skill', 'm');
    expect(result.passed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.timeout).toBeUndefined();
  });

  it('passes an explicit timeout to the executor', async () => {
    const { executor, calls } = recordingExecutor();
    const runner = createParallelEvalRunner(
      learner,
      { skillsDir, retryFailedTests: false, timeout: 1234 },
      executor
    );
    await runner.runEvalParallel('slow-skill', 'm');
    expect(calls[0]).toEqual({ timeout: 1234 });
  });

  /** Codex provider with its process spawn stubbed; records each deadline. */
  function stubbedCodex() {
    const provider = new CodexProvider();
    const deadlines: number[] = [];
    (provider as unknown as { runProcess: unknown }).runProcess = vi.fn(
      async (args: string[], _stdin: unknown, _u: unknown, timeoutMs: number) => {
        deadlines.push(timeoutMs);
        const out = args[args.indexOf('-o') + 1];
        fs.writeFileSync(out, 'hello from stub');
        return { code: 0, stdout: '', stderr: '' };
      }
    );
    const manager = {
      generate: (input: string, options: Parameters<CodexProvider['generate']>[1]) =>
        provider.generate(input, options),
    } as unknown as ProviderManager;
    return { executor: new ProviderLLMExecutor(manager, 'codex'), deadlines };
  }

  it("lets the codex provider's own default reach the spawn when no --timeout is given", async () => {
    const { executor, deadlines } = stubbedCodex();
    const runner = createParallelEvalRunner(
      learner,
      { ...DEFAULT_PARALLEL_EVAL_CONFIG, skillsDir, retryFailedTests: false },
      executor
    );
    const result = await runner.runEvalParallel('slow-skill', 'm');
    expect(result.passed).toBe(true);
    expect(deadlines).toEqual([DEFAULT_CODEX_TIMEOUT_MS]);
    expect(DEFAULT_CODEX_TIMEOUT_MS).toBe(600_000);
  });

  it('honours AQE_CODEX_TIMEOUT_MS when no --timeout is given', async () => {
    process.env[CODEX_TIMEOUT_ENV_VAR] = '45000';
    const { executor, deadlines } = stubbedCodex();
    const runner = createParallelEvalRunner(
      learner,
      { ...DEFAULT_PARALLEL_EVAL_CONFIG, skillsDir, retryFailedTests: false },
      executor
    );
    await runner.runEvalParallel('slow-skill', 'm');
    expect(deadlines).toEqual([45000]);
  });

  it('an explicit --timeout still overrides the codex default', async () => {
    const { executor, deadlines } = stubbedCodex();
    const runner = createParallelEvalRunner(
      learner,
      { skillsDir, retryFailedTests: false, timeout: 2000 },
      executor
    );
    await runner.runEvalParallel('slow-skill', 'm');
    expect(deadlines).toEqual([2000]);
  });
});

// ----------------------------------------------------------------------------
// With no per-case override, no provider may wait forever
// ----------------------------------------------------------------------------

describe('provider default timeouts (no --timeout given)', () => {
  const finitePositive = (ms: unknown) =>
    typeof ms === 'number' && Number.isFinite(ms) && ms > 0;

  it.each([
    ['azure-openai', DEFAULT_AZURE_OPENAI_CONFIG.timeoutMs],
    ['bedrock', DEFAULT_BEDROCK_CONFIG.timeoutMs],
    ['claude-code', DEFAULT_CLAUDE_CODE_CONFIG.timeoutMs],
    ['claude', DEFAULT_CLAUDE_CONFIG.timeoutMs],
    ['codex', new CodexProvider().resolveTimeoutMs(undefined)],
    ['cognitum', DEFAULT_COGNITUM_CONFIG.timeoutMs],
    ['gemini', DEFAULT_GEMINI_CONFIG.timeoutMs],
    ['ollama', DEFAULT_OLLAMA_CONFIG.timeoutMs],
    ['openai', DEFAULT_OPENAI_CONFIG.timeoutMs],
    ['openrouter', DEFAULT_OPENROUTER_CONFIG.timeoutMs],
    ['external-cli', DEFAULT_EXTERNAL_CLI_TIMEOUT_MS],
  ])('%s has a finite default timeout', (_name, ms) => {
    expect(finitePositive(ms)).toBe(true);
  });

  it('ollama adaptive timeout stays finite for huge or zero token counts', () => {
    expect(finitePositive(computeAdaptiveTimeoutMs(Number.MAX_SAFE_INTEGER))).toBe(true);
    expect(finitePositive(computeAdaptiveTimeoutMs(0, 0))).toBe(true);
  });
});
