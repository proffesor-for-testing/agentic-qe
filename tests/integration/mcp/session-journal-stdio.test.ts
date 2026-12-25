/**
 * Session journal over the real built MCP stdio server.
 *
 * The partial-write cases are ported from Rudy Celekli's #956 (closed) as a
 * regression guard for #965: a batch write that fails partway must resume from
 * the bytes already on disk, so the transcript holds every lifecycle row once,
 * in parent order, and stays resumable.
 *
 * The persistent-failure case covers #983 item 1 (found by Rudy's #959): while
 * the disk stays full, the 100 ms batch timer must not throw into
 * 'uncaughtException', which the MCP entry logs as "[AQE] FATAL" on every tick.
 *
 * Faults come from tests/fixtures/session-write-fault.cjs, preloaded with
 * --require into the child only, and limited to that child's own journal.
 */
import { describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { resumeSession } from '../../../src/mcp/services/session-resume';

const bundle = process.env.AQE_JOURNAL_TEST_BUNDLE ?? resolve('dist/mcp/bundle.js');
const fixture = resolve('tests/fixtures/session-write-fault.cjs');
const frozenClock = resolve('tests/fixtures/frozen-clock.cjs');
type FaultMode = 'none' | 'partial' | 'persistent';

interface Server {
  root: string;
  child: ChildProcessWithoutNullStreams;
  stderr: () => string;
  request: (method: string, params: Record<string, unknown>) => Promise<any>;
  /** Write several tools/call requests in one stdin chunk. */
  burst: (calls: Array<Record<string, unknown>>) => { ids: number[]; responses: Array<Promise<any>> };
  /** JSON-RPC response ids in the order they arrived. */
  arrivals: () => number[];
  dispose: () => Promise<void>;
}

interface StartOptions {
  env?: NodeJS.ProcessEnv;
  freezeClock?: boolean;
}

function startServer(mode: FaultMode, options: StartOptions = {}): Server {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-journal-stdio-')));
  // An initialized project: in one that is not, the journal stays buffered
  // until fleet_init creates the store (#1498).
  mkdirSync(join(root, '.agentic-qe'));
  writeFileSync(join(root, '.agentic-qe', 'config.yaml'), 'version: "3"\n');
  const env: NodeJS.ProcessEnv = { ...process.env, AQE_JOURNAL_FAULT_ROOT: root, AQE_PROJECT_ROOT: root, AQE_HTTP_PORT: '0',
    AQE_SESSION_CACHE: 'off', AQE_LOOP_DETECTION_ENABLED: 'false', AQE_LLM_ROUTER_DISABLED: '1', AQE_SESSION_DURABILITY: 'true' };
  delete env.AQE_MEMORY_BACKEND;
  // Developer shells export AQE_* settings CI does not; keep the child on its own root.
  delete env.AQE_MEMORY_PATH;
  delete env.AQE_V3_REASONING_BANK;
  Object.assign(env, options.env);
  if (mode !== 'none') env.AQE_JOURNAL_FAULT_MODE = mode;
  const preload = [...(mode === 'none' ? [] : ['--require', fixture]), ...(options.freezeClock ? ['--require', frozenClock] : [])];
  const child = spawn(process.execPath, [...preload, bundle], { cwd: root, env, stdio: 'pipe' });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const reader = createInterface({ input: child.stdout });
  const arrivals: number[] = [];
  reader.on('line', line => {
    let value: any;
    try { value = JSON.parse(line); } catch { return; }
    if (typeof value.id === 'number') arrivals.push(value.id);
    const waiter = pending.get(value.id);
    if (!waiter) return;
    clearTimeout(waiter.timer); pending.delete(value.id); waiter.resolve(value);
  });
  child.on('exit', code => {
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(`MCP exit ${code}: ${stderr.slice(-2000)}`)); }
    pending.clear();
  });
  const request = (method: string, params: Record<string, unknown>) => new Promise<any>((resolvePromise, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout ${method}: ${stderr.slice(-2000)}`)); }, 10000);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const burst = (calls: Array<Record<string, unknown>>) => {
    const ids: number[] = [];
    const responses = calls.map(params => new Promise<any>((resolvePromise, reject) => {
      const id = ++nextId;
      ids.push(id);
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout burst: ${stderr.slice(-2000)}`)); }, 10000);
      pending.set(id, { resolve: resolvePromise, reject, timer });
    }));
    child.stdin.write(ids.map((id, i) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: calls[i] })).join('\n') + '\n');
    return { ids, responses };
  };
  const dispose = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolvePromise => child.once('exit', resolvePromise));
      child.kill('SIGKILL');
      await exited;
    }
    reader.close();
    for (const waiter of pending.values()) clearTimeout(waiter.timer);
    rmSync(root, { recursive: true, force: true });
  };
  return { root, child, stderr: () => stderr, request, burst, arrivals: () => [...arrivals], dispose };
}

async function initialize(server: Server): Promise<void> {
  const initialized = await server.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'owned-journal-fixture', version: '1' } });
  expect(initialized.error).toBeUndefined();
  server.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  expect((await server.request('tools/list', {})).result.tools.some((tool: any) => tool.name === 'fleet_status')).toBe(true);
}

