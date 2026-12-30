/** The `query` operation on the opt-in Rust engine: the question's embedding goes in, permitted results with citations come out. */
import { createHash } from 'node:crypto';
import type { GBrainConfig } from '../../core/config.ts';
import { dayInZone, isValidTimeZone } from '../../core/effective-date.ts';
import { opError } from '../../core/ops/contract.ts';
import { noticeBlock } from '../../core/agent-output.ts';
import { degradedStampFor, degradedStampLine } from '../../core/degraded-stamp.ts';
import { isRelativeDateDuration, resolveDateBoundary } from '../../core/search/date-bounds.ts';
import type { SearchTimingsMeta } from '../../core/search/stage-timings.ts';
import type { SearchResult } from '../../core/types.ts';
import { isValidSourceId } from '../../core/source-id.ts';
import { ALL_SOURCES, resolveSourceIdEngineFree } from '../../core/source-resolver.ts';
import { SAVED_FACTS_NOTICE_MAX_CHARS, wholeItemsWithin } from '../../mcp/saved-facts-notice.ts';
import { paidModelBlocked } from '../../core/paid-calls-off.ts';
import { rerankerReadiness } from '../../core/ai/reranker-readiness.ts';
import { isReranker, searchSettings } from '../../core/rust-next/search-settings.ts';
import type { RerankerOpts } from '../../core/search/rerank.ts';
import { resolveEffectiveRerankerOpts } from '../../core/search/reranker-depth.ts';
import { ask, rustNextConfig } from './client.ts';

/** Who asks, as the host has verified it: the command line on the brain's own machine, a member, or nobody. Never from a request's text. */
export type Caller = ({ local: true } | { member?: string }) & { /** He wants to hear of these sources alone. */ only?: string[]; /** Nothing that is marked private, not even what is his. */ open?: true };
export type Arms = 'hybrid' | 'keyword' | 'vector';

const DEFAULT_LIMIT = 10;
const DEFAULT_SEARCH_LIMIT = 20;
const LIMIT_MOST = 100;
const EMBED_MS = 8_000;
const PARAMS = ['query', 'limit', 'offset', 'types', 'since', 'until', 'fields', 'explain', 'include_meta', 'token_budget', 'snippet_chars', 'expand', 'cross_modal', 'source_id', 'source_ids'];

interface Vote { arm: 'vector' | 'keyword'; /** The other name of what the question names, if the page was found by that. */ called?: string; [k: string]: unknown }
interface Row {
  citation: { source: string; slug: string; revision: string; content_hash: string; chunk: number; part: string | null; bytes: { start: number; end: number } | null };
  title: string; type: string; trust_tier: string; text: string; score: number; votes: Vote[]; title_matched: boolean;
  /** The day or moment the page is about, as written. */
  date?: string;
  /** For a page that doesn't say its day: when it was made. */
  made?: string;
  /** Saved facts of the page that another one replaced, with the one that holds now. */
  replaced?: Replaced[]; more_replaced?: boolean;
}
interface Replaced { fact: string; valid_from: string; superseded_by: { fact: string; valid_from: string } }
/** For a request with types or dates: how many pages they name, how many of those are in the answer, and why not all. */
interface List { set: string; total: number; shown: number; why: string[] }
interface Answer {
  mode: Arms | 'none'; asked: Arms; degraded: Array<{ stage: string; reason: string }>; results: Row[]; names?: object[]; passages?: Passage[];
  /** The search ran to its end. Whether every page of the types and dates is here, `complete` says. */
  finished: boolean; complete?: boolean; list?: List;
}

export const invalid = (message: string, suggestion: string) => opError('invalid_params', message, suggestion);

