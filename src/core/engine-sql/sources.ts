/**
 * Sources: one SQL implementation for both engines (refactor wave 1,
 * W1-extended). Statement text is PostgresEngine's master text (SQL-text
 * golden `sql-text/sources.json`); PGLite runs the same statements
 * (docs/designs/refactor-wave-1/w1-inventory.md). `listAllSources` was
 * unscoped on master (EO4 inventory), so it takes `LegacyUnscopedRead`.
 */
import { rehomeNeedsRederiveSql } from '../facts/purge-schema.ts';
import type { SourceDetailRow, SourceRow } from '../engine.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../source-config-sql.ts';
import { jsonbParam, type RawQuery, type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { ANY_OWNER_ONLY_SQL, OWNER_ONLY_LINEAGE_PRESENT_SQL } from '../access/owner-only.ts';

export async function listAllSources(exec: LegacyUnscopedRead, opts?: {
  includeArchived?: boolean;
  localPathOnly?: boolean;
}): Promise<SourceRow[]> {
    // v0.38: lean per-source enumeration for autopilot dispatch + doctor.
    // Filters at SQL so the autopilot tick stays one query regardless of
    // how many archived rows exist. ORDER BY (id='default') DESC, id
    // matches sources-ops.listSources for operator-output stability.
    // localPathOnly skips pure-DB sources so autopilot fan-out doesn't
    // dispatch jobs that would fall back to the global sync.repo_path, and
    // the storage shelf, whose cycle is always skipped (GST-1943).
    const includeArchived = opts?.includeArchived === true;
    const localPathOnly = opts?.localPathOnly === true;
    const { rows } = await exec.run(sqlFragment`
      SELECT id, name, local_path, last_sync_at, config
        FROM sources
       WHERE (${includeArchived} OR archived IS NOT TRUE)
         AND (${!localPathOnly} OR (local_path IS NOT NULL AND config->>'role' IS DISTINCT FROM 'storage_manifest'))
       ORDER BY (id = 'default') DESC, id
    `);
    return rows.map((r) => ({
      id: r.id as string,
      name: (r.name as string | null) ?? null,
      local_path: (r.local_path as string | null) ?? null,
      last_sync_at: r.last_sync_at ? new Date(r.last_sync_at as string) : null,
      config: typeof r.config === 'string' ? JSON.parse(r.config) : ((r.config as Record<string, unknown> | null) ?? {}),
    }));
  }

export async function updateSourceConfig(exec: SqlExecutor, sourceId: string, patch: Record<string, unknown>): Promise<boolean> {
    // Atomic single-statement merge. The previous read-then-write form dropped
    // concurrent updates: two callers patching different keys could both read
    // the same old config and the later `SET config = ...` clobbered the
    // earlier patch. These keys are written by background cycle/autopilot
    // paths, so the merge must happen inside the UPDATE.
    //
    // The shared SQL coercion normalizes historical bad shapes inline (so
    // `config` is re-read against the row-locked latest version — a detached
    // read/normalize/write cycle would reintroduce the lost-update race under
    // READ COMMITTED): older code paths
    // could store config as a JSONB string (double-encoded) or as a JSONB array
    // of patch objects. We coerce those to a flat object before the `||` merge
    // so doctor and source routing keep getting flat keys.
    //
    // String branch guard: a JSONB string whose inner text is NOT itself valid
    // JSON (one of the historical bad shapes this path repairs) would make the
    // bare `::jsonb` cast raise `invalid input syntax for type json`, failing
    // the whole UPDATE. Postgres has no `try_cast`, so the cast goes through
    // gbrain_try_jsonb (NULL on unparseable text; Postgres 15+, unlike IS JSON,
    // #7112): parseable inner text is double-encoded config and gets parsed;
    // unparseable text falls back to `{}`.
    // The guard keeps the merge a single atomic statement (no extra round-trip,
    // no lost-update race).
    //
    // MUST bind the patch through jsonbParam (postgres.js `sql.json` on
    // Postgres) — a JSON.stringify'd string bound to `$1::jsonb` through
    // postgres-js's positional path DOUBLE-ENCODES into a JSONB STRING
    // shape instead of OBJECT. `||` between JSONB object + JSONB string
    // yields a JSONB ARRAY (concat semantics for non-matching types),
    // which wipes every existing config key.
    const { affectedRows } = await exec.run(sqlFragment`
      UPDATE sources
         SET config = ${trustedSql(SOURCE_CONFIG_OBJECT_SQL)}
           || ${jsonbParam(patch)}
       WHERE id = ${sourceId}
    `);
    return affectedRows > 0;
  }

/** One active source with its raw config (`listActiveSourceConfigs`). */
export interface ActiveSourceConfigRow { id: string; config: unknown; archived: boolean }

/**
 * The active sources with their raw config, by id: the read that scopes a legacy remote caller to the sources it may see
 * (`SELECT id, config, archived FROM sources WHERE archived = false ORDER BY id`, as master issued it). Unscoped on master.
 */
export async function listActiveSourceConfigs(exec: RawQuery): Promise<ActiveSourceConfigRow[]> {
  return exec.executeRaw<ActiveSourceConfigRow>(`SELECT id, config, archived FROM sources WHERE archived = false ORDER BY id`);
}

/** One source row with the columns a source check reads: its checkout path, raw config and archived flag. */
export interface SourceCheckRow { id: string; local_path: string | null; config: unknown; archived: boolean }

/** The source row, or null (`SELECT id, local_path, config, archived FROM sources WHERE id=$1`). Unscoped on master. */
export async function readSourceRow(exec: RawQuery, sourceId: string): Promise<SourceCheckRow | null> {
  const [row] = await exec.executeRaw<SourceCheckRow>('SELECT id, local_path, config, archived FROM sources WHERE id=$1', [sourceId]);
  return row ?? null;
}

/** The source row read `FOR UPDATE`, so it cannot change before the caller's transaction ends; null when absent. */
export async function lockSourceRow(exec: SqlExecutor, sourceId: string): Promise<SourceCheckRow | null> {
  const [row] = await exec.executeRaw<SourceCheckRow>('SELECT id, local_path, config, archived FROM sources WHERE id=$1 FOR UPDATE', [sourceId]);
  return row ?? null;
}

/**
 * Takes the source row's lock (`SELECT id FROM sources WHERE id=$1 FOR UPDATE`) for the rest of the caller's transaction,
 * reading nothing back; an unknown source is a no-op. The publication transaction of a `sourceExclusive` mutation takes it
 * before any other publication statement (persistence/coordinator.ts).
 */
export async function lockSourceForUpdate(exec: SqlExecutor, sourceId: string): Promise<void> {
  await exec.executeRaw('SELECT id FROM sources WHERE id=$1 FOR UPDATE', [sourceId]);
}

/**
 * Locks every source row (`FOR UPDATE`, or `FOR SHARE`) until the caller's transaction ends (persistence deactivation,
 * pre-activation release, skill activation).
 */
export async function lockAllSourceRows(exec: SqlExecutor, mode: 'update' | 'share'): Promise<void> {
  // Plain ORDER BY id on purpose, not COLLATE "C": the same lock order as topology-locks.ts and core-guard.ts, so no deadlock.
  await exec.executeRaw(mode === 'update' ? 'SELECT id FROM sources ORDER BY id FOR UPDATE' : 'SELECT id FROM sources ORDER BY id FOR SHARE');
}

/**
 * Sets the source's last sync time to the database clock (`now()`): the stamp a clean `gbrain import` of a folder
 * source makes (#1691), a no-change sync's heartbeat and a connector's clean run. With `incarnation`, only a source
 * still of that incarnation is stamped. Returns whether a source was stamped; an unknown source (or another
 * incarnation) changes nothing.
 */
export async function markSourceSynced(exec: SqlExecutor, sourceId: string): Promise<boolean> {
  const rows = await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now() WHERE id = $1 RETURNING id', [sourceId]);
  return rows.length > 0;
}

/** One source with the columns import and contextual retrieval read, or null for an unknown id. Rows come back as the driver returns them. */
export async function getSource(exec: RawQuery, sourceId: string): Promise<SourceDetailRow | null> {
  const rows = await exec.executeRaw<SourceDetailRow>(
    `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at,
            contextual_retrieval_mode, trust_frontmatter_overrides
     FROM sources WHERE id = $1`,
    [sourceId],
  );
  return rows[0] ?? null;
}

/**
 * Local paths of every source that has one, unscoped on master (`withSourceFilesystemLock` read it through
 * `executeRaw`). Empty strings are dropped as well as NULLs.
 */
export async function listSourceLocalPaths(exec: LegacyUnscopedRead): Promise<string[]> {
  const { rows } = await exec.query<{ local_path: string }>(`SELECT local_path FROM sources WHERE local_path IS NOT NULL AND local_path <> ''`);
  return rows.map(r => r.local_path);
}

/**
 * One distinct directory a live page of another live source was imported from (`listImportOriginDirs`): the page's
 * `file://` origin with its last path segment removed, and the source's checkout path.
 */
export interface ImportOriginDirRow { source_id: string; dir_uri: string; local_path: string | null }

/** Up to `IMPORT_SAMPLE_LIMIT` slugs in slug order, each row carrying the number of slugs that matched in all (`total`). */
export interface SlugSampleRow { total: number; slug: string }

/** How many slugs the duplicate-import reads sample per source. */
export const IMPORT_SAMPLE_LIMIT = 5; // the two samples below say `LIMIT 5` in constant text; keep them in step

/**
 * The distinct (source, origin directory) pairs of the live pages whose importer-recorded `source_uri` is a `file://` URI,
 * in every live (non-archived) source except `excludeSourceId` (GST-4957 registration check, as master issued it through
 * `executeRaw`). The directory is the URI without its last `/` or `\` segment (a URI ending in a separator keeps it). The
 * statement states no order, so the caller sorts. Unscoped on master.
 */
export async function listImportOriginDirs(exec: RawQuery, excludeSourceId: string): Promise<ImportOriginDirRow[]> {
  return exec.executeRaw<ImportOriginDirRow>(
    `SELECT DISTINCT p.source_id,
            regexp_replace(p.source_uri, '[/\\\\][^/\\\\]+$', '') AS dir_uri,
            s.local_path
       FROM pages p
       JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
      WHERE p.deleted_at IS NULL
        AND p.source_id <> $1
        AND p.source_uri LIKE 'file://%'`,
    [excludeSourceId],
  );
}

/**
 * The live pages of one source whose origin directory (as `listImportOriginDirs` derives it) is one of `dirUris`: the
 * first `IMPORT_SAMPLE_LIMIT` slugs in slug order, each row with the count of all of them. No rows when none match.
 * Unscoped on master.
 */
export async function sampleImportedDirSlugs(exec: RawQuery, sourceId: string, dirUris: string[]): Promise<SlugSampleRow[]> {
  return exec.executeRaw<SlugSampleRow>(
    `WITH matched AS (
       SELECT slug FROM pages
        WHERE source_id = $1
          AND deleted_at IS NULL
          AND regexp_replace(source_uri, '[/\\\\][^/\\\\]+$', '') = ANY($2::text[])
     )
     SELECT (SELECT count(*)::int FROM matched) AS total, slug
       FROM matched
      ORDER BY slug
      LIMIT 5`,
    [sourceId, dirUris],
  );
}

/**
 * The live pages of one source that a legacy `default` page repeats: same slug and the same non-null `content_hash`, the
 * `default` copy live with no `source_uri` and `default` itself live (not archived) and never synced (no `last_sync_at`,
 * no `last_commit`). The first `IMPORT_SAMPLE_LIMIT` slugs in slug order, each row with the count of all of them.
 * Unscoped on master.
 */
export async function sampleDefaultHashTwinSlugs(exec: RawQuery, targetSourceId: string): Promise<SlugSampleRow[]> {
  return exec.executeRaw<SlugSampleRow>(
    `WITH shared AS (
       SELECT p1.slug
         FROM pages p1
         JOIN pages p2
           ON p2.slug = p1.slug
          AND p2.source_id = 'default'
          AND p2.deleted_at IS NULL
          AND p2.source_uri IS NULL
          AND p2.content_hash IS NOT NULL
          AND p2.content_hash = p1.content_hash
         JOIN sources sd
           ON sd.id = 'default'
          AND sd.archived IS NOT TRUE
          AND sd.last_sync_at IS NULL
          AND sd.last_commit IS NULL
        WHERE p1.source_id = $1
          AND p1.deleted_at IS NULL
     )
     SELECT (SELECT count(*)::int FROM shared) AS total, slug
       FROM shared
      ORDER BY slug
      LIMIT 5`,
    [targetSourceId],
  );
}

/** A source with a local path and its archived flag (`listLocalPathSources`). */
export interface LocalPathSourceRow { id: string; local_path: string; archived: boolean }

/** One source row for request-scoped source resolution, with the brain-wide `default` emptiness flag (`listSourceRoutingRows`). */
export interface SourceRoutingRow { id: string; local_path: string | null; archived: boolean; config: unknown; default_has_pages: boolean }

/** Live page counts of `default` against every other source (`countDefaultSourceSplit`). */
export interface DefaultSourceSplit { defaultPages: number; nonDefaultPages: number; nonDefaultSources: number }

export async function listLocalPathSources(exec: RawQuery): Promise<LocalPathSourceRow[]> {
  return exec.executeRaw<LocalPathSourceRow>(`SELECT id, local_path, archived FROM sources WHERE local_path IS NOT NULL`);
}

/** The engine's own executeRaw (or a persistence view's), so access/owner-only.ts runs the same statement on either. */
export interface OwnerOnlyRead {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

/**
 * Does the brain hold an owner-only source, archived ones included, or (with `lineage` on, the v320 lineage function
 * the schema carries, see access/owner-only.ts `ownerOnlyLineageReadable`) a row derived from a removed one? No row counts as yes (fail closed).
 */
export async function readOwnerOnlySourcesPresent(exec: OwnerOnlyRead, lineage: boolean = false): Promise<boolean> {
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(lineage ? OWNER_ONLY_LINEAGE_PRESENT_SQL : ANY_OWNER_ONLY_SQL)} AS present`);
  const [row] = await exec.executeRaw<{ present: boolean }>(text, params);
  return row?.present !== false;
}

/** One source's raw `config` for the owner-only test, or null when the source is missing (`sourceIsOwnerOnly`). */
export async function readOwnerOnlySourceConfig(exec: OwnerOnlyRead, sourceId: string): Promise<{ config: unknown } | null> {
  const rows = await exec.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1', [sourceId]);
  return rows[0] ?? null;
}

/**
 * Every source row ordered by id, each carrying whether `default` holds a live page, in one statement (the request
 * config snapshot's `sources` read, #7147). Unscoped on master.
 */
export async function listSourceRoutingRows(exec: RawQuery): Promise<SourceRoutingRow[]> {
  return exec.executeRaw<SourceRoutingRow>(
    `SELECT id, local_path, archived, config, EXISTS (SELECT 1 FROM pages WHERE source_id = 'default' AND deleted_at IS NULL) AS default_has_pages FROM sources ORDER BY id`,
  );
}

/**
 * Live pages in `default`, live pages elsewhere, and the number of non-default sources holding a live page (the
 * default-write guard). Soft-deleted pages are left out. Unscoped on master.
 */
export async function countDefaultSourceSplit(exec: RawQuery): Promise<DefaultSourceSplit> {
  const rows = await exec.executeRaw<{
    default_pages: number | string | bigint | null;
    non_default_pages: number | string | bigint | null;
    non_default_sources: number | string | bigint | null;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN source_id = 'default' THEN 1 ELSE 0 END), 0) AS default_pages,
       COALESCE(SUM(CASE WHEN source_id <> 'default' THEN 1 ELSE 0 END), 0) AS non_default_pages,
       COUNT(DISTINCT source_id) FILTER (WHERE source_id <> 'default') AS non_default_sources
     FROM pages
     WHERE deleted_at IS NULL`,
  );
  const r = rows[0];
  return {
    defaultPages: Number(r?.default_pages) || 0,
    nonDefaultPages: Number(r?.non_default_pages) || 0,
    nonDefaultSources: Number(r?.non_default_sources) || 0,
  };
}

