/**
 * Hardened outbound SSRF guard & connect-time IP-pinned HTTP/HTTPS client.
 *
 * Engine-free (imports only node:* built-ins) so both src/core/oidc/* and
 * src/relay-session/net-guard-v2.ts share one battle-tested implementation.
 * Validates raw URL authority BEFORE WHATWG URL normalization, classifies all
 * IPv4/IPv6/transition/embedded ranges using exact 32-bit / 128-bit math, and
 * connects raw TCP/TLS sockets directly to vetted IPs (bypassing ambient
 * HTTP_PROXY/HTTPS_PROXY env vars and defeating DNS rebinding).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Transform } from 'node:stream';
import { checkServerIdentity as tlsCheckServerIdentity, connect as tlsConnect, type TLSSocket } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export const NET_GUARD_V2_DEFAULT_TIMEOUT_MS = 10_000;
export const NET_GUARD_V2_DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const NET_GUARD_V2_MAX_HEADER_BYTES = 32 * 1024;
export const OIDC_DEFAULT_TIMEOUT_MS = 10_000;
export const OIDC_MAX_RESPONSE_BYTES = 256 * 1024;

export interface NetGuardV2Policy {
  allowedPrivateCidrs?: readonly string[];
  extraBlockedCidrs?: readonly string[];
  allowInsecureHttpForAllowedCidrs?: boolean;
  blockLocalInterfaceIps?: boolean;
  localInterfaceIps?: ReadonlySet<string>;
  /** Unconditionally deny loopback, metadata, multicast, unspecified, IETF protocol, and local host IPs before allowedPrivateCidrs (including IPv6-embedded IPv4). */
  strictAlwaysDeny?: boolean;
  /** Structurally reject any non-https:// scheme regardless of allowInsecureHttpForAllowedCidrs. */
  httpsOnly?: boolean;
  /** Allow non-metadata .local/.internal hostnames only when allowedPrivateCidrs is non-empty and every resolved IP matches the allowlist. */
  allowPrivateSuffixesWhenAllowlisted?: boolean;
}

export interface NetGuardV2LookupAddress {
  address: string;
  family: 4 | 6;
}

export type NetGuardV2LookupFn = (hostname: string) => Promise<readonly NetGuardV2LookupAddress[]>;

export interface ParsedOutboundUrl {
  rawUrl: string;
  protocol: 'https:' | 'http:';
  hostname: string;
  hostHeader: string;
  port: number;
  pathWithQuery: string;
  isIpLiteral: boolean;
  ipFamily: 0 | 4 | 6;
  requiresAllowlistedIp?: boolean;
}

export type IpClassificationResult =
  | { allowed: true; canonicalIp: string; family: 4 | 6; matchedAllowlist: boolean }
  | { allowed: false; canonicalIp: string; family: 4 | 6 | 0; reason: string };

export class NetGuardV2Error extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'NetGuardV2Error';
    this.code = code;
  }
}

export interface ParsedCidr4 { family: 4; network: number; mask: number; prefix: number; }
export interface ParsedCidr6 { family: 6; network: bigint; mask: bigint; prefix: number; }
export type ParsedCidr = ParsedCidr4 | ParsedCidr6;

const STRICT_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const IPV6_CHARS_RE = /^[0-9a-fA-F:.]+$/;
const HEX_WORD_RE = /^[0-9a-f]{1,4}$/;
const CTRL_OR_SPACE_RE = /[\x00-\x1f\x7f\s\\]/;
const SCHEME_AUTH_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(.*)$/;
const PORT_DIGITS_RE = /^\d{1,5}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const HEADER_CRLF_RE = /[\r\n\x00]/;
const HEX_SIZE_RE = /^[0-9a-fA-F]+$/;
const STATUS_LINE_RE = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/;
const DECIMAL_DIGITS_RE = /^\d+$/;

const ALWAYS_DENY_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata.azure.internal',
  'metadata.azure.com',
  'metadata.packet.net',
  'metadata.platformequinix.com',
]);