/** The column of a model's embeddings. Another model, or another width, is another column. */
export function columnOf(model: string, dimensions: number): string {
  return `${model}_${dimensions}`.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

/** `search_arms` in config.json or GBRAIN_SEARCH_ARMS turns one kind of search off, for comparisons. The answer says what ran. */
export function armsOf(config: GBrainConfig): Arms {
  const arms = process.env.GBRAIN_SEARCH_ARMS || (config as { search_arms?: string }).search_arms || 'hybrid';
  if (arms !== 'hybrid' && arms !== 'keyword' && arms !== 'vector') throw opError('config_error', 'search_arms must be hybrid, keyword or vector.', 'Correct search_arms in config.json, or GBRAIN_SEARCH_ARMS.');
  return arms;
}

/** Beside the search, `names` looks for notes that use another name of what the question names. `search_stages` in config.json or GBRAIN_SEARCH_STAGES can turn it off with `none`. */
export function stagesOf(config: GBrainConfig, env: Record<string, string | undefined> = process.env): string[] | undefined {
  const given = env.GBRAIN_SEARCH_STAGES || (config as { search_stages?: string | string[] }).search_stages;
  if (given === undefined) return undefined;
  const stage = String(given).trim();
  if (stage !== 'names' && stage !== 'none') throw opError('config_error', 'search_stages must be names or none.', 'Correct search_stages in config.json, or GBRAIN_SEARCH_STAGES.');
  return stage === 'none' ? [] : [stage];
}

/** The model that reads the first results again, and how many of them. */
export type Reranker = Pick<RerankerOpts, 'topNIn' | 'timeoutMs'> & { model: string };

/** As the search settings say, for an answer of `limit` results. `search_rerank` in config.json or GBRAIN_SEARCH_RERANK stands above them: `none`, or a model. */
export function rerankOf(config: GBrainConfig, limit: number, env: Record<string, string | undefined> = process.env): Reranker | undefined {
  const given = env.GBRAIN_SEARCH_RERANK || (config as { search_rerank?: unknown }).search_rerank;
  if (given === 'none') return undefined;
  if (given !== undefined && (typeof given !== 'string' || !isReranker(given))) throw opError('config_error', 'search_rerank must be none, or a reranker as provider:model.', 'Correct search_rerank in config.json, or GBRAIN_SEARCH_RERANK.');
  const { knobs, overrides } = searchSettings(config, given === undefined ? undefined : { reranker: given });
  const { enabled, topNIn, timeoutMs, model } = resolveEffectiveRerankerOpts({ opts: undefined, resolvedMode: knobs, limit, modeInput: { overrides } });
  return enabled ? { topNIn, timeoutMs, model: model ?? knobs.reranker_model } : undefined;
}

/** What became of it: `done`, `kept` (the first order stands), or `off`. */
interface Reranked { state: 'off' | 'done' | 'kept'; why?: string; model?: string; /** So many passages went to the model. */ read?: number }
interface Passage { id: string; title: string; text: string; date?: string | null }

/** Whether the model can be called at all. Without its key nothing is asked for it. */
async function canRead(reranker: Reranker): Promise<boolean> {
  const { requireConfig } = await import('../../core/ai/gateway.ts');
  const { env, base_urls: baseUrlOverrides } = requireConfig();
  return !paidModelBlocked(reranker.model, 'rerank') && rerankerReadiness(reranker.model, env ?? {}, { baseUrlOverrides }).ready;
}

/** The order that the model gives them, or why there is none. It never fails: the first order is an answer too. */
async function ordered(question: string, passages: Passage[], reranker: Reranker, degraded: Answer['degraded']): Promise<{ order?: string[]; said: Reranked }> {
  const { model } = reranker;
  if (passages.length < 2) return { said: { state: 'kept', why: 'too_few', model } };
  let why: string | undefined;
  const not = (stage: string) => (reason: string) => { why = reason; degraded.push({ stage, reason }); };
  const rows = passages.map(({ id, title, text, date }) => ({ slug: id, title, chunk_text: text, score: 0, ...(date ? { effective_date: date, effective_date_source: 'date' } : {}) }));
  const { applyReranker } = await import('../../core/search/rerank.ts');
  const sorted = await applyReranker(question, rows as unknown as SearchResult[], { ...reranker, enabled: true, topNOut: null,
    onSkip: not('reranker_skipped'), onFailure: not('rerank_failed'), onPassThrough: not('rerank_passthrough') });
  // Some servers give the scores in the order of the passages. What the model left out comes after the rest, as on the other engines.
  const scored = sorted.filter(r => r.rerank_score !== undefined).sort((a, b) => b.rerank_score! - a.rerank_score!);
  const order = [...scored, ...sorted.filter(r => r.rerank_score === undefined)].map(r => r.slug);
  if (why !== undefined || scored.length === 0) return { said: { state: 'kept', why: why ?? 'no_order', model } };
  return { order, said: { state: 'done', model, read: passages.length } };
}

/** The moments at which the zone's offset changes, until 2100, as [seconds since 1970, minutes ahead of UTC]. A page may be about a day to come. */
export function offsetsOf(timeZone: string): Array<[number, number]> {
  if (timeZone === 'UTC') return [];
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const at = (minute: number) => {
    const parts = Object.fromEntries(format.formatToParts(minute * 60_000).map(p => [p.type, +p.value]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!) / 60_000 - minute;
  };
  const [first, last, month] = [Date.UTC(1970, 0, 1) / 60_000, Date.UTC(2100, 0, 1) / 60_000, 30 * 1440];
  let before = at(first);
  const out: Array<[number, number]> = [[first * 60, before]];
  for (let from = first; from < last; from += month) {
    let [low, high] = [from, from + month];
    const after = at(high);
    if (before === after) continue;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (at(middle) === before) low = middle; else high = middle;
    }
    out.push([high * 60, after]);
    before = after;
  }
  return out;
}

/** The first and last day asked for, in the brain's time zone. GBRAIN_SEARCH_NOW stands in for the clock when "7d" has to mean what it meant then. */
function daysOf(config: GBrainConfig, params: Record<string, unknown>): { since?: string; until?: string; zone: Array<[number, number]> } {
  const given = process.env.GBRAIN_SEARCH_NOW;
  const now = given ? new Date(given) : new Date();
  if (Number.isNaN(now.getTime())) throw opError('config_error', 'GBRAIN_SEARCH_NOW must be a date and time.', 'Use a form like 2026-01-31T00:00:00Z.');
  const timeZone = (config as { timezone?: string }).timezone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw opError('config_error', 'timezone must be the name of a time zone.', 'Correct timezone in config.json, for example "Europe/Lisbon".');
  const day = (name: 'since' | 'until') => {
    const given = resolveDateBoundary(params[name] as string | undefined, name);
    if (given === undefined) return {};
    const text = String(params[name]).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return { [name]: text };
    return { [name]: dayInZone(new Date(Date.parse(given) + (isRelativeDateDuration(text) ? now.getTime() - Date.now() : 0)), timeZone) };
  };
  return { ...day('since'), ...day('until'), zone: offsetsOf(timeZone) };
}

function checked(params: Record<string, unknown>) {
  const given = Object.keys(params).filter(k => params[k] !== undefined && params[k] !== null);
  const unknown = given.filter(k => !PARAMS.includes(k));
  if (params.expand === true) unknown.push('expand: true');
  if (given.includes('cross_modal') && params.cross_modal !== 'text' && params.cross_modal !== 'auto') unknown.push(`cross_modal: ${String(params.cross_modal)}`);
  if (unknown.length > 0) throw invalid(`The rust-next engine doesn't support ${unknown.join(', ')} yet.`, `Leave it out. Supported: ${PARAMS.join(', ')}.`);
  const text = params.query ?? '';
  if (typeof text !== 'string') throw invalid('query must be a question or some words.', 'Pass the question in query.');
  const whole = (name: string, most: number, otherwise: number) => {
    const v = params[name] ?? otherwise;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > most) throw invalid(`${name} must be a whole number from 0 to ${most}.`, `Correct ${name}.`);
    return v;
  };
  const flag = (name: string) => {
    const v = params[name] ?? false;
    if (typeof v !== 'boolean') throw invalid(`${name} must be true or false.`, `Correct ${name}.`);
    return v;
  };
  const types = params.types ?? [];
  if (!Array.isArray(types) || types.some(t => typeof t !== 'string')) throw invalid('types must be a list of page types.', 'Pass types as ["note"].');
  if (!text.trim() && types.length === 0 && !params.since && !params.until) throw invalid('query must be a question or some words.', 'Pass the question in query. To list pages without one, pass types, since or until.');
  const fields = params.fields ?? 'lean';
  if (fields !== 'lean' && fields !== 'full') throw invalid('fields must be lean or full.', 'Correct fields.');
  return {
    text, types: types as string[], full: fields === 'full', explain: flag('explain'), meta: params.include_meta === undefined || flag('include_meta'),
    limit: whole('limit', LIMIT_MOST, DEFAULT_LIMIT) || DEFAULT_LIMIT, offset: whole('offset', 10 * LIMIT_MOST, 0),
    budget: whole('token_budget', 1_000_000, 0), snippet: whole('snippet_chars', 1_000_000, 0),
  };
}

