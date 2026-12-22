/**
 * #13632: a page a connector or transcript importer soft-deletes because its item is gone at the source is that
 * source's decision, not the owner's. The page is hidden at once like any other deletion, and the retention purge still
 * erases it, unless the owner added something to it: a take, a timeline entry, a saved fact, a tag, a link, or text of
 * their own. Such a page stays hidden and stored until the owner erases it (`gbrain delete <slug> --purge`) or restores it.
 *
 * The delete records its tombstone in its own transaction: one `op_checkpoints` row per page (op `source-delete-tombstone`,
 * fingerprint = the page id). A record is open while its page is still soft-deleted at the recorded `deleted_at`; a
 * restore, a purge or a later delete closes it, and only then may the checkpoint sweep drop it. A connector's tombstone
 * from before records existed is recognized by its uncompacted committed `connector_v2_delete` receipt. A page the owner
 * deleted never has one. Google and Apple Contacts pages are named after a person, so a later contact of the same name
 * could take a kept page over (#13087): they record nothing yet and keep the plain retention window.
 *
 * What is counted as the owner's is everything not known to come from the source or from an extractor reading the page:
 * a take, entry or fact whose writer is unknown counts. No engine-sql imports, so `engine-sql/pages.ts` may import it.
 */
import type { BrainEngine } from '../engine.ts';
import { PAGE_EXTRACTION_SOURCE_LIST } from '../facts/gone-page-facts.ts';
import { maintenanceTransaction } from './attribution.ts';
import { withTrustKeep } from './context.ts';
import { finishPurgeArgv, OWED_PURGE_OP } from './derived-origin-hold.ts';

export const SOURCE_DELETE_TOMBSTONE_OP = 'source-delete-tombstone';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');
const channel = (alias: string) => `COALESCE(${alias}.write_origin->>'channel','')`;

/** The page's text was last written by a page edit, not by its connector's import. */
const OWNER_TEXT_SQL = (alias: string) => `${channel(alias)} IN ('cli:put_page','mcp:put_page','cli:edit_page','mcp:edit_page','cli:append_page','mcp:append_page')`;

/** Kinds whose deletions are not recorded: pages named after a person (#13087), and works the owner removes himself. */
const UNRECORDED_KINDS: readonly string[] = ['google', 'apple-contacts', 'published-works'];

/**
 * `deletedBy`: the source kind. `ownerText`: whether the page's text is the owner's, when the caller knows it (an importer
 * that writes its pages through put_page, a caller that wrote to the page just before); read from the page otherwise.
 */
export interface SourceDelete { deletedBy: string; ownerText?: boolean }

