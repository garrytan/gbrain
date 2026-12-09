/**
 * Address classification for the relay listener: which bind hosts and peer
 * addresses count as home-network (loopback, RFC 1918, link-local, CGNAT,
 * IPv6 ULA) and which are public or unrecognized.
 */
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export type RelayIpClass = 'loopback' | 'private' | 'public' | 'unknown';

function classifyV4(address: string): RelayIpClass {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return 'unknown';
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if ((a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  if (a === 0 || a >= 224) return 'unknown';
  return 'public';
}

/** Strip brackets and a zone id from an IPv6 literal. */
export function bareIp(address: string): string {
  return address.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
}

export function classifyIp(address: string | null | undefined): RelayIpClass {
  if (typeof address !== 'string' || address === '') return 'unknown';
  const ip = bareIp(address);
  const family = isIP(ip);
  if (family === 4) return classifyV4(ip);
  if (family !== 6) return 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return classifyV4(mapped[1]!);
  if (ip === '::1') return 'loopback';
  if (ip === '::') return 'unknown';
  const head = parseInt(ip.split(':')[0] || '0', 16);
  if ((head & 0xffc0) === 0xfe80 || (head & 0xfe00) === 0xfc00) return 'private';
  return 'public';
}

export function isWildcardHost(host: string): boolean {
  const ip = bareIp(host);
  return ip === '0.0.0.0' || ip === '::';
}

/** Addresses of this machine's own interfaces (bare, lowercase). */
export function localInterfaceAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(networkInterfaces())) for (const entry of entries ?? []) out.push(bareIp(entry.address));
  return out;
}

/** The first non-loopback private IPv4 address of this machine, else loopback: the relay serves the home network by default. */
export function pickDefaultRelayHost(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === 'IPv4' && classifyIp(entry.address) === 'private') return entry.address;
    }
  }
  return '127.0.0.1';
}

/** Split a Host header into a bare lowercase name and an optional port; null when malformed. */
export function parseHostHeader(header: string | null): { name: string; port: string | null } | null {
  if (typeof header !== 'string' || header === '' || header.length > 255 || /[\s/@?#\\]/.test(header)) return null;
  const match = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(header);
  if (!match) return null;
  return { name: bareIp(match[1]!), port: match[2] ?? null };
}
