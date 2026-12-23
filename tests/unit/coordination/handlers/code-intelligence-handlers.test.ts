/**
 * Regression tests for the `index-code` task handler (MCP path).
 *
 * #511 MCP parity: the handler computes node/edge counts via the real
 * KnowledgeGraphService but must expose them to the MCP result mapper under the
 * field names it reads — `symbolsExtracted` / `relationsFound`. Previously the
 * handler only emitted `nodesCreated`/`edgesCreated`, so `code_index` always
 * reported 0 symbols / 0 relations regardless of what was indexed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import { ok } from '../../../../src/shared/types';
import { registerCodeIntelligenceHandlers } from '../../../../src/coordination/handlers/code-intelligence-handlers';
import type { TaskHandlerContext, InstanceTaskHandler } from '../../../../src/coordination/handlers/handler-types';
import type { QueenTask } from '../../../../src/coordination/queen-types';

describe('index-code handler (#511 MCP parity)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    // discoverSourceFiles reads the real FS; keep the fixture under the repo.
    tmpDir = await fs.mkdtemp(path.join(__dirname, 'tmp-idx-'));
    // #1126: the handler indexes only targets inside the project root.
    vi.stubEnv('AQE_PROJECT_ROOT', tmpDir);
    await fs.writeFile(path.join(tmpDir, 'app.ts'), 'export const x = 1;\n');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('should map KG node/edge counts to symbolsExtracted/relationsFound', async () => {
    // Arrange: capture the registered handler and stub the KG with known counts
    let handler: InstanceTaskHandler | undefined;
    const stubKnowledgeGraph = {
      index: vi.fn().mockResolvedValue(
        ok({ filesIndexed: 1, nodesCreated: 7, edgesCreated: 3, duration: 0, errors: [] })
      ),
    };
    const ctx = {
      registerHandler: (type: string, h: InstanceTaskHandler) => {
        if (type === 'index-code') handler = h;
      },
      getKnowledgeGraph: () => stubKnowledgeGraph,
    } as unknown as TaskHandlerContext;

    registerCodeIntelligenceHandlers(ctx);
    expect(handler).toBeDefined();

    // Act
    const result = await handler!({
      payload: { target: tmpDir, incremental: false },
    } as unknown as QueenTask);

    // Assert: the MCP-facing fields carry the real counts (was 0 before the fix)
    expect(result.success).toBe(true);
    const data = (result as { value: Record<string, unknown> }).value;
    expect(data.symbolsExtracted).toBe(7);
    expect(data.relationsFound).toBe(3);
  });
});

describe('index-code handler collects project metrics (#999 MCP-CLI parity)', () => {
  let tmpDir: string;
  const metrics = {
    loc: { total: 3, byLanguage: { TypeScript: 3 }, source: 'node-native', excludedDirs: [] },
    tests: { total: 1, byType: { unit: 1, integration: 0, e2e: 0 }, source: 'vitest' },
    toolsUsed: ['node-native', 'vitest'],
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(__dirname, 'tmp-idx999-'));
    // #1126: the handler indexes only targets inside the project root.
    vi.stubEnv('AQE_PROJECT_ROOT', tmpDir);
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"p"}\n');
    await fs.mkdir(path.join(tmpDir, 'src'));
    await fs.writeFile(path.join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function setup(coordinator: unknown) {
    let handler: InstanceTaskHandler | undefined;
    const ctx = {
      registerHandler: (type: string, h: InstanceTaskHandler) => {
        if (type === 'index-code') handler = h;
      },
      getKnowledgeGraph: () => ({
        index: vi.fn().mockResolvedValue(ok({ filesIndexed: 1, nodesCreated: 2, edgesCreated: 1, duration: 0, errors: [] })),
      }),
      getCodeIntelligenceCoordinator: vi.fn(async () => coordinator),
    } as unknown as TaskHandlerContext;
    registerCodeIntelligenceHandlers(ctx);
    return handler!;
  }

  it('runs the coordinator metric step rooted at the target, like the CLI', async () => {
    const collectProjectMetrics = vi.fn().mockResolvedValue(ok(metrics));
    const handler = setup({ collectProjectMetrics });

    const result = await handler({ payload: { target: path.join(tmpDir, 'src'), incremental: false } } as unknown as QueenTask);

    expect(result.success).toBe(true);
    // target src/ has no marker → nearest marker up (#997 resolver), never a filesystem root
    expect(collectProjectMetrics).toHaveBeenCalledWith(tmpDir);
    const data = (result as { value: Record<string, unknown> }).value;
    expect(data.projectMetrics).toEqual({
      root: tmpDir,
      loc: 3,
      locByLanguage: { TypeScript: 3 },
      tests: 1,
      toolsUsed: ['node-native', 'vitest'],
    });
  });

  it('a relative target resolves against the working directory', async () => {
    const collectProjectMetrics = vi.fn().mockResolvedValue(ok(metrics));
    const handler = setup({ collectProjectMetrics });
    const cwd = process.cwd();
    try {
      process.chdir(tmpDir);
      await handler({ payload: { target: '.', incremental: false } } as unknown as QueenTask);
    } finally {
      process.chdir(cwd);
    }
    expect(collectProjectMetrics).toHaveBeenCalledWith(await fs.realpath(tmpDir));
  });

  it('indexing still succeeds when metric collection fails or the domain is unavailable', async () => {
    const failing = setup({ collectProjectMetrics: vi.fn().mockRejectedValue(new Error('cloc crashed')) });
    const r1 = await failing({ payload: { target: tmpDir, incremental: false } } as unknown as QueenTask);
    expect(r1.success).toBe(true);
    expect((r1 as { value: Record<string, unknown> }).value.projectMetrics).toBeUndefined();

    const noDomain = setup(undefined);
    const r2 = await noDomain({ payload: { target: tmpDir, incremental: false } } as unknown as QueenTask);
    expect(r2.success).toBe(true);
    expect((r2 as { value: Record<string, unknown> }).value.filesIndexed).toBe(1);
  });
});

describe('index-code handler makes the files searchable (#1224)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(__dirname, 'tmp-idx1224-'));
    vi.stubEnv('AQE_PROJECT_ROOT', tmpDir);
    await fs.writeFile(path.join(tmpDir, 'auth.ts'), 'export function login() { return 1; }\n');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function setup(coordinator: unknown) {
    let handler: InstanceTaskHandler | undefined;
    const ctx = {
      registerHandler: (type: string, h: InstanceTaskHandler) => {
        if (type === 'index-code') handler = h;
      },
      getKnowledgeGraph: () => ({
        index: vi.fn().mockResolvedValue(ok({ filesIndexed: 1, nodesCreated: 1, edgesCreated: 0, duration: 0, errors: [] })),
      }),
      getCodeIntelligenceCoordinator: vi.fn(async () => coordinator),
    } as unknown as TaskHandlerContext;
    registerCodeIntelligenceHandlers(ctx);
    return handler!;
  }

  const rebuildHypergraph = vi.fn().mockResolvedValue({ status: 'rebuilt', files: 1, warnings: [] });

  const run = async (handler: InstanceTaskHandler) => {
    const result = await handler({ payload: { target: tmpDir, incremental: false } } as unknown as QueenTask);
    expect(result.success).toBe(true);
    return (result as { value: { warnings: string[] } }).value;
  };

  it('indexes the same files into the search index the search task reads', async () => {
    const indexForSearch = vi.fn().mockResolvedValue({ searchable: 1, warnings: [] });
    const handler = setup({ collectProjectMetrics: vi.fn().mockResolvedValue(ok(undefined)), indexForSearch, rebuildHypergraph });

    const value = await run(handler);

    expect(indexForSearch).toHaveBeenCalledWith([path.join(tmpDir, 'auth.ts')]);
    expect(value.warnings).toEqual([]);
  });

  it('passes on what search will not cover', async () => {
    const warning = 'Search covers 0 of 1 indexed files; code in the other files is not found by search.';
    const handler = setup({
      collectProjectMetrics: vi.fn().mockResolvedValue(ok(undefined)),
      indexForSearch: vi.fn().mockResolvedValue({ searchable: 0, warnings: [warning] }),
      rebuildHypergraph,
    });

    expect((await run(handler)).warnings).toEqual([warning]);
  });

  it('warns, instead of staying silent, when the search index cannot be updated', async () => {
    const value = await run(setup(undefined));

    expect(value.warnings).toEqual([
      'Search index not updated: the code-intelligence domain is unavailable, so a code search will not find these files.',
    ]);
  });
});

describe('index-code handler rebuilds the code hypergraph (#1666 MCP-CLI parity)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(__dirname, 'tmp-idx1666-'));
    vi.stubEnv('AQE_PROJECT_ROOT', tmpDir);
    await fs.writeFile(path.join(tmpDir, 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
    await fs.writeFile(path.join(tmpDir, 'broken.ts'), 'export const x = 1;\n');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function setup(rebuildHypergraph: unknown) {
    let handler: InstanceTaskHandler | undefined;
    const ctx = {
      registerHandler: (type: string, h: InstanceTaskHandler) => {
        if (type === 'index-code') handler = h;
      },
      getKnowledgeGraph: () => ({
        index: vi.fn().mockResolvedValue(ok({
          filesIndexed: 1, nodesCreated: 1, edgesCreated: 0, duration: 0,
          errors: [{ file: path.join(tmpDir, 'broken.ts'), error: 'parse error' }],
        })),
      }),
      getCodeIntelligenceCoordinator: vi.fn(async () => ({
        collectProjectMetrics: vi.fn().mockResolvedValue(ok(undefined)),
        indexForSearch: vi.fn().mockResolvedValue({ searchable: 1, warnings: [] }),
        rebuildHypergraph,
      })),
    } as unknown as TaskHandlerContext;
    registerCodeIntelligenceHandlers(ctx);
    return handler!;
  }

  const run = async (handler: InstanceTaskHandler) => {
    const result = await handler({ payload: { target: tmpDir, incremental: false } } as unknown as QueenTask);
    expect(result.success).toBe(true);
    return (result as { value: { warnings: string[] } }).value;
  };

  it('rebuilds the hypergraph from only the files the knowledge graph indexed, as `aqe code index` does', async () => {
    const rebuildHypergraph = vi.fn().mockResolvedValue({ status: 'rebuilt', files: 1, warnings: [] });

    const value = await run(setup(rebuildHypergraph));

    expect(rebuildHypergraph).toHaveBeenCalledWith([path.join(tmpDir, 'math.ts')]);
    expect(value.warnings).toEqual([]);
  });

  it('passes on the rebuild warnings', async () => {
    const warning = 'Hypergraph rebuild skipped: database is locked';
    const rebuildHypergraph = vi.fn().mockResolvedValue({ status: 'failed', files: 0, warnings: [warning] });

    expect((await run(setup(rebuildHypergraph))).warnings).toEqual([warning]);
  });

  it('still succeeds, with a warning, when the rebuild throws', async () => {
    const rebuildHypergraph = vi.fn().mockRejectedValue(new Error('engine gone'));

    expect((await run(setup(rebuildHypergraph))).warnings).toEqual(['Hypergraph rebuild skipped: engine gone']);
  });
});
