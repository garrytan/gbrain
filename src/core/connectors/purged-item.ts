/**
 * A page its owner purged stays gone when the provider changes the item it was made for. The purge keeps the hash of the
 * page's text (`page_purges`), which the item's next text no longer has, so it keeps the hash of the item's id as well.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { connectorTextSql, endsInHashOf, isPageOfItem, ITEM_IDS, itemIds } from './owner-labels.ts';

const MARK = 'item:';
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');
const markOf = (item: Record<string, unknown>) => `${MARK}${sha256Hex(JSON.stringify(item))}`;

type LivePage = Parameters<typeof isPageOfItem>[0];
const pageSql = `SELECT slug, type, title, frontmatter, ${connectorTextSql('pages')} AS text FROM pages`;

/** Whether the item has a live page, not counting page `except`. Somebody's own page that names the item is not one. */
async function hasLivePage(engine: BrainEngine, sourceId: string, item: Record<string, unknown>, except: number): Promise<boolean> {
  const pages = await engine.executeRaw<LivePage>(`${pageSql} WHERE source_id=$1 AND deleted_at IS NULL AND id<>$2 AND frontmatter @> $3::text::jsonb`, [sourceId, except, JSON.stringify(item)]);
  return pages.some(page => isPageOfItem(page, item));
}

/**
 * What a purge keeps about the item its page was made for, to store beside the hashes of the page's text. A person page
 * that was no contact's, or whose contact has another page, says so: its name alone must not keep a contact out.
 */
export async function purgedItemMarks(tx: BrainEngine, sourceId: string, pageId: number): Promise<string[]> {
  const [page] = await tx.executeRaw<LivePage>(`${pageSql} WHERE id=$1`, [pageId]);
  if (!page) return [];
  const marks: string[] = [];
  for (const item of itemIds((page.frontmatter ?? {}) as Record<string, unknown>)) {
    if (isPageOfItem(page, item) && !await hasLivePage(tx, sourceId, item, pageId)) marks.push(markOf(item));
  }
  return marks.length || page.type !== 'person' ? marks : [markOf({ none: page.slug })];
}

/**
 * The name of the purged page that keeps the item in `markdown` out of the brain, or null. A purge from before the marks
 * is known by its page's name: the one this render gets, or one that ends in the hash of the item's id. While the item
 * has a live page nothing keeps it out, so a page that was brought back goes on getting updates.
 */
export async function purgedPageOfItem(engine: BrainEngine, sourceId: string, markdown: string, slug: string): Promise<string | null> {
  const render = parseMarkdown(markdown, `${slug}.md`).frontmatter;
  const items = itemIds(render);
  if (!items.length) return null;
  const ends = ITEM_IDS.filter(key => typeof render[key] === 'string').map(key => `-${sha256Hex(render[key] as string).slice(0, 8)}`);
  const purges = await engine.executeRaw<{ slug: string; marked: boolean }>(`SELECT p.slug, p.content_hash = ANY($2::text[]) AS marked FROM page_purges p
    WHERE p.source_id=$1 AND (p.content_hash = ANY($2::text[])
      OR (p.slug=$3 OR split_part(p.slug, '/', 1) = split_part($3, '/', 1) AND substring(p.slug from '(-[0-9a-f]{8})[0-9a-f]{0,2}$') = ANY($4::text[]))
        AND NOT EXISTS (SELECT 1 FROM page_purges m WHERE m.source_id=p.source_id AND m.slug=p.slug AND starts_with(m.content_hash, '${MARK}')))
    ORDER BY marked DESC, p.purged_at DESC LIMIT 100`, [sourceId, items.map(markOf), slug, ends]);
  const purge = purges.find(row => row.marked || row.slug === slug || ITEM_IDS.some(key => endsInHashOf(row.slug, render[key])));
  if (!purge) return null;
  if ((await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, slug])).length) return null;
  for (const item of items) if (await hasLivePage(engine, sourceId, item, 0)) return null;
  return purge.slug;
}

export const purgedItemSkipped = (sourceId: string, slug: string, purged: string) => `skipped ${slug}: ${purged === slug ? 'its page' : `the page of this item, ${purged},`} was purged, so the item stays out of the brain; `
  + `the rest of the sync continues. To let it back in: gbrain pages unpurge ${purged} --source ${sourceId}`;