export interface Embedded { vector?: number[]; column: string; missing?: 'no_provider' | 'embedding_disabled' | 'provider_error' | 'timeout'; receipt?: object }

/** The source that GBRAIN_SOURCE or a .gbrain-source file names. It is the only one that is asked if a request names none itself, and the usual one for a save. */
export function pinnedSource(): string | undefined {
  const pin = resolveSourceIdEngineFree(null);
  return pin && pin !== ALL_SOURCES ? pin : undefined;
}

/** The caller, kept to the sources that the request names, or else to the pinned one. */
export function keptTo(caller: Caller, params: Record<string, unknown>, pinned?: string): Caller {
  if (caller.only) return caller;
  const given = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
  const [one, several] = [params.source_id, params.source_ids].map(v => (given(v) ? v : undefined));
  if (one !== undefined && one !== ALL_SOURCES && (typeof one !== 'string' || !isValidSourceId(one))) throw invalid('source_id must be the id of one source.', `Correct source_id, or pass ${ALL_SOURCES} for every source you can read.`);
  if (several !== undefined && (!Array.isArray(several) || !several.every(s => typeof s === 'string' && isValidSourceId(s)))) throw invalid('source_ids must be a list of source ids.', 'Pass source_ids as ["source-a", "source-b"]. Leave it out for every source you can read.');
  if (one === undefined && several === undefined) return pinned === undefined ? caller : { ...caller, only: [pinned] };
  if (one === undefined || one === ALL_SOURCES) return several === undefined ? caller : { ...caller, only: several as string[] };
  if (several !== undefined && !(several as string[]).includes(one as string)) throw invalid(`source_ids doesn't have ${one}, which source_id asks for, so no source is left.`, 'Pass one of them.');
  return { ...caller, only: [one as string] };
}

