/**
 * Outbound URL guard
 *
 * One guard for every outbound HTTP request whose URL a caller, an agent or a
 * contract controls. It:
 *
 * - allows only http: and https:;
 * - normalises the host (brackets, trailing dots, case) and treats
 *   `localhost` and `*.localhost` as loopback;
 * - resolves ALL DNS records and fails closed if none resolve or any one is
 *   blocked (see outbound-ip-policy for the tiers);
 * - pins the connection to the addresses it validated: the check runs inside
 *   the socket's own DNS lookup, so a name cannot pass validation and then
 *   resolve somewhere else for the connection (DNS rebinding);
 * - follows redirects manually, re-validating every hop, up to a hop cap;
 * - bounds the request with a deadline and the response body with a size cap.
 *
 * Loopback is refused by default. A call site may pass
 * `allowExplicitLoopback: true` (contract provider verification reads do) to
 * admit loopback that the caller's URL names literally: host `localhost` /
 * `*.localhost` (127.0.0.1 and ::1, no DNS), a 127.0.0.0/8 literal, `[::1]`
 * or an IPv4-mapped 127.x literal. It applies to GET, HEAD and OPTIONS only,
 * unless the call site also passes `explicitLoopbackMethods: 'any'` (load and
 * chaos targets, whose job is to send the configured request to the app under
 * test). Even then a redirect into loopback
 * from a non-loopback hop, and a DNS name that resolves to loopback, are
 * refused; a loopback-to-loopback redirect is fine.
 *
 * Other private networks (RFC 1918, CGNAT, ULA, ...) and loopback reached any
 * other way are blocked unless the call site passes `allowPrivateNetwork:
 * true`. Link-local and metadata addresses stay blocked even then.
 *
 * Requests go through node:http / node:https rather than global fetch because
 * global fetch cannot be given a custom connect-time lookup without an extra
 * dependency. Proxy environment variables are not used (a proxy would
 * connect to an address the guard never checked).
 *
 * @module shared/security/outbound-url-guard
 */

import * as http from 'node:http';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { lookup as dnsLookup } from 'dns/promises';
import { classifyAddress, isLoopbackAddress, isTierAllowed, type AddressTier } from './outbound-ip-policy.js';
import { LoggerFactory } from '../../logging/index.js';

const logger = LoggerFactory.create('outbound-url-guard');

export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface OutboundGuardOptions {
  /** Allow loopback / private / ULA / CGNAT targets however reached. Default false. */
  allowPrivateNetwork?: boolean;
  /**
   * Allow loopback when the caller's URL names it literally (localhost,
   * 127.0.0.0/8, [::1]), for GET / HEAD / OPTIONS only. Redirects into
   * loopback from another host and DNS answers pointing at loopback are still
   * refused. Default false.
   */
  allowExplicitLoopback?: boolean;
  /**
   * Which methods explicit loopback admits: `'read'` (GET / HEAD / OPTIONS,
   * the default) or `'any'`. Only for call sites whose purpose is to send a
   * caller-named request to a local app (load and chaos targets).
   */
  explicitLoopbackMethods?: 'read' | 'any';
  /** Deadline for check()'s DNS resolution. Default DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** Methods that may use explicit loopback: reads without side effects. */
const LOOPBACK_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface GuardedFetchOptions extends OutboundGuardOptions {
  /** Redirect hops to follow (each re-validated). 0 returns the 3xx as is. */
  maxRedirects?: number;
  /** Deadline for the whole exchange, redirects and body included. */
  timeoutMs?: number;
  /** Largest response body accepted, in bytes. */
  maxResponseBytes?: number;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/**
 * Seams for the guard. Production uses the defaults; tests replace `resolve`
 * to map a test host name, and `connectAddress` to reach a local listener
 * after the real policy has validated the (public) resolved address.
 */
export interface OutboundGuardDeps {
  resolve: (hostname: string) => Promise<ResolvedAddress[]>;
  connectAddress: (validatedAddress: string) => string;
}

export type OutboundCheckResult =
  | { ok: true; url: URL; host: string; addresses: string[] }
  | { ok: false; reason: string };

/** Raised when the guard refuses a destination. */
export class OutboundUrlBlockedError extends Error {
  readonly code = 'OUTBOUND_URL_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'OutboundUrlBlockedError';
  }
}

/** Raised when a response body exceeds the size cap. */
export class OutboundResponseTooLargeError extends Error {
  readonly code = 'OUTBOUND_RESPONSE_TOO_LARGE';
  constructor(limit: number) {
    super(`Response body exceeds ${limit} bytes`);
    this.name = 'OutboundResponseTooLargeError';
  }
}

const defaultDeps: OutboundGuardDeps = {
  resolve: async (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
  connectAddress: (address) => address,
};

/** Strip IPv6 brackets and trailing dots and lower-case a URL host name. */
export function normaliseHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
}

function isLocalhostName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

/** `localhost` names never go to DNS (RFC 6761): they mean these addresses. */
const LOCALHOST_ADDRESSES: ResolvedAddress[] = [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 },
];

const LOOPBACK_REDIRECT_REASON =
  'loopback is allowed only when the URL supplied by the caller names it, not through a redirect from another host';

