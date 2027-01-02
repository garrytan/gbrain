/**
 * Text somebody wrote on a connector's page. The page's mail, chat, event, contact or issue is rendered again whenever it changes, and that
 * render never has this text, so every write moves it into one section at the end and carries the section along.
 *
 * What somebody wrote is what the page holds and the text the connector last wrote does not. The page's origin says whether
 * that text is still there as written; otherwise the saved version with a connector origin that the page goes back to has
 * it, which after a revert is an older one and not the newest. A Google page from
 * before origins were recorded is compared with its oldest version of the same messages and with the new render; on the other
 * connectors, whose pages don't name their messages, the versions that no page write is on record for are the connector's. Without
 * any version to compare with, all the new render lacks is kept, unless a message is gone: its text must not come back as a
 * note, and the version saved before this write still has what somebody wrote.
 */
import type { BrainEngine } from '../engine.ts';
import { parseFactsFence, stripFactsFence } from '../facts-fence.ts';
import { parseMarkdown, serializePageToMarkdown, type ParsedMarkdown } from '../markdown.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { CONNECTOR_SOURCE_KINDS, connectorItemKeys, type ConnectorKind } from '../persistence/connector-kinds.ts';
import { CONNECTOR_AUTHOR_PREFIX, CONNECTOR_NOTES_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { stableJson } from '../persistence/digest.ts';
import { parseTakesFence, stripTakesFence } from '../takes-fence.ts';
import type { Page } from '../types.ts';
import { HASH_EPHEMERAL_FRONTMATTER_KEYS } from '../utils.ts';
import { connectorOriginSql, connectorTextSql, LABELS, pagesLeftFor } from '../connectors/owner-labels.ts';
import { OWN_TEXT_BEGIN, OWN_TEXT_END, OWN_TEXT_HEADING, splitOwnText, withoutMarkLines } from './own-text-section.ts';

type Rendered = Pick<ParsedMarkdown, 'compiled_truth' | 'title' | 'frontmatter'>;

/** Header fields gbrain or a page write sets by itself; the page's labels are carried by `withStoredLabels`. */
const SYSTEM_KEYS = new Set<string>([...HASH_EPHEMERAL_FRONTMATTER_KEYS, ...LABELS, 'title', 'type', 'tags', 'slug', 'trust_tier', 'source_kind', 'ingested_via', 'source_uri',
  'gmail_attachment_receipts', 'speaker_owner', 'thread_incomplete', 'noise', 'ingest_tier', 'facts_backstop', 'extract_atoms', 'conversation_parseable']);

/** The provider's part of a page's text, without gbrain's own fences, and what the section holds. */
function split(body: string): { provider: string; section: string } {
  const { rest, notes } = splitOwnText(body);
  return { provider: stripTakesFence(stripFactsFence(rest)).replace(/^## (?:Facts|Takes)[ \t]*$/gm, ''), section: notes };
}

/** The parts of `text` whose lines are in none of `known`; a line that is there twice counts twice. */
function added(text: string, known: string[]): string[] {
  const left = new Map<string, number>();
  for (const one of known) {
    const seen = new Map<string, number>();
    for (const line of one.split('\n').map(l => l.trim())) seen.set(line, (seen.get(line) ?? 0) + 1);
    for (const [line, n] of seen) left.set(line, Math.max(n, left.get(line) ?? 0));
  }
  const parts: string[][] = [[]];
  for (const line of text.split('\n')) {
    const n = left.get(line.trim()) ?? 0;
    if (line.trim() && n > 0) { left.set(line.trim(), n - 1); parts.push([]); } else parts.at(-1)!.push(line);
  }
  return parts.map(part => part.join('\n').replace(/^\s*\n|\s+$/g, '')).filter(Boolean);
}

/** The title and header fields that none of `known` has, as lines of text. */
function addedFields(page: Rendered, known: Rendered[]): string {
  const value = (v: unknown) => typeof v === 'string' ? v : stableJson(v);
  const fields = Object.entries(page.frontmatter ?? {}).filter(([key, v]) => !SYSTEM_KEYS.has(key) && v != null
    && known.every(k => k.frontmatter[key] == null || value(k.frontmatter[key]) !== value(v)));
  return [...(page.title && known.every(k => k.title !== page.title) ? [`title: ${page.title}`] : []), ...fields.map(([key, v]) => `${key}: ${value(v)}`)].join('\n');
}

/**
 * SQL: the row `alias`, a page (`p`) or a version of one, is the connector's render. Google's say so. On the others, until every
 * render recorded it, one had no origin, or an import's, and no page write's request; once a page has a version that says so, only that counts.
 */
const renderedSql = (alias: string, connector: ConnectorKind): string => {
  if (connector === 'google') return connectorOriginSql(alias);
  const [request, older] = alias === 'p' ? ['p.revision_write_request_id', 'o.page_id = p.id'] : [`${alias}.write_request_id`, `o.page_id = ${alias}.page_id AND o.id < ${alias}.id`];
  return `(${connectorOriginSql(alias)} OR COALESCE(${alias}.write_origin->>'channel', 'import') = 'import'
    AND (${request} IS NULL OR EXISTS (SELECT 1 FROM persistence_requests r WHERE r.id = ${request} AND r.operation = 'submit_job' AND COALESCE(r.intent->>'kind', 'connector_v2_import') = 'connector_v2_import'))
    AND NOT EXISTS (SELECT 1 FROM page_versions o WHERE ${older} AND ${connectorOriginSql('o')}))`;
};

/**
 * The saved version with a connector origin that the page's text was made from, or null. A page or version that a revert
 * wrote goes on from the older version with its text; any other one goes on from the version before it, also when somebody
 * wrote the same text as an older version has: that is a correction.
 */
async function renderBelow(engine: BrainEngine, pageId: number, connector: ConnectorKind): Promise<number | null> {
  // A page in several rows holds none of its text here.
  const saved = (alias: string) => `CASE WHEN ${alias}.body_storage = 'segmented' THEN NULL ELSE md5(${alias}.compiled_truth) END AS body, md5(concat_ws(' ', ${alias}.title, ${alias}.frontmatter::text)) AS header, coalesce(${alias}.write_origin->>'channel', '') LIKE '%:revert_version' AS reverted`;
  const rows = await engine.executeRaw<{ id: number | null; sure: boolean; body: string | null; header: string; reverted: boolean }>(`SELECT NULL::int AS id, false AS sure, ${saved('p')} FROM pages p WHERE p.id = $1
    UNION ALL SELECT v.id, ${renderedSql('v', connector)}, ${saved('v')} FROM page_versions v WHERE v.page_id = $1 ORDER BY id DESC NULLS FIRST`, [pageId]);
  let at = 0;
  while (at < rows.length && !rows[at]!.sure) {
    const { body, header, reverted } = rows[at]!;
    const older = (same: (row: { header: string }) => boolean) => !reverted || body === null ? -1 : rows.findIndex((row, i) => i > at && row.body === body && same(row));
    const exact = older(row => row.header === header), text = exact === -1 ? older(() => true) : exact;
    at = text === -1 ? at + 1 : text;
  }
  return rows[at]?.id ?? null;
}

/** The text the connector last wrote. 'page': the stored page is it. `sure`: an origin says so. Null: no version tells. */
export async function lastRender(engine: BrainEngine, page: Page, connector: ConnectorKind): Promise<{ sure: boolean; text: Rendered } | 'page' | null> {
  const sameMessages = connector !== 'google' ? 'false' : ['message_ids', 'message_id', 'message_count'].map(key => `v.frontmatter->'${key}' IS NOT DISTINCT FROM p.frontmatter->'${key}'`).join(' AND ');
  const [stored] = await engine.executeRaw<{ rendered: boolean; no_origin: boolean }>(
    `SELECT ${connectorTextSql('p')} OR ${renderedSql('p', connector)} AND NOT EXISTS (SELECT 1 FROM (SELECT * FROM page_versions WHERE page_id = p.id ORDER BY id DESC LIMIT 1) h
          WHERE h.compiled_truth = p.compiled_truth AND NOT ${renderedSql('h', connector)}) AS rendered,
        p.write_origin IS NULL AND p.version_history_gap_at IS NULL AS no_origin FROM pages p WHERE p.id = $1`, [page.id]);
  if (!stored || stored.rendered) return 'page';
  const byConnector = renderedSql('v', connector);
  const [row] = await engine.executeRaw<{ sure: boolean; compiled_truth: string | null; title: string | null; frontmatter: unknown; segmented: boolean; body_generation: number | string | null }>(
    `SELECT ${byConnector} AS sure, v.compiled_truth, v.title, v.frontmatter, v.body_storage = 'segmented' AS segmented, v.body_generation
      FROM pages p JOIN page_versions v ON v.page_id = p.id AND (${byConnector} OR p.version_history_gap_at IS NULL AND ${sameMessages})
      WHERE p.id = $1 ORDER BY ${byConnector} DESC, v.id = $2 DESC, CASE WHEN ${byConnector} THEN -v.id ELSE v.id END LIMIT 1`, [page.id, await renderBelow(engine, Number(page.id), connector)]);
  // No writer was recorded and no other text was ever saved for these messages: nobody has written on the page.
  if (!row) return stored.no_origin && connector === 'google' ? 'page' : null;
  const compiled = row.segmented ? (await materializeSegmentedBody(engine, Number(page.id), page.source_id, { generation: Number(row.body_generation) })).compiled_truth : row.compiled_truth;
  return { sure: row.sure, text: { compiled_truth: compiled ?? '', title: row.title ?? '', frontmatter: ((typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) ?? {}) as Record<string, unknown> } };
}

const messageIds = (frontmatter: Record<string, unknown> | undefined) => [frontmatter?.message_ids].flat().filter(id => typeof id === 'string');

/** What somebody wrote on `page` that `render` replaces. `last`: the text the connector last wrote ('page': `page` is it). */
export function ownTextBeside(page: Rendered, render: Rendered, last: { sure: boolean; text: Rendered } | 'page' | null): string[] {
  const { provider, section } = split(page.compiled_truth ?? '');
  const found: string[] = [];
  if (last !== 'page' && (last || messageIds(page.frontmatter).every(id => messageIds(render.frontmatter).includes(id)))) {
    const known = [...(last ? [last.text] : []), ...(last?.sure ? [] : [render])];
    found.push(...added(provider, known.map(k => split(k.compiled_truth).provider)), addedFields(page, last?.sure ? [last.text, render] : known));
  }
  return [section, ...found].filter(Boolean);
}

async function ownTextOf(engine: BrainEngine, page: Page, render: Rendered, connector: ConnectorKind): Promise<string[]> {
  const compiled_truth = bodyUnread(page) ? (await materializeSegmentedBody(engine, Number(page.id), page.source_id)).compiled_truth : page.compiled_truth;
  return ownTextBeside({ ...page, compiled_truth } as Rendered, render, await lastRender(engine, page, connector));
}

const GBRAIN_FENCE_HEADING_RE = /^## (?:Facts|Takes)[ \t]*\n\s*(?=<!--- gbrain:(?:facts|takes):begin)/gm;

/**
 * `page`, whole, as the connector last made it, word for word: without what somebody wrote, changed or deleted there since,
 * as if the connector rendered it again. The next write carries somebody's text (`carryOwnText`) and gbrain's own tables.
 */
export async function pageAsRendered(engine: BrainEngine, page: Page, connector: ConnectorKind): Promise<Page> {
  return asRendered(page, await lastRender(engine, page, connector));
}

/** The same with `last`, the text the connector last wrote ('page' or null: `page` is it). */
export function asRendered<P extends Rendered>(page: P, last: { text: Rendered } | 'page' | null): P & { timeline: string } {
  const made = last === null || last === 'page' ? page : last.text;
  const fields = made === page ? page.frontmatter : { ...Object.fromEntries(Object.entries(page.frontmatter ?? {}).filter(([key]) => SYSTEM_KEYS.has(key))),
    ...Object.fromEntries(Object.entries(made.frontmatter ?? {}).filter(([key]) => !SYSTEM_KEYS.has(key))) };
  const text = splitOwnText(made.compiled_truth ?? '').rest.replace(GBRAIN_FENCE_HEADING_RE, '');
  return { ...page, title: made.title || page.title, frontmatter: fields, compiled_truth: stripTakesFence(stripFactsFence(text)), timeline: '' };
}

/** What the connector wrote on a page, in one form however it is read back: the lines without somebody's section and gbrain's tables, and each field of the header. */
export function renderedParts(page: Rendered): { text: string; fields: Map<string, string> } {
  const value = (v: unknown) => {
    const date = v instanceof Date || typeof v === 'string' && /^\d{4}-\d\d-\d\d(?:[T ][\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?$/.test(v) ? new Date(v) : null;
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : stableJson(v);
  };
  return { text: split(page.compiled_truth ?? '').provider.split('\n').map(line => line.trim()).filter(Boolean).join('\n'),
    fields: new Map([['title', `title\n${page.title}`], ...Object.entries(page.frontmatter ?? {}).filter(([key, v]) => !SYSTEM_KEYS.has(key) && v != null).map(([key, v]): [string, string] => [key, `${key}\n${value(v)}`])]) };
}

/**
 * Whether somebody wrote on `page`, as far as what the connector last made of it is known, or gave it a fact, a take or a
 * tag. A collector writes none of these and no timeline, and what gbrain reads from such a page isn't put on it (facts/connector-pages.ts).
 */
export function isSomebodysToo(page: Rendered & { timeline?: string | null }, tags: readonly string[], last: Parameters<typeof ownTextBeside>[2]): boolean {
  if (split(page.timeline ?? '').provider.trim() || [page.compiled_truth, page.timeline ?? ''].some(text => parseTakesFence(text).takes.length > 0 || parseFactsFence(text).facts.length > 0)) return true;
  return tags.length > 0 || ownTextBeside(page, last !== 'page' && last?.sure ? { compiled_truth: '', title: '', frontmatter: {} } : page, last).length > 0;
}

export const hasSomebodysText = async (engine: BrainEngine, page: Page, connector: ConnectorKind): Promise<boolean> =>
  isSomebodysToo(page, await engine.getTags(page.slug, { sourceId: page.source_id }), await lastRender(engine, page, connector));

/** Whether `to`, the page an item has now, has every line somebody wrote on `from`, the one it leaves. */
export async function hasOwnText(engine: BrainEngine, from: Page, to: Page): Promise<boolean> {
  const kind = CONNECTOR_SOURCE_KINDS.find(kind => connectorItemKeys(kind).some(keys => keys.every(key => from.frontmatter?.[key] != null))) ?? 'google';
  const own = split(withOwnTextSection('', await ownTextOf(engine, from, to as Rendered, kind))).section;
  // No connector writes a timeline, so all of it is somebody's. What its tables hold is compared as rows.
  const dated = split(from.timeline ?? '').provider;
  const there = new Set(`${to.compiled_truth}\n${to.timeline ?? ''}`.split('\n').map(line => line.trim()));
  return `${own}\n${dated}`.split('\n').every(line => !line.trim() || there.has(line.trim()));
}

/** `body` with `own` in one section at its end. */
export function withOwnTextSection(body: string, own: string[]): string {
  const text = withoutMarkLines([...new Set(own)].join('\n\n'));
  return text ? `${body.trimEnd()}\n\n${OWN_TEXT_HEADING}\n\n${OWN_TEXT_BEGIN}\n${text}\n${OWN_TEXT_END}` : body;
}

/**
 * `body`, the text `render` is about to give the page at `slug`, with what somebody wrote on the page stored there. An item
 * that gets a new address, as an event does with its day or title and a contact with its name, takes the text along from
 * the page it leaves, which is deleted next. An item that comes back takes it from its hidden page. `leftFor`: those
 * pages (pagesLeftFor); not read while a live page is stored here.
 */
export async function carryOwnText(engine: BrainEngine, connector: ConnectorKind, sourceId: string, slug: string, stored: Page | null | undefined, render: Rendered, body: string, leftFor: readonly string[]): Promise<string> {
  const pages = stored && !stored.deleted_at ? [stored] : [];
  if (!pages.length) for (const left of leftFor) {
    const page = await engine.getPage(left, { sourceId, includeDeleted: true });
    if (page) pages.push(page);
  }
  const own: string[] = [];
  for (const page of pages) own.push(...await ownTextOf(engine, page, render, connector));
  return withOwnTextSection(body, own);
}

/**
 * `markdown`, a render that a connector without managed writes is about to store, with the page's own text, and the author its import declares.
 * `existing`: the live page at `slug`.
 */
export async function renderWithOwnText(engine: BrainEngine, connector: ConnectorKind, sourceId: string, slug: string, relPath: string, existing: Page | null | undefined, markdown: string, leftFor?: readonly string[]): Promise<{ markdown: string; content_author: string | null }> {
  const parsed = parseMarkdown(markdown, relPath);
  const text = await carryOwnText(engine, connector, sourceId, slug, existing, parsed, parsed.compiled_truth, leftFor ?? (existing ? [] : await pagesLeftFor(engine, sourceId, parsed.frontmatter, slug)));
  if (text === parsed.compiled_truth) return { markdown, content_author: `${CONNECTOR_AUTHOR_PREFIX}${connector}` };
  markdown = serializePageToMarkdown({ ...existing, ...parsed, compiled_truth: text, type: parsed.typeExplicit || !existing ? parsed.type : existing.type } as Page, parsed.tags);
  // Read back: a note can hold a timeline mark of its own.
  return { markdown, content_author: parseMarkdown(markdown, relPath).timeline?.trim() ? null : `${CONNECTOR_NOTES_AUTHOR_PREFIX}${connector}` };
}

/** Records that a write the managed gate doesn't stamp was the connector's. */
export async function markRendered(tx: Pick<BrainEngine, 'executeRaw'>, connector: ConnectorKind, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw(`UPDATE pages SET write_origin = jsonb_build_object('channel', '${CONNECTOR_AUTHOR_PREFIX}' || $3::text) WHERE source_id = $1 AND slug = $2 AND NOT ${connectorOriginSql('pages')}`, [sourceId, slug, connector]);
}