export function parseStrictIpv4ToUint32(input: string): number | null {
  if (!STRICT_IPV4_RE.test(input)) return null;
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

export function uint32ToIpv4(v: number): string {
  return ((v >>> 24) & 0xff) + '.' + ((v >>> 16) & 0xff) + '.' + ((v >>> 8) & 0xff) + '.' + (v & 0xff);
}

export function parseStrictIpv6ToWords(raw: string): readonly number[] | null {
  const s = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (!s || s.length > 45 || s.includes('%') || /\s/.test(s)) return null;
  if (!IPV6_CHARS_RE.test(s)) return null;

  let working = s.toLowerCase();
  let embeddedWords: [number, number] | null = null;
  const lastColon = working.lastIndexOf(':');
  if (working.includes('.')) {
    if (lastColon === -1) return null;
    const ipv4Tail = working.slice(lastColon + 1);
    const v4 = parseStrictIpv4ToUint32(ipv4Tail);
    if (v4 === null) return null;
    embeddedWords = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    working = working.slice(0, lastColon);
    if (working.endsWith(':')) {
      if (working.endsWith('::')) return null;
      working = working + ':';
    }
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!HEX_WORD_RE.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  const targetWords = embeddedWords ? 6 : 8;
  let words: number[];

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = targetWords - (left.length + right.length);
    if (missing < 1) return null;
    words = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSide(doubleColonParts[0]!);
    if (!all || all.length !== targetWords) return null;
    words = all;
  }

  if (embeddedWords) {
    words.push(embeddedWords[0], embeddedWords[1]);
  }
  return words.length === 8 ? words : null;
}

export function wordsToBigInt128(words: readonly number[]): bigint {
  let out = 0n;
  for (let i = 0; i < 8; i++) {
    out = (out << 16n) | BigInt(words[i]! & 0xffff);
  }
  return out;
}

export function wordsToCanonicalIpv6(words: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (words[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return words.map((w) => w.toString(16)).join(':');
  const left = words.slice(0, bestStart).map((w) => w.toString(16)).join(':');
  const right = words.slice(bestStart + bestLen).map((w) => w.toString(16)).join(':');
  return left + '::' + right;
}

export function canonicalizeStrictIp(raw: string): { ip: string; family: 4 | 6 } | null {
  const trimmed = raw.trim();
  const v4 = parseStrictIpv4ToUint32(trimmed);
  if (v4 !== null) return { ip: uint32ToIpv4(v4), family: 4 };
  const v6 = parseStrictIpv6ToWords(trimmed);
  if (v6 !== null) return { ip: wordsToCanonicalIpv6(v6), family: 6 };
  return null;
}

export function parseStrictCidr(raw: string): ParsedCidr | null {
  const s = raw.trim();
  const slash = s.indexOf('/');
  const addrPart = slash === -1 ? s : s.slice(0, slash);
  const prefixPart = slash === -1 ? null : s.slice(slash + 1);

  const v4 = parseStrictIpv4ToUint32(addrPart);
  if (v4 !== null) {
    if (prefixPart !== null && !/^\d{1,2}$/.test(prefixPart)) return null;
    const prefix = prefixPart === null ? 32 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return { family: 4, network: (v4 & mask) >>> 0, mask, prefix };
  }

  const v6 = parseStrictIpv6ToWords(addrPart);
  if (v6 !== null) {
    if (prefixPart !== null && !/^\d{1,3}$/.test(prefixPart)) return null;
    const prefix = prefixPart === null ? 128 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const allOnes = (1n << 128n) - 1n;
    const mask = prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes;
    return { family: 6, network: wordsToBigInt128(v6) & mask, mask, prefix };
  }
  return null;
}

export function collectLocalInterfaceIps(): Set<string> {
  const ips = new Set<string>();
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const bare = entry.address.trim().split('%')[0] ?? '';
      const canon = canonicalizeStrictIp(bare);
      if (canon) {
        ips.add(canon.ip);
        if (canon.family === 6) {
          const words = parseStrictIpv6ToWords(canon.ip);
          if (words) {
            for (const emb of extractEmbeddedIpv4Candidates(words)) ips.add(uint32ToIpv4(emb));
          }
        }
      }
    }
  }
  return ips;
}

function ip4MatchesCidr(ip4: number, c: ParsedCidr): boolean {
  return c.family === 4 && ((ip4 & c.mask) >>> 0) === c.network;
}

function ip6MatchesCidr(ip6: bigint, c: ParsedCidr): boolean {
  return c.family === 6 && (ip6 & c.mask) === c.network;
}

function mustCidr(raw: string): ParsedCidr {
  const c = parseStrictCidr(raw);
  if (!c) throw new Error('Invalid static CIDR: ' + raw);
  return c;
}

const ALWAYS_DENY_METADATA_CIDRS: readonly ParsedCidr[] = [
  mustCidr('169.254.0.0/16'),
  mustCidr('100.100.100.100/32'),
  mustCidr('fe80::/10'),
  mustCidr('fd00:ec2::254/128'),
];

const STRICT_ALWAYS_DENY_CIDRS: readonly ParsedCidr[] = [
  mustCidr('169.254.0.0/16'),
  mustCidr('100.100.100.100/32'),
  mustCidr('168.63.129.16/32'),
  mustCidr('127.0.0.0/8'),
  mustCidr('0.0.0.0/8'),
  mustCidr('192.0.0.0/24'),
  mustCidr('224.0.0.0/4'),
  mustCidr('240.0.0.0/4'),
  mustCidr('fe80::/10'),
  mustCidr('fd00:ec2::/32'),
  mustCidr('::1/128'),
  mustCidr('::/128'),
  mustCidr('ff00::/8'),
];

function extractEmbeddedIpv4Candidates(v6Words: readonly number[]): number[] {
  const out: number[] = [];
  const low32 = (((v6Words[6]! << 16) | v6Words[7]!) >>> 0);
  const isMapped = v6Words[0] === 0 && v6Words[1] === 0 && v6Words[2] === 0 && v6Words[3] === 0 && v6Words[4] === 0 && v6Words[5] === 0xffff;
  const isSiit = v6Words[0] === 0 && v6Words[1] === 0 && v6Words[2] === 0 && v6Words[3] === 0 && v6Words[4] === 0xffff && v6Words[5] === 0;
  const isV4Compat = v6Words[0] === 0 && v6Words[1] === 0 && v6Words[2] === 0 && v6Words[3] === 0 && v6Words[4] === 0 && v6Words[5] === 0 && low32 > 1;
  const isNat64Wk = v6Words[0] === 0x0064 && v6Words[1] === 0xff9b && v6Words[2] === 0 && v6Words[3] === 0 && v6Words[4] === 0 && v6Words[5] === 0;
  const isNat64Local = v6Words[0] === 0x0064 && v6Words[1] === 0xff9b && v6Words[2] === 0x0001;
  const isIsatap = (v6Words[4] === 0x0000 || v6Words[4] === 0x0200) && v6Words[5] === 0x5efe;
  const is6to4 = v6Words[0] === 0x2002;
  const isTeredo = v6Words[0] === 0x2001 && v6Words[1] === 0x0000;
  if (isMapped || isSiit || isV4Compat || isNat64Wk || isNat64Local || isIsatap) out.push(low32);
  if (is6to4) out.push((((v6Words[1]! << 16) | v6Words[2]!) >>> 0));
  if (isTeredo) out.push((low32 ^ 0xffffffff) >>> 0);
  return out;
}

function canonicalizeLocalIpSet(raw: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const item of raw) {
    const c = canonicalizeStrictIp(item);
    if (c) {
      out.add(c.ip);
      if (c.family === 6) {
        const words = parseStrictIpv6ToWords(c.ip);
        if (words) {
          for (const emb of extractEmbeddedIpv4Candidates(words)) out.add(uint32ToIpv4(emb));
        }
      }
    }
  }
  return out;
}

const BLOCKED_IPV4_RULES: ReadonlyArray<{ cidr: ParsedCidr4; reason: string }> = [
  { cidr: mustCidr('0.0.0.0/8') as ParsedCidr4, reason: 'ipv4_unspecified_network' },
  { cidr: mustCidr('10.0.0.0/8') as ParsedCidr4, reason: 'ipv4_rfc1918_private' },
  { cidr: mustCidr('100.64.0.0/10') as ParsedCidr4, reason: 'ipv4_cgnat_tailnet' },
  { cidr: mustCidr('127.0.0.0/8') as ParsedCidr4, reason: 'ipv4_loopback' },
  { cidr: mustCidr('169.254.0.0/16') as ParsedCidr4, reason: 'ipv4_link_local' },
  { cidr: mustCidr('172.16.0.0/12') as ParsedCidr4, reason: 'ipv4_rfc1918_private' },
  { cidr: mustCidr('192.0.0.0/24') as ParsedCidr4, reason: 'ipv4_ietf_protocol' },
  { cidr: mustCidr('192.0.2.0/24') as ParsedCidr4, reason: 'ipv4_documentation' },
  { cidr: mustCidr('192.88.99.0/24') as ParsedCidr4, reason: 'ipv4_6to4_anycast' },
  { cidr: mustCidr('192.168.0.0/16') as ParsedCidr4, reason: 'ipv4_rfc1918_private' },
  { cidr: mustCidr('198.18.0.0/15') as ParsedCidr4, reason: 'ipv4_benchmarking' },
  { cidr: mustCidr('198.51.100.0/24') as ParsedCidr4, reason: 'ipv4_documentation' },
  { cidr: mustCidr('203.0.113.0/24') as ParsedCidr4, reason: 'ipv4_documentation' },
  { cidr: mustCidr('224.0.0.0/4') as ParsedCidr4, reason: 'ipv4_multicast' },
  { cidr: mustCidr('240.0.0.0/4') as ParsedCidr4, reason: 'ipv4_reserved_or_broadcast' },
];

const BLOCKED_IPV6_RULES: ReadonlyArray<{ cidr: ParsedCidr6; reason: string }> = [
  { cidr: mustCidr('::/128') as ParsedCidr6, reason: 'ipv6_unspecified' },
  { cidr: mustCidr('::1/128') as ParsedCidr6, reason: 'ipv6_loopback' },
  { cidr: mustCidr('::/96') as ParsedCidr6, reason: 'ipv6_ipv4_compatible' },
  { cidr: mustCidr('::ffff:0:0/96') as ParsedCidr6, reason: 'ipv6_ipv4_mapped' },
  { cidr: mustCidr('::ffff:0:0:0/96') as ParsedCidr6, reason: 'ipv6_siit_translated' },
  { cidr: mustCidr('64:ff9b::/96') as ParsedCidr6, reason: 'ipv6_nat64_well_known' },
  { cidr: mustCidr('64:ff9b:1::/48') as ParsedCidr6, reason: 'ipv6_nat64_local' },
  { cidr: mustCidr('100::/64') as ParsedCidr6, reason: 'ipv6_discard_only' },
  { cidr: mustCidr('2001::/32') as ParsedCidr6, reason: 'ipv6_teredo' },
  { cidr: mustCidr('2001:2::/48') as ParsedCidr6, reason: 'ipv6_benchmarking' },
  { cidr: mustCidr('2001:10::/28') as ParsedCidr6, reason: 'ipv6_orchid' },
  { cidr: mustCidr('2001:20::/28') as ParsedCidr6, reason: 'ipv6_orchid_v2' },
  { cidr: mustCidr('2001:db8::/32') as ParsedCidr6, reason: 'ipv6_documentation' },
  { cidr: mustCidr('2002::/16') as ParsedCidr6, reason: 'ipv6_6to4' },
  { cidr: mustCidr('5f00::/16') as ParsedCidr6, reason: 'ipv6_srv6_reserved' },
  { cidr: mustCidr('fc00::/7') as ParsedCidr6, reason: 'ipv6_ula_private' },
  { cidr: mustCidr('fe80::/10') as ParsedCidr6, reason: 'ipv6_link_local' },
  { cidr: mustCidr('fec0::/10') as ParsedCidr6, reason: 'ipv6_site_local_deprecated' },
  { cidr: mustCidr('ff00::/8') as ParsedCidr6, reason: 'ipv6_multicast' },
];

