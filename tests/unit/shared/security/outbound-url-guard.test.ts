/**
 * Outbound URL guard: policy, DNS checks, connect-time pinning, redirects,
 * size cap and timeout. Uses real loopback listeners; a "public" host is a
 * test name whose resolver returns a public address that the test-only
 * connectAddress seam maps to 127.0.0.1 after the real policy accepted it.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { classifyAddress } from '../../../../src/shared/security/outbound-ip-policy';
import {
  createOutboundGuard,
  OutboundUrlBlockedError,
  OutboundResponseTooLargeError,
  type ResolvedAddress,
} from '../../../../src/shared/security/outbound-url-guard';

const PUBLIC_IP = '93.184.216.34';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function listen(handler: Handler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

function guardWith(table: Record<string, ResolvedAddress[] | (() => ResolvedAddress[])>) {
  const resolve = vi.fn(async (host: string) => {
    const entry = table[host];
    if (!entry) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return typeof entry === 'function' ? entry() : entry;
  });
  const guard = createOutboundGuard({
    resolve,
    connectAddress: (address) => (address === PUBLIC_IP ? '127.0.0.1' : address),
  });
  return { guard, resolve };
}

const pub = [{ address: PUBLIC_IP, family: 4 }];

describe('classifyAddress', () => {
  it.each([
    ['8.8.8.8', 'public'],
    ['2606:4700:4700::1111', 'public'],
    ['::ffff:8.8.8.8', 'public'],
    ['64:ff9b::808:808', 'public'],
    ['2002:808:808::1', 'public'],
    ['127.0.0.1', 'private'],
    ['0.0.0.0', 'private'],
    ['0.1.2.3', 'private'],
    ['10.1.2.3', 'private'],
    ['100.64.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['192.0.0.8', 'private'],
    ['192.0.2.1', 'private'],
    ['192.168.1.1', 'private'],
    ['198.18.0.1', 'private'],
    ['198.51.100.1', 'private'],
    ['203.0.113.1', 'private'],
    ['::', 'private'],
    ['::1', 'private'],
    ['::ffff:7f00:1', 'private'],
    ['64:ff9b::a00:1', 'private'],
    ['2002:7f00:1::', 'private'],
    ['100::1', 'private'],
    ['2001:db8::1', 'private'],
    ['fc00::1', 'private'],
    ['fd12::1', 'private'],
    ['169.254.169.254', 'forbidden'],
    ['100.100.100.200', 'forbidden'],
    ['224.0.0.1', 'forbidden'],
    ['240.0.0.1', 'forbidden'],
    ['255.255.255.255', 'forbidden'],
    ['::ffff:a9fe:a9fe', 'forbidden'],
    ['::ffff:169.254.169.254', 'forbidden'],
    ['fe80::1', 'forbidden'],
    ['fe80::1%eth0', 'forbidden'],
    ['ff02::1', 'forbidden'],
    ['fd00:ec2::254', 'forbidden'],
    ['not-an-ip', 'forbidden'],
  ])('%s is %s', (address, tier) => {
    expect(classifyAddress(address)).toBe(tier);
  });
});

describe('check()', () => {
  const { guard, resolve } = guardWith({
    'public.test': pub,
    'internal.test': [{ address: '10.0.0.5', family: 4 }],
    'loopback.test': [{ address: '127.0.0.1', family: 4 }],
    'mapped.test': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'mixed.test': [...pub, { address: '127.0.0.1', family: 4 }],
    'empty.test': [],
    'metadata.test': [{ address: '169.254.169.254', family: 4 }],
  });

  it.each([
    'ftp://public.test/',
    'file:///etc/passwd',
    'not a url',
    'http://[::]/',
    'http://0.0.0.0/',
    'http://0.1.2.3/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://100.100.100.200/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://internal.test/',
    'http://loopback.test/',
    'http://mapped.test/',
    'http://[::ffff:0:7f00:1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:1::]/',
    'http://mixed.test/',
    'http://empty.test/',
    'http://unknown.test/',
  ])('refuses %s', async (url) => {
    const result = await guard.check(url);
    expect(result.ok).toBe(false);
  });

  // Loopback named literally by the caller is allowed by default.
  it.each([
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://017700000001/',
    'http://127.0.0.1./',
    'http://localhost/',
    'http://localhost./',
    'http://LOCALHOST/',
    'http://svc.localhost/',
    'http://[::1]/',
    'http://[::ffff:7f00:1]/',
  ])('allows explicit loopback %s by default, not when explicit loopback is off', async (url) => {
    expect((await guard.check(url)).ok).toBe(true);
    expect((await guard.check(url, { allowExplicitLoopback: false })).ok).toBe(false);
  });

  it('accepts a public host and reports every resolved address', async () => {
    const result = await guard.check('https://public.test/api');
    expect(result).toMatchObject({ ok: true, host: 'public.test', addresses: [PUBLIC_IP] });
  });

  it('does not resolve localhost names: they mean 127.0.0.1 and ::1', async () => {
    resolve.mockClear();
    const result = await guard.check('http://localhost./x');
    expect(result).toMatchObject({ ok: true, addresses: ['127.0.0.1', '::1'] });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('allows private targets only with the opt-in, never link-local', async () => {
    expect((await guard.check('http://localhost:3000/', { allowPrivateNetwork: true, allowExplicitLoopback: false })).ok).toBe(true);
    expect((await guard.check('http://loopback.test/', { allowPrivateNetwork: true })).ok).toBe(true);
    expect((await guard.check('http://internal.test/', { allowPrivateNetwork: true })).ok).toBe(true);
    expect((await guard.check('http://169.254.169.254/', { allowPrivateNetwork: true })).ok).toBe(false);
    expect((await guard.check('http://metadata.test/', { allowPrivateNetwork: true })).ok).toBe(false);
    expect((await guard.check('http://[::ffff:a9fe:a9fe]/', { allowPrivateNetwork: true })).ok).toBe(false);
  });
});

describe('fetch()', () => {
  let internal: { server: Server; port: number };
  let edge: { server: Server; port: number };
  let internalHits = 0;

  beforeAll(async () => {
    internal = await listen((_req, res) => {
      internalHits++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ secret_canary: 'INTERNAL' }));
    });
    edge = await listen((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const to = url.searchParams.get('to');
      if (url.pathname === '/redirect' && to) {
        res.statusCode = Number(url.searchParams.get('status') ?? 302);
        res.setHeader('location', to);
        return res.end();
      }
      if (url.pathname === '/loop') {
        res.statusCode = 302;
        res.setHeader('location', '/loop');
        return res.end();
      }
      if (url.pathname === '/big') return res.end('x'.repeat(2048));
      if (url.pathname === '/slow') return setTimeout(() => res.end('late'), 2000);
      if (url.pathname === '/echo') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization ?? null }));
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });

  afterAll(async () => {
    await new Promise((r) => internal.server.close(r));
    await new Promise((r) => edge.server.close(r));
  });

  it('fetches a public host through the validated, pinned address', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    const response = await guard.fetch(`http://public.test:${edge.port}/data`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('refuses a redirect to a loopback literal and never reaches it', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    internalHits = 0;
    const target = encodeURIComponent(`http://127.0.0.1:${internal.port}/secret`);
    await expect(guard.fetch(`http://public.test:${edge.port}/redirect?to=${target}`)).rejects.toBeInstanceOf(
      OutboundUrlBlockedError,
    );
    expect(internalHits).toBe(0);
  });

  it('refuses a redirect to a name that resolves to a private address', async () => {
    const { guard } = guardWith({ 'public.test': pub, 'internal.test': [{ address: '127.0.0.1', family: 4 }] });
    internalHits = 0;
    const target = encodeURIComponent(`http://internal.test:${internal.port}/secret`);
    await expect(guard.fetch(`http://public.test:${edge.port}/redirect?to=${target}`)).rejects.toThrow(/Blocked/);
    expect(internalHits).toBe(0);
  });

  it('follows a redirect to another public host', async () => {
    const { guard } = guardWith({ 'public.test': pub, 'other.test': pub });
    const target = encodeURIComponent(`http://other.test:${edge.port}/data`);
    const response = await guard.fetch(`http://public.test:${edge.port}/redirect?to=${target}`);
    expect(response.status).toBe(200);
    expect(response.url).toBe(`http://other.test:${edge.port}/data`);
  });

  it('drops credentials across origins and turns a 303 POST into GET', async () => {
    const { guard } = guardWith({ 'public.test': pub, 'other.test': pub });
    const target = encodeURIComponent(`http://other.test:${edge.port}/echo`);
    const response = await guard.fetch(
      `http://public.test:${edge.port}/redirect?status=303&to=${target}`,
      { method: 'POST', body: '{}', headers: { authorization: 'Bearer t' } },
    );
    expect(await response.json()).toEqual({ method: 'GET', auth: null });
  });

  it('caps redirect hops', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    await expect(guard.fetch(`http://public.test:${edge.port}/loop`, {}, { maxRedirects: 3 })).rejects.toThrow(
      /Too many redirects/,
    );
  });

  it('returns the 3xx itself when redirects are disabled', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    const target = encodeURIComponent(`http://127.0.0.1:${internal.port}/`);
    const response = await guard.fetch(`http://public.test:${edge.port}/redirect?to=${target}`, {}, { maxRedirects: 0 });
    expect(response.status).toBe(302);
  });

  it('re-validates at connect time (DNS rebinding: first answer public, second private)', async () => {
    let calls = 0;
    const { guard, resolve } = guardWith({
      'rebind.test': () => (++calls === 1 ? pub : [{ address: '127.0.0.1', family: 4 }]),
    });
    const url = `http://rebind.test:${internal.port}/secret`;
    internalHits = 0;
    expect((await guard.check(url)).ok).toBe(true);
    await expect(guard.fetch(url)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(internalHits).toBe(0);
  });

  it('refuses a name with mixed public and private records at connect time', async () => {
    const { guard } = guardWith({ 'mixed.test': [...pub, { address: '127.0.0.1', family: 4 }] });
    await expect(guard.fetch(`http://mixed.test:${internal.port}/`)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
  });

  it('enforces the response size cap', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    await expect(
      guard.fetch(`http://public.test:${edge.port}/big`, {}, { maxResponseBytes: 1024 }),
    ).rejects.toBeInstanceOf(OutboundResponseTooLargeError);
  });

  it('enforces the deadline', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    await expect(guard.fetch(`http://public.test:${edge.port}/slow`, {}, { timeoutMs: 200 })).rejects.toThrow();
  });

  it('connects directly and ignores proxy environment variables', async () => {
    // A proxy would connect on the guard's behalf to an address it never saw.
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9');
    vi.stubEnv('http_proxy', 'http://127.0.0.1:9');
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    try {
      const { guard } = guardWith({ 'public.test': pub });
      const response = await guard.fetch(`http://public.test:${edge.port}/data`);
      expect(response.status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reaches a literally named localhost by default, without DNS', async () => {
    const { guard, resolve } = guardWith({});
    const response = await guard.fetch(`http://localhost:${internal.port}/`);
    expect(response.status).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
    expect((await guard.fetch(`http://127.0.0.1:${internal.port}/`)).status).toBe(200);
  });

  it('refuses explicit loopback when the call site turns it off, unless private is opted in', async () => {
    const { guard } = guardWith({});
    await expect(
      guard.fetch(`http://localhost:${internal.port}/`, {}, { allowExplicitLoopback: false }),
    ).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    const response = await guard.fetch(`http://localhost:${internal.port}/`, {}, {
      allowExplicitLoopback: false,
      allowPrivateNetwork: true,
    });
    expect(response.status).toBe(200);
  });

  it('refuses a name that resolves to loopback (only the literal host counts)', async () => {
    const { guard } = guardWith({ 'localtest.test': [{ address: '127.0.0.1', family: 4 }] });
    internalHits = 0;
    await expect(guard.fetch(`http://localtest.test:${internal.port}/`)).rejects.toThrow(/resolves to 127\.0\.0\.1/);
    expect(internalHits).toBe(0);
  });

  it('follows a loopback-to-loopback redirect', async () => {
    const { guard } = guardWith({});
    internalHits = 0;
    const target = encodeURIComponent(`http://localhost:${internal.port}/next`);
    const response = await guard.fetch(`http://127.0.0.1:${edge.port}/redirect?to=${target}`);
    expect(response.status).toBe(200);
    expect(internalHits).toBe(1);
  });

  it('refuses loopback after a hop through a public host (loopback, public, loopback)', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    internalHits = 0;
    const back = encodeURIComponent(`http://127.0.0.1:${internal.port}/`);
    const viaPublic = encodeURIComponent(`http://public.test:${edge.port}/redirect?to=${back}`);
    await expect(guard.fetch(`http://127.0.0.1:${edge.port}/redirect?to=${viaPublic}`)).rejects.toThrow(
      /Blocked redirect to 127\.0\.0\.1/,
    );
    expect(internalHits).toBe(0);
  });

  it.each(['localhost', '[::1]'])('refuses a redirect from a public host into %s', async (host) => {
    const { guard } = guardWith({ 'public.test': pub });
    internalHits = 0;
    const target = encodeURIComponent(`http://${host}:${internal.port}/`);
    await expect(guard.fetch(`http://public.test:${edge.port}/redirect?to=${target}`)).rejects.toThrow(/Blocked redirect/);
    expect(internalHits).toBe(0);
  });

  it.each(['0.0.0.0', '[::]'])('still refuses %s by default', async (host) => {
    const { guard } = guardWith({});
    await expect(guard.fetch(`http://${host}:${internal.port}/`)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
  });
});