/** Somebody who isn't in the brain hears that. An empty answer would read as "no notes". */
export function checkKnown(caller: Caller, reply: Record<string, unknown>): void {
  const member = 'member' in caller ? caller.member : undefined;
  if (member !== undefined && reply.caller_known !== true) throw opError('access_member_disabled', `There is no enabled member "${member}" in this brain.`, 'Ask the brain\'s owner to add or enable this member.');
}

const canEmbed = (config: GBrainConfig) => !config.embedding_disabled && !!config.embedding_model && !!config.embedding_dimensions;

/** The question goes to the embedding model as it is, with no instruction before it. */
async function embedded(config: GBrainConfig, text: string): Promise<Embedded> {
  if (config.embedding_disabled) return { column: '', missing: 'embedding_disabled' };
  const { embedding_model: model, embedding_dimensions: dimensions } = config;
  if (!model || !dimensions) return { column: '', missing: 'no_provider' };
  const column = columnOf(model, dimensions);
  try {
    const { embedQuery } = await import('../../core/embedding.ts');
    const vector = await embedQuery(text, { embeddingModel: model, dimensions, abortSignal: AbortSignal.timeout(EMBED_MS) });
    const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
    return { vector: [...vector], column, receipt: { model, dimensions: vector.length, input_sha256: sha256(text), f32_sha256: sha256(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)) } };
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    return { column, missing: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'provider_error' };
  }
}

export type QueryRow = Pick<SearchResult, 'slug' | 'title' | 'chunk_text' | 'score'> & Record<string, unknown>;
export interface QueryAnswer {
  rows: QueryRow[]; meta: Record<string, unknown>;
  limit: number;
  timings: SearchTimingsMeta;
}

