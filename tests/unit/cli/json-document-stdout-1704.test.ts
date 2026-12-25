/**
 * #1704: with -F json `aqe test generate` and `aqe code complexity` print
 * exactly one JSON document on stdout, also on a project with no source
 * files (the same no-data shape as `aqe coverage -F json`, #1685); progress
 * lines go to stderr and a failure prints {success: false, error}.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestCommand } from '../../../src/cli/commands/test.js';
import { createCodeCommand } from '../../../src/cli/commands/code.js';
import { documentOnlyStdout } from '../../../src/cli/utils/document-stdout.js';
import type { CLIContext } from '../../../src/cli/handlers/interfaces.js';

type Exit = (code: number) => Promise<never>;

let dir: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
let originalLog: typeof console.log;

/** Exit as the real CLI does: nothing after cleanupAndExit runs. */
function exitSpy() {
  return vi.fn(async (code: number): Promise<never> => {
    exitCodes.push(code);
    throw Object.assign(new Error('exit'), { exitCode: code });
  });
}

let exitCodes: number[] = [];

/**
 * The exit code the real CLI would end with: the first cleanupAndExit call
 * (the real one never returns), else 0.
 */
async function run(command: { parseAsync(argv: string[], o: { from: 'user' }): Promise<unknown> }, argv: string[]) {
  try {
    await command.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if ((error as { exitCode?: number }).exitCode === undefined) throw error;
  }
  return exitCodes[0] ?? 0;
}

function stdoutText(): string {
  return stdout.mock.calls.map(call => call.map(String).join(' ')).join('\n');
}

function stdoutDocument(): Record<string, unknown> {
  expect(stdout).toHaveBeenCalledTimes(1);
  return JSON.parse(stdoutText());
}

beforeEach(() => {
  exitCodes = [];
  dir = mkdtempSync(join(tmpdir(), 'aqe-1704-'));
  originalLog = console.log;
  stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  console.log = originalLog;
  rmSync(dir, { recursive: true, force: true });
});

