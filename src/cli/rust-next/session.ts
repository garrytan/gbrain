/** `context_pack` and `delta`, for the start of a session and for what is new since then, on the opt-in Rust engine. As on the other engines, neither has anything that is marked private: their text goes into a model's context as it is. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gbrainPath } from '../../core/config.ts';
import { checkDeltaTimestamp, DELTA_COMMIT_LAG_MS, DELTA_TIMESTAMP_RANGE } from '../../core/context/delta-cursor.ts';
import { packGapLine } from '../../core/context/pack-gaps.ts';
import {
  DELTA_FACT_FETCH_LIMIT, deltaHeaderCost, ENTITY_FACTS_HEADER, isAfter, PACK_DEFAULT_MAX_ENTITIES, packHeaderCost,
  renderCardLine, renderDelta, renderFactLine, renderPack, renderPageLine, renderThreadLine, type DeltaPage, type TurnContextFact,
} from '../../core/context/turn-context.ts';
import { startedByOpenClaw } from '../../core/context/session-speaker.ts';
import { opError } from '../../core/ops/contract.ts';
import { privateNotes } from '../../core/rust-next/search-settings.ts';
import { estimateTokens, packToBudget } from '../../core/search/token-budget.ts';
import { isValidSourceId } from '../../core/source-id.ts';
import { ambientMissNotice } from '../../core/verbs/entity-source.ts';
import { RECENT_FACTS_CAP, type EntityCard } from '../../core/verbs/entity-card.ts';
import { MAX_ANSWER_BYTES } from '../../core/search/answer-size.ts';
import { ask, rustNextConfig } from './client.ts';
import { bytesOf, howManyFit } from './fit.ts';
import { cardOf, type Miss, type Whole } from './cards.ts';
import { text, type Call } from './links.ts';
import { iso, type Fact } from './recall.ts';
import { checkKnown, invalid, type Caller } from './query.ts';

/** As many of the newest facts as the other engines put into a pack. */
export const NEWEST = 10;
const NEW_MOST = DELTA_FACT_FETCH_LIMIT;
const SESSION_DAYS = 7;
const SESSION_NAME_MOST = 512;
const CURSOR_MOST = 2048;
/** Room for the cursor, the times and the headings beside what is new. */
const AROUND_BYTES = 3_000;

const lineCost = (line: string) => estimateTokens(`${line}\n`);
/** As many of the first ones as fit. */
function fitting<T>(items: T[], cost: (item: T) => number, room: number): { items: T[]; used: number } {
  if (room <= 0) return { items: [], used: 0 };
  const { items: kept, meta } = packToBudget(items, cost, room);
  return { items: kept, used: meta.used };
}

function budgetOf(c: Call): number | null {
  const { budget_tokens: budget } = c.params;
  if (budget !== undefined && (typeof budget !== 'number' || !Number.isFinite(budget))) throw invalid('budget_tokens must be a number.', 'Correct budget_tokens.');
  return typeof budget === 'number' && budget > 0 ? Math.floor(budget) : null;
}
function sessionOf(c: Call): string | null {
  const { session_id: id } = c.params;
  if (id !== undefined && (typeof id !== 'string' || id.length > SESSION_NAME_MOST)) throw invalid(`session_id must be text of at most ${SESSION_NAME_MOST} characters.`, 'Correct session_id.');
  return typeof id === 'string' && id.trim() ? id : null;
}
function namesOf(op: string, given: unknown): string[] {
  let list = given ?? [];
  if (typeof list === 'string') {
    try { list = list.trim().startsWith('[') ? JSON.parse(list) : list.split(','); } catch { list = (list as string).split(','); }
  }
  if (!Array.isArray(list) || !list.every(n => typeof n === 'string')) throw invalid(`${op}: entities must be an array of strings or a comma-separated string.`, 'Pass entities as ["people/alice-example", "companies/acme-example"], or as "people/alice-example, companies/acme-example".');
  return [...new Set(list.map(n => n.trim()).filter(Boolean))];
}
/**
 * The same caller, as a brief is for: the brain's owner gets his private notes, unless he said no, in this call or with `context.private_notes`, or
 * OpenClaw runs the command, where other people read along. Everybody else gets nothing that is marked private. Whether a member is the owner, the engine knows.
 */
