/**
 * #1498: every built-in MCP tool has a store classification, and the lazy
 * fleet-init gate refuses reads, runs one init for writes, and passes
 * store-free tools in an uninitialized project.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_TOOL_NAMES } from '../../../src/mcp/tool-annotations.js';
import { TOOL_STORE_ACCESS, toolStoreAccess } from '../../../src/mcp/tool-store-access.js';
import {
  PROJECT_NOT_INITIALIZED_RESULT, _resetLazyFleetInitForTests, enableLazyFleetInit, gateToolCall, lazyFleetInitRuns,
} from '../../../src/mcp/lazy-fleet-init.js';

describe('MCP tool store classification (#1498)', () => {
  it('classifies every built-in tool, and nothing that is not one', () => {
    const classified = Object.keys(TOOL_STORE_ACCESS).sort();
    expect(BUILT_IN_TOOL_NAMES.filter((name) => !Object.hasOwn(TOOL_STORE_ACCESS, name))).toEqual([]);
    expect(classified).toEqual([...BUILT_IN_TOOL_NAMES].sort());
  });

  it('treats an unknown (plugin) tool as a write, the pre-#1498 behaviour', () => {
    expect(toolStoreAccess('some_plugin_tool')).toBe('write');
    expect(toolStoreAccess('constructor')).toBe('write');
  });

  it('keeps fleet_init and memory_store as writes and fleet_status as a read', () => {
    expect(toolStoreAccess('fleet_init')).toBe('write');
    expect(toolStoreAccess('memory_store')).toBe('write');
    expect(toolStoreAccess('fleet_status')).toBe('read');
  });
});

describe('lazy fleet init gate (#1498)', () => {
  afterEach(() => {
    _resetLazyFleetInitForTests();
    vi.restoreAllMocks();
  });

  const quietStderr = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  it('lets every call through when the gate is off (initialized or database-free project)', async () => {
    await expect(gateToolCall('fleet_status')).resolves.toEqual({ proceed: true });
    await expect(gateToolCall('memory_store')).resolves.toEqual({ proceed: true });
  });

  it('answers a read with "project not initialized" and runs no init', async () => {
    const init = vi.fn(async () => ({ success: true }));
    enableLazyFleetInit(init, () => false);

    await expect(gateToolCall('fleet_status')).resolves.toEqual({ proceed: false, result: { ...PROJECT_NOT_INITIALIZED_RESULT } });
    expect(init).not.toHaveBeenCalled();
  });

  it('passes a store-free tool without an init', async () => {
    const init = vi.fn(async () => ({ success: true }));
    enableLazyFleetInit(init, () => false);

    await expect(gateToolCall('qe/security/url-validate')).resolves.toEqual({ proceed: true });
    expect(init).not.toHaveBeenCalled();
  });

  it('runs one init for parallel first writes', async () => {
    quietStderr();
    let ready = false;
    let release!: () => void;
    const init = vi.fn(() => new Promise<{ success: boolean }>((done) => { release = () => { ready = true; done({ success: true }); }; }));
    enableLazyFleetInit(init, () => ready);

    const calls = [gateToolCall('memory_store'), gateToolCall('test_generate_enhanced'), gateToolCall('task_submit')];
    await Promise.resolve();
    release();

    expect(await Promise.all(calls)).toEqual([{ proceed: true }, { proceed: true }, { proceed: true }]);
    expect(init).toHaveBeenCalledTimes(1);
    expect(lazyFleetInitRuns()).toBe(1);
    // Once the fleet exists, reads go through as well.
    await expect(gateToolCall('fleet_status')).resolves.toEqual({ proceed: true });
  });

  it('returns the init\'s real error, does not proceed, and retries on the next write', async () => {
    quietStderr();
    const init = vi.fn()
      .mockResolvedValueOnce({ success: false, error: 'Failed to initialize fleet: database is locked' })
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({ success: true });
    enableLazyFleetInit(init, () => false);

    await expect(gateToolCall('memory_store')).resolves.toEqual({
      proceed: false, result: { success: false, error: 'Failed to initialize fleet: database is locked' },
    });
    await expect(gateToolCall('memory_store')).resolves.toEqual({
      proceed: false, result: { success: false, error: 'Failed to initialize fleet: disk full' },
    });
    await expect(gateToolCall('memory_store')).resolves.toEqual({ proceed: true });
    expect(init).toHaveBeenCalledTimes(3);
  });

  it('lets fleet_init run with its own parameters after an init already in flight', async () => {
    quietStderr();
    let release!: () => void;
    const init = vi.fn(() => new Promise<{ success: boolean }>((done) => { release = () => done({ success: true }); }));
    enableLazyFleetInit(init, () => false);

    const write = gateToolCall('memory_store');
    let explicitDone = false;
    const explicit = gateToolCall('fleet_init').then((outcome) => { explicitDone = true; return outcome; });
    await Promise.resolve();
    expect(explicitDone).toBe(false);
    release();

    await expect(explicit).resolves.toEqual({ proceed: true });
    await expect(write).resolves.toEqual({ proceed: true });
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('runs no lazy init for fleet_init itself', async () => {
    const init = vi.fn(async () => ({ success: true }));
    enableLazyFleetInit(init, () => false);

    await expect(gateToolCall('fleet_init')).resolves.toEqual({ proceed: true });
    expect(init).not.toHaveBeenCalled();
  });
});
