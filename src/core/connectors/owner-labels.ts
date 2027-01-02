/**
 * Who may read a connector page is the owner's decision, and the provider's text never states it. Every connector write
 * goes through here, so a render keeps the labels its page has; they go away only when they are removed from the page.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ruleCovers } from '../access/folder-rules.ts';
import { appliedRules, coverageRows } from '../access/policy.ts';
import { normalizeReaders } from '../access/principals.ts';
import type { BrainEngine } from '../engine.ts';
import { APPLE_CONTACTS_DEFAULT_DIR } from '../apple-contacts/types.ts';
import { personSlugFromContact } from '../google/google-render.ts';
import { DEFAULT_CONTACTS_DIR } from '../google/types.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { PAGE_MOVED_ON_OP } from '../persistence/moved-on.ts';
import { noncanonicalPrivateRequest } from '../persistence/visibility-request.ts';
import { PRIVACY_ALIASES } from '../search/private-visibility.ts';
import type { Page } from '../types.ts';

type Frontmatter = Record<string, unknown>;

/** The item waits: who may read the page it replaces is not settled. */
export class LabelsUnsettledError extends Error {}

export const LABELS = ['visibility', 'readable_by', 'readers', 'private_reason', 'access', 'confidentiality', 'pinned_question'] as const;
/** These count as soon as the page has them, also without a value: an empty `readable_by:` names nobody. */
const COUNT_WHEN_EMPTY: readonly string[] = ['readable_by', 'pinned_question'];
/** What a render calls the provider's item. */
export const ITEM_IDS = ['google_contact_id', 'event_id', 'thread_id', 'apple_contact_id', 'meeting_id', 'collector_item'] as const;

/** SQL: a connector wrote the text of page or version `alias` last. An attachment-receipt patch changes only the header. */
export const connectorOriginSql = (alias: string) => `COALESCE(starts_with(${alias}.write_origin->>'channel', '${CONNECTOR_AUTHOR_PREFIX}') AND strpos(${alias}.write_origin->>'channel', 'receipts') = 0, false)`;
/** SQL: the text of page `alias` is a connector's. One that carries somebody's notes has another author (CONNECTOR_NOTES_AUTHOR_PREFIX) and only the origin, which a deletion by the connector sets too. */
export const connectorTextSql = (alias: string) => `(COALESCE(${alias}.content_author LIKE '${CONNECTOR_AUTHOR_PREFIX}%' AND ${alias}.content_author_hash = ${alias}.content_hash, false) OR ${alias}.deleted_at IS NULL AND ${connectorOriginSql(alias)})`;
const has = (frontmatter: Frontmatter, key: string) => frontmatter[key] != null || (COUNT_WHEN_EMPTY.includes(key) && key in frontmatter);
const labelsOf = (frontmatter: Frontmatter): Frontmatter => Object.fromEntries(LABELS.filter(key => has(frontmatter, key)).map(key => [key, frontmatter[key]]));

const headerOf = (stored: unknown): Frontmatter => (typeof stored === 'string' ? JSON.parse(stored) as Frontmatter : stored as Frontmatter | null) ?? {};

/** The labels of a stored page; one that asks for private in another spelling is private. */
function ownLabels(stored: unknown): Frontmatter {
  const frontmatter = headerOf(stored);
  const labels = labelsOf(frontmatter);
  if (noncanonicalPrivateRequest('', frontmatter)) labels.visibility = 'private';
  return labels;
}

/**
 * The labels a render has once it keeps those of its page. The render can only close the page further: its own
 * `visibility: private` stays. Any other visibility it brings is left out when the page has none, because `access` and
 * `confidentiality` count only then.
 */
function keptLabels(render: Frontmatter, page: Frontmatter): Frontmatter {
  const kept = { ...labelsOf(render), ...page };
  if (page.visibility == null && (page.access != null || page.confidentiality != null)) delete kept.visibility;
  if (render.visibility === 'private') kept.visibility = 'private';
  return kept;
}

const line = (key: string, value: unknown) => `${key}: ${value === 'private' || value === 'world' ? value : JSON.stringify(value)}`;

