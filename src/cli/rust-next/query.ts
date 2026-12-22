/** The `query` operation on the opt-in Rust engine: the question's embedding goes in, permitted results with citations come out. */
import { createHash } from 'node:crypto';
import type { GBrainConfig } from '../../core/config.ts';
import { dayInZone, isValidTimeZone } from '../../core/effective-date.ts';
import { opError } from '../../core/ops/contract.ts';
import { noticeBlock } from '../../core/agent-output.ts';
import { degradedStampFor, degradedStampLine } from '../../core/degraded-stamp.ts';
import type { SearchTimingsMeta } from '../../core/search/stage-timings.ts';
import type { SearchResult } from '../../core/types.ts';
import { ask, rustNextConfig } from './client.ts';

/** Who asks, as the host has verified it: the command line on the brain's own machine, a member, or nobody. Never from a request's text. */
export type Caller = { local: true } | { member?: string };
export type Arms = 'hybrid' | 'keyword' | 'vector';

const STAGES = ['links', 'names', 'time', 'beliefs'];
const DEFAULT_LIMIT = 10;
const LIMIT_MOST = 100;
const EMBED_MS = 8_000;
const RERANK_MS = 5_000;
const PARAMS = ['query', 'limit', 'offset', 'types', 'fields', 'explain', 'include_meta', 'token_budget', 'snippet_chars', 'expand'];

interface Vote { arm: 'vector' | 'keyword'; [k: string]: unknown }
interface Row {
  citation: { source: string; slug: string; revision: string; content_hash: string; chunk: number; part: string | null; bytes: { start: number; end: number } | null };
  title: string; type: string; text: string; score: number; votes: Vote[]; title_matched: boolean;
  /** The row belongs to the set the question asks for. */
  listed?: boolean;
}
/** For a question that asks for a list. Without a `set` that was checked to the end, nothing can say that these are all. */
interface List { set?: string; total?: number; shown?: number; why?: string[] }
interface Answer {
  mode: Arms | 'none'; asked: Arms; degraded: Array<{ stage: string; reason: string }>; results: Row[]; steps?: object; rerank: object;
  /** The search ran to its end. It doesn't say that everything asked for is here: `complete` does, and only a question for a list has it. */
  finished: boolean; complete?: boolean; list?: List;
}

const invalid = (message: string, suggestion: string) => opError('invalid_params', message, suggestion);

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

/** The stages after search. All run unless `search_stages` in config.json or GBRAIN_SEARCH_STAGES lists the ones that may; `none` is none. */
export function stagesOf(config: GBrainConfig, env: Record<string, string | undefined> = process.env): string[] | undefined {
  const given = env.GBRAIN_SEARCH_STAGES || (config as { search_stages?: string | string[] }).search_stages;
  if (given === undefined) return undefined;
  const names = (Array.isArray(given) ? given : given.split(',')).map(n => n.trim()).filter(Boolean);
  const unknown = names.find(n => !STAGES.includes(n) && n !== 'none');
  if (unknown !== undefined || (names.includes('none') && names.length > 1)) throw opError('config_error', `search_stages must be none, or some of ${STAGES.join(', ')}.`, 'Correct search_stages in config.json, or GBRAIN_SEARCH_STAGES.');
  return names.filter(n => n !== 'none');
}

const RERANKER = 'llama-server-reranker:';

/** `search_rerank` in config.json or GBRAIN_SEARCH_RERANK names a model that this machine serves, and it reads the first results again. Off if unset. */
export function rerankOf(config: GBrainConfig, env: Record<string, string | undefined> = process.env): { url: string; name: string; wait_ms: number } | undefined {
  const given = env.GBRAIN_SEARCH_RERANK || (config as { search_rerank?: string }).search_rerank;
  if (given === undefined || given === 'none') return undefined;
  if (typeof given !== 'string' || !given.startsWith(RERANKER) || given === RERANKER) throw opError('config_error', `search_rerank must be none, or ${RERANKER} and the name of a model.`, 'Correct search_rerank in config.json, or GBRAIN_SEARCH_RERANK.');
  const base = env.LLAMA_SERVER_RERANKER_BASE_URL || config.provider_base_urls?.['llama-server-reranker'] || 'http://127.0.0.1:8081/v1';
  return { url: `${base.replace(/\/+$/, '')}/rerank`, name: given.slice(RERANKER.length), wait_ms: RERANK_MS };
}

/** The moments at which the zone's offset changed, as [seconds since 1970, minutes ahead of UTC]. */
export function offsetsOf(timeZone: string, now: Date): Array<[number, number]> {
  if (timeZone === 'UTC') return [];
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const at = (minute: number) => {
    const parts = Object.fromEntries(format.formatToParts(minute * 60_000).map(p => [p.type, +p.value]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!) / 60_000 - minute;
  };
  const [first, last, month] = [Date.UTC(1970, 0, 1) / 60_000, Math.floor(now.getTime() / 60_000) + 366 * 1440, 30 * 1440];
  const out: Array<[number, number]> = [[first * 60, at(first)]];
  for (let from = first; from < last; from += month) {
    let [low, high] = [from, from + month];
    const [before, after] = [at(low), at(high)];
    if (before === after) continue;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (at(middle) === before) low = middle; else high = middle;
    }
    out.push([high * 60, after]);
  }
  return out;
}

