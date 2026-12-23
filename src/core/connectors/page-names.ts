/**
 * Contact and calendar pages keep the name they were created with (#13087), also when the item is deleted and comes back.
 * Two things are said rather than done: a new contact whose plain name is still held gets a suffixed one, and a deleted
 * page an earlier version left behind under an item's older name is listed until it is purged.
 */
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { slugifyPath } from '../sync.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { folderRestrictedSql } from '../search/private-visibility.ts';
import type { Page } from '../types.ts';

/** The frontmatter keys that hold the id of the item a page is for. */
export const ITEM_ID_KEYS = ['event_id', 'google_contact_id', 'apple_contact_id'] as const;
export type ItemIdKey = (typeof ITEM_ID_KEYS)[number];

type Exec = Pick<BrainEngine, 'executeRaw'>;

/** SQL: the page carries the item's id, `$2`, found through the index on frontmatter. */
const carriesItem = (alias: string, idKey: ItemIdKey) => `(${alias}.frontmatter @> jsonb_build_object('${idKey}', $2::text) AND ${alias}.frontmatter->>'${idKey}' = $2)`;

/** SQL: the page's name is one sync gives this event: under `calendar/`, with the event's hash at the end. */
const eventNamed = (alias: string) => `(${alias}.slug ~ ('^calendar/.*-' || left(encode(sha256(convert_to($2, 'UTF8')), 'hex'), 8) || '(-[0-9]+)?$'))`;

/** What tells whether sync wrote a page that carries an item's id. The CASE keeps every other page's text unread. */
interface Written { type: string; title: string | null; frontmatter: Record<string, unknown>; text: string | null; named: boolean | null }
const written = (alias: string, idKey: ItemIdKey) => `${alias}.type, ${alias}.title, ${alias}.frontmatter, ${idKey === 'event_id' ? `NULL AS text, ${carriesItem(alias, idKey)} AND ${eventNamed(alias)} AS named`
  : `CASE WHEN ${carriesItem(alias, idKey)} THEN ${boundedBodyPrefixSql(alias)} END AS text, NULL AS named`}`;

/**
 * Whether sync wrote the page. An event's has the event's hash in its name. A contact's has the type or the fields of a contact
 * and opens as every version has rendered it: its title, a blank line, "<role> at <company>." or "Works at <company>." by its
 * own fields, and the contact line with the provider it came from. A note that quotes that line anywhere else isn't one.
 * Backslashes don't count: older versions didn't escape a provider's text.
 */