function describeBlock(target: string, tier: AddressTier): string {
  return tier === 'forbidden'
    ? `Blocked destination ${target}: link-local, metadata, multicast or reserved address`
    : `Blocked destination ${target}: private or non-public network address`;
}

type SyncCheck =
  | { ok: true; url: URL; host: string; literal: boolean; loopback: boolean }
  | { ok: false; reason: string };

/**
 * Checks that need no DNS: URL shape, scheme, IP literals and localhost.
 * `loopbackOk` is true only while every URL so far named loopback itself.
 * `loopback` in the result says whether this URL named loopback.
 */
function checkSync(input: string | URL, allowPrivate: boolean, loopbackOk: boolean, redirected: boolean): SyncCheck {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    return { ok: false, reason: `Invalid URL: ${String(input)}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `Invalid protocol: ${url.protocol}. Only http and https are allowed.` };
  }
  const host = normaliseHostname(url.hostname);
  if (!host) return { ok: false, reason: `URL has no host: ${url.href}` };
  if (isIP(host)) {
    const tier = classifyAddress(host);
    const loopback = isLoopbackAddress(host);
    if (isTierAllowed(tier, allowPrivate) || (loopback && loopbackOk)) {
      return { ok: true, url, host, literal: true, loopback };
    }
    if (loopback && redirected) return { ok: false, reason: `Blocked redirect to ${host}: ${LOOPBACK_REDIRECT_REASON}` };
    return { ok: false, reason: describeBlock(host, tier) };
  }
  if (isLocalhostName(host)) {
    if (allowPrivate || loopbackOk) return { ok: true, url, host, literal: false, loopback: true };
    if (redirected) return { ok: false, reason: `Blocked redirect to ${host}: ${LOOPBACK_REDIRECT_REASON}` };
    return { ok: false, reason: describeBlock(host, 'private') };
  }
  return { ok: true, url, host, literal: false, loopback: false };
}

function checkResolved(host: string, records: ResolvedAddress[], allowPrivate: boolean): string | null {
  if (records.length === 0) return `DNS returned no addresses for ${host}`;
  for (const record of records) {
    const tier = classifyAddress(record.address);
    if (!isTierAllowed(tier, allowPrivate)) {
      // The caller sees the decision, not the internal address: printing it
      // would let a caller map internal host names.
      logger.debug(`Outbound destination ${host} refused: resolves to ${record.address} (${tier})`);
      return `${describeBlock(host, tier)} (resolves to a non-public address)`;
    }
  }
  return null;
}

function headersToRecord(headers: RequestInit['headers']): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers ?? {}).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function bodyToBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  throw new TypeError('guardedFetch supports string, Uint8Array and ArrayBuffer bodies only');
}

interface RawReply {
  status: number;
  statusText: string;
  rawHeaders: string[];
  body: Buffer;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

export interface OutboundGuard {
  /** Validate a URL now (scheme, host, all DNS records). */
  check(url: string | URL, options?: OutboundGuardOptions): Promise<OutboundCheckResult>;
  /** fetch()-compatible request that validates at connect time and per redirect. */
  fetch(url: string | URL, init?: RequestInit, options?: GuardedFetchOptions): Promise<Response>;
}

export function createOutboundGuard(overrides: Partial<OutboundGuardDeps> = {}): OutboundGuard {
  const deps: OutboundGuardDeps = { ...defaultDeps, ...overrides };

  async function check(url: string | URL, options: OutboundGuardOptions = {}): Promise<OutboundCheckResult> {
    const allowPrivate = options.allowPrivateNetwork === true;
    const sync = checkSync(url, allowPrivate, options.allowExplicitLoopback === true, false);
    if (!sync.ok) return sync;
    if (sync.literal) return { ok: true, url: sync.url, host: sync.host, addresses: [sync.host] };
    if (isLocalhostName(sync.host)) {
      return { ok: true, url: sync.url, host: sync.host, addresses: LOCALHOST_ADDRESSES.map((r) => r.address) };
    }
    let records: ResolvedAddress[];
    try {
      records = await withDeadline(deps.resolve(sync.host), options.timeoutMs ?? DEFAULT_TIMEOUT_MS, sync.host);
    } catch (error) {
      return { ok: false, reason: `DNS lookup failed for ${sync.host}: ${(error as Error).message}` };
    }
    const problem = checkResolved(sync.host, records, allowPrivate);
    if (problem) return { ok: false, reason: problem };
    return { ok: true, url: sync.url, host: sync.host, addresses: records.map((r) => r.address) };
  }

  /** Connect-time lookup: validates every record and hands back only those. */
  function pinnedLookup(allowPrivate: boolean): LookupFunction {
    return ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
      const host = normaliseHostname(hostname);
      // A localhost name only gets here after checkSync admitted it (explicit
      // loopback or the private opt-in); it maps to fixed loopback addresses.
      const localhost = isLocalhostName(host);
      const answer = localhost ? Promise.resolve(LOCALHOST_ADDRESSES) : deps.resolve(host);
      answer.then(
        (records) => {
          const problem = localhost ? null : checkResolved(host, records, allowPrivate);
          if (problem) return callback(new OutboundUrlBlockedError(problem));
          const pinned = records.map((r) => ({ address: deps.connectAddress(r.address), family: r.family }));
          if (options?.all) return callback(null, pinned);
          return callback(null, pinned[0].address, pinned[0].family);
        },
        (error: Error) => callback(error),
      );
    }) as unknown as LookupFunction;
  }

  function requestOnce(
    url: URL,
    host: string,
    method: string,
    headers: Record<string, string>,
    body: Buffer | undefined,
    allowPrivate: boolean,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<RawReply> {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request({
        protocol: url.protocol,
        hostname: host,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
        lookup: pinnedLookup(allowPrivate),
        ...(url.protocol === 'https:' && !isIP(host) ? { servername: host } : {}),
      });
      let settled = false;
      const settle = (error: Error | null, value?: RawReply) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (error) {
          req.destroy(error);
          reject(error);
        } else {
          resolve(value as RawReply);
        }
      };
      const onAbort = () => settle(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });

      req.on('error', (error) => settle(error));
      req.on('response', (res) => {
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          return settle(new OutboundResponseTooLargeError(maxBytes));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) return settle(new OutboundResponseTooLargeError(maxBytes));
          chunks.push(chunk);
        });
        res.on('error', (error) => settle(error));
        res.on('aborted', () => settle(new Error('Response aborted by peer')));
        res.on('end', () => settle(null, {
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks),
        }));
      });
      req.end(body);
    });
  }

  async function guardedFetch(
    input: string | URL,
    init: RequestInit = {},
    options: GuardedFetchOptions = {},
  ): Promise<Response> {
    const allowPrivate = options.allowPrivateNetwork === true;
    const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
    const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;

    let method = (init.method ?? 'GET').toUpperCase();
    let headers = headersToRecord(init.headers);
    let body = bodyToBuffer(init.body);
    let current: string | URL = input;
    // Explicit loopback: opt-in per call site, reads only unless the call site
    // asks for any method, and it holds only while every hop so far named
    // loopback. An initial POST never gets it under the default 'read'.
    let loopbackOk = options.allowExplicitLoopback === true
      && (options.explicitLoopbackMethods === 'any' || LOOPBACK_SAFE_METHODS.has(method));

    for (let hop = 0; ; hop++) {
      const sync = checkSync(current, allowPrivate, loopbackOk, hop > 0);
      if (!sync.ok) throw new OutboundUrlBlockedError(sync.reason);
      if (!sync.loopback) loopbackOk = false;
      const reply = await requestOnce(sync.url, sync.host, method, headers, body, allowPrivate, maxBytes, signal);
      const location = new Headers(pairs(reply.rawHeaders)).get('location');

      if (REDIRECT_STATUSES.has(reply.status) && location && maxRedirects > 0) {
        if (hop >= maxRedirects) throw new OutboundUrlBlockedError(`Too many redirects (limit ${maxRedirects})`);
        const next = new URL(location, sync.url);
        if (reply.status === 303 ? method !== 'HEAD' : (reply.status <= 302 && method === 'POST')) {
          method = 'GET';
          body = undefined;
          delete headers['content-type'];
          delete headers['content-length'];
        }
        if (next.origin !== sync.url.origin) {
          headers = Object.fromEntries(Object.entries(headers).filter(([key]) => !CREDENTIAL_HEADERS.includes(key)));
        }
        current = next;
        continue;
      }

      if (reply.status < 200 || reply.status > 599) {
        throw new Error(`Invalid HTTP status ${reply.status} from ${sync.url.origin}`);
      }
      const response = new Response(NULL_BODY_STATUSES.has(reply.status) ? null : new Uint8Array(reply.body), {
        status: reply.status,
        statusText: reply.statusText,
        headers: pairs(reply.rawHeaders),
      });
      Object.defineProperty(response, 'url', { value: sync.url.href });
      return response;
    }
  }

  return { check, fetch: guardedFetch };
}

function withDeadline<T>(work: Promise<T>, ms: number, host: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`DNS lookup timed out after ${ms}ms for ${host}`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function pairs(rawHeaders: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) out.push([rawHeaders[i], rawHeaders[i + 1]]);
  return out;
}

const defaultGuard = createOutboundGuard();

/** Validate a URL against the outbound policy, resolving all DNS records. */
export const checkOutboundUrl = defaultGuard.check;

/** fetch()-compatible request through the outbound policy. */
export const guardedFetch = defaultGuard.fetch;

/**
 * Operator opt-in for caller-supplied URLs on loopback and private networks
 * (contract provider verification, QCSD website extraction). It is an
 * environment variable on purpose: the caller that supplies the URL must not
 * be able to lift the restriction itself.
 */
export const ALLOW_PRIVATE_OUTBOUND_URLS_ENV = 'AQE_ALLOW_PRIVATE_OUTBOUND_URLS';

/** True when the operator set AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1 (or true). */
export function privateOutboundUrlsAllowed(): boolean {
  const env = process.env[ALLOW_PRIVATE_OUTBOUND_URLS_ENV];
  return env === '1' || env === 'true';
}
