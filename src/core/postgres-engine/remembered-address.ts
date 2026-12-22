import type postgres from '#postgres';
import { GBrainError } from '../types.ts';

type Pool = ReturnType<typeof postgres>;

const ADDRESS = Symbol('address the driver resolved');
type Remembering = { [ADDRESS]?: { pool: Pool; address: Record<string, unknown> } };

function addressOf(pool: Pool): Record<string, unknown> {
  const { host, port, path, database, user } = (pool.options ?? {}) as unknown as Record<string, unknown>;
  return { host, port, path, database, user };
}

/**
 * A copy of `config` that remembers where `pool` connects, as the driver resolved it. The driver fills the parts an
 * address leaves out from the PG variables each time a pool opens, so a reconnect that resolved them again could land
 * in another database. A part the address names is remembered as written, and a pooler picks the project by user name,
 * so the user belongs to it.
 */
export function rememberAddress<T extends object>(config: T, pool: Pool): T {
  return { ...config, [ADDRESS]: { pool, address: addressOf(pool) } };
}

/** Driver options that send a new pool where the pool of `config` connected; empty when it never connected. */
export function rememberedAddress(config: object | null | undefined): Record<string, unknown> {
  return (config as Remembering | null | undefined)?.[ADDRESS]?.address ?? {};
}

/** Refuse a shared `pool` that leads somewhere else than the one `config` connected with. */
export function assertRememberedAddress(config: object | null, pool: Pool): Pool {
  const before = (config as Remembering | null)?.[ADDRESS];
  if (!before || before.pool === pool || JSON.stringify(before.address) === JSON.stringify(addressOf(pool))) return pool;
  throw new GBrainError(
    'Database connection address mismatch',
    'the shared connection was closed and opened again, and now leads to another host, port, database or user',
    "Name the host, port, database and user in the brain's address, then start gbrain again. Nothing was written to the other database",
    undefined,
    'database_url_mismatch',
  );
}