/** Pages of one source (`SELECT COUNT(*)::int AS n FROM pages WHERE source_id=$1`); soft-deleted pages count only with `includeDeleted`. Unscoped on master. */
export async function countSourcePages(exec: LegacyUnscopedRead, sourceId: string, opts?: { includeDeleted?: boolean }): Promise<number> {
  const sql = opts?.includeDeleted === true
    ? 'SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1'
    : 'SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL';
  const [row] = await exec.executeRaw<{ n: number }>(sql, [sourceId]);
  return Number(row?.n ?? 0);
}

/** The columns `insertSource` writes; the table fills the rest with its defaults. */
export interface SourceInsert { }

/**
 * Inserts one source row. A taken id or name throws the table's unique-key error and writes nothing. The config binds
 * through jsonbParam, never a JSON.stringify'd string into `::jsonb` (postgres.js would double-encode it).
 */
export async function insertSource(exec: SqlExecutor, row: SourceInsert): Promise<void> {
  await exec.run(sqlFragment`
    INSERT INTO sources (id, name, local_path, config)
         VALUES (${row.id}, ${row.name}, ${row.local_path}, ${jsonbParam(row.config)})
  `);
}

/**
 * An archived source is purge-eligible only when both archive timestamps are real
 * and its window has elapsed. A missing or epoch timestamp (#5452) cannot prove the
 * 72h recovery window was honored, so it never reads as expired.
 */
