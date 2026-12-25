/**
 * Lightweight Direct-Postgres BrainEngine adapter bundled exclusively into
 * `plugins/gbrain-context-engine/index.js`.
 *
 * Uses the repo's vendored `#postgres` driver, canonical TLS enforcement
 * (`withPgTls`), transaction-pooler pipeline + in-flight watchdog + session
 * timeout guards (#6543 / #6383), and shared SQL read helpers (`engine-sql/*`,
 * `page-state/snapshot`, `page-snapshot-batch`, `search/read-enrichment`)
 * without pulling in DDL bootstrap, AI providers, PGLite WASM, or the
 * monolithic `PostgresEngine` write surface.
 */
import postgres from '#postgres';
import { BULK_CONFIG_EXCLUDED_WHERE, requestConfigRows } from '../../src/core/config-snapshot.ts';
import { capabilitiesForEngineKind } from '../../src/core/engine-capabilities.ts';
import { unscopedExecutor, type LegacyUnscopedRead } from '../../src/core/engine-sql/brands.ts';
import { getConfigValues as getConfigValuesSql, readStoredConfigValue } from '../../src/core/engine-sql/config.ts';
import {
  listSourceRecords,
  readPageTrustRows as readPageTrustRowsSql,
  readRowTrustRows as readRowTrustRowsSql,
} from '../../src/core/engine-sql/cli-reads-import.ts';
import {
  listHeldFenceCells as listHeldFenceCellsSql,
  readFenceOverlayRows as readFenceOverlayRowsSql,
  type FenceOverlayIncomingRow,
  type HeldFenceCellKey,
} from '../../src/core/engine-sql/cli-reads-ops.ts';
import { readPersistenceBrainIdText } from '../../src/core/engine-sql/doctor-persistence.ts';
import { readManagedModeRows as readManagedModeRowsSql } from '../../src/core/engine-sql/persistence-state.ts';
import { throwIfAborted, type ExecResult, type QueryOpts, type Row, type SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { readSegmentedVersionBodyBytes as readSegmentedVersionBodyBytesSql } from '../../src/core/engine-sql/export-reads.ts';
import { renderFragment, type SqlFragment } from '../../src/core/engine-sql/fragment.ts';
import {
  readManifest as readManifestSql,
  readSegmentTexts as readSegmentTextsSql,
} from '../../src/core/engine-sql/page-body.ts';
import {
  readReflexLiveKeys as readReflexLiveKeysSql,
  readReflexPages as readReflexPagesSql,
  type ReflexPageMatch,
  type ReflexPageRow,
  type ReflexScope,
} from '../../src/core/engine-sql/reflex-reads.ts';
import {
  countDefaultSourceSplit,
  countSourcePages,
  getSource,
  listActiveSourceConfigs,
  listLocalPathSources,
  listSourceRoutingRows,
  readSourceRow,
} from '../../src/core/engine-sql/sources.ts';
import type { BodyRegion, ManifestRow } from '../../src/core/page-body/types.ts';
import {
  readPageSnapshotsBatch as readPageSnapshotsBatchSql,
  type PageSnapshotBatch,
} from '../../src/core/page-snapshot-batch.ts';
import { readPageSnapshot as readPageSnapshotSql } from '../../src/core/page-state/snapshot.ts';
import { keepAddress } from '../../src/core/pg-address.ts';
import { withPgTls } from '../../src/core/pg-tls.ts';
import { runDeadlineRead } from '../../src/core/postgres-engine/bounded-statement.ts';
import { rlsScopeBindingEnabled } from '../../src/core/postgres-engine/rls-scope-binding.ts';
import { readDeadline } from '../../src/core/read-deadline.ts';
import { readAliases } from '../../src/core/search/read-enrichment.ts';
import type { BrainEngine, PageTrustLookup, RowTrustLookup, SourceRow } from '../../src/core/engine.ts';
import type { PageSnapshotOptions } from '../../src/core/page-state/types.ts';
import type { EngineConfig, PageReadScope } from '../../src/core/types.ts';

const TRANSACTION_POOLER_PORTS = new Set(['6543']);
const TRANSACTION_PIPELINE_DEPTH = 100;
const DEFAULT_SLIM_POOL_SIZE = 4;
const FALLBACK_CONNECT_TIMEOUT_S = 10;
const MAX_CONNECT_TIMEOUT_S = Math.floor(0x7fffffff / 1000);
const DEFAULT_STATEMENT_TIMEOUT = '5min';
const DEFAULT_IDLE_TX_TIMEOUT = '5min';
const DEFAULT_STUCK_GRACE_MS = 30_000;
const COMMIT_SETTLE_MS = 2_000;
const UNTRACKED_GAUGE = { acquire() {}, release() {}, checkedOut() {} };

export function resolveSlimPoolSize(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.GBRAIN_POOL_SIZE;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_SLIM_POOL_SIZE;
}

/** Precedence matches PostgresEngine.withScopedReadTransaction: federated array > scalar > '*'. */
export function resolveSlimRlsScopesValue(
  sourceIds?: readonly string[],
  sourceId?: string,
): string {
  return sourceIds && sourceIds.length > 0 ? sourceIds.join(',') : (sourceId || '*');
}

/**
 * Runs `run` on the pool, or, under `withReadDeadline` (the per-turn lookup, src/core/context/reflex.ts), on one
 * reserved connection in a read-only transaction with JIT off whose `statement_timeout` is the time left. A lookup the
 * turn has stopped waiting for then leaves the pool at its deadline, whether it was running or still waiting for a
 * connection, so it can't hold back the core memory fetch that shares these connections.
 */
function runSlimRead<S, T>(sql: S, run: (conn: S) => Promise<T>): Promise<T> {
  const deadlineAt = readDeadline();
  if (deadlineAt === undefined) return run(sql);
  return runDeadlineRead(
    sql as unknown as ReturnType<typeof postgres>, deadlineAt,
    (tx) => run(tx as unknown as S), UNTRACKED_GAUGE, COMMIT_SETTLE_MS, undefined, true,
  );
}

type SlimScopedSqlHandle = {
  unsafe: (query: string, params?: unknown[]) => Promise<Iterable<unknown>>;
  begin: <T>(
    options: string,
    cb: (tx: { unsafe: (query: string, params?: unknown[]) => Promise<Iterable<unknown>> }) => Promise<T>,
  ) => Promise<T>;
};

/**
 * Mirror PostgresEngine.withScopedReadTransaction for opt-in RLS defense-in-depth
 * (`GBRAIN_RLS_SCOPE_BINDING=1|true`). When disabled, runs directly on the pool
 * with zero extra transactions; when enabled, binds transaction-local `app.scopes`
 * inside a READ ONLY transaction before executing the snapshot queries.
 */
export async function runWithSlimRlsScope<T>(
  sql: SlimScopedSqlHandle,
  sourceIds: readonly string[] | undefined,
  sourceId: string | undefined,
  fn: (exec: <R = Row>(query: string, params?: unknown[]) => Promise<R[]>) => Promise<T>,
): Promise<T> {
  const readOn = (conn: Pick<SlimScopedSqlHandle, 'unsafe'>) =>
    fn(async <R = Row>(query: string, params?: unknown[]): Promise<R[]> => {
      const rows = await conn.unsafe(query, params ?? []);
      return Array.from(rows) as R[];
    });
  if (!rlsScopeBindingEnabled()) return runSlimRead<Pick<SlimScopedSqlHandle, 'unsafe'>, T>(sql, readOn);
  const scopesValue = resolveSlimRlsScopesValue(sourceIds, sourceId);
  const readScoped = async (tx: Pick<SlimScopedSqlHandle, 'unsafe'>) => {
    await tx.unsafe("SELECT set_config('app.scopes', $1, true)", [scopesValue]);
    return readOn(tx);
  };
  return readDeadline() === undefined
    ? sql.begin('read only', readScoped)
    : runSlimRead<Pick<SlimScopedSqlHandle, 'unsafe'>, T>(sql, readScoped);
}

export function resolveSlimPrepareFlag(
  url: string,
  env: Record<string, string | undefined> = process.env,
): boolean | undefined {
  const envPrepare = env.GBRAIN_PREPARE;
  if (envPrepare === 'false' || envPrepare === '0') return false;
  if (envPrepare === 'true' || envPrepare === '1') return true;
  try {
    const parsed = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://'));
    const urlPrepare = parsed.searchParams.get('prepare');
    if (urlPrepare === 'false') return false;
    if (urlPrepare === 'true') return true;
    if (TRANSACTION_POOLER_PORTS.has(parsed.port)) return false;
  } catch {
    // Unparseable URL; postgres.js validates on connect.
  }
  return undefined;
}

function resolveSlimReadPoolPipeline(
  url: string,
  env: Record<string, string | undefined> = process.env,
): number | null {
  const [beforeFragment = ''] = url.split('#', 1);
  const queryAt = beforeFragment.indexOf('?');
  const params = new URLSearchParams(queryAt >= 0 ? beforeFragment.slice(queryAt + 1) : '');
  if (params.has('max_pipeline')) return null;
  if ((env.PGMAX_PIPELINE ?? '').trim() !== '') return null;
  let port = '';
  try {
    port = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://')).port;
  } catch {
    // Unparseable URL: no port
  }
  if (TRANSACTION_POOLER_PORTS.has(port)) return 0;
  if (params.get('prepare') === 'false') return 0;
  if (env.GBRAIN_PREPARE === 'false' || env.GBRAIN_PREPARE === '0') return 0;
  return null;
}

function resolveSlimConnectTimeout(url: string): number {
  const [beforeFragment = ''] = url.split('#', 1);
  const queryAt = beforeFragment.indexOf('?');
  if (queryAt < 0) return FALLBACK_CONNECT_TIMEOUT_S;
  const requested = new URLSearchParams(beforeFragment.slice(queryAt + 1)).get('connect_timeout');
  const digits = requested?.match(/^\s*(\d+)\s*$/)?.[1];
  const seconds = digits === undefined ? 0 : parseInt(digits, 10);
  if (seconds < 1) return FALLBACK_CONNECT_TIMEOUT_S;
  return Math.min(seconds, MAX_CONNECT_TIMEOUT_S);
}

const DEFAULT_SLIM_IDLE_TIMEOUT_S = 20;
const MAX_SLIM_IDLE_TIMEOUT_S = 2_147_483;

function resolveSlimIdleTimeoutSeconds(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env.GBRAIN_POOL_IDLE_TIMEOUT_S;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 0) {
      return parsed === 0 ? null : Math.min(parsed, MAX_SLIM_IDLE_TIMEOUT_S);
    }
  }
  return DEFAULT_SLIM_IDLE_TIMEOUT_S;
}

