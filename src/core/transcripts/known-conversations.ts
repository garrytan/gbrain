/**
 * Chats the brain already has from another program (an older export somebody converted), so the chat connectors and
 * `transcripts ingest` of an official export never save them a second time.
 *
 * A page belongs to a chat when it carries the provider's id of it (in its name, its header, or as a link or labelled id
 * in its text) and holds the chat's messages, or, without an id, when title, day and first messages all agree. GBrain's
 * own page of the chat in the source that is imported into always wins: that is the importer's ordinary update.
 * - Nothing new in the chat: nothing is written.
 * - The chat went on: the messages after the last one the page holds are appended to the page that holds it, through the
 *   ordinary page write, so the rest of the page stays and `gbrain revert` takes it back.
 * - Only some of it agrees: nothing is written and the chat is reported, for its owner to decide.
 */
import type { BrainEngine } from '../engine.ts';
import { OperationError, type OperationContext } from '../ops/contract.ts';
import { backgroundContext } from '../persistence/background-context.ts';
import { admitPageAppend, APPEND_TEXT_MAX_BYTES } from '../persistence/page-append.ts';
import { sourceIsOwnerOnly } from '../access/owner-only.ts';
import { bodyLines } from '../page-body/segment-lines.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { heldMessages, holdsBeginning, pageWords, type ComparableMessage } from './same-conversation.ts';
import { renderMessages, transcriptPartId, type RedactedSession } from './render.ts';
import type { ParsedSession, TranscriptFormat } from './types.ts';

/** The formats whose chats other programs also export. */
export const hasOlderExports = (harness: TranscriptFormat): boolean => harness === 'chatgpt' || harness === 'claude-export';

/** Not saved until the owner decides: an older page may be the same chat, or it is the same and gbrain may not write to it. */
export const MAYBE_SAME = 'maybe_same';
export const OLDER_PAGE_NOT_WRITABLE = 'older_page_not_writable';
export type OwnerDecides = typeof MAYBE_SAME | typeof OLDER_PAGE_NOT_WRITABLE;
export const ownerDecides = (code: string | undefined): code is OwnerDecides => code === MAYBE_SAME || code === OLDER_PAGE_NOT_WRITABLE;

/** The older page takes no writes from gbrain: its source's files have no owner here, or it mirrors another brain. */
export const refusesWrites = (error: unknown): boolean => error instanceof OperationError && (error.detail === 'unbound_source' || error.detail === 'read_only_mirror');

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** In a text only a link to a chat or a labelled id counts: other ids there name other things. */
const ID_IN_TEXT = `(?:/c/|/chat/|(?:conversation|chat)[ _-]?(?:id|uuid)[^0-9a-z]{1,8})(${ID})`;
const SCAN_PAGES = 5_000;
const LIVE_PAGE = `p.deleted_at IS NULL AND p.page_kind = 'markdown' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived)`;

export interface PageRef { slug: string; source_id: string }
interface FoundPage extends PageRef { id: number; title: string; head: string; updatedAt: string; revision: string; segmented: boolean; private: boolean; own: string | null }

/** Every chat id the brain's pages carry. Built once for a run. */
export interface KnownConversations { named: Map<string, number[]>; linked: Map<string, number[]>; /** Chat ids per page. */ ids: Map<number, Set<string>> }

const uuidOf = (id: string): string | null => new RegExp(ID, 'i').exec(id)?.[0].toLowerCase() ?? null;

