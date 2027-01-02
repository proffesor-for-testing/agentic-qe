/**
 * Outbound policy for test targets (#1782, GHSA-q33v-689r-jq7c follow-up)
 *
 * DAST scans and chaos / load / performance probes send requests to a target
 * the caller names. That target is usually a local or staging app, so the
 * policy (option B in #1782) is:
 *
 * - a loopback target named directly (`localhost`, `*.localhost`,
 *   127.0.0.0/8, `[::1]`, IPv4-mapped 127.x) works with no opt-in;
 * - other private ranges (RFC 1918, CGNAT, ULA, ...), and loopback reached
 *   through DNS or a redirect, need AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1;
 * - link-local and metadata addresses (169.254.0.0/16, fe80::/10, ...) are
 *   always refused;
 * - every redirect hop is checked again.
 *
 * Methods: DAST only reads (GET / OPTIONS), so it keeps the guard's default
 * of explicit loopback for reads only. Load and chaos targets exist to send
 * the configured request, POST / PUT / DELETE included, to the app under
 * test (load tests of a write endpoint, `/_chaos/*` fault and rollback
 * endpoints), so they get explicit loopback for any method.
 *
 * The opt-in is read on every request, so the operator's environment decides,
 * never the caller that supplies the URL.
 *
 * @module shared/security/outbound-target-policy
 */

import {
  checkOutboundUrl,
  privateOutboundUrlsAllowed,
  type GuardedFetchOptions,
  type OutboundGuardOptions,
} from './outbound-url-guard.js';

export type TargetGuardOptions = Omit<GuardedFetchOptions, 'timeoutMs'>;

/** Guard options for DAST requests (reads only). */
export function dastTargetGuardOptions(): TargetGuardOptions {
  return { allowPrivateNetwork: privateOutboundUrlsAllowed(), allowExplicitLoopback: true };
}

/** Guard options for chaos, load and performance targets (any method). */
export function loadTargetGuardOptions(): TargetGuardOptions {
  return {
    allowPrivateNetwork: privateOutboundUrlsAllowed(),
    allowExplicitLoopback: true,
    explicitLoopbackMethods: 'any',
  };
}

export type TcpTargetCheck =
  | { ok: true; host: string; port: number; address: string }
  | { ok: false; reason: string };

/**
 * Check a `host:port` TCP probe target under the load-target policy and
 * return the validated address to connect to, so the connection cannot be
 * re-resolved somewhere else. IPv6 literals use brackets (`[::1]:5432`).
 */
export async function checkTcpTarget(
  target: string,
  check: (url: string, options: OutboundGuardOptions) => ReturnType<typeof checkOutboundUrl> = checkOutboundUrl,
): Promise<TcpTargetCheck> {
  let url: URL;
  try {
    url = new URL(`tcp-probe://${target}`);
  } catch {
    return { ok: false, reason: `Invalid TCP target: ${target} (expected host:port)` };
  }
  const port = Number(url.port);
  const bareTarget = url.pathname === '' && url.search === '' && url.hash === '' && url.username === '' && url.password === '';
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535 || !bareTarget) {
    return { ok: false, reason: `Invalid TCP target: ${target} (expected host:port)` };
  }
  const result = await check(`http://${url.host}/`, loadTargetGuardOptions());
  if (!result.ok) return result;
  return { ok: true, host: result.host, port, address: result.addresses[0] };
}