function classifyIpv4BlockedReason(ip4: number): string | null {
  for (const rule of BLOCKED_IPV4_RULES) {
    if (ip4MatchesCidr(ip4, rule.cidr)) return rule.reason;
  }
  return null;
}

function parseCidrList(list: readonly string[] | undefined): ParsedCidr[] {
  if (!list || list.length === 0) return [];
  const out: ParsedCidr[] = [];
  for (const item of list) {
    const parsed = parseStrictCidr(item);
    if (!parsed) throw new NetGuardV2Error('invalid_cidr_policy', 'Invalid CIDR in net-guard policy: ' + item);
    out.push(parsed);
  }
  return out;
}

function snapshotPolicyLocalIps(policy: NetGuardV2Policy): NetGuardV2Policy {
  if (policy.blockLocalInterfaceIps === false && !policy.strictAlwaysDeny) return policy;
  const resolved = policy.localInterfaceIps
    ? canonicalizeLocalIpSet(policy.localInterfaceIps)
    : collectLocalInterfaceIps();
  return { ...policy, localInterfaceIps: resolved };
}

export function classifyOutboundIp(rawIp: string, policy: NetGuardV2Policy = {}): IpClassificationResult {
  const allowCidrs = parseCidrList(policy.allowedPrivateCidrs);
  const extraBlocked = parseCidrList(policy.extraBlockedCidrs);
  const strict = policy.strictAlwaysDeny === true;
  const alwaysDenyCidrs = strict ? STRICT_ALWAYS_DENY_CIDRS : ALWAYS_DENY_METADATA_CIDRS;
  const localIps =
    !strict && policy.blockLocalInterfaceIps === false
      ? null
      : policy.localInterfaceIps
        ? canonicalizeLocalIpSet(policy.localInterfaceIps)
        : collectLocalInterfaceIps();

  const trimmed = rawIp.trim();
  const v4 = parseStrictIpv4ToUint32(trimmed);
  if (v4 !== null) {
    const canonicalIp = uint32ToIpv4(v4);
    for (const denied of alwaysDenyCidrs) {
      if (ip4MatchesCidr(v4, denied)) {
        return { allowed: false, canonicalIp, family: 4, reason: strict ? 'always_denied_strict_range' : 'always_denied_metadata_or_link_local' };
      }
    }
    if (strict && localIps && localIps.has(canonicalIp)) {
      return { allowed: false, canonicalIp, family: 4, reason: 'local_interface_ip' };
    }
    for (const extra of extraBlocked) {
      if (ip4MatchesCidr(v4, extra)) return { allowed: false, canonicalIp, family: 4, reason: 'extra_blocked_cidr' };
    }
    if (allowCidrs.some((c) => ip4MatchesCidr(v4, c))) {
      return { allowed: true, canonicalIp, family: 4, matchedAllowlist: true };
    }
    if (localIps && localIps.has(canonicalIp)) {
      return { allowed: false, canonicalIp, family: 4, reason: 'local_interface_ip' };
    }
    const reason = classifyIpv4BlockedReason(v4);
    if (reason) return { allowed: false, canonicalIp, family: 4, reason };
    return { allowed: true, canonicalIp, family: 4, matchedAllowlist: false };
  }

  const v6Words = parseStrictIpv6ToWords(trimmed);
  if (v6Words !== null) {
    const canonicalIp = wordsToCanonicalIpv6(v6Words);
    const v6Big = wordsToBigInt128(v6Words);
    const low32 = (((v6Words[6]! << 16) | v6Words[7]!) >>> 0);
    const isIsatap = (v6Words[4] === 0x0000 || v6Words[4] === 0x0200) && v6Words[5] === 0x5efe;
    const embeddedV4s = extractEmbeddedIpv4Candidates(v6Words);
    for (const embV4 of embeddedV4s) {
      for (const denied of alwaysDenyCidrs) {
        if (ip4MatchesCidr(embV4, denied)) {
          return { allowed: false, canonicalIp, family: 6, reason: strict ? 'always_denied_embedded_strict' : 'always_denied_embedded_metadata' };
        }
      }
      if (strict && localIps && localIps.has(uint32ToIpv4(embV4))) {
        return { allowed: false, canonicalIp, family: 6, reason: 'local_interface_ip' };
      }
    }
    for (const denied of alwaysDenyCidrs) {
      if (ip6MatchesCidr(v6Big, denied)) {
        return { allowed: false, canonicalIp, family: 6, reason: strict ? 'always_denied_strict_range' : 'always_denied_metadata_or_link_local' };
      }
    }
    if (strict && localIps && localIps.has(canonicalIp)) {
      return { allowed: false, canonicalIp, family: 6, reason: 'local_interface_ip' };
    }
    for (const extra of extraBlocked) {
      if (ip6MatchesCidr(v6Big, extra)) return { allowed: false, canonicalIp, family: 6, reason: 'extra_blocked_cidr' };
      for (const embV4 of embeddedV4s) {
        if (ip4MatchesCidr(embV4, extra)) return { allowed: false, canonicalIp, family: 6, reason: 'extra_blocked_cidr' };
      }
    }
    if (allowCidrs.some((c) => ip6MatchesCidr(v6Big, c))) {
      return { allowed: true, canonicalIp, family: 6, matchedAllowlist: true };
    }
    if (localIps && localIps.has(canonicalIp)) {
      return { allowed: false, canonicalIp, family: 6, reason: 'local_interface_ip' };
    }
    for (const rule of BLOCKED_IPV6_RULES) {
      if (ip6MatchesCidr(v6Big, rule.cidr)) return { allowed: false, canonicalIp, family: 6, reason: rule.reason };
    }
    if (isIsatap) {
      const embReason = classifyIpv4BlockedReason(low32);
      return { allowed: false, canonicalIp, family: 6, reason: embReason ? 'ipv6_isatap_' + embReason : 'ipv6_isatap_transition' };
    }
    if ((v6Words[0]! & 0xe000) !== 0x2000) {
      return { allowed: false, canonicalIp, family: 6, reason: 'ipv6_non_global_unicast' };
    }
    return { allowed: true, canonicalIp, family: 6, matchedAllowlist: false };
  }

  return { allowed: false, canonicalIp: trimmed, family: 0, reason: 'invalid_ip_address' };
}

function isSuspiciousNumericHost(rawHost: string): boolean {
  const lower = rawHost.toLowerCase();
  if (/^0x[0-9a-f]+$/.test(lower)) return true;
  if (/^\d+$/.test(lower)) return true;
  const parts = lower.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/.test(p))) {
    if (parts.length !== 4) return true;
    for (const p of parts) {
      if (p.startsWith('0x')) return true;
      if (p.length > 1 && p.startsWith('0')) return true;
    }
  }
  return false;
}

function isAlwaysDeniedHostname(normalizedHost: string): boolean {
  if (ALWAYS_DENY_HOSTNAMES.has(normalizedHost)) return true;
  if (normalizedHost.endsWith('.localhost')) return true;
  if (normalizedHost.endsWith('.metadata.google.internal')) return true;
  return false;
}

