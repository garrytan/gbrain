/** Part 7b (7.5 page scans): the SQL each member runs, moved from its caller at master 509054b0be. */
import type { WriteAuthority } from '../persistence/model.ts';
import type { RawQuery } from './executor.ts';
import { DRIFT_REFUSAL_SQL, GUARD_REFUSAL_SQL } from '../persistence/terminal-classify.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** Live pages of one source recording the same origin, ids ascending. */
export interface OriginTwinGroupRow { source_path: string; ids: number[]; paths: string[] }
/** A live page recording `<prefix><origin>` beside another live page recording `origin`. */
export interface LegacyOriginPair { legacy_id: number; legacy_path: string; legacy_slug: string; origin: string }
/** A page named by its id, source and slug. */
export interface PageRef { id: number; source_id: string; slug: string }
/** The tables `attribution-backfill` fills, in phase order. */
export type AttributionTable = 'pages' | 'page_versions' | 'facts';
/** `replayable` names the operations a caller replays; `factsMovedMessages` adds the managed fact requests refused because their entity page moved; `id` reads one request. */
export interface FailedWriteQuery { replayable: readonly string[]; factsMovedMessages?: readonly string[]; id?: string }
/** A refused request as the failed-writes preview reads it; `producer` is null for a write a caller made. */
export interface FailedWriteRow {
  id: string; request_id: string; sequence: string; operation: string; source_id: string; slug: string; digest: string; state: string;
  intent: Record<string, unknown>; authority: WriteAuthority; created_at: string; origin: string | null; error_code: string | null;
  page_id: string | null; producer: string | null;
}

const limitOf = (member: string, limit: number): number => {
  if (!Number.isFinite(limit)) throw Object.assign(new Error(`${member} limit: not a finite number`), { code: 'invalid_argument' });
  return Math.max(1, Math.floor(limit));
};

/** The live pages of the source recording an origin (`nonBlank`: a non-blank one) (repair origin-twins, legacy-twins). */
export async function countLiveFileBackedPages(exec: RawQuery, sourceId: string, opts: { nonBlank?: boolean } = {}): Promise<number> {
  const [counted] = await exec.executeRaw<{ n: number }>(opts.nonBlank
    ? `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND COALESCE(btrim(source_path), '')<>''`
    : 'SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL', [sourceId]);
  return Number(counted?.n ?? 0);
}

/** The origins two or more live pages of the source record, at most `limit` (repair origin-twins). */
export async function listOriginTwinGroups(exec: RawQuery, sourceId: string, limit: number): Promise<OriginTwinGroupRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT source_path, array_agg(id ORDER BY id) AS ids, array_agg(source_path ORDER BY id) AS paths
    FROM pages WHERE source_id=${sourceId} AND deleted_at IS NULL AND source_path IS NOT NULL GROUP BY source_path HAVING count(*) > 1 ORDER BY source_path LIMIT ${limitOf('listOriginTwinGroups', limit)}`);
  const rows = await exec.executeRaw<OriginTwinGroupRow>(text, params);
  return rows.map(row => ({ source_path: row.source_path, ids: row.ids.map(Number), paths: [...row.paths] }));
}

/** Each live page recording `prefix` plus another live page's origin, at most `limit`, in no set order (repair origin-twins). */
export async function listLegacyOriginPairs(exec: RawQuery, sourceId: string, prefix: string, limit: number): Promise<LegacyOriginPair[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT l.id AS legacy_id, l.source_path AS legacy_path, l.slug AS legacy_slug, o.source_path AS origin
      FROM pages l JOIN pages o ON o.source_id=l.source_id AND l.source_path = ${prefix} || o.source_path
      WHERE l.source_id=${sourceId} AND l.deleted_at IS NULL AND o.deleted_at IS NULL AND l.id <> o.id LIMIT ${limitOf('listLegacyOriginPairs', limit)}`);
  const rows = await exec.executeRaw<LegacyOriginPair>(text, params);
  return rows.map(row => ({ legacy_id: Number(row.legacy_id), legacy_path: row.legacy_path, legacy_slug: row.legacy_slug, origin: row.origin }));
}

