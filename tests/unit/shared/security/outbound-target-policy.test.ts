/**
 * #1782: outbound policy for DAST and chaos / load / performance targets.
 * Named loopback works with no opt-in; DAST keeps it to reads, load and
 * chaos targets get it for any method; redirects into loopback, DNS answers
 * pointing at private addresses and metadata addresses stay refused.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createOutboundGuard,
  OutboundUrlBlockedError,
  ALLOW_PRIVATE_OUTBOUND_URLS_ENV,
  type ResolvedAddress,
} from '../../../../src/shared/security/outbound-url-guard';
import {
  checkTcpTarget,
  dastTargetGuardOptions,
  loadTargetGuardOptions,
} from '../../../../src/shared/security/outbound-target-policy';

const PUBLIC_IP = '93.184.216.34';

function guardWith(table: Record<string, ResolvedAddress[]>) {
  return createOutboundGuard({
    resolve: async (host) => {
      if (!table[host]) throw new Error(`ENOTFOUND ${host}`);
      return table[host];
    },
    connectAddress: (address) => (address === PUBLIC_IP ? '127.0.0.1' : address),
  });
}

let app: Server;
let edge: Server;
let appPort = 0;
let edgePort = 0;
let methods: string[] = [];

beforeAll(async () => {
  app = createServer((req, res) => {
    methods.push(req.method ?? '');
    res.end('ok');
  });
  edge = createServer((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    res.statusCode = 307;
    if (to) res.setHeader('location', to);
    res.end();
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  appPort = (app.address() as AddressInfo).port;
  edgePort = (edge.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => app.close(r));
  await new Promise((r) => edge.close(r));
});

afterEach(() => {
  vi.unstubAllEnvs();
  methods = [];
});

describe('target policy options', () => {
  it('reads the operator opt-in on every call', () => {
    vi.stubEnv(ALLOW_PRIVATE_OUTBOUND_URLS_ENV, '');
    expect(dastTargetGuardOptions().allowPrivateNetwork).toBe(false);
    expect(loadTargetGuardOptions().allowPrivateNetwork).toBe(false);
    vi.stubEnv(ALLOW_PRIVATE_OUTBOUND_URLS_ENV, '1');
    expect(dastTargetGuardOptions().allowPrivateNetwork).toBe(true);
    expect(loadTargetGuardOptions().allowPrivateNetwork).toBe(true);
  });

  it.each(['GET', 'OPTIONS'])('DAST reaches a named loopback target with %s and no opt-in', async (method) => {
    const guard = guardWith({});
    const response = await guard.fetch(`http://localhost:${appPort}/`, { method }, dastTargetGuardOptions());
    expect(response.status).toBe(200);
    expect(methods).toEqual([method]);
  });

  it('DAST options keep explicit loopback to reads: a POST to named loopback is refused', async () => {
    const guard = guardWith({});
    await expect(guard.fetch(`http://127.0.0.1:${appPort}/`, { method: 'POST', body: '{}' }, dastTargetGuardOptions()))
      .rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(methods).toEqual([]);
  });

  it.each(['POST', 'PUT', 'DELETE', 'PATCH'])('load targets reach a named loopback app with %s and no opt-in', async (method) => {
    const guard = guardWith({});
    for (const host of ['localhost', '127.0.0.1', 'app.localhost']) {
      const response = await guard.fetch(`http://${host}:${appPort}/`, { method, body: method === 'DELETE' ? undefined : '{}' }, loadTargetGuardOptions());
      expect(response.status).toBe(200);
    }
    expect(methods).toEqual([method, method, method]);
  });

  it.each([
    ['DAST', dastTargetGuardOptions],
    ['load', loadTargetGuardOptions],
  ])('%s refuses a public URL that redirects to loopback', async (_name, options) => {
    const guard = guardWith({ 'public.test': [{ address: PUBLIC_IP, family: 4 }] });
    const to = encodeURIComponent(`http://127.0.0.1:${appPort}/`);
    await expect(guard.fetch(`http://public.test:${edgePort}/?to=${to}`, {}, options()))
      .rejects.toThrow(/Blocked redirect to 127\.0\.0\.1/);
    expect(methods).toEqual([]);
  });

  it.each([
    ['DAST', dastTargetGuardOptions],
    ['load', loadTargetGuardOptions],
  ])('%s refuses link-local and metadata addresses even with the opt-in', async (_name, options) => {
    vi.stubEnv(ALLOW_PRIVATE_OUTBOUND_URLS_ENV, '1');
    const guard = guardWith({ 'meta.test': [{ address: '169.254.169.254', family: 4 }] });
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://[fe80::1]/', 'http://[::ffff:169.254.169.254]/', 'http://meta.test/']) {
      await expect(guard.fetch(url, {}, options())).rejects.toThrow(/link-local, metadata/);
    }
  });

  it('refuses a DNS name that resolves to a private address unless the operator opts in', async () => {
    const guard = guardWith({ 'internal.test': [{ address: '127.0.0.1', family: 4 }] });
    await expect(guard.fetch(`http://internal.test:${appPort}/`, { method: 'POST', body: '{}' }, loadTargetGuardOptions()))
      .rejects.toThrow(/resolves to a non-public address/);
    expect(methods).toEqual([]);
    vi.stubEnv(ALLOW_PRIVATE_OUTBOUND_URLS_ENV, '1');
    const response = await guard.fetch(`http://internal.test:${appPort}/`, { method: 'POST', body: '{}' }, loadTargetGuardOptions());
    expect(response.status).toBe(200);
    expect(methods).toEqual(['POST']);
  });
});

describe('checkTcpTarget', () => {
  const check = (table: Record<string, ResolvedAddress[]> = {}) => {
    const guard = guardWith(table);
    return (target: string) => checkTcpTarget(target, guard.check);
  };

  it.each([
    ['localhost:5432', '127.0.0.1'],
    ['127.0.0.1:5432', '127.0.0.1'],
    ['[::1]:5432', '::1'],
  ])('allows a named loopback target %s', async (target, address) => {
    await expect(check()(target)).resolves.toMatchObject({ ok: true, port: 5432, address });
  });

  it('pins a public DNS name to the address it checked', async () => {
    await expect(check({ 'db.test': [{ address: PUBLIC_IP, family: 4 }] })('db.test:5432'))
      .resolves.toEqual({ ok: true, host: 'db.test', port: 5432, address: PUBLIC_IP });
  });

  it('refuses metadata, link-local and a DNS name resolving to a private address', async () => {
    const run = check({ 'db.internal': [{ address: '10.0.0.7', family: 4 }] });
    await expect(run('169.254.169.254:80')).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/metadata/) });
    await expect(run('[fe80::1]:80')).resolves.toMatchObject({ ok: false });
    await expect(run('db.internal:5432')).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/non-public/) });
    vi.stubEnv(ALLOW_PRIVATE_OUTBOUND_URLS_ENV, '1');
    await expect(run('db.internal:5432')).resolves.toMatchObject({ ok: true, address: '10.0.0.7' });
    await expect(run('169.254.169.254:80')).resolves.toMatchObject({ ok: false });
  });

  it.each(['localhost', 'localhost:0', 'localhost:70000', 'localhost:80/path', 'user@localhost:80', ':80', 'a b:80'])(
    'rejects the malformed target %j',
    async (target) => {
      await expect(check()(target)).resolves.toMatchObject({ ok: false });
    },
  );
});