export function validateOutboundUrl(rawUrl: string, policy: NetGuardV2Policy = {}): ParsedOutboundUrl {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
    throw new NetGuardV2Error('invalid_url', 'Outbound URL must be a non-empty string <= 4096 bytes');
  }
  if (CTRL_OR_SPACE_RE.test(rawUrl)) {
    throw new NetGuardV2Error('invalid_url', 'Outbound URL contains forbidden control, whitespace, or backslash characters');
  }
  const schemeMatch = rawUrl.match(SCHEME_AUTH_RE);
  if (!schemeMatch) {
    throw new NetGuardV2Error('invalid_url', 'Outbound URL must be an absolute https:// URL');
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  const rawAuthority = schemeMatch[2]!;
  if (scheme !== 'https' && scheme !== 'http') {
    throw new NetGuardV2Error('disallowed_scheme', 'Outbound URL scheme not allowed: ' + scheme);
  }
  if (scheme === 'http' && (policy.httpsOnly === true || !policy.allowInsecureHttpForAllowedCidrs)) {
    throw new NetGuardV2Error('insecure_scheme_rejected', 'Outbound URLs require https://');
  }
  if (!rawAuthority || rawAuthority.includes('@')) {
    throw new NetGuardV2Error('credentials_or_empty_authority', 'Outbound URL must not include embedded credentials or an empty host');
  }
  if (rawAuthority.includes('%')) {
    throw new NetGuardV2Error('invalid_authority', 'Outbound URL authority must not contain percent-encoding or IPv6 zone IDs');
  }

  let rawHost: string;
  let rawPort: string | null = null;
  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']');
    if (closeIdx === -1) throw new NetGuardV2Error('invalid_authority', 'Unclosed IPv6 bracket in URL authority');
    rawHost = rawAuthority.slice(1, closeIdx);
    const tail = rawAuthority.slice(closeIdx + 1);
    if (tail !== '') {
      if (!tail.startsWith(':') || !PORT_DIGITS_RE.test(tail.slice(1))) {
        throw new NetGuardV2Error('invalid_port', 'Malformed port in IPv6 URL authority');
      }
      rawPort = tail.slice(1);
    }
    if (!parseStrictIpv6ToWords(rawHost)) {
      throw new NetGuardV2Error('invalid_ipv6_literal', 'Invalid IPv6 literal in URL: [' + rawHost + ']');
    }
  } else {
    const colonIdx = rawAuthority.indexOf(':');
    if (colonIdx !== -1) {
      rawHost = rawAuthority.slice(0, colonIdx);
      rawPort = rawAuthority.slice(colonIdx + 1);
      if (!PORT_DIGITS_RE.test(rawPort)) throw new NetGuardV2Error('invalid_port', 'Malformed port in URL authority');
    } else {
      rawHost = rawAuthority;
    }
    if (rawHost.endsWith('..')) {
      throw new NetGuardV2Error('disallowed_hostname', 'Malformed trailing dots in hostname: ' + rawHost);
    }
    const hostNoDot = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
    if (isSuspiciousNumericHost(hostNoDot)) {
      throw new NetGuardV2Error('ambiguous_numeric_host', 'Ambiguous or obfuscated numeric IPv4 host rejected: ' + rawHost);
    }
    if (rawHost.endsWith('.') && canonicalizeStrictIp(hostNoDot)) {
      throw new NetGuardV2Error('disallowed_hostname', 'Trailing dot on IP literal rejected: ' + rawHost);
    }
  }

  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) {
    throw new NetGuardV2Error('credentials_or_empty_authority', 'Outbound URL must not include embedded credentials');
  }
  const port = rawPort !== null ? Number.parseInt(rawPort, 10) : scheme === 'https' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NetGuardV2Error('invalid_port', 'Invalid outbound port: ' + port);
  }

  const canonicalIp = canonicalizeStrictIp(rawHost);
  if (canonicalIp) {
    const verdict = classifyOutboundIp(canonicalIp.ip, policy);
    if (!verdict.allowed) {
      throw new NetGuardV2Error('ssrf_blocked:' + verdict.reason, 'Blocked outbound IP ' + canonicalIp.ip + ' (' + verdict.reason + ')');
    }
    if (scheme === 'http' && !verdict.matchedAllowlist) {
      throw new NetGuardV2Error('insecure_scheme_rejected', 'Plain http:// is only allowed for explicitly allowlisted private CIDRs');
    }
    const defaultPort = scheme === 'https' ? 443 : 80;
    const hostDisplay = canonicalIp.family === 6 ? '[' + canonicalIp.ip + ']' : canonicalIp.ip;
    return {
      rawUrl,
      protocol: scheme === 'https' ? 'https:' : 'http:',
      hostname: canonicalIp.ip,
      hostHeader: port === defaultPort ? hostDisplay : hostDisplay + ':' + port,
      port,
      pathWithQuery: (parsed.pathname || '/') + (parsed.search || ''),
      isIpLiteral: true,
      ipFamily: canonicalIp.family,
    };
  }

  const cleanHost = rawHost.toLowerCase();
  const normalizedHost = cleanHost.endsWith('.') ? cleanHost.slice(0, -1) : cleanHost;
  if (!normalizedHost || normalizedHost.length > 253 || !HOSTNAME_RE.test(cleanHost) || isAlwaysDeniedHostname(normalizedHost)) {
    throw new NetGuardV2Error('disallowed_hostname', 'Invalid or blocked outbound hostname: ' + cleanHost);
  }
  const isPrivateSuffix = normalizedHost.endsWith('.local') || normalizedHost.endsWith('.internal');
  const hasAllowCidrs = Boolean(policy.allowedPrivateCidrs && policy.allowedPrivateCidrs.length > 0);
  if (isPrivateSuffix && !(policy.allowPrivateSuffixesWhenAllowlisted === true && hasAllowCidrs)) {
    throw new NetGuardV2Error('disallowed_hostname', 'Invalid or blocked outbound hostname: ' + cleanHost);
  }

  const defaultPort = scheme === 'https' ? 443 : 80;
  return {
    rawUrl,
    protocol: scheme === 'https' ? 'https:' : 'http:',
    hostname: normalizedHost,
    hostHeader: port === defaultPort ? normalizedHost : normalizedHost + ':' + port,
    port,
    pathWithQuery: (parsed.pathname || '/') + (parsed.search || ''),
    isIpLiteral: false,
    ipFamily: 0,
    ...(isPrivateSuffix ? { requiresAllowlistedIp: true } : {}),
  };
}

