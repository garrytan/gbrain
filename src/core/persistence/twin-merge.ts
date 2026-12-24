/**
 * One merge primitive for a duplicate page ("twin") that a surviving page replaces, used by `gbrain repair origin-twins`
 * and the sync-time heal (#6948). It runs inside the caller's write with both page keys held and moves what other pages
 * and the twin's own rows say about the twin to the survivor:
 *
 *   1. links in every role (from, to, origin) and dated link transitions, so manual and custom relationships the twin
 *      holds database-only survive it; links and transitions between the pair stay on the twin. The temporal
 *      relationship state of every touched key is recomputed;
 *   2. timeline rows and timeline events that name the twin, raw data, file attachments, user-added tags (a survivor tag
 *      the import owns becomes user-added when the twin's was), free-text page aliases and facts other pages assert
 *      about the twin;
 *   3. the twin's slug becomes a `slug_aliases` row for the survivor, so links written against it keep resolving;
 *   4. the twin forgets its recorded file (`source_path`, `source_uri` cleared, marked `origin_twin`) and is soft-deleted:
 *      the file stays, and a restored twin writes or removes no file, so a restore can never claim the survivor's file
 *      again;
 *   5. the twin's sync import record is dropped: it describes what the file imported into the twin.
 *
 * The merge deletes no knowledge row (#13156). A row that would land on a survivor row's unique key stays on the twin,
 * as do its import-owned tags, chunks, page versions and everything else not listed above, and the automatic purge keeps
 * a merged twin until a person purges it, also once the page it was merged into is gone (`mergedTwinSql`), so a restore brings all of it back however late. An older gbrain's automatic purge keeps it too (`hideMergedHashes`). Because a hidden row is as good as
 * lost to a reader, `twinMergeConflicts` still lists each one a person or an agent stated and the survivor lacks, and
 * the merge refuses before writing (the group needs a person). `TWIN_PAGE_TABLES` says what the merge does with every
 * table that references a page.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { noteBelief } from '../belief/ledger.ts';
import { recordRenameAlias } from '../page-state/rename-alias.ts';
import { PAGE_INLINE_MAX_BYTES } from '../page-size-policy.ts';
import { TRUST_TABLES } from '../trust/schema.ts';
import { withTrustKeep } from './context.ts';
import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { SYNC_IMPORT_PROVENANCE_OP } from './sync-holds.ts';
import { MERGED_PAGE_OP, SYNC_DELETE_TOMBSTONE_OP } from './sync-delete-tombstones.ts';
import { MERGED_HASH_PREFIX } from '../engine-sql/merged-hash.ts';
import { ORIGIN_TWIN_REASON, type OriginTwinVerdict } from './origin-twins.ts';

/** Link provenances re-derived from page bodies and frontmatter: a survivor with the same body re-derives each one. */
export const DERIVED_LINK_SOURCES = ['markdown', 'frontmatter', 'mentions', 'wikilink-resolved'];
/** Transition producers re-derived from page bodies; `explicit` and `manual` are stated by a person. */
const DERIVED_TRANSITION_PRODUCERS = ['timeline', 'frontmatter', 'inline', 'dream'];

export interface TwinMergePage { page_id: number; slug: string }
export interface TwinMergeResult { links_moved: number[]; facts_moved: number[]; transitions_moved: number; tags_moved: string[]; deduplicated: number }
export interface TwinMergeConflict { table: 'links' | 'link_transitions' | 'timeline_entries' | 'raw_data' | 'takes' | 'facts' | 'take_proposals' | 'open_loops'
  | 'entity_identities' | 'guest_marks' | 'guest_promotions' | 'synthesis_evidence' | 'page_label_guards' | 'files'; id: number; detail: string }

/** SQL: `record` describes the current delete of page `page`: a merge, an undo or a sync hid it. */
const deleteRecordSql = (record: string, page: string) => `${record}.op='${SYNC_DELETE_TOMBSTONE_OP}' AND ${record}.fingerprint=${page}.id::text AND (${record}.completed_keys->0->>'deleted_at')::timestamptz=${page}.deleted_at`;
/** SQL: `record` is the open record of the merge that hid page `page`. */
const mergeRecordSql = (record: string, page: string) => `${deleteRecordSql(record, page)} AND ${record}.completed_keys->0->>'kept_page_id' IS NOT NULL`;
/** SQL: a merge hid page `page` now or once. A later sync delete replaces its merge record, so the page has a row of its own (`noteMergedSql`); an older gbrain's checkpoint cleanup removes that row but keeps the merge record. */
const onceMergedSql = (page: string) => `EXISTS (SELECT 1 FROM op_checkpoints once WHERE once.fingerprint=${page}.id::text AND (once.op='${MERGED_PAGE_OP}' OR once.op='${SYNC_DELETE_TOMBSTONE_OP}' AND once.completed_keys->0->>'kept_page_id' IS NOT NULL))`;