type SavedFact = Replaced & { source_id: string; slug: string };

/** The replaced facts of the pages that are still in the answer once the token budget has cut it, in the fields of `query` on the other engines. */
function replacedFacts(answer: Answer, rows: QueryRow[]): { saved_facts?: SavedFact[]; saved_facts_more?: string[] } {
  const here = new Set(rows.map(r => `${r.source_id}:${r.slug}`));
  const left = answer.results.filter(r => here.has(`${r.citation.source}:${r.citation.slug}`));
  const facts = left.flatMap(r => (r.replaced ?? []).map(f => ({ source_id: r.citation.source, slug: r.citation.slug, ...f })));
  const more = left.filter(r => r.more_replaced).map(r => `${r.citation.source}:${r.citation.slug}`);
  return { ...(facts.length > 0 ? { saved_facts: facts } : {}), ...(more.length > 0 ? { saved_facts_more: more } : {}) };
}

/** `complete` and `list` for what is left of the answer once the token budget has cut it. */
function afterCuts(answer: Answer, rows: QueryRow[]): { complete?: boolean; list?: List } {
  if (!answer.list) return {};
  const cut = rows.length < answer.results.length;
  const shown = new Set(rows.map(r => `${r.source_id}\n${r.slug}`)).size;
  return { complete: answer.complete === true && !cut, list: { ...answer.list, shown, why: [...answer.list.why, ...(cut ? ['token_budget'] : [])] } };
}

const NOT_ALL: Record<string, (p: { limit: number }) => string> = {
  best_only: () => 'only the best matches are here (leave out query to list all of them, newest first)',
  limit: p => `the limit is ${p.limit} (ask again with a higher limit, up to ${LIMIT_MOST}, or with an offset)`,
  offset: () => 'the results before the offset are not here',
  token_budget: () => 'the token budget left some out (ask again with a higher token_budget)',
  no_such_type: () => 'no page has one of these types',
  not_finished: () => 'the search did not finish',
  other_parts: () => 'the others are in another part of this answer',
  undated_pages: () => 'of some pages nobody knows a date, not even when they were made, so they could belong here',
};

/** The answer with only these of its rows, when it goes out in parts. */
export function partOf(answer: QueryAnswer, rows: QueryRow[]): QueryAnswer {
  const { list, saved_facts: facts, saved_facts_more: more, returned_count: count, ...meta } = answer.meta as { list?: List; saved_facts?: SavedFact[]; saved_facts_more?: string[]; returned_count?: number };
  const here = new Set(rows.map(r => `${r.source_id}:${r.slug}`));
  const isAll = rows.length >= answer.rows.length;
  return { ...answer, rows, meta: {
    ...meta, ...(list && !isAll ? { complete: false } : {}), ...(list ? { list: { ...list, shown: here.size, why: isAll ? list.why : [...list.why, 'other_parts'] } } : {}),
    ...(facts ? { saved_facts: facts.filter(f => here.has(`${f.source_id}:${f.slug}`)) } : {}), ...(more ? { saved_facts_more: more.filter(page => here.has(page)) } : {}),
    ...(count === undefined ? {} : { returned_count: rows.length }),
  } };
}

