/**
 * #1663: the knowledge graph stores absolute paths whichever entry point
 * indexed it, and reads an older index that stored relative paths as absolute.
 *
 * Before the fix, MCP `code_index {"target":"src"}` stored 'src/math.test.js'
 * while `aqe code index` stored the absolute path, so `code_impact` returned
 * a relative test candidate next to absolute changed files.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ok } from '../../../../src/shared/types';
import { KnowledgeGraphService } from '../../../../src/domains/code-intelligence/services/knowledge-graph';
import {
  ImpactTestDiscovery,
  toAbsoluteIndexPath,
} from '../../../../src/domains/code-intelligence/services/impact-test-discovery';
import type { MemoryBackend } from '../../../../src/kernel/interfaces';
import { registerCodeIntelligenceHandlers } from '../../../../src/coordination/handlers/code-intelligence-handlers';
import type { TaskHandlerContext, InstanceTaskHandler } from '../../../../src/coordination/handlers/handler-types';
import type { QueenTask } from '../../../../src/coordination/queen-types';
import { CodeAnalyzeTool } from '../../../../src/mcp/tools/code-intelligence/analyze';

const KG = 'code-intelligence:kg';

/**
 * Key-value store with the persistent backend's key contract: search returns
 * the keys as stored, which get/delete accept unchanged.
 */
class KeyValueMemory {
  private readonly store = new Map<string, unknown>();
  async set(key: string, value: unknown): Promise<void> { this.store.set(key, value); }
  async get<T>(key: string): Promise<T | undefined> { return this.store.get(key) as T | undefined; }
  async delete(key: string): Promise<boolean> { return this.store.delete(key); }
  async search(pattern: string, limit = 1000): Promise<string[]> {
    const escaped = pattern.split('*').map((part) => part.replace(/[.+^$|()[\]{}?\\]/g, '\\$&')).join('.*');
    const regex = new RegExp('^' + escaped + '$', 's');
    return [...this.store.keys()].filter((key) => regex.test(key)).slice(0, limit);
  }
  async storeVector(): Promise<void> {}
  async vectorSearch(): Promise<never[]> { return []; }
}

const memoryBackend = (): KeyValueMemory & MemoryBackend => new KeyValueMemory() as KeyValueMemory & MemoryBackend;

