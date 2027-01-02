/**
 * #1782 (GHSA-q33v-689r-jq7c follow-up): chaos, load and performance probes
 * send their requests through the outbound URL guard. A loopback app named
 * directly is reached with no opt-in, with any method (load tests of write
 * endpoints, `/_chaos/*` fault and rollback POSTs); metadata addresses, DNS
 * names resolving to private addresses and public URLs that redirect to
 * loopback are refused. TCP probes follow the same policy.
 *
 * The real guard runs; only its DNS answer and the connect address of the
 * fake public / private hosts are seamed, so they reach the local servers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { Socket, createServer as createTcpServer, type Server as TcpServer, type AddressInfo } from 'node:net';

const PUBLIC_IP = '93.184.216.34';
const PRIVATE_IP = '10.1.2.3';
const DNS: Record<string, Array<{ address: string; family: number }>> = {
  'public.test': [{ address: PUBLIC_IP, family: 4 }],
  'internal.test': [{ address: PRIVATE_IP, family: 4 }],
  'meta.test': [{ address: '169.254.169.254', family: 4 }],
};

vi.mock('../../../src/shared/security/outbound-url-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/security/outbound-url-guard')>();
  const guard = actual.createOutboundGuard({
    resolve: async (host) => {
      if (!DNS[host]) throw new Error(`ENOTFOUND ${host}`);
      return DNS[host];
    },
    connectAddress: (address) => (address === PUBLIC_IP || address === PRIVATE_IP ? '127.0.0.1' : address),
  });
  return { ...actual, guardedFetch: guard.fetch, checkOutboundUrl: guard.check };
});

import { ChaosEngineerService } from '../../../src/domains/chaos-resilience/services/chaos-engineer';
import { LoadTesterService } from '../../../src/domains/chaos-resilience/services/load-tester';
import { PerformanceProfilerService } from '../../../src/domains/chaos-resilience/services/performance-profiler';
import { createMemoryBackend } from '../../../src/kernel/memory-factory';
import type { MemoryBackend } from '../../../src/kernel/interfaces';
import type { LoadTest, SteadyStateProbe } from '../../../src/domains/chaos-resilience/interfaces';

let app: Server;
let edge: Server;
let tcp: TcpServer;
let appPort = 0;
let edgePort = 0;
let tcpPort = 0;
let requests: string[] = [];
let tcpConnections = 0;

beforeAll(async () => {
  app = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"value":1}');
  });
  edge = createServer((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    res.writeHead(307, to ? { location: to } : {});
    res.end();
  });
  tcp = createTcpServer((socket) => {
    tcpConnections++;
    socket.destroy();
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
  appPort = (app.address() as AddressInfo).port;
  edgePort = (edge.address() as AddressInfo).port;
  tcpPort = (tcp.address() as AddressInfo).port;
});

afterAll(async () => {
  app.closeAllConnections();
  edge.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => edge.close(r));
  await new Promise((r) => tcp.close(r));
});

let memory: MemoryBackend;
beforeEach(async () => {
  vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '');
  requests = [];
  tcpConnections = 0;
  ({ backend: memory } = await createMemoryBackend({ type: 'memory' }, true));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await memory.dispose();
});

const redirectToLoopback = () =>
  `http://public.test:${edgePort}/?to=${encodeURIComponent(`http://127.0.0.1:${appPort}/health`)}`;

const blockedUrls = () => [
  'http://169.254.169.254/latest/meta-data/',
  'http://[fe80::1]/',
  'http://meta.test/',
  `http://internal.test:${appPort}/health`,
  redirectToLoopback(),
];

function httpProbe(target: string, type: SteadyStateProbe['type'] = 'http'): SteadyStateProbe {
  return { name: `probe ${target}`, type, target, expected: {}, timeout: 2000 };
}

describe('ChaosEngineerService probes and rollbacks (#1782)', () => {
  const service = () => new ChaosEngineerService({ memory });
  const steady = async (probe: SteadyStateProbe) => {
    const result = await service().verifySteadyState({ description: 'fixture', probes: [probe] });
    expect(result.success).toBe(true);
    return result.success && result.value;
  };

  it('refuses http and metric probes to metadata, private DNS answers and a redirect into loopback', async () => {
    for (const url of blockedUrls()) {
      expect(await steady(httpProbe(url)), url).toBe(false);
      expect(await steady(httpProbe(url, 'metric')), url).toBe(false);
    }
    expect(requests).toEqual([]);
  });

  it('reaches a loopback app named directly, with no opt-in', async () => {
    expect(await steady(httpProbe(`http://localhost:${appPort}/health`))).toBe(true);
    expect(await steady(httpProbe(`http://127.0.0.1:${appPort}/health`))).toBe(true);
    expect(requests).toEqual(['GET /health', 'GET /health']);
  });

  it('sends a rollback POST to a named loopback app but not to metadata', async () => {
    const chaos = service() as unknown as { executeRollbackAction(action: string, target?: string, timeout?: number): Promise<void> };
    await chaos.executeRollbackAction('restore', `http://localhost:${appPort}`, 2000);
    expect(requests).toEqual(['POST /_chaos/restore']);
    await expect(chaos.executeRollbackAction('http://169.254.169.254/latest/api/token', undefined, 2000))
      .rejects.toThrow(/HTTP rollback failed: Blocked destination 169\.254\.169\.254/);
    expect(requests).toHaveLength(1);
  });

  it('reaches a private-network target with the operator opt-in; metadata stays refused', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    expect(await steady(httpProbe(`http://internal.test:${appPort}/health`))).toBe(true);
    expect(await steady(httpProbe('http://169.254.169.254/'))).toBe(false);
    expect(requests).toEqual(['GET /health']);
  });

  it('applies the same policy to TCP probes and connects to the checked address', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect');
    expect(await steady(httpProbe('169.254.169.254:80', 'tcp'))).toBe(false);
    expect(await steady(httpProbe(`internal.test:${tcpPort}`, 'tcp'))).toBe(false);
    // Refused before any socket is opened, not after a failed connect.
    expect(connect).not.toHaveBeenCalled();
    expect(tcpConnections).toBe(0);
    expect(await steady(httpProbe(`localhost:${tcpPort}`, 'tcp'))).toBe(true);
    expect(await steady(httpProbe(`127.0.0.1:${tcpPort}`, 'tcp'))).toBe(true);
    await vi.waitFor(() => expect(tcpConnections).toBe(2));
  });
});

describe('the chaos-resilience HTTP clients refuse, rather than fail to reach, blocked targets (#1782)', () => {
  type WithClient = { httpClient: { get(url: string, options?: object): Promise<{ success: boolean; error?: { code: string } }> } };
  const clients = () => [
    ['ChaosEngineerService', new ChaosEngineerService({ memory })],
    ['LoadTesterService', new LoadTesterService(memory)],
    ['PerformanceProfilerService', new PerformanceProfilerService(memory)],
  ] as const;

  it('reports OUTBOUND_URL_BLOCKED for each blocked target and sends nothing', async () => {
    for (const [name, service] of clients()) {
      for (const url of blockedUrls()) {
        const result = await (service as unknown as WithClient).httpClient.get(url, { retries: 0, timeout: 2000 });
        expect(result.success, `${name} ${url}`).toBe(false);
        expect(result.error?.code, `${name} ${url}`).toBe('OUTBOUND_URL_BLOCKED');
      }
    }
    expect(requests).toEqual([]);
  });
});

describe('LoadTesterService targets (#1782)', () => {
  const loadTest = (url: string, method = 'POST'): LoadTest => ({
    id: `lt-${Math.random().toString(36).slice(2)}`,
    name: 'fixture',
    type: 'load',
    target: { url, method, body: { order: 1 } },
    profile: { virtualUsers: { start: 1, max: 1, pattern: 'constant' }, duration: 300 },
    scenarios: [],
    assertions: [],
  });
  const run = async (test: LoadTest) => {
    // The load tester stores a test under a namespace and reads it back without
    // one; a plain key/value store keeps this test about the outbound policy.
    const store = new Map<string, unknown>();
    const kv = {
      set: async (key: string, value: unknown) => { store.set(key, value); },
      get: async (key: string) => store.get(key),
    } as unknown as MemoryBackend;
    const service = new LoadTesterService(kv, { defaultTimeout: 2000 });
    expect((await service.createTest(test)).success).toBe(true);
    return service.runTest(test.id);
  };

  it('refuses a blocked target before sending any load', async () => {
    for (const url of blockedUrls().filter((candidate) => candidate !== redirectToLoopback())) {
      const result = await run(loadTest(url));
      expect(result.success, url).toBe(false);
      if (!result.success) expect(result.error.message, url).toMatch(/Load test target refused: Blocked/);
    }
    expect(requests).toEqual([]);
  });

  it('refuses every redirect from a public target into loopback', async () => {
    const result = await run(loadTest(redirectToLoopback(), 'GET'));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.summary.totalRequests).toBeGreaterThan(0);
      expect(result.value.summary.successfulRequests).toBe(0);
    }
    expect(requests).toEqual([]);
  });

  it.each(['POST', 'PUT', 'DELETE', 'GET'])('sends %s load to a loopback app named directly', async (method) => {
    const result = await run(loadTest(`http://localhost:${appPort}/orders`, method));
    expect(result.success).toBe(true);
    expect(requests.length).toBeGreaterThan(0);
    expect(new Set(requests)).toEqual(new Set([`${method} /orders`]));
  });
});

describe('PerformanceProfilerService chaos endpoints (#1782)', () => {
  type Profiler = {
    injectFault(service: string, faultType: string): Promise<void>;
    checkServiceIsActive(service: string): Promise<boolean>;
  };
  const profiler = () => new PerformanceProfilerService(memory) as unknown as Profiler;

  it('posts fault injection to a named loopback app and never to metadata', async () => {
    await profiler().injectFault(`http://localhost:${appPort}`, 'latency');
    expect(requests).toEqual(['POST /_chaos/inject']);
    await profiler().injectFault('http://169.254.169.254', 'latency');
    expect(requests).toHaveLength(1);
  });

  it('does not count a blocked service as active', async () => {
    for (const url of blockedUrls()) expect(await profiler().checkServiceIsActive(url), url).toBe(false);
    expect(await profiler().checkServiceIsActive(`http://127.0.0.1:${appPort}/`)).toBe(true);
    expect(requests).toEqual(['GET /']);
  });
});
