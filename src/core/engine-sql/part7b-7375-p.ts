/** Part 7b (7.3 purge reads): the SQL each member runs, moved from its caller at master 509054b0be. */
import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql } from '../facts/gone-page-facts.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql, notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { EXPIRED_ARCHIVE_SQL } from './sources.ts';
import { syncDeleteOrigin } from '../persistence/sync-delete-tombstones.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type {
  ExpiredArchivedSourceRow, FileTombstone, FileTombstoneQuery, PurgedCandidateRow, PurgeReplaySchema, SourceDeleteImpact, SourceOAuthClientRow, VersionReasonRow,
} from '../engine-members/part7b-7375-p.ts';

// --- repair purged-page-facts (repair/purged-page-facts.ts) ---
const HEAD = contextHeadSql('f');
const PURGED_SQL = `EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = f.source_id AND pp.slug = ${HEAD} AND pp.purged_at >= f.created_at)`;
const WITHDRAWN_SUBJECT = "(w.subject = '*' OR w.subject = f.entity_slug)";
const P7B_WITHDRAWN_SQL = isWithdrawnFactSql({ subjectSql: WITHDRAWN_SUBJECT, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' });
const P7B_NOT_WITHDRAWN_SQL = notWithdrawnFactSql({ subjectSql: WITHDRAWN_SUBJECT, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1', keyMatch: 'distinct' });
const SUPERSEDED = 'f.superseded_by IS NOT NULL';
const REFERENCED = 'EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by = f.id)';
const OPEN_LOOP = 'EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id = f.id)';
const head = trustedSql(HEAD);
const purged = trustedSql(PURGED_SQL);
/** The fact rows of a page that is gone: active, unplaced, from a page extractor, under a plain slug head no page holds. */
const goneFactRows = (sourceIds: string[]) => sqlFragment`f.source_id = ANY(${sourceIds}::text[]) AND f.expired_at IS NULL AND f.source_markdown_slug IS NULL AND f.source = ANY(${[...PAGE_EXTRACTION_SOURCE_LIST]}::text[])
     AND ${head} <> '' AND ${head} !~ '[[:space:]]'`;
const noLivePage = sqlFragment`NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = ${head})`;

export async function listPurgedPageFactCandidates(raw: EngineRawRead, sourceIds: string[], ids: number[] | null): Promise<PurgedCandidateRow[]> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT f.id, f.source_id, ${head} AS slug, f.fact, f.context, f.entity_slug, f.visibility, f.source,
           ${trustedSql(P7B_WITHDRAWN_SQL)} AS withdrawn, ${trustedSql(SUPERSEDED)} AS superseded, ${trustedSql(REFERENCED)} AS referenced,
           ${trustedSql(OPEN_LOOP)} AS open_loop, ${purged} AS purged
      FROM facts f
      ${trustedSql(factFingerprintsLateralSql('f', 'fp'))}
     WHERE ${goneFactRows(sourceIds)} AND (strpos(${head}, '/') > 0 OR ${purged}) AND ${noLivePage} AND (${ids}::bigint[] IS NULL OR f.id = ANY(${ids}::bigint[]))
     ORDER BY f.source_id, ${head}, f.id`);
  return raw<PurgedCandidateRow>(text, params);
}

export async function countPurgedPageFacts(raw: EngineRawRead, sourceIds: string[], cap: number): Promise<{ evidenced: number; ambiguous: number; capped: boolean }> {
  const { text, params } = renderFragment(sqlFragment`WITH f AS MATERIALIZED (
    SELECT f.id, f.source_id, f.fact, f.context, f.entity_slug, f.visibility, f.superseded_by, f.created_at FROM facts f
     WHERE ${goneFactRows(sourceIds)} AND ${noLivePage})
    SELECT ${purged} AS purged FROM f ${trustedSql(factFingerprintsLateralSql('f', 'fp'))} WHERE (strpos(${head}, '/') > 0 OR ${purged}) AND ${trustedSql(P7B_NOT_WITHDRAWN_SQL)} AND NOT (${trustedSql(SUPERSEDED)} OR ${trustedSql(REFERENCED)} OR ${trustedSql(OPEN_LOOP)}) LIMIT ${cap + 1}`);
  const rows = await raw<{ purged: boolean }>(text, params);
  const kept = rows.slice(0, cap);
  return { evidenced: kept.filter(r => r.purged).length, ambiguous: kept.filter(r => !r.purged).length, capped: rows.length > cap };
}

// --- repair purged-change-reasons (repair/purged-change-reasons.ts) ---
export async function listVersionsByChangeReason(raw: EngineRawRead, sourceId: string, reasons: readonly string[]): Promise<VersionReasonRow[]> {
  const rows = await raw<{ id: number | string; slug: string; source_path: string | null; reason: string }>(
    `SELECT v.id, p.slug, v.source_path, v.change_reason AS reason FROM page_versions v JOIN pages p ON p.id = v.page_id
      WHERE p.source_id = $1 AND v.change_reason = ANY($2::text[]) ORDER BY v.id`, [sourceId, [...reasons]]);
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, reason: row.reason }));
}

// --- restore purge replay (belief/purge-mirror.ts): the five schema probes, in the order the replay ran them ---
export async function readPurgeReplaySchema(raw: EngineRawRead, stores: readonly string[]): Promise<PurgeReplaySchema> {
  const present = new Set((await raw<{ name: string }>('SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NOT NULL', [[...stores]])).map(r => r.name));
  const [reasonColumn] = await raw<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'page_versions' AND column_name = 'change_reason') AS present`);
  const [brain] = await raw<{ present: boolean }>("SELECT to_regclass('persistence_brain') IS NOT NULL AS present");
  const [derivations] = await raw<{ present: boolean }>("SELECT to_regclass('derivation_inputs') IS NOT NULL AS present");
  const [ledger] = await raw<{ present: boolean }>("SELECT to_regclass('belief_events') IS NOT NULL AS present");
  return { stores: stores.filter(s => present.has(s)), changeReason: reasonColumn?.present === true, persistenceBrain: brain?.present === true,
    derivationInputs: derivations?.present === true, beliefEvents: ledger?.present === true };
}

// --- source archive and delete (destructive-guard.ts) ---
/** source-delete.ts's UNVERIFIED_ARCHIVE_SQL, written out (that module imports the persistence layer; test/part7b-7375-p-master-sql-pin.test.ts keeps the two equal). */
const UNVERIFIED_ARCHIVE_SQL = `archived = true AND (archived_at IS NULL OR archived_at <= '1970-01-02'::timestamptz
  OR archive_expires_at IS NULL OR archive_expires_at <= '1970-01-02'::timestamptz)`;
/** The statements `purgeExpiredArchives` and `expiredArchiveTargets` ran, one projection of both. */
export async function listExpiredArchivedSources(raw: EngineRawRead): Promise<ExpiredArchivedSourceRow[]> {
  return raw<ExpiredArchivedSourceRow>(`SELECT id, incarnation, config, local_path FROM sources WHERE ${EXPIRED_ARCHIVE_SQL} ORDER BY id`);
}

export async function listUnverifiedArchivedSourceIds(raw: EngineRawRead): Promise<string[]> {
  return (await raw<{ id: string }>(`SELECT id FROM sources WHERE ${UNVERIFIED_ARCHIVE_SQL} ORDER BY id`)).map(({ id }) => id);
}

/** A brain without the table or the `source_id` column has none (no column, no foreign key); one without `deleted_at` reads every client live. */
export async function listSourceOAuthClients(raw: EngineRawRead, sourceId: string): Promise<SourceOAuthClientRow[]> {
  try {
    const rows = await raw<{ client_id: string; client_name: string; deleted: boolean }>(
      `SELECT client_id, client_name, (deleted_at IS NOT NULL) AS deleted
       FROM oauth_clients
       WHERE source_id = $1
       ORDER BY client_id`,
      [sourceId],
    );
    return rows.map(r => ({ client_id: r.client_id, client_name: r.client_name, deleted: r.deleted === true }));
  } catch (e) {
    if (isMissingSchemaObject(e, 'table', 'oauth_clients')) return [];
    // The primary query references BOTH optional columns; the strict predicate tells them apart by the column the error names.
    if (isMissingSchemaObject(e, 'column', 'source_id')) return [];
    if (!isMissingSchemaObject(e, 'column', 'deleted_at')) throw e;
    try {
      const rows = await raw<{ client_id: string; client_name: string }>(
        `SELECT client_id, client_name FROM oauth_clients
         WHERE source_id = $1
         ORDER BY client_id`,
        [sourceId],
      );
      return rows.map(r => ({ client_id: r.client_id, client_name: r.client_name, deleted: false }));
    } catch (e2) {
      if (isMissingSchemaObject(e2, 'column', 'source_id')) return [];
      throw e2;
    }
  }
}

export async function readSourceDeleteImpact(raw: EngineRawRead, sourceId: string): Promise<SourceDeleteImpact | null> {
  const sources = await raw<{ id: string; name: string }>(`SELECT id, name FROM sources WHERE id = $1`, [sourceId]);
  if (sources.length === 0) return null;
  const count = async (sql: string) => (await raw<{ n: number }>(sql, [sourceId]))[0]?.n ?? 0;
  const pages = await count(`SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1`);
  // chunk-visibility-ok: a source delete removes every chunk row of its pages, staged and retired ones too
  const chunks = await count(`SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1`);
  // chunk-visibility-ok: the embedding count of the same delete preview
  const embeddings = await count(`SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1 AND cc.embedding IS NOT NULL`);
  // PGLite has no `files` table (Postgres only): probe it through information_schema so both engines answer.
  const filesTable = await raw<{ exists: boolean }>(`SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'files'
     ) AS exists`);
  const files = filesTable[0]?.exists ? await count(`SELECT COUNT(*)::int AS n FROM files WHERE source_id = $1`) : 0;
  // A brain from before the facts table (pre-v0.31) has none.
  let facts = 0;
  try { facts = await count(`SELECT COUNT(*)::int AS n FROM facts WHERE source_id = $1`); } catch (e) { if (!isMissingSchemaObject(e, 'table', 'facts')) throw e; }
  return { id: sources[0]!.id, name: sources[0]!.name, pages, chunks, embeddings, files, facts };
}

// --- uncommitted deletions and frontmatter repair ---
export async function listFileTombstones(raw: EngineRawRead, sourceId: string, q: FileTombstoneQuery): Promise<FileTombstone[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.id, p.slug, p.source_path, p.source_uri, p.deleted_at, p.knowledge_revision::text AS revision, ${trustedSql(syncDeleteOrigin('p'))} AS by_sync
    FROM pages p WHERE p.source_id=${sourceId} AND p.deleted_at IS NOT NULL AND NULLIF(btrim(p.source_path), '') IS NOT NULL AND (${q.before}::bigint IS NULL OR p.id < ${q.before}::bigint)
    ORDER BY p.id DESC LIMIT ${Math.max(1, Math.floor(q.limit))}`);
  const rows = await raw<Omit<FileTombstone, 'deleted_at'> & { deleted_at: Date | string }>(text, params);
  return rows.map(row => ({ ...row, id: Number(row.id), source_uri: row.source_uri ?? null, deleted_at: new Date(row.deleted_at).toISOString(), by_sync: row.by_sync === true }));
}
