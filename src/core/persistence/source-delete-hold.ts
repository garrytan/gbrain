/**
 * #13632: a page a connector or transcript importer soft-deletes because its item is gone at the source is that
 * source's decision, not the owner's. The page is hidden at once like any other deletion, and the retention purge still
 * erases it, unless the owner added something to it: a take, a timeline entry, a saved fact, a tag, a link, or text of
 * their own. Such a page stays hidden and stored until the owner erases it (`gbrain delete <slug> --purge`) or restores it.
 *
 * The delete records its tombstone in its own transaction: one `op_checkpoints` row per page (op `source-delete-tombstone`,
 * fingerprint = the page id). A record is open while its page is still soft-deleted at the recorded `deleted_at`; a
 * restore, a purge or a later delete closes it, and only then may the checkpoint sweep drop it. A connector's tombstone
 * from before records existed is recognized by its committed `connector_v2_delete` receipt, and gets a record before that
 * receipt is compacted (recordSourceDeleteReceipts). A page the owner
 * deleted never has one. Google and Apple Contacts pages are named after a person, so a later contact of the same name
 * could take a kept page over (#13087): they record nothing yet and keep the plain retention window.
 *
 * A kept page can outlive the 72 hours, so `include_deleted` shows a source-deleted page only to the local CLI and the owner
 * (sourceDeletedClosed in ops/get-page-projection.ts); every other caller reads, restores and writes it as a missing page.
 *
 * What is counted as the owner's is everything not known to come from the source or from an extractor reading the page:
 * a take, entry or fact whose writer is unknown counts. The writers are in
 * source-delete-tombstones.ts; this file imports no writer, so `engine-sql/pages.ts` stays light enough for the OpenClaw plugin.
 */
import type { BrainEngine } from '../engine.ts';
import { PAGE_EXTRACTION_SOURCE_LIST } from '../facts/gone-page-facts.ts';
import { tablesReadableUnderRlsSql } from '../facts/provenance-slug-sql.ts';
import { MANAGED_LINK_SOURCES } from '../links-fence.ts';
import { TRUSTED_IMPORTER_VIAS } from './importer-vias.ts';
import { OWED_PURGE_OP } from './derived-origin-hold.ts';

export const SOURCE_DELETE_TOMBSTONE_OP = 'source-delete-tombstone';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');
const channel = (alias: string) => `COALESCE(${alias}.write_origin->>'channel','')`;

/** The write channels of a connector, an importer, an extractor or another gbrain job; a person or agent writes as `cli:<op>` or `mcp:<op>`. */
const SYSTEM_CHANNEL = '^(connector:|derive:|ingest:|import(:|$)|managed_|canonical_|code_projection_|derivation_unreadable$)';
/** The tier backfill's channels: it stamped rows whose writer was not recorded. */
const UNKNOWN_CHANNEL = '^(trust_(backfill|claim|relower))?$';
/** A page's prose: its text without the fences gbrain keeps (takes, facts, links), whose rows are counted on their own. */
const proseSql = (text: string) => `btrim(regexp_replace(regexp_replace(COALESCE(${text},''), '<!--- gbrain:[a-z]+?:begin -->.*?<!--- gbrain:[a-z]+?:end -->', '', 'g'), '(## (Takes|Facts|Links)|\\s)+', ' ', 'g'))`;

/** Journaled operations that save page text for a person or agent; a connector's import is a `submit_job`. */
const TEXT_OPERATIONS = ['put_page', 'put_pages', 'capture', 'edit_page', 'append_page', 'revert_version', 'restore_page'];
/** A text to compare: its prose, or the content hash of a page over 1 MiB, whose row holds no body. */
const comparableSql = (row: string) => `CASE WHEN ${row}.compiled_truth IS NULL THEN COALESCE(${row}.content_hash, '') ELSE ${proseSql(`${row}.compiled_truth`)} END`;
/**
 * The recorded origin of `row`'s text. An edit of a page over 1 MiB changes no column the trust trigger watches, so such a
 * row keeps the origin of an earlier text: it counts only when it names the request that wrote this revision.
 */
