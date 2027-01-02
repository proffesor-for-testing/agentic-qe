/**
 * #1782 (GHSA-q33v-689r-jq7c follow-up): every DAST request goes through the
 * outbound URL guard. A loopback target named directly is scanned with no
 * opt-in; metadata addresses, DNS names resolving to private addresses and
 * public URLs that redirect to loopback are refused, with DAST_TARGET_BLOCKED.
 *
 * The real guard runs; only its DNS answer and the connect address of the
 * fake public host are seamed, so `public.test` reaches a local edge server.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const PUBLIC_IP = '93.184.216.34';
const DNS: Record<string, Array<{ address: string; family: number }>> = {
  'public.test': [{ address: PUBLIC_IP, family: 4 }],
  'internal.test': [{ address: '10.1.2.3', family: 4 }],
  'meta.test': [{ address: '169.254.169.254', family: 4 }],
};

vi.mock('../../../src/shared/security/outbound-url-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/security/outbound-url-guard')>();
  const guard = actual.createOutboundGuard({
    resolve: async (host) => {
      if (!DNS[host]) throw new Error(`ENOTFOUND ${host}`);
      return DNS[host];
    },
    // The fake public and private hosts are served by the local servers.
    connectAddress: (address) => (address === PUBLIC_IP || address === '10.1.2.3' ? '127.0.0.1' : address),
  });
  return { ...actual, guardedFetch: guard.fetch, checkOutboundUrl: guard.check };
});

import { DASTScanner } from '../../../src/domains/security-compliance/services/scanners/dast-scanner';
import { performDASTScan } from '../../../src/domains/security-compliance/services/security-auditor-dast';
import { createMemoryBackend } from '../../../src/kernel/memory-factory';
import type { MemoryBackend } from '../../../src/kernel/interfaces';
import type { SecurityScannerConfig } from '../../../src/domains/security-compliance/services/scanners/scanner-types';
import { registerSecurityHandlers } from '../../../src/coordination/handlers/security-handlers';
import type { InstanceTaskHandler, TaskHandlerContext } from '../../../src/coordination/handlers/handler-types';
import type { QueenTask } from '../../../src/coordination/queen-types';

const config: SecurityScannerConfig = {
  defaultRuleSets: ['owasp-top-10'], maxConcurrentScans: 4, timeout: 2000,
  enableFalsePositiveDetection: false, dastMaxDepth: 1, dastActiveScanning: false,
  enableLLMAnalysis: false, llmModelTier: 4,
};

let app: Server;
let edge: Server;
let appPort = 0;
let edgePort = 0;
let appHits = 0;

beforeAll(async () => {
  app = createServer((_req, res) => {
    appHits++;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>app</body></html>');
  });
  edge = createServer((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    res.writeHead(302, to ? { location: to } : {});
    res.end();
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  appPort = (app.address() as AddressInfo).port;
  edgePort = (edge.address() as AddressInfo).port;
});

afterAll(async () => {
  app.closeAllConnections();
  edge.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => edge.close(r));
});

let memory: MemoryBackend;
beforeEach(async () => {
  vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '');
  appHits = 0;
  ({ backend: memory } = await createMemoryBackend({ type: 'memory' }, true));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await memory.dispose();
});

const redirectToLoopback = () =>
  `http://public.test:${edgePort}/?to=${encodeURIComponent(`http://127.0.0.1:${appPort}/`)}`;

const blockedTargets = () => [
  ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
  ['IPv6 link-local', 'http://[fe80::1]/'],
  ['DNS name resolving to metadata', 'http://meta.test/'],
  ['DNS name resolving to a private address', `http://internal.test:${appPort}/`],
  ['private literal', 'http://10.1.2.3/'],
  ['public URL redirecting to loopback', redirectToLoopback()],
] as const;

describe('DASTScanner.scanUrl outbound policy (#1782)', () => {
  it('refuses each blocked target with DAST_TARGET_BLOCKED and sends it nothing', async () => {
    const scanner = new DASTScanner(config, memory);
    for (const [label, url] of blockedTargets()) {
      const result = await scanner.scanUrl(url);
      expect(result.success, label).toBe(false);
      if (!result.success) {
        expect(result.error, label).toMatchObject({ code: 'DAST_TARGET_BLOCKED' });
        expect(result.error.message, label).toContain('AQE_ALLOW_PRIVATE_OUTBOUND_URLS');
      }
    }
    expect(appHits).toBe(0);
  });

  it('scans a loopback target named directly, with no opt-in', async () => {
    const scanner = new DASTScanner(config, memory);
    for (const host of ['localhost', '127.0.0.1']) {
      const result = await scanner.scanUrl(`http://${host}:${appPort}/`);
      expect(result.success, host).toBe(true);
    }
    const authenticated = await scanner.scanAuthenticated(`http://localhost:${appPort}/`, { type: 'bearer', token: 'fixture' });
    expect(authenticated.success).toBe(true);
    expect(appHits).toBe(3);
  });

  it('scans a private-network target once the operator opts in; metadata stays refused', async () => {
    vi.stubEnv('AQE_ALLOW_PRIVATE_OUTBOUND_URLS', '1');
    const scanner = new DASTScanner(config, memory);
    expect((await scanner.scanUrl(`http://internal.test:${appPort}/`)).success).toBe(true);
    const meta = await scanner.scanUrl('http://169.254.169.254/');
    expect(!meta.success && meta.error).toMatchObject({ code: 'DAST_TARGET_BLOCKED' });
    expect(appHits).toBe(1);
  });
});

describe('security-audit DAST phase outbound policy (#1782)', () => {
  it('fails the phase for a blocked target and scans named localhost', async () => {
    for (const [label, url] of blockedTargets()) {
      const result = await performDASTScan(url);
      expect(result.status, label).toBe('failed');
      expect(result.error, label).toContain('DAST_TARGET_BLOCKED');
    }
    expect(appHits).toBe(0);
    const ok = await performDASTScan(`http://localhost:${appPort}/`);
    expect(ok.status).toBe('complete');
    expect(appHits).toBeGreaterThan(0);
  });
});

describe('security_scan_comprehensive handler path (#1782)', () => {
  async function dastEngine(targetUrl: string) {
    const scanner = new DASTScanner(config, memory);
    let handler: InstanceTaskHandler;
    registerSecurityHandlers({ memory, getSecurityScanner: () => scanner,
      registerHandler: (_type: string, h: InstanceTaskHandler) => { handler = h; },
    } as unknown as TaskHandlerContext);
    const result = await handler!({ payload: { target: '/owned-no-source-discovery', sast: false, dast: true, targetUrl } } as unknown as QueenTask);
    expect(result.success).toBe(true);
    const value = (result.success ? result.value : {}) as { evidence: { engines: Array<Record<string, unknown>> } };
    return value.evidence.engines.find((engine) => engine.id === 'dast');
  }

  it('reports a failed DAST engine for metadata and a redirect into loopback', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data/', redirectToLoopback()]) {
      expect(await dastEngine(url)).toMatchObject({
        status: 'failed', errors: [expect.stringContaining('DAST_TARGET_BLOCKED')],
      });
    }
    expect(appHits).toBe(0);
  });
});
