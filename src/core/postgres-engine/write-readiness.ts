/**
 * Honest fresh-connection write-readiness probe for Postgres (#12932).
 *
 * Why a pooled `SELECT 1` alone is not enough:
 * Postgres checks passwords only when a NEW connection authenticates. After a
 * short-lived token (RDS/Aurora IAM) expires or a password rotates, already-open
 * pooled connections continue answering reads while every new connection and
 * write fails with `28P01` or `POSTGRES_PASSWORD_REFRESH_FAILED`.
 *
 * This probe explicitly verifies three distinct layers on a fresh, short-lived
 * `max: 1` connection that is deterministically closed on exit:
 *   (i)   fresh_auth           — a brand-new connection authenticates with the live credential source
 *   (ii)  transaction_writable — `BEGIN READ WRITE` succeeds with `pg_is_in_recovery() = false`
 *   (iii) app_writable         — write privileges on `public.pages` / `public.config` plus a
 *                                zero-row rolled-back DML check (`UPDATE public.config ... WHERE false`)
 *                                leaving ZERO persistent mutations and ZERO sequence increments.
 *
 * Anti-storm safeguards:
 * - Single-flight per monitor: concurrent `/health?deep=1` requests share one in-flight probe.
 * - Bounded short cooldown cache (`GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS`, default 2000 ms healthy /
 *   <=250 ms unhealthy) prevents rapid sequential polling from opening a connection per request.
 * - Immediate invalidation on password refresh failure or engine reconnect prevents stale 200s.
 * - Deterministic `ROLLBACK` + `reserved.release()` + `endPoolBounded(probe)` teardown in `finally`.
 */
import postgres from '#postgres';
import { withPgTls } from '../pg-tls.ts';
import { isPgPasswordRefreshError, withPgPassword, type PgPasswordSourceConfig } from '../pg-password.ts';
import { settingsConnectionOptions } from '../embedded-engine.ts';
import { endPoolBounded } from '../db.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { redactUrlsInText } from '../url-redact.ts';

export type WriteReadinessFailure =
  | 'auth_failed'
  | 'password_refresh_failed'
  | 'read_only'
  | 'privilege_denied'
  | 'connect_failed'
  | 'timeout';

export interface WriteReadinessReport {
  /** (i) Brand-new connection authenticated with live credentials. */
  fresh_auth: boolean;
  /** (ii) Fresh connection entered BEGIN READ WRITE with pg_is_in_recovery() = false. */
  transaction_writable: boolean;
  /** (iii) Application write privileges + rolled-back zero-mutation DML check; null when schema is not initialized yet. */
  app_writable: boolean | null;
  /** True when answered from the bounded anti-storm cooldown cache. */
  cached: boolean;
  /** Elapsed ms of the underlying fresh probe. */
  probe_ms: number;
  /** Non-secret failure category when unhealthy. */
  failure?: WriteReadinessFailure;
}

export type WriteReadinessOutcome =
  | { ok: true; report: WriteReadinessReport }
  | {
      ok: false;
      reason: 'auth_failed' | 'write_unavailable' | 'timeout' | 'error';
      error_description: string;
      report: WriteReadinessReport;
    };

export interface WriteReadinessTarget {
  url: string;
  passwordConfig?: PgPasswordSourceConfig;
  settingsConnection?: boolean;
  cooldownMs?: number;
}

export const WRITE_READINESS_COOLDOWN_ENV = 'GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS';
export const DEFAULT_WRITE_READINESS_COOLDOWN_MS = 2_000;
const MAX_COOLDOWN_MS = 30_000;

export function resolveWriteReadinessCooldownMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return Math.max(0, Math.min(Math.round(override), MAX_COOLDOWN_MS));
  }
  const raw = process.env[WRITE_READINESS_COOLDOWN_ENV]?.trim();
  if (!raw) return DEFAULT_WRITE_READINESS_COOLDOWN_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_WRITE_READINESS_COOLDOWN_MS;
  return Math.min(Math.round(n), MAX_COOLDOWN_MS);
}

