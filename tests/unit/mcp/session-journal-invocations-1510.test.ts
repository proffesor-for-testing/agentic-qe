/**
 * #1510: every admitted MCP tool call journals one start and one terminal
 * record that share an invocation ID, on every response path of
 * handleToolsCall: handler return, cache hit, domain failure, thrown error and
 * serialization failure. Overlapping same-name calls settle only themselves.
 * The journal goes to a disposable AQE_PROJECT_ROOT.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCPProtocolServer } from '../../../src/mcp/protocol-server';
import { getSessionCache, resetSessionCache } from '../../../src/optimization/session-cache';
import { summarizeInvocations } from '../../../src/mcp/services/session-invocations';
import type { SessionEntry } from '../../../src/mcp/services/session-store';

type EnvKey = 'AQE_SESSION_DURABILITY' | 'AQE_LOOP_DETECTION_ENABLED' | 'AQE_COMPACTION_DISABLED' | 'AQE_MICROCOMPACT';
const EXECUTION_ERROR = { content: [{ type: 'text', text: JSON.stringify({ success: false, code: 'tool_execution_error', error: 'Tool execution failed' }) }], isError: true };

let root: string;
let servers: MCPProtocolServer[];

function createServer(env: Partial<Record<EnvKey, string>> = {}): MCPProtocolServer {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const server = new MCPProtocolServer();
  servers.push(server);
  return server;
}

function register(server: MCPProtocolServer, name: string, handler: (params: Record<string, unknown>) => Promise<unknown>, cacheable = true): void {
  server['registerTool']({
    definition: { name, description: name, category: 'core', isConcurrencySafe: cacheable, parameters: [] },
    handler,
  });
}

function journal(server: MCPProtocolServer): SessionEntry[] {
  const store = server['sessionStore'];
  store.flush();
  const file = store.getFilePath();
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

const call = (server: MCPProtocolServer, name: string, args: Record<string, unknown> = {}) =>
  server['handleToolsCall']({ name, arguments: args });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-journal-1510-')));
  // An initialized project: since #1498 the session journal is written only
  // once the project has the config.yaml that `aqe init` creates.
  fs.mkdirSync(path.join(root, '.agentic-qe'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agentic-qe', 'config.yaml'), 'version: "3"\n');
  // Pin every env input the server reads on these paths; the developer shell
  // exports AQE_* settings that CI does not.
  vi.stubEnv('AQE_PROJECT_ROOT', root);
  vi.stubEnv('AQE_MEMORY_PATH', path.join(root, '.agentic-qe', 'memory.db'));
  vi.stubEnv('AQE_SESSION_CACHE', 'on');
  vi.stubEnv('AQE_LOOP_DETECTION_ENABLED', 'false');
  vi.stubEnv('AQE_SESSION_DURABILITY', undefined);
  vi.stubEnv('AQE_MEMORY_BACKEND', undefined);
  vi.stubEnv('AQE_COMPACTION_DISABLED', undefined);
  vi.stubEnv('AQE_MICROCOMPACT', undefined);
  resetSessionCache();
  getSessionCache({ persistToDb: false });
  servers = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers) await server.stop();
  resetSessionCache();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('MCP session journal invocation identity (#1510)', () => {
  it('journals a cache hit as its own cache-served terminal without running the handler or post-hooks', async () => {
    const server = createServer();
    const handler = vi.fn(async () => ({ success: true, data: { value: 42 } }));
    register(server, 'fixture_read', handler);
    const postHooks = vi.spyOn(server['middlewareChain'], 'executePostHooks');

    const warm = await call(server, 'fixture_read', { q: 1 });
    const cached = await call(server, 'fixture_read', { q: 1 });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(postHooks).toHaveBeenCalledTimes(1);
    expect(cached).toEqual(warm);
    expect(warm).toEqual({ content: [{ type: 'text', text: JSON.stringify({ success: true, data: { value: 42 } }, null, 2) }] });

    const rows = journal(server);
    expect(rows.map(r => [r.type, r.disposition, r.state])).toEqual([
      ['tool_call', undefined, 'running'], ['tool_result', 'completed', 'idle'],
      ['tool_call', undefined, 'running'], ['tool_result', 'cache-served', 'idle'],
    ]);
    expect(rows.every(r => r.schemaVersion === 2)).toBe(true);
    expect(rows[0].invocationId).toBe(rows[1].invocationId);
    expect(rows[2].invocationId).toBe(rows[3].invocationId);
    expect(rows[0].invocationId).not.toBe(rows[2].invocationId);
    expect(JSON.stringify(cached)).not.toContain(rows[2].invocationId!);
    expect(summarizeInvocations(rows)).toMatchObject({ state: 'idle', counts: { completed: 1, 'cache-served': 1 } });
  });

  it.each(['fails', 'completes'] as const)(
    'settles overlapping identical same-name calls out of order under a frozen clock; the first %s',
    async firstOutcome => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const server = createServer();
      const releases: Array<(value: unknown) => void> = [];
      register(server, 'fixture_slow', () => new Promise(resolve => { releases.push(resolve); }));
      const stepIds: string[] = [];
      const adapt = server['eventAdapter'].adapt.bind(server['eventAdapter']);
      vi.spyOn(server['eventAdapter'], 'adapt').mockImplementation((event: any) => {
        if (event?.type === 'progress') stepIds.push(event.stepId);
        return adapt(event);
      });

      const first = call(server, 'fixture_slow', { same: true });
      const second = call(server, 'fixture_slow', { same: true });
      await vi.waitFor(() => expect(releases).toHaveLength(2));

      releases[1]({ success: true, data: 'second' });
      const secondResponse = await second;
      expect(server['invocationRecorder'].pendingCount()).toBe(1);
      releases[0](firstOutcome === 'fails' ? { success: false, error: 'first failed' } : { success: true, data: 'first' });
      const firstResponse = await first;

      expect(JSON.parse(secondResponse.content[0].text).data).toBe('second');
      expect(firstResponse.isError === true).toBe(firstOutcome === 'fails');
      expect(new Set(stepIds).size).toBe(2);

      const rows = journal(server);
      const [startA, startB, endB, endA] = rows;
      expect(startA.invocationId).not.toBe(startB.invocationId);
      expect(endB).toMatchObject({ invocationId: startB.invocationId, disposition: 'completed', state: 'running', result: { data: 'second' } });
      expect(endA).toMatchObject({
        invocationId: startA.invocationId,
        disposition: firstOutcome === 'fails' ? 'failed' : 'completed',
        state: 'idle',
      });
      expect(rows.slice(0, 3).every(r => r.state === 'running')).toBe(true);
      expect(summarizeInvocations(rows)).toMatchObject({ state: 'idle', pending: [], diagnostics: [] });
    },
  );

  it('journals a handler throw as an error terminal and keeps the error envelope', async () => {
    const server = createServer();
    register(server, 'fixture_throw', async () => { throw new Error('handler exploded'); }, false);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await call(server, 'fixture_throw')).toEqual(EXECUTION_ERROR);

    const [startRow, endRow] = journal(server);
    expect(endRow).toMatchObject({
      type: 'error', disposition: 'error', invocationId: startRow.invocationId, state: 'requires_action',
      result: { message: 'handler exploded', kind: 'thrown' },
    });
  });

  it('journals a domain failure as failed and keeps the isError content envelope', async () => {
    const server = createServer();
    register(server, 'fixture_fail', async () => ({ success: false, error: 'not found' }), false);

    const response = await call(server, 'fixture_fail');

    expect(response).toEqual({ content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'not found' }, null, 2) }], isError: true });
    expect(journal(server)[1]).toMatchObject({ type: 'tool_result', disposition: 'failed', state: 'idle' });
  });

  it('journals a serialization failure at the response boundary', async () => {
    // Compaction and microcompact also serialize results in post-hooks; turn
    // them off so the response boundary is the first serializer.
    const server = createServer({ AQE_COMPACTION_DISABLED: 'true', AQE_MICROCOMPACT: 'false' });
    register(server, 'fixture_bigint', async () => ({ success: true, data: { n: BigInt(1) } }), false);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await call(server, 'fixture_bigint')).toEqual(EXECUTION_ERROR);
    expect(journal(server)[1]).toMatchObject({ type: 'error', disposition: 'error', result: { kind: 'serialization' } });
  });

  it('does not journal calls refused before admission', async () => {
    const server = createServer({ AQE_LOOP_DETECTION_ENABLED: 'true' });
    register(server, 'fixture_repeat', async () => ({ success: true }), false);

    await expect(call(server, 'no_such_tool')).rejects.toThrow(/Unknown tool/);
    const responses = [];
    for (let i = 0; i < 6; i++) responses.push(await call(server, 'fixture_repeat', { same: 1 }));
    const blocked = responses.filter(r => r.isError === true).length;

    expect(blocked).toBeGreaterThan(0);
    const summary = summarizeInvocations(journal(server));
    expect(summary.counts.completed).toBe(responses.length - blocked);
    expect(summary.settled.every(r => r.toolName === 'fixture_repeat')).toBe(true);
    expect(summary.state).toBe('idle');
  });

  it('writes nothing when AQE_SESSION_DURABILITY=false', async () => {
    const server = createServer({ AQE_SESSION_DURABILITY: 'false' });
    register(server, 'fixture_read', async () => ({ success: true }));

    await call(server, 'fixture_read');

    expect(journal(server)).toEqual([]);
  });
});
