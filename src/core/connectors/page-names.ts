/**
 * Contact and calendar pages keep the name they were created with (#13087), also when the item is deleted and comes back.
 * Two things are said rather than done: a new contact whose plain name is still held gets a suffixed one, and a deleted
 * page an earlier version left behind under an item's older name is listed until it is purged.
 */
import type { BrainEngine } from '../engine.ts';
import { slugifyPath } from '../sync.ts';

/** The frontmatter keys that hold the id of the item a page is for. */
export const ITEM_ID_KEYS = ['event_id', 'google_contact_id', 'apple_contact_id'] as const;

type Exec = Pick<BrainEngine, 'executeRaw'>;

/** What tells a page sync wrote from a note that carries the item's id: its type, or every field each render has when the type was changed. */
const syncedAs = (idKey: string) => (idKey === 'event_id' ? { type: 'meeting', fields: ['account', 'start', 'end', 'attendees'] } : { type: 'person', fields: ['aliases', 'emails'] });

/** The contact or event a stored page or a file's text is for, or 'hand-authored'. */
export function contactOf(page: { type?: string | null; frontmatter?: Record<string, unknown> | null } | string, idKey: string): string {
  const { type, fields } = syncedAs(idKey);
  if (typeof page === 'string') {
    const id = page.match(new RegExp(`^${idKey}:\\s*(?:"([^"]+)"|'([^']+)'|([^\\s#]+))`, 'm'));
    const synced = new RegExp(`^type: ["']?${type}["']?\\s*$`, 'm').test(page) || fields.every(field => new RegExp(`^${field}:`, 'm').test(page));
    return id && synced ? (id[1] ?? id[2] ?? id[3]!) : 'hand-authored';
  }
  const id = page.frontmatter?.[idKey];
  return typeof id === 'string' && ((page.type ?? type) === type || fields.every(field => page.frontmatter?.[field] !== undefined)) ? id : 'hand-authored';
}

/** SQL: the deleted page `alias` was removed with `delete_page`, by a person or an agent, and not by a sync. */
const deletedByRequest = (alias: string) => `EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id = ${alias}.source_id AND r.slug = ${alias}.slug
  AND r.page_id = ${alias}.id AND r.operation = 'delete_page' AND r.state = 'committed' AND r.completed_at >= ${alias}.deleted_at)`;

/**
 * SQL: a sync removed the deleted page `alias`, by the receipt of that removal. A deletion with no such receipt (a person's, one
 * brought back from the page's history, or any on an unmanaged brain) counts as someone's own.
 */
const deletedBySync = (alias: string) => `EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id = ${alias}.source_id AND r.slug = ${alias}.slug
  AND r.page_id = ${alias}.id AND r.operation = 'submit_job' AND r.intent->>'kind' = 'connector_v2_delete' AND r.state = 'committed'
  AND r.outcome->>'noop' IS DISTINCT FROM 'true' AND r.completed_at >= ${alias}.deleted_at)`;

/**
 * The paths of the live pages sync wrote for one contact or event, newest first. A contact's are found in any directory, as the
 * contacts directory can have changed; an event's are under `calendar/`. Each has the path sync gave it (moved to
 * `withheld_source_path` while it is private in Git): a page someone saved on the brain has none, whatever it says about the
 * item. With `returning`, an item with no live page has the one sync deleted last, so it comes back to that page's name,
 * private label and additions. A page someone deleted stays deleted.
 */
export async function ownedPagePaths(engine: Exec, sourceId: string, idKey: string, itemId: string, returning = false): Promise<string[]> {
  const { type, fields } = syncedAs(idKey);
  const rows = await engine.executeRaw<{ path: string; gone: boolean }>(
    `SELECT COALESCE(source_path, withheld_source_path) AS path, deleted_at IS NOT NULL AS gone FROM pages p
      WHERE source_id = $1 AND COALESCE(source_path, withheld_source_path) IS NOT NULL AND frontmatter->>$2::text = $3 AND (type = $4 OR frontmatter ?& $5::text[])
        AND (deleted_at IS NULL OR ($6::boolean AND ${deletedBySync('p')} AND NOT ${deletedByRequest('p')}))
        AND ($2::text <> 'event_id' OR starts_with(slug, 'calendar/')) ORDER BY deleted_at DESC NULLS FIRST, id DESC`,
    [sourceId, idKey, itemId, type, fields, returning]);
  return rows.filter((r, i) => !r.gone || i === 0).map(r => r.path);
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
  const [page] = await engine.executeRaw<{ type: string; frontmatter: Record<string, unknown> }>(
    'SELECT type, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL', [sourceId, slug]);
  if (page) {
    if (contactOf(page, idKey) === itemId) return false;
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
      WHERE d.source_id = $1 AND d.deleted_at IS NOT NULL AND d.frontmatter ? $2::text AND NOT ${deletedByRequest('d')}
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