/** "Last year" needs the caller's day. GBRAIN_SEARCH_NOW stands in for the clock when a question has to be asked again as of then. */
function clock(config: GBrainConfig): { today: string; zone: Array<[number, number]> } {
  const given = process.env.GBRAIN_SEARCH_NOW;
  const now = given ? new Date(given) : new Date();
  if (Number.isNaN(now.getTime())) throw opError('config_error', 'GBRAIN_SEARCH_NOW must be a date and time.', 'Use a form like 2026-01-31T00:00:00Z.');
  const timeZone = (config as { timezone?: string }).timezone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw opError('config_error', 'timezone must be the name of a time zone.', 'Correct timezone in config.json, for example "Europe/Lisbon".');
  return { today: dayInZone(now, timeZone), zone: offsetsOf(timeZone, now) };
}

function checked(params: Record<string, unknown>) {
  const given = Object.keys(params).filter(k => params[k] !== undefined && params[k] !== null);
  const unknown = given.filter(k => !PARAMS.includes(k));
  if (params.expand === true) unknown.push('expand: true');
  if (unknown.length > 0) throw invalid(`The rust-next engine doesn't support ${unknown.join(', ')} yet.`, `Leave it out. Supported: ${PARAMS.join(', ')}.`);
  const text = params.query;
  if (typeof text !== 'string' || !text.trim()) throw invalid('query must be a question or some words.', 'Pass the question in query.');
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
  const fields = params.fields ?? 'lean';
  if (fields !== 'lean' && fields !== 'full') throw invalid('fields must be lean or full.', 'Correct fields.');
  return {
    text, types: types as string[], full: fields === 'full', explain: flag('explain'), meta: params.include_meta === undefined || flag('include_meta'),
    limit: whole('limit', LIMIT_MOST, DEFAULT_LIMIT) || DEFAULT_LIMIT, offset: whole('offset', 10 * LIMIT_MOST, 0),
    budget: whole('token_budget', 1_000_000, 0), snippet: whole('snippet_chars', 1_000_000, 0),
  };
}

interface Embedded { vector?: number[]; column: string; missing?: 'no_provider' | 'embedding_disabled' | 'provider_error' | 'timeout'; receipt?: object }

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
  /** False if the caller names a member the brain doesn't have, or a disabled one. It got nothing. */
  callerKnown: boolean;
  limit: number;
  timings: SearchTimingsMeta;
}

/** `complete` and `list` for what is left of the answer once the token budget and the snippet length have cut it. */
function afterCuts(answer: Answer, found: QueryRow[], rows: QueryRow[], listed: (r: QueryRow) => boolean, shortened: boolean): { complete?: boolean; list?: List } {
  if (answer.complete === undefined) return {};
  const wanted = found.filter(listed);
  const left = new Map(rows.map(r => [r.citation, r.chunk_text]));
  const why = [...(answer.list?.why ?? [])];
  if (shortened || wanted.some(r => !left.has(r.citation))) why.push('token_budget');
  // Where the items are the pages themselves, a shortened passage hides none of them.
  if (!shortened && !answer.list?.set && wanted.some(r => left.has(r.citation) && left.get(r.citation) !== r.chunk_text)) why.push('snippet_chars');
  const shown = answer.list?.shown === undefined ? {} : { shown: new Set(rows.filter(listed).map(r => `${r.source_id}\n${r.slug}`)).size };
  return { complete: answer.complete && why.length === 0, list: { ...answer.list, ...shown, ...(why.length > 0 ? { why } : {}) } };
}

const LEFT_OUT: Record<string, (p: { limit: number }) => string> = {
  limit: p => `the limit of ${p.limit} left out pages that fit (ask again with a higher limit, up to ${LIMIT_MOST}, or with an offset)`,
  offset: () => 'the results before the offset are not here',
  token_budget: () => 'the token budget left some out (ask again with a higher token_budget)',
  snippet_chars: () => 'passages were cut short (ask again with snippet_chars 0)',
  other_passages: () => 'a page shown here has another passage that fits',
  quarantined_pages: () => 'some pages are quarantined and never shown',
  meetings_in_other_pages: () => 'notes of another type record meetings too',
  not_finished: () => 'the search did not finish',
  undated_pages: () => 'some pages have no date, so they could belong here',
  no_checked_set: () => 'these are the best matches, and a search cannot show that there are no others',
};

