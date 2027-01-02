/**
 * Chats the brain already has from another program (an older export somebody converted), so the chat connectors and
 * `transcripts ingest` of an official export never save them a second time.
 *
 * A page belongs to a chat when it carries the provider's id of it (in its name, its header, or as a link or labelled id
 * in its text) and holds the chat's messages, or, without an id, when title, day and messages all agree. Such a page is
 * never written. Its parts, and other pages of the same chat, count together.
 * - They hold every message: nothing is saved.
 * - They lack some: those go onto gbrain's own page of the chat, which says so in its header (`transcript_import.rest`).
 * - Only some of it agrees: nothing is saved and the chat is reported, for its owner to decide.
 */
import { stripNul } from '../batch-rows.ts';
import type { BrainEngine } from '../engine.ts';
import { strictest } from '../connectors/owner-labels.ts';
import { keepLeftOutLabels } from '../persistence/label-edit.ts';
import { bodyLines } from '../page-body/segment-lines.ts';
import { folderRestrictedSql, privateSnapshotFilterFragment } from '../search/private-visibility.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { heldMessages, heldTurns, holdsBeginning, holdsSomeBeginning, pageWords, type ComparableMessage } from './same-conversation.ts';
import { CHAT_ID, CHAT_ID_IN_TEXT, chatIdsIn, foundChatId, idsOfChat, partNames, partOf } from './chat-id.ts';
import { transcriptPartId, type RedactedSession } from './render.ts';
import { pageTurns } from './saved-page.ts';
import { joinParts, turnOf } from './saved-turns.ts';
import type { ParsedSession, TranscriptFormat } from './types.ts';

/** The formats whose chats other programs also export. */
export const hasOlderExports = (harness: TranscriptFormat): boolean => harness === 'chatgpt' || harness === 'claude-export' || harness === 'perplexity';

/** Not saved until the owner decides: an older page may be the same chat. */
export const MAYBE_SAME = 'maybe_same';
export type OwnerDecides = typeof MAYBE_SAME;
export const ownerDecides = (code: string | undefined): code is OwnerDecides => code === MAYBE_SAME;

const SCAN_PAGES = 5_000;
/** Long pages are kept in segments and read a few at a time. */
const SCAN_LONG_PAGES = 50;
/** A page longer than this is never read whole to compare it. */
const COMPARE_MAX_BYTES = 16 * 1024 * 1024;
const LIVE_PAGE = `p.deleted_at IS NULL AND p.page_kind = 'markdown' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived)`;

export interface PageRef { slug: string; source_id: string }
interface FoundPage extends PageRef { id: number; title: string; head: string; frontmatter: Record<string, unknown>; updatedAt: string; segmented: boolean; bytes: number; own: string | null; rest: boolean; /** Kept from others, by its own labels or its folder's rule. */ closed: boolean }

/** Every chat id the brain's pages carry. Built once for a run. */
export interface KnownConversations { named: Map<string, number[]>; linked: Map<string, number[]>; /** Chat ids per page. */ ids: Map<number, Set<string>>; /** Pages last written before this were not read for links. */ since?: string }

interface IdRow { id: number; cid: string }
const INLINE_LINKS = `SELECT DISTINCT p.id, COALESCE(lower(m[1]), m[2]) AS cid FROM pages p, regexp_matches(COALESCE(p.compiled_truth, '') || ' ' || COALESCE(p.timeline, ''), '${CHAT_ID_IN_TEXT}', 'gi') m
  WHERE p.body_storage IS DISTINCT FROM 'segmented' AND ${LIVE_PAGE} AND`;
const SEGMENT_LINKS = `SELECT DISTINCT b.page_id AS id, COALESCE(lower(m[1]), m[2]) AS cid FROM page_body_manifest b JOIN page_segment_texts t ON t.source_id = b.source_id AND t.sha256 = b.sha256,
    regexp_matches(convert_from(t.body, 'UTF8'), '${CHAT_ID_IN_TEXT}', 'gi') m
  WHERE b.page_id = ANY($1::bigint[]) AND b.staging_id IS NULL AND b.gen_to IS NULL`;
const noteId = (known: KnownConversations, { id, cid }: IdRow): string | null => {
  const chat = foundChatId(cid);
  if (chat) known.ids.set(Number(id), (known.ids.get(Number(id)) ?? new Set()).add(chat));
  return chat;
};