/** SQL: the deleted page `page` has the mark of a merge and no record that fits: an older version merged it, or someone deleted it after a restore. Nothing tells the two apart, so it counts as merged. */
const unrecordedMergeSql = (page: string) => `${page}.database_only_reason='${ORIGIN_TWIN_REASON}' AND NOT EXISTS (SELECT 1 FROM op_checkpoints noted WHERE ${mergeRecordSql('noted', page)})`;

/**
 * SQL: the pages (`id`, `slug`) that the deleted page `page` was merged into; no row for any other page. The merge records
 * the hidden page's id, its delete time and the kept page's id, so renaming either page or changing an alias loses nothing.
 * The record is a `sync-delete-tombstone` with a `kept_page_id`, because an older gbrain on the same brain keeps that record
 * through its checkpoint cleanup, and keeps the page through its automatic purge.
 * For a merge from before that record, the alias names the kept page. The row ends with the kept page itself (purged). A
 * page whose kept page is unknown names itself (`keepRevertedPage`, `recordMergedTwins`).
 */
const mergedIntoSql = (page: string) => `SELECT kept.id, kept.slug FROM op_checkpoints merged JOIN pages kept ON kept.id::text=merged.completed_keys->0->>'kept_page_id'
    WHERE ${mergeRecordSql('merged', page)}
  UNION SELECT kept.id, kept.slug FROM slug_aliases merged_alias JOIN pages kept ON kept.source_id=merged_alias.source_id AND kept.slug=merged_alias.canonical_slug
    WHERE merged_alias.source_id=${page}.source_id AND merged_alias.alias_slug=${page}.slug AND ${unrecordedMergeSql(page)}`;

/**
 * SQL: page `page` is hidden and a merge folded it once, or an undo hid it again, so the automatic purge keeps it, also when
 * the page it was merged into is gone, and when a new file took its name and was removed again: its versions from before the
 * merge are still there. It asks for no date and no alias: every such guess once missed a real merge.
 */
export function mergedTwinSql(page: string): string {
  return `(${page}.deleted_at IS NOT NULL AND (${page}.database_only_reason IS NOT DISTINCT FROM '${ORIGIN_TWIN_REASON}' OR ${onceMergedSql(page)}))`;
}

/** SQL: notes for good that a merge or an undo hid the pages `p` of `where`: their versions from before stay with them, whatever deletes them later. */
const noteMergedSql = (where: string) => `WITH noted_pages AS (INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT '${MERGED_PAGE_OP}', p.id::text, '[]'::jsonb FROM pages p WHERE ${where} ON CONFLICT (op, fingerprint) DO NOTHING)`;

/** Writes the record of each merged twin (of all, or of `pageIds`) that has none that fits. The automatic purge calls it for merges an older version made, so a later rename or alias change can't lose the kept page, and for a merged page deleted again, so an older gbrain keeps it too. A record of a sync's delete stays: the file may come back. */
export async function recordMergedTwins(tx: Pick<BrainEngine, 'executeRaw'>, pageIds?: readonly number[]): Promise<void> {
  const pages = `${pageIds ? 'p.id=ANY($1::int[]) AND ' : ''}${mergedTwinSql('p')}`;
  await tx.executeRaw(`${noteMergedSql(pages)}
    INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
    SELECT '${SYNC_DELETE_TOMBSTONE_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'slug', p.slug,
      'kept_page_id', COALESCE((SELECT m.id FROM (${mergedIntoSql('p')}) m LIMIT 1), p.id), 'deleted_at', p.deleted_at))
    FROM pages p WHERE ${pages} AND NOT EXISTS (SELECT 1 FROM op_checkpoints noted WHERE ${deleteRecordSql('noted', 'p')})
    ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at=now(), completed_keys=EXCLUDED.completed_keys`, pageIds ? [[...pageIds]] : []);
}

/**
 * An older gbrain's automatic purge keeps a page with the record above, unless a live page of the source has the same
 * `content_hash`. The kept page usually has, so the hidden page's hash gets a prefix with its own id (another copy has
 * another hash) until its restore or purge. Needs a write context; `source` limits it to one source.
 */
