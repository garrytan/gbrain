import { connect as netConnect, isIP } from 'node:net';
import tls from 'node:tls';
import postgres from '#postgres';
import { ofDatabase } from './call-reach.ts';
import { atKeptAddress, atUnchangedAddress } from './pg-address.ts';
import { getSupabaseMergedCaCerts } from './pg-tls-roots.ts';
import type { OperationError } from './ops/contract.ts';

export type PgTlsSource = 'option' | 'url' | 'env' | 'loopback' | 'default';

export interface PgTlsResolution {
  source: PgTlsSource;
  mode: string;
  caSource: 'none' | 'system' | 'supabase-bundled+system' | 'sslrootcert' | 'custom';
  minVersion: 'TLSv1.2' | 'TLSv1.3';
  channelBinding: 'prefer' | 'require' | 'disable';
  allowMd5Auth: boolean;
}

type Env = Record<string, string | undefined>;

/** PGHOST, PGPORT and PGSSL, read the way the driver reads them, so the default matches the host it dials. */
const processEnv = (): Env => process.env;

export function isLoopbackPgHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (!h) return false;
  if (h.startsWith('/')) return true;
  if (h === 'localhost') return true;
  if (isIP(h) === 4) return h.startsWith('127.');
  if (isIP(h) === 6) {
    if (h === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(h)) return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return !!mapped && mapped[1].startsWith('127.');
  }
  return false;
}

function stripPort(entry: string): string {
  const e = entry.trim();
  if (e.startsWith('[')) return e.slice(1, e.indexOf(']') > 0 ? e.indexOf(']') : undefined);
  return (e.match(/:/g) ?? []).length === 1 ? e.slice(0, e.indexOf(':')) : e;
}