/** How many live file-backed pages of `sourceIds` store their body in segments (repair frontmatter). */
export async function countSegmentedOriginPages(exec: RawQuery, sourceIds: readonly string[]): Promise<number> {
  const [row] = await exec.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL AND body_storage='segmented'`, [[...sourceIds]]);
  return Number(row?.n ?? 0);
}

/** The live segmented pages of the source, by slug (repair segmented-mirror, duplicate-facts). */
export async function listSegmentedPageSlugs(exec: RawQuery, sourceId: string): Promise<string[]> {
  const rows = await exec.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND body_storage='segmented' AND deleted_at IS NULL ORDER BY slug", [sourceId]);
  return rows.map(row => row.slug);
}

const FACT_ID = "CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END";

/** A committed request that changed the page to the revision it reports. */
const MUTATED_PAGE = `(r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = ${FACT_ID} AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug))`;

/** One attribution-backfill phase: the table, its three attribution columns, the proof join and the unfilled count (each binds `$1` source ids). */
export interface AttributionPhase { table: AttributionTable; columns: [string, string, string]; proof: string; unfilled: string }

export const ATTRIBUTION_PHASES: AttributionPhase[] = [
  {
    table: 'pages', columns: ['revision_write_request_id', 'revision_principal_kind', 'revision_principal_id'],
    proof: [`SELECT t.id AS target_id, t.source_id, t.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM pages t JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = t.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL AND `, MUTATED_PAGE].join(''),
    unfilled: `SELECT count(*)::int AS n FROM pages t
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL`,
  },
  {
    table: 'page_versions', columns: ['write_request_id', 'write_principal_kind', 'write_principal_id'],
    proof: [`SELECT t.id AS target_id, p.source_id, p.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM page_versions t JOIN pages p ON p.id = t.page_id
      JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = p.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL AND `, MUTATED_PAGE].join(''),
    unfilled: `SELECT count(*)::int AS n FROM page_versions t JOIN pages p ON p.id = t.page_id
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`,
  },
  {
    table: 'facts', columns: ['write_request_id', 'write_principal_kind', 'write_principal_id'],
    proof: [`SELECT t.id AS target_id, r.source_id, r.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM persistence_requests r JOIN facts t ON t.id = `, FACT_ID, ` AND t.source_id = r.source_id
     WHERE r.state = 'committed' AND r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded')
       AND t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`].join(''),
    unfilled: `SELECT count(*)::int AS n FROM facts t
     WHERE t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`,
  },
];

/** Rows exactly one committed request proves, optionally within an id range (`$2`, `$3`). */
export function attributionProvenSql(phase: AttributionPhase, ranged: boolean, ordered = false): string {
  return [`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (`, phase.proof, ranged ? ' AND t.id BETWEEN $2 AND $3' : '', `) proof
   GROUP BY target_id HAVING count(*) = 1`, ordered ? ' ORDER BY target_id' : ''].join('');
}

/** The phase of `table`; a table `attribution-backfill` does not fill throws as an invalid argument. */
export function attributionPhase(table: string): AttributionPhase {
  const phase = ATTRIBUTION_PHASES.find(p => p.table === table);
  if (!phase) throw Object.assign(new Error(`attribution-backfill: unknown table ${String(table)}`), { code: 'invalid_argument' });
  return phase;
}

/** The ids of the `table` rows of `sourceIds` whose attribution is unset and that exactly one committed request proves, ascending (repair attribution-backfill plan). */
export async function listProvenAttributionTargets(exec: RawQuery, table: AttributionTable, sourceIds: readonly string[]): Promise<number[]> {
  const rows = await exec.executeRaw<{ target_id: number | string }>(attributionProvenSql(attributionPhase(table), false, true), [[...sourceIds]]);
  return rows.map(row => Number(row.target_id));
}

/** How many `table` rows of `sourceIds` have no attribution (repair attribution-backfill plan). */
export async function countUnfilledAttribution(exec: RawQuery, table: AttributionTable, sourceIds: readonly string[]): Promise<number> {
  const [row] = await exec.executeRaw<{ n: number }>(attributionPhase(table).unfilled, [[...sourceIds]]);
  return Number(row?.n ?? 0);
}

const GUARD_REFUSAL = GUARD_REFUSAL_SQL('r');
const DRIFT_REFUSAL = DRIFT_REFUSAL_SQL('r');
/** #7602: a managed fact request refused because its entity page moved. */
const factsMovedRefusal = (messages: readonly string[]) => sqlFragment`(r.operation='extract_facts' AND r.state='conflict' AND r.error_code='revision_conflict'
  AND r.error_message = ANY(${[...messages]}::text[]))`;
/** #7602: a refused fact request whose retained facts a later request of the same extraction committed on the same page. */
const FACTS_RECOVERED = `EXISTS (SELECT 1 FROM persistence_requests c WHERE r.operation='extract_facts' AND c.operation='extract_facts'
  AND c.source_id=r.source_id AND c.slug=r.slug AND c.state='committed' AND c.sequence>r.sequence
  AND COALESCE(c.intent->>'inputDigest', c.outcome->>'input_digest')=r.intent->>'inputDigest'
  AND COALESCE(c.intent->>'batchKey', c.outcome->>'batch_key') IS DISTINCT FROM r.intent->>'batchKey')`;

/**
 * The refused requests of `sourceIds` the failed-writes preview lists, by sequence (repair failed-writes). Without `id`, a
 * refused fact request a later request of the same extraction recovered is left out (#8707: one statement over the refused fact requests only).
 */
export async function listFailedWriteRequests(exec: RawQuery, sourceIds: readonly string[], query: FailedWriteQuery): Promise<FailedWriteRow[]> {
  const { id, replayable, factsMovedMessages } = query;
  const { text, params } = renderFragment(sqlFragment`SELECT r.id::text, r.request_id::text, r.sequence::text, r.operation, r.source_id, r.slug, r.digest, r.state, r.intent, r.authority,
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at, r.error_detail->>'origin' AS origin, r.error_code, r.page_id::text AS page_id,
      CASE WHEN r.operation = ANY(${[...replayable]}::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind') THEN NULL
        ELSE r.operation || COALESCE(':' || (r.intent->>'kind'), '') END AS producer
    FROM persistence_requests r
    WHERE r.source_id = ANY(${[...sourceIds]}::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND (${trustedSql(GUARD_REFUSAL)} OR ${trustedSql(DRIFT_REFUSAL)}${factsMovedMessages ? sqlFragment` OR ${factsMovedRefusal(factsMovedMessages)}` : sqlFragment``})
      ${id ? sqlFragment`AND r.id=${id}::uuid` : sqlFragment``}
    ORDER BY r.sequence`);
  const rows = await exec.executeRaw<FailedWriteRow>(text, params);
  if (id) return rows;
  const factIds = rows.filter(row => row.operation === 'extract_facts').map(row => row.id);
  if (!factIds.length) return rows;
  const recoveredQuery = renderFragment(sqlFragment`SELECT r.id::text FROM persistence_requests r WHERE r.id = ANY(${factIds}::uuid[]) AND ${trustedSql(FACTS_RECOVERED)}`);
  const recovered = new Set((await exec.executeRaw<{ id: string }>(recoveredQuery.text, recoveredQuery.params)).map(row => row.id));
  return rows.filter(row => !recovered.has(row.id));
}

/** Pages of `sourceIds` after id `afterId` whose stored readers differ from the readers their frontmatter names, by id (repair access, GBRA-218). */
export async function listAccessReaderDrift(exec: RawQuery, sourceIds: readonly string[], afterId: number): Promise<PageRef[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT id, source_id, slug FROM pages
        WHERE source_id = ANY(${[...sourceIds]}::text[]) AND id > ${afterId}
          AND (frontmatter ? 'readable_by' OR page_readers IS NOT NULL)
          AND page_readers IS DISTINCT FROM gbrain_access_readers(frontmatter)
        ORDER BY id`);
  const rows = await exec.executeRaw<PageRef>(text, params);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
}

/** The incarnation of each named source that exists, by id (every repair preview hash binds it). */
export async function listSourceIncarnations(exec: RawQuery, sourceIds: readonly string[]): Promise<Array<{ id: string; incarnation: string }>> {
  return exec.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [[...sourceIds]]);
}
