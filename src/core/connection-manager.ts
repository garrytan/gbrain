/**
 * Connection Manager — route Postgres queries by query type (v0.30.1, Fix 1).
 *
 * Three pools, one decision: read() goes to the pooler (port 6543, fast,
 * many connections); ddl() and bulk() go to a direct connection (port 5432,
 * 30min statement_timeout, capped at 3 conns) so DDL doesn't time out on
 * the Supabase pooler's 2-min statement_timeout.
 *
 * The connection-manager is the URL-routing layer. It layers on top of
 * postgres.js's existing pool primitives + PostgresEngine.withReservedConnection.
 *
 *   ┌─────────────────────────────┐
 *   │ GBRAIN_DATABASE_URL         │   GBRAIN_DIRECT_DATABASE_URL (override)
 *   │ (pooler, port 6543)         │
 *   └────────┬────────────────────┘
 *            │
 *            ▼ auto-detect Supabase
 *   ┌──────────────┐    ┌──────────────┐
 *   │  read pool   │    │ direct pool  │
 *   │  size 10     │    │ size 3       │
 *   │  prepare:no  │    │ stmt 30min   │
 *   │  stmt 5min   │    │ idle 5min    │
 *   └──────────────┘    │ mwm 256MB    │
 *                       └──────────────┘
 *
 * Architectural notes:
 *  - INSTANCE-owned (T5 / X1 amendment): each PostgresEngine constructs its
 *    own ConnectionManager. Worker engines (cycle, sync) inherit the parent's
 *    via constructor option `parent`. transaction() clones share the parent's.
 *  - Lazy direct pool init via cached Promise<Sql> (A1): concurrent first
 *    callers await the same Promise, so no double-init.
 *  - Kill-switch (F1): GBRAIN_DISABLE_DIRECT_POOL=1 falls back to single-pool
 *    legacy path. With parent set, inherit parent's kill-switch state (A2).
 *  - Audit (F8): every acquire/release/error logs to connection-events.jsonl.
 *  - Non-Supabase passthrough: if URL isn't a Supabase pooler and no
 *    GBRAIN_DIRECT_DATABASE_URL override, ddl()/bulk() share the read pool.
 */

import postgres from '#postgres'
import { traceSqlOptions } from './sql-trace.ts';
import { ofDatabase } from './call-reach.ts';
import { postgresSecurityConnectError, withPgTls } from './pg-tls.ts';
import { gbrainApplicationName, readPoolPipelineOptions, transactionPipelineOptions, resolvePrepare, resolveSessionTimeouts, resolvePoolSize, resolveIdleTimeoutSeconds, resolveMaxLifetimeSeconds, resolveUrlConnectTimeout, resolveSharedTypes, resolveArrayTypes, endPoolBounded, poolHealthOptions, type PoolHealthHooks } from './db.ts';
import { redactPgUrl } from './url-redact.ts';
import { logConnectionEvent } from './connection-audit.ts';
import { directPoolProfile, type DirectPoolProfile } from './direct-pool-profile.ts';
import { deriveDirectUrl, deriveSessionPoolerUrl, isSupabasePoolerUrl } from './supabase-pooler-url.ts';
import { settingsConnectionOptions } from './embedded-engine.ts';
import { EXACT_JSON } from './exact-json.ts';
import { MainPoolCrossCheckError, isDirectDatabaseMismatch, verifyPoolsReachSameDatabase } from './postgres-engine/direct-route-crosscheck.ts';
import { addressKey, addressOf, atKeptAddress, dropBeside, keepAddress, type Place } from './pg-address.ts';

export { deriveDirectUrl, deriveSessionPoolerUrl, isSupabasePoolerUrl };

export type Sql = ReturnType<typeof postgres>;
/** What the direct pool's open probe read: its backend pid, the pids the driver held then, and the server it reached. */
export interface DirectProbe { pid: number; driverPids: number[] | null; database: string | null; systemIdentifier: string | null; postmasterStart: string | null }
const driverPids = (pool: Sql): unknown[] => [(pool as unknown as { backend_pids?: unknown }).backend_pids ?? []].flat();

