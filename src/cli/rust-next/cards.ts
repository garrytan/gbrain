/** `entity`, `entity_timeline` and `get_recent_salience` on the opt-in Rust engine, with the names, arguments and answers that they have on the others. */
import { clampSearchLimit } from '../../core/engine.ts';
import { includeFullMeta, leanEntityCard } from '../../core/lean-meta.ts';
import { renderNote, type NoteEdge } from '../../core/link-relationship-notes.ts';
import { parseLinkListing, reportLinkPage } from '../../core/ops/link-paging.ts';
import { alsoPrefixes } from '../../core/ops/slug-params.ts';
import { ENTITY_NAMES_MAX } from '../../core/verbs/entity-names.ts';
import { ambientMissNotice } from '../../core/verbs/entity-source.ts';
import { RECENT_FACTS_CAP, type EntityCard, type ReferenceGroupView } from '../../core/verbs/entity-card.ts';
import type { OperationContext } from '../../core/ops/contract.ts';
import type { ReferenceRow } from '../../core/mentions/referrers.ts';
import type { Link } from '../../core/types.ts';
import { MAX_ANSWER_BYTES } from '../../core/search/answer-size.ts';
import { howManyFit } from './fit.ts';
import { isPlace, text, type Call } from './links.ts';
import { iso } from './recall.ts';
import { invalid } from './query.ts';

/** From this share of a name on, a page that is called nearly so is likely the one that was meant. */
const LIKELY = 0.6;
const REFERRERS = 50;
const EVENTS = 50;
const EVENTS_MOST = 200;
const QUOTE_CHARS = 300;
/** Room for who it is, beside the events. */
const AROUND_BYTES = 1_500;

/** Nothing here looks for pages that name one without a link. */
export const NO_MENTIONS = { state: 'disabled' as const, pending_pages: 0, last_pass_at: null, degraded: true as const };

/** A page that links to another, as `get_backlinks` with `group: "page"` lists it. */
export function referrer(row: unknown): Omit<ReferenceRow, 'date'> & { date: string | null } {
  const { date, ...rest } = row as { date: string | null };
  return { ...rest, date: iso(date)?.replace(/\.(\d{3})Z$/, '.$1000Z') ?? null, origin: 'unrecorded' } as ReturnType<typeof referrer>;
}

interface Other { slug: string; title: string; source_id: string; share: number | null }
interface Who { name: string; found: true; slug: string; source_id: string; title: string; type: string | null; aka: string[]; trust_tier: EntityCard['trust_tier']; others: Other[] }
export interface Brief extends Who { lead: string; referenced_by_count: number }
export interface Whole extends Who {
  summary: string; updated_at: string | null; page_status?: string; last_timeline_date: string | null; active_fact_count: number; backlink_count: number;
  open_threads: EntityCard['open_threads']; edges: EntityCard['edges']; ties: NoteEdge[];
  facts: Array<{ fact_id: string; fact: string; kind: string; valid_from: string | null; entity_slug: string | null }>;
  referenced_by_count: number; referenced_by: Array<{ type: string; total: number; rows: unknown[]; after: string[] | null }>;
}
export type Miss = { name: string; found: false; others: Other[] };

function groupOf(c: Call, page: Whole, g: Whole['referenced_by'][number]): ReferenceGroupView {
  const rows = g.rows.map(r => { const { source_id: _, ...row } = referrer(r); return row; });
  if (!g.after) return { canonical_type: g.type, total: g.total, rows };
  const args = { slug: page.slug, source_id: page.source_id, type: g.type, group: 'page', limit: REFERRERS };
  const listing = parseLinkListing(c.ctx, 'get_backlinks', args, { sourceIds: [page.source_id], excludePrivate: !('local' in c.caller) }, isPlace(3));
  // Only the place where the list goes on: nobody has asked for the list yet.
  const cursor = reportLinkPage({ remote: true } as OperationContext, 'get_backlinks', args, listing, { returned: rows.length, nextId: g.after });
  return { canonical_type: g.type, total: g.total, rows, next: { tool: 'get_backlinks', arguments: { ...args, cursor } } };
}