const originSql = (row: string, requestId: string) => `(CASE WHEN ${row}.body_storage <> 'segmented' OR ${row}.write_origin->>'request_id' = ${row}.${requestId}::text THEN ${row}.write_origin END)`;
/**
 * Who wrote the text of `row` (a page or a saved version), 'owner', 'system' or 'unknown': by its write channel, else by the
 * journaled request `requestId`. A transcript importer saves its pages as page edits, so its own mark comes first: on the
 * row, or for a text saved before rows had one, on the request the row names (a delete moves the page's own request column).
 */
const writerSql = (row: string, requestId: string) => {
  const origin = originSql(row, requestId);
  const via = `COALESCE(${origin}->>'channel', '')`;
  return `CASE WHEN ${origin}->>'importer' IS NOT NULL
        OR EXISTS (SELECT 1 FROM persistence_requests sdi WHERE sdi.id = COALESCE(CASE WHEN ${origin}->>'request_id' ~ '^[0-9a-f-]{36}$' THEN (${origin}->>'request_id')::uuid END, ${row}.${requestId}) AND sdi.intent->>'ingested_via' IN (${list(TRUSTED_IMPORTER_VIAS)})) THEN 'system'
      WHEN ${via} !~ '${UNKNOWN_CHANNEL}' THEN CASE WHEN ${via} ~ '${SYSTEM_CHANNEL}' THEN 'system' ELSE 'owner' END
      ELSE COALESCE((SELECT CASE WHEN sdw.operation = 'submit_job' THEN 'system' WHEN sdw.operation IN (${list(TEXT_OPERATIONS)}) THEN 'owner' END
        FROM persistence_requests sdw WHERE sdw.id = ${row}.${requestId}), 'unknown') END`;
};

/**
 * The page's text, now or in a saved version, was written by a person or agent and not by its importer. A text whose writer
 * was not recorded counts when it differs from the oldest text saved, which is what the importer first wrote, or when that
 * text is gone: older versions were pruned, or none was ever saved. It does not count when the page names its importer as the
 * author of exactly this text.
 */
export const OWNER_TEXT_SQL = (alias: string) => `EXISTS (SELECT 1 FROM (
      SELECT ${comparableSql(alias)} AS body, CASE WHEN COALESCE(${originSql(alias, 'revision_write_request_id')}->>'channel', '') ~ '${UNKNOWN_CHANNEL}'
          AND (starts_with(${alias}.content_author, 'connector:') OR ${alias}.content_author IN (${list(TRUSTED_IMPORTER_VIAS)})) AND ${alias}.content_author_hash = ${alias}.content_hash
        THEN 'system' ELSE ${writerSql(alias, 'revision_write_request_id')} END AS writer
      UNION ALL SELECT ${comparableSql('sdv')}, ${writerSql('sdv', 'write_request_id')} FROM page_versions sdv WHERE sdv.page_id = ${alias}.id) sdx
      WHERE sdx.writer = 'owner' OR (sdx.writer = 'unknown'
        AND (${alias}.version_history_gap_at IS NOT NULL OR sdx.body IS DISTINCT FROM (SELECT ${comparableSql('sdo')} FROM page_versions sdo WHERE sdo.page_id = ${alias}.id ORDER BY sdo.id LIMIT 1))))`;

/**
 * Before the source changes or deletes a page: when nobody knows who wrote its text and no older one is saved, that is a gap
 * in its history. `gbrain migrate --to` before 0.60.273.0 copied pages without their versions and writers. Without the mark
 * the version saved now would pass for what the importer first wrote, and an edit in it would no longer count as the owner's.
 * Await it before the page write: inside `pipelined` the version would be saved after that write and carry the importer's name.
 */
export async function markUnclearText(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw(`UPDATE pages p SET version_history_gap_at = now() WHERE p.source_id = $1 AND p.slug = $2 AND p.version_history_gap_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id) AND ${writerSql('p', 'revision_write_request_id')} = 'unknown' AND ${OWNER_TEXT_SQL('p')}`, [sourceId, slug]);
}