export interface ConnectionManagerOpts {
  /** Primary URL — usually the pooler (port 6543) on Supabase. */
  url: string;
  /**
   * Override for the direct URL. When set, takes precedence over auto-derivation.
   * Sourced from GBRAIN_DIRECT_DATABASE_URL or explicit caller config.
   */
  directUrl?: string | null;
  /**
   * False for an engine opened from settings (engine-open.ts) and for a mounted brain (EngineConfig.mounted): the direct URL is `directUrl` alone (absent: none, or
   * the route a known pooler URL derives) and GBRAIN_DIRECT_DATABASE_URL is never read.
   */
  directUrlFromEnv?: boolean;
  /** True for an engine opened from settings: the direct pool passes every connection field explicitly, never PG* env. */
  settingsConnection?: boolean;
  /**
   * Inherit pools + kill-switch state from a parent manager (worker engines,
   * transaction clones). When set, this manager is a thin reference holder
   * and does NOT open its own pools.
   */
  parent?: ConnectionManager;
  /**
   * Read pool size override (defaults to resolvePoolSize() — 10 normally).
   */
  readPoolSize?: number;
  /**
   * Direct pool size override (defaults to GBRAIN_DIRECT_POOL_SIZE env or 3).
   */
  directPoolSize?: number;
  /**
   * When true, the read pool is owned by some other code (e.g. db.ts:connect's
   * module singleton). The connection manager will USE it via getReadPool but
   * not call .end() on disconnect(). Default false (we own both pools).
   */
  readPoolOwnedExternally?: boolean;
  /** #5730: told when the driver discards a pooled connection left inside a transaction. */
  onpoisoned?: (pool: 'read' | 'direct', status: string) => void;
  /** #6383: the driver's stuck-connection and build-failure reports, per pool (`onpoisoned` stays separate for its callers). */
  health?: (pool: 'read' | 'direct') => Omit<PoolHealthHooks, 'onpoisoned'>;
}

/** Default direct-pool size (P1 raised from 2 to 3). Override via env. */
export const DEFAULT_DIRECT_POOL_SIZE = 3;

/** DDL pool default statement_timeout (Fix 1). */
const DDL_STMT_TIMEOUT_MS = 30 * 60 * 1000; // 30min

/** DDL pool default idle-in-transaction timeout (Fix 1). */
const DDL_IDLE_TX_TIMEOUT_MS = 5 * 60 * 1000; // 5min

/** Bulk pool default maintenance_work_mem (P1). 256MB safe on Supabase. */
const BULK_MAINTENANCE_WORK_MEM = '256MB';

/** Supabase's pooler host in session mode (port 5432, or none named). */
function isSupabaseSessionPooler(url: string): boolean {
  try {
    const { hostname, port } = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://'));
    return hostname.endsWith('.pooler.supabase.com') && (port === '5432' || port === '');
  } catch {
    return false;
  }
}

/** True when the URL targets Supavisor transaction mode (port 6543). */
function isTransactionPoolerUrl(url: string): boolean {
  try {
    return new URL(url.replace(/^postgres(ql)?:\/\//, 'http://')).port === '6543';
  } catch {
    return false;
  }
}

/**
 * Resolve the direct-pool URL from an explicit/env override + the primary URL.
 *
 * A direct override still pointing at the TRANSACTION-mode pooler (port 6543,
 * usually a copy-paste of the primary URL) is a misconfiguration: the manager
 * would believe DDL/bulk work runs on a long-timeout direct connection while
 * still routing through Supavisor transaction mode (short timeouts, no
 * prepared statements). Normalize it via deriveDirectUrl. Session-mode pooler
 * URLs (pooler host, port 5432) pass through — they are a legitimate
 * direct-ish target when the db.<ref> host is unreachable.
 */
export function normalizeDirectUrl(primaryUrl: string, override?: string | null): string | null {
  const candidate = override ?? deriveDirectUrl(primaryUrl);
  if (!candidate) return null;
  if (!isTransactionPoolerUrl(candidate)) return candidate;
  return deriveDirectUrl(candidate) ?? deriveDirectUrl(primaryUrl);
}

const directUrlFromEnv = (): string | undefined => process.env.GBRAIN_DIRECT_DATABASE_URL;

/**
 * Where the direct addresses of the brain at `url` lead right now (#13736). The direct pool opens later than the main
 * one, so read this when the main pool is created and keep it with that address.
 */
export function directPlaces(url: string): Map<string, Place> {
  const places = new Map<string, Place>();
  for (const direct of [normalizeDirectUrl(url, directUrlFromEnv()), deriveSessionPoolerUrl(url)]) {
    if (!direct) continue;
    try { places.set(addressKey(direct), addressOf(postgres(direct, withPgTls(direct, {})))); }
    catch { /* The driver can't read this address; the direct pool reports that when something needs it. */ }
  }
  return places;
}

/**
 * Error codes that mean "the direct host is unreachable from this network"
 * (#1641). The auto-derived db.<ref>.supabase.co host is IPv6-only without
 * the paid IPv4 add-on, so ENOTFOUND/ECONNREFUSED here is expected on
 * IPv4-only networks — we fall back to the pooler instead of failing init.
 */
const NETWORK_UNREACHABLE_CODES = [
  'ENOTFOUND', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
  'ETIMEDOUT', 'CONNECT_TIMEOUT',
];

/** True when err looks like a network-unreachable failure (not auth/SQL). */
export function isNetworkUnreachableError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && NETWORK_UNREACHABLE_CODES.includes(code)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return NETWORK_UNREACHABLE_CODES.some(c => msg.includes(c));
}

/**
 * Read kill-switch state from env. Subordinate to parent manager's state
 * when present (A2 inheritance).
 */
export function readKillSwitchEnv(): boolean {
  return process.env.GBRAIN_DISABLE_DIRECT_POOL === '1' ||
    process.env.GBRAIN_DISABLE_DIRECT_POOL === 'true';
}

/**
 * Resolve direct pool size: explicit > env > the process profile's default
 * (3 for a resident process, 1 otherwise).
 */
export function resolveDirectPoolSize(explicit?: number): number {
  if (typeof explicit === 'number' && explicit > 0) return explicit;
  const raw = process.env.GBRAIN_DIRECT_POOL_SIZE;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 20) return parsed;
  }
  return directPoolProfile() === 'resident' ? DEFAULT_DIRECT_POOL_SIZE : 1;
}

