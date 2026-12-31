/**
 * The default A2A webhook HTTP client sends through the outbound URL guard:
 * a webhook URL registered by a remote client cannot target loopback (even
 * named as localhost: the remote party would be naming OUR loopback) or a
 * private network unless the operator sets allowPrivateNetwork.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createWebhookService,
  type WebhookService,
  type WebhookConfig,
  type WebhookPayload,
} from '../../../../../src/adapters/a2a/notifications/webhook-service.js';

let server: Server;
let port = 0;
let hits = 0;
let service: WebhookService | undefined;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

afterEach(() => {
  service?.destroy();
  service = undefined;
  hits = 0;
});

const config = (url: string): WebhookConfig => ({
  url,
  secret: 'test-secret',
  events: ['task.completed'],
  timeout: 5000,
  maxRetries: 0,
});

const payload: WebhookPayload = {
  event: 'task.completed',
  taskId: 'task-1',
  timestamp: new Date().toISOString(),
  data: { status: 'completed' },
};

describe('A2A webhook default client', () => {
  it.each([
    () => `http://127.0.0.1:${port}/hook`,
    () => `http://localhost:${port}/hook`,
    () => `http://localhost.:${port}/hook`,
    () => `http://[::ffff:7f00:1]:${port}/hook`,
    () => 'http://169.254.169.254/latest/meta-data',
  ])('refuses a loopback or private webhook URL, even one named explicitly (%#)', async (url) => {
    service = createWebhookService({ retryQueueConfig: { enableAutoProcessing: false } });
    const result = await service.deliver(config(url()), payload);
    expect(result.success).toBe(false);
    expect(hits).toBe(0);
  });

  it('delivers to a private webhook URL when the operator allows it', async () => {
    service = createWebhookService({ allowPrivateNetwork: true, retryQueueConfig: { enableAutoProcessing: false } });
    const result = await service.deliver(config(`http://127.0.0.1:${port}/hook`), payload);
    expect(result.success).toBe(true);
    expect(hits).toBe(1);
  });
});
