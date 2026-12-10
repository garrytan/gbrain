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
