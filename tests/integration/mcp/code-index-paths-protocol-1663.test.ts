/**
 * #1663: `code_index` over MCP stores absolute paths for a relative target.
 *
 * Starts the built MCP server (dist/mcp/bundle.js) in an isolated temp project,
 * calls `code_index {"target":"src"}` and then `code_impact` through the
 * JSON-RPC protocol, and checks that every path in the result is absolute.
 * Then indexes a second copy of the project with `aqe code index` and runs
 * `aqe code impact --format json` after the server has exited, and compares
 * the paths (CLI/MCP parity). Before the fix the MCP-indexed candidate was
 * 'src/math.test.js' next to the absolute changed file.
 *
 * #1666: `code_index` over MCP also rebuilds the code hypergraph, as
 * `aqe code index` does, so both entry points give the same candidate reasons
 * and recommendations. Before that fix the MCP candidate lacked
 * 'hypergraph_candidate'.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const bundle = resolve('dist/mcp/bundle.js');
const cliBundle = resolve('dist/cli/bundle.js');

interface ImpactData {
  changedFiles?: string[];
  impactedTests: string[];
  testCandidates: Array<{ path: string; reasons: string[] }>;
  recommendations: string[];
}

function makeProject(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'fake-home'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-1663', type: 'module' }));
  writeFileSync(join(root, 'src', 'math.js'), 'export function add(a, b) { return a + b; }\n');
  writeFileSync(join(root, 'src', 'math.test.js'),
    "import { add } from './math.js';\nimport { test } from 'node:test';\nimport assert from 'node:assert';\ntest('add', () => assert.equal(add(1, 2), 3));\n");
  return root;
}

function envFor(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'fake-home'), AQE_PROJECT_ROOT: root, AQE_HTTP_PORT: '0',
    AQE_SESSION_CACHE: 'off', AQE_LOOP_DETECTION_ENABLED: 'false', AQE_LLM_ROUTER_DISABLED: '1', AQE_WORKERS_ENABLED: 'false' };
  delete env.AQE_MEMORY_BACKEND;
  return env;
}

/** Every path a result reports, relative to its project root ('' marks a path that was not absolute). */
function projectPaths(root: string, data: ImpactData): {
  changed: string[]; tests: string[]; candidates: string[]; reasons: string[][]; recommendations: string[];
} {
  const rel = (p: string): string => (isAbsolute(p) ? relative(root, p) : `NOT-ABSOLUTE:${p}`);
  return {
    changed: (data.changedFiles ?? []).map(rel),
    tests: data.impactedTests.map(rel),
    candidates: data.testCandidates.map((c) => rel(c.path)),
    reasons: data.testCandidates.map((c) => c.reasons),
    recommendations: data.recommendations.map((r) => r.split(root + '/').join('')),
  };
}

describe.skipIf(!existsSync(bundle) && !process.env.CI)('code_index paths over the MCP protocol (#1663)', () => {
  let child: ChildProcessWithoutNullStreams;
  let mcpRoot: string;
  let cliRoot: string;
  let nextId = 0;
  let stderr = '';
  let mcpImpact: ImpactData;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++nextId;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}\n${stderr.slice(-2000)}`));
      }, 90000);
      pending.set(id, { resolve: resolvePromise, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await request('tools/call', { name, arguments: args });
    expect(response.error, `${name}: ${JSON.stringify(response.error)}`).toBeUndefined();
    return JSON.parse(response.result.content[0].text);
  }

  /** The MCP server can outlive a signal for seconds holding memory.db: wait for its exit. */
  async function stopServer(): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolvePromise => child.once('exit', resolvePromise));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    await exited;
    clearTimeout(timer);
  }

  beforeAll(async () => {
    mcpRoot = makeProject('aqe-1663-mcp-');
    cliRoot = makeProject('aqe-1663-cli-');
    child = spawn(process.execPath, [bundle], { cwd: mcpRoot, env: envFor(mcpRoot), stdio: 'pipe' });
    child.stderr.on('data', data => { stderr += String(data); });
    createInterface({ input: child.stdout }).on('line', line => {
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    });
    child.on('exit', code => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Server exited ${code}: ${stderr.slice(-2000)}`));
      }
      pending.clear();
    });
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'code-index-1663', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const fleet = await call('fleet_init', { maxAgents: 2 });
    expect(fleet.success, JSON.stringify(fleet)).toBe(true);
  }, 360000);

  afterAll(async () => {
    await stopServer();
    for (const root of [mcpRoot, cliRoot]) if (root) rmSync(root, { recursive: true, force: true });
  });

  it('indexes a relative target', async () => {
    const result = await call('code_index', { target: 'src', saveResults: false });

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.data.filesIndexed).toBe(2);
  }, 200000);

  it('reports only absolute paths from the MCP-built index in code_impact', async () => {
    const result = await call('code_impact', { changedFiles: ['src/math.js'], includeTests: true });

    expect(result.success, JSON.stringify(result)).toBe(true);
    mcpImpact = result.data;
    expect(mcpImpact.changedFiles).toEqual([join(mcpRoot, 'src', 'math.js')]);
    expect(mcpImpact.impactedTests).toEqual([join(mcpRoot, 'src', 'math.test.js')]);
    expect(mcpImpact.testCandidates).toEqual([
      { path: join(mcpRoot, 'src', 'math.test.js'), reasons: ['name_candidate', 'hypergraph_candidate'] },
    ]);
    expect(mcpImpact.recommendations).toContain(`Run these 1 tests: ${join(mcpRoot, 'src', 'math.test.js')}`);
    expect(mcpImpact.recommendations).toContain('Hypergraph analysis found 1 additional test(s) to run');
  }, 120000);

  it('still refuses a target outside the project', async () => {
    const result = await call('code_index', { target: '../outside', saveResults: false });

    expect(result.success).toBe(false);
    expect(result.error).toContain('outside-project-root');
  }, 60000);

  it('matches the paths of `aqe code index` + `aqe code impact --format json` on the same project', async () => {
    await stopServer();
    const env = envFor(cliRoot);
    const index = spawnSync(process.execPath, [cliBundle, 'code', 'index', '.', '--include-tests'], {
      cwd: cliRoot, env, encoding: 'utf8', timeout: 180000,
    });
    expect(index.status, `${index.stdout}\n${index.stderr}`).toBe(0);
    const cli = spawnSync(process.execPath, [cliBundle, 'code', 'impact', 'src/math.js', '--include-tests', '--format', 'json'], {
      cwd: cliRoot, env, encoding: 'utf8', timeout: 180000,
    });
    expect(cli.status, cli.stderr).toBe(0);
    const json = cli.stdout.slice(cli.stdout.indexOf('\n{') + 1);
    const cliImpact: ImpactData = JSON.parse(json.slice(0, json.lastIndexOf('}') + 1));

    // #1666: both entry points build the code hypergraph while indexing, so
    // the candidates, their reasons and the recommendations match too.
    const mcp = projectPaths(mcpRoot, mcpImpact);
    const cliPaths = projectPaths(cliRoot, cliImpact);
    expect(cliPaths).toEqual({ ...mcp, changed: cliPaths.changed });
    expect(mcp.changed).toEqual(['src/math.js']);
    expect(mcp.tests).toEqual(['src/math.test.js']);
    expect(mcp.candidates).toEqual(['src/math.test.js']);
    expect(mcp.reasons).toEqual([['name_candidate', 'hypergraph_candidate']]);
  }, 400000);
});