function openTo(c: Call): Caller {
  if (c.params.include_private !== undefined && typeof c.params.include_private !== 'boolean') throw invalid('include_private must be true or false.', 'Correct include_private.');
  const [asked, isLocal] = [c.params.include_private, c.ctx.remote === false];
  if (isLocal && asked === true) return c.caller;
  const isWanted = asked !== false && !(isLocal && startedByOpenClaw(process.env)) && privateNotes(c.config);
  return { ...c.caller, open: true, ...(isWanted ? { but_the_owner: true } : {}) };
}

/** A fact as `renderFactLine` takes it. Its id is text here. */
export const forText = (f: Fact) => ({ ...f, id: f.fact_id, origin: 'unrecorded', attributed_to: f.said?.attributed_to ?? null }) as unknown as TurnContextFact;
const factOf = (f: Fact) => ({
  fact: f.fact, kind: f.kind, entity_slug: f.entity_slug, source_id: f.source_id, valid_from: iso(f.valid_from), context: f.said?.context ?? null, confidence: f.confidence,
  fact_id: f.fact_id, provenance: f.said?.source ?? null, trust_tier: f.trust_tier, origin: 'unrecorded',
});

interface Ref { name: string; source?: string }
function refsOf(given: unknown): Ref[] {
  if (given === undefined) return [];
  const all = given as Array<{ slug?: unknown; source_id?: unknown }>;
  const isOne = (r: typeof all[number]) => r && typeof r === 'object' && typeof r.slug === 'string' && r.slug.trim() && isValidSourceId(r.source_id as string);
  if (!Array.isArray(given) || given.length > PACK_DEFAULT_MAX_ENTITIES || !all.every(isOne)) {
    throw invalid(`context_pack: entity_refs must be 1 to ${PACK_DEFAULT_MAX_ENTITIES} objects with source_id and slug.`, 'Pass entity_refs: [{"source_id": "wiki", "slug": "people/alice-example"}], as a card returned them.');
  }
  return all.map(r => ({ name: (r.slug as string).trim(), source: r.source_id as string }));
}

/** The cards of these names, in their order and each once. A name of a source is looked for only there. */
async function cardsOf(c: Call, caller: Caller, asked: Ref[], first?: string): Promise<{ rows: Array<Whole | Miss>; cards: Array<{ card: EntityCard; facts: Fact[] }> }> {
  const rows: Array<Whole | Miss> = [];
  for (const source of new Set(asked.map(r => r.source))) {
    const names = asked.filter(r => r.source === source).map(r => r.name);
    const as = source === undefined ? caller : { ...caller, only: [source] };
    if (source !== undefined && caller.only && !caller.only.includes(source)) throw invalid(`context_pack: entity_refs names the source ${source}, which source_id leaves out.`, 'Leave out source_id.');
    if (names.length > 0) rows.push(...(await c.tell({ cards: { names, brief: false, linked: true, facts: RECENT_FACTS_CAP, ...(source === undefined && first ? { first } : {}) } }, as)).rows as Array<Whole | Miss>);
  }
  const cards = new Map<string, { card: EntityCard; facts: Fact[] }>();
  for (const row of rows) if (row.found && !cards.has(`${row.source_id}\n${row.slug}`)) cards.set(`${row.source_id}\n${row.slug}`, { card: cardOf(c, row), facts: row.facts as unknown as Fact[] });
  return { rows, cards: [...cards.values()] };
}

