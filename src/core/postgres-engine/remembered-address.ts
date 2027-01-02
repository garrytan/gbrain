import postgres from '#postgres';
import { ofDatabase } from '../call-reach.ts';
import { GBrainError } from '../types.ts';
import { addressMismatchError, addressOf } from '../pg-address.ts';
import { withPgTls } from '../pg-tls.ts';

type Pool = ReturnType<typeof postgres>;

const ADDRESS = Symbol('address the driver resolved');
type Remembering = { [ADDRESS]?: { pool: Pool; address: Record<string, unknown>; route: string } };

/** What decides where `pool` reads and writes: its address, and the startup settings that pick a server behind a pooler, a schema or a role. Postgres ignores the case of their names. */
export function routeOf(pool: Pool): string {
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

/** Where `config` leads: where it connected before, or where a pool with these driver options would connect now. */
export function routeFor(config: { database_url?: string } | null, opts: Record<string, unknown> = {}): string | null {
  return (config as Remembering | null)?.[ADDRESS]?.route ?? (config?.database_url ? routeOf(postgres(config.database_url, withPgTls(config.database_url, opts))) : null);
}

/**
 * The one place an engine belongs to: where it connected first, or is connecting now. A connect that leads somewhere else
 * is refused, because work still running on the engine, or a retry of it, would then reach the other database (#13736).
 * An engine whose connect failed can go elsewhere only if nobody asked it for its connection meanwhile.
 */
export class EngineHome {
  private route: string | null = null;
  private connecting = 0;
  private used = false;
  private reached = false;
  private asked = false;
  /** A worker's connection is open, but hasn't shown yet that it reached the database of its brain. */
  proving = false;

  async connect(leadsTo: () => string | null, open: () => Promise<void>): Promise<void> {
    this.used = true;
    if (!this.connecting && !this.reached && !this.asked) this.route = null;
    let route: string | null;
    try { route = leadsTo(); } catch (error) { this.route ??= 'an address that could not be read'; throw error; }
    this.assertLeadsHere(route);
    this.route ??= route;
    this.connecting++;
    try {
      await open();
      this.reached = true;
    } finally {
      if (--this.connecting === 0) this.proving = false;
    }
  }

  /**
   * The engine's `own` connection, or null if it may use the main one. Once connect was called, that is only the case
   * after it succeeded. A worker's own connection waits until it has shown where it leads.
   */
  connectionFor(own: Pool | null): Pool | null {
    if (!this.used || (this.reached && !this.proving)) return own;
    this.asked = true;
    if (own && !this.proving) return own;
    throw ofDatabase(new GBrainError('No database connection', 'connect() of this engine has not finished, or it failed', 'Wait for connect(). If it failed, fix the error it reported, then connect again'));
  }

  assertLeadsHere(route: string | null): void {
    if (!this.route || !route || this.route === route) return;
    throw new GBrainError(
      'This engine belongs to another database',
      'it connected, or was asked to while something already used it, to another host, port, database or user, or with other startup options',
      'Create a new engine for the other database',
      undefined,
      'database_url_mismatch',
    );
  }
}

/** Refuse a shared `pool` that leads somewhere else than `config` did, or would now if it never connected. */
export function assertSameAddress(config: { database_url?: string } | null, pool: Pool): Pool {
  const before = (config as Remembering | null)?.[ADDRESS];
  if (before?.pool === pool) return pool;
  const expected = routeFor(config);
  if (!expected || expected === routeOf(pool)) return pool;
  throw addressMismatchError();
}