export const EXPIRED_ARCHIVE_SQL = `archived = true AND archived_at > '1970-01-02'::timestamptz
  AND archive_expires_at > '1970-01-02'::timestamptz AND archive_expires_at <= now()`;
export const UNVERIFIED_ARCHIVE_SQL = `archived = true AND (archived_at IS NULL OR archived_at <= '1970-01-02'::timestamptz
  OR archive_expires_at IS NULL OR archive_expires_at <= '1970-01-02'::timestamptz)`;

/**
 * #7072: a source delete removes its pages only through the pages -> sources
 * ON DELETE CASCADE. True when that cascade fires on this brain: the foreign key
 * exists on pages.source_id, cascades, and its delete trigger on sources is enabled
 * for this session. Where it does not, a delete would leave the pages live with no
 * sources row, unwritable and outside every per-source audit.
 */
const PAGES_CASCADE_SQL = `EXISTS (
  SELECT 1 FROM pg_constraint c JOIN pg_trigger t ON t.tgconstraint = c.oid AND t.tgrelid = c.confrelid
   WHERE c.contype = 'f' AND c.conrelid = 'pages'::regclass AND c.confrelid = 'sources'::regclass AND c.confdeltype = 'c'
     AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = 'pages'::regclass AND a.attname = 'source_id')]
     AND t.tgfoid = 'pg_catalog."RI_FKey_cascade_del"'::regproc
     AND (t.tgenabled = 'A' OR (t.tgenabled = 'O' AND current_setting('session_replication_role') <> 'replica')))`;