async function defaultLookupAll(hostname: string): Promise<readonly NetGuardV2LookupAddress[]> {
  try {
    const rows = await dnsLookup(hostname, { all: true, verbatim: true });
    return rows.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
  } catch (err) {
    throw new NetGuardV2Error('dns_lookup_failed', 'DNS lookup failed for ' + hostname + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

export interface VettedCandidateIp {
  ip: string;
  family: 4 | 6;
  matchedAllowlist: boolean;
}

export interface ResolvedPinnedTarget {
  url: ParsedOutboundUrl;
  pinnedIp: string;
  family: 4 | 6;
  allResolvedIps: readonly string[];
  candidates?: readonly VettedCandidateIp[];
  matchedAllowlist: boolean;
}

export async function resolveAndPinOutboundTarget(
  rawUrl: string,
  opts: { policy?: NetGuardV2Policy; lookupAll?: NetGuardV2LookupFn; deadlineMs?: number } = {},
): Promise<ResolvedPinnedTarget> {
  const policy = snapshotPolicyLocalIps(opts.policy ?? {});
  const parsed = validateOutboundUrl(rawUrl, policy);

  if (parsed.isIpLiteral) {
    const verdict = classifyOutboundIp(parsed.hostname, policy);
    if (!verdict.allowed) {
      throw new NetGuardV2Error('ssrf_blocked:' + verdict.reason, 'Blocked outbound IP ' + parsed.hostname + ' (' + verdict.reason + ')');
    }
    if (parsed.protocol === 'http:' && !verdict.matchedAllowlist) {
      throw new NetGuardV2Error('insecure_scheme_rejected', 'Plain http:// is only allowed for explicitly allowlisted private CIDRs');
    }
    return {
      url: parsed,
      pinnedIp: verdict.canonicalIp,
      family: verdict.family,
      allResolvedIps: [verdict.canonicalIp],
      candidates: [{ ip: verdict.canonicalIp, family: verdict.family, matchedAllowlist: verdict.matchedAllowlist }],
      matchedAllowlist: verdict.matchedAllowlist,
    };
  }

  const lookupFn = opts.lookupAll ?? defaultLookupAll;
  const remaining = opts.deadlineMs !== undefined ? opts.deadlineMs - Date.now() : NET_GUARD_V2_DEFAULT_TIMEOUT_MS;
  if (remaining <= 0) {
    throw new NetGuardV2Error('request_timeout', 'Outbound request deadline exceeded before DNS resolution');
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let records: readonly NetGuardV2LookupAddress[];
  try {
    records = await Promise.race([
      lookupFn(parsed.hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NetGuardV2Error('dns_timeout', 'DNS lookup timed out for ' + parsed.hostname)), remaining);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    if (err instanceof NetGuardV2Error) throw err;
    throw new NetGuardV2Error('dns_lookup_failed', 'DNS lookup failed for ' + parsed.hostname + ': ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new NetGuardV2Error('dns_no_records', 'DNS returned no addresses for ' + parsed.hostname);
  }

  const vetted: VettedCandidateIp[] = [];
  const seen = new Set<string>();
  for (const rec of records) {
    const verdict = classifyOutboundIp(rec.address, policy);
    if (!verdict.allowed) {
      throw new NetGuardV2Error('ssrf_blocked:' + verdict.reason, 'DNS for ' + parsed.hostname + ' returned blocked IP ' + rec.address + ' (' + verdict.reason + ')');
    }
    if (parsed.requiresAllowlistedIp && !verdict.matchedAllowlist) {
      throw new NetGuardV2Error('ssrf_blocked:private_suffix_not_allowlisted', 'Private suffix ' + parsed.hostname + ' resolved to non-allowlisted IP ' + verdict.canonicalIp);
    }
    if (parsed.protocol === 'http:' && !verdict.matchedAllowlist) {
      throw new NetGuardV2Error('insecure_scheme_rejected', 'Plain http:// rejected for ' + parsed.hostname + ' -> ' + verdict.canonicalIp);
    }
    if (!seen.has(verdict.canonicalIp)) {
      seen.add(verdict.canonicalIp);
      vetted.push({ ip: verdict.canonicalIp, family: verdict.family, matchedAllowlist: verdict.matchedAllowlist });
    }
  }

  const chosen = vetted[0]!;
  return {
    url: parsed,
    pinnedIp: chosen.ip,
    family: chosen.family,
    allResolvedIps: vetted.map((v) => v.ip),
    candidates: vetted,
    matchedAllowlist: chosen.matchedAllowlist,
  };
}

export interface PinnedOutboundRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Buffer;
  policy?: NetGuardV2Policy;
  lookupAll?: NetGuardV2LookupFn;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  preResolvedTarget?: ResolvedPinnedTarget;
  ca?: string | Buffer | ReadonlyArray<string | Buffer>;
  beforeConnect?: (target: ResolvedPinnedTarget) => void;
  beforeWrite?: (target: ResolvedPinnedTarget) => { ok: true } | { ok: false; reason: string };
  /** Try subsequent vetted resolved IPs only on pre-handshake TCP connect errors under the same wall-clock deadline. */
  fallbackAllResolvedIps?: boolean;
  /** Decompress gzip/deflate/br response bodies with strict bounded decoded output <= maxResponseBytes. */
  decodeContentEncoding?: boolean;
  /** Reject any 3xx status code (including 300/304/305) when maxRedirects === 0. */
  rejectAll3xx?: boolean;
}

export interface PinnedOutboundResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  bodyBuffer?: Buffer;
  pinnedIp: string;
  finalUrl: string;
}

export interface OidcHttpsFetchOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowedPrivateCidrs?: readonly string[];
}

export interface OidcHttpsFetchResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  pinnedIp: string;
  finalUrl: string;
}

export type OidcHttpsFetchFn = (opts: OidcHttpsFetchOptions) => Promise<OidcHttpsFetchResponse>;

function sanitizeHeaderValue(val: string): string {
  if (HEADER_CRLF_RE.test(val)) {
    throw new NetGuardV2Error('invalid_header', 'Header value contains forbidden CR/LF/NUL characters');
  }
  return val;
}

class ChunkedFramingDecoder {
  private state: 'size' | 'data' | 'data_crlf' | 'trailers' | 'done' = 'size';
  private pending = Buffer.alloc(0);
  private remainingChunk = 0;
  private totalDecoded = 0;
  private readonly chunks: Buffer[] = [];
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  get complete(): boolean {
    return this.state === 'done';
  }

  push(data: Buffer): void {
    if (this.state === 'done' || data.byteLength === 0) return;
    let buf = this.pending.byteLength > 0 ? Buffer.concat([this.pending, data]) : data;
    let pos = 0;
    while (pos < buf.length && this.state !== 'done') {
      if (this.state === 'size') {
        const crlf = buf.indexOf('\r\n', pos);
        if (crlf === -1) {
          if (buf.length - pos > 1024) throw new NetGuardV2Error('malformed_chunked_response', 'Chunk size line exceeded cap');
          break;
        }
        const sizeLine = buf.subarray(pos, crlf).toString('ascii').split(';')[0]!.trim();
        if (!HEX_SIZE_RE.test(sizeLine)) throw new NetGuardV2Error('malformed_chunked_response', 'Invalid chunk size hex');
        const chunkLen = Number.parseInt(sizeLine, 16);
        if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) throw new NetGuardV2Error('malformed_chunked_response', 'Invalid chunk length');
        pos = crlf + 2;
        if (chunkLen === 0) {
          this.state = 'trailers';
        } else {
          if (this.totalDecoded + chunkLen > this.maxBytes) {
            throw new NetGuardV2Error('response_too_large', 'Response body exceeded ' + this.maxBytes + ' bytes');
          }
          this.remainingChunk = chunkLen;
          this.state = 'data';
        }
      } else if (this.state === 'data') {
        const avail = buf.length - pos;
        const take = Math.min(avail, this.remainingChunk);
        if (take > 0) {
          this.chunks.push(Buffer.from(buf.subarray(pos, pos + take)));
          this.totalDecoded += take;
          this.remainingChunk -= take;
          pos += take;
        }
        if (this.remainingChunk === 0) this.state = 'data_crlf';
      } else if (this.state === 'data_crlf') {
        if (buf.length - pos < 2) break;
        if (buf[pos] !== 0x0d || buf[pos + 1] !== 0x0a) {
          throw new NetGuardV2Error('malformed_chunked_response', 'Missing CRLF after chunk payload');
        }
        pos += 2;
        this.state = 'size';
      } else if (this.state === 'trailers') {
        if (buf.length - pos >= 2 && buf[pos] === 0x0d && buf[pos + 1] === 0x0a) {
          pos += 2;
          this.state = 'done';
          break;
        }
        const endTrailers = buf.indexOf('\r\n\r\n', pos);
        if (endTrailers === -1) {
          if (buf.length - pos > NET_GUARD_V2_MAX_HEADER_BYTES) {
            throw new NetGuardV2Error('malformed_chunked_response', 'Chunked trailers exceeded cap');
          }
          break;
        }
        pos = endTrailers + 4;
        this.state = 'done';
      }
    }
    this.pending = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
  }

  finish(): Buffer {
    if (this.state !== 'done') {
      throw new NetGuardV2Error('malformed_chunked_response', 'Truncated chunked response body');
    }
    return Buffer.concat(this.chunks, this.totalDecoded);
  }
}

async function decompressBounded(raw: Buffer, encodingHeader: string | undefined, maxBytes: number): Promise<Buffer> {
  if (!encodingHeader) return raw;
  const encodings = encodingHeader.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (encodings.length === 0 || (encodings.length === 1 && encodings[0] === 'identity')) return raw;
  if (encodings.length > 1) {
    throw new NetGuardV2Error('unsupported_content_encoding', 'Stacked Content-Encoding not permitted: ' + encodingHeader);
  }
  const enc = encodings[0]!;
  let decompressor: Transform;
  if (enc === 'gzip' || enc === 'x-gzip') decompressor = createGunzip();
  else if (enc === 'deflate') decompressor = createInflate();
  else if (enc === 'br') decompressor = createBrotliDecompress();
  else throw new NetGuardV2Error('unsupported_content_encoding', 'Unsupported Content-Encoding: ' + enc);

  return await new Promise<Buffer>((resolve, reject) => {
    const out: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { decompressor.destroy(); } catch { /* silent-read-ok */ }
      reject(err);
    };
    decompressor.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new NetGuardV2Error('response_too_large', 'Decoded response body exceeded ' + maxBytes + ' bytes'));
        return;
      }
      out.push(chunk);
    });
    decompressor.once('error', (err: Error) => {
      fail(new NetGuardV2Error('malformed_compressed_response', 'Failed to decode ' + enc + ' response: ' + err.message));
    });
    decompressor.once('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(out, total));
    });
    decompressor.end(raw);
  });
}

