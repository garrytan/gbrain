/**
 * Canonical Postgres-only schema, trigger functions, and index DDL for the
 * skinny visibility-free `chunk_fts` projection (OREGON-281393 PR D1 /
 * GST-7032 Bucket B + GST-2558 + GST-7028 Win 2).
 *
 * Kept outside `src/core/schema-migrations/` so `scripts/check-search-path.sh`
 * lints both PL/pgSQL trigger functions directly and `schema-missing-tables.ts`
 * can share the exact table/trigger definitions with `v354`.
 *
 * Design invariants:
 * - Zero privacy/visibility booleans on `chunk_fts`; canonical
 *   `buildVisibilityClause` and authoritative `p.source_id` / `p.type` / `p.slug`
 *   run live on `pages` + `sources` at query time.
 * - Zero `sources` trigger (no config-write fan-out).
 * - Zero `AFTER DELETE` PL/pgSQL trigger (native C `ON DELETE CASCADE` FK).
 * - `SECURITY INVOKER` + `SET search_path = pg_catalog, public, pg_temp` +
 *   #7637 `requireMaintainerPoliciesSql` fail-closed RLS policy checks.
 * - `FOR KEY SHARE` on `pages` inside `gbrain_chunk_fts_sync_chunk` and
 *   deterministic `ORDER BY chunk_id FOR UPDATE` in
 *   `gbrain_chunk_fts_sync_page_routing`.
 * - C-level `WHEN (OLD.col IS DISTINCT FROM NEW.col ...)` trigger clauses
 *   (catching `BEFORE UPDATE` mutations from `chunk_search_vector_trigger`
 *   while skipping embedding-only updates).
 */
import type { BrainEngine } from '../engine.ts';
import { requireMaintainerPoliciesSql } from '../derived-state-maintainers.ts';
import { isLockTimeoutError } from '../retry-matcher.ts';
import { schemaLockBlockedError } from './schema-lock-timeout.ts';
import {
  CHUNK_FTS_SCHEMA_VERSION,
  CHUNK_FTS_STATE_KEY,
  CHUNK_FTS_VERSION_KEY,
  type ChunkFtsIndexMode,
} from '../search/chunk-fts-config.ts';

export const CHUNK_FTS_TABLE = 'chunk_fts';
export const CHUNK_FTS_INDEX_NAME = 'idx_chunk_fts_l8b';

export const CHUNK_FTS_SYNC_CHUNK_FN = 'gbrain_chunk_fts_sync_chunk';
export const CHUNK_FTS_SYNC_PAGE_ROUTING_FN = 'gbrain_chunk_fts_sync_page_routing';

export const CHUNK_FTS_PAGES_ROUTING_TRG = 'gbrain_chunk_fts_pages_routing_trg';
export const CHUNK_FTS_CHUNKS_INS_TRG = 'gbrain_chunk_fts_chunks_ins_trg';
export const CHUNK_FTS_CHUNKS_UPD_TRG = 'gbrain_chunk_fts_chunks_upd_trg';

/** Small-brain inline threshold for v354: brains at or below this count finish inline; larger brains run out-of-band. */
export const CHUNK_FTS_INLINE_THRESHOLD = 25_000;

/** Short lock wait per DDL transaction step so table locks never stall live writers. */
export const CHUNK_FTS_LOCK_TIMEOUT_MS = 2_000;
const LOCK_RETRY_ATTEMPTS = 3;

/**
 * Guarded table creation: skips touching `content_chunks` completely on re-runs
 * when `chunk_fts` already exists (zero ShareRowExclusiveLock on re-run).
 */