/** Writes labels into a page's text: only their lines change, so the rest stays as the connector rendered it. */
function setLabels(markdown: string, labels: (render: Frontmatter) => Frontmatter): string {
  const page = parseMarkdown(markdown);
  const kept = labels(page.frontmatter);
  const others = Object.fromEntries(Object.entries(page.frontmatter).filter(([key]) => !(LABELS as readonly string[]).includes(key)));
  const wanted = { ...page, frontmatter: { ...others, ...kept } };
  const changed = LABELS.filter(key => key in kept !== key in page.frontmatter || !isDeepStrictEqual(kept[key], page.frontmatter[key]));
  if (!changed.length) return markdown;
  const block = /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)??---(?=\r?\n|$)/.exec(markdown);
  let dropping = false;
  const lines = (block?.[1] ? block[1].split(/\r?\n/) : []).filter(text => {
    if (!/^(?:\s|-|$)/.test(text)) dropping = changed.some(key => text.startsWith(`${key}:`));
    return !dropping;
  });
  for (const key of changed) if (key in kept) lines.push(line(key, kept[key]));
  // A header the edit by lines does not understand is written anew from what it says.
  for (const edit of [() => `---\n${lines.join('\n')}\n---${block ? markdown.slice(block[0].length) : `\n${markdown}`}`,
    () => serializePageToMarkdown(wanted as unknown as Page, page.tags)]) {
    const text = edit();
    if (isDeepStrictEqual(parseMarkdown(text), wanted)) return text;
  }
  throw new Error('The header of this page could not be read, so the settings its page has could not be written into it. Nothing was changed.');
}

/** The page's text with the labels of `stored`, the page it replaces. */
export const withLabels = (markdown: string, stored: Frontmatter) => setLabels(markdown, render => keptLabels(render, ownLabels(stored)));

/** The text of an item's new page, which only those may read who may read each of `pages`, the headers of the live pages that name the item. The Rust engine's `withStoredLabels`. */
export const withLabelsOfAll = (markdown: string, pages: readonly Frontmatter[]) => pages.length
  ? setLabels(markdown, render => keptLabels(render, strictest(pages.map(page => ({ labels: ownLabels(page), readers: [] }))))) : markdown;

/** The labels that ask for private on a page without a `visibility`. */
const privateAliases = (labels: Frontmatter): Frontmatter => (labels.visibility != null ? {} : Object.fromEntries(Object.entries(PRIVACY_ALIASES)
  .filter(([key, values]) => typeof labels[key] === 'string' && values.includes((labels[key] as string).trim().toLowerCase())).map(([key]) => [key, labels[key]])));

/** What several pages of one item or chat say together: only those who may read all of them, and private when one of them is. */
export function strictest(pages: Array<{ labels: Frontmatter; readers: string[][] }>): Frontmatter {
  const all = pages.map(page => page.labels);
  const together: Frontmatter = Object.assign({}, ...[...all].reverse());
  const closing = Object.assign({}, ...all.map(privateAliases));
  if (all.some(labels => labels.visibility === 'private')) together.visibility = 'private';
  else if (Object.keys(closing).length) {
    Object.assign(together, closing);
    delete together.visibility;
  }
  const readers = pages.flatMap(page => [...page.readers, ...('readable_by' in page.labels ? [normalizeReaders(page.labels)!] : [])]);
  if (readers.length > 1 || !('readable_by' in together) && readers.length) together.readable_by = readers.reduce((all, some) => all.filter(reader => some.includes(reader)));
  return together;
}

/** What names the item in the header of its page. GitHub's items have no id there: a renamed repository keeps their numbers and dates. */
export function itemIds(render: Frontmatter): Frontmatter[] {
  const ids: Frontmatter[] = ITEM_IDS.filter(key => typeof render[key] === 'string').map(key => ({ [key]: render[key] }));
  if (typeof render.repo === 'string' && typeof render.number === 'number' && typeof render.created_at === 'string') ids.push({ number: render.number, created_at: render.created_at });
  return ids;
}

/**
 * What the pages of a render's item say, one JSON object per way to know them. GitHub's items carry no id on their
 * pages, but a renamed repository keeps their numbers and dates, and its own page goes with its items.
 */
