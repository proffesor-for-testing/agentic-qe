/**
 * #1581: an operator can keep dream cycles from running.
 *
 * Through the real MCP protocol server (`tools/call` → `qe/learning/dream`)
 * and the real `aqe learning dream` command, on the throwaway project vitest
 * sets up (AQE_PROJECT_ROOT under the OS temp dir, see vitest.config.ts):
 *
 * - AQE_DREAM_EXECUTION=disabled: both refuse with the operator-policy error
 *   and nothing is written to dream_cycles, dream_insights, concept_nodes or
 *   concept_edges (MCP-CLI parity).
 * - AQE_DREAM_SCHEDULER_ENABLED=false alone: an explicit dream still runs and
 *   writes its cycle (only automatic dreams are off). This case also shows the
 *   row counts would catch a dream that ran.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { MCPProtocolServer } from '../../../src/mcp/protocol-server.js';

const DREAM_TABLES = ['dream_cycles', 'dream_insights', 'concept_nodes', 'concept_edges'] as const;
type Counts = Record<(typeof DREAM_TABLES)[number], number>;

describe('#1581 dream off-switch through MCP and CLI', () => {
  let root: string;
  let dbPath: string;
  let server: MCPProtocolServer;
  const originalCwd = process.cwd();

  function dreamRowCounts(): Counts {
    const counts = Object.fromEntries(DREAM_TABLES.map((t) => [t, 0])) as Counts;
    if (!existsSync(dbPath)) return counts;
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      for (const table of DREAM_TABLES) {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (exists) counts[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      }
    } finally {
      db.close();
    }
    return counts;
  }

  type McpResult = { success: boolean; error?: string; data?: { code?: string } };

  async function mcpCall(args: Record<string, unknown>): Promise<McpResult> {
    const response = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'qe/learning/dream', arguments: args },
    }) as { content: Array<{ text: string }> };
    return JSON.parse(response.content[0].text);
  }

  const mcpDream = () => mcpCall({ action: 'dream', durationMs: 2000, minPatterns: 1 });

  async function cliDream(): Promise<void> {
    const { createLearningCommand } = await import('../../../src/cli/commands/learning.js');
    await createLearningCommand().parseAsync(
      ['dream', '--duration', '2000', '--min-patterns', '1', '--json'], { from: 'user' },
    );
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'aqe-dream-off-1581-'));
    process.chdir(root);
    vi.stubEnv('AQE_LLM_ROUTER_DISABLED', 'true');
    vi.stubEnv('AQE_EMBEDDER_ENDPOINT', 'http://127.0.0.1:9');
    const { createMCPProtocolServer } = await import('../../../src/mcp/protocol-server.js');
    server = createMCPProtocolServer();
    const fleet = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'fleet_init', arguments: { memoryBackend: 'memory', maxAgents: 2 } },
    }) as { content: Array<{ text: string }> };
    expect(JSON.parse(fleet.content[0].text).success).toBe(true);
    // The store the dream engine writes to; never a real project database.
    const { getUnifiedPersistence } = await import('../../../src/kernel/unified-persistence.js');
    dbPath = resolve(getUnifiedPersistence().getDbPath());
    expect(dbPath.startsWith(resolve(tmpdir()))).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('AQE_DREAM_EXECUTION=disabled: MCP qe/learning/dream is refused and writes nothing', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const before = dreamRowCounts();

    const result = await mcpDream();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled by operator policy \(AQE_DREAM_EXECUTION="disabled"\)/);
    expect(result.data?.code).toBe('DREAM_EXECUTION_DISABLED');
    expect(dreamRowCounts()).toEqual(before);
  }, 60_000);

  it('AQE_DREAM_EXECUTION=disabled: MCP status/history still answer and do not sweep dream_cycles', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const staleStart = new Date(Date.now() - 2 * 3600_000).toISOString();
    const db = new Database(dbPath);
    try {
      db.prepare(`INSERT INTO dream_cycles (id, start_time, status) VALUES ('stale-1581', ?, 'running')`).run(staleStart);
    } finally {
      db.close();
    }

    try {
      expect((await mcpCall({ action: 'status' })).success).toBe(true);
      expect((await mcpCall({ action: 'history' })).success).toBe(true);

      const check = new Database(dbPath, { readonly: true });
      try {
        // The engine's abandoned-cycle sweep would mark it 'interrupted'.
        const row = check.prepare(`SELECT status FROM dream_cycles WHERE id = 'stale-1581'`).get() as { status: string };
        expect(row.status).toBe('running');
      } finally {
        check.close();
      }
    } finally {
      const cleanup = new Database(dbPath);
      try { cleanup.prepare(`DELETE FROM dream_cycles WHERE id = 'stale-1581'`).run(); } finally { cleanup.close(); }
    }
  }, 60_000);

  it('AQE_DREAM_EXECUTION=disabled: `aqe learning dream` is refused and writes nothing', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const before = dreamRowCounts();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await cliDream();
      // Exit code 1 and a machine-readable refusal with --json.
      expect(process.exitCode).toBe(1);
      const printed = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('"code": "DREAM_EXECUTION_DISABLED"');
      expect(printed).toContain('disabled by operator policy');
    } finally {
      process.exitCode = undefined;
      log.mockRestore();
      err.mockRestore();
    }
    expect(dreamRowCounts()).toEqual(before);
  }, 60_000);

  it('AQE_DREAM_SCHEDULER_ENABLED=false alone: an explicit MCP dream still runs and is recorded', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', '');
    vi.stubEnv('AQE_DREAM_SCHEDULER_ENABLED', 'false');
    const before = dreamRowCounts();

    const result = await mcpDream();

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(dreamRowCounts().dream_cycles).toBe(before.dream_cycles + 1);
  }, 120_000);
});
