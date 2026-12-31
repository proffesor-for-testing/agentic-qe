/**
 * HttpClient `outboundGuard` option (used by contract provider verification)
 * and the QCSD website fetch both refuse loopback and private destinations by
 * default. HttpClient admits explicit loopback only when the call site asks
 * for it and only for GET / HEAD / OPTIONS.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpClient } from '../../../../src/shared/http/http-client';
import { QCSDIdeationPlugin } from '../../../../src/domains/requirements-validation/qcsd-ideation-plugin';
import type { MemoryBackend } from '../../../../src/kernel/interfaces';

let server: Server;
let port = 0;
let hits = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.setHeader('content-type', 'text/html');
    res.end('<html><head><title>internal</title></head><body>internal page</body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

afterEach(() => {
  hits = 0;
  vi.unstubAllEnvs();
});

describe('HttpClient outboundGuard', () => {
  it('refuses a private URL without retrying', async () => {
    const result = await new HttpClient().get(`http://10.0.0.5:${port}/`, {
      retries: 2,
      retryDelay: 1,
      circuitBreaker: false,
      outboundGuard: {},
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe('OUTBOUND_URL_BLOCKED');
      expect(result.error.timing?.retryCount).toBe(0);
    }
  });

  it('refuses explicitly named loopback by default', async () => {
    const result = await new HttpClient().get(`http://127.0.0.1:${port}/`, {
      retries: 0,
      circuitBreaker: false,
      outboundGuard: {},
    });
    expect(result.success).toBe(false);
    expect(hits).toBe(0);
  });

  it('reaches explicitly named loopback for a GET when the call site allows it', async () => {
    const result = await new HttpClient().get(`http://127.0.0.1:${port}/`, {
      circuitBreaker: false,
      outboundGuard: { allowExplicitLoopback: true },
    });
    expect(result.success && result.value.status).toBe(200);
    expect(hits).toBe(1);
  });

  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'never sends a state-changing %s to explicit loopback, even when the call site allows loopback',
    async (method) => {
      const client = new HttpClient();
      const options = { retries: 0, circuitBreaker: false, outboundGuard: { allowExplicitLoopback: true } };
      const url = `http://127.0.0.1:${port}/admin/delete`;
      const result = method === 'delete'
        ? await client.delete(url, options)
        : await client[method](url, { confirm: true }, options);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe('OUTBOUND_URL_BLOCKED');
      expect(hits).toBe(0);
    },
  );

  it('reaches loopback with allowPrivateNetwork', async () => {
    const result = await new HttpClient().get(`http://127.0.0.1:${port}/`, {
      circuitBreaker: false,
      outboundGuard: { allowPrivateNetwork: true },
    });
    expect(result.success && result.value.status).toBe(200);
    expect(hits).toBe(1);
  });

  it('is unchanged without the option', async () => {
    const result = await new HttpClient().get(`http://127.0.0.1:${port}/`, { circuitBreaker: false });
    expect(result.success && result.value.status).toBe(200);
  });
});

describe('QCSD website fetch', () => {
  const plugin = () => new QCSDIdeationPlugin({} as MemoryBackend) as unknown as {
    fetchWebsiteContent(url: string): Promise<{ success: boolean; error?: Error; value?: string }>;
  };

  it('refuses a private website URL by default', async () => {
    const result = await plugin().fetchWebsiteContent('http://10.0.0.5/');
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/Blocked destination/);
  });

  it.each(['localhost', '127.0.0.1', '[::ffff:127.0.0.1]'])(
    'refuses a loopback website named directly (%s) without opt-in',
    async (host) => {
      const result = await plugin().fetchWebsiteContent(`http://${host}:${port}/`);
      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/Blocked destination/);
      expect(hits).toBe(0);
    },
  );

  it('refuses a metadata website even with the opt-in', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const result = await plugin().fetchWebsiteContent('http://169.254.169.254/latest/meta-data/');
    expect(result.success).toBe(false);
  });

  it('fetches a private website with AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const result = await plugin().fetchWebsiteContent(`http://127.0.0.1:${port}/`);
    expect(result.success).toBe(true);
    expect(result.value).toContain('internal page');
  });
});