async function itemKeys(engine: BrainEngine, sourceId: string, render: Frontmatter): Promise<string[]> {
  const keys = itemIds(render);
  if (typeof render.repo === 'string' && render.kind === 'repo' && !(typeof render.number === 'number' && typeof render.created_at === 'string')) {
    const names = await engine.executeRaw<{ repo: string }>(`WITH items AS (SELECT frontmatter FROM pages WHERE source_id=$1 AND frontmatter @> $2::text::jsonb AND frontmatter->'number' IS NOT NULL
        AND frontmatter->'created_at' IS NOT NULL ORDER BY frontmatter->>'created_at', slug LIMIT 5)
      SELECT DISTINCT p.frontmatter->>'repo' AS repo FROM items i JOIN pages p ON p.source_id=$1 AND p.frontmatter @> jsonb_build_object('number', i.frontmatter->'number', 'created_at', i.frontmatter->'created_at')
      WHERE p.frontmatter->>'repo' <> $3`, [sourceId, JSON.stringify({ repo: render.repo }), render.repo]);
    keys.push(...names.map(({ repo }) => ({ kind: 'repo', repo })));
  }
  return [...keys.map(key => JSON.stringify(key)), ...ITEM_IDS.flatMap(key => typeof render[key] === 'string' ? [leftLine({ [key]: render[key] })] : [])];
}

/** A stored page and who made it: `text`, it is as a connector wrote it; `outside`, it was made over a connection; `local`, this machine wrote it last. */
type StoredPage = { slug: string; type: string; title: string; frontmatter: unknown; live: boolean; hidden_at: number | null; text: boolean; kept: boolean; outside: boolean; local: boolean; item: string | null; made_for: 'own' | 'both' | 'text' | null; dir: string | null };

const lastPart = (slug: string) => slug.slice(slug.lastIndexOf('/') + 1);
/** Connectors end the name of a page with a hash of its item's id where the rest of the name can change. */
export const endsInHashOf = (slug: string, id: unknown) => {
  const end = /-([0-9a-f]{8,10})$/.exec(lastPart(slug))?.[1];
  return !!end && typeof id === 'string' && createHash('sha256').update(id).digest('hex').startsWith(end);
};

/** `sources.config`: the contacts' pages that the Rust engine kept while Google gave the contact another name, which their own no longer tells. */
export const KEPT_CONTACT_PAGES = 'google_pages_there';
export const keptContactPage = (slug: string, id: string) => createHash('sha256').update(`${slug}\n${id}`).digest('hex');
export const keptMarkSql = (alias: string) => `encode(sha256(convert_to(${alias}.slug || chr(10) || (${alias}.frontmatter->>'google_contact_id'), 'UTF8')), 'hex')`;
/** SQL: page `alias` is one of them. */
export const keptPageSql = (alias: string) => `COALESCE((SELECT kept_in.config->'${KEPT_CONTACT_PAGES}' @> to_jsonb(${keptMarkSql(alias)}) FROM sources kept_in WHERE kept_in.id = ${alias}.source_id), false)`;

const isContact = (item: Frontmatter) => item.google_contact_id != null || item.apple_contact_id != null;
/** SQL: a connector wrote the page, also when somebody has changed it since. */
export const onceConnectorTextSql = (alias: string) => `(${connectorTextSql(alias)} OR EXISTS (SELECT 1 FROM page_versions once_of WHERE once_of.page_id = ${alias}.id AND ${connectorOriginSql('once_of')}))`;
/**
 * SQL: the item that page `id` was made for, from the oldest version that names one. For a page that names none any more. To write on the page it has to be
 * sure: what was deleted can have another page under its name now. To keep a purged item away, a `hint` is enough, and after a `gap` a version that doesn't say who wrote it.
 */
export const itemBeforeSql = (key: ItemId, id: string, needs: 'sure' | 'hint' | 'gap') => `SELECT item FROM (SELECT v.frontmatter->>'${key}' AS item, ${connectorOriginSql('v')} AS by_connector FROM page_versions v
  WHERE v.page_id = ${id} AND v.frontmatter->>'${key}' IS NOT NULL${needs === 'sure' ? `
    AND v.id > COALESCE((SELECT max(d.id) FROM page_versions d WHERE d.page_id = ${id} AND d.is_deleted), 0)` : ''} ORDER BY v.id LIMIT 1) first${needs === 'gap' ? '' : ' WHERE by_connector'}`;
type ItemId = (typeof ITEM_IDS)[number];
/**
 * How every page of such an item begins, since these connectors exist. A line that somebody copied from one into a page of their own doesn't count.
 * Each is a heading, what comes before the next empty line, and a line of the connector's.
 * Mail and meetings need none: the names of their pages always ended in the hash of the id.
 */