/** The pages with one of these ids. */
const pagesOf = (known: KnownConversations, ids: readonly string[]) => ({ named: ids.flatMap(id => known.named.get(id) ?? []), linked: ids.flatMap(id => known.linked.get(id) ?? []) });

/** Also the links of pages that the scan passed over because of their age, which tell what other chats they are about. */
async function readLinks(engine: BrainEngine, known: KnownConversations, pages: readonly FoundPage[]): Promise<void> {
  const unread = known.since ? pages.filter(page => page.updatedAt < new Date(known.since!).toISOString()).map(page => page.id) : [];
  if (unread.length) for (const sql of [`${INLINE_LINKS} p.id = ANY($1::bigint[])`, SEGMENT_LINKS]) for (const row of await engine.executeRaw<IdRow>(sql, [unread])) noteId(known, row);
}

/** `since`: a page that only links to a chat was written after the chat began, so older pages need no reading. */
export async function readKnownConversations(engine: BrainEngine, since?: string): Promise<KnownConversations> {
  const known: KnownConversations = { named: new Map(), linked: new Map(), ids: new Map(), since };
  const add = (to: Map<string, number[]>, rows: readonly IdRow[]) => {
    for (const row of rows) {
      const id = Number(row.id), chat = noteId(known, row), held = chat && to.get(chat);
      if (chat && !held) to.set(chat, [id]);
      else if (held && !held.includes(id)) held.push(id);
    }
  };
  const [range] = await engine.executeRaw<{ low: number | null; high: number | null }>('SELECT min(id) AS low, max(id) AS high FROM pages');
  for (let from = Number(range?.low ?? 0), high = Number(range?.high ?? -1); from <= high; from += SCAN_PAGES) {
    const span = [from, from + SCAN_PAGES];
    add(known.named, await engine.executeRaw(
      `SELECT DISTINCT p.id, COALESCE(lower(m[1]), m[2]) AS cid FROM pages p, regexp_matches(p.slug || ' ' || COALESCE(p.frontmatter::text, ''), '${CHAT_ID}', 'gi') m
        WHERE p.id >= $1 AND p.id < $2 AND ${LIVE_PAGE}`, span));
    add(known.linked, await engine.executeRaw(`${INLINE_LINKS} p.id >= $1 AND p.id < $2 AND ($3::timestamptz IS NULL OR p.updated_at >= $3::timestamptz)`, [...span, since ?? null]));
  }
  const long = (await engine.executeRaw<{ id: number }>(
    `SELECT p.id FROM pages p WHERE p.body_storage = 'segmented' AND ($1::timestamptz IS NULL OR p.updated_at >= $1::timestamptz) AND ${LIVE_PAGE} ORDER BY p.id`, [since ?? null])).map(p => Number(p.id));
  for (let i = 0; i < long.length; i += SCAN_LONG_PAGES) {
    add(known.linked, await engine.executeRaw(SEGMENT_LINKS, [long.slice(i, i + SCAN_LONG_PAGES)]));
  }
  return known;
}

const PAGE_COLUMNS = `p.id, p.slug, p.source_id, COALESCE(p.title, '') AS title, p.updated_at, p.frontmatter, p.body_storage = 'segmented' AS segmented, COALESCE(p.body_bytes, 0) AS bytes,
  COALESCE(p.frontmatter::text, '') || ' ' || left(COALESCE(p.compiled_truth, ''), 4000) AS head,
  COALESCE(p.frontmatter->'transcript_import'->>'rest' = 'true', false) AS rest,
  CASE WHEN p.frontmatter ? 'transcript_import' THEN p.frontmatter->>'id' END AS own`;
/** Built for each query: whether an alias counts is a setting. */
const closedSql = () => `(NOT ${privateSnapshotFilterFragment('p')} OR ${folderRestrictedSql('p')})`;

async function pagesWhere(engine: BrainEngine, where: string, params: unknown[]): Promise<FoundPage[]> {
  const rows = await engine.executeRaw<Omit<FoundPage, 'updatedAt'> & { updated_at: string | Date }>(`SELECT ${PAGE_COLUMNS}, ${closedSql()} AS closed FROM pages p WHERE ${LIVE_PAGE} AND ${where} ORDER BY p.source_id, p.slug`, params);
  return rows.map(({ updated_at, ...row }) => ({ ...row, frontmatter: row.frontmatter ?? {}, id: Number(row.id), segmented: row.segmented === true, bytes: Number(row.bytes), updatedAt: new Date(updated_at).toISOString() }));
}

