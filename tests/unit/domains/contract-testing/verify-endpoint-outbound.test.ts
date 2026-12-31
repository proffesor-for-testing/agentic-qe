/**
 * Contract provider verification may reach a provider the caller names as
 * loopback, but only with read methods. A state-changing method to loopback
 * needs the operator opt-in.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ContractTestingCoordinator } from '../../../../src/domains/contract-testing/coordinator';
import { createCoordinatorTestContext, resetTestContext, type CoordinatorTestContext } from '../coordinator-test-utils';

type VerifyEndpoint = (url: string, method: string, endpoint: unknown) => Promise<{ success: boolean; actual: string }>;

let server: Server;
let port = 0;
let hits = 0;
let ctx: CoordinatorTestContext;
let coordinator: ContractTestingCoordinator;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  hits = 0;
  ctx = createCoordinatorTestContext();
  coordinator = new ContractTestingCoordinator(ctx.eventBus, ctx.memory, ctx.agentCoordinator, {
    enableMinCutAwareness: false,
    enableConsensus: false,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await coordinator.dispose();
  resetTestContext(ctx);
});

const verify = (method: string, path = '/admin/delete') =>
  (coordinator as unknown as { verifyEndpoint: VerifyEndpoint }).verifyEndpoint(
    `http://127.0.0.1:${port}${path}`,
    method,
    { path, method },
  );

describe('verifyEndpoint outbound policy', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('reaches a loopback provider named directly with %s', async (method) => {
    const result = await verify(method, '/health');
    expect(result.success).toBe(true);
    expect(hits).toBe(1);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses %s to a loopback provider by default', async (method) => {
    const result = await verify(method);
    expect(result.success).toBe(false);
    expect(result.actual).toMatch(/Blocked destination/);
    expect(hits).toBe(0);
  });

  it('sends a state-changing method to loopback with AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const result = await verify('POST');
    expect(result.success).toBe(true);
    expect(hits).toBe(1);
  });
});