const RENDERED_START: Partial<Record<ItemId, RegExp>> = {
  google_contact_id: /^\s*#[^\n]*\n([^\n]+\n)*\n([^\n]+\n)*([^\n]* )?Contact: [^\n]*\. \[Source: Google Contacts\]\n\n## Open Threads/,
  apple_contact_id: /^\s*#[^\n]*\n([^\n]+\n)*\n([^\n]+\n)*([^\n]* )?Contact: [^\n]*\. \[Source: Apple Contacts\]\n\n## Open Threads/,
  event_id: /^\s*#[^\n]*\n([^\n]+\n)*\n\d{4}-\d{2}-\d{2}( \d{2}:\d{2})? \u2192 /,
};
/** What the header has on all pages of contacts. One that a person gave only the id has less. The name of an event's page tells by itself. */
const RENDERED_KEYS: Partial<Record<ItemId, readonly string[]>> = {
  google_contact_id: ['aliases', 'emails'], apple_contact_id: ['aliases', 'emails'],
};
/** Whether `markdown`, the file of a page without a row, is as a connector writes the page of a contact. */
export const isContactRender = (markdown: string, key: 'google_contact_id' | 'apple_contact_id') => RENDERED_START[key]!.test(parseMarkdown(markdown).compiled_truth);
/** Origins that don't say who wrote the text: an import, and what was put on older pages later. */
const UNRECORDED = ['import', 'managed_file_import', 'managed_sync_import', 'trust_backfill', 'trust_claim', 'trust_relower'];

/**
 * SQL: who put the item's id in the header of page `alias`, by the oldest record of the page that has it: 'own', a connector
 * did; 'text', nobody recorded it, and the header and text are as the connector writes them; 'both', that and a connector wrote on it later; null, somebody else did. What the page says
 * now, its name and its later versions don't tell: anybody can put an id on a page, and a sync may have written over it since.
 * Nor does the oldest record left of a page whose history has gaps. Where a long text isn't at hand, a recorded connector is enough.
 */
const madeForSql = (alias: string, key: ItemId) => {
  const start = RENDERED_START[key];
  const record = (from: string) => `SELECT ${connectorOriginSql(from)} AS by_connector, COALESCE(${from}.write_origin->>'channel', 'import') IN (${UNRECORDED.map(name => `'${name}'`).join(', ')}) AS unrecorded,
      ${start ? `${boundedBodyPrefixSql(from)} ~ '${start.source}'` : 'NULL::boolean'} AS as_written, ${RENDERED_KEYS[key]?.map(name => `${from}.frontmatter ? '${name}'`).join(' AND ') ?? 'false'} AS has_header`;
  return `(SELECT CASE WHEN ${alias}.version_history_gap_at IS NOT NULL THEN NULL WHEN first.by_connector AND first.as_written IS NOT FALSE THEN 'own'
    WHEN first.unrecorded AND first.as_written AND first.has_header THEN CASE WHEN ${onceConnectorOriginSql(alias)} THEN 'both' ELSE 'text' END END
    FROM (SELECT min(w.id) AS id FROM page_versions w WHERE w.page_id = ${alias}.id AND w.frontmatter->>'${key}' = ${alias}.frontmatter->>'${key}') oldest,
      LATERAL (${record('v')} FROM (SELECT *, NULL::text AS truth_lead FROM page_versions) v WHERE v.id = oldest.id
        UNION ALL ${record('p')} FROM pages p WHERE p.id = ${alias}.id AND oldest.id IS NULL) first)`;
};
const onceConnectorOriginSql = (alias: string) => `(${connectorOriginSql(alias)} OR EXISTS (SELECT 1 FROM page_versions once_of WHERE once_of.page_id = ${alias}.id AND ${connectorOriginSql('once_of')}))`;

/** The same of a page that the Rust engine has. `gapAt`: its history has gaps. `first`: what wrote its oldest record with the id, the names in the header of that one, and how its text begins. */
export function madeFor(key: ItemId, first: { channel: string | null; header: string[]; lead: string }, onceConnector: boolean, gapAt: string | null | undefined): NamingRow['made_for'] {
  if (gapAt) return null;
  const asWritten = RENDERED_START[key]?.test(first.lead) ?? null;
  if (first.channel?.startsWith(CONNECTOR_AUTHOR_PREFIX) && !first.channel.includes('receipts')) return asWritten === false ? null : 'own';
  return asWritten && RENDERED_KEYS[key]?.every(name => first.header.includes(name)) && UNRECORDED.includes(first.channel ?? 'import') ? onceConnector ? 'both' : 'text' : null;
}