const pagesById = (engine: BrainEngine, ids: readonly number[]) => ids.length ? pagesWhere(engine, 'p.id = ANY($1::bigint[])', [[...new Set(ids)]]) : Promise.resolve([]);

/** The importer wrote this page for this chat. */
const isOwn = (page: FoundPage, harness: TranscriptFormat, sessionId: string) => page.own?.startsWith(transcriptPartId({ harness, sessionId }, 1).slice(0, -1)) === true;

const day = (iso: string, shift = 0) => new Date(Date.parse(iso) + shift * 86_400_000).toISOString().slice(0, 10);
const validTime = (iso: string | undefined): iso is string => !!iso && Number.isFinite(Date.parse(iso));
/** The page's name or header gives the day the chat began; `near` allows the day of another time zone. */
const statesDay = (page: FoundPage, start: string, near = false) => (near ? [-1, 0, 1] : [0]).some(shift => `${page.slug} ${page.head}`.includes(day(start, shift)));
/** As a saved page has it: without the U+0000 that Postgres doesn't take. */
const titleKey = (title: string | undefined) => stripNul(title ?? '').trim().toLowerCase();
const sameTitle = (page: FoundPage, title: string | undefined) => !!titleKey(title) && titleKey(page.title) === titleKey(title);

export type PreviewState = 'new' | 'already_there' | 'continued' | 'unsure';
export interface PreviewedConversation { state: PreviewState; page?: PageRef }
export interface ListedConversation { id: string; /** What else the provider calls it. */ otherIds?: readonly string[]; title?: string; updatedAt: string; createdAt?: string }

/** What the brain seems to have of listed chats, before any of them is fetched. Only a chat's text tells whether a page holds all of it. */
export async function previewConversations(engine: BrainEngine, known: KnownConversations, harness: TranscriptFormat, sourceId: string, listed: readonly ListedConversation[]): Promise<Map<string, PreviewedConversation>> {
  const idsOf = ({ id, otherIds }: ListedConversation) => idsOfChat({ sessionId: id, otherIds });
  const hits = new Map(listed.map(c => [c.id, pagesOf(known, idsOf(c))]));
  const pages = new Map((await pagesById(engine, [...hits.values()].flatMap(h => [...h.named, ...h.linked]))).map(p => [p.id, p]));
  const titles = [...new Set(listed.map(c => titleKey(c.title)).filter(Boolean))];
  const titled = titles.length ? await pagesWhere(engine, 'lower(btrim(p.title)) = ANY($1::text[])', [titles]) : [];
  return new Map(listed.map((c): [string, PreviewedConversation] => {
    const hit = hits.get(c.id)!, at = (ids: number[]) => ids.flatMap(id => pages.get(id) ?? []);
    const named = at(hit.named);
    const own = named.find(p => p.source_id === sourceId && isOwn(p, harness, c.id));
    if (own) return [c.id, { state: 'continued', page: own }];
    // A page with links to several chats is a list of them.
    const page = named[0] ?? at(hit.linked).find(p => sameTitle(p, c.title) || [...known.ids.get(p.id)!].every(id => idsOf(c).includes(id)) && validTime(c.createdAt) && statesDay(p, c.createdAt, true));
    if (page) {
      return [c.id, { state: (named.length ? named : [page]).every(p => c.updatedAt > p.updatedAt) ? 'continued' : 'already_there', page }];
    }
    const alike = validTime(c.createdAt) ? titled.find(p => !p.own && !carriesOther(known, p, idsOf(c)) && sameTitle(p, c.title) && statesDay(p, c.createdAt!)) : undefined;
    return [c.id, alike ? { state: 'unsure', page: alike } : { state: 'new' }];
  }));
}

/** The page names another chat than this one, and this one doesn't mention it. */
const carriesOther = (known: KnownConversations, page: FoundPage, ids: readonly string[], mentioned: ReadonlySet<string> = new Set()): boolean =>
  [...known.ids.get(page.id) ?? []].some(other => !ids.includes(other) && !mentioned.has(other));

async function pageText(engine: BrainEngine, page: FoundPage): Promise<string> {
  if (!page.segmented) { const { truth, timeline } = await inlineRegions(engine, page.id); return timeline ? `${truth}\n---\n${timeline}` : truth; }
  const parts: string[] = [];
  for await (const lines of bodyLines(engine, { id: page.id, slug: page.slug, source_id: page.source_id })) parts.push(lines.join('\n'));
  return parts.join('\n');
}