// engine-sql-ok: Postgres-only chunk_fts projection DDL (absent on PGLite and Rust)
export const CREATE_CHUNK_FTS_TABLE_SQL = `DO $chunk_fts_tbl$
BEGIN
  IF pg_catalog.to_regclass('chunk_fts') IS NULL THEN
    CREATE TABLE chunk_fts (
      chunk_id        BIGINT PRIMARY KEY REFERENCES content_chunks(id) ON DELETE CASCADE,
      page_id         INTEGER NOT NULL,
      source_id       TEXT NOT NULL,
      page_type       TEXT NOT NULL,
      slug            TEXT NOT NULL,
      chunk_source    TEXT NOT NULL DEFAULT 'compiled_truth',
      modality        TEXT NOT NULL DEFAULT 'text',
      body_generation BIGINT,
      search_vector   TSVECTOR NOT NULL
    );
  END IF;
END $chunk_fts_tbl$;`;

/**
 * Set inline compressed storage on `chunk_fts.search_vector` (`STORAGE MAIN`,
 * `COMPRESSION lz4` with `pglz` fallback) only when not already applied,
 * avoiding `AccessExclusiveLock` on populated re-runs (#5227).
 */
// engine-sql-ok: Postgres-only STORAGE MAIN / lz4 compression DDL (absent on PGLite and Rust)
export const ENSURE_CHUNK_FTS_STORAGE_SQL = `DO $chunk_fts_storage$
DECLARE
  cur_storage "char";
  cur_comp "char";
BEGIN
  SELECT a.attstorage, a.attcompression INTO cur_storage, cur_comp
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'chunk_fts'::regclass
     AND a.attname = 'search_vector'
     AND NOT a.attisdropped;
  IF FOUND AND (cur_storage <> 'm' OR cur_comp NOT IN ('l', 'p')) THEN
    BEGIN
      ALTER TABLE chunk_fts
        ALTER COLUMN search_vector SET STORAGE MAIN,
        ALTER COLUMN search_vector SET COMPRESSION lz4;
    EXCEPTION WHEN feature_not_supported OR invalid_parameter_value THEN
      ALTER TABLE chunk_fts
        ALTER COLUMN search_vector SET STORAGE MAIN,
        ALTER COLUMN search_vector SET COMPRESSION pglz;
    END;
  END IF;
END $chunk_fts_storage$;`;

/**
 * Mirror `src/schema.sql:1909-1930` `has_bypass` conditional RLS enable + copy
 * non-owner `content_chunks` grants (`relacl`) and compatible `pg_policy`
 * definitions onto `chunk_fts` (#5227, #7637).
 *
 * Each policy clone runs inside its own EXCEPTION guard so policies that only
 * reference `page_id`, `current_setting(...)`, or `true` copy cleanly onto
 * upgraded installs while any exotic policy naming a `content_chunks`-only
 * column never aborts migration.
 */