/** `dir`: where the source puts its contacts, for a page that names one. `title`: null on the Rust engine, where a contact's page keeps its address when Google renames the contact. */
type NamingRow = { slug: string; title: string | null; item: string | null; made_for: 'own' | 'both' | 'text' | null; kept: boolean; dir: string | null };
const contactsDirSql = (alias: string, key?: string) => key === 'google_contact_id' || key === 'apple_contact_id'
  ? `COALESCE((SELECT contacts_in.config->>'${key === 'google_contact_id' ? 'g_contacts_dir' : 'ac_contacts_dir'}' FROM sources contacts_in WHERE contacts_in.id = ${alias}.source_id), '${key === 'google_contact_id' ? DEFAULT_CONTACTS_DIR : APPLE_CONTACTS_DEFAULT_DIR}')` : 'NULL::text';
/** Whether the page is where a sync puts a contact who is called that. */
const isAtItsName = ({ slug, title, dir }: NamingRow) => dir !== null && (title === null ? slug.startsWith(`${dir}/`) : [title, title.split('@')[0]!].some(displayName =>
  personSlugFromContact({ resourceName: '', displayName, emails: [], phones: [], organization: null, title: null, groups: [], deleted: false }, false, dir) === slug));
/**
 * The pages among `pages` that a connector made for the item they name, whoever wrote on them or renamed them since. `pages`
 * are all that name it, deleted ones too. One that only its text speaks for counts where the sync puts the contact, and while
 * no other page has as much: a copy that somebody made has the same text.
 */
export function madeForItem<T extends NamingRow>(pages: readonly T[]): Set<T> {
  const sure = (page: T) => page.made_for === 'own' || page.made_for === 'both' || page.kept || endsInHashOf(page.slug, page.item);
  const found = pages.filter(page => page.item !== null && (sure(page) || page.made_for === 'text'));
  // The Rust engine lists a deleted page and the one that came back at its name.
  const names = new Map<string, Set<string>>();
  for (const page of found) names.set(page.item!, (names.get(page.item!) ?? new Set()).add(page.slug));
  return new Set(found.filter(page => sure(page) || names.get(page.item!)!.size === 1 && isAtItsName(page)));
}

/** What a purge keeps of the item its page was made for, among the hashes in `page_purges`. */
export const markOfItem = (item: Record<string, unknown>) => `item:${createHash('sha256').update(JSON.stringify(item)).digest('hex')}`;
/** Once an item was purged, its text makes no page the item's, also when an earlier version then wrote on it: what is left, or came since, is somebody's copy. */
export function forgetTextOfPurged(key: ItemId, rows: readonly NamingRow[], purged: ReadonlySet<string>): void {
  for (const row of rows) if (row.made_for !== 'own' && row.made_for && purged.has(markOfItem({ [key]: row.item }))) row.made_for = null;
}
async function forgetPurged(engine: BrainEngine, sourceId: string, key: ItemId, rows: readonly NamingRow[]): Promise<void> {
  const marks = new Set(rows.filter(row => row.made_for && row.made_for !== 'own').map(row => markOfItem({ [key]: row.item })));
  if (!marks.size) return;
  const found = await engine.executeRaw<{ mark: string }>('SELECT content_hash AS mark FROM page_purges WHERE source_id = $1 AND content_hash = ANY($2::text[])', [sourceId, [...marks]]);
  forgetTextOfPurged(key, rows, new Set(found.map(row => row.mark)));
}

/** A page that names an item. `own`: it is the one a connector made for it. Any other is somebody's: no sync may write on it or delete it. */
export interface NamingPage { slug: string; source_path: string | null; item: string; live: boolean; type: string; frontmatter: Record<string, unknown>; own: boolean }

