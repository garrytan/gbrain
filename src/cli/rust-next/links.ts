/** `list_pages`, `resolve_slugs`, `get_backlinks`, `traverse_graph` and `whoami`, and the way to those in cards.ts, session.ts and synthesize.ts, on the opt-in Rust engine, with the names, arguments and answers that they have on the others. */
import type { GBrainConfig } from '../../core/config.ts';
import type { Notice, Transport } from '../../core/agent-output.ts';
import type { Link } from '../../core/types.ts';
import { opError, type Operation, type OperationContext, type ParamDef } from '../../core/ops/contract.ts';
import { finishLinkPage, parseLinkListing, reportLinkPage } from '../../core/ops/link-paging.ts';
import { reportTemporal } from '../../core/ops/edge-temporal.ts';
import { parseTemporalParams } from '../../core/link-validity.ts';
import { clampSearchLimit } from '../../core/engine.ts';
import { listingTruncatedNotice, listPagesPagination, readUpdatedAfterCursor, unusedTypeNotice } from '../../core/ops/list-pages-pagination.ts';
import { invalidParam } from '../../core/ops/op-fix.ts';
import { bytesOf, howManyFit, MAX_ANSWER_BYTES } from '../../core/search/answer-size.ts';
import { alsoPrefixes, withNormalizedSlugParams } from '../../core/ops/slug-params.ts';
import { whereOpParam } from '../../core/ops/where-param.ts';
import { valueForms } from '../../core/search/frontmatter-where.ts';
import { ALL_SOURCES } from '../../core/source-resolver.ts';
import { ask, rustNextConfig } from './client.ts';
import { checkKnown, invalid, keptTo, type Caller } from './query.ts';
import { runRustNextCommand, type Key } from './save.ts';
import { entity, NO_MENTIONS, referrer, salience, timeline } from './cards.ts';
import { delta, pack } from './session.ts';
import type { Fact } from './recall.ts';

const DEPTH_MOST = 10;
const PAGES_DEFAULT = 50;
const PAGES_MOST = 500;
const LINKS_MOST = 5000;
const TYPES_NAMED = 20;
/** Room for the cursor in the last row, and for what is beside the rows. */
const CURSOR_BYTES = 3_000;

export interface LinksAnswer { answer: unknown; notices: Notice[]; meta: Record<string, unknown>; /** What a person at the terminal reads beside it. */ lines: string[] }
export interface Told { rows: unknown[]; hidden?: number; total?: number; next?: string[]; cut?: boolean; /** Types of the pages that link there, and of all that he can read. */ kinds?: [string[], string[]]; types?: Array<[string, number]>; /** What is new, beside the pages in `rows`. */ facts?: Fact[] }
export interface Call { config: GBrainConfig; caller: Caller; /** The source that this session is kept to, and the one that is asked first. */ pinned?: string; home?: string; /** The SHA-256 of the key over HTTP. Its name can be missing, or another key's too. */ keyed?: string; params: Record<string, unknown>; ctx: OperationContext; out: LinksAnswer; tell: (ask: object, as?: Caller) => Promise<Told> }

/** The last row, as the engine names it. */
export const isPlace = (names: number) => (i: unknown): i is string[] => Array.isArray(i) && i.length === names && i.every(s => typeof s === 'string');