// engine-sql-ok: Postgres-only RLS/grant bootstrap DDL for chunk_fts (absent on PGLite and Rust)
export const ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL = `-- chunk-visibility-ok: DDL/grant/RLS bootstrap on chunk_fts; reads only pg_catalog, never chunk rows
DO $chunk_fts_rls$
DECLARE
  has_bypass BOOLEAN;
  acl_row RECORD;
  pol RECORD;
  cmd_sql TEXT;
  roles_sql TEXT;
  ddl TEXT;
BEGIN
  -- 1. Copy non-owner table grants (SELECT/INSERT/UPDATE/DELETE) from content_chunks -> chunk_fts.
  FOR acl_row IN
    SELECT DISTINCT
      CASE WHEN a.grantee = 0::oid THEN 'PUBLIC' ELSE pg_catalog.quote_ident(r.rolname) END AS grantee_sql,
      a.privilege_type
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS a
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE c.oid = 'content_chunks'::regclass
      AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
      AND a.grantee <> c.relowner
      AND (a.grantee = 0::oid OR r.rolname IS NOT NULL)
  LOOP
    BEGIN
      EXECUTE format('GRANT %s ON TABLE chunk_fts TO %s', acl_row.privilege_type, acl_row.grantee_sql);
    EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
      NULL;
    END;
  END LOOP;

  -- 2. Best-effort copy of compatible RLS policies from content_chunks -> chunk_fts.
  FOR pol IN
    SELECT
      p.polname,
      p.polpermissive,
      p.polcmd::text AS polcmd,
      p.polroles,
      pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual_expr,
      pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'content_chunks'::regclass
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy existing
         WHERE existing.polrelid = 'chunk_fts'::regclass
           AND existing.polname = p.polname
      )
  LOOP
    cmd_sql := CASE pol.polcmd
      WHEN 'r' THEN 'SELECT'
      WHEN 'a' THEN 'INSERT'
      WHEN 'w' THEN 'UPDATE'
      WHEN 'd' THEN 'DELETE'
      ELSE 'ALL'
    END;
    SELECT string_agg(
      CASE WHEN rid = 0::oid THEN 'PUBLIC' ELSE pg_catalog.quote_ident(r.rolname) END,
      ', '
    ) INTO roles_sql
    FROM pg_catalog.unnest(pol.polroles) AS rid
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = rid;
    IF roles_sql IS NULL OR roles_sql = '' THEN
      roles_sql := 'PUBLIC';
    END IF;
    ddl := format(
      'CREATE POLICY %I ON chunk_fts AS %s FOR %s TO %s',
      pol.polname,
      CASE WHEN pol.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
      cmd_sql,
      roles_sql
    );
    IF pol.qual_expr IS NOT NULL THEN
      ddl := ddl || format(' USING (%s)', pol.qual_expr);
    END IF;
    IF pol.check_expr IS NOT NULL THEN
      ddl := ddl || format(' WITH CHECK (%s)', pol.check_expr);
    END IF;
    BEGIN
      EXECUTE ddl;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'chunk_fts: skipped cloning incompatible policy % from content_chunks (%)', pol.polname, SQLERRM;
    END;
  END LOOP;

  -- 3. Conditional RLS enable mirroring src/schema.sql:1909-1930 (#5227, #7637).
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles pr
     WHERE pg_catalog.pg_has_role(current_user, pr.oid, 'USAGE')
       AND (pr.rolbypassrls OR pr.rolsuper)
  ) INTO has_bypass;
  IF has_bypass THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
       WHERE c.oid = 'chunk_fts'::regclass
         AND c.relkind = 'r'
         AND NOT c.relrowsecurity
         AND pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')
    ) THEN
      ALTER TABLE chunk_fts ENABLE ROW LEVEL SECURITY;
    END IF;
  END IF;
END $chunk_fts_rls$;`;

/**
 * Trigger function on `content_chunks` (INSERT / UPDATE).
 * - Enforces #7637 `requireMaintainerPoliciesSql` on `chunk_fts` (and `pages` when looked up).
 * - On same-page UPDATE where a `chunk_fts` row exists, updates chunk-owned columns only.
 * - On INSERT, page move, or missing row, takes `FOR KEY SHARE` on `pages` and upserts.
 * - When `NEW.search_vector IS NULL`, deletes the projection row.
 */
// engine-sql-ok: Postgres-only PL/pgSQL trigger function for chunk_fts sync
export const CHUNK_FTS_SYNC_CHUNK_FN_SQL = `CREATE OR REPLACE FUNCTION gbrain_chunk_fts_sync_chunk() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  p_source TEXT;
  p_type TEXT;
  p_slug TEXT;
BEGIN
  ${requireMaintainerPoliciesSql('chunk_fts', ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], '  ')}
  IF NEW.search_vector IS NULL THEN
    DELETE FROM chunk_fts WHERE chunk_id = NEW.id;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.page_id = OLD.page_id THEN
    UPDATE chunk_fts
       SET chunk_source = NEW.chunk_source,
           modality = NEW.modality,
           body_generation = NEW.body_generation,
           search_vector = NEW.search_vector
     WHERE chunk_id = NEW.id;
    IF FOUND THEN
      RETURN NEW;
    END IF;
  END IF;
  ${requireMaintainerPoliciesSql('pages', ['SELECT'], '  ')}
  SELECT source_id, type, slug INTO p_source, p_type, p_slug
    FROM pages WHERE id = NEW.page_id FOR KEY SHARE;
  IF NOT FOUND THEN
    DELETE FROM chunk_fts WHERE chunk_id = NEW.id;
    RETURN NEW;
  END IF;
  INSERT INTO chunk_fts (chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector)
  VALUES (NEW.id, NEW.page_id, p_source, p_type, p_slug, NEW.chunk_source, NEW.modality, NEW.body_generation, NEW.search_vector)
  ON CONFLICT (chunk_id) DO UPDATE SET
    page_id = EXCLUDED.page_id,
    source_id = EXCLUDED.source_id,
    page_type = EXCLUDED.page_type,
    slug = EXCLUDED.slug,
    chunk_source = EXCLUDED.chunk_source,
    modality = EXCLUDED.modality,
    body_generation = EXCLUDED.body_generation,
    search_vector = EXCLUDED.search_vector;
  RETURN NEW;
END $fn$;`;