/** `since`: a page that only links to a chat was written after the chat began, so older pages need no reading. */
export async function readKnownConversations(engine: BrainEngine, since?: string): Promise<KnownConversations> {
  const known: KnownConversations = { named: new Map(), linked: new Map(), ids: new Map() };
  const add = (to: Map<string, number[]>, rows: ReadonlyArray<{ id: number; cid: string }>) => {
    for (const row of rows) {
      const id = Number(row.id), held = to.get(row.cid);
      if (!held) to.set(row.cid, [id]);
      else if (!held.includes(id)) held.push(id);
      known.ids.set(id, (known.ids.get(id) ?? new Set()).add(row.cid));
    }
  };
  const [range] = await engine.executeRaw<{ low: number | null; high: number | null }>('SELECT min(id) AS low, max(id) AS high FROM pages');
  for (let from = Number(range?.low ?? 0), high = Number(range?.high ?? -1); from <= high; from += SCAN_PAGES) {
    const span = [from, from + SCAN_PAGES], recent = [...span, since ?? null];
    add(known.named, await engine.executeRaw(
      `SELECT DISTINCT p.id, lower(m[1]) AS cid FROM pages p, regexp_matches(p.slug || ' ' || COALESCE(p.frontmatter::text, ''), '(${ID})', 'gi') m
        WHERE p.id >= $1 AND p.id < $2 AND ${LIVE_PAGE}`, span));
    add(known.linked, await engine.executeRaw(
      `SELECT DISTINCT p.id, lower(m[1]) AS cid FROM pages p, regexp_matches(COALESCE(p.compiled_truth, '') || ' ' || COALESCE(p.timeline, ''), '${ID_IN_TEXT}', 'gi') m
        WHERE p.id >= $1 AND p.id < $2 AND ($3::timestamptz IS NULL OR p.updated_at >= $3::timestamptz) AND p.body_storage IS DISTINCT FROM 'segmented' AND ${LIVE_PAGE}`, recent));
    add(known.linked, await engine.executeRaw(
      `SELECT DISTINCT p.id, lower(m[1]) AS cid FROM pages p JOIN page_body_manifest b ON b.page_id = p.id AND b.staging_id IS NULL AND b.gen_to IS NULL
         JOIN page_segment_texts t ON t.source_id = b.source_id AND t.sha256 = b.sha256, regexp_matches(convert_from(t.body, 'UTF8'), '${ID_IN_TEXT}', 'gi') m
        WHERE p.id >= $1 AND p.id < $2 AND ($3::timestamptz IS NULL OR p.updated_at >= $3::timestamptz) AND p.body_storage = 'segmented' AND ${LIVE_PAGE}`, recent));
  }
  return known;
}

const PAGE_COLUMNS = `p.id, p.slug, p.source_id, COALESCE(p.title, '') AS title, p.updated_at, p.knowledge_revision::text AS revision, p.body_storage = 'segmented' AS segmented,
  COALESCE(p.frontmatter::text, '') || ' ' || left(COALESCE(p.compiled_truth, ''), 4000) AS head,
  COALESCE(p.frontmatter->>'visibility' = 'private', false) AS private,
  CASE WHEN p.frontmatter ? 'transcript_import' THEN p.frontmatter->>'id' END AS own`;

async function pagesWhere(engine: BrainEngine, where: string, params: unknown[]): Promise<FoundPage[]> {
  const rows = await engine.executeRaw<Omit<FoundPage, 'updatedAt'> & { updated_at: string | Date }>(`SELECT ${PAGE_COLUMNS} FROM pages p WHERE ${LIVE_PAGE} AND ${where} ORDER BY p.source_id, p.slug`, params);
  return rows.map(({ updated_at, ...row }) => ({ ...row, id: Number(row.id), segmented: row.segmented === true, updatedAt: new Date(updated_at).toISOString() }));
}

const pagesById = (engine: BrainEngine, ids: readonly number[]) => ids.length ? pagesWhere(engine, 'p.id = ANY($1::bigint[])', [[...new Set(ids)]]) : Promise.resolve([]);

/** The importer wrote this page for this chat. */
const isOwn = (page: FoundPage, harness: TranscriptFormat, sessionId: string) => page.own?.startsWith(transcriptPartId({ harness, sessionId }, 1).slice(0, -1)) === true;

/** The times a page states, to the second. */
function statesTime(head: string, iso: string): boolean {
  const wanted = Math.floor(Date.parse(iso) / 1000);
  if (!Number.isFinite(wanted)) return false;
  if (new RegExp(`(?<!\\d)${wanted}(?!\\d)`).test(head)) return true;
  return [...head.matchAll(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g)].some(([stated]) =>
    Math.floor(Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(stated) ? stated : `${stated}Z`) / 1000) === wanted);
}

const day = (iso: string, shift = 0) => new Date(Date.parse(iso) + shift * 86_400_000).toISOString().slice(0, 10);
const validTime = (iso: string | undefined): iso is string => !!iso && Number.isFinite(Date.parse(iso));
/** The page's name or header gives the day the chat began; `near` allows the day of another time zone. */
const statesDay = (page: FoundPage, start: string, near = false) => (near ? [-1, 0, 1] : [0]).some(shift => `${page.slug} ${page.head}`.includes(day(start, shift)));
const sameTitle = (page: FoundPage, title: string | undefined) => !!title?.trim() && page.title.trim().toLowerCase() === title.trim().toLowerCase();

export type PreviewState = 'new' | 'already_there' | 'to_check' | 'continued' | 'unsure';
export interface PreviewedConversation { state: PreviewState; page?: PageRef }
export interface ListedConversation { id: string; title?: string; updatedAt: string; createdAt?: string }