describe('aqe test generate -F json (#1704)', () => {
  const contextWith = (api: unknown) => ({ kernel: { getDomainAPIAsync: vi.fn().mockResolvedValue(api) } }) as unknown as CLIContext;

  it('prints one no-data document on a project with no source files and exits 0', async () => {
    const generateTests = vi.fn();
    const exit = exitSpy();

    const code = await run(createTestCommand(contextWith({ generateTests }), exit as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['generate', dir, '-F', 'json']);

    expect(code).toBe(0);
    expect(generateTests).not.toHaveBeenCalled();
    expect(stdoutDocument()).toEqual({
      tests: [],
      coverageEstimate: null,
      patternsUsed: [],
      measured: false,
      reason: 'no-source-files',
      totalFiles: 0,
      target: dir,
      warning: 'No source files found under the target, so no tests were generated.',
    });
    expect(stderr.mock.calls.flat().join('\n')).toContain('Generating tests');
  });

  it('keeps the progress banner off stdout when tests are generated', async () => {
    writeFileSync(join(dir, 'add.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
    const generated = { tests: [], coverageEstimate: null, patternsUsed: [] };
    const generateTests = vi.fn().mockResolvedValue({ success: true, value: generated });

    const code = await run(createTestCommand(contextWith({ generateTests }), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['generate', dir, '-F', 'json']);

    expect(code).toBe(0);
    expect(stdoutDocument()).toEqual(generated);
  });

  it('prints {success: false, error} and exits 1 when generation fails', async () => {
    writeFileSync(join(dir, 'add.ts'), 'export const x = 1;\n');
    const generateTests = vi.fn().mockResolvedValue({ success: false, error: new Error('model unavailable') });

    const code = await run(createTestCommand(contextWith({ generateTests }), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['generate', dir, '-F', 'json']);

    expect(code).toBe(1);
    expect(stdoutDocument()).toEqual({ success: false, error: 'model unavailable' });
  });

  it('prints {success: false, error} when AQE cannot initialize', async () => {
    const code = await run(createTestCommand(contextWith({}), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(false)),
      ['generate', dir, '-F', 'json']);

    expect(code).toBe(0); // ensureInitialized sets process.exitCode itself (#758)
    expect(stdoutDocument()).toMatchObject({ success: false, error: expect.stringMatching(/could not initialize/) });
  });

  it('text format is unchanged: the message goes to stdout', async () => {
    await run(createTestCommand(contextWith({ generateTests: vi.fn() }), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['generate', dir]);

    expect(stdoutText()).toContain('No source files found');
    expect(console.log).toBe(stdout);
  });
});

describe('aqe test execute -F json with no test files (#1704)', () => {
  it('prints one no-data document with null counts and exits 0', async () => {
    const runTests = vi.fn();
    const context = { kernel: { getDomainAPIAsync: vi.fn().mockResolvedValue({ runTests }) } } as unknown as CLIContext;

    const code = await run(createTestCommand(context, exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['execute', dir, '-F', 'json']);

    expect(code).toBe(0);
    expect(runTests).not.toHaveBeenCalled();
    expect(stdoutDocument()).toMatchObject({ passed: null, failed: null, skipped: null, measured: false, reason: 'no-test-files', totalFiles: 0 });
  });
});

describe('aqe code -F json (#1704)', () => {
  const codeContext = (api: unknown = {}) => ({ kernel: { getDomainAPIAsync: vi.fn().mockResolvedValue(api) } }) as unknown as CLIContext;

  it('complexity prints one no-data document with null aggregates on an empty project', async () => {
    mkdirSync(join(dir, 'src'));

    const code = await run(createCodeCommand(codeContext(), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['complexity', dir, '-F', 'json']);

    expect(code).toBe(0);
    expect(stdoutDocument()).toEqual({
      filesAnalyzed: 0,
      aggregate: { totalCyclomatic: null, avgCyclomatic: null, maxCyclomatic: null, estimatedBugs: null, highComplexityFiles: null },
      files: [],
      measured: false,
      reason: 'no-source-files',
      totalFiles: 0,
      target: dir,
      warning: 'No source files found under the target, so no complexity was measured.',
    });
  });

  it('a failed action prints {success: false, error} with the reason and exits 1', async () => {
    const code = await run(createCodeCommand(codeContext(), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['bogus', '-F', 'json']);

    expect(code).toBe(1);
    expect(stdoutDocument()).toEqual({ success: false, error: 'Unknown action: bogus' });
  });

  it('a failed deps mapping now exits 1 with a document instead of exit 0', async () => {
    const mapDependencies = vi.fn().mockResolvedValue({ success: false, error: new Error('graph unavailable') });

    const code = await run(createCodeCommand(codeContext({ mapDependencies }), exitSpy() as unknown as Exit, vi.fn().mockResolvedValue(true)),
      ['deps', dir, '-F', 'json']);

    expect(code).toBe(1);
    expect(stdoutDocument()).toEqual({ success: false, error: 'Failed: graph unavailable' });
  });
});

describe('documentOnlyStdout', () => {
  it('reroutes console.log to stderr until emit, then restores it', () => {
    const out = documentOnlyStdout(true);
    console.log('progress');
    out.emit('{"a":1}');
    console.log('after');

    expect(stderr).toHaveBeenCalledWith('progress');
    expect(stdout.mock.calls).toEqual([['{"a":1}'], ['after']]);
    expect(out.emitted).toBe(true);
    expect(out.lastLine).toBe('progress');
  });

  it('restore() is idempotent and leaves console.log as it was', () => {
    const out = documentOnlyStdout(true);
    out.restore();
    out.restore();

    expect(console.log).toBe(stdout);
    expect(out.emitted).toBe(false);
  });

  it('does nothing for text output', () => {
    const out = documentOnlyStdout(false);

    expect(console.log).toBe(stdout);
    out.emit('hello');
    expect(stdout).toHaveBeenCalledWith('hello');
  });
});
