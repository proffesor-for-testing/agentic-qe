/**
 * #1654: code_impact validates its input at the MCP boundary and calls the
 * same code-intelligence domain API as `aqe code impact`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const fleet = vi.hoisted(() => ({
  initialized: true,
  analyzeImpact: vi.fn(),
}));

vi.mock('../../../../src/mcp/handlers/core-handlers.js', () => ({
  isFleetInitialized: () => fleet.initialized,
  getFleetState: () => ({
    kernel: {
      getDomainAPIAsync: async (domain: string) =>
        domain === 'code-intelligence' ? { analyzeImpact: fleet.analyzeImpact } : undefined,
    },
  }),
}));

import { handleCodeImpact } from '../../../../src/mcp/handlers/code-impact-handler';

const ANALYSIS = {
  directImpact: [],
  transitiveImpact: [],
  impactedTests: [],
  riskLevel: 'low',
  recommendations: [],
  testCandidates: [],
  testDiscovery: { status: 'skipped', candidateCount: 0, errors: [], sources: [], summary: 'skipped (static discovery not requested)' },
  coverage: { status: 'unknown', reason: 'no execution evidence' },
};

describe('#1654 code_impact handler', () => {
  let root: string;
  let outside: string;
  const savedRoot = process.env.AQE_PROJECT_ROOT;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1654-root-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1654-outside-')));
    fs.mkdirSync(path.join(root, 'src', 'deep', 'deeper', 'deepest'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'math.js'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(root, 'src', 'math.test.js'), "import { add } from './math.js';\n");
    fs.writeFileSync(path.join(root, 'src', 'deep', 'deeper', 'deepest', 'far.js'), 'export {};\n');
    fs.writeFileSync(path.join(outside, 'secret.js'), 'export {};\n');
    process.env.AQE_PROJECT_ROOT = root;
    fleet.initialized = true;
    fleet.analyzeImpact.mockReset().mockResolvedValue({ success: true, value: ANALYSIS });
  });

  afterEach(() => {
    if (savedRoot === undefined) delete process.env.AQE_PROJECT_ROOT;
    else process.env.AQE_PROJECT_ROOT = savedRoot;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('expands a file target and passes the CLI defaults to the domain API', async () => {
    const result = await handleCodeImpact({ target: path.join(root, 'src', 'math.js') });

    expect(result.success, result.error).toBe(true);
    expect(fleet.analyzeImpact).toHaveBeenCalledWith({
      changedFiles: [path.join(root, 'src', 'math.js')],
      depth: 3,
      includeTests: false,
    });
    expect(result.data).toMatchObject({ changedFiles: [path.join(root, 'src', 'math.js')], riskLevel: 'low' });
    expect(result.data?.testDiscovery?.summary).toBe('skipped (static discovery not requested)');
    expect(result.metadata?.toolName).toBe('code_impact');
  });

  it('walks a directory target like the CLI: no tests, two levels deep', async () => {
    await handleCodeImpact({ target: path.join(root, 'src'), includeTests: true, depth: 5 });

    expect(fleet.analyzeImpact).toHaveBeenCalledWith({
      changedFiles: [path.join(root, 'src', 'math.js')],
      depth: 5,
      includeTests: true,
    });
  });

  it('accepts a changeset with a deleted file inside the project', async () => {
    const deleted = path.join(root, 'src', 'removed.js');
    const result = await handleCodeImpact({ changedFiles: [path.join(root, 'src', 'math.js'), deleted] });

    expect(result.success, result.error).toBe(true);
    expect(fleet.analyzeImpact.mock.calls[0][0].changedFiles).toEqual([path.join(root, 'src', 'math.js'), deleted]);
  });

  it.each([
    [{}, /exactly one of 'target'/],
    [{ target: 'src', changedFiles: ['src/math.js'] }, /exactly one of 'target'/],
    [{ target: '' }, /'target' must be a non-empty path string/],
    [{ changedFiles: 'src/math.js' }, /'changedFiles' must be an array/],
    [{ changedFiles: [] }, /'changedFiles' is empty/],
    [{ changedFiles: Array.from({ length: 201 }, (_, i) => `src/f${i}.js`) }, /limit is 200/],
    [{ target: 'src', depth: 0 }, /'depth' must be an integer from 1 to 10/],
    [{ target: 'src', depth: 2.5 }, /'depth' must be an integer from 1 to 10/],
    [{ target: 'src', includeTests: 'yes' }, /'includeTests' must be a boolean/],
  ])('refuses %j without analyzing', async (params, message) => {
    const result = await handleCodeImpact(params as never);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(message);
    expect(fleet.analyzeImpact).not.toHaveBeenCalled();
  });

  it('refuses a target or changed file outside the project', async () => {
    const byTarget = await handleCodeImpact({ target: path.join(outside, 'secret.js') });
    const byFiles = await handleCodeImpact({ changedFiles: [path.join(outside, 'secret.js')] });

    expect(byTarget.error).toMatch(/outside-project-root/);
    expect(byFiles.error).toMatch(/outside-project-root/);
    expect(fleet.analyzeImpact).not.toHaveBeenCalled();
  });

  it('reports a target with no source files instead of analyzing nothing', async () => {
    fs.mkdirSync(path.join(root, 'empty'));

    const result = await handleCodeImpact({ target: path.join(root, 'empty') });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/No source files to analyze/) });
  });

  it('requires an initialized fleet', async () => {
    fleet.initialized = false;

    const result = await handleCodeImpact({ target: path.join(root, 'src', 'math.js') });

    expect(result).toMatchObject({ success: false, error: 'Fleet not initialized. Call fleet_init first.' });
  });

  it('returns the domain error when the analysis fails', async () => {
    fleet.analyzeImpact.mockResolvedValue({ success: false, error: new Error('topology is in critical state') });

    const result = await handleCodeImpact({ target: path.join(root, 'src', 'math.js') });

    expect(result).toMatchObject({ success: false, error: 'Impact analysis failed: topology is in critical state' });
  });
});
