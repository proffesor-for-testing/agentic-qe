/**
 * #1498: the built MCP server, started in a project that was never
 * initialized, answers initialize / tools/list, read-only tools and
 * store-free tools without creating `.agentic-qe/`. The first tool that
 * writes runs the fleet init itself (once, even for parallel first writes);
 * an explicit fleet_init still works.
 *
 * The filesystem is checked only after the server process has exited: it
 * outlives stdin EOF by a few seconds while it shuts down.
 *
 * Skipped when dist/mcp/bundle.js has not been built.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TOOL_STORE_ACCESS } from '../../../src/mcp/tool-store-access.js';

const MCP = resolve(__dirname, '../../../dist/mcp/bundle.js');

interface RpcResponse { id?: number; result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean }; error?: unknown }
interface Call { method: string; params?: unknown }

/**
 * Send each step in order and wait for its responses (a step that is an array
 * is sent at once, in parallel), then close stdin and wait for the exit.
 */
async function runSession(cwd: string, steps: (Call | Call[])[]): Promise<{ responses: RpcResponse[]; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, AQE_HTTP_PORT: '0', AQE_WORKERS_ENABLED: 'false', AQE_LOOP_DETECTION_ENABLED: 'false' };
  for (const key of ['AQE_PROJECT_ROOT', 'AQE_STORAGE_PATH', 'AQE_MEMORY_PATH', 'AQE_MEMORY_BACKEND']) delete env[key];
  const child = spawn(process.execPath, [MCP], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>((done) => child.on('exit', () => done()));
  const waiting = new Map<number, (r: RpcResponse) => void>();
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line) as RpcResponse;
        if (message.id !== undefined) waiting.get(message.id)?.(message);
      } catch { /* not JSON-RPC */ }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

  let nextId = 1;
  const send = (call: Call): Promise<RpcResponse> => {
    const id = nextId++;
    const response = new Promise<RpcResponse>((done) => waiting.set(id, done));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: call.method, params: call.params ?? {} }) + '\n');
    return response;
  };
  const responses: RpcResponse[] = [];
  try {
    for (const step of steps) {
      const calls = Array.isArray(step) ? step : [step];
      responses.push(...await Promise.all(calls.map(send)));
      if (!Array.isArray(step) && step.method === 'initialize') {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      }
    }
  } finally {
    child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(killer);
  }
  return { responses, stderr };
}

const initialize: Call = { method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'uninit-1498', version: '1' } } };
const tool = (name: string, args: Record<string, unknown> = {}): Call => ({ method: 'tools/call', params: { name, arguments: args } });
const text = (r: RpcResponse) => r.result?.content?.[0]?.text ?? JSON.stringify(r.error);
const payload = (r: RpcResponse) => JSON.parse(text(r)) as { success: boolean; code?: string; error?: string; data?: Record<string, unknown> };
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

// Arguments that make each store-free tool do real work.
const STORE_FREE_CALLS: Record<string, Record<string, unknown>> = {
  infra_healing_status: {},
  model_route: { task: 'fix a typo in README' },
  pipeline_validate: { yaml: 'name: t\nsteps: []' },
  session_cache_stats: {},
  'qe/embeddings/compare': { text1: 'login form', text2: 'sign-in form' },
  'qe/security/url-validate': { url: 'https://example.com/?q=1' },
};
const READ_ONLY_SAMPLE = ['fleet_status', 'fleet_health', 'memory_query', 'memory_usage', 'task_list', 'aqe_health', 'migration_status', 'format_signals'];

describe.skipIf(!existsSync(MCP))('built MCP server in an uninitialized project (#1498)', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'aqe-mcp-1498-'));
    writeFileSync(join(project, 'package.json'), '{"name":"x"}');
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('(a) answers initialize, tools/list, read-only and store-free tools without creating .agentic-qe', async () => {
    // #1682: each call satisfies its schema, so the refusal comes from the init gate.
    const READ_ARGS: Record<string, Record<string, unknown>> = { memory_query: { pattern: '*' }, format_signals: { signals: [] } };
    const reads = READ_ONLY_SAMPLE.map((name) => tool(name, READ_ARGS[name] ?? {}));
    const storeFree = Object.entries(STORE_FREE_CALLS).map(([name, args]) => tool(name, args));
    const { responses: [init, list, ...rest], stderr } = await runSession(project, [
      initialize, { method: 'tools/list' }, ...reads, ...storeFree,
    ]);

    expect(init.result).toBeDefined();
    expect(list.result?.tools?.length).toBeGreaterThan(0);
    for (const response of rest.slice(0, reads.length)) {
      expect(payload(response)).toMatchObject({ success: false, code: 'project_not_initialized' });
      expect(response.result?.isError).toBe(true);
    }
    for (const [index, response] of rest.slice(reads.length).entries()) {
      expect(payload(response).success, `${Object.keys(STORE_FREE_CALLS)[index]}: ${text(response)}`).toBe(true);
    }
    expect(stderr).not.toContain('initializing the fleet');
    expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
  }, 90_000);

  it('(b) a write tool without fleet_init sets the project up and succeeds; fleet_status is then healthy', async () => {
    const { responses: [, stored, status, retrieved] } = await runSession(project, [
      initialize, tool('memory_store', { key: 'k', value: 'v' }), tool('fleet_status'), tool('memory_retrieve', { key: 'k' }),
    ]);

    expect(payload(stored)).toMatchObject({ success: true, data: { stored: true } });
    expect(payload(status)).toMatchObject({ success: true, data: { status: 'healthy' } });
    expect(payload(retrieved)).toMatchObject({ success: true, data: { found: true, value: 'v' } });
    expect(readdirSync(join(project, '.agentic-qe'))).toEqual(expect.arrayContaining(['memory.db', 'sessions']));
  }, 90_000);

  it('(c) two parallel first writes run exactly one fleet init', async () => {
    const { responses: [, first, second], stderr } = await runSession(project, [
      initialize, [tool('memory_store', { key: 'a', value: 1 }), tool('memory_store', { key: 'b', value: 2 })],
    ]);

    expect(payload(first).success, text(first)).toBe(true);
    expect(payload(second).success, text(second)).toBe(true);
    expect(count(stderr, '[MCP] Project not initialized: initializing the fleet for')).toBe(1);
    expect(count(stderr, '[MCP] Fleet ready:')).toBe(1);
    expect(existsSync(join(project, '.agentic-qe', 'memory.db'))).toBe(true);
  }, 90_000);

  it('an explicit fleet_init still creates the store and keeps the caller\'s parameters', async () => {
    const { responses: [, fleet, status], stderr } = await runSession(project, [
      initialize, tool('fleet_init', { topology: 'mesh', maxAgents: 4 }), tool('fleet_status'),
    ]);

    expect(payload(fleet)).toMatchObject({ success: true, data: { topology: 'mesh', maxAgents: 4 } });
    expect(payload(status)).toMatchObject({ success: true, data: { status: 'healthy' } });
    expect(stderr).not.toContain('initializing the fleet');
    expect(existsSync(join(project, '.agentic-qe', 'memory.db'))).toBe(true);
  }, 90_000);

  it('(d) every tool the server registers has a store classification', async () => {
    const { responses: [, list] } = await runSession(project, [initialize, { method: 'tools/list' }]);
    const names = (list.result?.tools ?? []).map((t) => t.name);

    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !Object.hasOwn(TOOL_STORE_ACCESS, name))).toEqual([]);
  }, 90_000);
});
