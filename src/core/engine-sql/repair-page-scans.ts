import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

/** The page ids the twin-merge statements take: the twin and the survivor it moves into. */
interface TwinPair { twinId: number; survivorId: number }

type MovedColumn = 'from_page_id' | 'to_page_id' | 'origin_page_id';

const MOVED_COLUMN_SQL = { from_page_id: 'from_page_id', to_page_id: 'to_page_id', origin_page_id: 'origin_page_id' } as const;

/** The two tables the twin merge moves relationship rows in. */
export type TwinMergeTable = 'links' | 'link_transitions';

const TWIN_MERGE_TABLE_SQL = { links: 'links', link_transitions: 'link_transitions' } as const;

/** The column's value with the twin replaced by the survivor. */
const mapColumn = (col: MovedColumn, { twinId, survivorId }: TwinPair): SqlFragment =>
  sqlFragment`CASE WHEN ${trustedSql(MOVED_COLUMN_SQL[col])}=${twinId}::int THEN ${survivorId}::int ELSE ${trustedSql(MOVED_COLUMN_SQL[col])} END`;

/** Rows that run between the twin and the survivor stay put (they would become self-links). */
const notBetweenPair = ({ twinId, survivorId }: TwinPair): SqlFragment => {
  const ids = [twinId, survivorId];
  return sqlFragment`NOT (from_page_id = ANY(${ids}::int[]) AND to_page_id = ANY(${ids}::int[]))`;
};

const touchesPair = ({ twinId, survivorId }: TwinPair): SqlFragment => {
  const ids = [twinId, survivorId];
  return sqlFragment`from_page_id = ANY(${ids}::int[]) OR to_page_id = ANY(${ids}::int[]) OR origin_page_id = ANY(${ids}::int[])`;
};

const movingTwin = ({ twinId }: TwinPair): SqlFragment =>
  sqlFragment`(from_page_id=${twinId}::int OR to_page_id=${twinId}::int OR origin_page_id IS NOT DISTINCT FROM ${twinId}::int)`;

/** Moving rows of the twin that land on another row's unique key, with whether every such row says the same thing. */
const linkLosersFragment = (pair: TwinPair): SqlFragment => sqlFragment`WITH m AS (
    SELECT id, link_type, link_source, context, origin_field, link_kind, resolution_type, assertion_tense, ${movingTwin(pair)} AS moving,
      ${mapColumn('from_page_id', pair)} AS f, ${mapColumn('to_page_id', pair)} AS t, ${mapColumn('origin_page_id', pair)} AS o
    FROM links WHERE (${touchesPair(pair)}) AND ${notBetweenPair(pair)})
  SELECT s.id, s.link_source, bool_and(s.context=k.context AND s.origin_field IS NOT DISTINCT FROM k.origin_field AND s.link_kind IS NOT DISTINCT FROM k.link_kind
      AND s.resolution_type IS NOT DISTINCT FROM k.resolution_type AND s.assertion_tense IS NOT DISTINCT FROM k.assertion_tense) AS same
  FROM m s JOIN m k ON s.moving AND k.id<>s.id AND k.f=s.f AND k.t=s.t AND k.link_type=s.link_type
    AND k.link_source IS NOT DISTINCT FROM s.link_source AND k.o IS NOT DISTINCT FROM s.o AND (NOT k.moving OR k.id<s.id)
  GROUP BY s.id, s.link_source ORDER BY s.id`;

const transitionLosersFragment = (pair: TwinPair): SqlFragment => sqlFragment`WITH m AS (
    SELECT id, link_type, kind, occurred_on, producer, date_precision, ${movingTwin(pair)} AS moving,
      ${mapColumn('from_page_id', pair)} AS f, ${mapColumn('to_page_id', pair)} AS t, ${mapColumn('origin_page_id', pair)} AS o
    FROM link_transitions WHERE (${touchesPair(pair)}) AND ${notBetweenPair(pair)})
  SELECT s.id, s.producer, bool_and(s.date_precision=k.date_precision) AS same
  FROM m s JOIN m k ON s.moving AND k.id<>s.id AND k.f=s.f AND k.t=s.t AND k.link_type=s.link_type AND k.kind=s.kind
    AND k.occurred_on=s.occurred_on AND k.producer=s.producer AND k.o IS NOT DISTINCT FROM s.o AND (NOT k.moving OR k.id<s.id)
  GROUP BY s.id, s.producer ORDER BY s.id`;