/** The pages of a source that name the item `id`, or any item, deleted ones too. */
export async function pagesNamingItem(engine: BrainEngine, sourceId: string, key: ItemId, id?: string): Promise<NamingPage[]> {
  const rows = await engine.executeRaw<Omit<NamingPage, 'own'> & NamingRow & { id: number; moved_to: number | null; item: string }>(
    `SELECT id, (SELECT (o.completed_keys->0->>'to')::bigint FROM op_checkpoints o WHERE o.op = '${PAGE_MOVED_ON_OP}' AND o.fingerprint = pages.id::text AND (o.completed_keys->0->>'deleted_at')::timestamptz = pages.deleted_at) AS moved_to, slug, title, source_path, frontmatter->>'${key}' AS item, ${contactsDirSql('pages', key)} AS dir, deleted_at IS NULL AS live, type, frontmatter, ${madeForSql('pages', key)} AS made_for, ${key === 'google_contact_id' ? keptPageSql('pages') : 'false'} AS kept
      FROM pages WHERE source_id = $1 AND ${id === undefined ? `frontmatter ? '${key}' AND frontmatter->>'${key}' IS NOT NULL` : `frontmatter @> jsonb_build_object('${key}', $2::text)`} ORDER BY id`, id === undefined ? [sourceId] : [sourceId, id]);
  await forgetPurged(engine, sourceId, key, rows);
  // What is left at an earlier name has given its versions to the page they moved to, so that one tells who made both.
  const now = new Map(rows.map(row => [Number(row.id), row]));
  const pageOf = (row: (typeof rows)[number]) => row.moved_to === null ? undefined : now.get(Number(row.moved_to));
  const own = madeForItem(rows.filter(row => !pageOf(row)));
  for (const row of rows) if (own.has(pageOf(row)!)) own.add(row);
  return rows.map(row => ({ slug: row.slug, source_path: row.source_path, item: row.item, live: row.live, type: row.type, frontmatter: headerOf(row.frontmatter), own: own.has(row) }));
}

type ItemPage = { slug: string; type: string; title: string; frontmatter: unknown; text: boolean; kept?: boolean };

/** Whether that is certain: a contact's name on a page doesn't say who made it. */
export const isSurelyPageOfItem = (page: ItemPage, item: Frontmatter): boolean => page.text || !!page.kept && item.google_contact_id != null || ITEM_IDS.some(key => endsInHashOf(page.slug, item[key])) || !isContact(item) && isPageOfItem(page, item);

/**
 * Whether a page that names the item in `item` (`{ event_id: … }`) is the page a connector made for it. Anybody may put an item's id on
 * a page of their own, so its text is a connector's, its name is one a connector gives this item, whoever edited it since, or it is `kept` (`keptPageSql`).
 * `contactsDir` limits what only a contact's name says to the pages in that folder.
 */
export function isPageOfItem(page: ItemPage, item: Frontmatter, contactsDir?: string): boolean {
  if (page.text || page.kept && item.google_contact_id != null || ITEM_IDS.some(key => endsInHashOf(page.slug, item[key]))) return true;
  if (isContact(item)) {
    const { aliases, emails } = headerOf(page.frontmatter);
    const texts = (value: unknown) => [value].flat().filter((name): name is string => typeof name === 'string');
    const names = [...texts([page.title, aliases].flat()), ...texts([aliases, emails].flat()).map(email => email.split('@')[0]!)];
    const none = { resourceName: '', emails: [], phones: [], organization: null, title: null, groups: [], deleted: false };
    return page.type === 'person' && (contactsDir === undefined || page.slug.startsWith(`${contactsDir}/`)) && names.some(displayName => personSlugFromContact({ ...none, displayName }, false, '') === `/${lastPart(page.slug)}`);
  }
  return page.slug.startsWith('gh/') && lastPart(page.slug) === (item.number === undefined ? 'index' : String(item.number));
}

/** What names a GitHub page, whose repository may get another name. No sync deletes one. */
const GITHUB_ITEM = ['repo', 'kind', 'number', 'created_at'];
/** On a page that was an item's until somebody replaced its text whole: a list of these items. The item's next page takes over who reads this one. */
const WAS_PAGE_OF = 'was_page_of';
const wasPageOf = (key: string, id: unknown) => `${key}:${id}`;
/** What the header of such a page says about the item in `item` (`{ event_id: … }`), to look it up. */
export const leftLine = (item: Frontmatter): string => JSON.stringify({ [WAS_PAGE_OF]: Object.entries(item).map(([key, id]) => wasPageOf(key, id)) });
/** The items a page was the page of before somebody replaced its text. */
export const itemLeft = (frontmatter: Frontmatter): Frontmatter[] => [frontmatter[WAS_PAGE_OF]].flat().flatMap(was => {
  const key = ITEM_IDS.find(name => typeof was === 'string' && was.startsWith(`${name}:`) && was.length > name.length + 1);
  return key ? [{ [key]: (was as string).slice(key.length + 1) }] : [];
});
/**
 * A text that replaces the page of an item whole and leaves out the lines that name the item takes the page from the item.
 * It notes which one that was: else the next change would make the item a second page, which doesn't have what this one says about its readers.
 */
