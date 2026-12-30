/**
 * get_page over many pages: `slug` as a list of names, or a pattern in which `*` stands for any text (`chats/2026-*`).
 *
 * A summary over a hundred chats needs the same extract of every page. One call per page made the agent write a hundred
 * calls and read the envelope of each answer; here one call reads them all and answers with the text alone.
 *
 * Every page is read by get_page's own single-page handler, so who may read what is decided in one place. A page the
 * caller may not read answers exactly as a page that does not exist: named, it is in `not_found`; under a pattern, it is
 * neither listed nor counted. A pattern lists the pages with the filters of that same read.
 *
 * The answer holds what fits (`MAX_ANSWER_BYTES`, more on request with max_bytes). It says which pages it covers, which
 * had no match, and `next` is the call for the rest. The cursor is a position only: scope and access are resolved anew on
 * every call.
 */
import type { Page } from '../types.ts';
import { MAX_ANSWER_BYTES, bytesOf } from '../search/answer-size.ts';
import { OUTSIDE_PAGES_NOTE } from '../eligibility/saved-claims.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { keepRoomBodies, roomBodyOf } from '../access/page-items.ts';
import { bumpLastRetrievedAt } from '../last-retrieved.ts';
import { normalizeSlug } from '../utils.ts';
import { assertExplicitSourceLive, federatedSearchScope, pageNotFoundError, parseSourceIdParam } from './context.ts';
import { OperationError, type OperationContext } from './contract.ts';
import { parseBodyRequest, windowBudget } from './get-page-body.ts';
import { PART_OF_MANY, isSectionMiss, type PartOfMany } from './get-page-slice.ts';
import { invalidParam } from './op-fix.ts';
import { legacySpellings } from './slug-params.ts';

type Params = Record<string, unknown>;
type ReadPage = (ctx: OperationContext, p: Params) => Promise<unknown>;
type Fields = Record<string, unknown>;

/** Names one call takes, and pages one call lists for a pattern. */
const MAX_PAGES = 1000;
/** Pages read at once. */
const PARALLEL = 8;
/** A call answers with what it has after this long; `next` reads on. */
const TIME_MS = 8_000;
/** Bytes of page names one `no_match` or `not_found` line lists before it counts the rest. */
const NAMES_BYTES = 1_500;
/** Room in the answer for everything beside the pages. */
const AROUND_BYTES = 2 * NAMES_BYTES + 1_000;
/** What a many-page read passes on to each page. */
const PER_PAGE = ['grep', 'context', 'section', 'lines', 'min_trust', 'source_id'] as const;
/** Read options that name one page or one view of it. */
const ONE_PAGE = ['fuzzy', 'as_of', 'known_as_of', 'view', 'outline_from', 'bytes', 'around_chunk_id', 'context_lines', 'include_deleted', 'include_timeline_entries', 'include_quarantined', 'grammar_diagnostics'] as const;
/** What a reader must know about a page's text beside the text; on every page alike, said once for the answer. */
const SAID_WITH_TEXT = ['source_id', 'trust_tier', 'quoted', 'unconfirmed', 'contested', 'guest', 'content_flag', 'quarantined', 'file_held', 'fence_held', 'valid_time'] as const;
const SAID_ONCE = ['source_id', 'trust_tier', 'quoted'] as const;

interface Position {
  /** The entry of `slug` to read next. */
  i: number;
  /** Under a pattern: the last page covered, as [slug, source]. */
  after?: [string, string];
  /** Pages covered by the calls before. */
  done: number;
  /** The next page was returned in part: where it goes on, at the revision read. */
  part?: { slug: string; line?: number; cursor?: string; revision: string };
}

interface Target { slug: string; source_id?: string; entry: number; listed: boolean }
type Outcome =
  | { kind: 'text'; row: Fields; strips?: () => Promise<boolean>; outside?: boolean; pageId?: number; rest?: Position['part'] }
  | { kind: 'no_match'; pageId?: number }
  | { kind: 'missing' };

const CURSOR = 'gpm1.';
const encode = (at: Position) => CURSOR + Buffer.from(JSON.stringify(at)).toString('base64url');

function decode(ctx: OperationContext, raw: unknown): Position {
  if (raw === undefined) return { i: 0, done: 0 };
  const bad = () => invalidParam(ctx, 'get_page', 'cursor', 'get_page: this cursor is not from a read of many pages.', { example: 'gpm1.…' });
  if (typeof raw !== 'string' || !raw.startsWith(CURSOR)) throw bad();
  let at: Position;
  try { at = JSON.parse(Buffer.from(raw.slice(CURSOR.length), 'base64url').toString('utf8')) as Position; } catch { throw bad(); }
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const text = (v: unknown) => typeof v === 'string';
  if (!at || !count(at.i) || !count(at.done) || (at.after !== undefined && !(Array.isArray(at.after) && at.after.length === 2 && at.after.every(text)))
    || (at.part !== undefined && !(at.part && text(at.part.slug) && text(at.part.revision) && (count(at.part.line) || text(at.part.cursor))))) throw bad();
  return at;
}