function resolveSlimMaxLifetimeSeconds(
  env: Record<string, string | undefined> = process.env,
): number | null | (() => number) {
  const raw = env.GBRAIN_POOL_MAX_LIFETIME_S;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 0) {
      return parsed === 0 ? null : parsed;
    }
  }
  return () => Math.floor(60 * (30 + Math.random() * 30));
}

function resolveSlimSessionTimeouts(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (envKey: string, gucKey: string, defaultVal: string) => {
    const raw = env[envKey];
    if (raw === '0' || raw === 'off') return;
    const val = raw ?? defaultVal;
    if (val) out[gucKey] = val;
  };
  add('GBRAIN_STATEMENT_TIMEOUT', 'statement_timeout', DEFAULT_STATEMENT_TIMEOUT);
  add('GBRAIN_IDLE_TX_TIMEOUT', 'idle_in_transaction_session_timeout', DEFAULT_IDLE_TX_TIMEOUT);
  add('GBRAIN_CLIENT_CHECK_INTERVAL', 'client_connection_check_interval', '');
  return out;
}

function gucMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/i.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'ms').toLowerCase();
  const ms = unit === 'us'
    ? n / 1000
    : unit === 'ms'
      ? n
      : unit === 's'
        ? n * 1000
        : unit === 'min'
          ? n * 60_000
          : unit === 'h'
            ? n * 3_600_000
            : n * 86_400_000;
  return ms > 0 ? ms : null;
}

