/**
 * #1498: the built MCP server, started in a project that was never
 * initialized, answers initialize / tools/list and read-only tool calls
 * without creating `.agentic-qe/`. An explicit fleet_init creates the store.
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

const MCP = resolve(__dirname, '../../../dist/mcp/bundle.js');

interface RpcResponse { id?: number; result?: { tools?: unknown[]; content?: { text: string }[] }; error?: unknown }

/** Send each request in order, wait for its response, then close stdin and wait for exit. */
async function runSession(cwd: string, calls: { method: string; params?: unknown }[]): Promise<RpcResponse[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, AQE_HTTP_PORT: '0', AQE_WORKERS_ENABLED: 'false' };
  for (const key of ['AQE_PROJECT_ROOT', 'AQE_STORAGE_PATH', 'AQE_MEMORY_PATH', 'AQE_MEMORY_BACKEND']) delete env[key];
  const child = spawn(process.execPath, [MCP], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>((done) => child.on('exit', () => done()));
  const waiting = new Map<number, (r: RpcResponse) => void>();
  let buffer = '';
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
  child.stderr.resume();

  const responses: RpcResponse[] = [];
  try {
    for (const [index, call] of calls.entries()) {
      const id = index + 1;
      const response = new Promise<RpcResponse>((done) => waiting.set(id, done));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: call.method, params: call.params ?? {} }) + '\n');
      responses.push(await response);
      if (call.method === 'initialize') {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      }
    }
  } finally {
    child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(killer);
  }
  return responses;
}

const initialize = { method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'uninit-1498', version: '1' } } };
const tool = (name: string, args: Record<string, unknown> = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
const text = (r: RpcResponse) => r.result?.content?.[0]?.text ?? JSON.stringify(r.error);

describe.skipIf(!existsSync(MCP))('built MCP server in an uninitialized project (#1498)', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'aqe-mcp-1498-'));
    writeFileSync(join(project, 'package.json'), '{"name":"x"}');
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('answers initialize, tools/list and read-only tools without creating .agentic-qe', async () => {
    const [init, list, status, query] = await runSession(project, [
      initialize, { method: 'tools/list' }, tool('fleet_status'), tool('memory_query', { pattern: '*' }),
    ]);

    expect(init.result).toBeDefined();
    expect(list.result?.tools?.length).toBeGreaterThan(0);
    expect(text(status)).toContain('Fleet not initialized. Call fleet_init first.');
    expect(text(query)).toContain('Fleet not initialized. Call fleet_init first.');
    expect(existsSync(join(project, '.agentic-qe'))).toBe(false);
  }, 90_000);

  it('creates the store on an explicit fleet_init, after which tools work', async () => {
    const [, before, fleet, after] = await runSession(project, [
      initialize, tool('fleet_status'), tool('fleet_init'), tool('fleet_status'),
    ]);

    expect(text(before)).toContain('Fleet not initialized');
    expect(text(fleet)).toContain('"success": true');
    expect(text(after)).toContain('"status": "healthy"');
    const entries = readdirSync(join(project, '.agentic-qe'));
    expect(entries).toContain('memory.db');
    // The session journal, held while there was no store, is written now.
    expect(entries).toContain('sessions');
  }, 90_000);
});
