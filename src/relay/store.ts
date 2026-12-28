/**
 * Relay store factory.
 *
 * The relay's data never shares a database with the brain. The default (and
 * the only backend this build ships) is the standalone SQLite file. A
 * Postgres relay URL is checked against the brain's database and then refused
 * outright: there is no silent fallback to SQLite when Postgres was asked for.
 */
import { redactPgUrl } from '../core/url-redact.ts';
import { openSqliteRelayStore } from './store-sqlite.ts';
import { resolveDefaultRelayDbPath } from './store-sqlite-open.ts';
import type { RelayStore } from './types.ts';

export { resolveDefaultRelayDbPath, resolveDefaultRelayDir, RelayStoreSecurityError } from './store-sqlite-open.ts';
export { SqliteRelayStore } from './store-sqlite.ts';

export class RelayStoreConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayStoreConfigError';
  }
}

export interface OpenRelayStoreOptions {
  dbPath?: string;
  postgresUrl?: string;
  brainDatabaseUrl?: string;
  env?: Record<string, string | undefined>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

/** `host:port/database` of a Postgres URL, normalized for comparison; null when it is not one. */
function pgIdentity(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return null;
  const socketHost = url.searchParams.get('host');
  const host = (socketHost || url.hostname).toLowerCase();
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || url.searchParams.get('dbname') || decodeURIComponent(url.username) || 'postgres';
  return `${LOOPBACK_HOSTS.has(host) ? 'loopback' : host}:${url.port || url.searchParams.get('port') || '5432'}/${database}`;
}

export function openRelayStore(opts: OpenRelayStoreOptions = {}): RelayStore {
  if (opts.postgresUrl !== undefined && opts.postgresUrl !== '') {
    const relay = pgIdentity(opts.postgresUrl);
    if (relay === null) throw new RelayStoreConfigError(`Relay Postgres URL is not a postgres:// URL: ${redactPgUrl(opts.postgresUrl)}`);
    if (opts.brainDatabaseUrl && pgIdentity(opts.brainDatabaseUrl) === relay) {
      throw new RelayStoreConfigError(
        `Relay Postgres URL ${redactPgUrl(opts.postgresUrl)} points at the brain's own database; the relay store must live in a separate database`,
      );
    }
    throw new RelayStoreConfigError(
      `A Postgres relay store was requested (${redactPgUrl(opts.postgresUrl)}) but this build has no Postgres relay backend; ` +
        'refusing to fall back to SQLite. Unset GBRAIN_RELAY_POSTGRES_URL to use the standalone SQLite store',
    );
  }
  return openSqliteRelayStore(opts.dbPath ?? resolveDefaultRelayDbPath(opts.env));
}