export async function pack(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const caller = openTo(c);
  const budget = budgetOf(c);
  sessionOf(c);
  const since = momentOf('context_pack', p.since)?.toISOString();
  const wanted = p.prefer_source_id === undefined ? undefined : text('prefer_source_id', p.prefer_source_id);
  const all: Ref[] = [...namesOf('context_pack', p.entities).map(name => ({ name })), ...refsOf(p.entity_refs)];
  const asked = all.slice(0, PACK_DEFAULT_MAX_ENTITIES);
  const base = { protocol_version: 1, entities: asked.map(r => r.name) };
  if (asked.length === 0) {
    checkKnown(caller, await ask(rustNextConfig(c.config), { op: 'knows', caller }));
    out.answer = { ...base, cards: [], open_threads: [], facts: [], entity_facts: [], text: '', ...(budget === null ? {} : { budget_tokens: budget, budget_used: 0, dropped_count: 0 }) };
    return;
  }
  const home = wanted ?? c.home;
  const [found, newest] = await Promise.all([
    cardsOf(c, caller, asked, home),
    ask(rustNextConfig(c.config), { op: 'recall', caller, ask: { limit: NEWEST } }).then(reply => (reply.recalled as { facts: Fact[] }).facts),
  ]);
  const missed = found.rows.filter(r => !r.found);
  const own = wanted ?? c.pinned;
  if (p.source_id === undefined && own !== undefined) {
    const elsewhere = found.rows.filter(r => !r.found || r.source_id !== own && !asked.some(a => a.source === (r as Whole).source_id && a.name === r.name)).map(r => ({ name: r.name, ...(r.found ? { foundIn: r.source_id } : {}) }));
    const notice = ambientMissNotice('context_pack', { sources: [own], home: own, ambient: { sourceId: own, via: 'GBRAIN_SOURCE, .gbrain-source or prefer_source_id' } }, elsewhere);
    if (notice) ctx.emitNotice?.(notice);
  }
  if (missed.length > 0) {
    const like = missed.map(m => `"${m.name}"${m.others.length ? ` (most alike: ${m.others.slice(0, 3).map(o => o.slug).join(', ')})` : ''}`);
    ctx.emitNotice?.({ code: 'entity_not_found', kind: 'info', why: `No page that this pack may show is called ${like.join(', ')}. Ask \`query\` for a topic.` });
  }

  const threadsOf = (card: EntityCard) => card.open_threads.filter(t => !since || t.date !== null && isAfter(t.date, since));
  const isUntrusted = ctx.remote !== false;
  // With the first cards and all that belongs to them, or as much of it as the budget has room for.
  const packed = (count: number) => {
    let cards = found.cards.slice(0, count);
    const ofCards = () => cards.flatMap(({ card, facts }) => facts.map(f => ({ f, card })));
    let entityFacts = ofCards();
    let facts = newest;
    let gap = packGapLine({ facts: false, cards: all.length - asked.length, names: all.length, mentions: false });
    let dropped = 0;
    if (budget !== null) {
      let room = budget - packHeaderCost();
      const gapCost = gap ? lineCost('') + lineCost(gap) : 0;
      if (gapCost > room) gap = ''; else room -= gapCost;
      const some = fitting(cards, ({ card }) => lineCost(renderCardLine(card, home, isUntrusted)) + threadsOf(card).reduce((n, t) => n + lineCost(renderThreadLine(t)), 0), room);
      const before = cards.length + entityFacts.length + facts.length;
      cards = some.items;
      entityFacts = ofCards();
      room -= some.used + (entityFacts.length ? lineCost('') + lineCost(ENTITY_FACTS_HEADER) : 0);
      const theirs = fitting(entityFacts, e => lineCost(renderFactLine(forText(e.f))), room);
      entityFacts = theirs.items;
      const shown = new Set(entityFacts.map(e => e.f.fact_id));
      facts = fitting(facts, f => (shown.has(f.fact_id) ? 0 : lineCost(renderFactLine(forText(f)))), room - theirs.used).items;
      dropped = before - cards.length - entityFacts.length - facts.length;
    }
    const threads = cards.flatMap(({ card }) => threadsOf(card));
    const rendered = renderPack(cards.map(x => x.card), threads, facts.map(forText), undefined, home, entityFacts.map(e => forText(e.f)), isUntrusted, gap);
    return {
      ...base,
      cards: cards.map(({ card: { entity, page_status, summary, open_threads, edges, backlink_count, relationship_note, trust_tier, origin, referenced_by_count } }) => ({
        slug: entity.slug, source_id: entity.source_id, title: entity.title, type: entity.type, ...(page_status ? { page_status } : {}), summary, open_threads, edges, backlink_count,
        ...(relationship_note ? { relationship_note } : {}), trust_tier, origin, referenced_by_count,
      })),
      open_threads: threads,
      facts: facts.map(factOf),
      entity_facts: entityFacts.map(({ f, card }) => ({ ...factOf(f), source_id: card.entity.source_id, slug: card.entity.slug, attributed_to: f.said?.attributed_to ?? null })),
      text: rendered,
      ...(budget === null ? {} : { budget_tokens: budget, budget_used: estimateTokens(rendered), dropped_count: dropped }),
    };
  };
  let count = found.cards.length;
  out.answer = packed(count);
  // An answer that no client shows is made again with fewer cards.
  while (isUntrusted && count > 1 && bytesOf(out.answer) > MAX_ANSWER_BYTES) out.answer = packed(--count);
  if (count < found.cards.length) {
    const left = found.cards.slice(count).map(({ card: { entity: { source_id, slug } } }) => ({ source_id, slug }));
    const { entities: _, entity_refs: _refs, ...rest } = p;
    const why = `The first ${count} of ${found.cards.length} cards are here. The others did not fit in one answer: ${left.map(ref => ref.slug).join(', ')}.`;
    ctx.emitNotice?.({ code: 'listing_truncated', kind: 'info', why, fix: { mcp: { tool: 'context_pack', arguments: { ...rest, entity_refs: left } }, consent: [], actor: 'agent', requires_exclusive: false, why } });
  }
}

