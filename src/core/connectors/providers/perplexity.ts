/**
 * providers/perplexity.ts — the Perplexity live connector.
 *
 * Reads the user's OWN threads from perplexity.ai's web API with the browser session's cookie, and spools them in the
 * service's own shape, which `src/core/transcripts/perplexity.ts` reads.
 *
 * Endpoints (provisional — see PERPLEXITY_WEB_API_SPEC_TARGET):
 *   GET  /api/auth/session                 → {user: {...}} while signed in, {} once not
 *   POST /rest/thread/list_ask_threads     → [{slug, uuid, context_uuid, title, last_query_datetime, ...}], newest first
 *   GET  /rest/thread/{slug or id}         → {entries: [...], has_next_page, next_cursor}
 *
 * The list answers somebody who is signed out with an empty one, so each run asks for the session first. A list or a thread
 * that says it goes on but brings nothing new is an error, never a shorter history. Only the library's own list is read:
 * a shared Space also holds threads of other people. A thread's Space is named in the thread itself.
 */

import type { HostSpecTarget } from '../../bootstrap/host-specs.ts';
import { perplexityThreadId, perplexityThreadIds, perplexityTime, savedThread } from '../../transcripts/perplexity.ts';
import { ConnectorAuthError, probeFailure, type ConnectorClient } from '../client.ts';
import { connectorRef, connectorRefArgs } from '../config-keys.ts';
import type { ChatHistoryProvider, ConnectorCredential, ConversationStub, ProbeResult } from '../types.ts';

export const PERPLEXITY_BASE_URL = 'https://www.perplexity.ai';

const NOTICE = "Perplexity has no official way to do this, and its terms don't allow reading it with automatic tools, so it is your decision.";

export const PERPLEXITY_WEB_API_SPEC_TARGET: HostSpecTarget = {
  id: 'perplexity-web-api-2027-01',
  status: 'provisional',
  verifiedAt: '2027-01-02',
  references: [
    'https://github.com/osedlacek/perplexport (list and paged thread answer, July 2026)',
    'https://github.com/HassanAliMAli/PerplexPorter',
    'https://pplx.iekseng.com/reference/api/api-rest-endpoints/',
    'test/fixtures/connectors/perplexity.ts',
  ],
  note:
    'Cookie-auth (__Secure-next-auth.session-token). The list takes {limit, offset, ascending, search_term, exclude_asi} and ' +
    'answers an array or one under `threads`. A thread is paged by next_cursor, or by offset when there is none. ' +
    'PROVISIONAL: undocumented, shapes from public tools, not probed live in this repo; a changed shape is an error.',
};

const SESSION_COOKIE = '__Secure-next-auth.session-token';
const API = 'version=2.18&source=default';
const LIST_LIMIT = 100;
const ENTRY_LIMIT = 100;
const MAX_PAGES = 500; // of the list, and of one thread; a history cut there is never taken for complete

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);

async function requireSession(client: ConnectorClient, signal?: AbortSignal): Promise<void> {
  const session = await client.fetchJSON<unknown>('/api/auth/session', { signal });
  if (!isRow(session) || !isRow(session.user)) throw new ConnectorAuthError('perplexity: the session is signed out (/api/auth/session names no user)');
}

async function listPage(client: ConnectorClient, offset: number, limit: number, signal?: AbortSignal): Promise<Row[]> {
  const answer = await client.postJSON<unknown>(`/rest/thread/list_ask_threads?${API}`, { limit, offset, ascending: false, search_term: '', exclude_asi: false }, { signal });
  const rows = Array.isArray(answer) ? answer : isRow(answer) ? answer.threads : null;
  if (!Array.isArray(rows)) throw new Error('perplexity: the thread list is not in a known form (shape drift)');
  return rows.filter(isRow);
}

function stubOf(row: Row): ConversationStub {
  const id = perplexityThreadId(row), slug = [row.slug, row.thread_url_slug, row.uuid, id].find((v): v is string => typeof v === 'string' && !!v);
  if (!id || !slug) throw new Error('perplexity: a listed thread has no id (shape drift)');
  const title = [row.title, row.query_str].find((v): v is string => typeof v === 'string' && !!v.trim());
  return { id, otherIds: perplexityThreadIds([row]).filter(other => other !== id), ...(title ? { title } : {}), updatedAt: perplexityTime(row.last_query_datetime) || perplexityTime(row.updated_datetime), orgId: slug };
}