describe('#1663 absolute paths in the code index', () => {
  const cwd = process.cwd();
  let project: string;

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1663-')));
    fs.mkdirSync(path.join(project, 'src'));
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"fx1663"}\n');
    fs.writeFileSync(path.join(project, 'src', 'math.js'), 'export function add(a, b) { return a + b; }\n');
    fs.writeFileSync(path.join(project, 'src', 'math.test.js'), "import { add } from './math.js';\n");
    vi.stubEnv('AQE_PROJECT_ROOT', project);
    // As in the MCP server, the tools run from the project root.
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    fs.rmSync(project, { recursive: true, force: true });
  });

  const abs = (rel: string): string => path.join(project, rel);

  async function storedFilePaths(memory: MemoryBackend): Promise<string[]> {
    const keys = await memory.search(`${KG}:node:*`, 1000);
    const paths: string[] = [];
    for (const key of keys) {
      const node = await memory.get<{ label: string; properties: { path?: string } }>(key);
      if (node?.label === 'File' && node.properties.path) paths.push(node.properties.path);
    }
    return paths.sort();
  }

  describe('KnowledgeGraphService.index', () => {
    const service = (memory: MemoryBackend): KnowledgeGraphService =>
      new KnowledgeGraphService(memory, { projectRoot: project, enableVectorEmbeddings: false, enableLLMExtraction: false });

    it('stores a relative request under its absolute path', async () => {
      const memory = memoryBackend();

      const result = await service(memory).index({ paths: ['src/math.js', 'src/math.test.js'] });

      expect(result.success && result.value.filesIndexed).toBe(2);
      expect(await storedFilePaths(memory)).toEqual([abs('src/math.js'), abs('src/math.test.js')]);
    });

    it('stores the same graph for relative and absolute requests', async () => {
      const relative = memoryBackend();
      const absolute = memoryBackend();

      await service(relative).index({ paths: ['src/math.js', 'src/math.test.js'] });
      await service(absolute).index({ paths: [abs('src/math.js'), abs('src/math.test.js')] });

      expect(await relative.search(`${KG}:*`, 1000))
        .toEqual(await absolute.search(`${KG}:*`, 1000));
    });

    it('reports skipped paths in the caller\'s spelling', async () => {
      const result = await service(memoryBackend()).index({ paths: ['src/math.js', 'src/gone.js'] });

      expect(result.success && result.value.skipped).toEqual([{ path: 'src/gone.js', reason: 'not-found' }]);
    });

    it('an incremental index drops a deleted file stored relative by an older index', async () => {
      const memory = memoryBackend();
      // An index built before #1663 keyed the node by the relative path.
      await memory.set(`${KG}:node:src:gone_js`, { id: 'src:gone_js', label: 'File', properties: { path: 'src/gone.js' } });

      await service(memory).index({ paths: ['src/math.js', 'src/gone.js'], incremental: true });

      expect(await memory.search(`${KG}:node:src:gone_js*`, 10)).toEqual([]);
    });
  });

  describe('ImpactTestDiscovery', () => {
    const noDependencies = {
      mapDependencies: vi.fn().mockResolvedValue(ok({ nodes: [], edges: [], cycles: [], metrics: {} })),
    };

    it('reports a test candidate stored relative by an older MCP index as an absolute path', async () => {
      const memory = memoryBackend();
      await memory.set(`${KG}:node:src:math_test_js`, { id: 'src:math_test_js', label: 'File', properties: { path: 'src/math.test.js' } });
      const discovery = new ImpactTestDiscovery(memory, noDependencies as never);

      const result = await discovery.discover([abs('src/math.js')]);

      expect(result.candidates).toEqual([{ path: abs('src/math.test.js'), reasons: ['name_candidate'] }]);
    });

    it('reports a file stored in both spellings once', async () => {
      const memory = memoryBackend();
      await memory.set(`${KG}:node:src:math_test_js`, { properties: { path: 'src/math.test.js' } });
      const absoluteId = abs('src/math.test.js').replace(/[/\\]/g, ':').replace(/\./g, '_');
      await memory.set(`${KG}:node:${absoluteId}`, { properties: { path: abs('src/math.test.js') } });
      const discovery = new ImpactTestDiscovery(memory, noDependencies as never);

      const result = await discovery.discover([abs('src/math.js')]);

      expect(result.candidates).toEqual([{ path: abs('src/math.test.js'), reasons: ['name_candidate'] }]);
    });

    it('keeps the relative form for a caller that passes relative changed files', async () => {
      const memory = memoryBackend();
      await memory.set(`${KG}:node:src:math_test_js`, { properties: { path: 'src/math.test.js' } });
      const discovery = new ImpactTestDiscovery(memory, noDependencies as never);

      const result = await discovery.discover(['src/math.js']);

      expect(result.candidates).toEqual([{ path: 'src/math.test.js', reasons: ['name_candidate'] }]);
    });

    it('leaves an absolute path unchanged', () => {
      expect(toAbsoluteIndexPath('/elsewhere/a.test.ts')).toBe('/elsewhere/a.test.ts');
      expect(toAbsoluteIndexPath('src/a.test.ts', '/base')).toBe(path.resolve('/base', 'src/a.test.ts'));
    });
  });

  describe('index-code handler (MCP code_index)', () => {
    function setup(): { handler: InstanceTaskHandler; index: ReturnType<typeof vi.fn> } {
      let handler: InstanceTaskHandler | undefined;
      const index = vi.fn().mockResolvedValue(ok({ filesIndexed: 2, nodesCreated: 2, edgesCreated: 1, duration: 0, errors: [] }));
      const ctx = {
        registerHandler: (type: string, h: InstanceTaskHandler) => {
          if (type === 'index-code') handler = h;
        },
        getKnowledgeGraph: () => ({ index }),
      } as unknown as TaskHandlerContext;
      registerCodeIntelligenceHandlers(ctx);
      return { handler: handler!, index };
    }

    it.each(['src', './src', '.'])('indexes absolute paths for the relative target %j', async (target) => {
      const { handler, index } = setup();

      const result = await handler({ payload: { target, incremental: false } } as unknown as QueenTask);

      expect(result.success).toBe(true);
      const paths: string[] = index.mock.calls[0][0].paths;
      expect(paths.sort()).toEqual([abs('src/math.js'), abs('src/math.test.js')]);
      const expectedTarget = target === '.' ? project : abs('src');
      expect((result as { value: { target: string } }).value.target).toBe(expectedTarget);
    });

    it('still refuses a target outside the project', async () => {
      const { handler, index } = setup();

      const result = await handler({ payload: { target: '../outside', incremental: false } } as unknown as QueenTask);

      expect(result.success).toBe(false);
      expect((result as { error: Error }).error.message).toContain('outside-project-root');
      expect(index).not.toHaveBeenCalled();
    });
  });

  describe('CodeAnalyzeTool impact action', () => {
    function toolWithAnalyzer(): { tool: CodeAnalyzeTool; analyzeImpact: ReturnType<typeof vi.fn> } {
      const analyzeImpact = vi.fn().mockResolvedValue(ok({
        directImpact: [], transitiveImpact: [], impactedTests: [], riskLevel: 'low', recommendations: [],
      }));
      const tool = new CodeAnalyzeTool();
      (tool as unknown as { impactAnalyzer: unknown }).impactAnalyzer = { analyzeImpact };
      return { tool, analyzeImpact };
    }

    it('analyzes relative changed files under their absolute paths', async () => {
      const { tool, analyzeImpact } = toolWithAnalyzer();

      const result = await tool.invoke({ action: 'impact', changedFiles: ['src/math.js', 'src/deleted.js'] });

      expect(result.success).toBe(true);
      expect(analyzeImpact.mock.calls[0][0].changedFiles).toEqual([abs('src/math.js'), abs('src/deleted.js')]);
    });

    it('refuses a changed file outside the project', async () => {
      const { tool, analyzeImpact } = toolWithAnalyzer();

      const result = await tool.invoke({ action: 'impact', changedFiles: ['../outside.js'] });

      expect(result.success).toBe(false);
      expect(result.error).toContain('outside-project-root');
      expect(analyzeImpact).not.toHaveBeenCalled();
    });
  });
});