interface SingleHttpResult {
  statusCode: number;
  headers: Record<string, string>;
  bodyBuffer: Buffer;
}

class PreHandshakeConnectError extends NetGuardV2Error {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'PreHandshakeConnectError';
  }
}

async function sendSinglePinnedHttp11(
  target: ResolvedPinnedTarget,
  opts: {
    method: string;
    headers: Record<string, string>;
    bodyBuf: Buffer | null;
    deadlineMs: number;
    connectDeadlineMs: number;
    maxResponseBytes: number;
    ca?: string | Buffer | ReadonlyArray<string | Buffer>;
    beforeWrite?: (target: ResolvedPinnedTarget) => { ok: true } | { ok: false; reason: string };
    decodeContentEncoding: boolean;
  },
): Promise<SingleHttpResult> {
  const now = Date.now();
  const remaining = opts.deadlineMs - now;
  if (remaining <= 0) throw new NetGuardV2Error('request_timeout', 'Outbound request deadline exceeded before connect');

  const isHttps = target.url.protocol === 'https:';
  const isLiteralIp = isIP(target.url.hostname) !== 0;

  const rawResult = await new Promise<SingleHttpResult>((resolve, reject) => {
    let settled = false;
    let tcpConnected = false;
    let socket: Socket | TLSSocket;

    const finish = (err: Error | null, res?: SingleHttpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(connectTimer);
      try { socket.destroy(); } catch { /* silent-read-ok */ }
      if (err) reject(err);
      else resolve(res!);
    };

    const deadlineTimer = setTimeout(() => {
      finish(new NetGuardV2Error('request_timeout', 'Outbound request exceeded absolute wall-clock deadline'));
    }, Math.max(1, remaining));
    deadlineTimer.unref?.();

    const connectBudget = Math.max(1, Math.min(remaining, opts.connectDeadlineMs - now));
    const connectTimer = setTimeout(() => {
      if (!tcpConnected) {
        finish(new PreHandshakeConnectError('connect_timeout', 'TCP connect timed out for ' + target.pinnedIp));
      }
    }, connectBudget);
    connectTimer.unref?.();

    const pinnedLookup = (_host: string, _options: unknown, cb: (err: Error | null, address: string, family: number) => void) => {
      cb(null, target.pinnedIp, target.family);
    };

    try {
      if (isHttps) {
        const tlsOpts = {
          host: target.pinnedIp,
          port: target.url.port,
          family: target.family,
          lookup: pinnedLookup,
          ...(isLiteralIp ? {} : { servername: target.url.hostname }),
          rejectUnauthorized: true,
          ...(opts.ca ? { ca: opts.ca as string | Buffer | Array<string | Buffer> } : {}),
          checkServerIdentity: (_host: string, cert: Parameters<typeof tlsCheckServerIdentity>[1]) =>
            tlsCheckServerIdentity(isLiteralIp ? target.pinnedIp : target.url.hostname, cert),
        };
        socket = tlsConnect(tlsOpts as Parameters<typeof tlsConnect>[0]);
        socket.once('connect', () => {
          tcpConnected = true;
          clearTimeout(connectTimer);
        });
      } else {
        socket = netConnect({
          host: target.pinnedIp,
          port: target.url.port,
          family: target.family,
          lookup: pinnedLookup as never,
        });
      }
    } catch (err) {
      finish(new PreHandshakeConnectError('connect_failed', err instanceof Error ? err.message : String(err)));
      return;
    }

    const readyEvent = isHttps ? 'secureConnect' : 'connect';
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (!tcpConnected) {
        finish(new PreHandshakeConnectError('connect_failed', err.message));
        return;
      }
      const code = err.code ?? '';
      if (isHttps && (code.startsWith('ERR_TLS') || code.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'ERR_SSL')) {
        finish(new NetGuardV2Error('tls_unauthorized', 'TLS error: ' + err.message));
        return;
      }
      finish(new NetGuardV2Error('socket_error', err.message));
    });

    socket.once(readyEvent, () => {
      tcpConnected = true;
      clearTimeout(connectTimer);
      const rawRemote = socket.remoteAddress;
      const canonRemote = rawRemote ? canonicalizeStrictIp(rawRemote) : null;
      const canonPinned = canonicalizeStrictIp(target.pinnedIp);
      if (!canonRemote || !canonPinned || canonRemote.ip !== canonPinned.ip) {
        finish(new NetGuardV2Error('pinned_ip_mismatch', 'Connected peer IP (' + String(rawRemote) + ') did not match pinned IP (' + target.pinnedIp + ')'));
        return;
      }
      if (isHttps && !(socket as TLSSocket).authorized) {
        finish(new NetGuardV2Error('tls_unauthorized', 'TLS certificate validation failed: ' + String((socket as TLSSocket).authorizationError)));
        return;
      }
      if (opts.beforeWrite) {
        let gate: { ok: true } | { ok: false; reason: string };
        try {
          gate = opts.beforeWrite(target);
        } catch (gateErr) {
          finish(gateErr instanceof Error ? gateErr : new NetGuardV2Error('pre_write_aborted', String(gateErr)));
          return;
        }
        if (!gate.ok) {
          finish(new NetGuardV2Error('pre_write_aborted', gate.reason));
          return;
        }
      }
      try {
        const headerLines: string[] = [
          opts.method + ' ' + target.url.pathWithQuery + ' HTTP/1.1',
          'Host: ' + sanitizeHeaderValue(target.url.hostHeader),
          'Connection: close',
        ];
        const lowerSeen = new Set<string>(['host', 'connection', 'content-length', 'transfer-encoding']);
        for (const [k, v] of Object.entries(opts.headers)) {
          if (!HEADER_NAME_RE.test(k)) throw new NetGuardV2Error('invalid_header', 'Invalid header name: ' + k);
          const lower = k.toLowerCase();
          if (lowerSeen.has(lower)) continue;
          lowerSeen.add(lower);
          headerLines.push(k + ': ' + sanitizeHeaderValue(v));
        }
        if (opts.bodyBuf !== null) {
          headerLines.push('Content-Length: ' + opts.bodyBuf.byteLength);
        } else if (opts.method === 'POST' || opts.method === 'PUT' || opts.method === 'PATCH') {
          headerLines.push('Content-Length: 0');
        }
        const headBuf = Buffer.from(headerLines.join('\r\n') + '\r\n\r\n', 'utf8');
        socket.write(opts.bodyBuf ? Buffer.concat([headBuf, opts.bodyBuf]) : headBuf);
      } catch (err) {
        finish(err instanceof Error ? err : new NetGuardV2Error('write_failed', String(err)));
      }
    });

    const headerChunks: Buffer[] = [];
    let headerBytes = 0;
    let headersParsed = false;
    let statusCode = 0;
    let respHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
    let expectedContentLength: number | null = null;
    let isChunked = false;
    let chunkDecoder: ChunkedFramingDecoder | null = null;
    const bodyChunks: Buffer[] = [];
    let bodyWireBytes = 0;

    const finalizeResponse = () => {
      if (!headersParsed) {
        finish(new NetGuardV2Error('malformed_response', 'Connection closed before HTTP response headers completed'));
        return;
      }
      try {
        let bodyBuffer: Buffer;
        if (isChunked) {
          bodyBuffer = chunkDecoder!.finish();
        } else {
          if (expectedContentLength !== null && bodyWireBytes < expectedContentLength) {
            finish(new NetGuardV2Error('truncated_response', 'Connection closed before declared Content-Length was received'));
            return;
          }
          const joined = Buffer.concat(bodyChunks, bodyWireBytes);
          bodyBuffer = expectedContentLength !== null ? joined.subarray(0, expectedContentLength) : joined;
        }
        if (bodyBuffer.byteLength > opts.maxResponseBytes) {
          finish(new NetGuardV2Error('response_too_large', 'Response body exceeded ' + opts.maxResponseBytes + ' bytes'));
          return;
        }
        finish(null, { statusCode, headers: respHeaders, bodyBuffer });
      } catch (err) {
        finish(err instanceof Error ? err : new NetGuardV2Error('malformed_response', String(err)));
      }
    };

    const ingestBodySlice = (slice: Buffer) => {
      if (slice.byteLength === 0) return;
      bodyWireBytes += slice.byteLength;
      if (bodyWireBytes > opts.maxResponseBytes + (isChunked ? 4096 : 0)) {
        finish(new NetGuardV2Error('response_too_large', 'Response body exceeded ' + opts.maxResponseBytes + ' bytes'));
        return;
      }
      if (isChunked) {
        try {
          chunkDecoder!.push(slice);
        } catch (err) {
          finish(err instanceof Error ? err : new NetGuardV2Error('malformed_chunked_response', String(err)));
          return;
        }
        if (chunkDecoder!.complete) finalizeResponse();
      } else {
        bodyChunks.push(slice);
        if (expectedContentLength !== null && bodyWireBytes >= expectedContentLength) {
          finalizeResponse();
        }
      }
    };

    socket.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (!headersParsed) {
        headerChunks.push(buf);
        headerBytes += buf.byteLength;
        const joined = Buffer.concat(headerChunks, headerBytes);
        const sepIdx = joined.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          if (headerBytes > NET_GUARD_V2_MAX_HEADER_BYTES) {
            finish(new NetGuardV2Error('response_headers_too_large', 'HTTP response headers exceeded 32 KiB cap'));
          }
          return;
        }
        if (sepIdx > NET_GUARD_V2_MAX_HEADER_BYTES) {
          finish(new NetGuardV2Error('response_headers_too_large', 'HTTP response headers exceeded 32 KiB cap'));
          return;
        }
        const headerText = joined.subarray(0, sepIdx).toString('latin1');
        const lines = headerText.split('\r\n');
        const statusMatch = lines[0]?.match(STATUS_LINE_RE);
        if (!statusMatch) {
          finish(new NetGuardV2Error('malformed_response', 'Invalid HTTP status line'));
          return;
        }
        statusCode = Number.parseInt(statusMatch[1]!, 10);
        respHeaders = Object.create(null) as Record<string, string>;
        for (let i = 1; i < lines.length; i++) {
          const colon = lines[i]!.indexOf(':');
          if (colon <= 0) continue;
          const key = lines[i]!.slice(0, colon).trim().toLowerCase();
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
          const val = lines[i]!.slice(colon + 1).trim();
          respHeaders[key] = respHeaders[key] ? respHeaders[key] + ', ' + val : val;
        }
        headersParsed = true;
        headerChunks.length = 0;
        if (opts.method === 'HEAD' || statusCode === 204 || (statusCode >= 300 && statusCode < 400)) {
          finish(null, { statusCode, headers: respHeaders, bodyBuffer: Buffer.alloc(0) });
          return;
        }
        const cl = respHeaders['content-length'];
        if (cl && DECIMAL_DIGITS_RE.test(cl)) {
          expectedContentLength = Number.parseInt(cl, 10);
          if (expectedContentLength > opts.maxResponseBytes) {
            finish(new NetGuardV2Error('response_too_large', 'Declared Content-Length exceeds cap'));
            return;
          }
        }
        isChunked = Boolean(respHeaders['transfer-encoding']?.toLowerCase().includes('chunked'));
        if (isChunked) chunkDecoder = new ChunkedFramingDecoder(opts.maxResponseBytes);
        if (!isChunked && expectedContentLength === 0) {
          finalizeResponse();
          return;
        }
        const tail = Buffer.from(joined.subarray(sepIdx + 4));
        if (tail.byteLength > 0) ingestBodySlice(tail);
        return;
      }
      ingestBodySlice(buf);
    });

    socket.once('end', finalizeResponse);
    socket.once('close', () => { if (!settled) finalizeResponse(); });
  });

  if (opts.decodeContentEncoding && rawResult.bodyBuffer.byteLength > 0) {
    const decoded = await decompressBounded(rawResult.bodyBuffer, rawResult.headers['content-encoding'], opts.maxResponseBytes);
    return { statusCode: rawResult.statusCode, headers: rawResult.headers, bodyBuffer: decoded };
  }
  return rawResult;
}

function stripCrossOriginSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower === 'proxy-authorization' ||
      lower.startsWith('x-gbrain-') ||
      lower.startsWith('webhook-')
    ) continue;
    out[k] = v;
  }
  return out;
}

async function sendWithOptionalIpFallback(
  target: ResolvedPinnedTarget,
  opts: {
    method: string;
    headers: Record<string, string>;
    bodyBuf: Buffer | null;
    deadlineMs: number;
    maxResponseBytes: number;
    ca?: string | Buffer | ReadonlyArray<string | Buffer>;
    beforeConnect?: (target: ResolvedPinnedTarget) => void;
    beforeWrite?: (target: ResolvedPinnedTarget) => { ok: true } | { ok: false; reason: string };
    fallbackAllResolvedIps: boolean;
    decodeContentEncoding: boolean;
  },
): Promise<{ res: SingleHttpResult; pinnedIp: string }> {
  const candidates: readonly VettedCandidateIp[] =
    opts.fallbackAllResolvedIps && target.candidates && target.candidates.length > 1
      ? target.candidates
      : [{ ip: target.pinnedIp, family: target.family, matchedAllowlist: target.matchedAllowlist }];

  const tryCandidate = async (
    attemptTarget: ResolvedPinnedTarget,
    connectDeadlineMs: number,
  ): Promise<{ ok: true; res: SingleHttpResult } | { ok: false; preHandshake: boolean; err: unknown }> => {
    try {
      const res = await sendSinglePinnedHttp11(attemptTarget, {
        method: opts.method,
        headers: opts.headers,
        bodyBuf: opts.bodyBuf,
        deadlineMs: opts.deadlineMs,
        connectDeadlineMs,
        maxResponseBytes: opts.maxResponseBytes,
        ca: opts.ca,
        beforeWrite: opts.beforeWrite,
        decodeContentEncoding: opts.decodeContentEncoding,
      });
      return { ok: true, res };
    } catch (err) {
      return { ok: false, preHandshake: err instanceof PreHandshakeConnectError, err };
    }
  };

  let lastErr: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    const attemptTarget: ResolvedPinnedTarget = {
      ...target,
      pinnedIp: cand.ip,
      family: cand.family,
      matchedAllowlist: cand.matchedAllowlist,
    };
    const remaining = opts.deadlineMs - Date.now();
    if (remaining <= 0) throw new NetGuardV2Error('request_timeout', 'Outbound request deadline exceeded');
    const left = candidates.length - i;
    const connectBudget = left > 1 ? Math.max(1_000, Math.floor(remaining / left)) : remaining;
    opts.beforeConnect?.(attemptTarget);
    const attempt = await tryCandidate(attemptTarget, Date.now() + connectBudget);
    if (attempt.ok) return { res: attempt.res, pinnedIp: cand.ip };
    lastErr = attempt.err;
    if (attempt.preHandshake && i + 1 < candidates.length && Date.now() < opts.deadlineMs) {
      continue;
    }
    if (attempt.preHandshake && attempt.err instanceof PreHandshakeConnectError) {
      throw new NetGuardV2Error(attempt.err.code === 'connect_timeout' ? 'request_timeout' : 'socket_error', attempt.err.message);
    }
    throw attempt.err;
  }
  throw lastErr instanceof Error ? lastErr : new NetGuardV2Error('connect_failed', 'All vetted outbound IPs failed');
}

