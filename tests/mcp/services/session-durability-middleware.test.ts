import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SessionInvocationRecorder,
  createSessionDurabilityMiddleware,
} from '../../../src/mcp/services/session-durability-middleware';
import { SESSION_ENTRY_SCHEMA_VERSION } from '../../../src/mcp/services/session-store';
import type { ToolCallContext } from '../../../src/mcp/middleware/middleware-chain';

function createMockStore() {
  return { append: vi.fn().mockReturnValue('uuid') };
}

function createContext(overrides?: Partial<ToolCallContext>): ToolCallContext & { invocationId: string } {
  return {
    toolName: 'test_tool',
    params: { key: 'value' },
    timestamp: 1_000,
    metadata: {},
    invocationId: overrides?.invocationId ?? `inv-${Math.random()}`,
    ...overrides,
  } as ToolCallContext & { invocationId: string };
}

const appended = (store: ReturnType<typeof createMockStore>) => store.append.mock.calls.map(call => call[0]);

describe('SessionInvocationRecorder (#1510)', () => {
  beforeEach(() => { vi.stubEnv('AQE_SESSION_DURABILITY', undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('writes a versioned start record carrying the invocation ID', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);

    recorder.begin(createContext({ invocationId: 'a' }));

    expect(appended(store)).toEqual([expect.objectContaining({
      schemaVersion: SESSION_ENTRY_SCHEMA_VERSION, invocationId: 'a', type: 'tool_call',
      toolName: 'test_tool', params: { key: 'value' }, state: 'running', timestamp: 1_000,
    })]);
    expect(recorder.pendingCount()).toBe(1);
  });

  it('writes the terminal record with the same ID and its disposition', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);
    recorder.begin(createContext({ invocationId: 'a' }));

    expect(recorder.settle('a', { disposition: 'cache-served', result: { success: true } })).toBe(true);

    expect(appended(store)[1]).toEqual(expect.objectContaining({
      schemaVersion: SESSION_ENTRY_SCHEMA_VERSION, invocationId: 'a', type: 'tool_result',
      toolName: 'test_tool', disposition: 'cache-served', result: { success: true }, state: 'idle',
    }));
    expect(recorder.pendingCount()).toBe(0);
  });

  it('keeps the state running until every overlapping call has settled', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);
    recorder.begin(createContext({ invocationId: 'first' }));
    recorder.begin(createContext({ invocationId: 'second' }));

    recorder.settle('second', { disposition: 'completed', result: 2 });
    recorder.settle('first', { disposition: 'completed', result: 1 });

    const [, , secondTerminal, firstTerminal] = appended(store);
    expect(secondTerminal).toMatchObject({ invocationId: 'second', result: 2, state: 'running' });
    expect(firstTerminal).toMatchObject({ invocationId: 'first', result: 1, state: 'idle' });
  });

  it('records a domain failure as failed and a throw as error with requires_action', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);
    recorder.begin(createContext({ invocationId: 'f' }));
    recorder.begin(createContext({ invocationId: 'e' }));

    recorder.settle('f', { disposition: 'failed', result: { success: false, error: 'no' } });
    recorder.settle('e', { disposition: 'error', error: new Error('boom'), errorKind: 'serialization' });

    const [, , failed, errored] = appended(store);
    expect(failed).toMatchObject({ type: 'tool_result', disposition: 'failed', state: 'running' });
    expect(errored).toMatchObject({
      type: 'error', disposition: 'error', state: 'requires_action',
      result: expect.objectContaining({ message: 'boom', kind: 'serialization' }),
    });
  });

  it('does not write a second terminal or a terminal for an unknown invocation', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);
    recorder.begin(createContext({ invocationId: 'a' }));

    expect(recorder.settle('a', { disposition: 'completed' })).toBe(true);
    expect(recorder.settle('a', { disposition: 'error', error: new Error('late') })).toBe(false);
    expect(recorder.settle('never-started', { disposition: 'completed' })).toBe(false);
    expect(recorder.settle(undefined, { disposition: 'completed' })).toBe(false);

    expect(store.append).toHaveBeenCalledTimes(2);
  });

  it('propagates a start failure and does not track that call as pending', () => {
    const store = createMockStore();
    store.append.mockImplementationOnce(() => { throw new Error('ENOSPC'); });
    const recorder = new SessionInvocationRecorder(store as any);

    expect(() => recorder.begin(createContext({ invocationId: 'a' }))).toThrow('ENOSPC');
    expect(recorder.pendingCount()).toBe(0);
    expect(recorder.settle('a', { disposition: 'error' })).toBe(false);
  });

  it('never throws from settle when the store fails', () => {
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);
    recorder.begin(createContext({ invocationId: 'a' }));
    store.append.mockImplementation(() => { throw new Error('EIO'); });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(recorder.settle('a', { disposition: 'completed' })).toBe(false);
      expect(recorder.pendingCount()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('is a no-op when AQE_SESSION_DURABILITY=false', () => {
    vi.stubEnv('AQE_SESSION_DURABILITY', 'false');
    const store = createMockStore();
    const recorder = new SessionInvocationRecorder(store as any);

    recorder.begin(createContext({ invocationId: 'a' }));
    expect(recorder.settle('a', { disposition: 'completed' })).toBe(false);
    expect(store.append).not.toHaveBeenCalled();
  });
});

describe('createSessionDurabilityMiddleware', () => {
  beforeEach(() => { vi.stubEnv('AQE_SESSION_DURABILITY', undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is a priority-50 pre-hook with no post or error hook', () => {
    const mw = createSessionDurabilityMiddleware(new SessionInvocationRecorder(createMockStore() as any));

    expect(mw.name).toBe('session-durability');
    expect(mw.priority).toBe(50);
    expect(mw.postToolResult).toBeUndefined();
    expect(mw.onError).toBeUndefined();
  });

  it('journals the start under the context invocation ID and passes the context through', async () => {
    const store = createMockStore();
    const mw = createSessionDurabilityMiddleware(new SessionInvocationRecorder(store as any));
    const ctx = createContext({ invocationId: 'given' });

    expect(await mw.preToolCall!(ctx)).toBe(ctx);
    expect(appended(store)[0]).toMatchObject({ invocationId: 'given', type: 'tool_call' });
  });

  it('assigns an invocation ID when the caller did not', async () => {
    const store = createMockStore();
    const mw = createSessionDurabilityMiddleware(new SessionInvocationRecorder(store as any));
    const ctx: ToolCallContext = { toolName: 't', params: {}, timestamp: 1, metadata: {} };

    const out = await mw.preToolCall!(ctx);

    expect(out.invocationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(appended(store)[0].invocationId).toBe(out.invocationId);
  });
});