/** What an agent must read next to the results. Most of them never show `_meta` to the model. */
export function noticesOf(answer: QueryAnswer): string[] {
  const { complete, list, saved_facts: facts = [], saved_facts_more: more = [] } = answer.meta as { complete?: boolean; list?: List; saved_facts?: SavedFact[]; saved_facts_more?: string[] };
  const out: string[] = [];
  if (list) {
    const why = `Count of ${list.set}: ${list.total}. ${complete ? 'All of them are here.' : `${list.shown} of them are here: ${list.why.map(w => NOT_ALL[w]?.(answer) ?? w).join('; ')}.`}`;
    out.push(noticeBlock({ code: 'list_coverage', kind: 'info', why, contract_version: 1 }));
  }
  if (facts.length > 0) {
    const since = (day: string) => (day ? ` (since ${day.slice(0, 10)})` : '');
    const items = facts.map(f => `"${f.fact}"${since(f.valid_from)} was replaced by "${f.superseded_by.fact}"${since(f.superseded_by.valid_from)} [${f.source_id}:${f.slug}]`);
    const told = wholeItemsWithin('Saved facts of these pages that no longer hold: ', items, '; ', SAVED_FACTS_NOTICE_MAX_CHARS);
    const rest = told.more || more.length > 0 ? ` There are more${more.length > 0 ? ` on ${more.join(', ')}` : ' in _meta.retrieval.saved_facts'}.` : '';
    out.push(noticeBlock({ code: 'replaced_facts', kind: 'info', why: `${told.text}.${rest}`, contract_version: 1 }));
  }
  const stamp = degradedStampFor('query', answer.rows, { retrieval: answer.meta });
  if (stamp) out.push(degradedStampLine(stamp));
  return out;
}

/** `search`: the same search, for words and names, with more results. `match: keyword` sends nothing to an embedding model. */
export async function runRustNextSearch(config: GBrainConfig, caller: Caller, { match, ...params }: Record<string, unknown>, pinned?: string): Promise<QueryAnswer> {
  if (match !== undefined && match !== null && match !== 'hybrid' && match !== 'keyword') throw invalid('match must be hybrid or keyword.', 'Correct match, or leave it out.');
  if (typeof params.query !== 'string' || !params.query.trim()) throw invalid('query must be some words or a name.', 'Pass the words in query.');
  return runRustNextQuery(config, caller, { ...params, limit: params.limit || DEFAULT_SEARCH_LIMIT }, pinned, match === 'keyword' ? 'keyword' : undefined);
}