/**
 * #9068: CTEs that remove what names a removed source's pages outside a foreign key, for `sourceId`, each only
 * when `gate` holds: the source's retrieval_event_pages, retrieval_event_links, retrieval_feedback and
 * context_volunteer_events rows, and each eval candidate's captured slugs that no other source the candidate covers
 * still has a page for (retrieval_weights and mention_gazetteer_entries cascade from sources). #9146: also the
 * source's core_edit_notices and write_gate_holds with the holds' receipts (take_proposals, open_loops, page_aliases,
 * slug_aliases and slug_rename_history cascade from sources). Every removal runs
 * them in the statement that deletes the sources row (gated on that delete), so the source and those rows go
 * together, then again in a later statement: that statement reads past a feedback write or eval capture that held one
 * of the source's page rows while the delete waited for it (a later one finds no page).
 */
export function removedSourceScrubCtes(sourceId: string, gate: SqlFragment): SqlFragment {
  const elsewhereU = sqlFragment`EXISTS (SELECT 1 FROM pages pg WHERE pg.slug = u.s AND pg.source_id = ANY(c.source_ids) AND pg.source_id <> ${sourceId})`;
  const elsewhereR = sqlFragment`EXISTS (SELECT 1 FROM pages pg WHERE pg.slug = r.s AND pg.source_id = ANY(c.source_ids) AND pg.source_id <> ${sourceId})`;
  return sqlFragment`scrub_retrieval_event_pages AS (DELETE FROM retrieval_event_pages WHERE source_id = ${sourceId} AND ${gate}),
       scrub_retrieval_event_links AS (DELETE FROM retrieval_event_links WHERE source_id = ${sourceId} AND ${gate}),
       scrub_retrieval_feedback AS (DELETE FROM retrieval_feedback WHERE source_id = ${sourceId} AND ${gate}),
       scrub_context_volunteer_events AS (DELETE FROM context_volunteer_events WHERE source_id = ${sourceId} AND ${gate}),
       scrub_core_edit_notices AS (DELETE FROM core_edit_notices WHERE source_id = ${sourceId} AND ${gate}),
       scrub_write_gate_holds AS (DELETE FROM write_gate_holds WHERE source_id = ${sourceId} AND ${gate} RETURNING id::text AS id),
       scrub_write_gate_receipts AS (DELETE FROM write_gate_receipts r USING scrub_write_gate_holds h WHERE r.target_table = 'write_gate_holds' AND r.target_id = h.id),
       scrub_eval_candidates AS (UPDATE eval_candidates c
      SET retrieved_slugs = ARRAY(SELECT u.s FROM unnest(c.retrieved_slugs) WITH ORDINALITY AS u(s, n) WHERE ${elsewhereU} ORDER BY u.n)
      WHERE ${sourceId} = ANY(c.source_ids) AND EXISTS (SELECT 1 FROM unnest(c.retrieved_slugs) AS r(s) WHERE NOT ${elsewhereR}) AND ${gate})`;
}

