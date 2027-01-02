/**
 * perplexity.ts — Perplexity threads as its own web app reads them.
 *
 * A file holds one answer of `GET /rest/thread/<id>` or an array of them: `{entries: [...]}`, one entry per question. The
 * live connector (`../connectors/providers/perplexity.ts`) spools the same shape, shortened by `savedThread`. Perplexity's
 * own account export has no published format; when somebody shows one, it is read here too.
 *
 * Each question gives up to three messages: the question, the answer, and the sources of the answer with their links. The
 * sources are a message of their own because many older pages have the answer without them: then only they are missing.
 */

import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { foundChatId } from './chat-id.ts';
import { loadExportConversations } from './export-json.ts';
import type { FileDiagnostics, ParsedSession, ParseSessionsOpts, TranscriptAdapter, TranscriptMessage } from './types.ts';

export const PERPLEXITY_THREAD_SPEC_TARGET: HostSpecTarget = {
  id: 'perplexity-thread-2027-01',
  status: 'provisional',
  verifiedAt: '2027-01-02',
  references: [
    'https://github.com/leonid-shevtsov/perplexport (types of the thread answer)',
    'https://github.com/osedlacek/perplexport (paged thread answer, July 2026)',
    'https://github.com/HassanAliMAli/PerplexPorter (answers in `text` steps)',
    'test/fixtures/connectors/perplexity.ts',
  ],
  note:
    'entries[]: query_str, thread_title, thread_url_slug, uuid, backend_uuid, context_uuid, entry_created_datetime and ' +
    'entry_updated_datetime (UTC without a zone), and the answer either in blocks[] (ask_text.markdown_block.answer, sources in ' +
    'sources_answer_mode.sources_mode_block.rows[] with their number in `citation`, or web_results.web_result_block.web_results[] ' +
    'in order) or as JSON steps in `text` (FINAL.content.answer). PROVISIONAL: undocumented, from public tools, not probed live.',
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const inside = (v: unknown, key: string): Json => (isObject(v) && isObject(v[key]) ? v[key] : {});
const json = (v: unknown): unknown => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };

/** Perplexity writes its times in UTC and leaves the zone out. Empty for anything that is no time. */
export function perplexityTime(v: unknown): string {
  const ms = typeof v === 'string' && v.trim() ? Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(v.trim()) || !/\d[T ]\d/.test(v) ? v : `${v.trim()}Z`) : NaN;
  return Number.isNaN(ms) ? '' : new Date(ms).toISOString();
}

/** What a thread is called in the brain. Its link names it in one of two ways, which both stand for the same id. */
export function perplexityThreadId(row: Json): string | null {
  const slug = text(row.thread_url_slug) || text(row.slug);
  return foundChatId(slug) ?? (text(row.context_uuid).toLowerCase() || text(row.backend_uuid).toLowerCase() || text(row.uuid).toLowerCase() || slug || null);
}
const ID_KEYS = ['thread_url_slug', 'slug', 'uuid', 'backend_uuid', 'context_uuid', 'frontend_uuid', 'frontend_context_uuid'] as const;
/** Every id the rows give the thread: an older export may have kept any of them. */
export const perplexityThreadIds = (rows: readonly Json[]): string[] => [...new Set(rows.flatMap(row => ID_KEYS.flatMap(key => foundChatId(text(row[key])) ?? [])))];

interface Source { number?: number; name: string; url: string }
interface Answer { text: string; sources: Source[] }

const sourceOf = (row: Json, number?: unknown): Source => ({ name: text(row.name) || text(row.title), url: text(row.url), ...(Number.isInteger(number) && Number(number) > 0 ? { number: Number(number) } : {}) });
const inOrder = (rows: unknown): Source[] => objects(rows).map((row, i) => sourceOf(row, i + 1));

/** The steps an older answer keeps as JSON in `text`. */
const stepsOf = (entry: Json): Json[] => objects(json(entry.text));
const contentOf = (entry: Json, type: string): Json => inside(stepsOf(entry).findLast(step => step.step_type === type), 'content');

