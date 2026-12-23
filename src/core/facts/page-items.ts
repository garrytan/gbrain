/**
 * Which item outside gbrain a page shows (a contact, a mail thread, a chat day), as a hash of the item's kind and id.
 * `gbrain delete --purge` keeps these with the page's content hash, so a purged item stays away when it is edited,
 * renamed or rendered another way. `PAGE_ITEMS` is the only list: the database functions and the TypeScript twin the
 * import screens use are both made from it, and `test/purged-items.test.ts` checks that they agree.
 */
import { createHash } from 'node:crypto';

/** A frontmatter field, `block.field` for one inside a block, with `day:` in front for its first ten characters. */
type Field = string;
interface PageItem { kind: string; id: readonly [Field, ...Field[]]; is?: readonly [Field, ...string[]]; with?: string; without?: string }

/** The first `id` field must have a value. `is` names the values a field may have, `with`/`without` a field that must or must not exist. */
export const PAGE_ITEMS: readonly PageItem[] = [
  { kind: 'google_contact', id: ['google_contact_id'] },
  { kind: 'apple_contact', id: ['apple_contact_id'] },
  { kind: 'gmail_thread', id: ['thread_id'], with: 'message_ids' },
  { kind: 'calendar_event', id: ['event_id'], with: 'start' },
  { kind: 'slack_day', id: ['slack_channel_id', 'slack_team_id', 'day:date'], is: ['connector', 'slack'] },
  { kind: 'imessage_day', id: ['imessage_chat', 'day:date'], is: ['connector', 'imessage'] },
  { kind: 'meeting', id: ['meeting_id', 'provider'], is: ['connector', 'meetings'] },
  { kind: 'github', id: ['repo', 'number'], is: ['kind', 'issue', 'pr', 'repo'] },
  { kind: 'published_work', id: ['work_key'] },
  { kind: 'chat_day', id: ['transcript_archive.conversation_key_hash', 'transcript_archive.day', 'transcript_archive.harness'] },
  { kind: 'chat', id: ['transcript_import.session_id', 'transcript_import.harness'], without: 'transcript_archive' },
];

function fieldSql(field: Field): string {
  if (field.startsWith('day:')) return `left(${fieldSql(field.slice(4))}, 10)`;
  const [block, inner] = field.split('.');
  return inner ? `fm->'${block}'->>'${inner}'` : `fm->>'${block}'`;
}

function itemSql(item: PageItem): string {
  const when = [`${fieldSql(item.id[0])} <> ''`];
  if (item.is) when.push(`${fieldSql(item.is[0])} IN (${item.is.slice(1).map(v => `'${v}'`).join(', ')})`);
  if (item.with) when.push(`fm ? '${item.with}'`);
  if (item.without) when.push(`NOT fm ? '${item.without}'`);
  return `    (CASE WHEN ${when.join(' AND ')} THEN concat_ws(':', '${item.kind}', ${item.id.map(fieldSql).join(', ')}) END)`;
}

export const PAGE_ITEM_KEYS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_page_item_keys(fm JSONB) RETURNS TEXT[]
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT coalesce(array_agg(encode(sha256(convert_to(item, 'UTF8')), 'hex')), '{}') FROM (VALUES
${PAGE_ITEMS.map(itemSql).join(',\n')}
  ) AS items(item) WHERE item IS NOT NULL
  $fn$`;

/** What is left of an item that was purged before its id was kept: the page's name, and the id's hash at the end of it. */
export const SLUG_ITEM_KEYS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_slug_item_keys(slug TEXT) RETURNS TEXT[]
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT ARRAY['slug:' || slug] || CASE WHEN slug ~ '-[0-9a-f]{8,10}$' AND slug NOT LIKE '%/____-__-__/%'
    THEN ARRAY['suffix:' || split_part(slug, '/', 1) || ':' || substring(slug from '-([0-9a-f]{8,10})$')] ELSE '{}' END
  $fn$`;

function fieldText(fm: Record<string, unknown>, field: Field): string | null {
  if (field.startsWith('day:')) return fieldText(fm, field.slice(4))?.slice(0, 10) ?? null;
  let value: unknown = fm;
  for (const name of field.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined;
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** `gbrain_page_item_keys` for a page that is not in the database yet. */
export function pageItemKeys(frontmatter: Record<string, unknown> | null | undefined): string[] {
  const fm = JSON.parse(JSON.stringify(frontmatter ?? {})) as Record<string, unknown>;
  return PAGE_ITEMS.flatMap(item => {
    if (!fieldText(fm, item.id[0]) || (item.is && !item.is.slice(1).includes(fieldText(fm, item.is[0]) ?? ''))) return [];
    if ((item.with && !(item.with in fm)) || (item.without && item.without in fm)) return [];
    const id = item.id.map(field => fieldText(fm, field)).filter(part => part !== null);
    return [createHash('sha256').update([item.kind, ...id].join(':')).digest('hex')];
  });
}

/** `gbrain_slug_item_keys`. */
export function slugItemKeys(slug: string): string[] {
  const suffix = /\/.{4}-.{2}-.{2}\//.test(slug) ? null : slug.match(/-([0-9a-f]{8,10})$/)?.[1];
  return [`slug:${slug}`, ...(suffix ? [`suffix:${slug.split('/')[0]}:${suffix}`] : [])];
}

/** How many messages a page of a mail thread, a channel or chat day shows, as its frontmatter counts them. Null for a page of anything else. */
export function pageMessages(frontmatter: Record<string, unknown> | null | undefined): number | null {
  const ids = frontmatter?.message_ids;
  if (Array.isArray(ids)) return ids.length;
  const count = fieldText(frontmatter ?? {}, 'transcript_archive.messages') ?? fieldText(frontmatter ?? {}, 'messages');
  return count !== null && /^\d{1,9}$/.test(count) ? Number(count) : null;
}

/** `pageMessages` over a `frontmatter` column. */
export const PAGE_MESSAGES_SQL = `CASE WHEN jsonb_typeof(p.frontmatter->'message_ids') = 'array' THEN jsonb_array_length(p.frontmatter->'message_ids')
      ELSE substring(coalesce(p.frontmatter->'transcript_archive'->>'messages', p.frontmatter->>'messages') from '^[0-9]{1,9}$')::int END`;
