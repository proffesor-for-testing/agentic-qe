/**
 * #1781 (GHSA-q33v-689r-jq7c follow-up): the quality daemon's webhook goes
 * through the shared outbound URL guard. Loopback and private receivers need
 * AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1 (named localhost included, since the URL
 * is operator configuration, not a test target); link-local and metadata
 * receivers are always refused; every redirect hop is checked again.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NotificationService } from '../../../src/workers/quality-daemon/notification-service';
import { createOutboundGuard, type ResolvedAddress } from '../../../src/shared/security/outbound-url-guard';

const PUBLIC_IP = '93.184.216.34';
const PRIVATE_IP = '10.1.2.3';
const DNS: Record<string, ResolvedAddress[]> = {
  'hooks.public.test': [{ address: PUBLIC_IP, family: 4 }],
  'hooks.internal.test': [{ address: PRIVATE_IP, family: 4 }],
  'rebind.test': [{ address: '127.0.0.1', family: 4 }],
  'meta.test': [{ address: '169.254.169.254', family: 4 }],
};
const seamedGuard = createOutboundGuard({
  resolve: async (host) => {
    if (!DNS[host]) throw new Error(`ENOTFOUND ${host}`);
    return DNS[host];
  },
  connectAddress: (address) => (address === PUBLIC_IP || address === PRIVATE_IP ? '127.0.0.1' : address),
});

let receiver: Server;
let edge: Server;
let receiverPort = 0;
let edgePort = 0;
let delivered: Array<{ method: string; body: string }> = [];

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      delivered.push({ method: req.method ?? '', body });
      res.end('ok');
    });
  });
  edge = createServer((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    res.writeHead(307, to ? { location: to } : {});
    res.end();
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  receiverPort = (receiver.address() as AddressInfo).port;
  edgePort = (edge.address() as AddressInfo).port;
});

afterAll(async () => {
  receiver.closeAllConnections();
  edge.closeAllConnections();
  await new Promise((r) => receiver.close(r));
  await new Promise((r) => edge.close(r));
});

let dir: string;
beforeEach(() => {
  vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '');
  delivered = [];
  dir = mkdtempSync(join(tmpdir(), 'aqe-1781-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function notify(webhookUrl: string, guard: typeof seamedGuard | undefined = seamedGuard) {
  const service = new NotificationService({ notificationsDir: dir, webhookUrl, ...(guard ? { outboundGuard: guard } : {}) });
  service.initialize();
  const sent = await service.send({ type: 'gate_failure', title: 'Gate failed', message: 'score 40', severity: 'high' });
  // File delivery is independent of the webhook and always happens.
  expect(service.list({ limit: 10 }).map((n) => n.id)).toContain(sent.id);
  return sent;
}

const redirectToLoopback = () =>
  `http://hooks.public.test:${edgePort}/?to=${encodeURIComponent(`http://127.0.0.1:${receiverPort}/hook`)}`;

describe('quality daemon webhook outbound policy (#1781)', () => {
  it('refuses localhost, loopback and private receivers without the opt-in', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const url of [
      `http://localhost:${receiverPort}/hook`,
      `http://127.0.0.1:${receiverPort}/hook`,
      `http://rebind.test:${receiverPort}/hook`,
      `http://hooks.internal.test:${receiverPort}/hook`,
    ]) {
      await notify(url);
    }
    expect(delivered).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(String(warn.mock.calls[0][0])).toContain('AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1');
  });

  it('refuses metadata and link-local receivers even with the opt-in', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://meta.test/', 'http://[fe80::1]/']) {
      await notify(url);
    }
    expect(delivered).toEqual([]);
  });

  it('refuses a public receiver that redirects to loopback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await notify(redirectToLoopback());
    expect(delivered).toEqual([]);
  });

  it('delivers to a public receiver', async () => {
    const sent = await notify(`http://hooks.public.test:${receiverPort}/hook`);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].method).toBe('POST');
    expect(JSON.parse(delivered[0].body)).toMatchObject({ id: sent.id, type: 'gate_failure' });
  });

  it('delivers to a private receiver once the operator opts in', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    await notify(`http://hooks.internal.test:${receiverPort}/hook`);
    await notify(`http://localhost:${receiverPort}/hook`);
    expect(delivered.map((d) => d.method)).toEqual(['POST', 'POST']);
  });

  it('uses the shared guard by default (no seam): localhost refused, delivered with the opt-in', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await notify(`http://localhost:${receiverPort}/hook`, undefined);
    expect(delivered).toEqual([]);
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    await notify(`http://localhost:${receiverPort}/hook`, undefined);
    expect(delivered).toHaveLength(1);
  });

  it('does not print the webhook path or query, which can carry a token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await notify('http://169.254.169.254/hook/SECRET-TOKEN?key=SECRET-KEY');
    const printed = warn.mock.calls.flat().join(' ');
    expect(printed).toContain('http://169.254.169.254');
    expect(printed).not.toContain('SECRET');
  });
});
