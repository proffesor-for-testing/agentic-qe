/**
 * #1654: impact analysis is reachable over MCP.
 *
 * Indexes an isolated temp project with `aqe code index`, starts the built
 * MCP server (dist/mcp/bundle.js) there and calls `code_impact` through the
 * JSON-RPC protocol, then runs
 * `aqe code impact --format json` on the same project after the server has
 * exited, and compares the two analyses (CLI/MCP parity).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const bundle = resolve('dist/mcp/bundle.js');
const cliBundle = resolve('dist/cli/bundle.js');

interface ImpactData {
  changedFiles: string[];
  impactedTests: string[];
  riskLevel: string;
  testCandidates: Array<{ path: string; reasons: string[] }>;
  testDiscovery: { status: string; candidateCount: number; sources: string[]; summary: string };
  coverage: { status: string };
  dependencyAnalysis: { status: string; lookups: number; failedLookups: number; failures: unknown[]; summary: string };
}

describe.skipIf(!existsSync(bundle) && !process.env.CI)('code_impact over the MCP protocol (#1654)', () => {
  let child: ChildProcessWithoutNullStreams;
  let root: string;
  let env: NodeJS.ProcessEnv;
  let nextId = 0;
  let stderr = '';
  let mcpDefault: ImpactData;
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
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1654-impact-')));
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'fake-home'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-1654', type: 'module' }));
    writeFileSync(join(root, 'src', 'math.js'), 'export function add(a, b) { return a + b; }\n');
    writeFileSync(join(root, 'src', 'math.test.js'),
      "import { add } from './math.js';\nimport { test } from 'node:test';\nimport assert from 'node:assert';\ntest('add', () => assert.equal(add(1, 2), 3));\n");
    env = { ...process.env, HOME: join(root, 'fake-home'), AQE_PROJECT_ROOT: root, AQE_HTTP_PORT: '0',
      AQE_SESSION_CACHE: 'off', AQE_LOOP_DETECTION_ENABLED: 'false', AQE_LLM_ROUTER_DISABLED: '1', AQE_WORKERS_ENABLED: 'false' };
    delete env.AQE_MEMORY_BACKEND;
    // Index as the issue's repro does (`aqe code index`), which also builds the
    // code hypergraph, before the server opens the store.
    const index = spawnSync(process.execPath, [cliBundle, 'code', 'index', '.', '--include-tests'], {
      cwd: root, env, encoding: 'utf8', timeout: 180000,
    });
    expect(index.status, `${index.stdout}\n${index.stderr}`).toBe(0);
    child = spawn(process.execPath, [bundle], { cwd: root, env, stdio: 'pipe' });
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
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'code-impact-1654', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const fleet = await call('fleet_init', { maxAgents: 2 });
    expect(fleet.success, JSON.stringify(fleet)).toBe(true);
  }, 360000);

  afterAll(async () => {
    await stopServer();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('advertises code_impact with a target/changedFiles/depth/includeTests schema', async () => {
    const list = await request('tools/list', {});
    const tool = list.result.tools.find((t: { name: string }) => t.name === 'code_impact');

    expect(tool, 'code_impact missing from tools/list').toBeDefined();
    expect(Object.keys(tool.inputSchema.properties)).toEqual(['target', 'changedFiles', 'depth', 'includeTests']);
    expect(tool.description.length).toBeLessThan(200);
  }, 60000);

  it('runs the impact analysis for a target, with a truthful discovery status', async () => {
    const result = await call('code_impact', { target: 'src/math.js' });

    expect(result.success, JSON.stringify(result)).toBe(true);
    mcpDefault = result.data;
    expect(mcpDefault.changedFiles).toEqual([join(root, 'src', 'math.js')]);
    expect(mcpDefault.coverage.status).toBe('unknown');
    // Static discovery is not requested by default (as in the CLI).
    expect(mcpDefault.testDiscovery.status).toBe('skipped');
    expect(mcpDefault.testDiscovery.sources).not.toContain('static');
    // The issue's case: hypergraph candidates with static discovery skipped.
    expect(mcpDefault.testCandidates).toEqual([{ path: join(root, 'src', 'math.test.js'), reasons: ['hypergraph_candidate'] }]);
    expect(mcpDefault.testDiscovery).toMatchObject({
      candidateCount: 1,
      sources: ['hypergraph'],
      summary: 'static discovery skipped; hypergraph candidates only',
    });
    // #1665: every dependency read succeeded, so the traversal is complete.
    expect(mcpDefault.dependencyAnalysis).toMatchObject({ status: 'complete', failedLookups: 0, failures: [] });
    expect(mcpDefault.dependencyAnalysis.lookups).toBeGreaterThan(0);
  }, 120000);

  it('runs static discovery when includeTests is set and names it as a source', async () => {
    const result = await call('code_impact', { changedFiles: ['src/math.js'], includeTests: true });

    expect(result.success, JSON.stringify(result)).toBe(true);
    const data: ImpactData = result.data;
    expect(data.testDiscovery.status).toBe('complete');
    expect(data.testDiscovery.sources).toEqual(['static', 'hypergraph']);
    expect(data.testDiscovery.summary).toBe('complete (static discovery and hypergraph)');
    expect(data.testCandidates).toEqual([
      { path: join(root, 'src', 'math.test.js'), reasons: ['name_candidate', 'hypergraph_candidate'] },
    ]);
    // Candidates never lower the risk: same level as without static discovery.
    expect(data.riskLevel).toBe(mcpDefault.riskLevel);
  }, 120000);

  it('refuses a target outside the project without analyzing it', async () => {
    const result = await call('code_impact', { target: '../outside.js' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('outside-project-root');
  }, 60000);

  it('matches `aqe code impact --format json` on the same project', async () => {
    await stopServer();
    const cli = spawnSync(process.execPath, [cliBundle, 'code', 'impact', 'src/math.js', '--format', 'json'], {
      cwd: root, env, encoding: 'utf8', timeout: 180000,
    });
    expect(cli.status, cli.stderr).toBe(0);
    const json = cli.stdout.slice(cli.stdout.indexOf('\n{') + 1);
    const cliImpact: ImpactData = JSON.parse(json.slice(0, json.lastIndexOf('}') + 1));

    for (const field of ['impactedTests', 'riskLevel', 'testCandidates', 'testDiscovery', 'coverage', 'dependencyAnalysis'] as const) {
      expect(cliImpact[field], field).toEqual(mcpDefault[field]);
    }
  }, 200000);
});
