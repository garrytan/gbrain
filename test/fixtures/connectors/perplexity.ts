/**
 * perplexity.ts — made-up Perplexity threads in the shapes that public tools show for the web API (see the spec targets
 * in src/core/transcripts/perplexity.ts), and a server for them. No recorded answer of a real account.
 */
import { randomUUID } from 'node:crypto';

export interface PerplexityTurn { question: string; answer?: string; /** In the order of their numbers. */ sources?: Array<{ name: string; url: string }>; status?: string; steps?: string[] }
export interface PerplexityThread { id: string; title: string; /** Epoch seconds. */ createTime: number; updateTime: number; space?: string; turns: PerplexityTurn[]; /** How the answers are sent. */ form?: 'blocks' | 'numbered' | 'steps' | 'new' }

/** An id as it stands at the end of a thread's link: 16 bytes in base64, with `.` and `_` for its last two signs. */
export const shortId = (uuid: string): string => Buffer.from(uuid.replaceAll('-', ''), 'hex').toString('base64').replaceAll('+', '.').replaceAll('/', '_').replace(/=+$/, '');
export const slugOf = (t: PerplexityThread): string => `${t.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}-${shortId(t.id)}`;
/** As the service writes a time: UTC, without saying so. */
const time = (seconds: number): string => new Date(seconds * 1000).toISOString().replace('Z', '000');
const ids = new Map<string, string>();
const idFor = (key: string): string => ids.get(key) ?? ids.set(key, randomUUID()).get(key)!;

export function perplexityEntry(t: PerplexityThread, i: number): Record<string, unknown> {
  const { question, answer, sources = [], status = 'COMPLETED', steps = [] } = t.turns[i]!, form = t.form ?? 'blocks';
  const results = sources.map(s => ({ ...s, snippet: 'A few words of the page.', meta_data: { client: 'web' } }));
  const answered = answer === undefined ? [] : form === 'numbered'
    ? [{ intended_usage: 'ask_text_0_markdown', markdown_block: { progress: 'DONE', chunks: [answer], answer } }, { intended_usage: 'web_results', web_result_block: { progress: 'DONE', web_results: results } }]
    : [{ intended_usage: form === 'new' ? 'next_year_block' : 'ask_text', [form === 'new' ? 'next_block' : 'markdown_block']: { progress: 'DONE', chunks: [answer], answer } },
      { intended_usage: 'ask_text_0_markdown', ...(form === 'new' ? {} : { markdown_block: { progress: 'DONE', chunks: [answer], answer } }) },
      { intended_usage: 'sources_answer_mode', sources_mode_block: { result_count: results.length, rows: results.map((web_result, n) => ({ web_result, status: 'selected', citation: n + 1 })) } }];
  return {
    uuid: idFor(`${t.id}:${i}:uuid`), backend_uuid: idFor(`${t.id}:${i}:backend`), context_uuid: idFor(`${t.id}:context`), status, query_str: question, thread_title: t.title, thread_url_slug: slugOf(t),
    author_id: 'owner-example', author_username: 'alice-example', read_write_token: 'made-up-token-that-must-not-be-kept',
    entry_created_datetime: time(t.createTime + i * 60), entry_updated_datetime: time(t.createTime + i * 60 + 9), updated_datetime: time(t.updateTime),
    ...(t.space ? { collection_info: { title: t.space, uuid: idFor(t.space) } } : {}),
    blocks: form === 'steps' ? [] : [{ intended_usage: 'plan', plan_block: { progress: 'DONE', steps: [{ step_type: 'SEARCH_WEB' }, ...steps.map(step_type => ({ step_type }))] } }, ...answered],
    ...(form === 'steps' ? { text: JSON.stringify([{ step_type: 'INITIAL_QUERY', content: { query: question } }, { step_type: 'FINAL', content: { answer: JSON.stringify({ answer, web_results: results }) } }]) } : {}),
  };
}

export const perplexityAnswer = (t: PerplexityThread): Record<string, unknown> => ({ status: 'success', entries: t.turns.map((_, i) => perplexityEntry(t, i)), has_next_page: false, next_cursor: null, thread_metadata: { title: t.title } });

export interface PerplexityState {
  threads: PerplexityThread[]; signedOut?: boolean; /** Answers every request of the API like this. */ refuse?: () => Response;
  /** How many threads and entries one page has, whatever was asked for. */ listPage: number; entryPage: number; paging?: 'cursor' | 'offset' | 'stuck'; listIgnoresOffset?: boolean; /** The list names a thread by the id of its first answer, as in July 2026. */ listByAnswer?: boolean; hits: string[]; cookies: string[];
}
export const perplexityState = (threads: PerplexityThread[] = []): PerplexityState => ({ threads, listPage: 20, entryPage: 10, hits: [], cookies: [] });

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export function perplexityHandler(state: PerplexityState) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    state.hits.push(url.pathname);
    state.cookies.push(req.headers.get('cookie') ?? '');
    if (url.pathname === '/api/auth/session') return state.refuse?.() ?? reply(state.signedOut ? {} : { user: { name: 'Alice Example' } });
    if (state.refuse) return state.refuse();
    if (url.pathname === '/rest/thread/list_ask_threads' && req.method === 'POST') {
      const { offset, limit } = await req.json() as { offset: number; limit: number }, from = state.listIgnoresOffset ? 0 : offset;
      const sorted = state.signedOut ? [] : [...state.threads].sort((a, b) => b.updateTime - a.updateTime);
      return reply(sorted.slice(from, from + Math.min(limit, state.listPage)).map(t => ({
        slug: state.listByAnswer ? idFor(`${t.id}:0:uuid`) : slugOf(t), uuid: idFor(`${t.id}:0:uuid`), context_uuid: idFor(`${t.id}:context`), title: t.title, query_str: t.turns[0]?.question, last_query_datetime: time(t.updateTime), total_threads: sorted.length,
      })));
    }
    const thread = state.threads.find(t => [slugOf(t), idFor(`${t.id}:0:uuid`)].some(name => url.pathname === `/rest/thread/${encodeURIComponent(name)}`));
    if (!thread) return reply({ detail: 'not found' }, 404);
    const all = perplexityAnswer(thread), entries = all.entries as unknown[], from = state.paging === 'stuck' ? 0 : Number(url.searchParams.get('cursor')?.replace('after-', '') ?? url.searchParams.get('offset') ?? 0), to = from + state.entryPage;
    return reply({ ...all, entries: entries.slice(from, to), has_next_page: to < entries.length, next_cursor: state.paging !== 'offset' && to < entries.length ? `after-${to}` : null });
  };
}