/** The hosts the driver will dial, read the way postgres.js reads them (options, URL host list, PGHOST, localhost). */
export function pgConnectHosts(url: string, opts: Record<string, unknown> = {}, env: Env = processEnv()): string[] {
  if (typeof opts.path === 'string' && opts.path) return [opts.path];
  const optHost = opts.hostname || opts.host;
  // The driver reads `::1` as an empty host name, and an empty one dials this machine.
  if (Array.isArray(optHost)) return optHost.map(host => stripPort(String(host)) || 'localhost');
  let urlHost = '';
  const afterScheme = url.indexOf('://') >= 0 ? url.slice(url.indexOf('://') + 3) : '';
  const authority = afterScheme.split(/[?/#]/)[0] ?? '';
  try { urlHost = decodeURIComponent(authority.slice(authority.lastIndexOf('@') + 1)); } catch { urlHost = authority.slice(authority.lastIndexOf('@') + 1); }
  const raw = (typeof optHost === 'string' && optHost) || urlHost || env.PGHOST || 'localhost';
  if (raw.startsWith('/')) return [raw];
  return raw.split(',').map(stripPort).filter(Boolean);
}

/** The URL query as the driver reads it: the fragment dropped, and a repeated key's last value wins. */
function urlQuery(url: string): Record<string, string> {
  const withoutFragment = url.split('#')[0] ?? '';
  const q = withoutFragment.indexOf('?');
  return Object.fromEntries(new URLSearchParams(q >= 0 ? withoutFragment.slice(q + 1) : ''));
}

const GBRAIN_PG_TLS_META = Symbol('GBRAIN_PG_TLS_META');
type GeneratedTlsMeta = { [GBRAIN_PG_TLS_META]?: Pick<PgTlsResolution, 'source' | 'mode' | 'caSource'> };

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const supabase = new RegExp(`^(?:(?:${label}\\.)+pooler\\.supabase\\.(?:com|co)|db\\.${label}\\.supabase\\.co)\\.?$`, 'i');
const neon = new RegExp(`^(?:${label}\\.)+neon\\.tech\\.?$`, 'i');

export function isSupabasePgHost(host: string): boolean { return supabase.test(host); }
export function isPublicCaCloudPgHost(host: string): boolean { return neon.test(host); }

type ParsedSecurity = ReturnType<typeof postgres.parseSecurityOptions>;
type HostTlsDecision = PgTlsResolution & { sslOption: unknown; needsOverride: boolean };

function resolveHostTls(host: string, parsed: ParsedSecurity): HostTlsDecision {
  const { ssl, sslrootcert, source, ssl_explicit, ssl_min_protocol_version, channel_binding, allow_md5_auth } = parsed;
  const custom = typeof ssl === 'object' && ssl ? ssl as tls.ConnectionOptions : undefined;
  const minVersion = custom?.minVersion === 'TLSv1.2' || custom?.minVersion === 'TLSv1.3' ? custom.minVersion : ssl_min_protocol_version;
  const policy = { minVersion, channelBinding: channel_binding, allowMd5Auth: allow_md5_auth };
  const isSupa = isSupabasePgHost(host);
  const isCloud = isSupa || isPublicCaCloudPgHost(host);

  if (ssl_explicit && source) {
    const mode = ssl === false ? 'disable' : custom ? 'custom' : ssl === true || ssl === 'true' || ssl === 'disable' || ssl === 'false' ? 'verify-full' : String(ssl);
    const implicitSupabaseBundle = !custom && !sslrootcert && (mode === 'verify-full' || mode === 'verify-ca') && isSupa;
    const caSource: PgTlsResolution['caSource'] = mode === 'disable' ? 'none' : custom?.ca ? 'custom' : sslrootcert && sslrootcert !== 'system' ? 'sslrootcert'
      : implicitSupabaseBundle ? 'supabase-bundled+system'
      : mode === 'verify-full' || mode === 'verify-ca' || (custom && custom.rejectUnauthorized !== false) ? 'system' : 'none';
    const sslOption = implicitSupabaseBundle
      ? {
          rejectUnauthorized: true,
          ca: getSupabaseMergedCaCerts(),
          minVersion,
          ...(mode === 'verify-ca' ? { checkServerIdentity: () => undefined } : {}),
        }
      : (ssl ?? false);
    return { source, mode, caSource, ...policy, sslOption, needsOverride: implicitSupabaseBundle };
  }

  if (sslrootcert && source) {
    if (sslrootcert === 'system') {
      return { source, mode: 'verify-full', caSource: 'system', ...policy, sslOption: 'verify-full', needsOverride: false };
    }
    if (isCloud) {
      return { source, mode: 'verify-full', caSource: 'sslrootcert', ...policy, sslOption: 'verify-full', needsOverride: true };
    }
    return { source, mode: 'verify-ca', caSource: 'sslrootcert', ...policy, sslOption: 'verify-ca', needsOverride: false };
  }

  if (isLoopbackPgHost(host)) {
    return { source: 'loopback', mode: 'driver-default', caSource: 'none', ...policy, sslOption: false, needsOverride: false };
  }
  if (isSupa) {
    return {
      source: 'default', mode: 'verify-full', caSource: 'supabase-bundled+system', ...policy,
      sslOption: { rejectUnauthorized: true, ca: getSupabaseMergedCaCerts(), minVersion }, needsOverride: true,
    };
  }
  if (isPublicCaCloudPgHost(host)) {
    return { source: 'default', mode: 'verify-full', caSource: 'system', ...policy, sslOption: 'verify-full', needsOverride: true };
  }
  return { source: 'default', mode: 'require', caSource: 'none', ...policy, sslOption: 'require', needsOverride: true };
}

export function resolvePgTlsForHost(
  host: string,
  url: string,
  opts: Record<string, unknown> = {},
  env: Env = processEnv(),
): PgTlsResolution {
  const parsed = postgres.parseSecurityOptions(opts, urlQuery(url), env);
  const custom = typeof parsed.ssl === 'object' && parsed.ssl ? parsed.ssl as tls.ConnectionOptions : undefined;
  const generated = (custom as GeneratedTlsMeta | undefined)?.[GBRAIN_PG_TLS_META] ?? (opts as GeneratedTlsMeta)[GBRAIN_PG_TLS_META];
  const minVersion = custom?.minVersion === 'TLSv1.2' || custom?.minVersion === 'TLSv1.3' ? custom.minVersion : parsed.ssl_min_protocol_version;
  const policy = { minVersion, channelBinding: parsed.channel_binding, allowMd5Auth: parsed.allow_md5_auth };
  if (generated) return { ...generated, ...policy };
  const { source, mode, caSource } = resolveHostTls(host, parsed);
  return { source, mode, caSource, ...policy };
}

export function resolvePgTls(url: string, opts: Record<string, unknown> = {}, env: Env = processEnv()): PgTlsResolution {
  const parsed = postgres.parseSecurityOptions(opts, urlQuery(url), env);
  const custom = typeof parsed.ssl === 'object' && parsed.ssl ? parsed.ssl as tls.ConnectionOptions : undefined;
  const generated = (custom as GeneratedTlsMeta | undefined)?.[GBRAIN_PG_TLS_META] ?? (opts as GeneratedTlsMeta)[GBRAIN_PG_TLS_META];
  const minVersion = custom?.minVersion === 'TLSv1.2' || custom?.minVersion === 'TLSv1.3' ? custom.minVersion : parsed.ssl_min_protocol_version;
  const policy = { minVersion, channelBinding: parsed.channel_binding, allowMd5Auth: parsed.allow_md5_auth };
  if (generated) return { ...generated, ...policy };
  const hosts = pgConnectHosts(url, atKeptAddress(url, opts), env);
  const target = hosts.length === 0 || hosts.every(isLoopbackPgHost)
    ? (hosts[0] ?? 'localhost')
    : (parsed.ssl_explicit ? hosts[0]! : (hosts.find(h => !isLoopbackPgHost(h)) ?? hosts[0]!));
  const { source, mode, caSource } = resolveHostTls(target, parsed);
  return { source, mode, caSource, ...policy };
}

/** Leaves an address as the driver reads it. */
const AS_WRITTEN = Object.defineProperty({}, GBRAIN_PG_TLS_META, { value: {} });

/**
 * The options every pool is opened with: the TLS default for its host, and where it connects. An address that connected
 * before in this process and leads somewhere else now is refused, unless `given` says where to connect.
 */
export function withPgTls<T extends Record<string, unknown>>(url: string, given: T, env: Env = processEnv()): T {
  if ((given as GeneratedTlsMeta)[GBRAIN_PG_TLS_META]) return given;
  const opts = atUnchangedAddress(url, given, () => postgres(url, withPgTls(url, AS_WRITTEN)));
  if ((opts.ssl as GeneratedTlsMeta | undefined)?.[GBRAIN_PG_TLS_META]
    || typeof opts.ssl_for_host === 'function') return opts;
  const parsed = postgres.parseSecurityOptions(opts, urlQuery(url), env);
  const hosts = pgConnectHosts(url, opts, env);
  if (hosts.length === 0) return opts;
  const decisions = hosts.map(h => resolveHostTls(h, parsed));
  const first = decisions[0]!;
  const homogeneous = decisions.every(d => d.source === first.source && d.mode === first.mode && d.caSource === first.caSource && d.needsOverride === first.needsOverride);
  if (homogeneous) {
    if (!first.needsOverride) return opts;
    const meta = { source: first.source, mode: first.mode, caSource: first.caSource };
    const ssl = first.sslOption && typeof first.sslOption === 'object'
      ? Object.defineProperty({ ...(first.sslOption as Record<string, unknown>) }, GBRAIN_PG_TLS_META, { value: meta })
      : first.sslOption;
    return Object.defineProperty({ ...opts, ssl }, GBRAIN_PG_TLS_META, { value: meta });
  }
  if (!decisions.some(d => d.needsOverride)) return opts;
  const primary = parsed.ssl_explicit ? first : (decisions.find((_, i) => !isLoopbackPgHost(hosts[i]!)) ?? first);
  const meta = { source: primary.source, mode: primary.mode, caSource: primary.caSource };
  const ssl = primary.sslOption && typeof primary.sslOption === 'object'
    ? Object.defineProperty({ ...(primary.sslOption as Record<string, unknown>) }, GBRAIN_PG_TLS_META, { value: meta })
    : primary.sslOption;
  const ssl_for_host = (dialedHost: string) => resolveHostTls(dialedHost, parsed).sslOption;
  return Object.defineProperty({ ...opts, ...(primary.needsOverride ? { ssl } : {}), ssl_for_host }, GBRAIN_PG_TLS_META, { value: meta });
}

/** Ask a Postgres server whether it accepts TLS: 'S' yes, 'N' no, null when it could not be asked. */
export function probeServerTls(host: string, port: number, timeoutMs = 3000): Promise<'S' | 'N' | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (v: 'S' | 'N' | null) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(v); };
    const socket = netConnect({ host, port });
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.once('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])));
    socket.once('data', d => finish(d.length !== 1 ? null : d[0] === 0x53 ? 'S' : d[0] === 0x4e ? 'N' : null));
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
  });
}

