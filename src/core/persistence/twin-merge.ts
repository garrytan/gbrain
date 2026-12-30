/**
 * One merge primitive for a duplicate page ("twin") that a surviving page replaces, used by `gbrain repair origin-twins`
 * and the sync-time heal (#6948). It runs inside the caller's write with both page keys held:
 *
 *   1. everything that hangs on the twin moves to the survivor, as after a rename onto a live page (page-state/carry-records.ts
 *      `movePageRecords`; engine-sql/page-move.ts lists every table): links in every role, dates, facts, takes with their
 *      outcomes, open loops, tags someone added, raw data, files, versions, held writes and the rest. A record both pages
 *      hold stays one;
 *   2. the twin's slug becomes a `slug_aliases` row for the survivor, so links written against it keep resolving;
 *   3. the twin forgets its recorded file (`source_path`, `source_uri` cleared, marked `origin_twin`) and is soft-deleted:
 *      the file stays, the 72 h retention purge removes the twin database-only, and a restored twin writes or removes
 *      no file, so a restore can never claim the survivor's file again;
 *   4. the twin's sync import record is dropped: it describes what the file imported into the twin.
 *
 * The merge refuses before writing when a link, relationship date, dated entry or raw payload of the twin says something
 * else than the survivor's under the same unique key (`twinMergeConflicts`; links and dates re-derived from page bodies
 * do not count): the pages are then no plain duplicates, and the group needs a person.
 *
 * Kept on the twin (they go with it when it is purged and come back if it is restored): its own text, its import-owned
 * tags, chunks and embeddings. A page version of the twin is written first; it moves with the others.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { movePageRecords } from '../page-state/carry-records.ts';
import { markMovedOn } from './moved-on.ts';
import { SYNC_IMPORT_PROVENANCE_OP } from './sync-holds.ts';
import { ORIGIN_TWIN_REASON } from './origin-twins.ts';

/** Link provenances re-derived from page bodies and frontmatter: a survivor with the same body re-derives each one. */
export const DERIVED_LINK_SOURCES = ['markdown', 'frontmatter', 'mentions', 'wikilink-resolved'];
/** Transition producers re-derived from page bodies; `explicit` and `manual` are stated by a person. */
const DERIVED_TRANSITION_PRODUCERS = ['timeline', 'frontmatter', 'inline', 'dream'];

export interface TwinMergePage { page_id: number; slug: string }
export interface TwinMergeResult { links_moved: number[]; facts_moved: number[]; transitions_moved: number; tags_moved: string[]; versions_moved: number; deduplicated: number }
export interface TwinMergeConflict { table: 'links' | 'link_transitions' | 'timeline_entries' | 'raw_data'; id: number; detail: string }

type Exec = Pick<BrainEngine, 'executeRaw'>;

const PAIR = 'NOT (from_page_id IN ($1::int, $2::int) AND to_page_id IN ($1::int, $2::int))';
const MAP = (col: string) => `CASE WHEN ${col}=$1::int THEN $2::int ELSE ${col} END`;
const TOUCHES = 'from_page_id IN ($1::int, $2::int) OR to_page_id IN ($1::int, $2::int) OR origin_page_id IN ($1::int, $2::int)';
const MOVING = '(from_page_id=$1::int OR to_page_id=$1::int OR origin_page_id IS NOT DISTINCT FROM $1::int)';

/** Moving rows of the twin that land on another row's unique key, with whether every such row says the same thing. */
const LINK_LOSERS = `WITH m AS (
    SELECT id, link_type, link_source, context, origin_field, link_kind, resolution_type, assertion_tense, ${MOVING} AS moving,
      ${MAP('from_page_id')} AS f, ${MAP('to_page_id')} AS t, ${MAP('origin_page_id')} AS o
    FROM links WHERE (${TOUCHES}) AND ${PAIR})
  SELECT s.id, s.link_source, bool_and(s.context=k.context AND s.origin_field IS NOT DISTINCT FROM k.origin_field AND s.link_kind IS NOT DISTINCT FROM k.link_kind
      AND s.resolution_type IS NOT DISTINCT FROM k.resolution_type AND s.assertion_tense IS NOT DISTINCT FROM k.assertion_tense) AS same
  FROM m s JOIN m k ON s.moving AND k.id<>s.id AND k.f=s.f AND k.t=s.t AND k.link_type=s.link_type
    AND k.link_source IS NOT DISTINCT FROM s.link_source AND k.o IS NOT DISTINCT FROM s.o AND (NOT k.moving OR k.id<s.id)
  GROUP BY s.id, s.link_source`;

const TRANSITION_LOSERS = `WITH m AS (
    SELECT id, link_type, kind, occurred_on, producer, date_precision, ${MOVING} AS moving,
      ${MAP('from_page_id')} AS f, ${MAP('to_page_id')} AS t, ${MAP('origin_page_id')} AS o
    FROM link_transitions WHERE (${TOUCHES}) AND ${PAIR})
  SELECT s.id, s.producer, bool_and(s.date_precision=k.date_precision) AS same
  FROM m s JOIN m k ON s.moving AND k.id<>s.id AND k.f=s.f AND k.t=s.t AND k.link_type=s.link_type AND k.kind=s.kind
    AND k.occurred_on=s.occurred_on AND k.producer=s.producer AND k.o IS NOT DISTINCT FROM s.o AND (NOT k.moving OR k.id<s.id)
  GROUP BY s.id, s.producer`;