/**
 * The source lifecycle's remove/purge statements (it runs them in its own topology transaction): delete one
 * incarnation's sources row with the removedSourceScrubCtes rows, and the later ungated rescrub. Text and params.
 */
export function sourceIncarnationDeleteStatement(sourceId: string, incarnation: string): { text: string; params: unknown[] } {
  return renderFragment(sqlFragment`WITH gone AS (DELETE FROM sources WHERE id = ${sourceId} AND incarnation = ${incarnation}::uuid RETURNING id),
       ${removedSourceScrubCtes(sourceId, sqlFragment`EXISTS (SELECT 1 FROM gone)`)} SELECT 1`);
}
export function removedSourceRescrubStatement(sourceId: string): { text: string; params: unknown[] } {
  return renderFragment(sqlFragment`WITH ${removedSourceScrubCtes(sourceId, sqlFragment`true`)} SELECT 1`);
}

/** What `deleteSourceRecord` did: whether the row went, and how many pages blocked it (then nothing was deleted). */
export interface SourceDeleteResult { }

/**
 * Deletes a `sources` row with that incarnation's persistence source binding (#5732; the binding has no FK, and a
 * kept one would make a same-id replacement read as claimed), the source's managed-sync cursors (`op_checkpoints`,
 * #8741) and the removedSourceScrubCtes rows, in one statement; a second statement repeats the scrub once the row is
 * gone, unless a source with this id exists again by then. A source with pages goes only when the pages cascade
 * (#7072); otherwise nothing is deleted and `stranded` counts the pages. #10924: the statement first moves a `needs_rederive`
 * mark filed under this source for a row another source owns to that source (rehomeNeedsRederiveSql; `$1` is the id, the first value),
 * so the delete's cascade never removes another source's mark. `expiredArchiveOnly` deletes only an
 * archived source whose window has elapsed (EXPIRED_ARCHIVE_SQL). An unknown source returns `deleted: false`.
 */