/**
 * Trigger function on `pages` (UPDATE when source_id, type, or slug changes).
 * Locks matching `chunk_fts` rows in deterministic `ORDER BY chunk_id` to
 * prevent deadlocks under concurrent routing updates.
 */
// engine-sql-ok: Postgres-only PL/pgSQL trigger function for chunk_fts page routing sync
export const CHUNK_FTS_SYNC_PAGE_ROUTING_FN_SQL = `CREATE OR REPLACE FUNCTION gbrain_chunk_fts_sync_page_routing() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  prev_lock_timeout TEXT;
BEGIN
  ${requireMaintainerPoliciesSql('chunk_fts', ['SELECT', 'UPDATE'], '  ')}
  ${requireMaintainerPoliciesSql('content_chunks', ['SELECT'], '  ')}
  prev_lock_timeout := pg_catalog.current_setting('lock_timeout', true);
  IF prev_lock_timeout IS NULL OR prev_lock_timeout = '0' OR prev_lock_timeout = '0ms' THEN
    PERFORM pg_catalog.set_config('lock_timeout', '2000', true);
  END IF;
  -- chunk-visibility-ok: internal page-routing trigger joins via idx_chunks_page -> chunk_fts_pkey in deterministic ORDER BY chunk_id
  UPDATE chunk_fts cf
     SET source_id = NEW.source_id,
         page_type = NEW.type,
         slug = NEW.slug
    FROM (
      SELECT cf2.chunk_id
        FROM content_chunks cc
        JOIN chunk_fts cf2 ON cf2.chunk_id = cc.id
       WHERE cc.page_id = NEW.id
       ORDER BY cf2.chunk_id
       FOR UPDATE OF cf2
    ) locked
   WHERE cf.chunk_id = locked.chunk_id;
  IF prev_lock_timeout IS NULL OR prev_lock_timeout = '0' OR prev_lock_timeout = '0ms' THEN
    PERFORM pg_catalog.set_config('lock_timeout', COALESCE(prev_lock_timeout, '0'), true);
  END IF;
  RETURN NEW;
END $fn$;`;

// engine-sql-ok: Postgres-only trigger attachment DDL for chunk_fts
export const ATTACH_CHUNK_FTS_PAGES_TRIGGER_SQL = `CREATE OR REPLACE TRIGGER ${CHUNK_FTS_PAGES_ROUTING_TRG}
  AFTER UPDATE ON pages
  FOR EACH ROW
  WHEN (
    OLD.source_id IS DISTINCT FROM NEW.source_id
    OR OLD.type IS DISTINCT FROM NEW.type
    OR OLD.slug IS DISTINCT FROM NEW.slug
  )
  EXECUTE FUNCTION ${CHUNK_FTS_SYNC_PAGE_ROUTING_FN}();`;

