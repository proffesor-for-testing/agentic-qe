/**
 * Explicit loopback in the outbound URL guard. Off by default; a call site
 * may allow loopback that the caller's URL names literally, for GET / HEAD /
 * OPTIONS only. Redirects into loopback from a non-loopback hop and DNS
 * answers pointing at loopback are refused either way.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createOutboundGuard,
  OutboundUrlBlockedError,
  type ResolvedAddress,
} from '../../../../src/shared/security/outbound-url-guard';

const PUBLIC_IP = '93.184.216.34';
const pub = [{ address: PUBLIC_IP, family: 4 }];
const LB = { allowExplicitLoopback: true } as const;

function guardWith(table: Record<string, ResolvedAddress[]>) {
  const resolve = vi.fn(async (host: string) => {
    if (!table[host]) throw new Error(`ENOTFOUND ${host}`);
    return table[host];
  });
  const guard = createOutboundGuard({
    resolve,
    connectAddress: (address) => (address === PUBLIC_IP ? '127.0.0.1' : address),
  });
  return { guard, resolve };
}

let internal: Server;
let edge: Server;
let ip = 0;
let ep = 0;
let hits = 0;
let lastMethod = '';

beforeAll(async () => {
  internal = createServer((req, res) => {
    hits++;
    lastMethod = req.method ?? '';
    res.end('{}');
  });
  edge = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const to = url.searchParams.get('to');
    res.statusCode = Number(url.searchParams.get('status') ?? 302);
    if (to) res.setHeader('location', to);
    res.end();
  });
  await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  ip = (internal.address() as AddressInfo).port;
  ep = (edge.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => internal.close(r));
  await new Promise((r) => edge.close(r));
});

const redirect = (from: string, to: string, status = 302) =>
  `${from}/?status=${status}&to=${encodeURIComponent(to)}`;

describe('explicit loopback', () => {
  it('is refused by default, even when named literally', async () => {
    const { guard } = guardWith({});
    hits = 0;
    await expect(guard.fetch(`http://localhost:${ip}/`)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    await expect(guard.fetch(`http://127.0.0.1:${ip}/`)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(hits).toBe(0);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('reaches a literally named loopback for %s when allowed, without DNS', async (method) => {
    const { guard, resolve } = guardWith({});
    const response = await guard.fetch(`http://localhost:${ip}/`, { method }, LB);
    expect(response.status).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('is never granted to a state-changing %s', async (method) => {
    const { guard } = guardWith({});
    hits = 0;
    await expect(
      guard.fetch(`http://127.0.0.1:${ip}/admin/delete`, { method, body: '{}' }, LB),
    ).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(hits).toBe(0);
  });

  it('is not granted to a POST that a 303 turns into GET', async () => {
    const { guard } = guardWith({});
    hits = 0;
    await expect(
      guard.fetch(redirect(`http://127.0.0.1:${ep}`, `http://127.0.0.1:${ip}/`, 303), { method: 'POST', body: '{}' }, LB),
    ).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(hits).toBe(0);
  });

  it('a state-changing method reaches loopback only with the private opt-in', async () => {
    const { guard } = guardWith({});
    const response = await guard.fetch(`http://127.0.0.1:${ip}/`, { method: 'POST', body: '{}' }, { allowPrivateNetwork: true });
    expect(response.status).toBe(200);
    expect(lastMethod).toBe('POST');
  });

  it('refuses a name that resolves to loopback (only the literal host counts)', async () => {
    const { guard } = guardWith({ 'localtest.test': [{ address: '127.0.0.1', family: 4 }] });
    hits = 0;
    await expect(guard.fetch(`http://localtest.test:${ip}/`, {}, LB)).rejects.toThrow(/resolves to a non-public address/);
    expect(hits).toBe(0);
  });

  it('follows a loopback-to-loopback redirect', async () => {
    const { guard } = guardWith({});
    hits = 0;
    const response = await guard.fetch(redirect(`http://127.0.0.1:${ep}`, `http://localhost:${ip}/next`), {}, LB);
    expect(response.status).toBe(200);
    expect(hits).toBe(1);
  });

  it('refuses loopback after a hop through a public host (loopback, public, loopback)', async () => {
    const { guard } = guardWith({ 'public.test': pub });
    hits = 0;
    const viaPublic = redirect(`http://public.test:${ep}`, `http://127.0.0.1:${ip}/`);
    await expect(guard.fetch(redirect(`http://127.0.0.1:${ep}`, viaPublic), {}, LB)).rejects.toThrow(
      /Blocked redirect to 127\.0\.0\.1/,
    );
    expect(hits).toBe(0);
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])('refuses a redirect from a public host into %s', async (host) => {
    const { guard } = guardWith({ 'public.test': pub });
    hits = 0;
    await expect(guard.fetch(redirect(`http://public.test:${ep}`, `http://${host}:${ip}/`), {}, LB)).rejects.toThrow(
      /Blocked redirect/,
    );
    expect(hits).toBe(0);
  });

  it.each(['0.0.0.0', '[::]'])('still refuses %s', async (host) => {
    const { guard } = guardWith({});
    await expect(guard.fetch(`http://${host}:${ip}/`, {}, LB)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
  });
});
