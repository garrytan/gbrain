import postgres from '#postgres';
import { addressMismatchError, addressOf } from '../pg-address.ts';
import { withPgTls } from '../pg-tls.ts';

type Pool = ReturnType<typeof postgres>;

const ADDRESS = Symbol('address the driver resolved');
type Remembering = { [ADDRESS]?: { pool: Pool; address: Record<string, unknown>; route: string } };

/** What decides where `pool` reads and writes: its address, and the startup settings that pick a server behind a pooler, a schema or a role. Postgres ignores the case of their names. */
function routeOf(pool: Pool): string {
  const settings = Object.entries(pool.options?.connection ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const);
  return JSON.stringify([addressOf(pool), settings.filter(([name]) => ['options', 'search_path', 'role', 'session_authorization'].includes(name))]);
}

/**
 * A copy of `config` that remembers where `pool` connects, as the driver resolved it. The driver fills the parts an
 * address leaves out from the PG variables each time a pool opens, so a reconnect that resolved them again could land
 * in another database. A part the address names is remembered as written, and a pooler picks the project by user name,
 * so the user belongs to it.
 */
export function rememberAddress<T extends object>(config: T, pool: Pool): T {
  return { ...config, [ADDRESS]: { pool, address: addressOf(pool), route: routeOf(pool) } };
}

/** Driver options that send a new pool where the pool of `config` connected; empty when it never connected. */
export function rememberedAddress(config: object | null | undefined): Record<string, unknown> {
  return (config as Remembering | null | undefined)?.[ADDRESS]?.address ?? {};
}

/** Where `url` leads now. */
const routeNow = (url: string): string => routeOf(postgres(url, withPgTls(url, {})));

/** Refuse a `config` whose address leads somewhere else now than when it was remembered. */
export function assertStillLeadsThere(config: { database_url?: string }): void {
  if (config.database_url && (config as Remembering)[ADDRESS]?.route !== routeNow(config.database_url)) throw addressMismatchError();
}

/** Refuse a shared `pool` that leads somewhere else than `config` did, or would now if it never connected. */
export function assertSameAddress(config: { database_url?: string } | null, pool: Pool): Pool {
  const before = (config as Remembering | null)?.[ADDRESS];
  if (before?.pool === pool) return pool;
  const expected = before?.route ?? (config?.database_url ? routeNow(config.database_url) : null);
  if (!expected || expected === routeOf(pool)) return pool;
  throw addressMismatchError();
}
