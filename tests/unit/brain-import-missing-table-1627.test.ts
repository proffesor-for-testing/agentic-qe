/**
 * #1627: `aqe brain import` into a project whose memory.db lacks
 * captured_experiences (a new project, or one only a hook run created)
 * failed with "table captured_experiences has no column named
 * embedding_space_id" and imported nothing; into a project with no
 * .agentic-qe/ at all it failed with "the directory does not exist".
 *
 * Fixtures: memory.db files under the OS temp dir, created by
 * UnifiedMemoryManager.initialize() as the MCP server (every module table) or
 * the CLI (unified migrations only) does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { getUnifiedMemory, resetUnifiedMemory } from '../../src/kernel/unified-memory.js';
import { resetUnifiedPersistence } from '../../src/kernel/unified-persistence.js';
import { setLockWaitCap } from '../../src/shared/sqlite-lock-wait.js';
import { ensureCapturedExperiencesSchema } from '../../src/learning/experience-capture-middleware.js';
import { ALL_BRAIN_TABLE_NAMES, ensureAllBrainTables } from '../../src/integrations/ruvector/brain-table-ddl.js';
import { exportBrain, importBrain } from '../../src/cli/brain-commands.js';
import { computeChecksum } from '../../src/integrations/ruvector/brain-exporter.js';

let dir: string;

/** A memory.db as the MCP server (`mcp`) or a CLI/hook run leaves it. */
async function createStore(name: string, mcp: boolean): Promise<string> {
  const root = path.join(dir, name);
  const dbPath = path.join(root, '.agentic-qe', 'memory.db');
  vi.stubEnv('AQE_PROJECT_ROOT', root);
  resetUnifiedPersistence();
  resetUnifiedMemory();
  setLockWaitCap(mcp ? 50 : null);
  await getUnifiedMemory({ dbPath }).initialize();
  resetUnifiedPersistence();
  resetUnifiedMemory();
  setLockWaitCap(null);
  return dbPath;
}

function columns(db: DatabaseType, table: string): string[] {
  return (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
    .map((c) => c.name);
}

function count(dbPath: string, table: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Schema and row count of every table: equal snapshots mean nothing was written. */
function snapshot(dbPath: string): unknown {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string; sql: string }>;
    return tables.map(({ name, sql }) => ({
      sql, rows: (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n,
    }));
  } finally {
    db.close();
  }
}

/** Rows that use columns added to the live schema after the brain DDL was written. */
function seedSource(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.prepare(`INSERT INTO captured_experiences (id, task, agent, domain, success, quality, embedding,
      embedding_dimension, embedding_space_id) VALUES ('exp-1', 'generate auth tests', 'qe-test-architect',
      'test-generation', 1, 0.9, ?, 2, 'space-1')`).run(Buffer.from(new Float32Array([1, 0]).buffer));
    db.prepare(`INSERT INTO experience_applications (id, experience_id, task, success)
      VALUES ('app-1', 'exp-1', 'reuse', 1)`).run();
    db.prepare(`INSERT INTO qe_trajectories (id, task, feedback, related_patterns)
      VALUES ('traj-1', 'task', 'good', '["p1"]')`).run();
    db.prepare(`INSERT INTO goap_actions (id, name, agent_type, preconditions, effects, category, method, implemented)
      VALUES ('act-1', 'run tests', 'qe-tester', '{}', '{}', 'test', 'runTests', 1)`).run();
    db.prepare(`INSERT INTO routing_outcomes (id, task_json, decision_json, used_agent, followed_recommendation,
      success, quality_score, duration_ms, model_tier, exploration, q_weight)
      VALUES ('route-1', '{}', '{}', 'qe-tester', 1, 1, 0.8, 10, 'sonnet', 1, 0.5)`).run();
  } finally {
    db.close();
  }
}

const SEEDED: Array<[string, number]> = [
  ['captured_experiences', 1], ['experience_applications', 1], ['qe_trajectories', 1],
  ['goap_actions', 1], ['routing_outcomes', 1],
];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-brain-1627-'));
  vi.stubEnv('AQE_MEMORY_BACKEND', 'sqlite');
});

