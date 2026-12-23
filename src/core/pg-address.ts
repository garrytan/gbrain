import type postgres from '#postgres';
import { GBrainError } from './types.ts';

type Pool = ReturnType<typeof postgres>;

/** Where each address led the first time a connection to it opened in this process. No password is kept. */
const kept = new Map<string, Record<string, unknown>>();

const NAMES_A_PLACE = ['host', 'hostname', 'port', 'path', 'database', 'db', 'user', 'username'];

/** The address without its password, so a new password still belongs to the same address. */
function addressKey(url: string): string {
  return url.replace(/^([^:/?#]+:\/\/[^:@/?#]*):[^@/?#]*@/, '$1@');
}

/** Driver options for where `pool` connects, as the driver resolved them. A `?database=` or `?user=` in the address wins, an empty one too. */
export function addressOf(pool: Pool): Record<string, unknown> {
  const { host, port, path, database, user, connection } = (pool.options ?? {}) as unknown as Record<string, unknown>;
  const startup = (connection ?? {}) as Record<string, unknown>;
  return { host, port, path, database: startup.database ?? database, user: startup.user ?? user };
}

/**
 * Keep where `pool` connected, for every later pool with the same address (#13736). The driver fills the parts an
 * address leaves out from the PG variables each time a pool opens, and those can change while gbrain runs. Call it only
 * once `pool` has connected: an address that never connected keeps nothing. A pool that was already opening while
 * another one with this address connected somewhere else is refused.
 */
export function keepAddress(url: string, pool: Pool): void {
  const key = addressKey(url);
  const address = addressOf(pool);
  const first = kept.get(key);
  if (!first) kept.set(key, address);
  else if (JSON.stringify(first) !== JSON.stringify(address)) throw addressMismatchError();
}

/** `opts` with the place this address connected first. Options that name a place themselves stay as they are. */
export function atKeptAddress<T extends Record<string, unknown>>(url: string, opts: T): T {
  const address = kept.get(addressKey(url));
  return !address || NAMES_A_PLACE.some(name => opts[name]) ? opts : { ...opts, ...address };
}

export function addressMismatchError(): GBrainError {
  return new GBrainError(
    'Database connection address mismatch',
    'the shared connection leads to another host, port, database or user than this brain, or has other startup options, because the address of the brain leaves one out and a PG variable changed, or because the connection was opened again',
    "Name the host, port, database and user in the brain's address, then start gbrain again",
    undefined,
    'database_url_mismatch',
  );
}