function answerOf(entry: Json): Answer {
  const blocks = objects(entry.blocks);
  const markdown = blocks.flatMap(block => {
    const { answer, chunks } = inside(block, 'markdown_block'), said = text(answer) || (Array.isArray(chunks) ? text(chunks.filter(c => typeof c === 'string').join('')) : '');
    return said ? [{ usage: text(block.intended_usage), said }] : [];
  });
  // `ask_text` is the whole answer; the numbered ones are its pieces.
  const whole = markdown.find(({ usage }) => usage === 'ask_text') ?? null;
  const final = contentOf(entry, 'FINAL'), old = json(final.answer);
  const said = whole?.said || markdown.filter(({ usage }) => /^ask_text_\d+_markdown$/.test(usage)).map(({ said }) => said).join('\n\n')
    || (isObject(old) ? text(old.answer) : text(final.answer)) || text(contentOf(entry, 'LLM_RESPONSE').response);
  const numbered = blocks.flatMap(block => objects(inside(block, 'sources_mode_block').rows)).map(row => sourceOf(inside(row, 'web_result'), row.citation));
  const sources = [numbered, ...blocks.map(block => inOrder(inside(block, 'web_result_block').web_results)), inOrder(isObject(old) ? old.web_results : null), inOrder(final.web_results)].find(found => found.length) ?? [];
  // Headings link to a follow-up question inside Perplexity, which is no address anywhere else.
  return { text: said.replace(/\[([^\]\n]*)\]\(pplx:\/\/[^)\s]*\)/g, '$1'), sources };
}

const LINK = /^https?:\/\/\S+$/i;
/** The sources the answer cites by number; every one when it cites none or one that isn't there. */
function sourcesMessage({ text: answer, sources }: Answer): { text: string; links: string[] } | null {
  const cited = new Set([...answer.matchAll(/\[(\d{1,3})\](?!\()/g)].map(m => Number(m[1])));
  const numbers = new Set(sources.map(({ number }) => number));
  const shown = cited.size && [...cited].every(n => numbers.has(n)) ? sources.filter(({ number }) => cited.has(number!)) : sources;
  const lines = [...new Set(shown.filter(({ name, url }) => name || url).sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || 0)
    .map(({ number, name, url }) => `- ${number ? `[${number}] ` : ''}${[name.replace(/\s+/g, ' '), LINK.test(url) ? url : ''].filter(Boolean).join(': ')}`))];
  return lines.length ? { text: `Sources:\n${lines.join('\n')}`, links: [...new Set(shown.map(({ url }) => url).filter(url => LINK.test(url)))] } : null;
}

/** An answer in a form this reader doesn't know. Its question is kept, and the page says what is missing. */
export const ANSWER_NOT_READ = '(GBrain could not read this answer. It is still in Perplexity.)';
/** An entry that Perplexity says was broken off has no answer to miss. */
const finished = (entry: Json) => !text(entry.status) || /^completed$/i.test(text(entry.status));

/** The step names of an entry, which show when an answer used a connected tool. */
const stepTypes = (entry: Json): string[] => [...new Set([...(Array.isArray(entry.step_types) ? entry.step_types : []), ...stepsOf(entry).map(step => step.step_type),
  ...objects(entry.blocks).flatMap(block => objects(inside(block, 'plan_block').steps).map(step => step.step_type))].filter((type): type is string => typeof type === 'string'))];

const KEPT = [...ID_KEYS, 'status', 'query_str', 'thread_title', 'entry_created_datetime', 'entry_updated_datetime', 'updated_datetime', 'author_id', 'author_username'] as const;
const KEPT_BLOCKS = ['markdown_block', 'sources_mode_block', 'web_result_block'] as const;

/**
 * The thread as it is kept until it is imported: what this adapter reads, without the access tokens and picture addresses
 * that the service sends along. Null when it holds no answer in a form known here.
 */