/** What is known of listed chats before any of them is fetched. `already_there` needs no fetch; `to_check` is there, and only its text can tell whether all of it is. */
export async function previewConversations(engine: BrainEngine, known: KnownConversations, harness: TranscriptFormat, sourceId: string, listed: readonly ListedConversation[]): Promise<Map<string, PreviewedConversation>> {
  const hits = new Map(listed.map(c => { const id = uuidOf(c.id); return [c.id, { named: id ? known.named.get(id) ?? [] : [], linked: id ? known.linked.get(id) ?? [] : [] }]; }));
  const pages = new Map((await pagesById(engine, [...hits.values()].flatMap(h => [...h.named, ...h.linked]))).map(p => [p.id, p]));
  const titles = [...new Set(listed.map(c => c.title?.trim().toLowerCase()).filter((t): t is string => !!t))];
  const titled = titles.length ? await pagesWhere(engine, 'lower(btrim(p.title)) = ANY($1::text[])', [titles]) : [];
  return new Map(listed.map((c): [string, PreviewedConversation] => {
    const hit = hits.get(c.id)!, at = (ids: number[]) => ids.flatMap(id => pages.get(id) ?? []);
    const named = at(hit.named);
    const own = named.find(p => p.source_id === sourceId && isOwn(p, harness, c.id));
    if (own) return [c.id, { state: 'continued', page: own }];
    // A page with links to several chats is a list of them.
    const page = named[0] ?? at(hit.linked).find(p => sameTitle(p, c.title) || known.ids.get(p.id)!.size === 1 && validTime(c.createdAt) && statesDay(p, c.createdAt, true));
    if (page) {
      const candidates = named.length ? named : [page];
      if (candidates.some(p => statesTime(p.head, c.updatedAt))) return [c.id, { state: 'already_there', page }];
      return [c.id, { state: candidates.every(p => c.updatedAt > p.updatedAt) ? 'continued' : 'to_check', page }];
    }
    const alike = validTime(c.createdAt) ? titled.find(p => !p.own && !carriesOther(known, p, c.id) && sameTitle(p, c.title) && statesDay(p, c.createdAt!)) : undefined;
    return [c.id, alike ? { state: 'unsure', page: alike } : { state: 'new' }];
  }));
}

function carriesOther(known: KnownConversations, page: FoundPage, id: string): boolean {
  const ids = known.ids.get(page.id);
  return !!ids?.size && !ids.has(uuidOf(id) ?? '');
}

async function pageText(engine: BrainEngine, page: FoundPage): Promise<string> {
  if (!page.segmented) { const { truth, timeline } = await inlineRegions(engine, page.id); return `${truth}\n${timeline}`; }
  const parts: string[] = [];
  for await (const lines of bodyLines(engine, { id: page.id, slug: page.slug, source_id: page.source_id })) parts.push(lines.join('\n'));
  return parts.join('\n');
}

export type KnownConversation =
  | { state: 'same'; page: PageRef }
  | { state: 'continued'; page: PageRef; private: boolean; revision: string; from: number }
  | { state: typeof MAYBE_SAME; page: PageRef };

interface Compared { held: boolean[]; page: FoundPage | null }

async function compare(engine: BrainEngine, pages: readonly FoundPage[], messages: readonly ComparableMessage[]): Promise<Compared> {
  const held = messages.map(() => false);
  let page: FoundPage | null = null, last = -1;
  for (const candidate of pages) {
    const own = heldMessages(pageWords(await pageText(engine, candidate)), messages);
    // One message alone can be a quote, unless there is only one.
    if (own.filter(Boolean).length < Math.min(2, messages.length)) continue;
    own.forEach((h, i) => { if (h) held[i] = true; });
    if (own.lastIndexOf(true) > last) { last = own.lastIndexOf(true); page = candidate; }
  }
  return { held, page };
}

/** The page holds the chat up to some message: at least half of what came before it is there. */
function holdsChat({ held, page }: Compared): boolean {
  const upTo = held.lastIndexOf(true) + 1;
  return !!page && held.filter(Boolean).length * 2 >= upTo;
}

/** The other parts of a page some program split: the same name with something behind it. */
async function withParts(engine: BrainEngine, pages: readonly FoundPage[]): Promise<FoundPage[]> {
  const found = new Map(pages.map(p => [p.id, p]));
  for (const p of pages) {
    for (const part of await pagesWhere(engine, "p.source_id = $1 AND left(p.slug, char_length($2) + 1) IN ($2 || '-', $2 || '_')", [p.source_id, p.slug])) found.set(part.id, part);
  }
  return [...found.values()];
}