/** Rows of the twin whose move would discard distinct evidence; empty when the merge loses nothing. Read-only. */
export async function twinMergeConflicts(exec: Exec, survivorId: number, twinId: number): Promise<TwinMergeConflict[]> {
  const params = [twinId, survivorId];
  const links = (await exec.executeRaw<{ id: number; link_source: string | null; same: boolean }>(LINK_LOSERS, params))
    .filter(row => !row.same && !DERIVED_LINK_SOURCES.includes(row.link_source ?? ''))
    .map(row => ({ table: 'links' as const, id: Number(row.id), detail: `a ${row.link_source ?? 'legacy'} link whose context or metadata differs from the survivor's` }));
  const transitions = (await exec.executeRaw<{ id: number; producer: string; same: boolean }>(TRANSITION_LOSERS, params))
    .filter(row => !row.same && !DERIVED_TRANSITION_PRODUCERS.includes(row.producer))
    .map(row => ({ table: 'link_transitions' as const, id: Number(row.id), detail: `a ${row.producer} relationship date whose precision differs from the survivor's` }));
  const timeline = (await exec.executeRaw<{ id: number }>(`SELECT s.id FROM timeline_entries s JOIN timeline_entries o ON o.page_id=$2::int AND o.date=s.date
      AND md5(o.summary)=md5(s.summary) AND o.source=s.source WHERE s.page_id=$1::int AND o.detail<>s.detail`, params))
    .map(row => ({ table: 'timeline_entries' as const, id: Number(row.id), detail: 'a timeline entry whose detail differs from the survivor\'s' }));
  const raw = (await exec.executeRaw<{ id: number; source: string }>(`SELECT s.id, s.source FROM raw_data s JOIN raw_data o ON o.page_id=$2::int AND o.source=s.source
      WHERE s.page_id=$1::int AND o.data IS DISTINCT FROM s.data`, params))
    .map(row => ({ table: 'raw_data' as const, id: Number(row.id), detail: `raw data of source ${row.source} that differs from the survivor's` }));
  return [...links, ...transitions, ...timeline, ...raw];
}

export async function mergeTwinInto(tx: BrainEngine, input: { sourceId: string; incarnation: string; survivor: TwinMergePage; twin: TwinMergePage }): Promise<TwinMergeResult> {
  const { sourceId, survivor, twin } = input;
  const params = [twin.page_id, survivor.page_id];
  const conflicts = await twinMergeConflicts(tx, survivor.page_id, twin.page_id);
  if (conflicts.length) {
    throw opError('revision_conflict', 'The duplicate page holds evidence its survivor does not, so the merge was refused.',
      `Merging ${twin.slug} into ${survivor.slug} in source ${sourceId} would discard ${conflicts.map(c => `${c.detail} (${c.table} ${c.id})`).join('; ')}. Nothing changed; the group needs a person (gbrain repair origin-twins --source ${sourceId}).`,
      { reason: 'twin_evidence_conflicts' });
  }
  await tx.createVersion(twin.slug, { sourceId });
  await tx.executeRaw('UPDATE pages SET source_path=NULL, source_uri=NULL, database_only_reason=$2 WHERE id=$1', [twin.page_id, ORIGIN_TWIN_REASON]);
  const ids = async (sql: string, values: unknown[]) => (await tx.executeRaw<{ id: number | string }>(sql, values)).map(row => Number(row.id));
  const touching = async (table: 'links' | 'link_transitions', pages: number[]) => await ids(`SELECT id FROM ${table} WHERE from_page_id=ANY($1::int[]) OR to_page_id=ANY($1::int[]) OR origin_page_id=ANY($1::int[])`, [pages]);
  const both = async () => (await touching('links', params)).length + (await touching('link_transitions', params)).length;
  const rowsBefore = await both(), dates = await touching('link_transitions', [twin.page_id]);
  const facts = await ids('SELECT id FROM facts WHERE source_id=$1 AND (entity_slug=$2 OR source_markdown_slug=$2)', [sourceId, twin.slug]);
  const versions = await ids('SELECT id FROM page_versions WHERE page_id=$1', [twin.page_id]);
  const tags = await tx.executeRaw<{ tag: string }>(`SELECT s.tag FROM tags s WHERE s.page_id=$1 AND s.tag_source IS DISTINCT FROM 'frontmatter'
    AND NOT EXISTS (SELECT 1 FROM tags o WHERE o.page_id=$2 AND o.tag=s.tag) ORDER BY s.tag`, params);
  const { links } = await movePageRecords(tx, sourceId, { id: twin.page_id, slug: twin.slug }, { id: survivor.page_id, slug: survivor.slug });
  const factsMoved = await ids('SELECT id FROM facts WHERE id=ANY($1::bigint[]) AND entity_slug IS DISTINCT FROM $2 AND source_markdown_slug IS DISTINCT FROM $2 ORDER BY id', [facts, twin.slug]);
  const datesMoved = await ids('SELECT id FROM link_transitions WHERE id=ANY($1::bigint[])', [dates]);
  const deduplicated = rowsBefore - await both();
  await tx.softDeletePage(twin.slug, { sourceId });
  await markMovedOn(tx, twin.page_id, survivor.page_id);
  await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [SYNC_IMPORT_PROVENANCE_OP, `${sourceId}:${input.incarnation}:${twin.page_id}`]);
  return { links_moved: links, facts_moved: factsMoved, transitions_moved: datesMoved.length, tags_moved: tags.map(row => row.tag), versions_moved: versions.length, deduplicated };
}