export const perplexityProvider: ChatHistoryProvider = {
  name: 'perplexity',
  spoolFormat: 'perplexity',
  strategies: ['browser-session'],
  specTarget: PERPLEXITY_WEB_API_SPEC_TARGET,
  baseUrl: PERPLEXITY_BASE_URL,
  notice: NOTICE,
  whenBlocked: 'save the threads from your own browser with the script in docs/guides/chat-connectors.md#perplexity + `gbrain transcripts ingest`',
  /** A thread is asked for by the name in its link (`orgId`), which its id can't be turned back into. */
  routesByOrg: true,

  async authHeaders(cred: ConnectorCredential): Promise<Record<string, string>> {
    if (!cred.cookie) return {};
    return { cookie: /^[\w.-]+=/.test(cred.cookie) ? cred.cookie : `${SESSION_COOKIE}=${cred.cookie}` };
  },

  async probe(client: ConnectorClient, signal?: AbortSignal): Promise<ProbeResult> {
    try {
      await requireSession(client, signal);
      await listPage(client, 0, 1, signal);
      return { ok: true };
    } catch (e) {
      const failed = probeFailure(e);
      return failed.kind === 'network' && failed.detail.includes('shape drift') ? { ...failed, kind: 'drift' } : failed;
    }
  },

  async *listConversations(client: ConnectorClient, opts: { signal?: AbortSignal; stopBefore?: string } = {}): AsyncGenerator<ConversationStub> {
    await requireSession(client, opts.signal);
    const seen = new Set<string>();
    let first: string | undefined;
    for (let page = 0, offset = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error(`perplexity: list hit the ${MAX_PAGES}-page cap; refusing to treat a truncated list as complete`);
      const rows = await listPage(client, offset, LIST_LIMIT, opts.signal);
      if (!rows.length) return;
      const stubs = rows.map(stubOf);
      if (page && stubs[0]!.id === first) throw new Error('perplexity: the thread list ignores its offset; refusing to treat a truncated list as complete');
      first ??= stubs[0]!.id;
      for (const stub of stubs) {
        if (seen.has(stub.id)) continue;
        seen.add(stub.id);
        if (!opts.stopBefore || !stub.updatedAt || stub.updatedAt > opts.stopBefore) yield stub;
      }
      if (opts.stopBefore && stubs.every(({ updatedAt }) => updatedAt && updatedAt <= opts.stopBefore!)) return;
      offset += rows.length;
    }
  },

  async fetchConversation(client: ConnectorClient, id: string, opts: { signal?: AbortSignal; orgId?: string } = {}): Promise<Record<string, unknown>> {
    const entries: Row[] = [], seen = new Set<unknown>();
    let thread: Row | null = null, next = 'offset=0';
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error(`perplexity: thread ${id} hit the ${MAX_PAGES}-page cap; refusing to treat a truncated thread as complete`);
      const answer = await client.fetchJSON<unknown>(
        `/rest/thread/${encodeURIComponent(opts.orgId ?? id)}?${API}&with_parent_info=true&with_schematized_response=true&from_first=true&limit=${ENTRY_LIMIT}&${next}`, { signal: opts.signal });
      if (!isRow(answer) || !Array.isArray(answer.entries)) throw new Error(`perplexity: thread ${id} has no entries (shape drift)`);
      thread ??= answer;
      const fresh = answer.entries.filter(isRow).filter(entry => {
        const key = entry.backend_uuid ?? entry.uuid ?? JSON.stringify(entry);
        return !seen.has(key) && seen.add(key);
      });
      entries.push(...fresh);
      if (answer.has_next_page !== true) break;
      if (!fresh.length) throw new Error(`perplexity: thread ${id} says it goes on but brings nothing new; refusing to treat a truncated thread as complete`);
      next = typeof answer.next_cursor === 'string' && answer.next_cursor ? `cursor=${encodeURIComponent(answer.next_cursor)}` : `offset=${entries.length}`;
    }
    const saved = savedThread(id, thread, entries);
    if (!saved) throw new Error(`perplexity: thread ${id} has no answer in a known form (shape drift)`);
    return saved;
  },

  sessionInstructions(account?: string): string {
    return [
      'Connect Perplexity with your browser session cookie:',
      '  1. Open https://www.perplexity.ai in a browser where you are logged in.',
      `  2. Open DevTools → Application → Cookies → www.perplexity.ai; copy the value of \`${SESSION_COOKIE}\`.`,
      `  3. Run: gbrain connectors auth ${connectorRefArgs(connectorRef('perplexity', account)).join(' ')} --cookie -   (paste \`${SESSION_COOKIE}=<value>\`, then Ctrl-D)`,
      '',
      NOTICE,
      'GBrain reads only your own threads, slowly, one request at a time.',
      'Your cookie is stored only on this machine, always encrypted, and is sent only to perplexity.ai. If a sync is blocked, save',
      'the threads from your browser instead (docs/guides/chat-connectors.md#perplexity) and run `gbrain transcripts ingest <file>`.',
    ].join('\n');
  },
};