function momentOf(op: string, given: unknown): Date | undefined {
  if (given === undefined || given === '') return undefined;
  const checked = typeof given === 'string' ? checkDeltaTimestamp(given) : { ok: false as const, why: 'unparseable' as const };
  if (!checked.ok) {
    const shown = String(given).slice(0, 60);
    throw invalid(checked.why === 'range' ? `${op}: since is outside the accepted range ${DELTA_TIMESTAMP_RANGE}: "${shown}"` : `${op}: since is not a valid ISO 8601 time: "${shown}"`, 'Pass a time such as 2026-08-11T00:00:00Z.');
  }
  return new Date(checked.value);
}

/** Where a caller is in what is new: what comes after this page, and after this fact. Pages have microseconds since 1970, facts seconds. */
interface Place { pages: { at: number; slug?: string; source?: string }; facts: [number, string | null] }

const encode = ({ pages: { at, slug, source }, facts }: Place) => Buffer.from(JSON.stringify({ v: 2, p: [at, slug ?? null, source ?? null], f: facts })).toString('base64url');
function decode(raw: string): Place | null {
  let body: { v?: unknown; p?: unknown; f?: unknown } | null = null;
  try { body = raw.length <= CURSOR_MOST ? JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) : null; } catch { return null; }
  const { v, p, f } = body ?? {};
  if (v !== 2 || !Array.isArray(p) || !Array.isArray(f) || p.length !== 3 || f.length !== 2) return null;
  const isName = (x: unknown) => x === null || typeof x === 'string';
  if (!Number.isSafeInteger(p[0]) || !Number.isSafeInteger(f[0]) || ![p[1], p[2], f[1]].every(isName) || (p[1] === null) !== (p[2] === null)) return null;
  return { pages: { at: p[0], ...(p[1] === null ? {} : { slug: p[1], source: p[2] }) }, facts: [f[0], f[1]] };
}
/** All that came after this second. */
const after = (second: number): Place => ({ pages: { at: second * 1_000_000 }, facts: [second, null] });
const isoOf = (second: number) => new Date(second * 1000).toISOString();
const secondOf = (time: string) => Math.floor(Date.parse(iso(time)!) / 1000);
function microsOf(time: string): number {
  const part = /\.(\d+)/.exec(time)?.[1] ?? '';
  return secondOf(time) * 1_000_000 + Number(part.slice(0, 6).padEnd(6, '0'));
}

/** Where a session was is in a small file of its own, beside the brain and not in it: reading isn't a change to what the brain knows. */
function sessionFile(c: Call, caller: Caller, session: string): string {
  // With what is private it is a session of its own: its cursor can name a private page. Two keys that call theirs the same don't take each other's news.
  const name = createHash('sha256').update(JSON.stringify([rustNextConfig(c.config).dir, caller, session, c.keyed ?? null])).digest('hex');
  return join(gbrainPath('delta-sessions'), `${name}.json`);
}
async function placeOf(file: string): Promise<Place | null> {
  let said: string;
  try { said = await readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    said = '';
  }
  const place = decode(said.trim());
  // To start at now instead would leave out what came since without a word.
  if (!place) throw opError('unavailable', 'delta: where this session was can\'t be read, so nothing was delivered and nothing has moved.', 'Pass since with the time of the last answer that you have, and another session_id from then on.', { detail: file });
  return place;
}
async function keep(file: string, place: Place, isNew: boolean): Promise<boolean> {
  try {
    const dir = join(file, '..');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (isNew) {
      const old = Date.now() - SESSION_DAYS * 86_400_000;
      for (const name of await readdir(dir)) {
        const one = join(dir, name);
        if ((await stat(one).catch(() => null))?.mtimeMs! < old) await rm(one, { force: true });
      }
    }
    const next = `${file}.${randomUUID()}`;
    await writeFile(next, encode(place), { mode: 0o600 });
    await rename(next, file);
    return true;
  } catch { return false; } // silent-read-ok: the answer says delta_session_not_kept
}

