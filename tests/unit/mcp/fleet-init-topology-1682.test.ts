/**
 * #1682: fleet_init's advertised topology enum includes the CLI's default,
 * 'hierarchical-mesh', which runs as 'hierarchical' (the fleet's TopologyType
 * is not widened). A real tools/call through the protocol server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPProtocolServer } from '../../../src/mcp/protocol-server';
import { disposeFleet, getFleetState } from '../../../src/mcp/handlers/core-handlers';
import { resetUnifiedPersistence } from '../../../src/kernel/unified-persistence';
import { resetSessionCache } from '../../../src/optimization/session-cache';

describe('fleet_init accepts the CLI topology hierarchical-mesh (#1682)', { timeout: 60000 }, () => {
  let server: MCPProtocolServer;

  beforeEach(async () => {
    vi.stubEnv('AQE_MEMORY_BACKEND', 'memory');
    vi.stubEnv('AQE_SESSION_CACHE', 'off');
    await disposeFleet();
    resetSessionCache();
    server = new MCPProtocolServer();
  });

  afterEach(async () => {
    server['sessionStore'].close();
    await disposeFleet();
    resetUnifiedPersistence();
    resetSessionCache();
    vi.unstubAllEnvs();
  });

  async function call(args: Record<string, unknown>) {
    const response = await server['handleRequest']({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_init', arguments: args },
    }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: response.isError, payload: JSON.parse(response.content[0].text) };
  }

  it('advertises hierarchical-mesh in the topology enum', () => {
    const tools = server['handleToolsList']().tools as Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }>;
    expect(tools.find(t => t.name === 'fleet_init')!.inputSchema.properties.topology.enum)
      .toEqual(['hierarchical', 'mesh', 'ring', 'adaptive', 'hierarchical-mesh']);
  });

  it('accepts hierarchical-mesh and runs the fleet as hierarchical', async () => {
    const { isError, payload } = await call({ topology: 'hierarchical-mesh', maxAgents: 2 });

    expect(isError, JSON.stringify(payload)).not.toBe(true);
    expect(payload.success).toBe(true);
    expect(getFleetState().topology).toBe('hierarchical');
  });

  it('keeps an explicit mesh topology as mesh', async () => {
    const { payload } = await call({ topology: 'mesh', maxAgents: 2 });

    expect(payload.success).toBe(true);
    expect(getFleetState().topology).toBe('mesh');
  });

  it('still rejects a topology outside the enum before the handler runs', async () => {
    const { isError, payload } = await call({ topology: 'star' });

    expect(isError).toBe(true);
    expect(payload.error).toBe('Validation failed: topology must be one of: hierarchical, mesh, ring, adaptive, hierarchical-mesh');
    expect(getFleetState().initialized).toBe(false);
  });
});
