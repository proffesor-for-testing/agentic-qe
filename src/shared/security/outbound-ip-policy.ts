/**
 * Outbound IP policy
 *
 * Classifies an IP address for outbound requests whose URL a caller, an agent
 * or a contract controls. Three tiers:
 *
 * - `public`:    globally routable; always allowed.
 * - `private`:   loopback, RFC 1918, CGNAT, ULA, unspecified, documentation,
 *                benchmarking and other non-global ranges. Blocked by default;
 *                allowed only when the call site opts in to private networks
 *                (for example a local provider at http://localhost:3000).
 * - `forbidden`: link-local (cloud instance metadata lives here), known
 *                metadata addresses outside link-local, multicast, reserved
 *                and broadcast. Blocked even with the private-network opt-in.
 *
 * IPv6 addresses that embed an IPv4 address (IPv4-mapped ::ffff:0:0/96,
 * IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, NAT64 64:ff9b::/96 and the
 * local-use 64:ff9b:1::/48, 6to4 2002::/16) take the tier of the embedded
 * IPv4 address (at least `private` for compatible, SIIT and local-use NAT64),
 * so a mapped loopback is treated as loopback, an embedded metadata address
 * is forbidden, and a DNS64-synthesised address of a public host stays public.
 *
 * @module shared/security/outbound-ip-policy
 */

import { BlockList, isIP, isIPv4 } from 'node:net';

export type AddressTier = 'public' | 'private' | 'forbidden';

function blockList(family: 'ipv4' | 'ipv6', subnets: Array<[string, number]>): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, family);
  return list;
}

const FORBIDDEN_V4 = blockList('ipv4', [
  ['169.254.0.0', 16],     // link-local, incl. 169.254.169.254 instance metadata
  ['100.100.100.200', 32], // instance metadata inside CGNAT (Alibaba Cloud)
  ['224.0.0.0', 4],        // multicast
  ['240.0.0.0', 4],        // reserved, incl. 255.255.255.255 broadcast
]);

const PRIVATE_V4 = blockList('ipv4', [
  ['0.0.0.0', 8],          // "this network"; 0.0.0.0 reaches loopback on Linux
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],      // CGNAT
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],       // IETF protocol assignments
  ['192.0.2.0', 24],       // TEST-NET-1
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],      // benchmarking
  ['198.51.100.0', 24],    // TEST-NET-2
  ['203.0.113.0', 24],     // TEST-NET-3
]);

const FORBIDDEN_V6 = blockList('ipv6', [
  ['fe80::', 10],          // link-local
  ['ff00::', 8],           // multicast
  ['fd00:ec2::254', 128],  // instance metadata inside ULA (AWS IPv6 IMDS)
]);

const PRIVATE_V6 = blockList('ipv6', [
  ['100::', 64],           // discard-only
  ['2001::', 32],          // Teredo (obfuscated embedded IPv4)
  ['2001:2::', 48],        // benchmarking
  ['2001:10::', 28],       // ORCHID
  ['2001:db8::', 32],      // documentation
  ['3fff::', 20],          // documentation (RFC 9637)
  ['fc00::', 7],           // unique local
  ['fec0::', 10],          // deprecated site-local
]);

const RANK: Record<AddressTier, number> = { public: 0, private: 1, forbidden: 2 };

function stricter(a: AddressTier, b: AddressTier): AddressTier {
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * Expand an IPv6 address (any textual form, optional zone id, optional
 * trailing dotted quad) into its eight 16-bit words. Returns null when the
 * text is not a valid IPv6 address.
 */
export function ipv6ToWords(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (isIP(text) !== 6) return null;

  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIPv4(tail)) return null;
    const octets = tail.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const words = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return words.length === 8 && words.every((word) => Number.isInteger(word)) ? words : null;
}

/** IPv4 at the RFC 6052 positions for prefix lengths 48, 56, 64 and 96. */
function rfc6052Candidates(words: number[]): string[] {
  const bytes = words.flatMap((word) => [word >> 8, word & 0xff]);
  const pick = (indexes: number[]) => indexes.map((i) => bytes[i]).join('.');
  return [pick([6, 7, 9, 10]), pick([7, 9, 10, 11]), pick([9, 10, 11, 12]), pick([12, 13, 14, 15])];
}