export async function deleteSourceRecord(exec: SqlExecutor, id: string, opts: { expiredArchiveOnly?: boolean } = {}): Promise<SourceDeleteResult> {
  const expired = opts.expiredArchiveOnly ? sqlFragment`AND ${trustedSql(EXPIRED_ARCHIVE_SQL)}` : sqlFragment``;
  const { rows } = await exec.run<{ id: string | null; stranded: number }>(sqlFragment`
    WITH rehomed AS (${trustedSql(rehomeNeedsRederiveSql('$1'))}),
       stranded AS (SELECT count(*)::int AS n FROM pages WHERE source_id = ${id} AND NOT ${trustedSql(PAGES_CASCADE_SQL)}),
       gone AS (DELETE FROM sources WHERE id = ${id} ${expired} AND (SELECT n FROM stranded) = 0 RETURNING id, incarnation),
       unbound AS (DELETE FROM persistence_source_bindings b USING gone
                    WHERE b.source_id = gone.id AND b.source_incarnation = gone.incarnation),
       cursors AS (DELETE FROM op_checkpoints c USING gone
                    WHERE c.op = 'managed-sync' AND c.completed_keys->0->>'sourceId' = gone.id),
       ${removedSourceScrubCtes(id, sqlFragment`EXISTS (SELECT 1 FROM gone)`)}
     SELECT id, 0 AS stranded FROM gone
     UNION ALL SELECT NULL, n FROM stranded WHERE n > 0 AND EXISTS (SELECT 1 FROM sources WHERE id = ${id} ${expired})`);
  const stranded = rows.find(row => row.id === null);
  if (stranded) return { deleted: false, stranded: Number(stranded.stranded) };
  if (!rows.length) return { deleted: false, stranded: 0 };
  await exec.run(sqlFragment`WITH ${removedSourceScrubCtes(id, sqlFragment`NOT EXISTS (SELECT 1 FROM sources WHERE id = ${id})`)} SELECT 1`);
  return { deleted: true, stranded: 0 };
}