const PART_NUMBERS = 30;
/** The page with the other parts of it, in their order. One that carries another chat's id is none. */
async function withParts(engine: BrainEngine, known: KnownConversations, page: FoundPage, ids: readonly string[], mentioned: ReadonlySet<string>): Promise<FoundPage[]> {
  const { base } = partOf(page.slug), found = new Map([[page.slug, page]]);
  for (let from = 1, more = true; more; from += PART_NUMBERS) {
    const names = Array.from({ length: PART_NUMBERS }, (_, i) => partNames(base, from + i)).flat();
    const parts = await pagesWhere(engine, 'p.source_id = $1 AND p.slug = ANY($2::text[])', [page.source_id, from === 1 ? [base, ...names] : names]);
    await readLinks(engine, known, parts);
    for (const part of parts) if (!carriesOther(known, part, ids, mentioned)) found.set(part.slug, part);
    more = parts.some(part => partOf(part.slug).number >= from);
  }
  return [...found.values()].sort((a, b) => partOf(a.slug).number - partOf(b.slug).number || (a.slug < b.slug ? -1 : 1));
}

interface Compared { held: boolean[]; /** The pages that hold something of the chat. */ pages: FoundPage[]; /** They go on with turns of another chat. */ others: boolean }

/** What the pages, read as one text, hold of the chat. */
async function compare(engine: BrainEngine, pages: readonly FoundPage[], messages: readonly ComparableMessage[], isOwnPage: (page: FoundPage) => boolean): Promise<Compared> {
  const read = pages.filter(page => page.bytes <= COMPARE_MAX_BYTES), bodies: string[] = [];
  for (const page of read) bodies.push(await pageText(engine, page));
  if (read.length && read.every(isOwnPage)) {
    const shown = messages.map(m => ({ ...m, texts: m.texts.map(text => turnOf({ role: m.role, timestamp: '', text }, text).text) }));
    return { held: heldTurns(joinParts(bodies.map(body => pageTurns(body.split('\n')).turns)), shown), pages: read, others: false };
  }
  const words = pageWords(bodies), said = messages.filter(m => !m.sources), { spans, others } = heldMessages(words, said);
  const holding = read.filter((_, i) => spans.some(span => span && span.end > words.starts[i]! && span.start < (words.starts[i + 1] ?? words.lines.length)));
  // The sources of an answer are there when the page has each of their links, in whatever form.
  const held: boolean[] = [];
  for (const { sources } of messages) held.push(sources ? held.at(-1) === true && sources.every(link => bodies.some(body => body.includes(link))) : spans.shift() != null);
  return { held, pages: holding, others };
}

/**
 * They hold the chat up to some message: its beginning, and at least half of what came before that message. `named`: they
 * carry its id, so one message of its beginning may be written differently there. That one counts as missing.
 */
function holdsChat({ held }: Compared, messages: readonly ComparableMessage[], named = false): boolean {
  return (holdsBeginning(messages, held) || named && holdsSomeBeginning(messages, held)) && held.filter(Boolean).length * 2 >= held.lastIndexOf(true) + 1;
}

/** `same`: the pages hold all of it. `continued`: `missing` tells which messages they lack, `labels` who may not read those either. */
export type KnownConversation =
  | { state: 'same' | 'continued'; page: PageRef; /** Of every page that counts. */ sources: string[]; missing: boolean[]; labels: Record<string, unknown> }
  | { state: typeof MAYBE_SAME; page: PageRef };

/** What of the pages keeps others out. */
function closingLabels(pages: readonly FoundPage[]): Record<string, unknown> {
  const { visibility, readable_by } = strictest(pages.map(page => {
    const frontmatter: Record<string, unknown> = {};
    keepLeftOutLabels({ type: 'conversation', frontmatter }, page.frontmatter);
    return { labels: frontmatter, readers: [] };
  }));
  return { ...(visibility === 'private' || pages.some(page => page.closed) ? { visibility: 'private' } : {}), ...(readable_by === undefined ? {} : { readable_by }) };
}