export function cardOf(c: Call, w: Whole): EntityCard {
  const { slug, source_id } = w;
  const note = renderNote(w.summary, w.ties);
  return {
    entity: { slug, title: w.title, type: w.type, source_id }, trust_tier: w.trust_tier, origin: 'unrecorded', aka: w.aka, summary: w.summary,
    last_touched: { updated_at: iso(w.updated_at), last_retrieved_at: null, last_timeline_date: iso(w.last_timeline_date) },
    open_threads: w.open_threads.map(t => ({ ...t, date: iso(t.date), slug, source_id, trust_tier: t.trust_tier || 'unknown', origin: 'unrecorded' })),
    edges: w.edges, backlink_count: w.backlink_count, active_fact_count: w.active_fact_count, ...(note ? { relationship_note: note } : {}),
    ...(w.facts.length ? { recent_facts: w.facts.map(f => ({ id: f.fact_id, fact: f.fact, kind: f.kind, valid_from: iso(f.valid_from), ...(f.entity_slug && f.entity_slug !== slug ? { entity_slug: f.entity_slug } : {}) })) } : {}),
    ...(w.page_status ? { page_status: w.page_status } : {}),
    referenced_by_count: w.referenced_by_count, referenced_by: w.referenced_by.map(g => groupOf(c, w, g)), coverage: NO_MENTIONS,
  };
}

const suggested = (others: Other[]) => others.map(({ share, ...o }) => ({ ...o, create_safety: share === null ? 'exists' : share >= LIKELY ? 'probable' : 'unknown' }));

export async function entity(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const since = Date.now();
  if (p.variants !== undefined && p.variants !== false) throw invalid('The rust-next engine finds an entity only by its names: variants can only be false.', 'Leave variants out. The names that are most alike are in suggestions.');
  if (p.include_meta !== undefined && typeof p.include_meta !== 'boolean') throw invalid('include_meta must be true or false.', 'Correct include_meta.');
  const names = p.names === undefined || (Array.isArray(p.names) && p.names.length === 0 && p.name !== undefined) ? undefined : p.names;
  if (names !== undefined && (p.name !== undefined || !Array.isArray(names) || names.length === 0 || names.length > ENTITY_NAMES_MAX || !names.every(n => typeof n === 'string' && n.trim()))) {
    throw invalid(`names must be 1 to ${ENTITY_NAMES_MAX} non-empty strings, without name.`, `Pass either name: "Alice Example" for one full card, or names: ["Alice Example", "WGCO"] (up to ${ENTITY_NAMES_MAX}) for compact rows.`);
  }
  if (names === undefined && (typeof p.name !== 'string' || !p.name.trim())) throw invalid('name must be a non-empty string.', 'Pass the entity to look up, e.g. name: "Alice Example" or name: "people/alice-example".');
  const wanted = p.prefer_source_id === undefined ? undefined : text('prefer_source_id', p.prefer_source_id);
  const first = wanted ?? c.home;
  const asked = names === undefined ? [(p.name as string).trim()] : [...new Set((names as string[]).map(n => n.trim()))];
  const { rows } = await c.tell({ cards: { names: asked, brief: names !== undefined, linked: true, facts: RECENT_FACTS_CAP, ...(first ? { first } : {}) } });

  // Whoever set a source for this session hears if the page is in another one.
  if (p.source_id === undefined && (wanted ?? c.pinned) !== undefined) {
    const source = (wanted ?? c.pinned)!;
    const elsewhere = (rows as Array<Who | Miss>).filter(r => !r.found || r.source_id !== source).map(r => ({ name: r.name, ...(r.found ? { foundIn: r.source_id } : {}) }));
    const notice = ambientMissNotice('entity', { sources: [source], home: source, ambient: { sourceId: source, via: 'GBRAIN_SOURCE, .gbrain-source or prefer_source_id' } }, elsewhere);
    if (notice) ctx.emitNotice?.(notice);
  }
  const isFull = includeFullMeta(ctx, p);
  if (names !== undefined) {
    const results = (rows as Array<Brief | Miss>).map(r => {
      if (!r.found) return { name: r.name, found: false, ...(r.others.length ? { suggestions: r.others.map(({ slug, title }) => ({ slug, title })) } : {}) };
      const { others: _, trust_tier: _tier, ...row } = r;
      return { ...row, next: { tool: 'entity', arguments: { name: r.slug, ...(ctx.remote === false ? {} : { include_meta: true }), ...(p.source_id !== undefined || r.source_id !== first ? { source_id: r.source_id } : {}) } } };
    });
    const found = results.filter(r => r.found).length;
    out.answer = { protocol_version: 1, latency_ms: Date.now() - since, results, found, missing: results.length - found };
    return;
  }
  const [row] = rows as Array<Whole | Miss>;
  const card = row!.found ? cardOf(c, row) : undefined;
  out.answer = {
    protocol_version: 1, found: row!.found, latency_ms: Date.now() - since, ...(card ? { card: isFull ? card : leanEntityCard(card) } : {}),
    ...(!card || row!.others.length ? { suggestions: suggested(row!.others) } : {}), ...(card ? {} : { coverage: NO_MENTIONS }),
  };
}