export async function pinnedOutboundRequest(opts: PinnedOutboundRequestOptions): Promise<PinnedOutboundResponse> {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? NET_GUARD_V2_DEFAULT_TIMEOUT_MS);
  const deadlineMs = Date.now() + timeoutMs;
  const maxResponseBytes = Math.max(1024, opts.maxResponseBytes ?? NET_GUARD_V2_DEFAULT_MAX_RESPONSE_BYTES);
  const maxRedirects = Math.max(0, Math.min(opts.maxRedirects ?? 0, 5));
  const policy = snapshotPolicyLocalIps(opts.policy ?? {});

  let currentUrl = opts.url;
  let currentMethod = (opts.method ?? 'POST').toUpperCase();
  let currentHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  let currentBodyBuf: Buffer | null =
    opts.body === undefined ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target =
      hop === 0 && opts.preResolvedTarget
        ? opts.preResolvedTarget
        : await resolveAndPinOutboundTarget(currentUrl, { policy, lookupAll: opts.lookupAll, deadlineMs });

    if (policy.httpsOnly === true && target.url.protocol !== 'https:') {
      throw new NetGuardV2Error('insecure_scheme_rejected', 'Outbound URLs require https://');
    }

    const { res, pinnedIp } = await sendWithOptionalIpFallback(target, {
      method: currentMethod,
      headers: currentHeaders,
      bodyBuf: currentBodyBuf,
      deadlineMs,
      maxResponseBytes,
      ca: opts.ca,
      beforeConnect: opts.beforeConnect,
      beforeWrite: opts.beforeWrite,
      fallbackAllResolvedIps: opts.fallbackAllResolvedIps === true,
      decodeContentEncoding: opts.decodeContentEncoding === true,
    });

    const isRedirect =
      (opts.rejectAll3xx === true && res.statusCode >= 300 && res.statusCode < 400) ||
      res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307 || res.statusCode === 308;
    if (!isRedirect) {
      return {
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.bodyBuffer.toString('utf8'),
        bodyBuffer: res.bodyBuffer,
        pinnedIp,
        finalUrl: target.url.rawUrl,
      };
    }
    if (hop >= maxRedirects) {
      throw new NetGuardV2Error('redirect_disallowed', 'Outbound redirect (' + res.statusCode + ') rejected (maxRedirects=' + maxRedirects + ')');
    }
    const loc = res.headers['location'];
    if (!loc) throw new NetGuardV2Error('redirect_missing_location', 'Redirect missing Location header');
    let nextUrl: string;
    try { nextUrl = new URL(loc, target.url.rawUrl).toString(); } catch {
      throw new NetGuardV2Error('redirect_invalid_location', 'Malformed redirect Location URL');
    }
    const nextParsed = validateOutboundUrl(nextUrl, policy);
    if (target.url.protocol === 'https:' && nextParsed.protocol === 'http:') {
      throw new NetGuardV2Error('redirect_protocol_downgrade', 'Refusing https:// -> http:// redirect downgrade');
    }
    const sameOrigin =
      target.url.protocol === nextParsed.protocol &&
      target.url.hostname === nextParsed.hostname &&
      target.url.port === nextParsed.port;
    if (!sameOrigin) {
      if (Object.keys(currentHeaders).some((k) => k.toLowerCase() === 'webhook-signature')) {
        throw new NetGuardV2Error('redirect_cross_origin_signed_body', 'Refusing cross-origin redirect of signed webhook request');
      }
      currentHeaders = stripCrossOriginSensitiveHeaders(currentHeaders);
    }
    if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303) {
      currentMethod = 'GET';
      currentBodyBuf = null;
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(currentHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'content-type' || lower === 'content-length' || lower === 'transfer-encoding') continue;
        cleaned[k] = v;
      }
      currentHeaders = cleaned;
    }
    currentUrl = nextUrl;
  }
  throw new NetGuardV2Error('redirect_limit_exceeded', 'Exceeded maximum outbound redirects');
}

/**
 * Hardened OIDC HTTPS GET over direct connect-time IP-pinned node:tls.
 * Always enforces: https:// only, strict always-deny (metadata, loopback,
 * unspecified, multicast, IETF protocol, local host interfaces, plus IPv6
 * embedded-v4 forms), 0 redirects (all 3xx rejected), raw + decoded byte cap
 * (default 256 KiB), sequential multi-IP fallback on pre-handshake connect
 * errors, and zero proxy env var honoring.
 */
export async function oidcPinnedHttpsGet(opts: OidcHttpsFetchOptions): Promise<OidcHttpsFetchResponse> {
  const policy: NetGuardV2Policy = {
    strictAlwaysDeny: true,
    httpsOnly: true,
    allowPrivateSuffixesWhenAllowlisted: true,
    ...(opts.allowedPrivateCidrs && opts.allowedPrivateCidrs.length > 0
      ? { allowedPrivateCidrs: opts.allowedPrivateCidrs }
      : {}),
  };
  const parsed = validateOutboundUrl(opts.url, policy);
  if (parsed.protocol !== 'https:') {
    throw new NetGuardV2Error('insecure_scheme_rejected', 'OIDC endpoints require https://');
  }
  const res = await pinnedOutboundRequest({
    url: opts.url,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate, br, identity',
      ...(opts.headers ?? {}),
    },
    policy,
    timeoutMs: opts.timeoutMs ?? OIDC_DEFAULT_TIMEOUT_MS,
    maxResponseBytes: opts.maxResponseBytes ?? OIDC_MAX_RESPONSE_BYTES,
    maxRedirects: 0,
    fallbackAllResolvedIps: true,
    decodeContentEncoding: true,
    rejectAll3xx: true,
  });
  return {
    statusCode: res.statusCode,
    headers: res.headers,
    body: res.bodyBuffer ?? Buffer.from(res.body, 'utf8'),
    pinnedIp: res.pinnedIp,
    finalUrl: res.finalUrl,
  };
}
