/**
 * #1607: the execute-tests handler refused every absolute Windows test path
 * (`C:\repo\tests\a.test.ts`) with "invalid characters", because its spelling
 * check allowed only `[A-Za-z0-9_./@-]`. On Windows it now also allows `\`,
 * the `~` of 8.3 short names and a leading `C:\` / `C:/` drive (and so UNC
 * `\\server\share\...`). The project-root confinement after it is unchanged,
 * so an absolute path outside the project is still refused.
 *
 * Simulated on Linux: the platform is injected at the test-runner-args module
 * boundary, and the runner process is mocked. The "real host" tests use the
 * host's own absolute paths, so on the Windows runner (windows-npx-fallback.yml)
 * they run real `C:\...` paths through the real confinement.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ platform: 'win32' as NodeJS.Platform }));
const { runTestRunnerProcess, requireTestRunTargets } = vi.hoisted(() => ({
  runTestRunnerProcess: vi.fn(),
  requireTestRunTargets: vi.fn(),
}));

vi.mock('../../../src/shared/test-runner-args.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/test-runner-args.js')>();
  return { ...actual, isAllowedTestPathSpelling: (file: string) => actual.isAllowedTestPathSpelling(file, state.platform) };
});
vi.mock('../../../src/shared/test-runner-process.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), runTestRunnerProcess,
}));
vi.mock('../../../src/shared/test-runner-project.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/test-runner-project.js')>();
  requireTestRunTargets.mockImplementation(actual.requireTestRunTargets);
  return { ...actual, requireTestRunTargets };
});

import { registerTestExecutionHandlers } from '../../../src/coordination/handlers/test-execution-handlers.js';

type Handler = (task: unknown) => Promise<{ success: boolean; value?: unknown; error?: Error }>;

function handler(): Handler {
  const handlers = new Map<string, Handler>();
  registerTestExecutionHandlers({ registerHandler: (type: string, h: never) => { handlers.set(type, h); } } as never);
  return handlers.get('execute-tests')!;
}

const INVALID = /invalid characters/;
// The real function (the module mock above pins its platform for the handler).
const { isAllowedTestPathSpelling } = await vi.importActual<typeof import('../../../src/shared/test-runner-args.js')>(
  '../../../src/shared/test-runner-args.js',
);

describe('isAllowedTestPathSpelling (#1607)', () => {
  it.each([
    'C:\\repo\\tests\\a.test.ts',
    'C:/repo/tests/a.test.ts',
    'c:\\repo/tests\\a.test.ts',
    '\\\\server\\share\\repo\\a.test.ts',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\a.test.ts',
    'tests\\unit\\a.test.ts',
    'tests/unit/a.test.ts',
  ])('should_accept_%s_when_win32', (file) => {
    expect(isAllowedTestPathSpelling(file, 'win32')).toBe(true);
  });

  it.each([
    ['a drive-relative path', 'C:a.test.ts'],
    ['an NTFS stream', 'C:\\repo\\a.test.ts:stream'],
    ['a glob', 'C:\\repo\\*.test.ts'],
    ['a space', 'C:\\my repo\\a.test.ts'],
    ['a cmd.exe variable', '%TEMP%\\a.test.ts'],
    ['a quote', 'C:\\repo\\a".test.ts'],
    ['a device path', '\\\\?\\C:\\repo\\a.test.ts'],
    ['a bare drive', 'C:\\'],
  ])('should_refuse_%s_when_win32', (_label, file) => {
    expect(isAllowedTestPathSpelling(file, 'win32')).toBe(false);
  });

  it.each(['C:\\repo\\a.test.ts', 'C:/repo/a.test.ts', 'a~b.test.ts', 'tests\\a.test.ts'])(
    'should_keepRefusing_%s_when_linux', (file) => {
      expect(isAllowedTestPathSpelling(file, 'linux')).toBe(false);
    },
  );

  it('should_keepAccepting_posixPaths_when_linux', () => {
    expect(isAllowedTestPathSpelling('/home/u/repo/tests/a.test.ts', 'linux')).toBe(true);
    expect(isAllowedTestPathSpelling('tests/unit/@scope/a.test.ts', 'linux')).toBe(true);
  });
});

describe('execute-tests handler with Windows paths (#1607, simulated win32)', () => {
  beforeEach(() => {
    state.platform = 'win32';
    runTestRunnerProcess.mockReset();
    requireTestRunTargets.mockClear();
  });

  it.each([
    'C:\\repo\\tests\\a.test.ts',
    'C:/repo/tests/a.test.ts',
    '\\\\server\\share\\repo\\tests\\a.test.ts',
  ])('should_passTheSpellingCheck_and_reachConfinement_for_%s', async (file) => {
    await handler()({ payload: { testFiles: [file] } });

    expect(requireTestRunTargets).toHaveBeenCalledWith('execute-tests', [file], undefined);
  });

  it('should_stillRefuse_aGlob_beforeConfinement_when_win32', async () => {
    const result = await handler()({ payload: { testFiles: ['C:\\repo\\tests\\*.test.ts'] } });

    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(INVALID);
    expect(requireTestRunTargets).not.toHaveBeenCalled();
    expect(runTestRunnerProcess).not.toHaveBeenCalled();
  });

  it('should_refuse_aWindowsPath_beforeConfinement_when_linux', async () => {
    state.platform = 'linux';

    const result = await handler()({ payload: { testFiles: ['C:\\repo\\tests\\a.test.ts'] } });

    expect(String(result.error?.message)).toMatch(INVALID);
    expect(requireTestRunTargets).not.toHaveBeenCalled();
  });
});

describe('execute-tests handler with absolute host paths (#1607, real confinement)', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    state.platform = process.platform;
    runTestRunnerProcess.mockReset();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe1607-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'aqe1607out-')));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'p', private: true }));
    writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: {} };\n');
    writeFileSync(join(root, 'a.test.ts'), '');
    writeFileSync(join(outside, 'b.test.ts'), '');
    vi.stubEnv('AQE_PROJECT_ROOT', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('should_startTheRunner_with_anAbsolutePathInsideTheProject', async () => {
    runTestRunnerProcess.mockResolvedValue({ status: 1, signal: null, stdout: '', stderr: 'boom' });
    const file = join(root, 'a.test.ts');

    const result = await handler()({ payload: { testFiles: [file] } });

    expect(String(result.error?.message ?? '')).not.toMatch(INVALID);
    expect(runTestRunnerProcess).toHaveBeenCalled();
    const [, args] = runTestRunnerProcess.mock.calls[0];
    // Windows may spell the same file with an 8.3 short name (RUNNER~1) on one
    // side and the long name on the other; compare canonical paths.
    const canonical = (p: string): string => {
      try { return realpathSync.native(p); } catch { return p; }
    };
    expect((args as string[]).map(canonical)).toContain(canonical(file));
  });

  it('should_refuse_anAbsolutePathOutsideTheProject_withoutStartingTheRunner', async () => {
    const result = await handler()({ payload: { testFiles: [join(outside, 'b.test.ts')] } });

    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(/outside-project-root/);
    expect(runTestRunnerProcess).not.toHaveBeenCalled();
  });

  it('should_refuse_aTraversalOutOfTheProject_withoutStartingTheRunner', async () => {
    const sep = process.platform === 'win32' ? '\\' : '/';
    const escaped = `${root}${sep}..${sep}${outside.split(/[\\/]/).pop()}${sep}b.test.ts`;

    const result = await handler()({ payload: { testFiles: [escaped] } });

    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(/outside-project-root/);
    expect(runTestRunnerProcess).not.toHaveBeenCalled();
  });
});