async function callFleetStatus(server: Server): Promise<void> {
  const result = await server.request('tools/call', { name: 'fleet_status', arguments: {} });
  expect(result.error).toBeUndefined();
  // The real tool response is journaled; no external model is called.
  expect(result.result.content[0].text).toBeTruthy();
}

async function waitFor(condition: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe.skipIf(!existsSync(bundle) && !process.env.CI)('session journal over built MCP stdio', () => {
  it.each([false, true])('keeps every lifecycle row once with a partial batch write injected=%s (#965)', async inject => {
    const server = startServer(inject ? 'partial' : 'none');
    try {
      await initialize(server);
      for (let i = 0; i < 3; i++) await callFleetStatus(server);
      if (inject) {
        await waitFor(() => server.stderr().includes('TEST journal fault injected'), 2000);
        expect(server.stderr()).toContain('TEST journal fault injected (partial)');
        await callFleetStatus(server);
      }
      const exited = new Promise<void>(resolvePromise => server.child.once('exit', () => resolvePromise()));
      await server.request('shutdown', {});
      await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Owned MCP shutdown timeout')), 5000).unref())]);
      expect(server.child.exitCode).toBe(0);

      const directory = join(server.root, '.agentic-qe', 'sessions');
      const files = readdirSync(directory);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/\.jsonl$/);
      const path = join(directory, files[0]);
      const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const calls = inject ? 4 : 3;
      expect(rows.map(row => row.type)).toEqual(Array.from({ length: calls }, () => ['tool_call', 'tool_result']).flat());
      expect(new Set(rows.map(row => row.uuid)).size).toBe(calls * 2);
      expect(rows.map(row => row.parentUuid)).toEqual([null, ...rows.slice(0, -1).map(row => row.uuid)]);
      expect(resumeSession(path, { sessionRoot: directory, allowLegacyUnverified: true }).canResume).toBe(true);
    } finally {
      await server.dispose();
    }
  }, 20000);

  it('logs no FATAL from the batch timer while the disk stays full (#983)', async () => {
    const server = startServer('persistent');
    try {
      await initialize(server);
      // Each call appends two rows, so each schedules a batch-timer flush that fails.
      for (let i = 0; i < 4; i++) {
        await callFleetStatus(server);
        await sleep(150);
      }
      await waitFor(() => server.stderr().includes('TEST journal fault injected'), 2000);
      expect(server.stderr()).toContain('TEST journal fault injected (persistent)');
      await sleep(300);

      expect(server.stderr()).not.toMatch(/FATAL uncaught exception: ENOSPC/);
      // The server keeps answering, and the one-time buffer WARN fires at most
      // once (the default cap is far above these few rows, so here not at all).
      await callFleetStatus(server);
      expect(server.stderr().match(/WARN session journal/g)?.length ?? 0).toBeLessThanOrEqual(1);

      // Shutdown's close() flush still fails on the full disk; the server's
      // best-effort shutdown absorbs it and exits cleanly.
      const exited = new Promise<void>(resolvePromise => server.child.once('exit', () => resolvePromise()));
      server.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 9999, method: 'shutdown', params: {} }) + '\n');
      await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Owned MCP shutdown timeout')), 5000).unref())]);
      expect(server.child.exitCode).toBe(0);
      expect(server.stderr()).not.toMatch(/FATAL uncaught exception: ENOSPC/);
    } finally {
      await server.dispose();
    }
  }, 20000);
  describe('invocation identity (#1510)', () => {
    const cacheOn = { AQE_SESSION_CACHE: 'on' };
    const yaml = (name: string) => `id: ${name}\nname: ${name}\nsteps:\n  - id: s1\n    name: Step\n    domain: test-generation\n    action: generate\n`;
    const validate = (args: Record<string, unknown>) => ({ name: 'pipeline_validate', arguments: args });

    async function shutdownAndReadJournal(server: Server): Promise<{ rows: any[]; path: string; directory: string }> {
      const exited = new Promise<void>(resolvePromise => server.child.once('exit', () => resolvePromise()));
      await server.request('shutdown', {});
      await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Owned MCP shutdown timeout')), 5000).unref())]);
      expect(server.child.exitCode).toBe(0);
      const directory = join(server.root, '.agentic-qe', 'sessions');
      const files = readdirSync(directory);
      expect(files).toHaveLength(1);
      const path = join(directory, files[0]);
      return { rows: readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)), path, directory };
    }

    /** Start/terminal pairs keyed by invocation ID, in start order. */
    function pairs(rows: any[]) {
      const byId = new Map<string, { start?: number; end?: number; disposition?: string; endState?: string; toolName?: string }>();
      rows.forEach((row, position) => {
        expect(row.schemaVersion).toBe(2);
        expect(typeof row.invocationId).toBe('string');
        const pair = byId.get(row.invocationId) ?? {};
        if (row.type === 'tool_call') { expect(pair.start).toBeUndefined(); pair.start = position; pair.toolName = row.toolName; }
        else { expect(pair.end).toBeUndefined(); pair.end = position; pair.disposition = row.disposition; pair.endState = row.state; }
        byId.set(row.invocationId, pair);
      });
      for (const pair of byId.values()) expect(pair.start).toBeLessThan(pair.end!);
      return [...byId.values()];
    }

    it('journals a warm cacheable call and its cache-served repeat as two complete pairs; the handler runs once', async () => {
      const server = startServer('none', { env: cacheOn });
      try {
        await initialize(server);
        const warm = await server.request('tools/call', validate({ yaml: yaml('warm') }));
        const cached = await server.request('tools/call', validate({ yaml: yaml('warm') }));
        expect(warm.error).toBeUndefined();
        expect(JSON.parse(warm.result.content[0].text)).toMatchObject({ success: true, data: { valid: true, name: 'warm' } });
        // Unchanged MCP content: the cache-served response is the handler's response.
        expect(cached.result).toEqual(warm.result);

        // Cross-check with the server's own counters: one miss (the handler
        // ran), one hit, and the handler-only post-hooks ran for one call.
        const stats = JSON.parse((await server.request('tools/call', { name: 'session_cache_stats', arguments: {} })).result.content[0].text).data;
        expect(stats).toMatchObject({ hits: 1, misses: 1, size: 1 });
        expect(stats.compaction.conversationMessages).toBe(2);

        const { rows, path, directory } = await shutdownAndReadJournal(server);
        const [first, second, statsCall] = pairs(rows);
        expect(rows).toHaveLength(6);
        expect([first.disposition, second.disposition, statsCall.disposition]).toEqual(['completed', 'cache-served', 'completed']);
        expect(rows[3].result).toEqual(JSON.parse(cached.result.content[0].text));
        expect(JSON.stringify(cached)).not.toContain(rows[2].invocationId);
        const resumed = resumeSession(path, { sessionRoot: directory, allowLegacyUnverified: true });
        expect(resumed.canResume).toBe(true);
        expect(resumed.invocations).toMatchObject({ state: 'idle', pending: [], diagnostics: [], counts: { completed: 2, 'cache-served': 1 } });
      } finally {
        await server.dispose();
      }
    }, 20000);

    it('settles overlapping same-name calls out of order under a frozen clock without an early idle', async () => {
      const server = startServer('none', { env: cacheOn, freezeClock: true });
      try {
        await initialize(server);
        await server.request('tools/call', validate({ yaml: yaml('warm') }));

        // The first call of each burst runs the handler; the second is a cache
        // hit with fewer steps and settles first. First fails, then completes.
        const outcomes: Array<{ first: any; second: any; order: number[] }> = [];
        // #1682: an empty yaml passes the schema and fails in the handler; {}
        // would now be refused before the journal, so it would not overlap.
        for (const firstArgs of [{ yaml: '' }, { yaml: yaml('fresh') }]) {
          const before = server.arrivals().length;
          const { ids, responses } = server.burst([validate(firstArgs), validate({ yaml: yaml('warm') })]);
          const [first, second] = await Promise.all(responses);
          outcomes.push({ first, second, order: server.arrivals().slice(before).map(id => ids.indexOf(id)) });
        }
        // Identical arguments on a concurrency-safe tool: both run the handler.
        const same = server.burst([validate({ yaml: yaml('twin') }), validate({ yaml: yaml('twin') })]);
        const [twinA, twinB] = await Promise.all(same.responses);

        expect(outcomes.map(o => o.order)).toEqual([[1, 0], [1, 0]]);
        expect(outcomes[0].first.result.isError).toBe(true);
        expect(JSON.parse(outcomes[0].first.result.content[0].text)).toMatchObject({ success: false });
        expect(JSON.parse(outcomes[1].first.result.content[0].text).data.name).toBe('fresh');
        for (const { second } of outcomes) expect(JSON.parse(second.result.content[0].text).data.name).toBe('warm');
        expect(twinA.result).toEqual(twinB.result);

        const { rows } = await shutdownAndReadJournal(server);
        expect(new Set(rows.map(row => row.timestamp)).size).toBe(1); // the clock really was frozen
        const all = pairs(rows);
        expect(all).toHaveLength(7);
        expect(new Set(rows.map(row => row.invocationId)).size).toBe(7);
        const [, failFirst, failSecond, okFirst, okSecond, twin1, twin2] = all;
        expect([failFirst.disposition, failSecond.disposition]).toEqual(['failed', 'cache-served']);
        expect([okFirst.disposition, okSecond.disposition]).toEqual(['completed', 'cache-served']);
        expect([twin1.disposition, twin2.disposition]).toEqual(['completed', 'completed']);
        for (const [a, b] of [[failFirst, failSecond], [okFirst, okSecond]]) {
          // The second settled first, while the first was still pending.
          expect(b.end).toBeLessThan(a.end!);
          expect(b.endState).toBe('running');
          expect(a.endState).toBe('idle');
        }
        // No idle until the pending set is empty.
        const terminals = [twin1, twin2].sort((x, y) => x.end! - y.end!);
        expect(terminals.map(t => t.endState)).toEqual(['running', 'idle']);
      } finally {
        await server.dispose();
      }
    }, 30000);
  });
});