export function probeServerTls12(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = netConnect({ host, port });
    let secured: tls.TLSSocket | undefined;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      secured?.destroy();
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.once('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])));
    socket.once('data', reply => {
      if (reply.length !== 1 || reply[0] !== 0x53) return finish(false);
      try {
        // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- diagnostic TLS 1.2 handshake-only probe after a failed connect; sends zero credentials or queries and destroys the socket immediately on secureConnect
        secured = tls.connect({ socket, servername: isIP(host) ? undefined : host, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', rejectUnauthorized: false });
        secured.once('secureConnect', () => finish(true));
        secured.once('error', () => finish(false));
        secured.once('close', () => finish(false));
      } catch { finish(false); }
    });
  });
}

/** Failures that happen before or after the TLS handshake (DNS, refused, timeout, a server SQLSTATE): no probe. */
const NOT_A_TLS_REFUSAL: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

/** The first host and port the driver dials, or null for a Unix socket. */
export function pgFirstHostPort(url: string, opts: Record<string, unknown> = {}, env: Env = processEnv()): { host: string; port: number } | null {
  const host = pgConnectHosts(url, opts, env)[0];
  if (!host || host.startsWith('/')) return null;
  const optPort = Array.isArray(opts.port) ? opts.port[0] : opts.port;
  if (typeof optPort === 'number') return { host, port: optPort };
  const authority = (url.slice(url.indexOf('://') + 3).split(/[?/#]/)[0] ?? '').split('@').pop() ?? '';
  const first = authority.split(',')[0] ?? '';
  const port = first.startsWith('[') ? first.slice(first.indexOf(']') + 2) : first.includes(':') ? first.slice(first.lastIndexOf(':') + 1) : '';
  return { host, port: Number(port) || Number(env.PGPORT) || 5432 };
}

type SecurityCode = 'postgres_tls_required' | 'postgres_tls_cert_untrusted' | 'postgres_tls13_unsupported' | 'postgres_md5_auth_refused' | 'postgres_channel_binding_required';

async function securityError(code: SecurityCode): Promise<OperationError> {
  const [{ opError }, { CODES }] = await Promise.all([import('./ops/contract.ts'), import('./error-registry.ts')]);
  const entry = CODES[code];
  return ofDatabase(opError(code, entry.summary, entry.suggestion, { why: entry.why, fix: { ...entry.fix, docs: 'docs/guides/error-codes.md#' + code } }));
}

export function postgresTlsRequiredError(): Promise<OperationError> {
  return securityError('postgres_tls_required');
}

const CERT_ERRORS = new Set(['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH']);

export async function postgresSecurityConnectError(
  url: string,
  error: unknown,
  opts: Record<string, unknown> = {},
  probes: { probeServerTls?: typeof probeServerTls; probeServerTls12?: typeof probeServerTls12 } = {},
  env: Env = processEnv(),
): Promise<OperationError | null> {
  const errObj = (error ?? {}) as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = String(errObj.code ?? errObj.cause?.code ?? '');
  const message = String(errObj.message ?? errObj.cause?.message ?? '');
  if (code === 'POSTGRES_MD5_AUTH_REFUSED') return securityError('postgres_md5_auth_refused');
  if (code === 'POSTGRES_CHANNEL_BINDING_REQUIRED') return securityError('postgres_channel_binding_required');
  if (CERT_ERRORS.has(code)) return securityError('postgres_tls_cert_untrusted');
  if (NOT_A_TLS_REFUSAL.has(code) || /^[0-9A-Z]{5}$/.test(code)) return null;
  const r = resolvePgTls(url, opts, env);
  if (r.mode === 'disable' || r.mode === 'driver-default') return null;
  if (r.minVersion === 'TLSv1.3' && /^(ERR_SSL_)?(TLSV1_ALERT_PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL)$/.test(code))
    return securityError('postgres_tls13_unsupported');
  const target = pgFirstHostPort(url, atKeptAddress(url, opts), env);
  if (!target) return null;
  try {
    if (r.minVersion === 'TLSv1.3' && /protocol[_ ]version|unsupported[_ ]protocol|wrong[_ ]version|handshake[_ ]?fail/i.test(code + ' ' + message)
      && await (probes.probeServerTls12 ?? probeServerTls12)(target.host, target.port)) return securityError('postgres_tls13_unsupported');
    if (r.source === 'default' && await (probes.probeServerTls ?? probeServerTls)(target.host, target.port) === 'N')
      return securityError('postgres_tls_required');
  } catch { /* A failed diagnostic probe does not replace the connection error. */ }
  return null;
}

export function tlsRequiredDefaultError(
  url: string,
  error: unknown,
  opts: Record<string, unknown> = {},
  probe: typeof probeServerTls = probeServerTls,
  env: Env = processEnv(),
): Promise<OperationError | null> {
  return postgresSecurityConnectError(url, error, opts, { probeServerTls: probe }, env);
}