interface ProbeRow {
  in_recovery: boolean;
  tx_read_only: string;
  has_pages: boolean;
  has_config: boolean;
  can_write_pages: boolean | null;
  can_write_config: boolean | null;
}

// engine-sql-ok: Postgres-only fresh-connection write-readiness catalog check (pg_is_in_recovery / has_table_privilege), no PGLite equivalent
const WRITE_CHECK_SQL = `
  SELECT
    pg_is_in_recovery() AS in_recovery,
    current_setting('transaction_read_only') AS tx_read_only,
    to_regclass('public.pages') IS NOT NULL AS has_pages,
    to_regclass('public.config') IS NOT NULL AS has_config,
    CASE WHEN to_regclass('public.pages') IS NOT NULL
      THEN has_table_privilege(current_user, 'public.pages', 'INSERT')
       AND has_table_privilege(current_user, 'public.pages', 'UPDATE')
       AND (
         to_regclass('public.page_generation_clock_seq') IS NULL
         OR has_sequence_privilege(current_user, 'public.page_generation_clock_seq', 'USAGE')
       )
      ELSE NULL
    END AS can_write_pages,
    CASE WHEN to_regclass('public.config') IS NOT NULL
      THEN has_table_privilege(current_user, 'public.config', 'INSERT')
       AND has_table_privilege(current_user, 'public.config', 'UPDATE')
      ELSE NULL
    END AS can_write_config
`;

function safeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown');
  return redactUrlsInText(redactConnectionInfo(raw)).replace(/\s+/g, ' ').slice(0, 200);
}

function errorCodeOf(err: unknown): string {
  return typeof (err as { code?: unknown } | null)?.code === 'string'
    ? (err as { code: string }).code
    : '';
}

function classifyFailure(
  err: unknown,
  stage: 'auth' | 'tx' | 'app',
  probeMs: number,
): Extract<WriteReadinessOutcome, { ok: false }> {
  const code = errorCodeOf(err);
  const msg = safeErrorText(err);

  if (isPgPasswordRefreshError(err)) {
    return {
      ok: false,
      reason: 'auth_failed',
      error_description: `Deep health write-readiness probe failed: ${err.message}; surviving pooled reads may still succeed while new connections and writes cannot authenticate`,
      report: {
        fresh_auth: false,
        transaction_writable: false,
        app_writable: false,
        cached: false,
        probe_ms: probeMs,
        failure: 'password_refresh_failed',
      },
    };
  }

  if (code === '28P01' || code === '28000' || /password authentication failed/i.test(msg)) {
    return {
      ok: false,
      reason: 'auth_failed',
      error_description: `Deep health write-readiness probe failed: fresh connection authentication failed (${code || 'auth_failed'}); surviving pooled reads may still succeed while new connections and writes cannot authenticate`,
      report: {
        fresh_auth: false,
        transaction_writable: false,
        app_writable: false,
        cached: false,
        probe_ms: probeMs,
        failure: 'auth_failed',
      },
    };
  }

  if (code === '25006' || (code === '0A000' && /read-write mode during recovery/i.test(msg))) {
    return {
      ok: false,
      reason: 'write_unavailable',
      error_description: 'Deep health write-readiness probe failed: database is read-only (in recovery or read-only transaction)',
      report: {
        fresh_auth: stage !== 'auth',
        transaction_writable: false,
        app_writable: false,
        cached: false,
        probe_ms: probeMs,
        failure: 'read_only',
      },
    };
  }

  if (code === '42501') {
    return {
      ok: false,
      reason: 'write_unavailable',
      error_description: 'Deep health write-readiness probe failed: database role lacks required write privileges',
      report: {
        fresh_auth: true,
        transaction_writable: stage !== 'tx',
        app_writable: false,
        cached: false,
        probe_ms: probeMs,
        failure: 'privilege_denied',
      },
    };
  }

  if (msg === 'health_timeout' || code === 'CONNECT_TIMEOUT' || code === '57014') {
    return {
      ok: false,
      reason: 'timeout',
      error_description: `Deep health write-readiness probe timed out after ${probeMs} ms`,
      report: {
        fresh_auth: stage !== 'auth',
        transaction_writable: stage === 'app',
        app_writable: false,
        cached: false,
        probe_ms: probeMs,
        failure: 'timeout',
      },
    };
  }

  return {
    ok: false,
    reason: 'error',
    error_description: `Deep health write-readiness probe failed: ${msg}`,
    report: {
      fresh_auth: stage !== 'auth',
      transaction_writable: stage === 'app',
      app_writable: false,
      cached: false,
      probe_ms: probeMs,
      failure: 'connect_failed',
    },
  };
}