export async function delta(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const caller = openTo(c);
  const budget = budgetOf(c);
  const session = sessionOf(c);
  const names = namesOf('delta', p.entities);
  const since = momentOf('delta', p.since);
  const given = p.cursor === undefined || p.cursor === '' ? null : decode(text('cursor', p.cursor).trim());
  if (p.cursor && !given) throw invalid('delta: cursor is no cursor of this engine.', 'Pass next_cursor.cursor of the last answer unchanged. After a move from another engine, pass since once.');
  const file = session === null ? null : sessionFile(c, caller, session);
  // A fact has only the second that it was saved in.
  const at = since && since.getTime() / 1000;
  const start = given ?? (at === undefined ? file && await placeOf(file) : after(Number.isInteger(at) ? at : Math.floor(at) - 1));
  // What was saved a moment ago may not be there yet.
  const horizon = Math.floor((Date.now() - DELTA_COMMIT_LAG_MS) / 1000);
  const nextCall = (more: object) => ({ tool: 'delta', arguments: { ...Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'since' && k !== 'cursor')), ...more } });
  const persist = async (place: Place, isNew: boolean) => {
    if (!file || await keep(file, place, isNew)) return {};
    const why = 'Where this session is could not be kept on this machine. Pass next_cursor.cursor as cursor with the next call, or this answer comes again.';
    ctx.emitNotice?.({ code: 'delta_session_not_kept', kind: 'degraded', why, fix: { mcp: nextCall({ cursor: encode(place) }), consent: [], actor: 'agent', requires_exclusive: false, why } });
    return { cursor_persisted: false };
  };
  const spent = (used: number, dropped: number) => (budget === null ? {} : { budget_tokens: budget, budget_used: used, dropped_count: dropped });
  if (!start) {
    if (!file) throw invalid('delta requires since, a cursor, or a session_id.', 'Pass since: "2026-08-11T00:00:00Z", or a session_id such as "agent-main": the first call says where it starts, and later calls return only what came after.');
    checkKnown(caller, await ask(rustNextConfig(c.config), { op: 'knows', caller }));
    const first = after(horizon);
    const kept = await persist(first, true);
    ctx.emitNotice?.({ code: 'empty_retrieval', kind: 'info', why: `This session starts now (${isoOf(horizon)}), and later calls return what came after that. For what came before, pass since without session_id.` });
    out.answer = { protocol_version: 1, since: isoOf(horizon), pages: [], facts: [], threads: [], text: '', has_more: false, next_cursor: { since: isoOf(horizon), slug: '', cursor: encode(first) }, ...kept, ...spent(0, 0) };
    return;
  }

  const asked = names.slice(0, PACK_DEFAULT_MAX_ENTITIES).map(name => ({ name }));
  const from = Math.floor(start.pages.at / 1_000_000);
  const told = await c.tell({ news: { pages: start.pages, facts: start.facts, limit: NEW_MOST + 1 } }, caller);
  const { cards } = asked.length ? await cardsOf(c, caller, asked, c.home) : { cards: [] };
  const threads = cards.flatMap(({ card }) => card.open_threads).filter(t => t.date !== null && isAfter(t.date, isoOf(from)));
  const newPages = told.rows as Array<DeltaPage & { type: string; trust_tier: string }>;
  const newFacts = told.facts ?? [];
  let pages = newPages.slice(0, NEW_MOST).map(({ type: _, ...page }) => ({ ...page, updated_at: iso(page.updated_at)!, origin: 'unrecorded' }) as DeltaPage);
  let facts = newFacts.slice(0, NEW_MOST);
  if (budget !== null) {
    // What is open has no place of its own to go on from, so it is always there.
    const room = budget - deltaHeaderCost(isoOf(from)) - threads.reduce((n, t) => n + lineCost(renderThreadLine(t)), 0);
    const [pageCost, factCost] = [(page: DeltaPage) => lineCost(renderPageLine(page)), (f: Fact) => lineCost(renderFactLine(forText(f)))];
    const waiting = [...pages.slice(0, 1).map(pageCost), ...facts.slice(0, 1).map(factCost)];
    const some = fitting(pages, pageCost, room);
    pages = some.items;
    facts = fitting(facts, factCost, room - some.used).items;
    if (waiting.length > 0 && pages.length + facts.length === 0) {
      const needed = budget - room + Math.max(...waiting);
      const why = `budget_tokens ${budget} has no room for even one of the changes that wait. ${needed} has.`;
      ctx.emitNotice?.({ code: 'delta_incomplete', kind: 'degraded', why, fix: { mcp: nextCall({ ...(p.since ? { since: p.since } : {}), ...(p.cursor ? { cursor: p.cursor } : {}), budget_tokens: needed }), consent: [], actor: 'agent', requires_exclusive: false, why } });
    }
  }

  if (ctx.remote !== false) {
    // What no client would show waits for the next call too. The text says each one again.
    const room = MAX_ANSWER_BYTES - AROUND_BYTES - bytesOf(threads) - threads.reduce((n, t) => n + bytesOf(renderThreadLine(t)), 0);
    const cost = { page: (page: DeltaPage) => bytesOf(page) + bytesOf(renderPageLine(page)), fact: (f: Fact) => bytesOf(factOf(f)) + bytesOf(renderFactLine(forText(f))) };
    pages = pages.slice(0, howManyFit(pages, room, cost.page));
    const used = pages.reduce((n, page) => n + cost.page(page) + 1, 0);
    facts = pages.length > 0 && used + (facts[0] ? cost.fact(facts[0]) : 0) > room ? [] : facts.slice(0, howManyFit(facts, room - used, cost.fact));
  }

  // Each goes on after the last one that was delivered, and what is from just now comes once more: something may still be saved beside it.
  const next: Place = { ...start };
  const lastPage = newPages.slice(0, pages.length).findLast(page => secondOf(page.updated_at) <= horizon);
  if (lastPage) next.pages = { at: microsOf(lastPage.updated_at), slug: lastPage.slug, source: lastPage.source_id };
  const lastFact = facts.findLast(f => secondOf(f.created_at!) <= horizon);
  if (lastFact) next.facts = [secondOf(lastFact.created_at!), lastFact.fact_id];
  const [waitingPage, waitingFact] = [newPages[pages.length], newFacts[facts.length]];
  // A time alone can't say where in its second somebody is, so it stays before what he hasn't got.
  const starts = [from, start.facts[0]];
  const bounds = [
    ...(newPages.length ? [waitingPage ? secondOf(waitingPage.updated_at) - 1 : lastPage ? secondOf(lastPage.updated_at) : from] : []),
    ...(newFacts.length ? [waitingFact ? secondOf(waitingFact.created_at!) - 1 : next.facts[0]] : []),
  ];
  const legacy = Math.max(Math.min(...starts), Math.min(...(bounds.length ? bounds : starts)));
  const hasMore = waitingPage !== undefined || waitingFact !== undefined;
  const cursor = encode(next);
  if (hasMore && since && legacy <= from && pages.length + facts.length > 0) {
    const why = 'More changes share one moment than fit into an answer, and since alone can\'t go on in the middle of it. Pass next_cursor.cursor as cursor.';
    ctx.emitNotice?.({ code: 'delta_cursor_needed', kind: 'info', why, fix: { mcp: nextCall({ cursor }), consent: [], actor: 'agent', requires_exclusive: false, why } });
  }
  const rendered = renderDelta(pages, facts.map(forText), threads, isoOf(from));
  out.answer = {
    protocol_version: 1, since: isoOf(from), pages, facts: facts.map(factOf), threads, text: rendered, has_more: hasMore,
    next_cursor: { since: isoOf(legacy), slug: '', cursor }, ...await persist(next, false),
    ...spent(estimateTokens(rendered), Math.min(newPages.length, NEW_MOST) + Math.min(newFacts.length, NEW_MOST) - pages.length - facts.length),
  };
}