/** The statement and values of the link rows moving twin `twinId` would land on another row's key (`id` only is read). */
export function twinLinkLosersStatement(twinId: number, survivorId: number): { text: string; params: unknown[] } {
  return renderFragment(linkLosersFragment({ twinId, survivorId }));
}

/** The statement and values of the transition rows moving twin `twinId` would land on another row's key (`id` only is read). */
export function twinTransitionLosersStatement(twinId: number, survivorId: number): { text: string; params: unknown[] } {
  return renderFragment(transitionLosersFragment({ twinId, survivorId }));
}

/** The statement and values that move the twin's relationship rows of `table` onto the survivor (persistence/twin-merge.ts `mergeTwinInto`); returns the moved ids. */
export function twinMoveRowsStatement(table: TwinMergeTable, twinId: number, survivorId: number): { text: string; params: unknown[] } {
  const pair = { twinId, survivorId };
  return renderFragment(sqlFragment`UPDATE ${trustedSql(TWIN_MERGE_TABLE_SQL[table])} SET from_page_id=${mapColumn('from_page_id', pair)}, to_page_id=${mapColumn('to_page_id', pair)}, origin_page_id=${mapColumn('origin_page_id', pair)}
    WHERE ${movingTwin(pair)} AND ${notBetweenPair(pair)} RETURNING id`);
}

const BLANK_ORIGIN = `COALESCE(btrim(source_path), '')=''`;

/** A live page and the origin it records. */
export interface LiveOriginPage { id: number; source_path: string }

/** The live pages of the source recording any of `paths`, by id. */
export async function listLiveOriginPages(exec: LegacyUnscopedRead, sourceId: string, paths: readonly string[]): Promise<LiveOriginPage[]> {
  const rows = await exec.executeRaw<LiveOriginPage>('SELECT id, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path=ANY($2::text[]) ORDER BY id',
    [sourceId, [...paths]]);
  return rows.map(row => ({ id: Number(row.id), source_path: row.source_path }));
}

/**
 * Which pages of one source `listRepairScanPages` reads, by id: `afterId` pages the live pages past an id (`legacy`
 * keeps those with a blank origin and no database-only stamp), `slugs` the live pages at those slugs recording a
 * non-blank origin, `ids` those pages in any state.
 */
export type RepairScanQuery = { afterId: number; limit: number; legacy?: boolean } | { slugs: readonly string[] } | { ids: readonly number[] };

/** A page the ghost-pages and legacy-twins repairs read: its live revision, origin, revision writer and state. */
export interface RepairScanPage {
  id: number; slug: string; revision: string; content_hash: string | null; source_path: string | null; source_uri: string | null;
  request_id: string | null; updated_ms: number; deleted: boolean; database_only_reason: string | null;
  /** The origin a privacy rule withheld from `source_path`, when one did (the Rust store keeps none: always null there). */
  withheld_source_path: string | null;
}

/** The pages of the source `q` names, by id. */
export async function listRepairScanPages(exec: LegacyUnscopedRead, sourceId: string, q: RepairScanQuery): Promise<RepairScanPage[]> {
  const where = 'ids' in q ? sqlFragment`id=ANY(${q.ids.map(Number)}::bigint[])`
    : 'slugs' in q ? sqlFragment`deleted_at IS NULL AND slug=ANY(${[...q.slugs]}::text[]) AND NOT ${trustedSql(BLANK_ORIGIN)}`
    : sqlFragment`deleted_at IS NULL AND id > ${q.afterId}${q.legacy ? sqlFragment` AND ${trustedSql(BLANK_ORIGIN)} AND database_only_reason IS NULL` : sqlFragment``}`;
  const limit = 'afterId' in q ? sqlFragment` LIMIT ${Math.max(1, Math.floor(q.limit))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT id, slug, knowledge_revision::text AS revision, content_hash, source_path, source_uri,
      revision_write_request_id::text AS request_id, (extract(epoch FROM updated_at) * 1000)::float8 AS updated_ms,
      deleted_at IS NOT NULL AS deleted, database_only_reason, withheld_source_path
    FROM pages WHERE source_id=${sourceId} AND ${where} ORDER BY id${limit}`);
  const rows = await exec.executeRaw<RepairScanPage>(text, params);
  return rows.map(row => ({ ...row, id: Number(row.id), updated_ms: Number(row.updated_ms), deleted: row.deleted === true }));
}