afterEach(() => {
  resetUnifiedPersistence();
  resetUnifiedMemory();
  setLockWaitCap(null);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('brain import into a store without the newer tables (#1627)', () => {
  it('declares every column the live schema has, so an export always fits a table the import creates', async () => {
    const live = new Database(await createStore('live', true), { readonly: true });
    const created = new Database(':memory:');
    try {
      ensureAllBrainTables(created);
      for (const table of ALL_BRAIN_TABLE_NAMES) {
        const declared = new Set(columns(created, table));
        expect({ table, missing: columns(live, table).filter((c) => !declared.has(c)) })
          .toEqual({ table, missing: [] });
      }
    } finally {
      live.close();
      created.close();
    }
  });

  it('adds missing columns to an older table and keeps its rows', () => {
    const db = new Database(':memory:');
    try {
      ensureCapturedExperiencesSchema(db); // the pre-#1217 shape: no embedding_space_id
      db.prepare("INSERT INTO captured_experiences (id, task, agent) VALUES ('old', 't', 'a')").run();
      expect(columns(db, 'captured_experiences')).not.toContain('embedding_space_id');
      ensureAllBrainTables(db);
      expect(columns(db, 'captured_experiences')).toContain('embedding_space_id');
      expect(db.prepare('SELECT id FROM captured_experiences').all()).toEqual([{ id: 'old' }]);
      expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      db.close();
    }
  });

  it('adds NOT NULL and expression-default columns an older table lacks, so its rows still fit', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE routing_outcomes (id TEXT PRIMARY KEY, used_agent TEXT)');
      db.prepare("INSERT INTO routing_outcomes VALUES ('old', 'qe-tester')").run();
      ensureAllBrainTables(db);
      const info = db.prepare("SELECT name, \"notnull\", dflt_value FROM pragma_table_info('routing_outcomes')")
        .all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
      const byName = new Map(info.map((c) => [c.name, c]));
      // Constant default: added as declared.
      expect(byName.get('exploration')).toEqual({ name: 'exploration', notnull: 1, dflt_value: '0' });
      // NOT NULL without a default and datetime('now') cannot be added as declared: nullable instead.
      expect(byName.get('task_json')).toEqual({ name: 'task_json', notnull: 0, dflt_value: null });
      expect(byName.get('created_at')).toEqual({ name: 'created_at', notnull: 0, dflt_value: null });
      expect(db.prepare('SELECT id, exploration FROM routing_outcomes').all()).toEqual([{ id: 'old', exploration: 0 }]);
    } finally {
      db.close();
    }
  });

  // #1643: a key that is not a column of the target table is left out of the
  // SQL and reported, so an export from a newer version still imports.
  it('a row with a column this version does not know imports its known fields and reports the column', async () => {
    const source = await createStore('source', true);
    seedSource(source);
    const exportPath = path.join(dir, 'brain-export');
    await exportBrain(source, { outputPath: exportPath, format: 'jsonl' });
    const file = path.join(exportPath, 'captured-experiences.jsonl');
    const row = { ...JSON.parse(fs.readFileSync(file, 'utf-8').trim()), column_from_a_newer_version: 'x' };
    fs.writeFileSync(file, JSON.stringify(row) + '\n');
    const manifestPath = path.join(exportPath, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, checksum: computeChecksum(exportPath) }));
    const target = await createStore('hooked', false);

    const result = await importBrain(target, exportPath, { mergeStrategy: 'skip-conflicts' });

    expect(result.ignoredColumns).toEqual({ captured_experiences: ['column_from_a_newer_version'] });
    expect(result.rowsWithIgnoredColumns).toBe(1);
    expect(count(target, 'captured_experiences')).toBe(1);
    const db = new Database(target, { readonly: true });
    try {
      expect(columns(db, 'captured_experiences')).not.toContain('column_from_a_newer_version');
      expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      db.close();
    }
  });

  for (const format of ['jsonl', 'rvf'] as const) {
    describe(format, () => {
      let exportPath: string;

      beforeEach(async () => {
        const source = await createStore('source', true);
        seedSource(source);
        exportPath = path.join(dir, format === 'rvf' ? 'brain.rvf' : 'brain-export');
        await exportBrain(source, { outputPath: exportPath, format });
      });

      it('imports into a memory.db a hook run created (no captured_experiences)', async () => {
        const target = await createStore('hooked', false);
        const before = new Database(target, { readonly: true });
        expect(columns(before, 'captured_experiences')).toEqual([]);
        before.close();

        const result = await importBrain(target, exportPath, { mergeStrategy: 'skip-conflicts' });

        expect(result.imported).toBeGreaterThanOrEqual(5);
        for (const [table, rows] of SEEDED) expect({ table, rows: count(target, table) }).toEqual({ table, rows });
        const db = new Database(target, { readonly: true });
        try {
          expect(db.prepare('SELECT embedding_space_id FROM captured_experiences').get())
            .toEqual({ embedding_space_id: 'space-1' });
          expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        } finally {
          db.close();
        }
      });

      it('imports into a project with no .agentic-qe directory', async () => {
        const target = path.join(dir, 'fresh', '.agentic-qe', 'memory.db');

        await importBrain(target, exportPath, { mergeStrategy: 'skip-conflicts' });

        for (const [table, rows] of SEEDED) expect({ table, rows: count(target, table) }).toEqual({ table, rows });
      });

      it('a dry run into a project with no .agentic-qe directory creates nothing', async () => {
        const root = path.join(dir, 'dry');
        fs.mkdirSync(root);

        const result = await importBrain(path.join(root, '.agentic-qe', 'memory.db'), exportPath, {
          mergeStrategy: 'skip-conflicts', dryRun: true,
        });

        expect(result.imported).toBeGreaterThanOrEqual(5);
        expect(fs.readdirSync(root)).toEqual([]);
      });
    });
  }
});
