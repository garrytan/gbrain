/**
 * Contact and calendar pages keep the name they were created with (#13087), so two things are said rather than done:
 * a new contact whose plain name is still held gets a suffixed one, and a deleted page an item left behind when it came
 * back under another name is listed until it is purged.
 */
import type { BrainEngine } from '../engine.ts';
import { slugifyPath } from '../sync.ts';

/** The frontmatter keys that hold the id of the item a page is for. */
export const ITEM_ID_KEYS = ['event_id', 'google_contact_id', 'apple_contact_id'] as const;

type Exec = Pick<BrainEngine, 'executeRaw'>;

/**
 * The paths of the live pages sync keeps for one contact or event, newest first: those in `dir`, and a contact's person page
 * in any directory, as `dir` can have changed since. Any other page with the id, such as a meeting note, is someone's own.
 */
export async function ownedPagePaths(engine: Exec, sourceId: string, idKey: string, itemId: string, dir: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ path: string }>(
    `SELECT COALESCE(source_path, slug || '.md') AS path FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>$2::text = $3
        AND (starts_with(slug, $4) OR ($2::text <> 'event_id' AND type = 'person')) ORDER BY id DESC`,
    [sourceId, idKey, itemId, `${slugifyPath(dir)}/`]);
  return rows.map(r => r.path);
}

/** Which of an item's pages sync updates: the one named as the item is now, else the newest. An earlier version could leave two. */
export function currentPagePath(owned: string[], slugs: Array<string | null>): string | null {
  return owned.find(path => slugs.includes(slugifyPath(path))) ?? owned[0] ?? null;
}

/**
 * Whether a slug with no live page still belongs to something other than `itemId`: a deleted page, which `restore` can
 * bring back, or facts saved on a page an unmanaged brain removed outright. A new page there would take them over.
 */
export async function nameHeldByOther(engine: Exec, sourceId: string, slug: string, idKey: string, itemId: string, log: (line: string) => void): Promise<boolean> {
  const [page] = await engine.executeRaw<{ item: string | null }>(
    'SELECT frontmatter->>$3::text AS item FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL', [sourceId, slug, idKey]);
  if (page) {
    if (page.item === itemId) return false;
    log(`${slug} is held by a deleted page, so ${itemId} gets a page with a longer name. To bring the deleted page back before it is purged: gbrain restore ${slug} --source-id ${sourceId}`);
    return true;
  }
  const left = await engine.executeRaw('SELECT 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL AND expired_at IS NULL LIMIT 1', [sourceId, slug]);
  if (!left.length) return false;
  log(`${slug} still has facts saved on a page that was removed, so ${itemId} gets a page with a longer name. To see them: gbrain recall ${slug} --source ${sourceId}; gbrain forget <fact-id> withdraws one`);
  return true;
}

const NAMED = 5;

/** Names the deleted pages, holding something added on the brain, whose item has a live page elsewhere: one line per sync. */
export async function reportPagesLeftBehind(engine: Exec, sourceId: string, idKey: string, log: (line: string) => void): Promise<void> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT d.slug FROM pages d
      WHERE d.source_id = $1 AND d.deleted_at IS NOT NULL AND d.frontmatter ? $2::text
        AND EXISTS (SELECT 1 FROM pages l WHERE l.source_id = $1 AND l.deleted_at IS NULL AND l.frontmatter->>$2::text = d.frontmatter->>$2::text)
        AND (EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1 AND (f.entity_slug = d.slug OR f.source_markdown_slug = d.slug) AND f.expired_at IS NULL)
          OR EXISTS (SELECT 1 FROM takes t WHERE t.page_id = d.id)
          OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id = d.id)
          OR EXISTS (SELECT 1 FROM tags g WHERE g.page_id = d.id AND g.tag_source IS DISTINCT FROM 'frontmatter'))
      ORDER BY d.deleted_at DESC, d.slug`, [sourceId, idKey]);
  if (!rows.length) return;
  const more = rows.length > NAMED ? ` and ${rows.length - NAMED} more` : '';
  log(`${rows.length} deleted page(s) hold notes for items that now have another page: ${rows.slice(0, NAMED).map(r => r.slug).join(', ')}${more}. `
    + `They are kept apart, and go for good when deleted pages are purged. To bring one back: gbrain restore <slug> --source-id ${sourceId}`);
}