export async function keepItemLines(engine: BrainEngine, page: Page, frontmatter: Frontmatter): Promise<void> {
  withItemLines(frontmatter, await itemLinesOf(engine, page));
}
/** The lines of a stored page that say which item it is, or was, the page of. */
export async function itemLinesOf(engine: BrainEngine, page: Page): Promise<Frontmatter> {
  const stored = headerOf(page.frontmatter), github = typeof stored.repo === 'string' && page.slug.startsWith('gh/'), lines: Frontmatter = {};
  if (stored[WAS_PAGE_OF] != null) lines[WAS_PAGE_OF] = stored[WAS_PAGE_OF];
  // A collector knows its page by the page's versions and goes on writing on it.
  const named = [...ITEM_IDS, ...(github ? GITHUB_ITEM : [])].filter(key => key !== 'collector_item' && stored[key] != null);
  if (!named.length) return lines;
  const [made] = await engine.executeRaw<{ made: boolean }>(`SELECT ${onceConnectorTextSql('pages')} AS made FROM pages WHERE id = $1`, [page.id]);
  for (const key of named) {
    const id = ITEM_IDS.find(name => name === key);
    if (made?.made || (id ? (await pagesNamingItem(engine, page.source_id, id, String(stored[id]))).some(other => other.own && other.slug === page.slug) : isPageOfItem({ slug: page.slug, type: page.type, title: page.title, frontmatter: stored, text: false }, stored))) lines[key] = stored[key];
  }
  return lines;
}
export function withItemLines(frontmatter: Frontmatter, lines: Frontmatter): void {
  for (const key of GITHUB_ITEM) if (key in lines) frontmatter[key] ??= lines[key];
  const left = [...itemLeft(lines), ...ITEM_IDS.flatMap(key => lines[key] ? [{ [key]: lines[key] }] : [])].flatMap(item => Object.entries(item)).filter(([key, id]) => frontmatter[key] !== id);
  if (left.length) frontmatter[WAS_PAGE_OF] = [...new Set(left.map(([key, id]) => wasPageOf(key, id)))];
}

/** The pages whose limits a render at `slug` keeps, and which of them are surely the item's. */
async function pagesOfItem(engine: BrainEngine, sourceId: string, render: Frontmatter, slug: string) {
  const ids = await itemKeys(engine, sourceId, render);
  const id = ITEM_IDS.find(key => typeof render[key] === 'string');
  const found = await engine.executeRaw<StoredPage>(
    `SELECT slug, type, title, frontmatter, deleted_at IS NULL AS live, EXTRACT(EPOCH FROM deleted_at)::float8 AS hidden_at, ${connectorTextSql('pages')} AS text, ${keptPageSql('pages')} AS kept, COALESCE(ingested_via NOT IN ('put_page', 'capture-cli'), false) AS outside,
      COALESCE(revision_principal_kind = 'local_cli', true) AS local, ${id ? `frontmatter->>'${id}' AS item, ${madeForSql('pages', id)}` : 'NULL AS item, NULL'} AS made_for, ${contactsDirSql('pages', id)} AS dir FROM pages WHERE source_id=$1 AND (slug=$2${ids.map((_, i) => ` OR frontmatter @> $${i + 3}::text::jsonb`).join('')}) ORDER BY slug=$2 DESC, slug`,
    [sourceId, slug, ...ids]);
  // The Gmail sweep removes every email page that names the thread, so what each of them says counts.
  const ofThread = (page: StoredPage) => page.type === 'email' && typeof render.thread_id === 'string';
  // The page at `slug` is the item's, unless it is what is left of another item that had this name.
  const known = (page: StoredPage) => (page.slug !== slug ? isPageOfItem(page, render) || ofThread(page)
    : page.live || !ITEM_IDS.some(key => typeof render[key] === 'string' && typeof headerOf(page.frontmatter)[key] === 'string' && render[key] !== headerOf(page.frontmatter)[key]));
  // Made here, not over a connection, under a name that somebody's own page about the item would not have: a contact's name alone does not say that.
  const sure = (page: StoredPage) => page.text || page.kept && known(page) || !page.outside && (page.slug === slug || ITEM_IDS.some(key => endsInHashOf(page.slug, render[key])) || isPageOfItem(page, render) && page.local && !isContact(render));
  // A page in the contacts folder that has the contact's name may be its page or one its owner wrote: what it says counts, but it hides nothing.
  const named = (page: StoredPage) => ofThread(page) || isContact(render) && !page.outside && page.local && isPageOfItem(page, render, slug.slice(0, slug.lastIndexOf('/')));
  // The live page at `slug` is the one this write replaces: its limits count also when it is not surely the item's.
  const live = found.filter(page => page.live && known(page) && (page.slug === slug || sure(page) || named(page)));
  const naming = found.filter(page => page.item === render[id!]);
  if (id) await forgetPurged(engine, sourceId, id, naming);
  const own = id && madeForItem(naming);
  // While the item has no sure page, all that may be left of one counts, also a person page with the contact's id: its owner may have given it another name.
  // So does every live page that names it: before, its news went there.
  const pages = live.some(page => sure(page) && (!own || own.has(page))) ? live : found.filter(page => known(page) || itemLeft(headerOf(page.frontmatter)).some(left => id && left[id] === render[id]) || page.slug !== slug && (page.live || isContact(render) && page.type === 'person'));
  return { pages, sure, known, own };
}

