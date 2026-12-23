import type postgres from '#postgres';
import { GBrainError } from './types.ts';

type Pool = ReturnType<typeof postgres>;

/** Driver options that name where a pool connects: host, port, socket path, database and user. */
export type Place = Record<string, unknown>;

/**
 * Where each address led the first time a connection to it opened in this process, and where the direct addresses that
 * belong to it led at that moment. No password is kept.
 */
const kept = new Map<string, { place: Place; beside: Map<string, Place> }>();

const NAMES_A_PLACE = ['host', 'hostname', 'port', 'path', 'database', 'db', 'user', 'username'];

/**
 * The address without its password, so a new password still belongs to the same address. The driver ends the password at
 * the last `@`. `postgres://` and `postgresql://` mean the same; an address without `//` names no host and stays as it is.
 */
export function addressKey(url: string): string {
  const [, login = '', rest] = /^postgres(?:ql)?:\/\/(?:([^/?#]*)@)?(.*)$/is.exec(url) ?? [];
  if (rest === undefined) return url;
  const user = login.split(':')[0];
  return user ? `//${user}@${rest}` : `//${rest}`;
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
 * once `pool` has connected: an address that never connected keeps nothing. `beside` holds where this brain's direct
 * addresses led when `pool` was created; only its own direct pools use them. A pool that was already opening while
 * another one with this address connected somewhere else is refused.
 */
export function keepAddress(url: string, pool: Pool, beside: Map<string, Place> = new Map()): void {
  const key = addressKey(url);
  const place = addressOf(pool);
  const first = kept.get(key);
  if (!first) { kept.set(key, { place, beside }); return; }
  if (JSON.stringify(first.place) !== JSON.stringify(place)) throw addressMismatchError();
  for (const [direct, led] of beside) if (!first.beside.has(direct)) first.beside.set(direct, led);
}

/**
 * `opts` with the place this address connected first. A direct address that never connected goes where it led when its
 * `main` address did. Options that name a place themselves stay as they are.
 */
export function atKeptAddress<T extends Record<string, unknown>>(url: string, opts: T, main?: string): T {
  if (NAMES_A_PLACE.some(name => opts[name])) return opts;
  const key = addressKey(url);
  const place = kept.get(key)?.place ?? (main === undefined ? undefined : kept.get(addressKey(main))?.beside.get(key));
  return place ? { ...opts, ...place } : opts;
}

/**
 * A first connection to the direct address `url` failed, or led to another database than its `main` address: read the
 * variables again next time. The check against the main connection still refuses another database.
 */
export function dropBeside(main: string, url: string): void {
  kept.get(addressKey(main))?.beside.delete(addressKey(url));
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
