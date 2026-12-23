import postgres from '#postgres';
import { addressMismatchError, addressOf } from '../pg-address.ts';
import { withPgTls } from '../pg-tls.ts';

type Pool = ReturnType<typeof postgres>;

const ADDRESS = Symbol('address the driver resolved');
type Remembering = { [ADDRESS]?: { pool: Pool; route: string } };

/** What decides where `pool` reads and writes: its address, and the startup settings that pick a server behind a pooler, a schema or a role. Postgres ignores the case of their names. */
function routeOf(pool: Pool): string {
  const settings = Object.entries(pool.options?.connection ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const);
  return JSON.stringify([addressOf(pool), settings.filter(([name]) => ['options', 'search_path', 'role', 'session_authorization'].includes(name))]);
}

/** A copy of `config` that remembers where `pool` leads, so the engine notices when the shared connection was opened again somewhere else. */
export function rememberAddress<T extends object>(config: T, pool: Pool): T {
  return { ...config, [ADDRESS]: { pool, route: routeOf(pool) } };
}

/** Refuse a shared `pool` that leads somewhere else than `config` did, or would now if it never connected. */
export function assertSameAddress(config: { database_url?: string } | null, pool: Pool): Pool {
  const before = (config as Remembering | null)?.[ADDRESS];
  if (before?.pool === pool) return pool;
  const expected = before?.route ?? (config?.database_url ? routeOf(postgres(config.database_url, withPgTls(config.database_url, {}))) : null);
  if (!expected || expected === routeOf(pool)) return pool;
  throw addressMismatchError();
}