export class ConnectionManager {
  private readonly opts: ConnectionManagerOpts;
  private _readPool: Sql | null = null;
  private _readPoolOwnedExternally: boolean;
  private _directInit: Promise<Sql | null> | null = null;
  private _directPool: Sql | null = null;
  private readonly _probes = new WeakMap<Sql, DirectProbe>();
  private _killSwitch: boolean;
  private _directUrl: string | null;
  private _isSupabase: boolean;
  /** #1915: true when _directUrl was auto-derived (no operator override) —
   *  only then may the unreachable-host path retry the session pooler. */
  private _directUrlAutoDerived = false;
  /** #1915: single-flight guard for the session-pooler retry. */
  private _sessionInit: Promise<Sql> | null = null;
  private _sessionFallbackLogged = false;
  /** #8478: bumped by disconnect() and retire(); a pool whose init began in an earlier epoch has no owner. */
  private _epoch = 0;

  constructor(opts: ConnectionManagerOpts) {
    this.opts = opts;
    this._readPoolOwnedExternally = opts.readPoolOwnedExternally === true;

    // A2: kill-switch resolution. Parent overrides env when present.
    if (opts.parent) {
      this._killSwitch = opts.parent.isKillSwitchActive();
      this._isSupabase = opts.parent.isSupabase();
      this._directUrl = opts.parent.resolveDirectUrl();
      this._directUrlAutoDerived = opts.parent.isDirectUrlAutoDerived();
      this._readPool = opts.parent.peekReadPool();
      this._readPoolOwnedExternally = true; // never end the parent's pool
    } else {
      this._killSwitch = readKillSwitchEnv();
      this._isSupabase = isSupabasePoolerUrl(opts.url);
      // Direct URL: explicit override > env > derive > null. Pooler-shaped
      // overrides are normalized to a real direct host (or dropped).
      const envOverride = opts.directUrlFromEnv === false ? undefined : directUrlFromEnv();
      const override = opts.directUrl ?? envOverride;
      this._directUrl = normalizeDirectUrl(opts.url, override);
      // #1915: an operator override is respected as-is — never second-guessed
      // with the session-pooler retry. Only auto-derived URLs may fall back.
      this._directUrlAutoDerived = override == null;
    }
  }

  /** Known poolers derive their route; other deployments require a valid explicit override. */
  /** Statements route through the direct pool. A one-shot command keeps it for schema DDL only (`ddl()`). */
  isDualPoolActive(): boolean {
    return directPoolProfile() !== 'one_shot' && this.isDirectRouteConfigured();
  }

  /** Direct DDL route is available (even on one-shot commands whose regular queries stay on the read pool). */
  hasDirectDdlRoute(): boolean { return this.isDirectRouteConfigured(); }