function wroteIt(page: Written, idKey: ItemIdKey): boolean {
  if (idKey === 'event_id') return page.named === true;
  const { company, role, ...fields } = page.frontmatter ?? {};
  if (page.text === null || (page.type !== 'person' && !['aliases', 'emails'].every(field => fields[field] !== undefined))) return false;
  const plain = (t: string) => t.replace(/\\/g, '');
  const text = plain(page.text).trimStart();
  const heading = plain(`# ${page.title ?? ''}`);
  const below = /^[^\S\n]*\n\s*\n\s*([\s\S]*)/;
  const opening = (text.startsWith(heading) ? text.slice(heading.length).match(below)?.[1] : undefined)
    ?? (text.startsWith('#') ? text.replace(/^# [^\n]*/, '').match(below)?.[1] : text);
  const job = typeof company === 'string' ? `${typeof role === 'string' ? role : 'Works'} at ${company}.` : '';
  const pattern = plain(job).trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the page's own words, escaped and joined by one kind of white space; anchored, no nested repeats
  return new RegExp(`^(?:${pattern}\\s+)?Contact: [^\\n]*\\[Source: ${idKey === 'apple_contact_id' ? 'Apple' : 'Google'} Contacts\\]`).test(opening ?? '');
}

/** The item id a file's text carries, whoever wrote it. */
export function itemIdIn(text: string, idKey: ItemIdKey): string | null {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- idKey is one of ITEM_ID_KEYS
  const id = text.match(new RegExp(`^${idKey}:\\s*(?:"([^"]+)"|'([^']+)'|([^\\s#]+))`, 'm'));
  return id ? (id[1] ?? id[2] ?? id[3]!) : null;
}

/** The contact a stored page or a file's text is for, or the event a file's text is for; else 'hand-authored'. */
export function contactOf(page: Page | string, idKey: ItemIdKey): string {
  if (typeof page !== 'string') {
    const id = page.frontmatter?.[idKey];
    return typeof id === 'string' && !bodyUnread(page) && wroteIt({ type: page.type, title: page.title, frontmatter: page.frontmatter, text: page.compiled_truth, named: null }, idKey) ? id : 'hand-authored';
  }
  const id = itemIdIn(page, idKey);
  if (!id) return 'hand-authored';
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the four field names on this line
  if (idKey === 'event_id') return ['account', 'start', 'end', 'attendees'].every(field => new RegExp(`^${field}:`, 'm').test(page)) ? id : 'hand-authored';
  const file = parseMarkdown(page);
  return wroteIt({ type: file.type, title: file.title, frontmatter: file.frontmatter, text: file.compiled_truth, named: null }, idKey) ? id : 'hand-authored';
}

/** What an item is called now: a contact's name, or an event's title and start. */
export interface ItemName { title: string; start?: string }

/** Whether a deleted page was called what its item is called now; an event's name has its day (UTC), not its time. */
const calledSame = (page: { title: string | null; start: string | null }, item: ItemName) => {
  const plain = (text: string | null) => (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const day = (start: string | null) => Math.floor(Date.parse(start ?? '') / 86_400_000);
  return plain(page.title) === plain(item.title) && (item.start === undefined || day(page.start) === day(item.start));
};

/** SQL: the deleted page `alias` was removed with `delete_page`, by a person or an agent, and not by a sync. */
const deletedByRequest = (alias: string) => `EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id = ${alias}.source_id AND r.slug = ${alias}.slug
  AND r.page_id = ${alias}.id AND r.operation = 'delete_page' AND r.state = 'committed' AND r.completed_at >= ${alias}.deleted_at)`;

/**
 * SQL: a sync removed the deleted page `alias`, by the receipt of that removal, whose intent is dropped after a while and whose
 * outcome stays. A deletion with no such receipt (a person's, one brought back from the page's history, or any on an unmanaged
 * brain) counts as someone's own.
 */
const deletedBySync = (alias: string) => `EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id = ${alias}.source_id AND r.slug = ${alias}.slug
  AND r.page_id = ${alias}.id AND r.operation = 'submit_job' AND COALESCE(r.intent->>'kind', 'connector_v2_delete') = 'connector_v2_delete' AND r.outcome->>'status' = 'soft_deleted' AND r.state = 'committed'
  AND r.outcome->>'noop' IS DISTINCT FROM 'true' AND r.completed_at >= ${alias}.deleted_at)`;

/**
 * The paths of the live pages sync wrote for one contact or event, newest first. A contact's are found in any directory, as the
 * contacts directory can have changed. Each has the path sync gave it (moved to `withheld_source_path` while it is private in
 * Git): a page someone saved on the brain has none, whatever it says about the item. When it isn't certain that sync wrote a
 * page, it isn't listed: the item gets a page of its own, which takes over that page's access labels (itemAccessLabels).
 *
 * `back` is the item's name on a managed brain. With it, an item with no live page has the one deleted last, so it comes back to
 * that page's name, private label and additions, if a sync deleted it or if it was called what the item is called now. A page
 * someone deleted stays deleted when its item has another name.
 */
export async function ownedPagePaths(engine: Exec, sourceId: string, idKey: ItemIdKey, itemId: string, back: ItemName | null = null): Promise<string[]> {
  const from = `COALESCE(p.source_path, p.withheld_source_path) AS source_path FROM pages p WHERE p.source_id = $1 AND COALESCE(p.source_path, p.withheld_source_path) IS NOT NULL AND ${carriesItem('p', idKey)}`;
  const live = (await engine.executeRaw<Written & { source_path: string }>(
    `SELECT ${written('p', idKey)}, ${from} AND p.deleted_at IS NULL ORDER BY p.id DESC`, [sourceId, itemId])).filter(page => wroteIt(page, idKey));
  if (live.length || !back) return live.map(r => r.source_path);
  const last = (await engine.executeRaw<Written & { source_path: string; start: string | null; by_sync: boolean }>(
    `SELECT ${written('p', idKey)}, p.frontmatter->>'start' AS start, ${deletedBySync('p')} AND NOT ${deletedByRequest('p')} AS by_sync, ${from}
      AND p.deleted_at IS NOT NULL ORDER BY p.deleted_at DESC, p.id DESC`, [sourceId, itemId])).find(page => wroteIt(page, idKey));
  return last && (last.by_sync || calledSame(last, back)) ? [last.source_path] : [];
}

/**
 * Every page that carries an item's id, live or deleted, whoever wrote it (an event's under `calendar/`), and those at `slugs`: enough to
 * keep the item's new page at `slug` as restricted, never to write to one. A `ruled` page is under an access rule that doesn't
 * cover `slug`, or its rules can't be read.
 */
export function pagesCarryingItem(engine: Exec, sourceId: string, idKey: ItemIdKey, itemId: string, slug: string, slugs: string[]): Promise<Array<{ type: string; frontmatter: Record<string, unknown>; ruled: boolean }>> {
  return engine.executeRaw(`SELECT p.type, p.frontmatter, CASE WHEN p.folder_rule_ids <@ gbrain_access_folder_rules(p.source_id, $3)
        THEN gbrain_access_pending_covers(p.source_id, p.slug) OR (SELECT gbrain_access_state_unreadable()) ELSE ${folderRestrictedSql('p')} END AS ruled FROM pages p WHERE p.source_id = $1 AND (${carriesItem('p', idKey)}${idKey === 'event_id' ? " AND starts_with(p.slug, 'calendar/')" : ''}${slugs.length ? ' OR p.slug = ANY($4::text[])' : ''})
      ORDER BY p.deleted_at DESC NULLS FIRST, p.id DESC`, [sourceId, itemId, slug, ...(slugs.length ? [slugs] : [])]);
}

/** Which of an item's pages sync updates: the one named as the item is now, else the newest. An earlier version could leave two. */
export function currentPagePath(owned: string[], slugs: Array<string | null>): string | null {
  return owned.find(path => slugs.includes(slugifyPath(path))) ?? owned[0] ?? null;
}

/**
 * Whether a slug belongs to a deleted page, which `restore` can bring back, other than the item's own from when it was called
 * what it is called now. A new page there would take it over.
 */
export async function nameHeldByDeletedPage(engine: Exec, sourceId: string, slug: string, idKey: ItemIdKey, itemId: string, name: ItemName, log: (line: string) => void): Promise<boolean> {
  const [page] = await engine.executeRaw<Written & { start: string | null }>(
    `SELECT ${written('p', idKey)}, p.frontmatter->>'start' AS start FROM pages p WHERE p.source_id = $1 AND p.slug = $3 AND p.deleted_at IS NOT NULL`, [sourceId, itemId, slug]);
  if (!page || (wroteIt(page, idKey) && calledSame(page, name))) return false;
  log(`${slug} is held by a deleted page, so ${itemId} gets a page with a longer name. To bring the deleted page back before it is purged: gbrain restore ${slug} --source-id ${sourceId}`);
  return true;
}

/** The same for a contact's name, which facts saved on a page an unmanaged brain removed outright hold too. */
export async function nameHeldByOther(engine: Exec, sourceId: string, slug: string, idKey: ItemIdKey, itemId: string, name: ItemName, log: (line: string) => void): Promise<boolean> {
  if (await nameHeldByDeletedPage(engine, sourceId, slug, idKey, itemId, name, log)) return true;
  const left = await engine.executeRaw('SELECT 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL AND expired_at IS NULL LIMIT 1', [sourceId, slug]);
  if (!left.length) return false;
  log(`${slug} still has facts saved on a page that was removed, so ${itemId} gets a page with a longer name. To see them: gbrain recall ${slug} --source ${sourceId}; gbrain forget <fact-id> withdraws one`);
  return true;
}

const NAMED = 5;

/** Names the deleted pages, holding something added on the brain, whose item has a live page elsewhere: one line per sync. */
export async function reportPagesLeftBehind(engine: Exec, sourceId: string, idKey: ItemIdKey, log: (line: string) => void): Promise<void> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT d.slug FROM pages d
      WHERE d.source_id = $1 AND d.deleted_at IS NOT NULL AND d.frontmatter ? $2::text AND NOT ${deletedByRequest('d')}
        AND EXISTS (SELECT 1 FROM pages l WHERE l.source_id = $1 AND l.deleted_at IS NULL AND l.frontmatter @> jsonb_build_object($2::text, d.frontmatter->>$2::text))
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