function parseEntries(ctx: OperationContext, slug: unknown): string[] {
  const entries = (Array.isArray(slug) ? slug : [slug]) as unknown[];
  if (!entries.length || entries.length > MAX_PAGES || entries.some(e => typeof e !== 'string' || !e.trim())) {
    throw invalidParam(ctx, 'get_page', 'slug', `get_page: slug is one page, a list of 1 to ${MAX_PAGES} pages, or a pattern with *.`, { example: ['notes/2026-*'] });
  }
  return [...new Set(entries as string[])];
}

/** The patterns `entry` stands for (each spelling a page may be stored under), or null for the name of one page. */
function patterns(entry: string): string[] | null {
  if (!entry.includes('*')) return null;
  const beginning = (s: string) => s.indexOf('*') === s.length - 1 ? [`${normalizeSlug(s.slice(0, -1))}*`] : [];
  return [...new Set(legacySpellings(entry).flatMap(s => [...beginning(s), s, s.toLowerCase()]))];
}

/** Does `slug` fit `pattern`, as SQL LIKE reads it with `*` for `%`? */
function fits(slug: string, pattern: string): boolean {
  const [first, ...rest] = pattern.split('*');
  if (!slug.startsWith(first!)) return false;
  const last = rest.pop()!;
  let at = first!.length;
  for (const part of rest) {
    const found = slug.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return slug.length - last.length >= at && slug.endsWith(last);
}

/** One line of names, cut to a readable length with the count of the rest. */
function nameLine(names: string[]): string {
  let line = '';
  for (let i = 0; i < names.length; i++) {
    const next = (line ? ', ' : '') + names[i]!;
    if (line && Buffer.byteLength(line + next, 'utf8') > NAMES_BYTES) return `${line} and ${names.length - i} more`;
    line += next;
  }
  return line;
}

const notFound = (e: unknown) => e instanceof OperationError && e.code === 'page_not_found';

/** One page of the answer: its text and what must be said with it, without the envelope of a single read. */
function rowOf(r: Fields, asked: string): Fields {
  const row: Fields = { slug: r.slug, ...(r.slug === asked ? {} : { asked }), ...(r.quoted || !r.title || r.title === r.slug ? {} : { title: r.title }) };
  for (const key of SAID_WITH_TEXT) if (r[key] !== undefined && r[key] !== null) row[key] = r[key];
  const slice = (r.grep ?? r.section ?? r.window) as Fields | undefined;
  if (r.body_omitted) row.body_omitted = true;
  else row.text = slice?.text ?? '';
  return row;
}

export async function readManyPages(ctx: OperationContext, p: Params, readPage: ReadPage, readExact: ReadPage): Promise<unknown> {
  const onePage = ONE_PAGE.find(key => p[key] !== undefined && p[key] !== false) ?? (['none', 'outline'].includes(String(p.body)) ? 'body' : undefined);
  const pattern = typeof p.slug === 'string' && !String(p.cursor ?? '').startsWith(CURSOR);
  if (pattern) {
    // A name that really holds a * is that page, read as any other.
    try { return await readPage(ctx, { ...p, [PART_OF_MANY]: null }); } catch (e) { if (!notFound(e) || onePage) throw e; }
  }
  if (onePage) throw invalidParam(ctx, 'get_page', onePage, `get_page: ${onePage} reads one page. Leave it out to read many, or name one page.`, { call: 'get_page {"slug": ["notes/2026-*"], "grep": "widget"}' });
  const entries = parseEntries(ctx, p.slug);
  const at = decode(ctx, p.cursor);
  const options: Params = Object.fromEntries(PER_PAGE.filter(k => p[k] !== undefined).map(k => [k, p[k]]));
  const sliced = options.grep !== undefined || options.section !== undefined;
  // Over many pages the paragraphs around each match cost more than the matches, so they come only when asked for.
  if (options.grep !== undefined) options.context ??= 0;
  if (!sliced) options.body = 'window';
  parseBodyRequest(ctx, { ...options, slug: 'x', ...(p.max_bytes === undefined ? {} : { max_bytes: p.max_bytes }) });

  const sourceIdParam = parseSourceIdParam(p.source_id, 'get_page', { allowAll: true });
  const scope = federatedSearchScope(ctx, sourceIdParam);
  await assertExplicitSourceLive(ctx, sourceIdParam);
  const { targets, more, unmatched } = await listTargets(ctx, p, entries, at, scope);
  if (pattern && !targets.length) throw pageNotFoundError(ctx, p.slug as string, { includeDeleted: false, sourceIdParam });

  const room = await windowBudget(ctx, typeof p.max_bytes === 'number' ? p.max_bytes : undefined, MAX_ANSWER_BYTES);
  const textRoom = Math.max(1_000, room - AROUND_BYTES);
  // Reads of one page say the same things about each; one of each kind is enough for the answer.
  const said = new Set<string>();
  const pageCtx: OperationContext = { ...ctx, emitNotice: n => {
    if (said.has(n.code)) return;
    said.add(n.code);
    ctx.emitNotice?.(n);
  } };

  const read = async (t: Target, part: Position['part'] | undefined, chars: number): Promise<Outcome> => {
    const mark: PartOfMany = { room: chars, ...(part?.line === undefined ? {} : { fromLine: part.line }) };
    const params: Params = { ...options, slug: t.slug, ...(t.source_id ? { source_id: t.source_id } : {}),
      ...(sliced ? {} : { max_bytes: chars, ...(part?.cursor ? { cursor: part.cursor } : {}) }), [PART_OF_MANY]: mark };
    let r: Fields;
    try { r = await (t.listed ? readExact : readPage)(pageCtx, params) as Fields; } catch (e) {
      if (notFound(e)) return { kind: 'missing' };
      if (part && e instanceof OperationError && (e.canonical ?? e.code) === 'revision_changed') return read(t, undefined, chars);
      if (isSectionMiss(e)) return { kind: 'no_match', pageId: mark.pageId };
      if (!(e instanceof OperationError)) throw e;
      return { kind: 'text', row: { slug: t.slug, not_read: e.message } };
    }
    if (part?.line !== undefined && part.revision !== r.revision) return read(t, undefined, chars);
    const row = rowOf(r, t.slug);
    const grep = r.grep as Fields | undefined;
    if (grep && grep.returned_matches === 0) return { kind: 'no_match', pageId: mark.pageId };
    const size = bytesOf(row);
    if (size > textRoom && chars > 500 && typeof row.text === 'string' && row.text.length > 500) return read(t, part, Math.max(500, Math.floor(chars * textRoom / size * 0.9)));
    const out: Outcome = { kind: 'text', row, strips: roomBodyOf(r), outside: r.from_outside !== undefined, pageId: mark.pageId };
    const revision = String(r.revision);
    if (grep) {
      if (grep.clipped) row.cut = 'A paragraph in or beside a match is longer than the room for it and is cut.';
      if (typeof grep.next_line === 'number') out.rest = { slug: t.slug, line: grep.next_line, revision };
    } else if (r.section || options.lines) {
      const asked = options.lines as { from: number; count: number } | undefined;
      const w = r.window as { line_end?: number } | undefined;
      if (r.next && (!asked || (w?.line_end ?? 0) < asked.from + asked.count - 1)) row.rest = r.next;
    } else if (typeof r.next_cursor === 'string') out.rest = { slug: t.slug, cursor: r.next_cursor, revision };
    return out;
  };

  const pages: Fields[] = [];
  const strips: Array<(() => Promise<boolean>) | undefined> = [];
  const noMatch: string[] = [];
  const missing: string[] = [...unmatched];
  const readIds: number[] = [];
  const started = Date.now();
  let used = 0, covered = 0, gone = 0, outside = false;
  let next: Position | null = null;
  let last: Target | null = null;
  const from = (t: Target): Position => ({ i: t.entry, ...(t.listed && last?.listed && last.entry === t.entry ? { after: [last.slug, last.source_id!] } : t.listed && at.i === t.entry && at.after ? { after: at.after } : {}), done: at.done + covered });
  read: for (let i = 0; i < targets.length; i += PARALLEL) {
    if (i > 0 && Date.now() - started > TIME_MS) { next = from(targets[i]!); break; }
    const batch = targets.slice(i, i + PARALLEL);
    const outcomes = await Promise.all(batch.map((t, k) => read(t, i + k === 0 && at.part?.slug === t.slug ? at.part : undefined, textRoom)));
    for (const [k, o] of outcomes.entries()) {
      const t = batch[k]!;
      if (o.kind === 'text') {
        const size = bytesOf(o.row) + 1;
        if (pages.length && used + size > textRoom) { next = from(t); break read; }
        used += size;
        pages.push(o.row);
        outside ||= o.outside === true;
        strips.push(o.strips);
      } else if (o.kind === 'no_match') noMatch.push(t.slug);
      else if (t.listed) gone++;
      else missing.push(t.slug);
      if (o.kind !== 'missing' && o.pageId !== undefined) readIds.push(o.pageId);
      if (o.kind === 'text' && o.rest) { next = { ...from(t), part: o.rest }; o.row.cut ??= 'This page goes on in `next`.'; break read; }
      if (o.kind !== 'missing' || !t.listed) covered++;
      last = t;
    }
  }
  if (!next && more) next = { i: more.entry, ...(more.after ? { after: more.after } : {}), done: at.done + covered };
  bumpLastRetrievedAt(ctx.engine, readIds);

  const once: Fields = {};
  for (const key of SAID_ONCE) {
    const values = new Set(pages.map(row => JSON.stringify(row[key])));
    if (pages.length < 2 || values.size !== 1 || pages[0]![key] === undefined) continue;
    once[key] = pages[0]![key];
    for (const row of pages) delete row[key];
  }
  const total = at.done + targets.length - gone;
  const upTo = Math.min(total, at.done + covered + (next?.part ? 1 : 0));
  const byName = targets.some(t => t.listed);
  const result = {
    covered: !total ? 'No page.' : `Pages ${Math.min(at.done + 1, upTo)}-${upTo} of ${more ? `more than ${total}` : total}, ${byName ? 'in order of name' : 'in the order asked'}.`,
    ...(next ? { next: nextCall(p, entries, next) } : {}),
    ...(noMatch.length ? { no_match: nameLine(noMatch) } : {}),
    ...(missing.length ? { not_found: nameLine(missing) } : {}),
    ...(p.include_content === true || p.content_only === true ? { note: 'To change a page, read it alone with include_content: this answer has no page whole.' } : {}),
    ...once,
    ...(outside ? { from_outside: OUTSIDE_PAGES_NOTE } : {}),
    pages,
  };
  return keepRoomBodies(result, strips);
}

/** The call for the rest, whole; a long list of names is not repeated back. */
function nextCall(p: Params, entries: string[], at: Position): Fields {
  const { cursor: _old, include_content: _whole, content_only: _fields, ...same } = p;
  const cursor = encode(at);
  return bytesOf(entries) <= 500 ? { tool: 'get_page', arguments: { ...same, cursor } } : { tool: 'get_page', same_call_with: { cursor } };
}

type Scope = ReturnType<typeof federatedSearchScope>;

/** The pages this call may read, in order, and where the listing stopped when a pattern has more than a call lists. */
async function listTargets(ctx: OperationContext, p: Params, entries: string[], at: Position, scope: Scope): Promise<{ targets: Target[]; unmatched: string[]; more?: { entry: number; after?: [string, string] } }> {
  const targets: Target[] = [];
  const unmatched: string[] = [];
  const filters = { excludePrivate: await resolveExcludePrivatePages(ctx.engine, ctx.remote), minTrust: (await resolveReadEligibility(ctx, { minTrust: p.min_trust })).floor };
  const asked = entries.map(patterns);
  const list = (slugPatterns: string[], after?: [string, string]): Promise<Page[]> => scope.sourceIds?.length === 0 ? Promise.resolve([]) : ctx.engine.listPages({
    slugPatterns, sort: 'slug', listColumnsOnly: true, limit: MAX_PAGES + 1,
    ...(after ? { slugAfter: after[0], slugAfterSource: after[1] } : {}), ...filters, ...scope,
  });
  // A page named after a pattern that lists it is read once.
  const named = entries.filter((e, i) => !asked[i] && asked.slice(0, i).some(ps => ps?.some(pattern => fits(normalizeSlug(e), pattern))));
  const listed = new Set(named.length ? (await list(named.map(e => normalizeSlug(e)))).map(row => row.slug) : []);
  for (let entry = at.i; entry < entries.length; entry++) {
    const slugPatterns = asked[entry];
    if (!slugPatterns) {
      if (named.includes(entries[entry]!) && listed.has(normalizeSlug(entries[entry]!))) continue;
      targets.push({ slug: entries[entry]!, entry, listed: false });
      continue;
    }
    if (targets.length >= MAX_PAGES) return { targets, unmatched, more: { entry } };
    const after = entry === at.i ? at.after : undefined;
    const rows = await list(slugPatterns, after);
    if (!rows.length && !after) unmatched.push(entries[entry]!);
    // A page named before the pattern is not read again, unless several sources hold the name: the read of the name gave one of them.
    const copies = new Map<string, number>();
    for (const row of rows) copies.set(row.slug, (copies.get(row.slug) ?? 0) + 1);
    const earlier = (slug: string) => entries.slice(0, entry).some((e, k) => asked[k]?.some(pattern => fits(slug, pattern)) ?? (normalizeSlug(e) === slug && copies.get(slug) === 1));
    for (const row of rows.slice(0, MAX_PAGES)) if (!earlier(row.slug)) targets.push({ slug: row.slug, source_id: row.source_id, entry, listed: true });
    if (rows.length > MAX_PAGES) {
      const end = rows[MAX_PAGES - 1]!;
      return { targets, unmatched, more: { entry, after: [end.slug, end.source_id] } };
    }
  }
  return { targets, unmatched };
}
