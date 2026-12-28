/**
 * #1728: the FIRST aqe_health call of a fresh built MCP server, on a
 * populated project, reports the stored state instead of an empty one:
 * the unified-memory vector count, the RVF state (read-only from brain.rvf
 * before the dual-writer starts) and the full SQLite pattern count. The call
 * must not modify brain.rvf.
 *
 * Runs in a throwaway project (cwd, AQE_PROJECT_ROOT and HOME inside it).
 * Skipped when dist/mcp/bundle.js has not been built.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

const MCP = resolve(__dirname, '../../../dist/mcp/bundle.js');
const PATTERNS = 1200; // past the old 1000-row KV search cap
const VECTORS = 145;
const RVF_VECTORS = 293;

function nativeRvf(): { RvfDatabase: { create(p: string, o: { dimension: number }): NativeDb } } | null {
  try {
    return createRequire(__filename)('@ruvector/rvf-node');
  } catch {
    return null;
  }
}
interface NativeDb { ingestBatch(v: Float32Array, ids: number[]): unknown; status(): { totalVectors: number }; close(): void }

type ToolPayload = { success: boolean; data?: Record<string, any>; error?: string };

/** One fresh server process: initialize, run the tool calls in order, exit. */
async function session(root: string, calls: Array<[string, Record<string, unknown>]>): Promise<ToolPayload[]> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('AQE_')) delete env[key];
  Object.assign(env, {
    HOME: join(root, '.home'), USERPROFILE: join(root, '.home'), AQE_PROJECT_ROOT: root,
    AQE_HTTP_PORT: '0', AQE_WORKERS_ENABLED: 'false', AQE_LOOP_DETECTION_ENABLED: 'false',
    AQE_LLM_ROUTER_DISABLED: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
  });
  const child = spawn(process.execPath, [MCP], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>((done) => child.on('exit', () => done()));
  const waiting = new Map<number, (r: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      try { const m = JSON.parse(line); if (m.id !== undefined) waiting.get(m.id)?.(m); } catch { /* not JSON-RPC */ }
    }
  });
  child.stderr.on('data', () => { /* drain */ });
  let id = 0;
  const send = (method: string, params: unknown) => new Promise<any>((done) => {
    waiting.set(++id, done);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'health-1728', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const out: ToolPayload[] = [];
    for (const [name, args] of calls) {
      const r = await send('tools/call', { name, arguments: args });
      out.push(JSON.parse(r.result.content[0].text));
    }
    return out;
  } finally {
    child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(killer);
  }
}

function populate(root: string): void {
  const db = new Database(join(root, '.agentic-qe', 'memory.db'));
  try {
    const vec = Buffer.from(new Float32Array(384).fill(0.01).buffer);
    const pattern = db.prepare(
      "INSERT INTO qe_patterns (id, pattern_type, qe_domain, domain, name) VALUES (?, 'test-template', 'test-generation', 'test-generation', ?)",
    );
    const embedding = db.prepare('INSERT INTO qe_pattern_embeddings (pattern_id, embedding, dimension) VALUES (?, ?, 384)');
    const vector = db.prepare("INSERT INTO vectors (id, namespace, embedding, dimensions) VALUES (?, 'default', ?, 384)");
    db.transaction(() => {
      for (let i = 0; i < PATTERNS; i++) { pattern.run(`p-${i}`, `pattern ${i}`); embedding.run(`p-${i}`, vec); }
      for (let i = 0; i < VECTORS; i++) vector.run(`v-${i}`, vec);
    })();
  } finally {
    db.close();
  }
}

describe.skipIf(!existsSync(MCP))('aqe_health on a fresh MCP server (#1728)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aqe-health-1728-'));
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, '.home'));
    writeFileSync(join(root, 'package.json'), '{"name":"health-1728","private":true}');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports stored vectors, RVF state and every pattern on the first call', async () => {
    const [init] = await session(root, [['fleet_init', {}]]);
    expect(init.success).toBe(true);
    const existingPatterns = (() => {
      const db = new Database(join(root, '.agentic-qe', 'memory.db'), { readonly: true });
      try { return (db.prepare("SELECT COUNT(*) c FROM qe_patterns WHERE id NOT LIKE 'bench-%'").get() as { c: number }).c; } finally { db.close(); }
    })();
    populate(root);

    const native = nativeRvf();
    const brainRvf = join(root, '.agentic-qe', 'brain.rvf');
    if (native) {
      const rdb = native.RvfDatabase.create(brainRvf, { dimension: 384 });
      const flat = new Float32Array(RVF_VECTORS * 384).map((_, i) => ((i % 384) + 1) / 1000 + Math.floor(i / 384) / 1e5);
      rdb.ingestBatch(flat, Array.from({ length: RVF_VECTORS }, (_, i) => i + 1));
      rdb.close();
    }
    const rvfMtime = native ? statSync(brainRvf).mtimeMs : null;

    const [health] = await session(root, [['aqe_health', {}]]);

    expect(health.success).toBe(true);
    const data = health.data!;
    expect(data.hnsw).toEqual({ enabled: true, vectorCount: VECTORS });
    expect(data.loadedPatterns).toBe(existingPatterns + PATTERNS);
    expect(data.ghostPatterns.total).toBe(data.loadedPatterns);
    expect(data.rvf).toBeDefined();
    if (native) {
      expect(data.rvf).toMatchObject({ mode: 'not-initialized', initialized: false, vectorCount: RVF_VECTORS });
      expect(statSync(brainRvf).mtimeMs).toBe(rvfMtime);
      expect(data.unknown).toBeUndefined();
    } else {
      expect(data.rvf).toMatchObject({ mode: 'unavailable', vectorCount: null });
    }
  }, 120_000);
});