/** The live pages among `slugs` whose text the owner wrote. */
export async function ownerTextSlugs(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
    AND ${OWNER_TEXT_SQL('p')}`, [sourceId, [...slugs]])).map(row => row.slug);
}

/** Soft-deletes `slugs` inside the caller's attributed transaction and records each tombstone (UNRECORDED_KINDS excepted); returns the pages it hid. */
export async function softDeleteSourcePagesInTransaction(tx: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  if (!slugs.length) return [];
  const recorded = !UNRECORDED_KINDS.includes(del.deletedBy);
  const edited = !recorded || del.ownerText === false ? [] : del.ownerText ? [...slugs] : await ownerTextSlugs(tx, sourceId, slugs);
  const deleted = await withTrustKeep(tx, ['pages'], () => tx.softDeletePages([...slugs], { sourceId }));
  if (recorded && deleted.length) await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_by', $2::text,
      'owner_text', p.slug = ANY($5::text[]), 'deleted_at', p.deleted_at)), now()
    FROM pages p WHERE p.source_id = $3 AND p.slug = ANY($4::text[]) AND p.deleted_at IS NOT NULL
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [SOURCE_DELETE_TOMBSTONE_OP, del.deletedBy, sourceId, deleted, edited]);
  return deleted;
}

/** The same outside a transaction, for a brain without managed persistence. */
export function softDeleteSourcePages(engine: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  return maintenanceTransaction(engine, tx => softDeleteSourcePagesInTransaction(tx, sourceId, slugs, del));
}

const recordSql = (alias: string) => `sdt.op = '${SOURCE_DELETE_TOMBSTONE_OP}' AND sdt.fingerprint = ${alias}.id::text
      AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz`;
const receiptSql = (alias: string) => `sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id AND sdr.intent IS NOT NULL AND NOT sdr.compacted
      AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'connector_v2_delete' AND sdr.intent->>'connector' NOT IN (${list(UNRECORDED_KINDS)}) AND sdr.completed_at >= ${alias}.deleted_at`;
/** The page's text was the owner's when its source deleted it; only a record says so. */
const RECORDED_TEXT_SQL = (alias: string) => `EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE ${recordSql(alias)} AND sdt.completed_keys->0->>'owner_text' = 'true')`;
const TAKES_SQL = (alias: string) => `FROM takes sdk WHERE sdk.page_id = ${alias}.id AND ${channel('sdk')} NOT LIKE 'connector:%'`;
const TIMELINE_SQL = (alias: string) => `FROM timeline_entries sdl WHERE sdl.page_id = ${alias}.id AND sdl.event_page_id IS NULL
      AND ${channel('sdl')} NOT LIKE 'connector:%' AND ${channel('sdl')} NOT IN ('derive:chronicle','derive:meeting_timeline')`;
const FACTS_SQL = (alias: string) => `FROM facts sdf WHERE sdf.source_id = ${alias}.source_id AND sdf.expired_at IS NULL
      AND (sdf.source_markdown_slug = ${alias}.slug OR (sdf.source_markdown_slug IS NULL AND sdf.entity_slug = ${alias}.slug))
      AND ${channel('sdf')} NOT LIKE 'connector:%' AND COALESCE(sdf.source_session,'') NOT LIKE 'connector:%'
      AND COALESCE(sdf.source,'') NOT IN (${list([...PAGE_EXTRACTION_SOURCE_LIST, 'sweep:corpus'])})
      AND COALESCE(sdf.source,'') NOT LIKE 'cli:extract-conversation-facts%' AND COALESCE(sdf.source,'') NOT LIKE 'transcript:%' AND COALESCE(sdf.source,'') NOT LIKE 'connector:%'
      AND split_part(COALESCE(sdf.context,''), ' ', 1) <> ${alias}.slug`;

const TAGS_SQL = (alias: string) => `FROM tags sdg WHERE sdg.page_id = ${alias}.id AND sdg.tag_source = 'added'`;
const LINKS_SQL = (alias: string) => `FROM links sdn WHERE ${alias}.id IN (sdn.from_page_id, sdn.to_page_id) AND sdn.link_source = 'manual'`;
/** What the owner added, by the name the list reports it under. */
const ADDED_SQL = { takes: TAKES_SQL, timeline_entries: TIMELINE_SQL, facts: FACTS_SQL, tags: TAGS_SQL, links: LINKS_SQL } as const;
type AddedKind = keyof typeof ADDED_SQL;
const ADDED_KINDS = Object.keys(ADDED_SQL) as AddedKind[];

/**
 * SQL predicate for a purge scan over `pages` aliased `alias`: the page is not a source deletion that holds something the
 * owner added. A page whose explicit owner purge is still owed is not held.
 */
export function sourceDeletePurgeHold(alias: string): string {
  const added = [RECORDED_TEXT_SQL(alias), ...ADDED_KINDS.map(kind => `EXISTS (SELECT 1 ${ADDED_SQL[kind](alias)})`)].join(' OR ');
  return `NOT ((EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE ${recordSql(alias)}) OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE ${receiptSql(alias)}))
    AND (${added}) AND NOT EXISTS (SELECT 1 FROM op_checkpoints sdo WHERE sdo.op = '${OWED_PURGE_OP}' AND sdo.fingerprint = ${alias}.id::text))`;
}

/** A page the purge keeps for what the owner added to it; the counts say how much that is. */
export interface KeptPage { source_id: string; slug: string; title: string; deleted_at: string; deleted_by: string; added: Record<AddedKind, number> & { edited_text: boolean; total: number };
  restore_argv: string[]; purge_argv: string[] }

/** Every kept page deleted more than `olderThanHours` ago, oldest first. For the owner's own machine: it names hidden pages. */
export async function listKeptPages(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<KeptPage[]> {
  const rows = await engine.executeRaw<{ source_id: string; slug: string; title: string; deleted_at: Date | string; deleted_by: string; edited_text: boolean } & Record<AddedKind, number>>(
    `SELECT p.source_id, p.slug, p.title, p.deleted_at,
      COALESCE((SELECT sdt.completed_keys->0->>'deleted_by' FROM op_checkpoints sdt WHERE ${recordSql('p')}),
        (SELECT sdr.intent->>'connector' FROM persistence_requests sdr WHERE ${receiptSql('p')} LIMIT 1)) AS deleted_by,
      ${ADDED_KINDS.map(kind => `(SELECT count(*)::int ${ADDED_SQL[kind]('p')}) AS ${kind}`).join(', ')}, ${RECORDED_TEXT_SQL('p')} AS edited_text
      FROM pages p
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND NOT (${sourceDeletePurgeHold('p')})
      ORDER BY p.deleted_at, p.source_id, p.slug`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map(({ takes, timeline_entries, facts, tags, links, edited_text, deleted_at, ...row }) => ({ ...row, deleted_at: new Date(deleted_at).toISOString(),
    added: { takes, timeline_entries, facts, tags, links, edited_text, total: takes + timeline_entries + facts + tags + links + (edited_text ? 1 : 0) },
    restore_argv: ['gbrain', 'restore', row.slug, '--source-id', row.source_id, '--force'],
    purge_argv: finishPurgeArgv(row.source_id, row.slug) }));
}

/** How many pages `listKeptPages` returns. */
export async function countKeptPages(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages p
    WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND NOT (${sourceDeletePurgeHold('p')})`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return row?.n ?? 0;
}
