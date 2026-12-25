import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  execution: undefined as undefined | { status: string; error?: string },
  submitted: [] as unknown[],
}));
vi.mock('../../../src/mcp/handlers/core-handlers', () => ({
  isFleetInitialized: () => true,
  getFleetState: () => ({ queen: {
    submitTask: async (task: unknown) => { state.submitted.push(task); return { success: true, value: 'task-1' }; },
    getTaskStatus: () => state.execution,
    validateTaskExecutable: () => ({ success: true, value: undefined }),
  } }),
}));
import { MCPProtocolServer } from '../../../src/mcp/protocol-server.js';

afterEach(() => { state.execution = undefined; state.submitted = []; });

describe('task_submit protocol state (#734)', () => {
  it.each(['queued', 'assigned', 'running', 'completed', 'failed', 'cancelled'])('preserves the actual %s state', async status => {
    state.execution = { status, ...(status === 'failed' ? { error: 'runner missing' } : {}) };
    const server = new MCPProtocolServer();
    const response = await server['handleToolsCall']({ name: 'task_submit', arguments: { type: 'execute-tests' } });
    const payload = JSON.parse(response.content[0].text);
    // #1684: a task that already failed is a failed call (success: false,
    // isError), with the task fields still in data.
    expect(payload.success).toBe(status !== 'failed');
    expect(response.isError === true).toBe(status === 'failed');
    expect(payload.data.status).toBe(status);
    if (status === 'failed') {
      expect(payload.error).toBe('runner missing');
      expect(payload.data.error).toBe('runner missing');
    }
  });

  it('does not invent a queued state when the accepted task cannot be found', async () => {
    const server = new MCPProtocolServer();
    const response = await server['handleToolsCall']({ name: 'task_submit', arguments: { type: 'execute-tests' } });
    const payload = JSON.parse(response.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.error).toContain('task-1');
  });

  // #734 D: parity with `aqe task submit --domain` — unknown domains are rejected.
  it.each([
    [['no-such-domain']],
    [['coverage-analysis', 'no-such-domain']],
  ])('rejects invalid targetDomains %j without submitting', async (targetDomains) => {
    const server = new MCPProtocolServer();
    const response = await server['handleToolsCall']({
      name: 'task_submit', arguments: { type: 'analyze-coverage', targetDomains },
    });
    const payload = JSON.parse(response.content[0].text);
    expect(response.isError).toBe(true);
    expect(payload.success).toBe(false);
    expect(payload.error).toContain('Unknown domain');
    expect(payload.error).toContain('Valid domains: ');
    expect(state.submitted).toHaveLength(0);
  });

  // #1682: a non-array targetDomains fails the advertised schema before the handler runs.
  it('rejects a targetDomains string as a schema violation without submitting', async () => {
    const server = new MCPProtocolServer();
    const response = await server['handleToolsCall']({
      name: 'task_submit', arguments: { type: 'analyze-coverage', targetDomains: 'coverage-analysis' },
    });
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0].text)).toEqual({
      success: false, error: 'Validation failed: targetDomains must be an array',
    });
    expect(state.submitted).toHaveLength(0);
  });

  it('passes known targetDomains through to the coordinator', async () => {
    state.execution = { status: 'running' };
    const server = new MCPProtocolServer();
    const response = await server['handleToolsCall']({
      name: 'task_submit', arguments: { type: 'analyze-coverage', targetDomains: ['coverage-analysis'] },
    });
    expect(JSON.parse(response.content[0].text).success).toBe(true);
    expect(state.submitted).toEqual([expect.objectContaining({ targetDomains: ['coverage-analysis'] })]);
  });
});
