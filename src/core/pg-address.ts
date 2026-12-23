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

type Env = Record<string, string | undefined>;

/**
 * Variables the driver reads for the parts an address leaves out. Once gbrain has read them for a connection it no
 * longer sets them from its own `.env` file, so any later change is the program's. What the file still adds is kept in
 * `late`, for addresses that never connected.
 */
const PLACE_VARIABLES = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGUSERNAME'];
const late = new Map<string, string>();
let placeRead = false;

/** Whether `key` from gbrain's `.env` file came too late for `process.env`. The first value stays, as it would there. */
export function keepLateVariable(key: string, value: string): boolean {
  if (!placeRead || !PLACE_VARIABLES.includes(key)) return false;
  if (!late.has(key)) late.set(key, value);
  return true;
}

export function __forgetLateVariablesForTests(): void {
  late.clear();
  placeRead = false;
}

/** Where the driver goes with `env` and the variables the `.env` file added late. The driver prefers PGUSERNAME to PGUSER, so either one in `env` settles the user. */
function placeWithLate(now: () => Pool, env: Env): Place {
  const added = [...late].filter(([key]) => !(key in env) && !(key.startsWith('PGUSER') && ('PGUSER' in env || 'PGUSERNAME' in env)));
  Object.assign(env, Object.fromEntries(added));
  try { return addressOf(now()); } finally { for (const [key] of added) delete env[key]; }
}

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
 * `opts` with the place this address connected first, for a connection that belongs to a brain already open. A direct
 * address that never connected goes where it led when its `main` address did. Options that name a place themselves stay
 * as they are.
 */
export function atKeptAddress<T extends Record<string, unknown>>(url: string, opts: T, main?: string): T {
  if (namesAPlace(opts)) return opts;
  const key = addressKey(url);
  const place = kept.get(key)?.place ?? (main === undefined ? undefined : kept.get(addressKey(main))?.beside.get(key));
  return place ? { ...opts, ...place } : opts;
}

const namesAPlace = (opts: Record<string, unknown>): boolean => NAMES_A_PLACE.some(name => opts[name]);

/**
 * `opts` for a connection opened from its address alone; `now` opens it with the PG variables in `env`. If the address
 * already connected in this process and leads somewhere else now, a program changed a variable. It's unclear which brain
 * is meant, so neither is opened.
 */
export function atUnchangedAddress<T extends Record<string, unknown>>(url: string, opts: T, now: () => Pool, env: Env): T {
  placeRead = true;
  if (namesAPlace(opts)) return opts;
  const place = kept.get(addressKey(url))?.place;
  if (!place) return late.size ? { ...opts, ...placeWithLate(now, env) } : opts;
  const same = (other: Place) => JSON.stringify(other) === JSON.stringify(place);
  const today = addressOf(now());
  if (!same(today) && !same(placeWithLate(now, env))) throw addressChangedError(place, today);
  return { ...opts, ...place };
}

/** `host:port/database as user`, without a password. */
function written({ host, port, path, database, user }: Place): string {
  const hosts = [host].flat().map((name, i) => `${name || 'localhost'}:${[port].flat()[i] ?? [port].flat()[0]}`);
  return `${path || hosts.join(',')}/${database} as ${user}`;
}

function addressChangedError(before: Place, now: Place): GBrainError {
  return new GBrainError(
    'Database connection address mismatch',
    `the brain's address first connected to ${written(before)}, and now leads to ${written(now)}, because it leaves a part out and a PG variable changed`,
    'Put the host, port, database and user in the address of each brain. To move this brain instead, restart gbrain',
    undefined,
    'database_url_mismatch',
  );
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