const snippet = (text: string) => text.split(/[\n*_`\[\]<>#|\\]/).map(s => s.trim()).reduce((a, b) => (b.length > a.length ? b : a), '').slice(0, 60);

/** The chat's page from another program, with the first message it lacks; null when the brain has none. */
export async function findConversation(engine: BrainEngine, known: KnownConversations, session: ParsedSession, redacted: RedactedSession): Promise<KnownConversation | null> {
  const sent = session.messages, saved = redacted.session.messages;
  const messages: ComparableMessage[] = saved.map((m, i) => ({ role: m.role, texts: saved.length === sent.length ? [m.text, sent[i]!.text] : [m.text] }));
  if (!messages.length) return null;
  const answer = ({ held, page }: Compared, sure: boolean, fallback: PageRef): KnownConversation => {
    const ref = (p: PageRef) => ({ slug: p.slug, source_id: p.source_id });
    if (!sure || !page) return { state: MAYBE_SAME, page: ref(page ?? fallback) };
    const from = held.lastIndexOf(true) + 1;
    return from < messages.length ? { state: 'continued', page: ref(page), private: page.private, revision: page.revision, from } : { state: 'same', page: ref(page) };
  };

  const id = uuidOf(session.meta.sessionId);
  const named = await pagesById(engine, id ? known.named.get(id) ?? [] : []);
  if (named.length) {
    const compared = await compare(engine, await withParts(engine, named), messages);
    return answer(compared, holdsChat(compared), named[0]!);
  }
  for (const page of await pagesById(engine, id ? known.linked.get(id) ?? [] : [])) {
    const compared = await compare(engine, await withParts(engine, [page]), messages);
    if (holdsChat(compared) && holdsBeginning(messages, compared.held)) return answer(compared, true, page);
  }

  const start = session.meta.startedAt || sent.find(m => m.timestamp)?.timestamp;
  if (!validTime(start)) return null;
  const title = session.meta.title, question = snippet(sent.find(m => m.role === 'user')?.text ?? '');
  const alike = await pagesWhere(engine, `(lower(btrim(p.title)) = lower(btrim($1)) OR (strpos(p.slug, $2) > 0 AND char_length($3) >= 20 AND strpos(lower(left(p.compiled_truth, 20000)), lower($3)) > 0))
    AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'transcript_import')`, [title?.trim() || ' ', day(start), question]);
  let maybe: KnownConversation | null = null;
  for (const page of alike) {
    const compared = await compare(engine, await withParts(engine, [page]), messages);
    const words = holdsChat(compared) && holdsBeginning(messages, compared.held), titled = sameTitle(page, title), other = carriesOther(known, page, session.meta.sessionId);
    if (words && titled && !other && statesDay(page, start, true)) return answer(compared, true, page);
    if (words ? titled || statesDay(page, start) : titled && !other && statesDay(page, start)) maybe ??= answer(compared, false, page);
  }
  return maybe;
}

/** The chat is imported into a source only the owner reads, and others can read the older page: its new messages don't belong there. */
export const opensToOthers = async (engine: BrainEngine, sourceId: string, older: Extract<KnownConversation, { state: 'continued' }>): Promise<boolean> =>
  !older.private && await sourceIsOwnerOnly(engine, sourceId) && !await sourceIsOwnerOnly(engine, older.page.source_id);

/**
 * Appends the chat's messages from `from` on to its old page. `requestFor` gives one write one id across runs, so a run
 * that was cut off never adds them twice, and the page must still be the one that was compared.
 */
export async function continueConversation(engine: BrainEngine, context: OperationContext | undefined, { page, revision, from }: Extract<KnownConversation, { state: 'continued' }>, redacted: RedactedSession,
  requestFor: (ctx: OperationContext, page: PageRef, revision: string, text: string) => Promise<string>): Promise<void> {
  const ctx: OperationContext = context ? { ...context, sourceId: page.source_id } : backgroundContext(engine, page.source_id);
  for (let next = from, expected = revision; next < redacted.session.messages.length;) {
    const rendered = renderMessages(redacted.session, next, APPEND_TEXT_MAX_BYTES / 2);
    // The empty line ends the page's own last paragraph.
    const text = `\n${rendered.text}\n`;
    const receipt = await admitPageAppend(ctx, { slug: page.slug, source_id: page.source_id, region: 'truth', text, expected_revision: expected,
      request_id: await requestFor(ctx, page, expected, text) });
    if (receipt.state !== undefined && receipt.state !== 'committed') throw new Error(`The new messages were not added to ${page.slug}: the write ended as ${String(receipt.state)}.`);
    next = rendered.next;
    if (next < redacted.session.messages.length) expected = (await engine.readPageSnapshot(page.slug, { sourceId: page.source_id }))?.revision ?? expected;
  }
}
