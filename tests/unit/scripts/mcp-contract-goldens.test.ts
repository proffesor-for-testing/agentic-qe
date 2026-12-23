/**
 * Unit tests for the MCP contract goldens helpers (scripts/mcp-goldens/*.mjs).
 *
 * The goldens lane (scripts/mcp-contract-goldens.mjs) is only as trustworthy
 * as its contract checks, assertion DSL and normalizer, so these pin them on
 * hand-built responses: a contract violation must be reported, and a value
 * that legitimately varies must normalize while real data must not.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkEnvelope, classifyResponse, diffPaths, getPath, goldenView, ignorePaths, runAssertions, shapeOf,
  // @ts-expect-error — .mjs helper module has no type declarations
} from '../../../scripts/mcp-goldens/contract.mjs';
// @ts-expect-error — .mjs helper module has no type declarations
import { createNormalizer, NORMALIZATION_RULES } from '../../../scripts/mcp-goldens/normalize.mjs';
// @ts-expect-error — .mjs helper module has no type declarations
import { extractCliJson } from '../../../scripts/mcp-contract-goldens.mjs';

const toolResult = (payload: unknown, isError?: boolean) => ({
  jsonrpc: '2.0', id: 1,
  result: { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError === undefined ? {} : { isError }) },
});

describe('response contract', () => {
  it('accepts a success payload and a well-formed tool error', () => {
    const ok = toolResult({ success: true, data: [] });
    expect(checkEnvelope(ok, classifyResponse(ok))).toEqual([]);
    const failed = toolResult({ success: false, error: 'Task not found: t-1' }, true);
    expect(classifyResponse(failed).outcome).toBe('tool-error');
    expect(checkEnvelope(failed, classifyResponse(failed))).toEqual([]);
  });

  it('reports a payload without a boolean success as malformed', () => {
    const response = toolResult({ error: 'No provider', exit_code: 1 }, true);
    const classified = classifyResponse(response);
    expect(classified.outcome).toBe('malformed');
    expect(checkEnvelope(response, classified)).toContain('payload: content[0].text must be a JSON object with a boolean "success"');
  });

  it('requires isError to match success === false and a non-empty error text', () => {
    const response = toolResult({ success: false, error: '' });
    expect(checkEnvelope(response, classifyResponse(response))).toEqual([
      'result: isError (false) must equal success === false (true)',
      'tool-error: payload.error must be a non-empty string',
    ]);
  });

  it('flags a leaked stack trace', () => {
    const response = toolResult({ success: false, error: 'boom\n    at handler (/app/dist/x.js:10:5)' }, true);
    expect(checkEnvelope(response, classifyResponse(response))).toContain('payload: leaks a stack trace');
  });

  it('validates JSON-RPC errors', () => {
    const response = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } };
    const classified = classifyResponse(response);
    expect(classified.outcome).toBe('rpc-error');
    expect(checkEnvelope(response, classified)).toEqual([]);
    const bad = { jsonrpc: '2.0', id: 1, error: { code: 'x', message: '' } };
    expect(checkEnvelope(bad, classifyResponse(bad))).toHaveLength(2);
  });
});

describe('assertion DSL', () => {
  const payload = { success: true, data: { entries: [], total: 0, nested: { a: 0, b: [0, 0] }, items: [{ name: 'x' }], score: null } };

  it('passes true assertions and reports false ones with the observed value', () => {
    expect(runAssertions(payload, [
      { path: 'data.entries', op: 'length', value: 0 },
      { path: 'data.nested', op: 'allZero' },
      { path: 'data.items[0].name', op: 'eq', value: 'x' },
      { path: 'data.score', op: 'type', value: 'null' },
      { path: 'data.missing', op: 'absent' },
      { path: 'data.total', op: 'empty' },
    ])).toEqual([]);
    expect(runAssertions(payload, [{ path: 'data.items', op: 'length', value: 0, why: 'empty project' }]))
      .toEqual(['data.items length 0 — got [{"name":"x"}] (empty project)']);
  });

  it('rejects unknown operators instead of passing silently', () => {
    expect(runAssertions(payload, [{ path: 'data', op: 'looksFine' }])).toEqual(['unknown assertion op "looksFine"']);
  });

  it('reads dot paths with array indexes', () => {
    expect(getPath(payload, 'data.items[0].name')).toBe('x');
    expect(getPath(payload, 'data.none.deeper')).toBeUndefined();
    expect(getPath(payload, '')).toBe(payload);
  });
});

describe('golden comparison', () => {
  it('stores exact, shape or outcome views', () => {
    const classified = { outcome: 'success', payload: { success: true, data: { n: 1, list: [{ a: 'x' }], empty: [] } } };
    expect(goldenView(classified, 'exact')).toEqual({ outcome: 'success', payload: classified.payload });
    expect(goldenView(classified, 'shape')).toEqual({ outcome: 'success', shape: { data: { empty: '[]', list: [{ a: 'string' }], n: 'number' }, success: 'boolean' } });
    expect(goldenView(classified, 'outcome')).toEqual({ outcome: 'success' });
  });

  it('lists the differing paths', () => {
    expect(diffPaths({ a: 1, b: [1, 2], c: 'x' }, { a: 2, b: [1], d: true })).toEqual([
      'a: expected 1, got 2',
      'b: expected 2 items, got 1',
      'c: missing (expected "x")',
      'd: unexpected (got true)',
    ]);
    expect(shapeOf([])).toBe('[]');
  });

  it('replaces ignored paths without touching the rest', () => {
    const payload = { data: { vectorIndex: { status: 'indexed' }, stored: true } };
    expect(ignorePaths(payload, [{ path: 'data.vectorIndex', why: 'optional model' }, { path: 'data.absent', why: 'x' }]))
      .toEqual({ data: { vectorIndex: '<ignored>', stored: true } });
    expect(payload.data.vectorIndex).toEqual({ status: 'indexed' });
  });
});

describe('normalizer', () => {
  const root = '/tmp/aqe-mcp-goldens/fixture-AbC123';
  const normalize = createNormalizer({ root, repoRoot: '/work/agentic-qe' });

  it('normalizes clocks, ids, durations, host resources and paths', () => {
    expect(normalize({
      timestamp: '2026-12-21T12:59:42.709Z', createdAt: 1797858084224, taskId: 'task_329fd43f', durationMs: 12, duration: 211,
      resourceStats: { cpu: 0.49 }, heapUsed: 1234,
      savedFiles: [`${root}/.agentic-qe/results/chaos/2026-12-21T12-59-42-709_6ca83010c41a-074239_chaos.json`],
      shot: '.visual-tests/baselines/x59f0l_1920x1080_c61f03de-a46b-4041-81b1-526bfe5cbebb.png',
      note: `home ${root}/.home/x, repo /work/agentic-qe/verification/a.json at 2026-12-21T12:59:42Z took 15ms`,
      session: 'session-1797858084224-5ed464db',
    })).toEqual({
      timestamp: '<time>', createdAt: '<time>', taskId: '<id>', durationMs: '<duration>', duration: '<duration>',
      resourceStats: { cpu: '<resource>' }, heapUsed: '<resource>',
      savedFiles: ['<ROOT>/.agentic-qe/results/chaos/<stamp>_chaos.json'],
      shot: '.visual-tests/baselines/x59f0l_1920x1080_<uuid>.png',
      note: 'home <HOME>/x, repo <REPO>/verification/a.json at <iso-date> took <n>ms',
      session: 'session-<gen>',
    });
  });

  it('keeps real data: counts, scores, findings and small numbers under time-like keys', () => {
    const data = { total: 0, filesIndexed: 3, riskScore: 0.87, findings: ['Missing landmark'], status: 'completed', at: 5 };
    expect(normalize(data)).toEqual(data);
  });

  it('documents every rule', () => {
    expect(NORMALIZATION_RULES.length).toBeGreaterThanOrEqual(10);
    for (const rule of NORMALIZATION_RULES) expect(rule.why.length).toBeGreaterThan(5);
  });
});

describe('CLI JSON extraction', () => {
  it('finds the JSON document after progress text', () => {
    expect(extractCliJson('\n Indexing codebase at src...\n\n{\n  "filesIndexed": 0\n}\n\n')).toEqual({ filesIndexed: 0 });
    expect(extractCliJson('No source files found\n')).toBeUndefined();
  });
});

describe('committed manifest', () => {
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../verification/mcp-goldens/manifest.json'), 'utf8'));
  const baseline = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../verification/mcp-tool-parity-baseline.json'), 'utf8'));

  it('lists exactly the advertised tools of the parity baseline', () => {
    expect(Object.keys(manifest.tools).sort()).toEqual([...baseline.advertisedTools].sort());
  });

  it('gives every skip, known failure, ignore and shape comparison a reason', () => {
    for (const [tool, spec] of Object.entries<any>(manifest.tools)) {
      expect(spec.skipped === undefined || spec.skipped.length > 10, tool).toBe(true);
      expect(spec.noBadInput !== undefined || spec.cases.some((c: any) => c.kind === 'bad-input'), `${tool} needs a bad-input case`).toBe(true);
      for (const c of [...spec.cases, ...(spec.cli ?? [])]) {
        if (c.skipped !== undefined) expect(c.skipped.length, `${tool}/${c.name}`).toBeGreaterThan(10);
        if (c.knownFailure) {
          expect(['fabrication', 'input-validation', 'error-shape', 'cli-mcp-parity', 'dual-write-divergence']).toContain(c.knownFailure.category);
          expect(c.knownFailure.reason.length, `${tool}/${c.name}`).toBeGreaterThan(20);
        }
        if (c.compare === 'shape') expect(c.compareWhy?.length, `${tool}/${c.name}`).toBeGreaterThan(10);
        for (const ignored of c.ignore ?? []) expect(ignored.why.length, `${tool}/${c.name}`).toBeGreaterThan(10);
      }
    }
  });
});