const snippet = (text: string) => text.split(/[\n*_`\[\]<>#|\\]/).map(s => s.trim()).reduce((a, b) => (b.length > a.length ? b : a), '').slice(0, 60);

/** What the brain's other pages hold of the chat; null when it has none of it. gbrain's own page of the chat in `sourceId` doesn't count. */
export async function findConversation(engine: BrainEngine, known: KnownConversations, sourceId: string, session: ParsedSession, redacted: RedactedSession): Promise<KnownConversation | null> {
  const sent = session.messages, saved = redacted.session.messages;
  const messages: ComparableMessage[] = saved.map((m, i) => ({ role: m.role, texts: saved.length === sent.length ? [m.text, sent[i]!.text] : [m.text], ...(m.sources ? { sources: m.sources } : {}) }));
  if (!messages.length) return null;
  const ids = idsOfChat(session.meta), byId = pagesOf(known, ids), ref = ({ slug, source_id }: PageRef) => ({ slug, source_id });
  const mentioned = new Set(sent.flatMap(m => chatIdsIn(m.text)));
  const its = (page: FoundPage) => isOwn(page, session.meta.harness, session.meta.sessionId);
  const near = (pages: FoundPage[]) => pages.filter(page => page.source_id !== sourceId || !its(page)).sort((a, b) => Number(b.source_id === sourceId) - Number(a.source_id === sourceId));

  const sure: Compared[] = [], looked: Compared[] = [], about: FoundPage[] = [], seen = new Set<number>();
  let maybe: PageRef | null = null;
  const look = async (pages: readonly FoundPage[], counts: (compared: Compared) => boolean): Promise<Compared> => {
    for (const page of pages) seen.add(page.id);
    const compared = await compare(engine, pages, messages, its);
    (counts(compared) ? sure : looked).push(compared);
    return compared;
  };
  const holds = (compared: Compared) => holdsChat(compared, messages);

  const named = near(await pagesById(engine, byId.named));
  for (const page of named) {
    if (seen.has(page.id)) continue;
    const parts = near(await withParts(engine, known, page, ids, mentioned));
    about.push(...parts);
    await look(parts, compared => holdsChat(compared, messages, true));
  }
  // A page of it that begins later, as another program names the parts of a chat in some other way.
  if (sure.length) sure.push(...looked.filter(({ held }) => held.includes(true)));
  if (!sure.length && named.length) maybe = ref(named[0]!);
  for (const page of near(await pagesById(engine, byId.linked))) {
    if (seen.has(page.id)) continue;
    const parts = near(await withParts(engine, known, page, ids, mentioned));
    const { held } = await look(parts, holds), count = held.filter(Boolean).length;
    if (count) about.push(...parts);
    if (count >= 2 && count * 2 >= held.lastIndexOf(true) + 1) maybe ??= ref(page);
  }

  const start = session.meta.startedAt || sent.find(m => m.timestamp)?.timestamp;
  if (!sure.length && !maybe && validTime(start)) {
    const title = session.meta.title, question = snippet(stripNul(sent.find(m => m.role === 'user')?.text ?? ''));
    const alike = near(await pagesWhere(engine, `(lower(btrim(p.title)) = lower(btrim($1)) OR (strpos(p.slug, $2) > 0 AND char_length($3) >= 20 AND strpos(lower(left(p.compiled_truth, 20000)), lower($3)) > 0))
      AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'transcript_import')`, [stripNul(title ?? '').trim() || ' ', day(start), question]));
    await readLinks(engine, known, alike);
    for (const page of alike) {
      if (seen.has(page.id)) continue;
      const titled = sameTitle(page, title), other = carriesOther(known, page, ids, mentioned);
      // Two chats can begin with the same title and question, so the page may hold no turn of another one.
      const parts = near(await withParts(engine, known, page, ids, mentioned)), compared = await look(parts, one => holds(one) && !one.others && titled && !other && statesDay(page, start, true));
      if (sure.includes(compared)) about.push(...parts);
      if (!other && (holds(compared) ? titled || statesDay(page, start) : titled && statesDay(page, start))) maybe ??= ref(page);
    }
  }
  if (!sure.length) return maybe && { state: MAYBE_SAME, page: maybe };
  const missing = messages.map((_, i) => !sure.some(({ held }) => held[i]));
  return { state: missing.includes(true) ? 'continued' : 'same', page: ref(sure[0]!.pages[0]!), sources: [...new Set(sure.flatMap(one => one.pages.map(page => page.source_id)))], missing, labels: closingLabels([...about, ...sure.flatMap(one => one.pages)]) };
}