export async function hideMergedHashes(tx: Pick<BrainEngine, 'executeRaw'>, source: string, pageIds?: readonly number[]): Promise<void> {
  await tx.executeRaw(`UPDATE pages p SET content_hash='${MERGED_HASH_PREFIX}'||p.id||':'||p.content_hash WHERE p.source_id=$1 AND NOT starts_with(p.content_hash, '${MERGED_HASH_PREFIX}')
    AND ${mergedTwinSql('p')} ${pageIds ? 'AND p.id=ANY($2::int[])' : ''}`, pageIds ? [source, [...pageIds]] : [source]);
}

/**
 * In a transaction that hides the live page `slug` again by reverting it to a version it was hidden in: undoing a write, a
 * restore or a file import. Such a page has a new delete time, and it may be a merged page, which the automatic purge must
 * not remove. Its record keeps the page it was merged into when it names one. Otherwise nobody knows whether a merge hid it
 * first: an older version left no record, an import clears the `origin_twin` mark, and a rename replaces the alias. So the
 * record then names the page itself, and the page stays until a person purges it.
 */
export async function keepRevertedPage(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<void> {
  const rows = await tx.executeRaw<{ id: number | string }>(`${noteMergedSql('p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NOT NULL')}
    INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
    SELECT '${SYNC_DELETE_TOMBSTONE_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'slug', p.slug, 'kept_page_id', COALESCE(k.id, p.id), 'deleted_at', p.deleted_at))
    FROM pages p LEFT JOIN op_checkpoints r ON r.op='${SYNC_DELETE_TOMBSTONE_OP}' AND r.fingerprint=p.id::text LEFT JOIN pages k ON k.id::text=r.completed_keys->0->>'kept_page_id'
    WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NOT NULL
    ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at=now(), completed_keys=EXCLUDED.completed_keys RETURNING fingerprint AS id`, [sourceId, slug]);
  if (rows.length) await hideMergedHashes(tx, sourceId, rows.map(row => Number(row.id)));
}

/** The sources with a merged page whose hash `hideMergedHashes` hasn't changed yet: one an older version merged. */
export async function sourcesWithOpenMergedHashes(engine: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> {
  return (await engine.executeRaw<{ source_id: string }>(`SELECT DISTINCT p.source_id FROM pages p WHERE NOT starts_with(p.content_hash, '${MERGED_HASH_PREFIX}') AND ${mergedTwinSql('p')} ORDER BY 1`)).map(row => row.source_id);
}

/** Every page a merge folded into another page and hid (`mergedTwinSql`). Nobody asked for their deletion, so the automatic purges keep them; a consented purge names and removes them. */
export async function readMergedTwins(engine: Pick<BrainEngine, 'executeRaw'>): Promise<Array<{ id: number; source_id: string; slug: string; age_hours: number }>> {
  return (await engine.executeRaw<{ id: number | string; source_id: string; slug: string; age_hours: number | string }>(`SELECT p.id, p.source_id, p.slug, extract(epoch FROM now()-p.deleted_at)/3600 AS age_hours FROM pages p WHERE ${mergedTwinSql('p')}`)).map(row => ({ ...row, id: Number(row.id), age_hours: Number(row.age_hours) }));
}

/**
 * What else names a merged copy only by its slug, moved along when another page takes that slug (a sync rename): a later purge
 * of that page deletes such rows by slug. The new slug is free, so nothing collides. `$1` the source, `$2` the old slug, `$3` the new one.
 */
const SLUG_ROWS: ReadonlyArray<readonly [table: string, sql: string]> = [
  ['take_proposals', 'UPDATE take_proposals SET page_slug=$3 WHERE source_id=$1 AND page_slug=$2'],
  ['open_loops', 'UPDATE open_loops SET page_slug=$3 WHERE source_id=$1 AND page_slug=$2'],
  ['core_edit_notices', 'UPDATE core_edit_notices SET slug=$3 WHERE source_id=$1 AND slug=$2'],
  ...['retrieval_feedback', 'retrieval_weights'].flatMap(table => [
    [table, `UPDATE ${table} SET element_key=$3 WHERE source_id=$1 AND element_kind='page' AND element_key=$2`],
    [table, `UPDATE ${table} SET element_key=$3||substr(element_key, length($2)+1) WHERE source_id=$1 AND element_kind='link' AND starts_with(element_key, $2||'|')`],
    [table, `UPDATE ${table} SET element_key=left(element_key, length(element_key)-length($2))||$3 WHERE source_id=$1 AND element_kind='link' AND right(element_key, length($2)+1)='|'||$2`],
  ] as Array<[string, string]>),
  ['people_promotion_receipts', `UPDATE people_promotion_receipts SET target_slug=CASE WHEN target_slug=$2 THEN $3 ELSE target_slug END,
      plan=replace(plan::text, to_json($2::text)::text, to_json($3::text)::text)::jsonb
    WHERE source_id=$1 AND (target_slug=$2 OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(plan->'moves', '[]'::jsonb)) m WHERE m->>'page'=$2))`],
];

/** In the transaction that moves the deleted page `pageId` from `oldSlug` to `newSlug`: keeps a merged copy's record and slug-keyed rows with it. Call it before the page moves. */
export async function keepMergedTwinWithSlug(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, pageId: number, oldSlug: string, newSlug: string): Promise<void> {
  await recordMergedTwins(tx, [pageId]);
  if (!(await readMergedTwinIds(tx, [pageId])).size) return;
  for (const [table, sql] of SLUG_ROWS) {
    if ((await tx.executeRaw<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [table]))[0]?.present) await tx.executeRaw(sql, [sourceId, oldSlug, newSlug]);
  }
}

/** The ids among `pageIds` that are merged copies. */
export async function readMergedTwinIds(engine: Pick<BrainEngine, 'executeRaw'>, pageIds: readonly number[]): Promise<Set<number>> {
  if (!pageIds.length) return new Set();
  return new Set((await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM pages p WHERE p.id=ANY($1::int[]) AND ${mergedTwinSql('p')}`, [[...pageIds]])).map(row => Number(row.id)));
}

/** The hidden copies merged into page `keptId`: they keep its text after the page itself is purged. */
export async function readMergedCopies(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, keptId: number): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NOT NULL AND p.id<>$2::int AND EXISTS (SELECT 1 FROM (${mergedIntoSql('p')}) m WHERE m.id=$2::int)
    ORDER BY p.slug`, [sourceId, keptId])).map(row => row.slug);
}

/**
 * Whether page `pageId` was merged once, and the page it was merged into still exists or another live page of the source holds the text of the twin or of
 * one of its versions: an owner purge of the twin tombstones all of that source-wide, and a restored backup replays it, so it
 * waits until neither is true.
 */
export async function twinTextStillUsed(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, pageId: number): Promise<boolean> {
  return (await engine.executeRaw(`SELECT 1 FROM pages t WHERE t.id=$2::int AND (t.database_only_reason IS NOT DISTINCT FROM '${ORIGIN_TWIN_REASON}' OR ${onceMergedSql('t')}) AND (EXISTS (SELECT 1 FROM (${mergedIntoSql('t')}) m WHERE t.deleted_at IS NOT NULL AND m.id<>t.id)
      OR t.database_only_reason='${ORIGIN_TWIN_REASON}' AND EXISTS (SELECT 1 FROM slug_aliases a JOIN pages k ON k.source_id=a.source_id AND k.slug=a.canonical_slug AND k.id<>t.id WHERE a.source_id=$1 AND a.alias_slug=t.slug)
      OR EXISTS (SELECT 1 FROM pages o JOIN (SELECT t.compiled_truth, t.timeline, regexp_replace(t.content_hash, '^${MERGED_HASH_PREFIX}[0-9]+:', '') AS content_hash UNION ALL SELECT v.compiled_truth, v.timeline, v.content_hash FROM page_versions v WHERE v.page_id=t.id) own
          ON md5(o.compiled_truth)=md5(own.compiled_truth) AND md5(COALESCE(o.timeline,''))=md5(COALESCE(own.timeline,'')) OR o.content_hash=own.content_hash
        WHERE o.source_id=$1 AND o.id<>t.id AND o.deleted_at IS NULL))`, [sourceId, pageId])).length > 0;
}

/**
 * Every table with a foreign key to `pages`, and what a merge does with the twin's rows: `moved` to the survivor (one
 * whose key the survivor already holds stays), `refused` when the survivor lacks the same row, or `kept` on the twin
 * without a check. A test compares this list with the schema, so a new table gets an answer.
 */
export const TWIN_PAGE_TABLES: Readonly<Record<string, 'moved' | 'refused' | 'kept'>> = {
  links: 'moved', link_transitions: 'moved', link_relationships: 'kept', timeline_entries: 'moved', raw_data: 'moved', tags: 'moved', files: 'moved',
  takes: 'refused', entity_identities: 'refused', guest_marks: 'refused', guest_promotions: 'refused', synthesis_evidence: 'refused', page_label_guards: 'refused',
  link_edge_proposals: 'kept', wanted_links: 'kept', secret_store_occurrence: 'kept', page_versions: 'kept', content_chunks: 'kept',
  page_body_manifest: 'kept', page_body_stagings: 'kept', page_segment_derivations: 'kept', page_derivation_spend: 'kept', page_embedding_budget: 'kept',
  page_extraction_state: 'kept', page_facts_reconcile: 'kept', page_mention_state: 'kept', page_view_digests: 'kept', extract_atoms_page_state: 'kept',
  chronicle_page_state: 'kept', conversation_publication_clock: 'kept',
};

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
    SELECT id, link_type, link_source, kind, occurred_on, producer, date_precision, ${MOVING} AS moving,
      ${MAP('from_page_id')} AS f, ${MAP('to_page_id')} AS t, ${MAP('origin_page_id')} AS o
    FROM link_transitions WHERE (${TOUCHES}) AND ${PAIR})
  SELECT s.id, s.producer, bool_and(s.date_precision=k.date_precision) AS same
  FROM m s JOIN m k ON s.moving AND k.id<>s.id AND k.f=s.f AND k.t=s.t AND k.link_type=s.link_type
    AND k.link_source IS NOT DISTINCT FROM s.link_source AND k.kind=s.kind
    AND k.occurred_on=s.occurred_on AND k.producer=s.producer AND k.o IS NOT DISTINCT FROM s.o AND (NOT k.moving OR k.id<s.id)
  GROUP BY s.id, s.producer`;

/** Rows of the twin that the merge would hide although the survivor doesn't hold the same; empty when it hides nothing. Read-only. */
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
  return [...links, ...transitions, ...timeline, ...raw, ...await rowsLeftOnTwin(exec, params)];
}

const conversationSlot = (alias: string) => CONVERSATION_SLOT_SQL.replace('source', `${alias}.source`);
/** SQL: conversation fact `s` may give up its slot to `o`, which holds the same value for the same readers and time. */
const slotYields = (s: string, o: string) => `(${conversationSlot(s)} AND ${s}.value IS NOT DISTINCT FROM ${o}.value AND ${['dim_status', 'visibility', 'valid_until'].map(col => `${s}.${col} IS NOT DISTINCT FROM ${o}.${col}`).join(' AND ')} AND (${o}.expired_at IS NULL OR ${s}.expired_at IS NOT NULL))`;
const same = (columns: string) => columns.split(' ').map(col => `o.${col} IS NOT DISTINCT FROM s.${col}`).join(' AND ');
const TAKE_COLUMNS = 'claim kind holder weight active since_date until_date source resolved_quality resolved_outcome resolved_value resolved_unit resolved_source resolved_by';
const FACT_COLUMNS = 'fact kind visibility notability context valid_from valid_until source confidence attributed_to claim_metric claim_value claim_unit claim_period event_type dimension value';

/**
 * Rows the merge leaves on the hidden twin although the survivor doesn't hold the same one. A row counts as held only when its content is equal: a row number says nothing about what the row says.
 */
const LEFT_ON_TWIN: ReadonlyArray<readonly [table: TwinMergeConflict['table'], detail: string, sql: string, derived?: readonly string[]]> = [
  ['links', 'a link a person made between the two pages', `SELECT id FROM links WHERE from_page_id IN ($1::int, $2::int) AND to_page_id IN ($1::int, $2::int)
      AND from_page_id<>to_page_id AND COALESCE(link_source, '')<>ALL($3::text[])
      AND NOT (link_source IS NULL AND COALESCE(link_type, '') IN ('', 'mentions') AND COALESCE(context, '')='')`, DERIVED_LINK_SOURCES],
  ['link_transitions', 'a relationship date a person set between the two pages', `SELECT id FROM link_transitions WHERE from_page_id IN ($1::int, $2::int) AND to_page_id IN ($1::int, $2::int)
      AND from_page_id<>to_page_id AND producer<>ALL($3::text[])`, DERIVED_TRANSITION_PRODUCERS],
  ['takes', 'a take the survivor does not hold', `SELECT s.id FROM takes s WHERE s.page_id=$1::int AND NOT EXISTS (SELECT 1 FROM takes o WHERE o.page_id=$2::int AND ${same(TAKE_COLUMNS)})`],
  ['facts', 'a fact the survivor does not hold', `SELECT s.id FROM facts s JOIN pages t ON t.id=$1::int JOIN pages k ON k.id=$2::int
      WHERE s.source_id=t.source_id AND s.source_markdown_slug=t.slug AND s.expired_at IS NULL AND NOT EXISTS (SELECT 1 FROM facts o
        WHERE o.source_id=k.source_id AND o.source_markdown_slug=k.slug AND o.expired_at IS NULL AND ${same(FACT_COLUMNS)}
          AND (o.entity_slug IS NOT DISTINCT FROM s.entity_slug OR (s.entity_slug=t.slug AND o.entity_slug=k.slug)))`],
  ['facts', 'a fact another page states about the twin and, with other wording or from someone else, about the survivor', `SELECT s.id FROM facts s JOIN pages t ON t.id=$1::int JOIN pages k ON k.id=$2::int
      JOIN facts o ON o.source_id=k.source_id AND o.entity_slug=k.slug AND o.source_markdown_slug=s.source_markdown_slug AND o.dimension=s.dimension AND o.value_hash=s.value_hash AND o.valid_from=s.valid_from
      WHERE s.source_id=t.source_id AND s.entity_slug=t.slug AND s.source_markdown_slug<>t.slug AND s.dimension IS NOT NULL
        AND NOT ${slotYields('s', 'o')} AND NOT (${slotYields('o', 's')} AND NOT ${conversationSlot('s')}) AND NOT (${same(FACT_COLUMNS)} AND (o.expired_at IS NULL)=(s.expired_at IS NULL))`],
  ['timeline_entries', "another page's timeline entry about the twin, for a day the survivor already has one", `SELECT s.id FROM timeline_entries s JOIN timeline_entries o ON o.event_page_id=$2::int AND o.date=s.date
      WHERE s.event_page_id=$1::int AND NOT (${same('summary source detail')} AND (o.page_id=s.page_id OR (s.page_id=$1::int AND o.page_id=$2::int)))`],
  ['files', "an attachment recorded under the twin's name without its page", `SELECT s.id FROM files s JOIN pages t ON t.id=$1::int
      WHERE s.page_id IS NULL AND s.page_slug=t.slug AND (s.source_id=t.source_id OR s.source_id IS NULL) AND t.id<>$2::int`],
  ['takes', "a take of the twin that another page cites", `SELECT DISTINCT s.id FROM synthesis_evidence e JOIN takes s ON s.page_id=e.take_page_id AND s.row_num=e.take_row_num
      WHERE e.take_page_id=$1::int AND e.synthesis_page_id NOT IN ($1::int, $2::int)`],
  ['take_proposals', 'a proposed take that waits for an answer', `SELECT s.id FROM take_proposals s JOIN pages t ON t.id=$1::int JOIN pages k ON k.id=$2::int
      WHERE s.source_id=t.source_id AND s.page_slug=t.slug AND s.status='pending' AND NOT EXISTS (SELECT 1 FROM take_proposals o
        WHERE o.source_id=k.source_id AND o.page_slug=k.slug AND ${same('claim_text kind holder')})`],
  ['open_loops', 'an open loop the survivor does not hold', `SELECT s.id FROM open_loops s JOIN pages t ON t.id=$1::int JOIN pages k ON k.id=$2::int
      WHERE s.source_id=t.source_id AND s.page_slug=t.slug AND s.status='open' AND NOT EXISTS (SELECT 1 FROM open_loops o WHERE o.source_id=k.source_id AND o.page_slug=k.slug AND ${same('loop_type summary')})`],
  ['entity_identities', 'an identity link the survivor does not share', `SELECT s.id FROM entity_identities s WHERE s.page_id=$1::int
      AND NOT EXISTS (SELECT 1 FROM entity_identities o WHERE o.page_id=$2::int AND o.entity_id=s.entity_id)`],
  ['guest_marks', 'a record that a guest wrote the page', 'SELECT page_id AS id FROM guest_marks WHERE page_id=$1::int AND page_id<>$2::int'],
  ['guest_promotions', 'a record of what became of a guest note', 'SELECT id FROM guest_promotions WHERE guest_page_id=$1::int AND guest_page_id<>$2::int'],
  ['synthesis_evidence', 'a cited take the survivor does not cite', `SELECT s.take_page_id AS id FROM synthesis_evidence s WHERE s.synthesis_page_id=$1::int
      AND NOT EXISTS (SELECT 1 FROM synthesis_evidence o WHERE o.synthesis_page_id=$2::int AND ${same('take_page_id take_row_num')})`],
  ['page_label_guards', 'a privacy label guard the survivor does not have', `SELECT s.page_id AS id FROM page_label_guards s WHERE s.page_id=$1::int
      AND NOT EXISTS (SELECT 1 FROM page_label_guards o WHERE o.page_id=$2::int AND o.tier=s.tier)`],
];

async function rowsLeftOnTwin(exec: Exec, pair: number[]): Promise<TwinMergeConflict[]> {
  const found: TwinMergeConflict[] = [];
  for (const [table, detail, sql, derived] of LEFT_ON_TWIN) {
    found.push(...(await exec.executeRaw<{ id: number }>(`${sql} ORDER BY 1`, derived ? [...pair, derived] : pair)).map(row => ({ table, id: Number(row.id), detail })));
  }
  return found;
}

/** A resolvable verdict becomes a hold (`twin_evidence_conflicts`) when merging any of its twins would hide something. Read-only. */
export async function holdLossyMerge(exec: Exec, verdict: OriginTwinVerdict): Promise<OriginTwinVerdict> {
  if (verdict.verdict !== 'resolve') return verdict;
  const losses: string[] = [];
  for (const twin of verdict.twins) {
    losses.push(...(await twinMergeConflicts(exec, verdict.survivor.id, twin.id)).map(c => `${twin.slug}: ${c.detail} (${c.table} ${c.id})`));
  }
  return losses.length ? { verdict: 'hold', canonical: verdict.canonical, reason: 'twin_evidence_conflicts', losses,
    claimants: [verdict.survivor, ...verdict.twins].sort((a, b) => a.id - b.id) } : verdict;
}

async function relationshipKeys(exec: Exec, table: 'links' | 'link_transitions', pageIds: number[]): Promise<RelationshipKey[]> {
  return (await exec.executeRaw<RelationshipKey>(`SELECT DISTINCT from_page_id, to_page_id, link_type FROM ${table}
    WHERE from_page_id=ANY($1::int[]) OR to_page_id=ANY($1::int[])`, [pageIds])).map(row => ({ from_page_id: Number(row.from_page_id), to_page_id: Number(row.to_page_id), link_type: row.link_type }));
}

type TwinMergeInput = { sourceId: string; incarnation: string; survivor: TwinMergePage; twin: TwinMergePage };

/** The merge states nothing new, so every row it moves, and the page it hides, keeps its trust tier and who wrote it. */
export function mergeTwinInto(tx: BrainEngine, input: TwinMergeInput): Promise<TwinMergeResult> {
  return withTrustKeep(tx, TRUST_TABLES, () => mergeTwin(tx, input));
}

async function mergeTwin(tx: BrainEngine, input: TwinMergeInput): Promise<TwinMergeResult> {
  const { sourceId, survivor, twin } = input;
  const params = [twin.page_id, survivor.page_id];
  const conflicts = await twinMergeConflicts(tx, survivor.page_id, twin.page_id);
  if (conflicts.length) {
    throw opError('revision_conflict', 'The duplicate page holds evidence its survivor does not, so the merge was refused.',
      `Merging ${twin.slug} into ${survivor.slug} in source ${sourceId} would hide ${conflicts.map(c => `${c.detail} (${c.table} ${c.id})`).join('; ')}. Nothing changed; the group needs a person (gbrain repair origin-twins --source ${sourceId}).`,
      { reason: 'twin_evidence_conflicts' });
  }
  // The hidden page keeps its own body, and saving one more large version would drop its oldest large one.
  const [body] = await tx.executeRaw<{ large: boolean }>(`SELECT body_storage='segmented' OR octet_length(compiled_truth)+octet_length(COALESCE(timeline,''))>$2 AS large FROM pages WHERE id=$1`, [twin.page_id, PAGE_INLINE_MAX_BYTES]);
  if (!body?.large) await tx.createVersion(twin.slug, { sourceId });
  await tx.executeRaw('UPDATE pages SET source_path=NULL, source_uri=NULL, database_only_reason=$2 WHERE id=$1', [twin.page_id, ORIGIN_TWIN_REASON]);
  const before = [...await relationshipKeys(tx, 'links', [twin.page_id]), ...await relationshipKeys(tx, 'link_transitions', [twin.page_id])];
  const linkLosers = (await tx.executeRaw<{ id: number }>(LINK_LOSERS, params)).map(row => Number(row.id));
  const transitionLosers = (await tx.executeRaw<{ id: number }>(TRANSITION_LOSERS, params)).map(row => Number(row.id));
  const movedLinks = (await tx.executeRaw<{ id: number }>(`UPDATE links SET from_page_id=${MAP('from_page_id')}, to_page_id=${MAP('to_page_id')}, origin_page_id=${MAP('origin_page_id')}
    WHERE ${MOVING} AND ${PAIR} AND id<>ALL($3::int[]) RETURNING id`, [...params, linkLosers])).map(row => Number(row.id));
  const movedTransitions = await tx.executeRaw(`UPDATE link_transitions SET from_page_id=${MAP('from_page_id')}, to_page_id=${MAP('to_page_id')}, origin_page_id=${MAP('origin_page_id')}
    WHERE ${MOVING} AND ${PAIR} AND id<>ALL($3::bigint[]) RETURNING id`, [...params, transitionLosers]);
  const statements: Array<[string, unknown[]]> = [
    [`UPDATE timeline_entries s SET page_id=$2 WHERE s.page_id=$1 AND NOT EXISTS (SELECT 1 FROM timeline_entries o WHERE o.page_id=$2 AND o.date=s.date
        AND md5(o.summary)=md5(s.summary) AND o.source=s.source)`, params],
    ['UPDATE timeline_entries s SET event_page_id=$2 WHERE s.event_page_id=$1 AND NOT EXISTS (SELECT 1 FROM timeline_entries o WHERE o.event_page_id=$2 AND o.date=s.date)', params],
    ['UPDATE raw_data r SET page_id=$2 WHERE r.page_id=$1 AND NOT EXISTS (SELECT 1 FROM raw_data o WHERE o.page_id=$2 AND o.source=r.source)', params],
    [`UPDATE tags o SET tag_source='added' WHERE o.page_id=$2 AND o.tag_source IS DISTINCT FROM 'added'
        AND EXISTS (SELECT 1 FROM tags s WHERE s.page_id=$1 AND s.tag=o.tag AND s.tag_source='added')`, params],
    ['UPDATE files SET page_id=$2, page_slug=$3 WHERE page_id=$1', [...params, survivor.slug]],
    [`UPDATE page_aliases a SET slug=$3 WHERE a.source_id=$1 AND a.slug=$2
        AND NOT EXISTS (SELECT 1 FROM page_aliases o WHERE o.source_id=$1 AND o.slug=$3 AND o.alias_norm=a.alias_norm AND o.origin=a.origin)`, [sourceId, twin.slug, survivor.slug]],
  ];
  for (const [sql, values] of statements) await tx.executeRaw(sql, values);
  const tagsMoved = (await tx.executeRaw<{ tag: string }>(`UPDATE tags s SET page_id=$2 WHERE s.page_id=$1 AND s.tag_source IS DISTINCT FROM 'frontmatter'
    AND NOT EXISTS (SELECT 1 FROM tags o WHERE o.page_id=$2 AND o.tag=s.tag) RETURNING tag`, params)).map(row => row.tag);
  // A conversation fact that would share a key keeps its row and gives up its slot, as in every other re-key (facts/ontology-rekey.ts), but only to an equal one (`slotYields`), and its `context` ends with what the slot said, as JSON so no other text reads the same.
  await tx.executeRaw(`UPDATE facts s SET context=concat_ws('; ', NULLIF(s.context,''), jsonb_build_object('slot', s.dimension, 'value', s.value, 'status', s.dim_status)::text), dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL FROM facts o
    WHERE s.source_id=$1 AND o.source_id=$1 AND o.dimension=s.dimension AND o.value_hash=s.value_hash AND o.source_markdown_slug=s.source_markdown_slug AND o.valid_from=s.valid_from
      AND s.source_markdown_slug<>$2 AND ${slotYields('s', 'o')} AND ((s.entity_slug=$2 AND o.entity_slug=$3) OR (s.entity_slug=$3 AND o.entity_slug=$2 AND NOT ${conversationSlot('o')}))`, [sourceId, twin.slug, survivor.slug]);
  const factIds = (await tx.executeRaw<{ id: number }>(`UPDATE facts s SET entity_slug=$3 WHERE s.source_id=$1 AND s.entity_slug=$2
    AND s.source_markdown_slug IS DISTINCT FROM $2 AND NOT EXISTS (SELECT 1 FROM facts o WHERE s.dimension IS NOT NULL AND o.source_id=$1 AND o.entity_slug=$3
      AND o.dimension=s.dimension AND o.value_hash=s.value_hash AND o.source_markdown_slug=s.source_markdown_slug AND o.valid_from=s.valid_from) RETURNING s.id`, [sourceId, twin.slug, survivor.slug])).map(row => Number(row.id));
  await recordRenameAlias(tx, sourceId, twin.slug, survivor.slug);
  const after = [...await relationshipKeys(tx, 'links', [survivor.page_id]), ...await relationshipKeys(tx, 'link_transitions', [survivor.page_id])];
  await refreshRelationships(tx, [...before, ...after]);
  noteBelief({ kind: 'transferred', fromSlug: twin.slug, table: 'links', ids: movedLinks });
  noteBelief({ kind: 'transferred', fromSlug: twin.slug, table: 'facts', ids: factIds });
  await tx.softDeletePage(twin.slug, { sourceId });
  await recordMergedTwins(tx, [twin.page_id]);
  await hideMergedHashes(tx, sourceId, [twin.page_id]);
  await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [SYNC_IMPORT_PROVENANCE_OP, `${sourceId}:${input.incarnation}:${twin.page_id}`]);
  return { links_moved: movedLinks, facts_moved: factIds, transitions_moved: movedTransitions.length, tags_moved: tagsMoved, deduplicated: linkLosers.length + transitionLosers.length };
}