// engine-sql-ok: Postgres-only trigger attachment DDL for chunk_fts
export const ATTACH_CHUNK_FTS_CHUNKS_TRIGGERS_SQL = `CREATE OR REPLACE TRIGGER ${CHUNK_FTS_CHUNKS_INS_TRG}
  AFTER INSERT ON content_chunks
  FOR EACH ROW
  EXECUTE FUNCTION ${CHUNK_FTS_SYNC_CHUNK_FN}();
CREATE OR REPLACE TRIGGER ${CHUNK_FTS_CHUNKS_UPD_TRG}
  AFTER UPDATE ON content_chunks
  FOR EACH ROW
  WHEN (
    OLD.search_vector IS DISTINCT FROM NEW.search_vector
    OR OLD.modality IS DISTINCT FROM NEW.modality
    OR OLD.chunk_source IS DISTINCT FROM NEW.chunk_source
    OR OLD.body_generation IS DISTINCT FROM NEW.body_generation
    OR OLD.page_id IS DISTINCT FROM NEW.page_id
  )
  EXECUTE FUNCTION ${CHUNK_FTS_SYNC_CHUNK_FN}();`;

/** Exact composite partial GIN index DDL for `idx_chunk_fts_l8b`. */
// engine-sql-ok: Postgres-only GIN / btree_gin index DDL for chunk_fts
export function chunkFtsIndexSql(mode: ChunkFtsIndexMode, concurrent = true): string {
  const conc = concurrent ? 'CONCURRENTLY ' : '';
  if (mode === 'btree_gin') {
    return `CREATE INDEX ${conc}IF NOT EXISTS ${CHUNK_FTS_INDEX_NAME}
      ON ${CHUNK_FTS_TABLE} USING gin (source_id, page_type, search_vector)
      WITH (fastupdate = on, gin_pending_list_limit = 128)
      WHERE modality = 'text'`;
  }
  return `CREATE INDEX ${conc}IF NOT EXISTS ${CHUNK_FTS_INDEX_NAME}
    ON ${CHUNK_FTS_TABLE} USING gin (search_vector)
    WITH (fastupdate = on, gin_pending_list_limit = 128)
    WHERE modality = 'text'`;
}

/**
 * Run one short DDL transaction with `SET LOCAL lock_timeout` and bounded retry
 * on SQLSTATE 55P03, translating persistent lock contention into the typed
 * `schema_lock_blocked` error (#5227).
 */
// engine-sql-ok: Postgres-only SET LOCAL lock_timeout DDL wrapper for chunk_fts
export async function runShortLockBoundedDdl(
  engine: BrainEngine,
  step: string,
  fn: (tx: BrainEngine) => Promise<void>,
  opts: { lockTimeoutMs?: number; maxAttempts?: number } = {},
): Promise<void> {
  const lockTimeoutMs = opts.lockTimeoutMs ?? CHUNK_FTS_LOCK_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts ?? LOCK_RETRY_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
        await fn(tx);
      });
      return;
    } catch (error) {
      if (!isLockTimeoutError(error)) throw error;
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 150 * attempt));
        continue;
      }
      throw schemaLockBlockedError({
        step,
        timeoutMs: lockTimeoutMs,
        sessions: null,
        sampledDuringWait: false,
      });
    }
  }
}

/**
 * Install the `chunk_fts` table, storage/compression, conditional RLS + grants,
 * helper index, trigger functions, and parent-first triggers (`pages` then
 * `content_chunks`) in short lock-bounded transactions.
 *
 * Shared by migration `v354` and `gbrain repair missing-tables`.
 */