/** What was given, if it is all known. */
function known(name: string, params: Record<string, unknown>, names: string[]): Record<string, unknown> {
  const given = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
  const unknown = Object.keys(given).filter(k => !names.includes(k));
  if (unknown.length > 0) throw invalid(`The rust-next engine doesn't support ${unknown.join(', ')} in ${name} yet.`, `Leave it out. Supported: ${names.join(', ')}.`);
  return given;
}
export function text(name: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${name} must be text.`, `Correct ${name}.`);
  return value;
}

async function slugs(c: Call): Promise<void> {
  c.out.answer = (await c.tell({ names: { partial: text('partial', c.params.partial) } })).rows;
}

async function backlinks(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const { status, as_of, type } = p;
  if (status !== undefined && status !== 'live' && status !== 'all') throw invalid('get_backlinks: status must be one of live, all.', 'Pass status: "all" to see former relationships too, each with its dates.');
  const time = parseTemporalParams({ status, as_of });
  if (!time.ok) throw invalid(`get_backlinks: ${time.message}`, 'Pass as_of like "2022-06-30"; omit it for what is true today.');
  if (p.group !== undefined && p.group !== 'page') throw invalid('get_backlinks: group must be "page".', 'Pass group: "page" for one row per referring page, or omit group for link rows.');
  if (type !== undefined) text('type', type);
  const byPage = p.group === 'page';
  if (byPage && Number(p.limit ?? 1) > PAGES_MOST) throw invalid(`get_backlinks: limit must be an integer from 1 to ${PAGES_MOST}.`, 'Page through the rest with the returned cursor.');
  // A cursor goes on in the same list, asked for by the same kind of caller.
  const listing = parseLinkListing(ctx, 'get_backlinks', p, { sourceIds: c.caller.only, excludePrivate: !('local' in c.caller) }, isPlace(byPage ? 3 : 8));
  const limit = byPage && p.limit === undefined ? PAGES_DEFAULT : listing.limit;
  const asked = { slug: text('slug', p.slug), all: status === 'all', by_page: byPage, limit: listing.all && !byPage ? LINKS_MOST : limit, ...(as_of ? { as_of } : {}), ...(type ? { kind: type } : {}) };
  let told = await c.tell({ backlinks: { ...asked, ...(listing.afterId ? { after: listing.afterId } : {}) } });
  // Rows that no client would show are left for the next page.
  const room = MAX_ANSWER_BYTES - CURSOR_BYTES;
  const fit = howManyFit(told.rows, room, row => bytesOf(byPage ? referrer(row) : row));
  if (ctx.remote !== false && fit < told.rows.length) told = await c.tell({ backlinks: { ...asked, limit: fit, ...(listing.afterId ? { after: listing.afterId } : {}) } });
  const rows = told.rows as Link[];
  while (listing.all && told.next) {
    told = await c.tell({ backlinks: { ...asked, after: told.next } });
    rows.push(...told.rows as Link[]);
  }
  if (told.kinds && type !== 'untyped') {
    const [here, anywhere] = told.kinds;
    const has = here.join(', ') || 'none yet';
    if (!anywhere.includes(type as string)) {
      const valid = [...new Set([...here, ...anywhere.slice(0, TYPES_NAMED), 'untyped'])].sort();
      throw opError('invalid_params', `get_backlinks: unknown type "${String(type)}".`, `Use a type this page's referrers have (${has}), another page type in this brain or untyped; valid values: ${valid.join(', ')}.`, { detail: JSON.stringify({ valid_types: valid, referrer_types: here }) });
    }
    ctx.emitNotice?.({ code: 'empty_retrieval', kind: 'info', why: `No page linking to ${asked.slug} has type "${String(type)}"; its referrers' types are ${has}.` });
  }
  const next = reportLinkPage(ctx, 'get_backlinks', p, { ...listing, limit }, { returned: rows.length, nextId: told.next });
  if (!byPage) {
    reportTemporal(ctx, 'get_backlinks', p, time.opts, told.hidden ?? 0);
    out.answer = finishLinkPage(rows, next);
    return;
  }
  // The pages that only name it aren't found through links here.
  ctx.emitNotice?.({ code: 'mention_index', kind: 'degraded', why: 'Only pages with a link are listed, not pages that name this one without a link: query finds those.' });
  out.answer = {
    rows: rows.map(referrer),
    total: told.total ?? 0, truncated: next !== undefined, cursor: next ?? null, coverage: NO_MENTIONS,
  };
}

