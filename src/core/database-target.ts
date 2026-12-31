/**
 * Which database a Postgres URL names, without the parts that only say how to connect. Shared by the warm CLI socket
 * (cli-socket/identity.ts, compared part by part) and the hook sockets (context/resolve-ipc.ts, hashed into a file name).
 */
import { createHash } from 'node:crypto';

/**
 * Connection-string parameters that only tune the driver or the transport.
 * Postgres receives every other one as a session setting (`search_path`,
 * `options`, `role`, ...), which can change what a statement sees, so it is
 * compared.
 */
const DRIVER_URL_PARAMS = new Set([
  'prepare', 'application_name', 'connect_timeout', 'idle_timeout', 'max_lifetime', 'max', 'max_pipeline', 'transaction_pipeline', 'inflight_timeout', 'inflight_max', 'inflight_grace',
  'backoff', 'keep_alive', 'debug', 'fetch_types', 'publications', 'sslnegotiation', 'target_session_attrs', 'pgbouncer', 'connection_limit', 'pool_timeout',
  'ssl', 'sslmode', 'sslrootcert', 'ssl_min_protocol_version', 'channel_binding', 'allow_md5_auth', 'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout',
]);
/**
 * Supavisor pooler hosts (the same patterns as connection-manager.ts). One
 * pooler host serves the session lane (5432) and the transaction lane (6543)
 * of every project, and the project is part of the user name, so the same host
 * and user on another port is the same database. On any other host a port is
 * another server.
 */
export const POOLER_HOST = /(^|\.)pooler\.supabase\.com$/i;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** A database URL reduced to what decides which database a read sees: never the password, and query parameters only when they change what a statement sees. */
export interface DatabaseTarget {
  protocol: string;
  host: string;
  port: string;
  database: string;
  user: string;
  params: string;
}

/**
 * `env`: libpq variables fill what the URL leaves out. Every part is kept as the driver uses it (vendor/postgres
 * parseOptions): the path undecoded, the last value of a repeated parameter, the case of a Unix socket directory. A
 * target of several hosts (in the URL or PGHOST), each with or without its own port, is compared whole, with every such variable.
 */
export function databaseTarget(databaseUrl: string, env: Record<string, string | undefined> = {}): DatabaseTarget {
  let url: URL | null;
  try { url = new URL(databaseUrl); } catch { url = null; }
  const host = url?.hostname || env.PGHOST || '';
  if (!url || /,|%2c/i.test(host)) return { protocol: 'unparsed', host: sha256([databaseUrl, ...['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSERNAME', 'PGUSER'].map(name => env[name] ?? '')].join('\0')), port: '', database: '', user: '', params: '' };
  const params = Object.fromEntries([...url.searchParams].filter(([key]) => !DRIVER_URL_PARAMS.has(key)));
  const byName = Object.entries(params).sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const user = decodeURIComponent(url.username) || env.PGUSERNAME || env.PGUSER || '';
  return {
    protocol: url.protocol === 'postgres:' ? 'postgresql:' : url.protocol,
    host: /\/|%2f/i.test(host) ? host : host.toLowerCase(),
    port: url.port || env.PGPORT || '5432',
    database: url.pathname.length > 1 ? url.pathname : `/${env.PGDATABASE || user}`,
    user,
    params: new URLSearchParams(byName).toString(),
  };
}

/**
 * One string per database, the same for every spelling of its URL: host (any case), port (default filled in; the two
 * Supavisor lanes count as one), user, database name and session settings. Null when the URL cannot be read or names
 * several hosts. Two URLs that could reach different data never share it, so a doubtful difference stays a difference.
 */
export function databaseIdentity(databaseUrl: string, env: Record<string, string | undefined> = {}): string | null {
  let target: DatabaseTarget;
  try { target = databaseTarget(databaseUrl.trim(), env); } catch { return null; }
  if (target.protocol !== 'postgresql:') return null;
  const params = new URLSearchParams(target.params);
  params.delete('password');
  return JSON.stringify([target.host || 'localhost', POOLER_HOST.test(target.host) ? 'pooler' : target.port, target.user, target.database, params.toString()]);
}