interface Told { slug: string; source_id: string; title: string; page: boolean }
interface Event { kind: 'timeline' | 'fact'; at: string; text: string; status: string; source_id: string; page_slug: string | null; fact_id?: string }

function day(name: string, value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw invalid(`entity_timeline: ${name} "${String(value)}" is not a YYYY-MM-DD calendar date.`, `Pass ${name} as a date such as 2026-04-03.`);
  }
  return value;
}

export async function timeline(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const slug = text('slug', p.slug).trim();
  if (p.limit !== undefined && (!Number.isInteger(p.limit) || (p.limit as number) < 1)) throw invalid(`entity_timeline: limit ${String(p.limit)} is not a whole number of 1 or more.`, `Pass limit as a whole number from 1 to ${EVENTS_MOST}, or omit it.`);
  const [from, to] = [day('after', p.after), day('before', p.before)];
  const told = await c.tell({ history: { slug, limit: Math.min(p.limit as number ?? EVENTS, EVENTS_MOST), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(c.home ? { first: c.home } : {}) } });
  const [who, ...events] = told.rows as [Told | undefined, ...Event[]];
  const rows = events.map(e => {
    const [event_ts, quote] = [iso(e.at), e.text.slice(0, QUOTE_CHARS)];
    const citation = { source_id: e.source_id, page_slug: e.page_slug, paragraph_id: null, anchor: null, fact_id: e.fact_id ?? null, timeline_id: null, event_ts, quote };
    return { event_ts, kind: e.kind, text: quote, status: e.status, citation };
  });
  // The newest are kept, as with a limit.
  const shown = ctx.remote === false ? rows : rows.slice(rows.length - howManyFit(rows.toReversed(), MAX_ANSWER_BYTES - AROUND_BYTES));
  if (shown.length < rows.length) {
    const before = shown[0]!.event_ts?.slice(0, 10);
    const why = `The newest ${shown.length} of these ${rows.length} events are here; the earlier ones did not fit in one answer. They come with before, which has its own day in it too.`;
    ctx.emitNotice?.({ code: 'listing_truncated', kind: 'info', why, ...(before && before !== p.before ? { fix: { mcp: { tool: 'entity_timeline', arguments: { ...p, slug, before } }, consent: [], actor: 'agent', requires_exclusive: false, why } } : {}) });
  }
  out.answer = { protocol_version: 1, slug, found: who !== undefined, entity: who ?? null, events: shown, truncated: told.cut === true || shown.length < rows.length };
}

export async function salience(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  if (p.recency_bias !== undefined && p.recency_bias !== 'flat') throw invalid('On the rust-next engine recency_bias can only be flat.', 'Leave recency_bias out.');
  for (const name of ['days', 'limit']) if (p[name] !== undefined && !Number.isFinite(p[name])) throw invalid(`get_recent_salience: ${name} must be a number.`, `Correct ${name}.`);
  const prefix = p.slugPrefix === undefined || p.slugPrefix === '' ? undefined : text('slugPrefix', p.slugPrefix);
  const days = Math.max(0, p.days as number ?? 14);
  const told = await c.tell({ salient: {
    since: Math.floor(Date.now() / 1000 - days * 86_400), limit: clampSearchLimit(p.limit as number | undefined, 20, 100), prefixes: prefix ? [prefix, ...alsoPrefixes('also', prefix).also ?? []] : [],
  } });
  if (told.cut) ctx.emitNotice?.({ code: 'salience_cut', kind: 'degraded', why: 'More than 20,000 pages were changed in this time, and only the last changed ones were looked at. Ask for fewer days, or for a slugPrefix.' });
  out.answer = (told.rows as Array<{ updated_at: string }>).map(r => ({ ...r, updated_at: new Date(r.updated_at).toISOString() }));
}