async function graph(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const { direction, link_type } = p;
  if (direction !== undefined && !['in', 'out', 'both'].includes(direction as string)) throw invalid('traverse_graph: direction must be in, out or both.', 'Correct direction, or leave it out.');
  if (link_type !== undefined) text('link_type', link_type);
  if (p.depth !== undefined && !Number.isFinite(p.depth)) throw invalid('traverse_graph: depth must be a number.', `Pass depth from 1 to ${DEPTH_MOST}, or leave it out.`);
  const slug = text('slug', p.slug);
  const isRemote = ctx.remote !== false;
  const way = direction ?? (isRemote ? 'both' : 'out');
  const pages = !isRemote && direction === undefined && link_type === undefined;
  const asked = Number(p.depth) > 0 ? Math.ceil(Number(p.depth)) : isRemote && direction === undefined ? 2 : 5;
  const depth = Math.min(asked, DEPTH_MOST);
  if (asked > DEPTH_MOST) ctx.logger.warn(`[gbrain] traverse_graph depth clamped from ${asked} to ${DEPTH_MOST}`);
  const told = await c.tell({ graph: { slug, depth, way, pages, ...(link_type ? { kind: link_type } : {}) } });
  reportTemporal(ctx, 'traverse_graph', p, {}, null);
  const { depth: _, ...rest } = p;
  const rows = told.rows as Array<{ depth: number }>;
  const shown = isRemote ? rows.slice(0, howManyFit(rows)) : rows;
  const stopped = 'The walk stopped after 5,000 links or 20,000 pages, nearest first, so farther ones are missing.';
  if (shown.length < rows.length) {
    // Links come level by level, so all levels before the one that was cut are whole.
    const whole = rows[shown.length]!.depth - 1;
    const why = `Links 1-${shown.length} of ${rows.length} are here, nearest first; the others did not fit in one answer. ${told.cut ? `${stopped} ` : ''}Narrow with link_type or direction, walk fewer steps, or read what links to a page part by part with get_backlinks.`;
    const mcp = whole > 0 ? { tool: 'traverse_graph', arguments: { ...rest, slug, direction: way, depth: whole } } : way === 'out' ? undefined : { tool: 'get_backlinks', arguments: { slug, ...(p.source_id === undefined ? {} : { source_id: p.source_id }) } };
    ctx.emitNotice?.({ code: 'graph_walk_truncated', kind: 'degraded', why, ...(mcp ? { fix: { mcp, consent: [], actor: 'agent' as const, requires_exclusive: false, why } } : {}) });
  } else if (told.cut) {
    const why = `${stopped} Walk one level shallower or narrow with link_type or direction for a complete walk.`;
    ctx.emitNotice?.({ code: 'graph_walk_truncated', kind: 'degraded', why, ...(depth > 1 ? { fix: { mcp: { tool: 'traverse_graph', arguments: { ...rest, slug, direction: way, depth: depth - 1 } }, consent: [], actor: 'agent' as const, requires_exclusive: false, why } } : {}) });
  }
  out.answer = shown;
}

/** A time as the engine counts it, in microseconds since 1970. */
function micros(text: string): number | undefined {
  const at = /^\d{4}-\d{2}-\d{2}/.test(text.trim()) ? Date.parse(text) : NaN;
  if (Number.isNaN(at)) return undefined;
  const part = /[.,](\d+)/.exec(text)?.[1] ?? '';
  return Math.floor(at / 1000) * 1_000_000 + Number(part.slice(0, 6).padEnd(6, '0'));
}

const SORTS = ['updated_desc', 'updated_asc', 'created_desc', 'slug'];