export class PostgresWriteReadinessMonitor {
  private inFlight: Promise<WriteReadinessOutcome> | null = null;
  private cached: { outcome: WriteReadinessOutcome; expiresAt: number } | null = null;
  private probeCount = 0;

  constructor(private readonly target: WriteReadinessTarget) {}

  /** Number of actual fresh-connection probes executed by this monitor (diagnostic / test seam). */
  get executedProbeCount(): number {
    return this.probeCount;
  }

  /** Clear cached readiness immediately (called on password refresh failure or reconnect). */
  invalidate(): void {
    this.cached = null;
  }

  async probe(timeoutMs: number, opts?: { bypassCache?: boolean }): Promise<WriteReadinessOutcome> {
    const cooldownMs = opts?.bypassCache ? 0 : resolveWriteReadinessCooldownMs(this.target.cooldownMs);
    const now = Date.now();
    if (cooldownMs > 0 && this.cached && now < this.cached.expiresAt) {
      const { outcome } = this.cached;
      return outcome.ok
        ? { ok: true, report: { ...outcome.report, cached: true } }
        : { ...outcome, report: { ...outcome.report, cached: true } };
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const work = this.runFreshProbe(timeoutMs).then((outcome) => {
      const effectiveCooldown = opts?.bypassCache ? 0 : resolveWriteReadinessCooldownMs(this.target.cooldownMs);
      if (effectiveCooldown > 0) {
        const ttl = outcome.ok ? effectiveCooldown : Math.min(effectiveCooldown, 250);
        this.cached = { outcome, expiresAt: Date.now() + ttl };
      } else {
        this.cached = null;
      }
      return outcome;
    }).finally(() => {
      if (this.inFlight === work) this.inFlight = null;
    });

    this.inFlight = work;
    return work;
  }

  // engine-sql-ok: Postgres-only fresh-connection write-readiness probe (BEGIN READ WRITE / ROLLBACK / zero-row DML), no PGLite equivalent
  private async runFreshProbe(timeoutMs: number): Promise<WriteReadinessOutcome> {
    this.probeCount++;
    const started = Date.now();
    const boundedTimeoutMs = Math.max(200, Math.round(timeoutMs));
    const connectTimeoutSec = Math.max(1, Math.ceil(boundedTimeoutMs / 1000));
    let stage: 'auth' | 'tx' | 'app' = 'auth';
    type ProbeSql = ReturnType<typeof postgres>;
    type ReservedProbeSql = Awaited<ReturnType<ProbeSql['reserve']>>;
    const state: { client: ProbeSql | null; reserved: ReservedProbeSql | null; inTx: boolean } = {
      client: null,
      reserved: null,
      inTx: false,
    };
    let timer: ReturnType<typeof setTimeout> | null = null;

    const executeProbe = async (): Promise<WriteReadinessOutcome> => {
      const baseOpts: Record<string, unknown> = {
        max: 1,
        prepare: false,
        fetch_types: false,
        idle_timeout: 1,
        connect_timeout: connectTimeoutSec,
        onnotice: () => {},
        connection: {
          application_name: 'gbrain-deep-health-probe',
          statement_timeout: String(boundedTimeoutMs),
        },
      };
      const withAuthOpts = this.target.settingsConnection
        ? { ...baseOpts, ...settingsConnectionOptions(this.target.url, this.target.passwordConfig?.password) }
        : withPgPassword(baseOpts, this.target.passwordConfig, { allowEnv: true });

      const client = postgres(this.target.url, withPgTls(this.target.url, withAuthOpts));
      state.client = client;

      // (i) Fresh-connection authentication: executes through `initial` so exact
      // 28P01 / POSTGRES_PASSWORD_REFRESH_FAILED errors surface directly.
      await client.unsafe('SELECT 1');

      // (ii) Transaction writability + (iii) zero-mutation application write check
      // inside a single rolled-back READ WRITE transaction on that fresh connection.
      stage = 'tx';
      const reserved = await client.reserve();
      state.reserved = reserved;
      await reserved.unsafe('BEGIN READ WRITE');
      state.inTx = true;
      const rows = (await reserved.unsafe(WRITE_CHECK_SQL)) as unknown as ProbeRow[];
      const row = rows[0];
      if (!row || row.in_recovery || row.tx_read_only !== 'off') {
        return {
          ok: false,
          reason: 'write_unavailable',
          error_description: 'Deep health write-readiness probe failed: database is read-only (in recovery or read-only transaction)',
          report: {
            fresh_auth: true,
            transaction_writable: false,
            app_writable: false,
            cached: false,
            probe_ms: Date.now() - started,
            failure: 'read_only',
          },
        };
      }

      stage = 'app';
      if (row.has_pages && row.can_write_pages !== true) {
        return {
          ok: false,
          reason: 'write_unavailable',
          error_description: 'Deep health write-readiness probe failed: database role lacks write privileges on public.pages',
          report: {
            fresh_auth: true,
            transaction_writable: true,
            app_writable: false,
            cached: false,
            probe_ms: Date.now() - started,
            failure: 'privilege_denied',
          },
        };
      }

      let appWritable: boolean | null = row.has_pages ? true : null;
      if (row.has_config) {
        if (row.can_write_config !== true) {
          return {
            ok: false,
            reason: 'write_unavailable',
            error_description: 'Deep health write-readiness probe failed: database role lacks write privileges on public.config',
            report: {
              fresh_auth: true,
              transaction_writable: true,
              app_writable: false,
              cached: false,
              probe_ms: Date.now() - started,
              failure: 'privilege_denied',
            },
          };
        }
        // Zero-row DML on triggerless public.config inside a rolled-back transaction:
        // proves live write-executor admission with zero rows changed and zero sequence bumps.
        await state.reserved!.unsafe('UPDATE public.config SET key = key WHERE false');
        appWritable = true;
      }

      return {
        ok: true,
        report: {
          fresh_auth: true,
          transaction_writable: true,
          app_writable: appWritable,
          cached: false,
          probe_ms: Date.now() - started,
        },
      };
    };

    try {
      const probePromise = executeProbe();
      // Attach a no-op rejection handler so if timeout wins first and finally closes client, no unhandled rejection fires.
      probePromise.catch(() => {});
      const result = await Promise.race([
        probePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('health_timeout')), boundedTimeoutMs);
          timer.unref?.();
        }),
      ]);
      return result;
    } catch (err) {
      return classifyFailure(err, stage, Date.now() - started);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (state.reserved && state.inTx) {
        try { await state.reserved.unsafe('ROLLBACK'); } catch { /* connection closing anyway */ }
      }
      if (state.reserved) {
        try { state.reserved.release(); } catch { /* already released */ }
      }
      if (state.client) {
        await endPoolBounded(state.client).catch(() => {});
      }
    }
  }
}

interface ConnectionManagerLike {
  probeFreshWriteReadiness?: (timeoutMs: number, opts?: { bypassCache?: boolean }) => Promise<WriteReadinessOutcome>;
}

/**
 * Run the Postgres fresh-connection write-readiness probe for `engine`, or return `null`
 * when `engine` is not a live Postgres engine (PGLite, Rust, or test mocks).
 */
export async function probePostgresWriteReadiness(
  engine: unknown,
  timeoutMs: number,
  opts?: { bypassCache?: boolean },
): Promise<WriteReadinessOutcome | null> {
  const cm = (engine as { connectionManager?: ConnectionManagerLike | null } | null)?.connectionManager;
  if (!cm || typeof cm.probeFreshWriteReadiness !== 'function') return null;
  return cm.probeFreshWriteReadiness(timeoutMs, opts);
}