export async function installChunkFtsSchemaObjects(
  engine: BrainEngine,
  opts: { lockTimeoutMs?: number; maxAttempts?: number } = {},
): Promise<void> {
  if (engine.kind !== 'postgres') return;

  // Step 1: table, STORAGE MAIN + lz4/pglz, conditional grants/policies/RLS (strictly 1-index: PK + idx_chunk_fts_l8b).
  await runShortLockBoundedDdl(engine, 'chunk_fts table setup', async tx => {
    await tx.executeRaw(CREATE_CHUNK_FTS_TABLE_SQL);
    await tx.executeRaw(ENSURE_CHUNK_FTS_STORAGE_SQL);
    await tx.executeRaw(ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL);
  }, opts);

  // Step 2: 2 pinned trigger functions.
  await runShortLockBoundedDdl(engine, 'chunk_fts trigger functions', async tx => {
    await tx.executeRaw(CHUNK_FTS_SYNC_CHUNK_FN_SQL);
    await tx.executeRaw(CHUNK_FTS_SYNC_PAGE_ROUTING_FN_SQL);
  }, opts);

  // Step 3: attach triggers in strict parent-first order (pages -> content_chunks; zero sources trigger).
  await runShortLockBoundedDdl(engine, 'chunk_fts pages trigger', async tx => {
    await tx.executeRaw(ATTACH_CHUNK_FTS_PAGES_TRIGGER_SQL);
  }, opts);

  await runShortLockBoundedDdl(engine, 'chunk_fts content_chunks triggers', async tx => {
    await tx.executeRaw(ATTACH_CHUNK_FTS_CHUNKS_TRIGGERS_SQL);
  }, opts);
}

/**
 * Migration v354 Postgres handler body (kept inside `src/core/postgres-engine/`
 * so `v354-chunk-fts-projection.ts` holds zero raw SQL or engine-kind branches).
 */
// engine-sql-ok: Postgres-only migration v354 catalog probe and config seeding
export async function applyChunkFtsMigration(engine: BrainEngine): Promise<void> {
  if (engine.kind !== 'postgres') return;

  await installChunkFtsSchemaObjects(engine);

  await engine.executeRaw(
    `INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
    [CHUNK_FTS_VERSION_KEY, CHUNK_FTS_SCHEMA_VERSION],
  );
  await engine.executeRaw(
    `INSERT INTO config (key, value) VALUES ($1, 'pending') ON CONFLICT (key) DO NOTHING`,
    [CHUNK_FTS_STATE_KEY],
  );

  const currentState = await engine.getConfig(CHUNK_FTS_STATE_KEY);
  if (currentState === 'ready') {
    const [valid] = await engine.executeRaw<{ ok: boolean }>(
      `SELECT COALESCE((SELECT indisvalid FROM pg_catalog.pg_index WHERE indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS ok`,
    );
    if (valid?.ok) return;
  }

  const [probe] = await engine.executeRaw<{ n: number }>(
    // chunk-visibility-ok: bounded count check for inline-vs-async migration threshold; no rows returned
    `SELECT count(*)::int AS n FROM (
       SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL LIMIT $1::int
     ) c`,
    [CHUNK_FTS_INLINE_THRESHOLD + 1],
  );
  if (Number(probe?.n ?? 0) <= CHUNK_FTS_INLINE_THRESHOLD) {
    const { buildChunkFtsProjection } = await import('./chunk-fts-builder.ts'); // engine-dynamic-import-ok: Postgres-only inline builder; lazy-loaded so PGLite snapshot closure never pulls db-lock.ts
    await buildChunkFtsProjection(engine, { skipLock: true });
  }
}

/**
 * Recreate `chunk_fts` table, triggers, and index for `gbrain repair missing-tables`.
 */
// engine-sql-ok: Postgres-only missing-tables repair for chunk_fts
export async function recreateChunkFtsTable(engine: BrainEngine): Promise<void> {
  if (engine.kind !== 'postgres') return;
  await installChunkFtsSchemaObjects(engine);
  const [ext] = await engine.executeRaw<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gin') AS ok`,
  );
  await engine.executeRaw(chunkFtsIndexSql(ext?.ok ? 'btree_gin' : 'gin_only', false));
  await engine.executeRaw(
    `INSERT INTO config (key, value) VALUES ($1, $2), ($3, 'pending') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [CHUNK_FTS_VERSION_KEY, CHUNK_FTS_SCHEMA_VERSION, CHUNK_FTS_STATE_KEY],
  );
}