async function list(c: Call): Promise<void> {
  const { ctx, params: p, out } = c;
  const isRemote = ctx.remote !== false;
  const { listPagesOperations: [{ params: defs }] } = await import('../../core/ops/list-pages.ts') as unknown as { listPagesOperations: [{ params: Record<string, ParamDef> }] };
  for (const name of ['type', 'tag', 'slug_prefix'] as const) if (p[name] !== undefined && typeof p[name] !== 'string') throw invalid(`${name} must be text.`, `Correct ${name}.`);
  if (p.sort !== undefined && !SORTS.includes(p.sort as string)) throw invalid(`list_pages: sort must be one of ${SORTS.join(', ')}.`, 'Correct sort, or leave it out for the newest first.');
  const { updatedAfter, updatedAfterKeyset: cursor } = readUpdatedAfterCursor(ctx, p, defs);
  const at = updatedAfter === undefined ? undefined : micros(updatedAfter);
  if (updatedAfter !== undefined && at === undefined) {
    throw invalidParam(ctx, 'list_pages', 'updated_after', 'list_pages: updated_after is not a date or a time.', { def: defs.updated_after!, example: '2026-08-11T00:00:00Z' });
  }
  const sort = cursor ? 'updated_asc' : p.sort as string | undefined;
  const asked = p.limit as number | undefined;
  const limit = clampSearchLimit(asked, 50, isRemote ? 100 : Number.MAX_SAFE_INTEGER);
  const offset = Number.isFinite(p.offset) && (p.offset as number) > 0 ? Math.floor(p.offset as number) : undefined;
  const fields = Object.fromEntries(Object.entries(whereOpParam(ctx, 'list_pages', p.where) ?? {}).map(([k, all]) => [k, all.flatMap(valueForms)]));
  const [prefix, one] = [p.slug_prefix as string | undefined, c.caller.only?.length === 1 ? c.caller.only[0] : undefined];
  const told = await c.tell({ pages: {
    ...(p.type ? { kind: p.type } : {}), ...(p.tag ? { tag: p.tag } : {}), fields, prefixes: prefix ? [prefix, ...alsoPrefixes('also', prefix).also ?? []] : [],
    ...(sort ? { sort } : {}), ...(at === undefined ? {} : { after: { at, ...(cursor ? { slug: cursor.slug, source: cursor.sourceId ?? one } : {}) } }), limit: limit + 1, offset: offset ?? 0,
  } });
  const found = told.rows as Array<{ slug: string; source_id: string; type: string; title: string; updated_at: string; trust_tier: string }>;
  const truncated = found.length > limit;
  const rows = found.slice(0, limit).map(({ trust_tier: _, ...row }) => {
    const time = row.updated_at ? new Date(row.updated_at).toISOString() : null;
    return { ...row, updated_at: time, updated_at_iso: time?.replace(/\.(\d{3})Z$/, '.$1000Z') ?? null };
  });
  const pagination = listPagesPagination({ truncated, limit, requestedLimit: asked, offset, sort, last: rows.map(r => ({ ...r, updated_at_iso: r.updated_at_iso ?? undefined })).at(-1), oneSource: one !== undefined });
  ctx.emitResponseMeta?.('pagination', pagination);
  if (isRemote) {
    const more = listingTruncatedNotice(pagination, p);
    if (more) ctx.emitNotice?.(more);
  } else if (truncated && asked === undefined) {
    ctx.logger.warn(`[list_pages] There are more pages than these ${limit}. Pass --limit, go on with --offset ${(offset ?? 0) + limit}, or narrow with --type or --tag.`);
  }
  if (rows.some(r => r.updated_at === null)) {
    ctx.emitNotice?.({ code: 'page_times_unknown', kind: 'degraded', why: 'For some of these pages nobody knows when they were changed, so they have no updated_at and count as the oldest.' });
  }
  if (rows.length === 0 && typeof p.type === 'string' && p.type) {
    const notice = unusedTypeNotice(p.type, (told.types ?? [[p.type, 1]]).map(([type, pages]) => ({ type, pages })));
    if (notice) ctx.emitNotice?.(notice);
  }
  out.answer = rows;
}

const PARAMS = { list_pages: ['type', 'tag', 'limit', 'offset', 'updated_after', 'updated_after_slug', 'updated_after_source_id', 'sort', 'slug_prefix', 'where', 'source_ids'], resolve_slugs: ['partial'], get_backlinks: ['slug', 'status', 'as_of', 'type', 'group', 'limit', 'cursor', 'all'], traverse_graph: ['slug', 'depth', 'link_type', 'direction'],
  entity: ['name', 'names', 'include_meta', 'prefer_source_id', 'variants'], entity_timeline: ['slug', 'after', 'before', 'limit'], get_recent_salience: ['days', 'limit', 'slugPrefix', 'recency_bias'],
  context_pack: ['entities', 'entity_refs', 'budget_tokens', 'since', 'session_id', 'include_private', 'prefer_source_id'], delta: ['since', 'cursor', 'session_id', 'entities', 'budget_tokens', 'include_private'], synthesize: ['question', 'since', 'until'] };
const RUNS = { list_pages: list, resolve_slugs: slugs, get_backlinks: backlinks, traverse_graph: graph, entity, entity_timeline: timeline, get_recent_salience: salience, context_pack: pack, delta, synthesize: async (c: Call) => (await import('./synthesize.ts')).synthesize(c) };
/** They take a graph's `all_sources` too. */
const ALL = ['get_backlinks', 'traverse_graph'];
export type LinksOp = keyof typeof RUNS;
export const isLinksOp = (name: string): name is LinksOp => name in RUNS;