/** What an agent must read next to the results. Most of them never show `_meta` to the model. */
export function noticesOf(answer: QueryAnswer): string[] {
  const { complete, list } = answer.meta as { complete?: boolean; list?: List };
  const out: string[] = [];
  if (complete !== undefined) {
    const why = complete ? `This is the whole list: all ${list?.total} of the ${list?.set}.`
      : `This may not be the whole list: ${(list?.why ?? []).map(w => LEFT_OUT[w]?.(answer) ?? w).join('; ')}. Say so if you answer from it.`;
    out.push(noticeBlock({ code: 'list_coverage', kind: 'info', why, contract_version: 1 }));
  }
  const stamp = degradedStampFor('query', answer.rows, { retrieval: answer.meta });
  if (stamp) out.push(degradedStampLine(stamp));
  return out;
}

export async function runRustNextQuery(config: GBrainConfig, caller: Caller, params: Record<string, unknown>): Promise<QueryAnswer> {
  const started = performance.now();
  const engine = rustNextConfig(config);
  const p = checked(params);
  const arms = armsOf(config);
  const stages = stagesOf(config);
  const when = clock(config);
  const rerank = rerankOf(config);
  const question: Embedded = arms === 'keyword' ? { column: '' } : await embedded(config, p.text);
  const embeddedAt = performance.now();
  const reply = await ask(engine, { op: 'query', caller, ask: {
    text: p.text, mode: arms, limit: p.limit, offset: p.offset, kinds: p.types, column: question.column, ...when, ...(stages ? { stages } : {}), ...(rerank ? { rerank } : {}),
    ...(question.vector ? { vector: question.vector } : {}), ...(question.missing ? { vector_missing: question.missing } : {}),
  } });
  const answer = reply.answer as Answer;
  const took = reply.took_us as { vector: number; keyword: number; total: number };
  // The engine names itself. An answer that doesn't say where it comes from isn't one.
  const from = reply.engine as { name?: string; commit?: string } | undefined;
  if (!from?.name || !from.commit || !answer) throw opError('internal_error', 'The rust-next engine sent an answer without its name and commit.', 'Check that gbrain and gbrain-engine are of the same release.');
  const degraded = answer.degraded.map(d => (d.stage === 'embed_unavailable' && d.reason === 'timeout' ? { ...d, stage: 'embed_timeout' } : d));
  const listed = new Set<unknown>();
  let rows: QueryRow[] = answer.results.map(r => {
    const row = {
      slug: r.citation.slug, title: r.title, type: r.type, chunk_text: r.text, score: r.score, source_id: r.citation.source,
      citation: { source: r.citation.source, slug: r.citation.slug, revision: r.citation.revision, chunk: r.citation.chunk, part: r.citation.part, bytes: r.citation.bytes ? [r.citation.bytes.start, r.citation.bytes.end] : null },
      ...(p.full ? { chunk_index: r.citation.chunk, content_hash: r.citation.content_hash, title_matched: r.title_matched } : {}),
      votes: r.votes,
    };
    if (r.listed || !answer.list?.set) listed.add(row.citation);
    return row;
  });
  const found = rows;
  let budget: object | undefined;
  if (p.budget > 0) {
    const { enforceTokenBudget } = await import('../../core/search/token-budget.ts');
    const packed = enforceTokenBudget(rows as unknown as SearchResult[], p.budget);
    budget = packed.meta;
    rows = packed.results as unknown as QueryRow[];
  }
  if (p.snippet > 0) rows = (await import('../../core/search/snippet-cap.ts')).applySnippetCap(rows, p.snippet);
  const list = afterCuts(answer, found, rows, r => listed.has(r.citation), (budget as { truncated?: boolean } | undefined)?.truncated === true);
  const status = (arm: 'vector' | 'keyword') => (answer.asked !== 'hybrid' && answer.asked !== arm ? 'off' : answer.mode === 'hybrid' || answer.mode === arm ? 'ok' : 'failed');
  const gave = (arm: Vote['arm']) => rows.filter(r => (r.votes as Vote[]).some(v => v.arm === arm)).length;
  const counts = { vector: gave('vector'), keyword: gave('keyword') };
  if (!p.full && !p.explain) for (const r of rows) delete r.votes;
  const ms = (us: number) => Math.round(us / 1000);
  const took_ms = { embed: Math.round(embeddedAt - started), vector: ms(took.vector), lexical: ms(took.keyword), response: ms(took.total - took.vector - took.keyword) };
  const total = Math.round(performance.now() - started);
  const timings: SearchTimingsMeta = { total_ms: total, stages_ms: took_ms, other_ms: Math.max(0, total - Object.values(took_ms).reduce((a, b) => a + b, 0)) };
  return { rows, limit: p.limit, callerKnown: reply.caller_known === true, timings, meta: {
    engine: from, asked: answer.asked, mode: answer.mode, finished: answer.finished, ...list, degraded, vector_enabled: status('vector') === 'ok',
    ...(answer.steps ? { steps: answer.steps } : {}), rerank: answer.rerank,
    ...(p.meta ? { arm_statuses: { vector: status('vector'), keyword: status('keyword') }, rrf: { arms: counts }, returned_count: rows.length,
      ...(question.receipt ? { query_vector: question.receipt } : {}), ...(budget ? { token_budget: budget } : {}) } : {}),
  } };
}
