/**
 * A page its owner purged stays gone when the provider changes the item it was made for, or when the chat it holds goes on.
 * The purge keeps the hash of the page's text (`page_purges`), which the next text no longer has, so it keeps the hash of
 * the item's or the chat's id as well.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { CHAT_ID_IN_TEXT, chatIdsIn, partNames, partOf, uuidOf } from '../transcripts/chat-id.ts';
import { endsInHashOf, isPageOfItem, isSurelyPageOfItem, ITEM_IDS, itemBeforeSql, itemIds, itemLeft, keptPageSql, leftLine, markOfItem, onceConnectorTextSql, pagesNamingItem } from './owner-labels.ts';

const MARK = 'item:';
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');
/** The id of one page of a chat (`transcriptPartId`): the hash of the chat's id with the page's number. */
const CHAT_PAGE = /^(.+-([0-9a-f]{12})[0-9a-f]{4}-p)[1-9]\d*$/;

/** Whether a page of this item was deleted or purged here. */
export async function wasHere(engine: BrainEngine, sourceId: string, item: Record<string, unknown>): Promise<boolean> {
  const [row] = await engine.executeRaw<{ was: boolean }>(`SELECT EXISTS (SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=$2)
    OR EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NOT NULL AND frontmatter @> $3::text::jsonb) AS was`, [sourceId, markOfItem(item), JSON.stringify(item)]);
  return row!.was;
}

type LivePage = Parameters<typeof isPageOfItem>[0] & { made_at: number; /** Some of its versions are gone, so they don't tell any more who made it. */ has_gap: boolean };
const pageSql = `SELECT slug, type, title, frontmatter, EXTRACT(EPOCH FROM created_at)::float8 AS made_at, version_history_gap_at IS NOT NULL AS has_gap, ${keptPageSql('pages')} AS kept,
  ${onceConnectorTextSql('pages')} AS text FROM pages`;

/** The live pages that name the item, not counting page `except`. `sure`: it is the one that the item's sync writes on, so a purge of another page doesn't keep the item out. */
async function pagesNaming(engine: BrainEngine, sourceId: string, item: Record<string, unknown>, except: number): Promise<Array<LivePage & { sure: boolean }>> {
  const pages = await engine.executeRaw<LivePage>(`${pageSql} WHERE source_id=$1 AND deleted_at IS NULL AND id<>$2 AND frontmatter @> $3::text::jsonb`, [sourceId, except, JSON.stringify(item)]);
  const key = ITEM_IDS.find(key => typeof item[key] === 'string');
  if (!key || !pages.length) return pages.map(page => ({ ...page, sure: isSurelyPageOfItem(page, item) }));
  const own = new Set((await pagesNamingItem(engine, sourceId, key, item[key] as string)).filter(page => page.own && page.live).map(page => page.slug));
  return pages.map(page => ({ ...page, sure: own.has(page.slug) }));
}