  /**
   * Open and verify the direct route reaches the same Postgres database as the main pool.
   * No-op when no direct route is configured. Throws `direct_database_mismatch` if the
   * direct route connects to a different database or cluster.
   */
  async verifyDirectRoute(opts?: { timeoutMs?: number; mutateKillSwitch?: boolean }): Promise<void> {
    if (!this.isDirectRouteConfigured() || this._directPool) return;
    const check = opts?.mutateKillSwitch === false
      ? this.probeDirectRouteWithoutKillSwitch()
      : this.getDirectPool().then(() => undefined);
    const timeoutMs = opts?.timeoutMs;
    if (typeof timeoutMs === 'number' && timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          check,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('direct_route_timeout'), { code: 'direct_route_timeout' })), timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
        check.catch(() => {}); // silent-read-ok: prevent unhandled rejection if timed-out init settles later
      }
      return;
    }
    await check;
  }

  /** Non-mutating direct-route probe (for unauthenticated /health?deep=1): never trips _killSwitch. */
  private async probeDirectRouteWithoutKillSwitch(): Promise<void> {
    if (this._directPool) return;
    const epoch = this._epoch;
    if (!this._directInit) {
      this._directInit = this.initDirectPool().then(pool => this.adoptDirectPool(pool, epoch)).catch(err => {
        if (this._epoch === epoch) this._directInit = null;
        throw err;
      });
    }
    try {
      await this._directInit;
    } catch (err) {
      if (err instanceof MainPoolCrossCheckError) throw err.cause;
      throw err;
    }
  }

  private isDirectRouteConfigured(): boolean {
    if (this._killSwitch || !this._directUrl) return false;
    if (this._isSupabase) return true;
    if (this._directUrlAutoDerived) return false;
    try { return ['postgres:', 'postgresql:'].includes(new URL(this._directUrl).protocol); }
    catch { return false; }
  }

  isSupabase(): boolean { return this._isSupabase; }
  isKillSwitchActive(): boolean { return this._killSwitch; }
  resolveDirectUrl(): string | null { return this._directUrl; }
  isDirectUrlAutoDerived(): boolean { return this._directUrlAutoDerived; }

  /**
   * Internal: peek at the read pool without forcing init. Used by parent
   * inheritance to share the same instance.
   */
  peekReadPool(): Sql | null { return this._readPool; }

  /** The direct pool when it is already open, else null; never opens it (the shadow seal reads its connections' pids). */
  peekDirectPool(): Sql | null { return this._directPool; }

  /** What the open direct pool's probe read (`initDirectPool`), else null; never opens it (recorded, not trusted by the shadow seal). */
  peekDirectProbe(): DirectProbe | null { return (this._directPool && this._probes.get(this._directPool)) ?? null; }

  /**
   * Set the read pool. Used by db.ts:connect or PostgresEngine.connect when
   * they own the pool externally (and connection-manager is just routing).
   */
  setReadPool(sql: Sql): void {
    this._readPool = sql;
    this._readPoolOwnedExternally = true;
  }

  /**
   * Get or lazily create the read pool. Honors `readPoolOwnedExternally` so
   * we don't double-create when db.ts:connect already owns the singleton.
   */
  async getReadPool(): Promise<Sql> {
    if (this._readPool) return this._readPool;
    if (this._readPoolOwnedExternally) {
      throw new Error('connection-manager: read pool marked as externally-owned but not provided');
    }
    const opts: Record<string, unknown> = {
      max: resolvePoolSize(this.opts.readPoolSize),
      idle_timeout: resolveIdleTimeoutSeconds(),
      connect_timeout: resolveUrlConnectTimeout(this.opts.url),
      // Explicit (matches the postgres.js implicit default; GBRAIN_POOL_MAX_LIFETIME_S overrides).
      max_lifetime: resolveMaxLifetimeSeconds(),
      types: { bigint: postgres.BigInt, json: EXACT_JSON },
      onnotice: process.env.GBRAIN_PG_NOTICES === '1' ? undefined : () => {},
      shared_types: resolveSharedTypes(this.opts.url),
      array_types: resolveArrayTypes(this.opts.url),
      ...readPoolPipelineOptions(this.opts.url),
      ...transactionPipelineOptions(this.opts.url),
    };
    const timeouts = resolveSessionTimeouts();
    Object.assign(opts, poolHealthOptions({ ...this.opts.health?.('read'), onpoisoned: (status: string) => this.opts.onpoisoned?.('read', status) }, timeouts.statement_timeout));
    if (Object.keys(timeouts).length > 0) opts.connection = timeouts;
    const prepare = resolvePrepare(this.opts.url);
    if (typeof prepare === 'boolean') opts.prepare = prepare;
    this._readPool = postgres(this.opts.url, traceSqlOptions(withPgTls(this.opts.url, opts), 'read'));
    logConnectionEvent({ pool: 'read', op: 'init' });
    return this._readPool;
  }

  /**
   * Acquire the read connection. Synchronous accessor — assumes read pool
   * is already initialized (matches existing engine.sql semantics).
   * Throws if pool not ready.
   */
  read(): Sql {
    if (!this._readPool) {
      throw new Error('connection-manager: read pool not initialized; call getReadPool() first or set externally');
    }
    return this._readPool;
  }

  /**
   * Acquire (and lazy-init) the direct DDL pool. The kill switch or an
   * unconfigured direct route returns the read pool (single-pool fallback).
   * A one-shot command still gets the direct pool here: schema DDL needs its
   * session advisory lock and long statement timeout.
   *
   * A1: lazy init wraps in a cached Promise<Sql> so concurrent first-callers
   * await the same init instead of racing two pool constructions.
   */
  async ddl(): Promise<Sql> {
    if (!this.isDirectRouteConfigured()) {
      return this.getReadPool();
    }
    return this.getDirectPool();
  }

  /**
   * Acquire the direct pool for a long-running BULK operation. Caller can
   * override the per-op timeout via SET LOCAL inside a sql.begin block.
   * Same pool as ddl(); the distinction is callsite intent (used by audit
   * + caller-side timeout SET LOCAL).
   */
  async bulk(_timeoutSeconds?: number): Promise<Sql> {
    if (!this.isDualPoolActive()) {
      return this.getReadPool();
    }
    return this.getDirectPool();
  }

  private async getDirectPool(): Promise<Sql> {
    if (this._directPool) return this._directPool;
    const epoch = this._epoch;
    // A1: cache the Promise so concurrent first callers await the same init.
    if (!this._directInit) {
      this._directInit = this.initDirectPool().then(pool => this.adoptDirectPool(pool, epoch)).catch(err => {
        // Reset cache on failure so next caller can retry.
        if (this._epoch === epoch) this._directInit = null;
        throw err;
      });
    }
    let pool: Sql | null;
    try {
      pool = await this._directInit;
    } catch (err) {
      // #8478: a manager closed while this init was in flight starts no fallback.
      if (this._epoch !== epoch) throw err;
      // #13130: never blame the direct route (or trip _killSwitch) when the main read pool failed during cross-check.
      if (err instanceof MainPoolCrossCheckError) throw err.cause;
      // #13418: a refused address is no outage, even when its text holds a network error's name.
      if (isDirectDatabaseMismatch(err)) throw err;
      // #1641: the derived direct host (db.<ref>.supabase.co) is IPv6-only
      // without Supabase's IPv4 add-on. On IPv4-only networks the direct
      // pool can never connect — permanently fall back to the read pool
      // (self-activating kill-switch) instead of failing init/migrations.
      // Non-network errors (auth, SQL) still throw: they mean misconfig,
      // not unreachability.
      if (isNetworkUnreachableError(err)) {
        // #1915: before the permanent read-pool fallback, retry ONCE against
        // the SESSION pooler (same host as the transaction pooler, port 5432).
        // It is IPv4-reachable and honors the direct pool's startup-parameter
        // timeouts, so DDL/bulk keep their 30min budget instead of dying on
        // the transaction pooler's ~8s statement_timeout (cold-start init
        // failures). Auto-derived URLs only — operator overrides are final.
        if (this._directUrlAutoDerived) {
          try {
            // Single-flight FIRST, URL-equality guard second: caller 1 of a
            // rejected _directInit mutates _directUrl to the session URL
            // before starting the retry, so a concurrent caller 2 that
            // checked `sessionUrl !== this._directUrl` first would see them
            // equal, skip the in-flight retry entirely, and trip the
            // read-pool kill-switch while caller 1's session pooler connects.
            if (this._sessionInit) {
              return await this._sessionInit;
            }
            const sessionUrl = deriveSessionPoolerUrl(this.opts.url);
            if (sessionUrl && sessionUrl !== this._directUrl) {
              const prevHost = this._directUrl ? this.hostOnly(this._directUrl) : 'unknown host';
              this._directUrl = sessionUrl;
              this._sessionInit = this.initDirectPool().then(p => this.adoptDirectPool(p, epoch));
              const p = await this._sessionInit;
              if (!this._sessionFallbackLogged) {
                this._sessionFallbackLogged = true;
                console.error(
                  `gbrain: direct connection to ${prevHost} unreachable; using the Supabase session pooler ` +
                  `(${this.hostOnly(sessionUrl)}) for DDL/bulk instead — long-timeout settings still apply. ` +
                  'Set GBRAIN_DIRECT_DATABASE_URL to override.',
                );
              }
              return p;
            }
          } catch (sessionErr) {
            if (this._epoch !== epoch || isDirectDatabaseMismatch(sessionErr)) throw sessionErr;
            // Session pooler also failed → fall through to the #1641
            // read-pool kill-switch below (the original behavior).
          }
        }
        const alreadyWarned = this._killSwitch;
        this._killSwitch = true;
        const msg = err instanceof Error ? err.message : String(err);
        if (!alreadyWarned) console.error(
          `gbrain: direct connection to ${this._directUrl ? this.hostOnly(this._directUrl) : 'unknown host'} unreachable (${msg}); ` +
          'falling back to the pooler for DDL/bulk (long migrations may hit the pooler statement timeout). ' +
          'Set GBRAIN_DIRECT_DATABASE_URL to a reachable direct URL (e.g. the Session pooler, port 5432) or enable the Supabase IPv4 add-on; ' +
          'GBRAIN_DISABLE_DIRECT_POOL=1 silences this.',
        );
        return this.getReadPool();
      }
      throw err;
    }
    if (!pool) {
      // Defensive — initDirectPool should have thrown.
      throw new Error('connection-manager: direct pool init returned null');
    }
    return pool;
  }

  /** #8478: a pool that finished opening after disconnect() or retire() is ended here; nobody else holds it. */
  private async adoptDirectPool(pool: Sql, epoch: number): Promise<Sql> {
    if (this._epoch !== epoch) {
      await endPoolBounded(pool);
      throw ofDatabase(Object.assign(new Error('connection-manager: the direct pool finished opening after this manager was closed'), { code: 'CONNECTION_ENDED' }));
    }
    if (this._directUrl && this._readPool && !this.opts.settingsConnection) {
      try { keepAddress(this._directUrl, pool); } catch (err) { await endPoolBounded(pool); throw err; }
    }
    this._directPool = pool;
    return pool;
  }

  private async initDirectPool(): Promise<Sql> {
    if (!this._directUrl) {
      throw new Error('connection-manager: cannot init direct pool — no direct URL');
    }
    const size = resolveDirectPoolSize(this.opts.directPoolSize);
    const opts: Record<string, unknown> = {
      max: size,
      idle_timeout: resolveIdleTimeoutSeconds(),
      connect_timeout: resolveUrlConnectTimeout(this._directUrl),
      // Explicit (matches the postgres.js implicit default; GBRAIN_POOL_MAX_LIFETIME_S overrides).
      max_lifetime: resolveMaxLifetimeSeconds(),
      types: { bigint: postgres.BigInt, json: EXACT_JSON },
      // Always use prepared statements on the direct pool — no PgBouncer
      // here, so the prepare-cache invalidation issue doesn't apply.
      prepare: true,
      onnotice: this.resolveOnNotice(),
      onclose: () => { if (pool) this._probes.delete(pool); }, // any direct connection closed: nothing in this pool is proven again
      ...poolHealthOptions({ ...this.opts.health?.('direct'), onpoisoned: (status: string) => this.opts.onpoisoned?.('direct', status) }, String(DDL_STMT_TIMEOUT_MS)),
      shared_types: resolveSharedTypes(this._directUrl),
      array_types: resolveArrayTypes(this._directUrl),
      // Apply DDL session GUCs as connection startup parameters (durable
      // through any intermediary pooling layer, same trick as
      // resolveSessionTimeouts).
      connection: {
        statement_timeout: String(DDL_STMT_TIMEOUT_MS),
        idle_in_transaction_session_timeout: String(DDL_IDLE_TX_TIMEOUT_MS),
        maintenance_work_mem: BULK_MAINTENANCE_WORK_MEM,
        application_name: gbrainApplicationName(),
      },
    };
    const t0 = Date.now();
    let pool: Sql | null = null;
    let directOpts: Record<string, unknown> = opts;
    try {
      if (this._readPool && this._directUrl === this.opts.url) Object.assign(opts, addressOf(this._readPool));
      directOpts = this.opts.settingsConnection ? { ...opts, ...settingsConnectionOptions(this._directUrl) } : atKeptAddress(this._directUrl, opts, this.opts.url);
      pool = postgres(this._directUrl, traceSqlOptions(withPgTls(this._directUrl, directOpts), 'direct'));
      // Probe to validate connectivity early. It also records which backend and server it reached (peekDirectProbe); the
      // shadow seal trusts none of it until the driver proves each socket. A server identity the role may not read leaves
      // those fields null and opens the pool all the same. A login that may not run pg_backend_pid() or current_database()
      // opens it with SELECT 1 and records no probe (the lane owner's ruling readiness-10635:1602-PST); the seal checks
      // every direct connection as any other either way.
      // Only a statement the server denies (42501 or 42883 at severity ERROR) falls back; any other error (a login refused at
      // startup, which is FATAL, a lost connection, a timeout) rejects the open unchanged, as the plain SELECT 1 probe did.
      const denied = <T>(next: () => Promise<T>) => (err: unknown) => { const e = err as { code?: unknown; severity?: unknown; severity_local?: unknown } | null; if ((e?.code === '42501' || e?.code === '42883') && (e.severity ?? e.severity_local) === 'ERROR') return next(); throw err; };
      const [can] = await pool`SELECT pg_backend_pid() AS pid, current_database()::text AS db, has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE') AS can`.catch(denied(() => pool!`SELECT pg_backend_pid() AS pid, current_database()::text AS db`.catch(denied(() => pool!`SELECT 1`.then(() => []))))); // silent-read-ok: a denied privilege check leaves the direct pool unproven
      const before = driverPids(pool);
      const [row] = can?.can ? await pool`SELECT pg_backend_pid() AS pid, current_database()::text AS db, (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS sysid, extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS started`.catch(denied(async () => [can])) : [can]; // silent-read-ok: a denied identity read leaves the direct pool unproven
      const held = [before, driverPids(pool)].every((p) => p.length === 1 && p[0] === Number(row?.pid)); // one connection, the one that read it all
      if (row) this._probes.set(pool, { pid: Number(row?.pid), driverPids: held ? [Number(row?.pid)] : null, database: row?.db ?? null, systemIdentifier: row?.sysid ?? null, postmasterStart: row?.started ?? null });
      // #13130: prove the direct pool reaches the exact same database as the read pool before any DDL or consumer claims run.
      if (this._readPool && this._directUrl && this._directUrl !== this.opts.url) {
        await verifyPoolsReachSameDatabase(this._readPool, pool, {
          mainTarget: redactPgUrl(this.opts.url),
          directTarget: redactPgUrl(this._directUrl),
          requireServerProof: true,
        });
      }
      logConnectionEvent({
        pool: 'ddl',
        op: 'init',
        duration_ms: Date.now() - t0,
        host: this._directUrl ? this.hostOnly(this._directUrl) : undefined,
      });
      return pool;
    } catch (err) {
      // Don't leak the failed pool's sockets/timers (#1641 fallback keeps
      // the process running afterward).
      if (pool) await endPoolBounded(pool);
      if (this._directUrl) dropBeside(this.opts.url, this._directUrl);
      logConnectionEvent({
        pool: 'ddl',
        op: 'error',
        duration_ms: Date.now() - t0,
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      throw (this._directUrl ? await postgresSecurityConnectError(this._directUrl, err, directOpts) : null) ?? err;
    }
  }

  private resolveOnNotice(): (() => void) | undefined {
    return process.env.GBRAIN_PG_NOTICES === '1' ? undefined : () => {};
  }

  /**
   * Open a dedicated single-connection direct client for long-running out-of-tx DDL
   * (e.g. CREATE/DROP INDEX CONCURRENTLY) so `ddl()` (max=1 on non-resident CLI commands)
   * stays free for cycle-lock heartbeats and `pg_cancel_backend` abort signals.
   * Returns null when only a transaction-mode pooler is available. `statementTimeoutMs` replaces the route's own limit (0: none).
   * `ownSession`: the address keeps one backend per client, so a session SET reaches no one else.
   */
  async openDedicatedDdlClient(
    clientOpts?: { skipStartupWorkMem?: boolean; statementTimeoutMs?: number },
  ): Promise<{ sql: Sql; close: () => Promise<void>; startupWorkMem?: boolean; ownSession: boolean } | null> {
    const targetPool = await this.ddl();
    if (targetPool.options?.prepare === false) return null;
    const useDirect = this.isDirectRouteConfigured() && Boolean(this._directUrl);
    const injectWorkMem = useDirect && !clientOpts?.skipStartupWorkMem;
    const targetUrl = useDirect ? this._directUrl! : this.opts.url;
    if (!targetUrl) return null;
    const opts: Record<string, unknown> = {
      max: 1,
      idle_timeout: 5,
      connect_timeout: resolveUrlConnectTimeout(targetUrl),
      max_lifetime: resolveMaxLifetimeSeconds(),
      types: { bigint: postgres.BigInt, json: EXACT_JSON },
      onnotice: this.resolveOnNotice(),
      shared_types: resolveSharedTypes(targetUrl),
      array_types: resolveArrayTypes(targetUrl),
    };
    if (useDirect) {
      opts.prepare = true;
      opts.connection = {
        statement_timeout: String(clientOpts?.statementTimeoutMs ?? DDL_STMT_TIMEOUT_MS),
        idle_in_transaction_session_timeout: String(DDL_IDLE_TX_TIMEOUT_MS),
        ...(injectWorkMem ? { maintenance_work_mem: BULK_MAINTENANCE_WORK_MEM } : {}),
        application_name: gbrainApplicationName(),
      };
    } else {
      // Single-URL deployments may point at a generic PgBouncer that rejects
      // maintenance_work_mem as a startup parameter (08P01); mirror getReadPool()
      // while preserving application_name (accepted by PgBouncer by default).
      const timeouts = resolveSessionTimeouts();
      const limit = clientOpts?.statementTimeoutMs === undefined ? {} : { statement_timeout: String(clientOpts.statementTimeoutMs) };
      opts.connection = { ...timeouts, ...limit, application_name: gbrainApplicationName() };
      const prepare = resolvePrepare(targetUrl);
      if (typeof prepare === 'boolean') opts.prepare = prepare;
    }
    Object.assign(opts, addressOf(targetPool));
    const directOpts = this.opts.settingsConnection ? { ...opts, ...settingsConnectionOptions(targetUrl) } : opts;
    const client = postgres(targetUrl, traceSqlOptions(withPgTls(targetUrl, directOpts), 'direct'));
    return { sql: client, close: () => endPoolBounded(client), startupWorkMem: injectWorkMem, ownSession: useDirect || isSupabaseSessionPooler(targetUrl) };
  }

  /**
   * SELECT 1 latency probe on each pool. Used by doctor's connection_routing
   * check + healthCheck() in the gateway.
   */
  async healthCheck(): Promise<{ read: number | null; direct: number | null }> {
    const result: { read: number | null; direct: number | null } = { read: null, direct: null };
    try {
      const t0 = Date.now();
      const pool = await this.getReadPool();
      await pool`SELECT 1`;
      result.read = Date.now() - t0;
    } catch { /* leave null */ }
    if (this.isDualPoolActive()) {
      try {
        const t0 = Date.now();
        const pool = await this.getDirectPool();
        await pool`SELECT 1`;
        result.direct = Date.now() - t0;
      } catch { /* leave null */ }
    }
    return result;
  }

  /**
   * Disconnect pools we own. Read pool stays alive if marked externally owned
   * (db.ts singleton path). Direct pool is always ours.
   */
  async disconnect(): Promise<void> {
    // #1972: end both pools concurrently with a gbrain-owned hard bound, so the
    // per-pool drains don't STACK (sequential 2s waits → ~4-6s once the
    // instance/module pool is added downstream) and neither can hang teardown
    // past the CLI's 10s force-exit. endPoolBounded never throws.
    const ends: Promise<void>[] = [];
    this._epoch++;
    this._sessionInit = null;
    this._directInit = null;
    if (this._directPool) {
      ends.push(endPoolBounded(this._directPool));
      this._directPool = null;
    }
    if (this._readPool && !this._readPoolOwnedExternally) {
      ends.push(endPoolBounded(this._readPool));
      this._readPool = null;
    }
    await Promise.all(ends);
  }

  /** Ends a manager a reconnect superseded once its in-flight work finishes, with no hard bound (a long hold such as CREATE INDEX CONCURRENTLY completes). */
  retire(): void {
    const pools = [this._directPool, this._readPoolOwnedExternally ? null : this._readPool];
    this._epoch++;
    this._sessionInit = null;
    this._directPool = null;
    this._directInit = null;
    this._readPool = null;
    for (const pool of pools) pool?.end().catch(() => {});
  }

  /**
   * Diagnostic snapshot for doctor / get_health surfaces.
   */
  describeMode(): {
    mode: 'split' | 'single (kill-switch)' | 'single (non-supabase)' | 'single (no-direct-url)' | 'single (one-shot command)';
    direct_host?: string;
    kill_switch_active: boolean;
    direct_pool_size: number;
    direct_profile: DirectPoolProfile;
  } {
    let mode: 'split' | 'single (kill-switch)' | 'single (non-supabase)' | 'single (no-direct-url)' | 'single (one-shot command)';
    if (this.isDualPoolActive()) mode = 'split';
    else if (this.isDirectRouteConfigured()) mode = 'single (one-shot command)';
    else if (this._killSwitch && (this._isSupabase || this._directUrl)) mode = 'single (kill-switch)';
    else if (!this._isSupabase) mode = 'single (non-supabase)';
    else mode = 'single (no-direct-url)';
    return {
      mode,
      direct_host: this._directUrl ? this.hostOnly(this._directUrl) : undefined,
      kill_switch_active: this._killSwitch,
      direct_pool_size: resolveDirectPoolSize(this.opts.directPoolSize),
      direct_profile: directPoolProfile(),
    };
  }

  private hostOnly(url: string): string {
    // Redact creds first, then strip everything except host:port for doctor display.
    const redacted = redactPgUrl(url);
    try {
      const parsed = new URL(redacted.replace(/^postgres(ql)?:\/\//, 'http://'));
      return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
    } catch {
      return redacted;
    }
  }
}
