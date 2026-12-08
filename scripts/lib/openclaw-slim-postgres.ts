/**
 * Lightweight Direct-Postgres BrainEngine adapter bundled exclusively into
 * `plugins/gbrain-context-engine/index.js`.
 *
 * Uses the repo's vendored `#postgres` driver, canonical TLS enforcement
 * (`withPgTls`), and shared SQL read helpers (`engine-sql/*`, `page-state/snapshot`,
 * `search/read-enrichment`) without pulling in DDL bootstrap, AI providers,
 * PGLite WASM, or the monolithic `PostgresEngine` write surface.
 */
import postgres from '#postgres';
import { capabilitiesForEngineKind } from '../../src/core/engine-capabilities.ts';
import { unscopedExecutor, type LegacyUnscopedRead } from '../../src/core/engine-sql/brands.ts';
import { throwIfAborted, type ExecResult, type QueryOpts, type Row, type SqlExecutor } from '../../src/core/engine-sql/executor.ts';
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
import { renderFragment, type SqlFragment } from '../../src/core/engine-sql/fragment.ts';
import {
  readReflexLiveKeys as readReflexLiveKeysSql,
  readReflexPages as readReflexPagesSql,
  type ReflexPageMatch,
  type ReflexPageRow,
  type ReflexScope,
} from '../../src/core/engine-sql/reflex-reads.ts';
import {
  countDefaultSourceSplit,
  getSource,
  listActiveSourceConfigs,
  listLocalPathSources,
  listSourceRoutingRows,
  readSourceRow,
} from '../../src/core/engine-sql/sources.ts';
import { readPageSnapshot as readPageSnapshotSql } from '../../src/core/page-state/snapshot.ts';
import { withPgTls } from '../../src/core/pg-tls.ts';
import { readAliases } from '../../src/core/search/read-enrichment.ts';
import type { BrainEngine, PageTrustLookup, RowTrustLookup, SourceRow } from '../../src/core/engine.ts';
import type { PageSnapshotOptions } from '../../src/core/page-state/types.ts';
import type { EngineConfig, PageReadScope } from '../../src/core/types.ts';

const TRANSACTION_POOLER_PORTS = new Set(['6543']);

function resolvePrepareFlag(url: string): boolean | undefined {
  const envPrepare = process.env.GBRAIN_PREPARE;
  if (envPrepare === 'false' || envPrepare === '0') return false;
  if (envPrepare === 'true' || envPrepare === '1') return true;
  try {
    const parsed = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://'));
    const urlPrepare = parsed.searchParams.get('prepare');
    if (urlPrepare === 'false') return false;
    if (urlPrepare === 'true') return true;
    if (TRANSACTION_POOLER_PORTS.has(parsed.port)) return false;
  } catch {
    // Ignore unparseable URLs; postgres.js will validate on connect.
  }
  return undefined;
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

class SlimPostgresContextEngine {
  readonly kind = 'postgres' as const;
  readonly capabilities = capabilitiesForEngineKind('postgres');
  private _sql: ReturnType<typeof postgres> | null = null;
  private _url = '';

  async connect(config: EngineConfig): Promise<void> {
    const url = config.database_url ?? process.env.DATABASE_URL ?? '';
    if (!url) throw new Error('Direct Postgres context engine requires database_url');
    const prepare = resolvePrepareFlag(url);
    const opts: Record<string, unknown> = {
      max: 4,
      idle_timeout: 20,
      connect_timeout: 10,
      connection: { application_name: 'gbrain-openclaw-plugin' },
      ...(typeof prepare === 'boolean' ? { prepare } : {}),
    };
    const sql = postgres(url, withPgTls(url, opts) as postgres.Options<Record<string, postgres.PostgresType>>);
    try {
      await sql.unsafe('SELECT 1');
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
        transactionAdvisoryLocks: true,
        probesEmbeddingCast: true,
      },
      query,
      run,
      executeRaw: async <R = Row>(sqlText: string, params?: unknown[], opts?: QueryOpts): Promise<R[]> => {
        throwIfAborted(opts);
        return this.executeRaw<R>(sqlText, params);
      },
      unsafe: async <R = Row>(sqlText: string, params: readonly unknown[]): Promise<ExecResult<R>> => query<R>(sqlText, params),
      transaction: async <T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => fn(exec),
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
    const conn = this.requireSql();
    const rows = params && params.length > 0
      ? await conn.unsafe(sqlText, params as never[])
      : await conn.unsafe(sqlText);
    return Array.from(rows) as unknown as T[];
  }

  async getConfig(key: string): Promise<string | null> {
    return readStoredConfigValue(this, key);
  }

  async getConfigValues(keys: readonly string[]): Promise<Array<{ key: string; value: string }>> {
    return getConfigValuesSql(this.legacyExec('slim openclaw getConfigValues'), keys);
  }

  async readStoredConfigValue(key: string): Promise<string | null> {
    return readStoredConfigValue(this, key);
  }

  async readPersistenceBrainId(): Promise<string | null> {
    return readPersistenceBrainIdText(this.executeRaw.bind(this));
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
    return readPageSnapshotSql(this.executeRaw.bind(this), slug, opts);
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