/** Kinds whose deletions are not recorded: pages named after a person (#13087), and works the owner removes himself. */
export const UNRECORDED_KINDS: readonly string[] = ['google', 'apple-contacts', 'published-works'];

const recordSql = (alias: string) => `sdt.op = '${SOURCE_DELETE_TOMBSTONE_OP}' AND sdt.fingerprint = ${alias}.id::text
      AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz`;
const receiptSql = (alias: string) => `sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id AND sdr.intent IS NOT NULL AND NOT sdr.compacted
      AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'connector_v2_delete' AND sdr.intent->>'connector' NOT IN (${list(UNRECORDED_KINDS)}) AND sdr.completed_at >= ${alias}.deleted_at
      AND COALESCE(sdr.outcome->>'noop','false') <> 'true'`;
/** False when row-level security hides the records from this role: it then can't tell who deleted a page, so every deleted page counts as deleted at its source. */
const RECORDS_READABLE_SQL = tablesReadableUnderRlsSql(['op_checkpoints', 'persistence_requests'], 'sdp', { allowRestrictive: true });
/** SQL: `alias` (a `pages` row) is hidden because its item is gone at the source: an open record or receipt names this soft delete. */
export const sourceDeletedSql = (alias: string): string => `(${alias}.deleted_at IS NOT NULL AND (EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE ${recordSql(alias)})
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE ${receiptSql(alias)}) OR NOT ${RECORDS_READABLE_SQL}))`;
/** Whether `slug` is a page hidden because its item is gone at the source. */
export async function goneAtSource(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<boolean> {
  return (await engine.executeRaw(`SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND ${sourceDeletedSql('p')}`, [sourceId, slug])).length > 0;
}
const TAKES_SQL = (alias: string) => `FROM takes sdk WHERE sdk.page_id = ${alias}.id AND ${channel('sdk')} NOT LIKE 'connector:%'`;
const TIMELINE_SQL = (alias: string) => `FROM timeline_entries sdl WHERE sdl.page_id = ${alias}.id AND sdl.event_page_id IS NULL
      AND ${channel('sdl')} NOT LIKE 'connector:%' AND ${channel('sdl')} NOT IN ('derive:chronicle','derive:meeting_timeline')`;
const FACTS_SQL = (alias: string) => `FROM facts sdf WHERE sdf.source_id = ${alias}.source_id AND sdf.expired_at IS NULL
      AND (sdf.source_markdown_slug = ${alias}.slug OR (sdf.source_markdown_slug IS NULL AND sdf.entity_slug = ${alias}.slug))
      AND (${channel('sdf')} IN ('cli:remember','mcp:remember') OR (${channel('sdf')} NOT LIKE 'connector:%'
        AND COALESCE(sdf.source_session,'') <> 'connector:' || ${alias}.source_id || ':' || ${alias}.slug
        AND COALESCE(sdf.source,'') NOT IN (${list([...PAGE_EXTRACTION_SOURCE_LIST, 'sweep:corpus'])}) AND COALESCE(sdf.source,'') NOT LIKE 'cli:extract-conversation-facts%'
        AND split_part(COALESCE(sdf.context,''), ' ', 1) <> ${alias}.slug))`;

const TAGS_SQL = (alias: string) => `FROM tags sdg WHERE sdg.page_id = ${alias}.id AND sdg.tag_source = 'added'`;
const LINKS_SQL = (alias: string) => `FROM links sdn WHERE ${alias}.id IN (sdn.from_page_id, sdn.to_page_id) AND COALESCE(sdn.link_source,'markdown') NOT IN (${list(MANAGED_LINK_SOURCES)})`;
/** What the owner added, by the name the list reports it under. */
const ADDED_SQL = { takes: TAKES_SQL, timeline_entries: TIMELINE_SQL, facts: FACTS_SQL, tags: TAGS_SQL, links: LINKS_SQL } as const;
type AddedKind = keyof typeof ADDED_SQL;
const ADDED_KINDS = Object.keys(ADDED_SQL) as AddedKind[];

/**
 * SQL predicate for a purge scan over `pages` aliased `alias`: the page is not a source deletion that holds something the
 * owner added. A page whose explicit owner purge is still owed is not held.
 */
export function sourceDeletePurgeHold(alias: string): string {
  const added = [OWNER_TEXT_SQL(alias), ...ADDED_KINDS.map(kind => `EXISTS (SELECT 1 ${ADDED_SQL[kind](alias)})`)].join(' OR ');
  return `NOT (${sourceDeletedSql(alias)}
    AND (${added}) AND NOT EXISTS (SELECT 1 FROM op_checkpoints sdo WHERE sdo.op = '${OWED_PURGE_OP}' AND sdo.fingerprint = ${alias}.id::text))`;
}

/**
 * Writes the missing records of pages a connector deleted before records existed (or an older gbrain on this database
 * deleted since), from their receipts: `requestId` alone, or every one.
 */
export async function recordSourceDeleteReceipts(engine: Pick<BrainEngine, 'executeRaw'>, requestId?: string): Promise<void> {
  await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT DISTINCT ON (p.id) '${SOURCE_DELETE_TOMBSTONE_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id,
      'deleted_by', sdr.intent->>'connector', 'deleted_at', p.deleted_at)), now()
    FROM pages p JOIN persistence_requests sdr ON ${receiptSql('p')}
    WHERE p.deleted_at IS NOT NULL AND ($1::uuid IS NULL OR sdr.id = $1::uuid) AND NOT EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE ${recordSql('p')})
    ORDER BY p.id, sdr.completed_at DESC
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`, [requestId ?? null]);
}

/** A page the purge keeps for what the owner added to it; the counts say how much that is. */
export interface KeptPage { source_id: string; slug: string; title: string; deleted_at: string; deleted_by: string; added: Record<AddedKind, number> & { edited_text: boolean; total: number };
  restore_argv: string[]; purge_argv: string[];
  /** The purge can't be undone: an agent asks the user about this one page before it runs `purge_argv`. */
  purge_ask_user: true }

/**
 * Every kept page deleted more than `olderThanHours` ago, oldest first. For the owner's own machine: it names hidden pages.
 * Both commands carry the listed revision, so neither touches a page whose item came back since.
 */
export async function listKeptPages(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<KeptPage[]> {
  const rows = await engine.executeRaw<{ source_id: string; slug: string; title: string; revision: string; deleted_at: Date | string; deleted_by: string; edited_text: boolean } & Record<AddedKind, number>>(
    `SELECT p.source_id, p.slug, p.title, p.knowledge_revision::text AS revision, p.deleted_at,
      COALESCE((SELECT sdt.completed_keys->0->>'deleted_by' FROM op_checkpoints sdt WHERE ${recordSql('p')}),
        (SELECT sdr.intent->>'connector' FROM persistence_requests sdr WHERE ${receiptSql('p')} LIMIT 1)) AS deleted_by,
      ${ADDED_KINDS.map(kind => `(SELECT count(*)::int ${ADDED_SQL[kind]('p')}) AS ${kind}`).join(', ')}, ${OWNER_TEXT_SQL('p')} AS edited_text
      FROM pages p
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND NOT (${sourceDeletePurgeHold('p')})
      ORDER BY p.deleted_at, p.source_id, p.slug`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map(({ takes, timeline_entries, facts, tags, links, edited_text, deleted_at, revision, ...row }) => ({ ...row, deleted_at: new Date(deleted_at).toISOString(),
    added: { takes, timeline_entries, facts, tags, links, edited_text, total: takes + timeline_entries + facts + tags + links + (edited_text ? 1 : 0) },
    restore_argv: ['gbrain', 'restore', row.slug, '--source-id', row.source_id, '--expected-revision', revision],
    purge_argv: ['gbrain', 'delete', row.slug, '--purge', '--source-id', row.source_id, '--expected-revision', revision], purge_ask_user: true }));
}

/** How many pages `listKeptPages` returns. */
export async function countKeptPages(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages p
    WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND NOT (${sourceDeletePurgeHold('p')})`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return row?.n ?? 0;
}