function wordsToIPv4(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

function classifyIPv4(address: string): AddressTier {
  if (FORBIDDEN_V4.check(address, 'ipv4')) return 'forbidden';
  if (PRIVATE_V4.check(address, 'ipv4')) return 'private';
  return 'public';
}

function classifyIPv6(words: number[]): AddressTier {
  const canonical = words.map((word) => word.toString(16)).join(':');
  if (FORBIDDEN_V6.check(canonical, 'ipv6')) return 'forbidden';

  const firstFiveZero = words.slice(0, 5).every((word) => word === 0);
  // IPv4-mapped ::ffff:a.b.c.d
  if (firstFiveZero && words[5] === 0xffff) return classifyIPv4(wordsToIPv4(words[6], words[7]));
  // IPv4-compatible ::a.b.c.d (deprecated), also covers :: and ::1
  if (firstFiveZero && words[5] === 0) {
    return stricter('private', classifyIPv4(wordsToIPv4(words[6], words[7])));
  }
  // SIIT IPv4-translated ::ffff:0:a.b.c.d (RFC 2765 / 6145)
  if (words.slice(0, 4).every((word) => word === 0) && words[4] === 0xffff && words[5] === 0) {
    return stricter('private', classifyIPv4(wordsToIPv4(words[6], words[7])));
  }
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215): the operator picks the prefix
  // length, so every RFC 6052 position is checked and the strictest wins.
  if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 1) {
    return rfc6052Candidates(words).reduce<AddressTier>((tier, v4) => stricter(tier, classifyIPv4(v4)), 'private');
  }
  // NAT64 well-known prefix 64:ff9b::/96 (DNS64 synthesises these)
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0)) {
    return classifyIPv4(wordsToIPv4(words[6], words[7]));
  }
  // 6to4 2002:AABB:CCDD::/48 embeds AA.BB.CC.DD
  if (words[0] === 0x2002) return classifyIPv4(wordsToIPv4(words[1], words[2]));

  if (PRIVATE_V6.check(canonical, 'ipv6')) return 'private';
  // Only 2000::/3 is global unicast; everything else is non-global.
  if ((words[0] & 0xe000) !== 0x2000) return 'private';
  return 'public';
}

/**
 * Classify an IP address. Input that is not an IP address is `forbidden`
 * (fail closed). Brackets around an IPv6 literal are accepted.
 */
export function classifyAddress(address: string): AddressTier {
  const bare = address.replace(/^\[|\]$/g, '');
  if (isIPv4(bare)) return classifyIPv4(bare);
  const words = ipv6ToWords(bare);
  return words ? classifyIPv6(words) : 'forbidden';
}

/**
 * True for loopback addresses: 127.0.0.0/8, ::1 and IPv4-mapped 127.0.0.0/8.
 * Not 0.0.0.0, ::, IPv4-compatible, NAT64 or 6to4 forms: those are not
 * loopback addresses even when the kernel or a gateway may route them there.
 */
export function isLoopbackAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  if (isIPv4(bare)) return bare.startsWith('127.');
  const words = ipv6ToWords(bare);
  if (!words) return false;
  const firstFiveZero = words.slice(0, 5).every((word) => word === 0);
  if (firstFiveZero && words[5] === 0 && words[6] === 0 && words[7] === 1) return true;
  return firstFiveZero && words[5] === 0xffff && words[6] >> 8 === 127;
}

/** Whether a tier may be contacted under the given opt-in. */
export function isTierAllowed(tier: AddressTier, allowPrivateNetwork: boolean): boolean {
  return tier === 'public' || (tier === 'private' && allowPrivateNetwork);
}

/** True when the address is an IP address that is not globally routable. */
export function isNonPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  if (isIP(bare.split('%')[0]) === 0) return false;
  return classifyAddress(bare) !== 'public';
}
