/**
 * #1682: every MCP tool enforces the required/type/enum constraints of the
 * inputSchema it advertises, before its handler runs.
 *
 * The validator is tested directly, then through the protocol server's
 * tools/call dispatch with the real core tool definitions and a spy that
 * proves the handler (and so any side effect) never runs for a bad call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateToolInput, formatToolInputErrors } from '../../../src/mcp/tool-input-validation';
import { MCPProtocolServer } from '../../../src/mcp/protocol-server';
import { getFleetState } from '../../../src/mcp/handlers/core-handlers';
import { resetSessionCache } from '../../../src/optimization/session-cache';
import { createMockKernel, createMockQueenCoordinator } from './handlers/handler-test-utils';

describe('validateToolInput (#1682)', () => {
  const schema = {
    properties: {
      key: { type: 'string' },
      count: { type: 'number' },
      whole: { type: 'integer' },
      flag: { type: 'boolean' },
      opts: { type: 'object' },
      list: { type: 'array' },
      mode: { type: 'string', enum: ['a', 'b'] },
      anything: {},
    },
    required: ['key'],
  };

  it('names a missing required parameter', () => {
    expect(validateToolInput({}, schema)).toEqual({ valid: false, errors: ['Missing required field: key'] });
  });

  it('names every wrongly typed parameter with the JSON type it got', () => {
    const result = validateToolInput(
      { key: 'k', count: '3', whole: 1.5, flag: 'yes', opts: [], list: 'x', mode: 'c' },
      schema,
    );
    expect(result.errors).toEqual([
      'count must be of type number, got string',
      'whole must be of type integer, got number',
      'flag must be of type boolean, got string',
      'opts must be of type object, got array',
      'list must be an array',
      'mode must be one of: a, b',
    ]);
  });

  it('rejects null for a required typed parameter but treats an optional null as not set', () => {
    expect(validateToolInput({ key: null }, schema).errors).toEqual(['key must be of type string, got null']);
    expect(validateToolInput({ key: 'k', count: null, opts: null }, schema).valid).toBe(true);
  });

  it('allows properties the schema does not declare and any value for an untyped property', () => {
    expect(validateToolInput({ key: 'k', undeclared: 1, anything: 'text' }, schema).valid).toBe(true);
    expect(validateToolInput({ key: 'k', anything: [1, { a: 2 }] }, schema).valid).toBe(true);
  });

  it('accepts a call that satisfies the schema', () => {
    const ok = { key: 'k', count: 2.5, whole: 3, flag: false, opts: {}, list: [], mode: 'b' };
    expect(validateToolInput(ok, schema)).toEqual({ valid: true, errors: [] });
  });

  it('rejects arguments that are not an object', () => {
    for (const bad of [[], 'x', 1, null]) {
      expect(validateToolInput(bad, schema).errors).toEqual(['Parameters must be an object']);
    }
  });

  it('formats errors the way the qe/* tools always have', () => {
    expect(formatToolInputErrors(['a', 'b'])).toBe('Validation failed: a; b');
  });
});

describe('tools/call enforces the advertised inputSchema (#1682)', () => {
  let server: MCPProtocolServer;
  let savedState: ReturnType<typeof getFleetState>;
  let id = 0;

  beforeEach(() => {
    vi.stubEnv('AQE_MEMORY_BACKEND', 'memory');
    vi.stubEnv('AQE_SESSION_CACHE', 'off');
    vi.stubEnv('AQE_LOOP_DETECTION_ENABLED', 'false');
    resetSessionCache();
    savedState = { ...getFleetState() };
    Object.assign(getFleetState(), {
      initialized: true,
      kernel: createMockKernel(),
      queen: createMockQueenCoordinator(),
      initTime: new Date(),
    });
    server = new MCPProtocolServer();
  });

  afterEach(() => {
    server['sessionStore'].close();
    Object.assign(getFleetState(), savedState);
    resetSessionCache();
    vi.unstubAllEnvs();
  });

  async function call(name: string, args: unknown) {
    const response = await server['handleRequest']({
      jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name, arguments: args },
    }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: response.isError, payload: JSON.parse(response.content[0].text) };
  }

  /** Replace a tool's handler with a spy so a test can prove it did not run. */
  function spyOnHandler(name: string) {
    const entry = server['tools'].get(name)!;
    const spy = vi.fn().mockResolvedValue({ success: true, data: { ran: true } });
    entry.handler = spy;
    return spy;
  }

  // The issue's table: each call used to succeed (or echo "undefined").
  const rejected: Array<[string, Record<string, unknown>, string]> = [
    ['agent_spawn', {}, 'Missing required field: domain'],
    ['code_index', {}, 'Missing required field: target'],
    ['coverage_analyze_sublinear', {}, 'Missing required field: target'],
    ['defect_predict', {}, 'Missing required field: target'],
    ['agent_metrics', {}, 'Missing required field: agentId'],
    ['agent_complete', {}, 'Missing required field: agentName; Missing required field: result'],
    ['phase_start', {}, 'Missing required field: phase'],
    ['phase_end', {}, 'Missing required field: phase'],
    ['memory_retrieve', {}, 'Missing required field: key'],
    ['memory_delete', {}, 'Missing required field: key'],
    ['task_status', {}, 'Missing required field: taskId'],
    ['task_cancel', {}, 'Missing required field: taskId'],
    ['agent_status', {}, 'Missing required field: agentId'],
    ['team_health', {}, 'Missing required field: domain'],
    ['team_scale', {}, 'Missing required field: domain; Missing required field: targetSize'],
    ['chaos_test', { faultType: 12345 }, 'faultType must be of type string, got number'],
    ['fleet_init', { topology: 12345 }, 'topology must be of type string, got number'],
    ['fleet_init', { topology: 'star' }, 'topology must be one of: hierarchical, mesh, ring, adaptive, hierarchical-mesh'],
    ['fleet_status', { verbose: 'not-a-boolean' }, 'verbose must be of type boolean, got string'],
    ['infra_healing_status', { verbose: 'not-a-boolean' }, 'verbose must be of type boolean, got string'],
    ['fleet_health', { domain: 12345 }, 'domain must be of type string, got number'],
    ['agent_list', { domain: 12345 }, 'domain must be of type string, got number'],
    ['team_list', { domain: 12345 }, 'domain must be of type string, got number'],
    ['task_list', { status: 12345 }, 'status must be of type string, got number'],
    ['routing_metrics', { includeLog: 'not-a-boolean' }, 'includeLog must be of type boolean, got string'],
    ['infra_healing_recover', { services: 'not-a-array' }, 'services must be an array'],
    ['migration_promote', { force: 'not-a-boolean' }, 'force must be of type boolean, got string'],
  ];

  it.each(rejected)('%s(%j) is a caller error and the handler does not run', async (name, args, errors) => {
    const handler = spyOnHandler(name);
    const { isError, payload } = await call(name, args);

    expect(payload).toEqual({ success: false, error: `Validation failed: ${errors}` });
    expect(isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it('runs the handler for a valid call, with undeclared extra properties passed through', async () => {
    const handler = spyOnHandler('memory_retrieve');
    const { isError, payload } = await call('memory_retrieve', { key: 'k', notInSchema: true });

    expect(isError).not.toBe(true);
    expect(payload.success).toBe(true);
    expect(handler).toHaveBeenCalledWith({ key: 'k', notInSchema: true });
  });

  it('treats null arguments like omitted arguments', async () => {
    const handler = spyOnHandler('fleet_status');
    expect((await call('fleet_status', null)).payload.success).toBe(true);
    expect(handler).toHaveBeenCalledWith({});
  });

  it('accepts any JSON value for memory_store value, as its handler always has', async () => {
    const handler = spyOnHandler('memory_store');
    for (const value of ['text', 42, true, null, [1], { a: 1 }]) {
      const { isError } = await call('memory_store', { key: 'k', value });
      expect(isError, JSON.stringify(value)).not.toBe(true);
    }
    expect(handler).toHaveBeenCalledTimes(6);
    expect((await call('memory_store', { key: 'k' })).payload.error).toBe('Validation failed: Missing required field: value');
  });

  it.each([
    ['team_message', { from: 'a1', to: 'a2', type: 'heartbeat' }],
    ['team_message', { from: 'a1', to: 'a2', type: 'finding', payload: 'flaky test' }],
    ['team_broadcast', { domain: 'test-execution', type: 'alert' }],
    ['team_broadcast', { domain: 'test-execution', type: 'alert', payload: ['new build'] }],
  ])('%s accepts any payload, or none, as its handler always has: %j', async (name, args) => {
    const handler = spyOnHandler(name);
    expect((await call(name, args)).isError).not.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('accepts the language aliases test_generate_enhanced has always normalized', async () => {
    const handler = spyOnHandler('test_generate_enhanced');
    const { isError } = await call('test_generate_enhanced', { sourceCode: 'export const a = 1;', language: 'TS' });
    expect(isError).not.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('advertises exactly what it enforces for the schema fixes', () => {
    const tools = server['handleToolsList']().tools as Array<{ name: string; inputSchema: { properties: Record<string, Record<string, unknown>> } }>;
    const value = tools.find(t => t.name === 'memory_store')!.inputSchema.properties.value;
    const language = tools.find(t => t.name === 'test_generate_enhanced')!.inputSchema.properties.language;
    expect(value.type).toBeUndefined();
    expect(language.type).toBe('string');
    expect(language.enum).toBeUndefined();
    for (const name of ['team_message', 'team_broadcast']) {
      const schema = tools.find(t => t.name === name)!.inputSchema as unknown as { properties: Record<string, Record<string, unknown>>; required: string[] };
      expect(schema.properties.payload.type).toBeUndefined();
      expect(schema.required).not.toContain('payload');
    }
  });

  it('leaves bridged qe/* tools to their own identical validation, metadata included', async () => {
    const entry = server['tools'].get('qe/embeddings/generate')!;
    expect(entry.validatesInput).toBe(true);
    const { isError, payload } = await call('qe/embeddings/generate', {});
    expect(isError).toBe(true);
    expect(payload.error).toBe('Validation failed: Missing required field: text');
    expect(payload.metadata.toolName).toBe('qe/embeddings/generate');
  });
});