/** Whether another live page was the item's before somebody replaced its text, such as the page that the purged one is a copy of. */
async function anotherLeft(engine: BrainEngine, sourceId: string, item: Record<string, unknown>, except: number): Promise<boolean> {
  const [row] = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND id<>$2 AND frontmatter @> $3::text::jsonb LIMIT 1`, [sourceId, except, leftLine(item)]);
  return row !== undefined;
}

/**
 * The provider's ids of the chats a page may hold: every one in its name, header and text, so that none comes back. A page
 * that the importer wrote holds one chat; its text only mentions others.
 */
async function chatsOf(engine: BrainEngine, sourceId: string, pageId: number, page: LivePage): Promise<string[]> {
  const named = chatIdsIn(`${page.slug} ${JSON.stringify(page.frontmatter ?? {})}`);
  if ((page.frontmatter as Record<string, unknown> | null)?.transcript_import) return named;
  const chats = new Set([...named, ...await linkedChats(engine, [pageId])]), { base, number } = partOf(page.slug);
  if (named.length || !number) return [...chats];
  // A later part of a page that some program split may name its chat only on the first one, and mention others.
  const first = await engine.executeRaw<{ id: number; slug: string; frontmatter: unknown }>('SELECT id, slug, frontmatter FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])', [sourceId, [base, ...partNames(base, 1)]]);
  return [...new Set([...chats, ...first.flatMap(({ slug, frontmatter }) => chatIdsIn(`${slug} ${JSON.stringify(frontmatter ?? {})}`)), ...await linkedChats(engine, first.map(({ id }) => Number(id)))])];
}

/** The chats that the pages' text links to. */
const linkedChats = async (engine: BrainEngine, pageIds: readonly number[]): Promise<string[]> => (await engine.executeRaw<{ cid: string }>(`SELECT DISTINCT lower(m[1]) AS cid FROM (
    SELECT COALESCE(compiled_truth, '') || ' ' || COALESCE(timeline, '') AS text FROM pages WHERE id = ANY($1::bigint[])
    UNION ALL SELECT convert_from(t.body, 'UTF8') FROM page_body_manifest b JOIN page_segment_texts t ON t.source_id = b.source_id AND t.sha256 = b.sha256 WHERE b.page_id = ANY($1::bigint[]) AND b.staging_id IS NULL AND b.gen_to IS NULL
  ) body, regexp_matches(body.text, '${CHAT_ID_IN_TEXT}', 'gi') m`, [pageIds])).map(({ cid }) => cid);

/**
 * What a purge keeps about the item its page was made for, to store beside the hashes of the page's text. The first mark
 * is the purge's own and says that it looked: without another one its page's name keeps no item out.
 */
export async function purgedItemMarks(tx: BrainEngine, sourceId: string, pageId: number, requestId: string): Promise<string[]> {
  const marks = [markOfItem({ purge: requestId })];
  const [page] = await tx.executeRaw<LivePage>(`${pageSql} WHERE id=$1`, [pageId]);
  if (!page) return marks;
  const { id } = (page.frontmatter ?? {}) as Record<string, unknown>;
  if (typeof id === 'string' && CHAT_PAGE.test(id)) marks.push(`${MARK}${id}`);
  for (const chat of await chatsOf(tx, sourceId, pageId, page)) marks.push(markOfItem({ chat }));
  const header = (page.frontmatter ?? {}) as Record<string, unknown>, items = itemIds(header).filter(item => isPageOfItem(page, item) || page.has_gap && 'collector_item' in item);
  // One that was saved without the line of its header names no item any more: its versions do.
  if (!ITEM_IDS.some(key => typeof header[key] === 'string')) for (const key of ITEM_IDS) {
    const [was] = await tx.executeRaw<{ item: string }>(itemBeforeSql(key, '$1', page.has_gap ? 'gap' : 'hint'), [pageId]);
    if (was) items.push({ [key]: was.item });
  }
  for (const item of itemLeft(header)) if (!await anotherLeft(tx, sourceId, item, pageId)) items.push(item);
  for (const item of items) if (!(await pagesNaming(tx, sourceId, item, pageId)).some(other => other.sure)) marks.push(markOfItem(item));
  return [...new Set(marks)];
}

/** The purged page that keeps an item out. `byName`: the purge kept no mark, so another item of that name can't be told from its own. */
export interface PurgedPage { slug: string; byName: boolean }

/**
 * The purged page that keeps the item in `markdown` out of the brain, or null. A purge without the item's mark, from before
 * the marks or from when another page counted as the item's, is known by its page's name: the one this render gets, or one
 * that ends in the hash of the item's id. While the item has a live page nothing keeps it out, so a page that was brought
 * back goes on getting updates. A contact's name on somebody's own page from before the purge doesn't make it that page.
 */
export async function purgedPageOfItem(engine: BrainEngine, sourceId: string, markdown: string, slug: string): Promise<PurgedPage | null> {
  const render = parseMarkdown(markdown, `${slug}.md`).frontmatter;
  const items = itemIds(render);
  if (!items.length) return null;
  const ends = ITEM_IDS.filter(key => typeof render[key] === 'string').map(key => `-${sha256Hex(render[key] as string).slice(0, 8)}`);
  // The primary key finds an item's mark. Names have no index, so they are read once, for an item without a mark.
  const purges = await engine.executeRaw<{ slug: string; marked: boolean; looked: boolean; at: number }>(`WITH marked AS MATERIALIZED (
      SELECT slug, purged_at FROM page_purges WHERE source_id=$1 AND content_hash = ANY($2::text[])
    ), named AS (
      SELECT slug, purged_at, request_id IS NOT NULL AND bool_or(starts_with(content_hash, '${MARK}')) OVER purge AS looked,
        request_id IS NOT NULL AND bool_or(starts_with(content_hash, '${MARK}') AND content_hash <> '${MARK}' || encode(sha256(convert_to('{"purge":"' || request_id || '"}', 'UTF8')), 'hex')) OVER purge AS of_item
      FROM page_purges WHERE source_id=$1 AND NOT EXISTS (SELECT 1 FROM marked)
        AND (slug=$3 OR slug LIKE ANY($4::text[]) AND split_part(slug, '/', 1) = split_part($3, '/', 1))
      WINDOW purge AS (PARTITION BY slug, request_id)
    )
    SELECT slug, true AS marked, true AS looked, EXTRACT(EPOCH FROM purged_at)::float8 AS at FROM marked
    UNION ALL SELECT slug, false, looked, EXTRACT(EPOCH FROM purged_at)::float8 FROM named WHERE of_item IS NOT TRUE
    ORDER BY at DESC`, [sourceId, items.map(markOfItem), slug, ends.map(end => `%${end}%`)]);
  const named = purges.filter(row => row.marked || row.slug === slug || ITEM_IDS.some(key => endsInHashOf(row.slug, render[key])));
  if (!named.length) return null;
  const pages = (await Promise.all(items.map(async item => (await pagesNaming(engine, sourceId, item, 0)).map(page => ({ ...page, its: isPageOfItem(page, item) }))))).flat();
  if (pages.some(page => page.sure)) return null;
  // That purge found another page of the item, which was somebody's own if it is still there and no connector's.
  const purge = named.find(row => row.marked || !row.looked || pages.some(page => page.its && page.made_at < row.at));
  if (!purge) return null;
  const isOwn = pages.some(page => page.slug === slug && page.made_at < purge.at);
  if (!isOwn && (await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, slug])).length) return null;
  return { slug: purge.slug, byName: !purge.marked && !ITEM_IDS.some(key => endsInHashOf(purge.slug, render[key])) };
}

/**
 * The purged page that keeps a chat out of the brain, or null. `partId` is the id of the chat's first page. A purge is the
 * chat's by its mark, which outlasts a renamed page, or, when it was made before there were marks, by its page's name,
 * which ends in the hash of the chat's id whatever the title was. Two programs can give a chat the same id, so the name of a
 * session's page has to name the program too. It holds until it is taken back or the chat has that page again.
 */
export async function purgedPageOfChat(engine: BrainEngine, sourceId: string, partId: string): Promise<string | null> {
  const [, pages, hash] = CHAT_PAGE.exec(partId)!;
  const label = pages!.slice(0, -'0123456789abcdef-p'.length);
  const [purge] = await engine.executeRaw<{ slug: string }>(`SELECT g.slug FROM page_purges g WHERE g.source_id=$1 AND (starts_with(g.content_hash, '${MARK}' || $2) OR (g.slug ~ $3 AND (g.slug !~ '^conversations/sessions/' OR g.slug ~ $4)
        AND NOT EXISTS (SELECT 1 FROM page_purges m WHERE m.source_id=$1 AND m.slug=g.slug AND m.content_hash ~ '^${MARK}.+-[0-9a-f]{16}-p[0-9]+$')))
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.frontmatter->>'id' = CASE WHEN starts_with(g.content_hash, '${MARK}' || $2)
        THEN substr(g.content_hash, ${MARK.length + 1}) ELSE $2 || COALESCE(substring(g.slug from '-p([0-9]+)$'), '1') END)
    ORDER BY g.purged_at DESC, g.slug LIMIT 1`, [sourceId, pages, `-${hash}(-p[0-9]+)?$`, `-${label}${hash}(-p[0-9]+)?$`]);
  return purge?.slug ?? null;
}

/**
 * The purged page about a chat that keeps it out of the brain wherever that page was, also one that another program wrote,
 * or null. A whole page of the chat in this source goes on getting its messages; one with only what the purged page
 * lacked (`rest`) stays as it is, because what was purged would come back on it.
 */
export async function purgedCopyOfChat(engine: BrainEngine, sourceId: string, partId: string, sessionId: string): Promise<{ slug: string; source_id: string } | null> {
  const chat = uuidOf(sessionId);
  if (!chat) return null;
  const [purge] = await engine.executeRaw<{ slug: string; source_id: string }>(`SELECT slug, source_id FROM page_purges WHERE content_hash=$1 AND source_id IN (SELECT id FROM sources)
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=$2 AND p.deleted_at IS NULL AND p.frontmatter->>'id'=$3 AND p.frontmatter->'transcript_import'->>'rest' IS DISTINCT FROM 'true')
    ORDER BY purged_at DESC LIMIT 1`, [markOfItem({ chat }), sourceId, partId]);
  return purge ?? null;
}

/** Whether a chat's pages were deleted here and none of it is left. The nightly cleanup erases a deleted page later; the owner's kept copy still has its header. */
export async function deletedPageOfChat(engine: BrainEngine, sourceId: string, partId: string): Promise<boolean> {
  const pages = CHAT_PAGE.exec(partId)![1]!;
  const [row] = await engine.executeRaw<{ was: boolean }>(`SELECT NOT EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND starts_with(frontmatter->>'id', $2))
    AND (EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NOT NULL AND starts_with(frontmatter->>'id', $2))
      OR EXISTS (SELECT 1 FROM kept_pages k JOIN kept_page_rows r ON r.kept_id=k.id AND r.tbl='pages' WHERE k.source_id=$1 AND k.restored_at IS NULL AND starts_with(r.data->'frontmatter'->>'id', $2))) AS was`, [sourceId, pages]);
  return row!.was;
}

/** The command that reads a connector's items again, also those that did not change. Without managed writes nothing makes Google mail do that. */
export const readAllAgain = (sourceId: string, connector: string, managed: boolean) => connector === 'google' && managed ? `gbrain sync --source ${sourceId} --reset-checkpoint`
  : `gbrain sync --source ${sourceId} --full${connector === 'google' ? ' (an email thread comes back with its next message)' : ''}`;

export function purgedItemSkipped(sourceId: string, slug: string, purged: PurgedPage, connector: string, managed: boolean): string {
  const [what, whose] = purged.byName
    ? ['a page of this name was purged by an earlier version, which did not record whose it was', 'If the purged one is still there, it comes back too: purge its page again. If this is another one than you purged, let it in']
    : [`${purged.slug === slug ? 'its page' : `the page of this item, ${purged.slug},`} was purged`, 'To let it back in'];
  return `skipped ${slug}: ${what}, so the item stays out of the brain; the rest of the sync continues. `
    + `${whose}: gbrain pages unpurge ${purged.slug} --source ${sourceId}, then ${readAllAgain(sourceId, connector, managed)}`;
}