/** `key` has the source that it saves to. `transport` is `cli` for a command on the brain's own machine: it has today's defaults of the local commands. */
export async function runRustNextLinks(config: GBrainConfig, given: Caller, name: LinksOp, asked: Record<string, unknown>, transport: Transport, pinned?: string, key: Pick<Key, 'source'> & Pick<Call, 'keyed'> = {}): Promise<LinksAnswer> {
  const params = known(name, asked, [...PARAMS[name], 'source_id', ...(ALL.includes(name) ? ['all_sources'] : [])]);
  if (params.all_sources !== undefined && typeof params.all_sources !== 'boolean') throw invalid('all_sources must be true or false.', 'Correct all_sources.');
  if (params.all_sources === true && params.source_id !== undefined) throw invalid(`${name}: pass source_id or all_sources, not both.`, 'Drop one of them.');
  const caller = keptTo(given, params.all_sources === true ? { source_id: ALL_SOURCES } : params, name === 'entity' || name === 'context_pack' ? undefined : pinned);
  const out: LinksAnswer = { answer: null, notices: [], meta: {}, lines: [] };
  const say = (line: string) => { out.lines.push(line); };
  const ctx = {
    config, transport, remote: transport !== 'cli', dryRun: false, logger: { info: say, warn: say, error: say },
    emitNotice: (n: Notice) => { out.notices.push(n); }, emitResponseMeta: (key: string, value: unknown) => { out.meta[key] = value; },
  } as unknown as OperationContext;
  const tell = async (ask_: object, as: Caller = caller) => {
    const reply = await ask(rustNextConfig(config), { op: 'links', caller: as, ask: ask_ });
    checkKnown(as, reply);
    return reply.told as Told;
  };
  // As on the other engines, `People/Alice-Example` is the page people/alice-example, unless there is one of exactly that name.
  const spellings = {
    getPage: async (slug: string) => ((await tell({ history: { slug, limit: 1 } })).rows[0] as { page?: boolean } | undefined)?.page ? { slug } : null,
    listPages: async ({ slugPrefix }: { slugPrefix: string }) => (await tell({ pages: { prefixes: [slugPrefix], limit: 1 } })).rows,
    readStoredSlugSpellings: async () => [],
  };
  const run = withNormalizedSlugParams({ name } as Operation, (_, named) => RUNS[name]({ config, caller, pinned, home: pinned ?? key.source, keyed: key.keyed, params: named, ctx, out, tell }));
  // The engine answers each of these as the caller, so nothing is left to hide from him here.
  await run({ engine: spellings, remote: false } as unknown as OperationContext, params);
  return out;
}

/** Who the caller is to this brain, in the shape that `whoami` has for a command, a stdio server or a token. */
export async function runRustNextWhoami(config: GBrainConfig, caller: Caller, key: Key, params: Record<string, unknown>, transport: Transport): Promise<Record<string, unknown>> {
  const { member, shared, own_source, write_source, read_sources } = await runRustNextCommand(config, caller, key, 'whoami', params) as { member: string | null; is_owner: boolean; shared: boolean; own_source: string | null; write_source: string | null; read_sources: string[] };
  // `remember` puts a fact into a source of his own, whatever this session is kept to.
  const facts = own_source !== null && own_source !== write_source ? { facts_source: own_source } : {};
  const { configReadiness, readinessHttpView } = await import('../../core/readiness.ts');
  // The rest of what it checks, and how it would put it right, belongs to the other engines.
  const checks = configReadiness(config, { transport }).entries.filter(e => e.capability === 'embeddings').map(({ fix: _, ...e }) => e);
  const features = { room: false, known_names_v1: false };
  const note = member ? undefined : transport === 'cli' ? 'The local CLI reads every page; pass --as <member> to preview what a member can read.' : 'Bound to no member: this caller reads and writes what isn\'t private, and a not_found may be a private page.';
  const access = { member, groups: [], may_act_for: null, bound_by: !member ? 'none' : transport === 'cli' ? 'as' : transport === 'stdio' ? 'stdio_registration' : 'credential', ...(note ? { note } : {}) };
  const scopes = key.read_only ? ['read'] : ['read', 'write'];
  const sources = { write_source: key.read_only ? null : write_source, ...(key.read_only ? {} : facts), read_sources };
  if (transport === 'cli') return { transport: 'local', scopes: [], features, shared, access, readiness: checks };
  if (transport === 'stdio') return { transport: 'stdio', scopes, features, shared, ...sources, access, readiness: checks };
  return { transport: 'legacy', features, shared, token_name: key.name ?? member, scopes, expires_at: null, ...sources, access, readiness: readinessHttpView(checks) };
}