function resolveSlimInflightOptions(
  statementTimeout: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const rawGrace = env.GBRAIN_PG_STUCK_GRACE_MS;
  const grace = rawGrace === '0' || rawGrace === 'off'
    ? null
    : rawGrace !== undefined && Number.isFinite(Number(rawGrace)) && Number(rawGrace) > 0
      ? Number(rawGrace)
      : DEFAULT_STUCK_GRACE_MS;
  const budget = gucMs(statementTimeout);
  const seconds = budget === null || grace === null ? null : Math.ceil((budget + grace) / 1000);
  return {
    inflight_timeout: seconds,
    inflight_max: seconds,
    inflight_grace: seconds === null || grace === null ? null : grace / 1000,
  };
}

/**
 * Build the hardened postgres.js pool options matching PostgresEngine's
 * transaction-pooler (#6543), in-flight watchdog (#6383), session-timeout,
 * TLS, bigint, and notice-silencing guarantees.
 */
export function buildSlimPostgresPoolOptions(
  url: string,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const prepare = resolveSlimPrepareFlag(url, env);
  const maxPipeline = resolveSlimReadPoolPipeline(url, env);
  const txnPipelineOff = env.GBRAIN_PG_TXN_PIPELINE === '0' || env.GBRAIN_PG_TXN_PIPELINE === 'false';
  const timeouts = resolveSlimSessionTimeouts(env);
  const opts: Record<string, unknown> = {
    max: resolveSlimPoolSize(env),
    idle_timeout: resolveSlimIdleTimeoutSeconds(env),
    connect_timeout: resolveSlimConnectTimeout(url),
    max_lifetime: resolveSlimMaxLifetimeSeconds(env),
    types: { bigint: postgres.BigInt },
    onnotice: env.GBRAIN_PG_NOTICES === '1' ? undefined : () => {},
    ...resolveSlimInflightOptions(timeouts.statement_timeout, env),
    ...(maxPipeline === null ? {} : { max_pipeline: maxPipeline }),
    ...(!txnPipelineOff && maxPipeline === 0 ? { transaction_pipeline: TRANSACTION_PIPELINE_DEPTH } : {}),
    connection: { ...timeouts, application_name: 'gbrain-openclaw-plugin' },
    ...(typeof prepare === 'boolean' ? { prepare } : {}),
  };
  return withPgTls(url, opts, env);
}

function parseSourceConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export class SlimPostgresContextEngine {
  readonly kind = 'postgres' as const;
  readonly capabilities = capabilitiesForEngineKind('postgres');
  private _sql: ReturnType<typeof postgres> | null = null;
  private _url = '';

  async connect(config: EngineConfig): Promise<void> {
    // Respect loadConfig()'s #427 cwd-.env isolation boundary: never fall back
    // to raw process.env.DATABASE_URL when config.database_url is absent.
    const url = typeof config.database_url === 'string' ? config.database_url.trim() : '';
    if (!url) throw new Error('Direct Postgres context engine requires database_url');
    const opts = buildSlimPostgresPoolOptions(url);
    const sql = postgres(url, opts as postgres.Options<Record<string, postgres.PostgresType>>);
    try {
      await sql.unsafe('SELECT 1');
      keepAddress(url, sql);
    } catch (err) {
      await sql.end({ timeout: 1 }).catch(() => {});
      throw err;
    }
    this._sql = sql;
    this._url = url;
  }

  async disconnect(): Promise<void> {
    const sql = this._sql;
    this._sql = null;
    if (sql) await sql.end({ timeout: 2 }).catch(() => {});
  }

  private requireSql(): ReturnType<typeof postgres> {
    if (!this._sql) throw new Error('SlimPostgresContextEngine is not connected');
    return this._sql;
  }

  private sqlExecutor(): SqlExecutor {
    const query = async <R = Row>(sqlText: string, params?: readonly unknown[], opts?: QueryOpts): Promise<ExecResult<R>> => {
      throwIfAborted(opts);
      const rows = await this.executeRaw<R>(sqlText, params ? [...params] : undefined);
      return { rows, affectedRows: rows.length };
    };
    const run = async <R = Row>(fragment: SqlFragment, opts?: QueryOpts): Promise<ExecResult<R>> => {
      const { text, params } = renderFragment(fragment);
      return query<R>(text, params, opts);
    };
    const exec: SqlExecutor = {
      dialect: 'postgres',
      capabilities: {
        maxBindParamsPerStatement: 65_533,
        transactionAdvisoryLocks: false,
        probesEmbeddingCast: true,
      },
      query,
      run,
      executeRaw: async <R = Row>(sqlText: string, params?: unknown[], opts?: QueryOpts): Promise<R[]> => {
        throwIfAborted(opts);
        return this.executeRaw<R>(sqlText, params);
      },
      unsafe: async <R = Row>(sqlText: string, params: readonly unknown[]): Promise<ExecResult<R>> => query<R>(sqlText, params),
      transaction: async <T>(_fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => {
        throw new Error('SlimPostgresContextEngine is read-only and does not support transactions');
      },
    };
    return exec;
  }

  private legacyExec(reason: string): LegacyUnscopedRead {
    return unscopedExecutor(this.sqlExecutor(), reason);
  }

  getConnectionUrl(): string {
    return this._url;
  }

  async executeRaw<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): Promise<T[]> {
    return runSlimRead(this.requireSql(), async (conn) => {
      const rows = params && params.length > 0
        ? await conn.unsafe(sqlText, params as never[])
        : await conn.unsafe(sqlText);
      return Array.from(rows) as unknown as T[];
    });
  }

  async getConfig(key: string): Promise<string | null> {
    return readStoredConfigValue(this, key);
  }

  async getConfigValues(keys: readonly string[]): Promise<Array<{ key: string; value: string }>> {
    return getConfigValuesSql(this.legacyExec('slim openclaw getConfigValues'), keys);
  }

  async listConfigKeys(prefix: string): Promise<string[]> {
    const escaped = prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const rows = await this.executeRaw<{ key: string }>(
      "SELECT key FROM config WHERE key LIKE $1 ESCAPE '\\' ORDER BY key",
      [`${escaped}%`],
    );
    return rows.map((r) => r.key);
  }

  async getAllConfig(): Promise<Record<string, string>> {
    const held = await requestConfigRows(this);
    if (held) return held;
    const rows = await this.executeRaw<{ key: string; value: string }>(
      `SELECT key, value FROM config WHERE ${BULK_CONFIG_EXCLUDED_WHERE}`,
    );
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  async readStoredConfigValue(key: string): Promise<string | null> {
    return readStoredConfigValue(this, key);
  }

  async readPersistenceBrainId(): Promise<string | null> {
    return readPersistenceBrainIdText(this.executeRaw.bind(this));
  }

  async readManagedModeRows(): Promise<Array<{ enabled: unknown }>> {
    return readManagedModeRowsSql(this.legacyExec('slim openclaw readManagedModeRows'));
  }

  async listSourceRecords() {
    return listSourceRecords(this);
  }

  async listLocalPathSources() {
    return listLocalPathSources(this);
  }

  async listSourceRoutingRows() {
    return listSourceRoutingRows(this);
  }

  async listActiveSourceConfigs() {
    return listActiveSourceConfigs(this);
  }

  async readSourceRow(sourceId: string) {
    return readSourceRow(this, sourceId);
  }

  async getSource(sourceId: string) {
    return getSource(this, sourceId);
  }

  async countDefaultSourceSplit() {
    return countDefaultSourceSplit(this);
  }

  async countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }) {
    return countSourcePages(this.legacyExec('slim openclaw countSourcePages'), sourceId, opts);
  }

  async listAllSources(opts?: { includeArchived?: boolean; localPathOnly?: boolean }): Promise<SourceRow[]> {
    const includeArchived = opts?.includeArchived === true;
    const localPathOnly = opts?.localPathOnly === true;
    const rows = await listSourceRecords(this);
    return rows
      .filter((r) => includeArchived || r.archived !== true)
      .map((r) => ({
        id: r.id,
        name: r.name ?? null,
        local_path: r.local_path ?? null,
        last_sync_at: r.last_sync_at ? new Date(r.last_sync_at) : null,
        config: parseSourceConfig(r.config),
      }))
      .filter((r) => !localPathOnly || (r.local_path !== null && r.config.role !== 'storage_manifest'))
      .sort((a, b) => {
        if (a.id === 'default' && b.id !== 'default') return -1;
        if (b.id === 'default' && a.id !== 'default') return 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  async readReflexLiveKeys(scope: ReflexScope, slugs: readonly string[]) {
    return readReflexLiveKeysSql(this.executeRaw.bind(this), scope, slugs);
  }

  async readReflexPages(scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]> {
    return readReflexPagesSql(this.executeRaw.bind(this), scope, match);
  }

  async readPageTrustRows(lookup: PageTrustLookup) {
    return readPageTrustRowsSql(this.legacyExec('slim openclaw readPageTrustRows'), lookup);
  }

  async readRowTrustRows(lookup: RowTrustLookup) {
    return readRowTrustRowsSql(this.legacyExec('slim openclaw readRowTrustRows'), lookup);
  }

  async listHeldFenceCells(keys: readonly HeldFenceCellKey[]) {
    return listHeldFenceCellsSql(this.executeRaw.bind(this), keys);
  }

  async readFenceOverlayRows(
    page: { sourceId: string; slug: string },
    incoming: readonly FenceOverlayIncomingRow[],
    opts: { hideHeld: boolean },
  ) {
    return readFenceOverlayRowsSql(this.executeRaw.bind(this), page, incoming, opts);
  }

  async resolveAliases(aliasNorms: string[], opts?: PageReadScope) {
    return readAliases(this.executeRaw.bind(this), aliasNorms, opts);
  }

  async readPageSnapshot(slug: string, opts?: PageSnapshotOptions) {
    const sql = this.requireSql() as unknown as SlimScopedSqlHandle;
    return runWithSlimRlsScope(sql, opts?.sourceIds, opts?.sourceId, (exec) =>
      readPageSnapshotSql(exec, slug, opts),
    );
  }

  async readPageSnapshotsBatch(
    refs: ReadonlyArray<{ slug: string; sourceId: string }>,
    opts?: { maxBytes?: number; includeDeleted?: boolean; absentIsNull?: boolean },
  ): Promise<PageSnapshotBatch> {
    const sql = this.requireSql() as unknown as SlimScopedSqlHandle;
    const sourceIds = [...new Set(refs.map((ref) => ref.sourceId))];
    return runWithSlimRlsScope(sql, sourceIds.length ? sourceIds : undefined, undefined, (exec) =>
      readPageSnapshotsBatchSql(exec, refs, opts),
    );
  }

  async readManifest(
    pageId: number,
    opts?: { generation?: number; stagingId?: string; region?: BodyRegion; lastN?: number },
  ): Promise<ManifestRow[]> {
    return readManifestSql(this.legacyExec('slim openclaw readManifest'), pageId, opts);
  }

  async readSegmentTexts(sourceId: string, sha256s: readonly Uint8Array[]): Promise<Map<string, Uint8Array>> {
    return readSegmentTextsSql(this.legacyExec('slim openclaw readSegmentTexts'), sourceId, sha256s);
  }

  async readSegmentedVersionBodyBytes(pageId: number, generation: number): Promise<number | null> {
    return readSegmentedVersionBodyBytesSql(this, pageId, generation);
  }

  async getPage(slug: string, opts?: PageSnapshotOptions) {
    const snap = await this.readPageSnapshot(slug, opts);
    return snap ? snap.page : null;
  }
}

export async function createEngine(config: EngineConfig): Promise<BrainEngine> {
  if (config.engine !== 'postgres') {
    throw new Error(`Slim OpenClaw context engine only supports direct postgres engines (got: ${config.engine})`);
  }
  return new SlimPostgresContextEngine() as unknown as BrainEngine;
}