export async function runRustNextQuery(config: GBrainConfig, given: Caller, params: Record<string, unknown>, pinned?: string, only?: Arms, /** For several searches with one question, which is embedded once. */ shared: { question?: Promise<Embedded> } = {}): Promise<QueryAnswer> {
  const started = performance.now();
  const engine = rustNextConfig(config);
  const p = checked(params);
  const caller = keptTo(given, params, pinned);
  const arms = only ?? armsOf(config);
  const stages = stagesOf(config);
  const days = daysOf(config, params);
  const lists = !p.text.trim();
  const reads = rerankOf(config, p.limit);
  // Nothing is sent to an embedding model for somebody who isn't in the brain, or for a source that he can't read.
  if (caller.only || 'member' in caller && caller.member !== undefined) checkKnown(caller, await ask(engine, { op: 'knows', caller }));
  const embedAt = performance.now();
  const question: Embedded = arms === 'keyword' || lists ? { column: '' } : await (shared.question ??= embedded(config, p.text));
  const embeddedAt = performance.now();
  // As on the other engines, a search by words alone sends nothing to a model, and neither does a brain without embeddings.
  const words = lists || only === 'keyword' || !canEmbed(config);
  const reranker = words ? undefined : reads;
  const readable = reranker !== undefined && await canRead(reranker);
  const search = async (rerank?: { first: number; order?: string[] }) => {
    const reply = await ask(engine, { op: 'query', caller, ask: {
      text: p.text, mode: arms, limit: p.limit, offset: p.offset, kinds: p.types, column: question.column, ...days, ...(stages ? { stages } : {}), ...(rerank ? { rerank } : {}),
      ...(question.vector ? { vector: question.vector } : {}), ...(question.missing ? { vector_missing: question.missing } : {}),
    } });
    checkKnown(caller, reply);
    return { reply, answer: reply.answer as Answer, took: reply.took_us as { vector: number; keyword: number; total: number } };
  };
  let { reply, answer, took } = await search(readable ? { first: reranker.topNIn } : undefined);
  let readMs = 0;
  const failed: Answer['degraded'] = [];
  let reranked: Reranked = { state: 'off', ...(reranker && !readable ? { why: 'no_key', model: reranker.model } : {}) };
  if (readable && answer) {
    // The model sees only what this caller's search found, and the engine puts nothing in its order that he may not read by then.
    const readAt = performance.now();
    const { order, said } = await ordered(p.text, answer.passages ?? [], reranker, failed);
    readMs = Math.round(performance.now() - readAt);
    reranked = said;
    if (order) {
      const before = took;
      ({ reply, answer, took } = await search({ first: reranker.topNIn, order }));
      took = { vector: before.vector + took.vector, keyword: before.keyword + took.keyword, total: before.total + took.total };
    }
  }
  // The engine names itself. An answer that doesn't say where it comes from isn't one.
  const from = reply.engine as { name?: string; commit?: string } | undefined;
  if (!from?.name || !from.commit || !answer) throw opError('internal_error', 'The rust-next engine sent an answer without its name and commit.', 'Check that gbrain and gbrain-engine are of the same release.');
  const degraded = answer.degraded.map(d => (d.stage === 'embed_unavailable' && d.reason === 'timeout' ? { ...d, stage: 'embed_timeout' } : d)).concat(failed);
  let rows: QueryRow[] = answer.results.map(r => {
    const alias = r.votes.every(v => v.called) ? r.votes[0]?.called : undefined;
    return {
      slug: r.citation.slug, title: r.title, type: r.type, chunk_text: r.text, score: r.score, source_id: r.citation.source, trust_tier: r.trust_tier, origin: 'unrecorded', ...(r.date ? { effective_date: r.date } : r.made ? { effective_date: r.made, effective_date_source: 'fallback' } : {}),
      citation: { source: r.citation.source, slug: r.citation.slug, revision: r.citation.revision, chunk: r.citation.chunk, part: r.citation.part, bytes: r.citation.bytes ? [r.citation.bytes.start, r.citation.bytes.end] : null },
      ...(p.full ? { chunk_index: r.citation.chunk, content_hash: r.citation.content_hash, title_matched: r.title_matched } : {}),
      ...(alias ? { matched_alias: alias } : {}),
      votes: r.votes,
    };
  });
  let budget: object | undefined;
  if (p.budget > 0) {
    const { enforceTokenBudget } = await import('../../core/search/token-budget.ts');
    const packed = enforceTokenBudget(rows as unknown as SearchResult[], p.budget);
    budget = packed.meta;
    rows = packed.results as unknown as QueryRow[];
  }
  if (p.snippet > 0) rows = (await import('../../core/search/snippet-cap.ts')).applySnippetCap(rows, p.snippet);
  const list = afterCuts(answer, rows);
  const status = (arm: 'vector' | 'keyword') => (lists || (answer.asked !== 'hybrid' && answer.asked !== arm) ? 'off' : answer.mode === 'hybrid' || answer.mode === arm ? 'ok' : 'failed');
  const gave = (arm: Vote['arm']) => rows.filter(r => (r.votes as Vote[]).some(v => v.arm === arm)).length;
  const counts = { vector: gave('vector'), keyword: gave('keyword') };
  if (!p.full && !p.explain) for (const r of rows) delete r.votes;
  const ms = (us: number) => Math.round(us / 1000);
  const took_ms = { embed: Math.round(embeddedAt - embedAt), vector: ms(took.vector), lexical: ms(took.keyword), ...(readMs > 0 ? { rerank: readMs } : {}), response: ms(took.total - took.vector - took.keyword) };
  const total = Math.round(performance.now() - started);
  const timings: SearchTimingsMeta = { total_ms: total, stages_ms: took_ms, other_ms: Math.max(0, total - Object.values(took_ms).reduce((a, b) => a + b, 0)) };
  return { rows, limit: p.limit, timings, meta: {
    engine: from, asked: answer.asked, mode: answer.mode, finished: answer.finished, ...list, degraded, vector_enabled: status('vector') === 'ok',
    ...replacedFacts(answer, rows), ...(answer.names ? { names: answer.names } : {}), rerank: reranked,
    ...(p.meta ? { arm_statuses: { vector: status('vector'), keyword: status('keyword') }, rrf: { arms: counts }, returned_count: rows.length,
      ...(question.receipt ? { query_vector: question.receipt } : {}), ...(budget ? { token_budget: budget } : {}) } : {}),
  } };
}
