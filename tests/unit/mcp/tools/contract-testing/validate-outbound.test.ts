/**
 * qe/contracts/validate provider verification goes through the outbound URL
 * guard. Real ContractValidateTool, real loopback listeners:
 *
 * - "internal" stands for a service on loopback / metadata; it counts hits.
 * - "edge" stands for a public provider; it can 302 to anywhere.
 *
 * Literal-address vectors use the production guard. Name-based vectors inject
 * a resolver (test host -> public address) and the test-only connectAddress
 * seam (that public address -> 127.0.0.1) so the real policy still decides.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ContractValidateTool } from '../../../../../src/mcp/tools/contract-testing/validate';
import { createOutboundGuard, type ResolvedAddress } from '../../../../../src/shared/security/outbound-url-guard';

vi.mock('../../../../../src/mcp/tools/base', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../../src/mcp/tools/base')>();
  const memory = {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockResolvedValue([]),
    list: vi.fn().mockResolvedValue([]),
    initialize: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  return { ...original, getSharedMemoryBackend: vi.fn().mockResolvedValue(memory) };
});

const PUBLIC_IP = '93.184.216.34';
const CONTRACT = JSON.stringify({ openapi: '3.0.0', info: { title: 't', version: '1.0.0' }, paths: { '/data': { get: {} } } });

type Listener = { server: Server; port: number };

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Listener> {
  const server = createServer(handler);
  // Dual-stack so ::ffff:127.0.0.1 and :: reach it like they would on a host.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: '::', ipv6Only: false }, () => resolve());
  }).catch(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
  return { server, port: (server.address() as AddressInfo).port };
}

let internal: Listener;
let edge: Listener;
let internalHits = 0;

beforeAll(async () => {
  internal = await listen((_req, res) => {
    internalHits++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ secret_canary: 'INTERNAL_METADATA_REACHED' }));
  });
  edge = await listen((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    if (to) {
      res.statusCode = 302;
      res.setHeader('location', to);
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
});

afterAll(async () => {
  await new Promise((r) => internal.server.close(r));
  await new Promise((r) => edge.server.close(r));
});

afterEach(() => {
  vi.unstubAllEnvs();
  internalHits = 0;
});

function toolWith(table?: Record<string, ResolvedAddress[] | (() => ResolvedAddress[])>) {
  if (!table) return { tool: new ContractValidateTool(), resolve: undefined };
  const resolve = vi.fn(async (host: string) => {
    const entry = table[host];
    if (!entry) throw new Error(`ENOTFOUND ${host}`);
    return typeof entry === 'function' ? entry() : entry;
  });
  const outboundGuard = createOutboundGuard({
    resolve,
    connectAddress: (address) => (address === PUBLIC_IP ? '127.0.0.1' : address),
  });
  return { tool: new ContractValidateTool({ outboundGuard }), resolve };
}

async function verify(tool: ContractValidateTool, providerUrl: string) {
  const result = await tool.invoke({ contractContent: CONTRACT, format: 'openapi', providerUrl, checkBreakingChanges: false });
  expect(result.success).toBe(true);
  return result.data!.verificationResult!;
}

const pub = [{ address: PUBLIC_IP, family: 4 }];

describe('ContractValidateTool provider verification: blocked by default', () => {
  // Advisory PoC trigger 3: an accepted (public) URL that 302-redirects to loopback.
  it('re-validates a redirect hop from a public provider', async () => {
    const { tool } = toolWith({ 'provider.test': pub });
    const target = encodeURIComponent(`http://127.0.0.1:${internal.port}/latest/meta-data`);
    const verification = await verify(tool, `http://provider.test:${edge.port}/?to=${target}`);
    expect(internalHits).toBe(0);
    expect(verification.passed).toBe(false);
    expect(verification.failures[0]).toMatchObject({ type: 'validation-error' });
    expect(verification.failures[0].message).toMatch(/refused.*Blocked redirect to 127\.0\.0\.1/);
    expect(JSON.stringify(verification)).not.toContain('INTERNAL_METADATA_REACHED');
  });

  it.each(['localhost', '[::1]', '[::ffff:7f00:1]'])('refuses a public provider redirecting into %s', async (host) => {
    const { tool } = toolWith({ 'provider.test': pub });
    const target = encodeURIComponent(`http://${host}:${internal.port}/latest/meta-data`);
    const verification = await verify(tool, `http://provider.test:${edge.port}/?to=${target}`);
    expect(internalHits).toBe(0);
    expect(verification.passed).toBe(false);
  });

  it.each([
    ['IPv4-mapped metadata', () => 'http://[::ffff:a9fe:a9fe]', false],
    ['IPv6 unspecified', () => `http://[::]:${internal.port}`, true],
    ['0.0.0.0/8 host', () => `http://0.0.0.0:${internal.port}`, true],
    ['0.x host', () => 'http://0.1.2.3', true],
    ['CGNAT metadata', () => 'http://100.100.100.200/latest/meta-data', false],
    ['IPv6 ULA', () => 'http://[fd00::1]', true],
    ['IPv6 link-local', () => 'http://[fe80::1]', false],
    ['RFC 1918 host', () => 'http://10.0.0.5', true],
  ])('refuses %s', async (_name, url, liftable) => {
    const { tool } = toolWith();
    const verification = await verify(tool, url());
    expect(internalHits).toBe(0);
    expect(verification.passed).toBe(false);
    expect(verification.failures[0]).toMatchObject({ type: 'validation-error' });
    // The opt-in hint appears only where the opt-in would help.
    expect(verification.failures[0].message.includes('AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1')).toBe(liftable);
  });

  it('refuses a hostname that resolves to 127.0.0.1 (only a literal loopback host counts)', async () => {
    const { tool } = toolWith({ 'localtest.test': [{ address: '127.0.0.1', family: 4 }] });
    const verification = await verify(tool, `http://localtest.test:${internal.port}`);
    expect(internalHits).toBe(0);
    expect(verification.passed).toBe(false);
    expect(verification.failures[0].message).toContain('AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1');
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const { tool } = toolWith({ 'intranet.test': [{ address: '127.0.0.1', family: 4 }] });
    const verification = await verify(tool, `http://intranet.test:${internal.port}`);
    expect(internalHits).toBe(0);
    expect(verification.failures[0].actual).toContain('resolves to a non-public address');
    expect(verification.failures[0].actual).not.toContain('127.0.0.1');
  });

  it('refuses a hostname with mixed public and private records', async () => {
    const { tool } = toolWith({ 'mixed.test': [...pub, { address: '10.0.0.5', family: 4 }] });
    const verification = await verify(tool, `http://mixed.test:${internal.port}`);
    expect(verification.passed).toBe(false);
    expect(verification.failures[0].actual).toContain('resolves to a non-public address');
    expect(verification.failures[0].actual).not.toContain('10.0.0.5');
  });

  it('refuses DNS rebinding (first answer public, connect-time answer private)', async () => {
    let calls = 0;
    const { tool, resolve } = toolWith({
      'rebind.test': () => (++calls === 1 ? pub : [{ address: '127.0.0.1', family: 4 }]),
    });
    const verification = await verify(tool, `http://rebind.test:${internal.port}`);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(internalHits).toBe(0);
    expect(verification.passed).toBe(false);
    expect(verification.failures[0].message).toMatch(/refused/);
  });

  it('keeps link-local metadata blocked even with the opt-in', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const { tool } = toolWith();
    const verification = await verify(tool, 'http://169.254.169.254/latest/meta-data');
    expect(verification.passed).toBe(false);
  });
});

describe('ContractValidateTool provider verification: allowed', () => {
  it('verifies a public provider', async () => {
    const { tool } = toolWith({ 'provider.test': pub });
    const verification = await verify(tool, `http://provider.test:${edge.port}`);
    expect(verification).toMatchObject({ passed: true, failures: [], warnings: [] });
  });

  it('follows a redirect between public providers', async () => {
    const { tool } = toolWith({ 'provider.test': pub, 'cdn.test': pub });
    const target = encodeURIComponent(`http://cdn.test:${edge.port}/data`);
    const verification = await verify(tool, `http://provider.test:${edge.port}/?to=${target}`);
    expect(verification).toMatchObject({ passed: true, failures: [], warnings: [] });
  });

  it.each([
    ['localhost', () => `http://localhost:${internal.port}`],
    ['trailing-dot localhost', () => `http://localhost.:${internal.port}`],
    ['127.0.0.1', () => `http://127.0.0.1:${internal.port}`],
    ['decimal loopback', () => `http://2130706433:${internal.port}`],
    ['IPv4-mapped loopback', () => `http://[::ffff:7f00:1]:${internal.port}`],
  ])('verifies a provider named as %s by default (no opt-in)', async (_name, url) => {
    const { tool } = toolWith();
    const verification = await verify(tool, url());
    expect(verification).toMatchObject({ passed: true, failures: [], warnings: [] });
    expect(internalHits).toBe(1);
  });

  it('follows a loopback-to-loopback redirect', async () => {
    const { tool } = toolWith();
    const target = encodeURIComponent(`http://localhost:${internal.port}/data`);
    const verification = await verify(tool, `http://127.0.0.1:${edge.port}/?to=${target}`);
    expect(verification).toMatchObject({ passed: true, failures: [], warnings: [] });
    expect(internalHits).toBe(1);
  });

  it('verifies a hostname resolving to loopback only with AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const { tool } = toolWith({ 'localtest.test': [{ address: '127.0.0.1', family: 4 }] });
    const verification = await verify(tool, `http://localtest.test:${internal.port}`);
    expect(verification).toMatchObject({ passed: true, failures: [], warnings: [] });
  });

  it('does not accept an opt-in from the tool input', async () => {
    const { tool } = toolWith();
    const result = await tool.invoke({
      contractContent: CONTRACT,
      format: 'openapi',
      providerUrl: 'http://10.0.0.5',
      allowPrivateNetwork: true,
    });
    expect(result.data?.verificationResult?.passed).toBe(false);
  });
});
