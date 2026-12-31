/**
 * SSRF Guard for Hook URLs
 *
 * Blocks hooks from hitting private/internal IP ranges.
 * Validates both direct IP addresses and DNS-resolved addresses
 * to prevent DNS rebinding attacks.
 *
 * @module hooks/security/ssrf-guard
 * @see IMP-07 Hook Security Hardening
 */

import { isIP } from 'net';
import { lookup } from 'dns/promises';
import { isNonPublicAddress } from '../../shared/security/outbound-ip-policy.js';
import { normaliseHostname } from '../../shared/security/outbound-url-guard.js';

export interface SsrfValidationResult {
  safe: boolean;
  reason?: string;
}

/**
 * Check if an IP address is in a private/reserved/non-public range.
 * Uses the shared outbound IP policy (IPv4-mapped/NAT64/6to4 IPv6 included).
 * Non-IP input returns false.
 */
export function isPrivateIp(ip: string): boolean {
  return isNonPublicAddress(ip);
}

/**
 * Validate a hook URL for SSRF safety.
 * Blocks non-public IPs as literals, `localhost` names and any DNS record that
 * resolves to a non-public address (all records are checked; none = blocked).
 * Disabled via AQE_HOOKS_SSRF_DISABLED=true (dev mode only).
 */
export async function validateHookUrl(url: string): Promise<SsrfValidationResult> {
  if (process.env.AQE_HOOKS_SSRF_DISABLED === 'true') {
    return { safe: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { safe: false, reason: `Invalid URL: ${url}` };
  }

  // URL.hostname wraps IPv6 as "[::1]" and keeps a trailing dot; normalise.
  const hostname = normaliseHostname(parsed.hostname);
  if (!hostname) {
    return { safe: false, reason: `Invalid URL: ${url}` };
  }

  // Direct IP check
  if (isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      return { safe: false, reason: `Private IP blocked: ${hostname}` };
    }
    return { safe: true };
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { safe: false, reason: `Private host blocked: ${hostname}` };
  }

  // DNS resolution check: every record must be public.
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    if (records.length === 0) {
      return { safe: false, reason: `DNS returned no addresses for ${hostname}` };
    }
    const blocked = records.find((record) => isPrivateIp(record.address));
    if (blocked) {
      return { safe: false, reason: `DNS resolves to private IP: ${blocked.address}` };
    }
  } catch (err) {
    return { safe: false, reason: `DNS lookup failed for ${hostname}: ${(err as Error).message}` };
  }

  return { safe: true };
}