/** The pages a render at `slug` takes over from while no live page is there: those the item leaves at other addresses, or for an item that comes back the one that was hidden last. */
export const pagesLeftFor = async (engine: BrainEngine, sourceId: string, render: Frontmatter, slug: string): Promise<string[]> => {
  const { pages, known, own } = await pagesOfItem(engine, sourceId, render, slug);
  // Somebody's own page about an item keeps what it holds.
  // A collector writes only on its item's page, so what is hidden at `slug` without naming one was saved without that line.
  const items = own ? [...own, ...pages.filter(page => typeof render.collector_item === 'string' && page.slug === slug && page.item === null)] : pages.filter(known);
  const live = items.filter(page => page.live);
  return (live.length ? live : items.sort((a, b) => b.hidden_at! - a.hidden_at!).slice(0, 1)).map(page => page.slug);
};

/**
 * The render with the labels of the item's page: the one at `slug` and any the item has under another name, because it
 * was renamed or moved. What is left of deleted pages counts while no page that is surely the item's is there, since the
 * write brings them back. Readers are taken over only from a page that is surely the item's; else nobody but the owner
 * reads the item, who can name them again. An access rule that covers such a page and
 * not `slug` goes along as `readable_by`; while one is not in force yet, or no rule of the source is known (its coverage
 * has the empty prefix), the item waits.
 */
export async function withStoredLabels(engine: BrainEngine, sourceId: string, markdown: string, slug: string): Promise<string> {
  const render = parseMarkdown(markdown).frontmatter;
  const { pages, sure } = await pagesOfItem(engine, sourceId, render, slug);
  if (!pages.length) return markdown;
  const left = (page: { slug: string }, prefix: string) => ruleCovers(page.slug, prefix) && !ruleCovers(slug, prefix);
  const moved = pages.some(page => page.slug !== slug);
  const rules = moved ? await appliedRules(engine, sourceId) : [];
  if (moved) {
    const [state] = await engine.executeRaw<{ unreadable: boolean }>('SELECT gbrain_access_state_unreadable() AS unreadable');
    const waiting = (await coverageRows(engine, sourceId)).filter(rule => rule.prefix === '' || pages.some(page => left(page, rule.prefix)));
    if (state?.unreadable || waiting.length) {
      throw new LabelsUnsettledError(`${slug} replaces a page whose access rules are not in force yet or cannot be read, so it was not written. The next sync tries again; gbrain access status shows what is open.`);
    }
  }
  const taken = (page: StoredPage) => {
    const labels = ownLabels(page.frontmatter);
    return 'readable_by' in labels && !sure(page) ? { ...labels, readable_by: [] } : labels;
  };
  const labels = strictest(pages.map(page => ({ labels: taken(page), readers: rules.filter(rule => left(page, rule.prefix)).map(rule => rule.readable_by) })));
  return setLabels(markdown, frontmatter => keptLabels(frontmatter, labels));
}