export function savedThread(id: string, thread: Json, entries: readonly Json[]): Json | null {
  if (!entries.length || entries.some(finished) && !entries.some(entry => answerOf(entry).text)) return null;
  return {
    thread_id: id,
    entries: entries.map(entry => ({
      ...Object.fromEntries(KEPT.flatMap(key => (entry[key] === undefined ? [] : [[key, entry[key]]]))),
      step_types: stepTypes(entry),
      blocks: objects(entry.blocks).flatMap(block => KEPT_BLOCKS.flatMap(key => (isObject(block[key]) ? [{ intended_usage: block.intended_usage, [key]: block[key] }] : []))),
      ...(stepsOf(entry).length ? { text: JSON.stringify(stepsOf(entry).filter(step => step.step_type === 'FINAL' || step.step_type === 'LLM_RESPONSE')) } : {}),
    })),
    title: titleOf(thread, entries),
    space: spaceOf(thread, entries),
  };
}

const titleOf = (thread: Json, entries: readonly Json[]): string => text(inside(thread, 'thread_metadata').title) || text(thread.title) || entries.map(entry => text(entry.thread_title)).find(Boolean) || '';
const spaceOf = (thread: Json, entries: readonly Json[]): string => text(thread.space) || [thread, ...entries].map(from => text(inside(from, 'collection_info').title) || text(inside(from, 'collection').title)).find(Boolean) || '';

export const perplexityAdapter: TranscriptAdapter = {
  format: 'perplexity',
  specTarget: PERPLEXITY_THREAD_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    // A key, not the same words quoted in a message: those have a backslash before each quote mark.
    const head = sample.toString('utf8');
    return path.endsWith('.json') && /(?<!\\)"entries"\s*:/.test(head) && /(?<!\\)"(?:query_str|thread_url_slug|backend_uuid)"\s*:/.test(head);
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const { data, bytes } = loadExportConversations(path, { maxBytes: opts.maxBytes, label: 'perplexity', one: thread => Object.hasOwn(thread, 'entries') });
    let sessions = 0;
    for (const thread of objects(data)) {
      const entries = objects(thread.entries), people = new Set(entries.map(entry => text(entry.author_id) || text(entry.author_username)).filter(Boolean));
      const messages: TranscriptMessage[] = [];
      for (const entry of entries) {
        const timestamp = perplexityTime(entry.entry_created_datetime) || perplexityTime(entry.entry_updated_datetime) || perplexityTime(entry.updated_datetime);
        const question = text(entry.query_str) || text(contentOf(entry, 'INITIAL_QUERY').query), answer = answerOf(entry);
        if (question) messages.push({ role: 'user', timestamp, text: question, ...(people.size > 1 && text(entry.author_username) ? { speaker: text(entry.author_username) } : {}) });
        if (!answer.text && !finished(entry)) continue;
        messages.push({ role: 'assistant', timestamp, text: answer.text || ANSWER_NOT_READ });
        const sources = sourcesMessage(answer);
        if (sources) messages.push({ role: 'assistant', timestamp, text: sources.text, ...(sources.links.length ? { sources: sources.links } : {}) });
      }
      if (!messages.some(m => m.text !== ANSWER_NOT_READ)) continue;
      const title = titleOf(thread, entries), space = spaceOf(thread, entries), slug = text(entries[0]?.thread_url_slug);
      const sessionId = text(thread.thread_id) || perplexityThreadId(entries[0]!) || `perplexity-fallback-${title}-${messages[0]!.timestamp}-${sessions}`;
      sessions++;
      yield {
        // Answers of a connected tool aren't in the thread, so text from a library can't be looked for in them.
        ...(entries.some(entry => stepTypes(entry).some(type => /mcp|connector|tool/i.test(type))) ? { unchecked: { always: false, safeId: sessionId } } : {}),
        meta: {
          harness: 'perplexity',
          sessionId,
          otherIds: perplexityThreadIds(entries).filter(id => id !== sessionId),
          title: title || undefined,
          startedAt: messages[0]!.timestamp || undefined,
          raw: {
            conversation_id: sessionId,
            ...(slug ? { url: `https://www.perplexity.ai/search/${slug}` } : {}),
            ...(space ? { space } : {}),
            title,
            source_path: path,
          },
          ...(people.size > 1 ? {} : { ownerBasis: 'export_user' as const }),
        },
        messages,
      };
    }
    return {
      bytesRead: bytes, skippedLines: 0, truncated: false, sessions,
      zeroSessionsReason: sessions === 0 ? 'no threads with questions or answers' : undefined,
    };
  },
};
