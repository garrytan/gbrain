/**
 * providers/chatgpt.ts — the ChatGPT live connector.
 *
 * Fetches the user's OWN conversation history from chatgpt.com's web backend
 * using their session credential, normalized to the EXACT shape the existing
 * `chatgpt-export` transcript adapter parses (top-level array of
 * `{conversation_id, title, create_time, update_time, current_node, mapping}`),
 * so ingest, redaction, slugging, and idempotency are 100% reused.
 *
 * Endpoints (provisional — see CHATGPT_BACKEND_API_SPEC_TARGET):
 *   GET /api/auth/session                      cookie → {accessToken, expires}
 *   GET /backend-api/conversations?offset&limit&order[&is_archived]  → {items,total,offset,limit}
 *   GET /backend-api/gizmos/snorlax/sidebar?cursor         → the user's Projects, {items, cursor}
 *   GET /backend-api/gizmos/{id}/conversations?cursor&limit → one Project's chats, {items, cursor}
 *   GET /backend-api/conversation/{id}         → export-shaped conversation
 *
 * The durable credential is the raw Cookie header; the accessToken is a
 * ~week-lived bearer re-minted from the cookie on 401 (refreshAccessToken),
 * through the shared client (#7515).
 */

import type { HostSpecTarget } from '../../bootstrap/host-specs.ts';
import { ConnectorHttpError, ConnectorRunLimitError, probeFailure } from '../client.ts';
import type { ConnectorClient } from '../client.ts';
import type {
  ChatHistoryProvider,
  ConnectorCredential,
  ConversationStub,
  OAuthPkceConfig,
  ProbeResult,
} from '../types.ts';

export const CHATGPT_BASE_URL = 'https://chatgpt.com';

export const CHATGPT_BACKEND_API_SPEC_TARGET: HostSpecTarget = {
  id: 'chatgpt-backend-api-2026-08',
  status: 'provisional',
  verifiedAt: '2026-08-25',
  references: [
    'chatgpt.com web app backend-api (undocumented): /api/auth/session, /backend-api/conversations, /backend-api/conversation/{id}',
    'Projects: pionxzh/chatgpt-exporter issue #426 and its src/api.ts (/backend-api/gizmos/snorlax/sidebar, /backend-api/gizmos/{id}/conversations)',
    'src/core/transcripts/chatgpt-export.ts (the export shape this normalizes to)',
    'test/fixtures/connectors/chatgpt-*.json',
  ],
  note:
    'Cookie-auth web backend. /api/auth/session returns {accessToken, expires}. ' +
    '/backend-api/conversations?offset&limit&order=updated returns ' +
    '{items:[{id,title,create_time,update_time}], total, offset, limit}; an ' +
    'is_archived=true variant lists archived threads (SECOND pass). ' +
    'The main list leaves out every chat of a pinned Project without saying so; each Project lists its own chats by cursor (THIRD pass). ' +
    '/backend-api/conversation/{id} returns the export-shaped {mapping, current_node, ...}. ' +
    'PROVISIONAL: shapes assembled from public documentation + the export ' +
    'adapter fixtures, not probed against a live account in this repo; the ' +
    'drift alarm (list parses but has no items array; detail has no mapping) is ' +
    'the runtime backstop, and the Cloudflare fingerprint 403 may block ' +
    'server-side fetch entirely (Phase 0 spike gate).',
};

/** OAuth PKCE against auth.openai.com — best-effort/forward-compat only (--try-oauth). */
export const CHATGPT_OAUTH: OAuthPkceConfig = {
  authorizeUrl: 'https://auth.openai.com/oauth/authorize',
  tokenUrl: 'https://auth.openai.com/oauth/token',
  clientId: 'app_gbrain_connector',
  scopes: ['openid', 'profile', 'offline_access'],
  redirectPort: 1455,
};

const LIST_PAGE_LIMIT = 28; // the UI's max page size; a longer page is truncated to it (#7515)
const MAX_LIST_PAGES = 500; // safety cap PER PASS; never treat a truncated list as complete
const PROJECT_PAGE_LIMIT = 50; // the web app's page size for one Project's chats

interface SessionResponse {
  accessToken?: string;
  expires?: string;
}
interface ListItem {
  id?: string;
  title?: string;
  create_time?: number | string;
  update_time?: number | string;
}
interface ListResponse {
  items?: ListItem[];
  total?: number;
  offset?: number;
  limit?: number;
}

/** Normalize an epoch-seconds float OR an ISO string to a Z-form ISO string. */
export function toIso(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return new Date(Math.round(v * 1000)).toISOString();
  }
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return '';
}

/**
 * One offset-paginated list pass (normal or archived). Yields stubs
 * newest-first; breaks early once a stub is at/before `stopBefore` (the
 * watermark minus the trailing window) since `order=updated` guarantees the
 * rest are older.
 *
 * C-18: the ordering is live. A conversation archived or deleted mid-walk
 * shifts every later item to a lower offset, so the next page would start one
 * item late; when `total` shrinks the walk steps back by the shrinkage and
 * re-reads. `seen` (shared across passes) yields each id once, so an item
 * that shifted the other way, or moved to the archived pass, is not repeated.
 */
async function* listPass(
  client: ConnectorClient,
  archived: boolean,
  stopBefore: string | undefined,
  seen: Set<string>,
  signal?: AbortSignal,
): AsyncGenerator<ConversationStub> {
  let offset = 0;
  let pages = 0;
  let lastTotal: number | undefined;
  for (;;) {
    const q = new URLSearchParams({
      offset: String(offset),
      limit: String(LIST_PAGE_LIMIT),
      order: 'updated',
    });
    if (archived) q.set('is_archived', 'true');
    const res = await client.fetchJSON<ListResponse>(`/backend-api/conversations?${q.toString()}`, { signal });
    // Drift guard (§2B): a body that parses but lacks the items array must abort
    // the pass, never be treated as "no more" (that would silently truncate).
    if (!res || !Array.isArray(res.items)) {
      throw new Error(
        `chatgpt: conversations list${archived ? ' (archived)' : ''} returned no items array (shape drift)`,
      );
    }
    // #7515: a page longer than asked for is cut to the page size and the walk continues from there. One that also
    // brings nothing new is ignoring offset, and truncating it would silently drop the rest.
    const items = res.items.slice(0, LIST_PAGE_LIMIT);
    const overLong = res.items.length > LIST_PAGE_LIMIT;
    const total = typeof res.total === 'number' ? res.total : offset + items.length;
    if (lastTotal !== undefined && total < lastTotal && offset > 0) {
      offset = Math.max(0, offset - (lastTotal - total));
      lastTotal = total;
      if (++pages >= MAX_LIST_PAGES) {
        throw new Error(`chatgpt: list pass hit the ${MAX_LIST_PAGES}-page cap; refusing to treat a truncated list as complete`);
      }
      continue;
    }
    lastTotal = total;
    let fresh = 0;
    for (const it of items) {
      const id = typeof it.id === 'string' ? it.id : '';
      if (!id) continue;
      const updatedAt = toIso(it.update_time) || toIso(it.create_time);
      if (stopBefore && updatedAt && updatedAt <= stopBefore) return; // rest are older
      if (seen.has(id)) continue;
      seen.add(id);
      fresh++;
      yield {
        id,
        title: typeof it.title === 'string' ? it.title : undefined,
        updatedAt,
        createdAt: toIso(it.create_time) || undefined,
      };
    }
    if (overLong && fresh === 0 && offset > 0) {
      throw new Error(`chatgpt: conversations list${archived ? ' (archived)' : ''} ignores offset and returns over-long pages; refusing to treat a truncated list as complete`);
    }
    offset += items.length;
    if (items.length === 0 || offset >= total) break;
    pages++;
    if (pages >= MAX_LIST_PAGES) {
      throw new Error(
        `chatgpt: list pass hit the ${MAX_LIST_PAGES}-page cap; refusing to treat a truncated list as complete`,
      );
    }
  }
}

/** Every page of a list that pages by cursor. No items array, a repeated cursor or the page cap is an error, never the end. */
async function* cursorPages(
  client: ConnectorClient,
  path: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): AsyncGenerator<ListItem[]> {
  const used = new Set<string>();
  let cursor = params.cursor;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const q = new URLSearchParams({ ...params, ...(cursor === undefined ? {} : { cursor }) });
    const res = await client.fetchJSON<{ items?: ListItem[]; cursor?: string | number | null }>(`${path}?${q.toString()}`, { signal });
    if (!res || !Array.isArray(res.items)) throw new Error(`${path} returned no items array (shape drift)`);
    yield res.items;
    if (res.items.length === 0 || res.cursor === undefined || res.cursor === null) return;
    cursor = String(res.cursor);
    if (used.has(cursor)) throw new Error(`${path} repeated a cursor; refusing to treat a truncated list as complete`);
    used.add(cursor);
  }
  throw new Error(`${path} hit the ${MAX_LIST_PAGES}-page cap; refusing to treat a truncated list as complete`);
}

/**
 * #13304: the chats inside the user's Projects. The main list leaves out every chat of a pinned Project and nothing says
 * which Projects are pinned, so each Project is listed; `seen` drops what the main list already gave. An account without
 * Projects (404) has none.
 *
 * The main list worked, so a refusal or a rate limit here must not end the run before its chats are fetched: every failure
 * but the run's own limits is thrown as an ordinary error, which leaves the listing incomplete and the watermark where it
 * is. One Project that cannot be listed does not hide the others.
 */
async function* projectPass(
  client: ConnectorClient,
  stopBefore: string | undefined,
  seen: Set<string>,
  signal?: AbortSignal,
): AsyncGenerator<ConversationStub> {
  const failures: string[] = [];
  const keep = (e: unknown) => {
    if (e instanceof ConnectorRunLimitError || signal?.aborted) throw e;
    failures.push(e instanceof Error ? e.message : String(e));
  };
  const projects = new Set<string>();
  try {
    for await (const page of cursorPages(client, '/backend-api/gizmos/snorlax/sidebar', { conversations_per_gizmo: '0' }, signal)) {
      for (const item of page as Array<{ gizmo?: { gizmo?: { id?: unknown } } } | null>) {
        const id = item?.gizmo?.gizmo?.id;
        if (typeof id !== 'string' || !id) throw new Error('/backend-api/gizmos/snorlax/sidebar listed a Project without an id (shape drift)');
        projects.add(id);
      }
    }
  } catch (e) {
    if (projects.size === 0 && e instanceof ConnectorHttpError && e.status === 404) return;
    keep(e);
  }
  for (const project of projects) {
    try {
      const path = `/backend-api/gizmos/${encodeURIComponent(project)}/conversations`;
      for await (const page of cursorPages(client, path, { cursor: '0', limit: String(PROJECT_PAGE_LIMIT) }, signal)) {
        let anyInWindow = false;
        for (const it of page) {
          const id = typeof it?.id === 'string' ? it.id : '';
          if (!id) throw new Error(`${path} listed a chat without an id (shape drift)`);
          const updatedAt = toIso(it.update_time) || toIso(it.create_time);
          if (stopBefore && updatedAt && updatedAt <= stopBefore) continue;
          anyInWindow = true;
          if (seen.has(id)) continue;
          seen.add(id);
          yield { id, title: typeof it.title === 'string' ? it.title : undefined, updatedAt, createdAt: toIso(it.create_time) || undefined };
        }
        if (!anyInWindow) break; // the web app lists a Project's newest chats first: the rest are older
      }
    } catch (e) {
      keep(e);
    }
  }
  if (failures.length) {
    throw new Error(`chatgpt: some chats inside Projects could not be listed: ${failures[0]}${failures.length > 1 ? ` (and ${failures.length - 1} more)` : ''}`);
  }
}

export const chatgptProvider: ChatHistoryProvider = {
  name: 'chatgpt',
  spoolFormat: 'chatgpt',
  listsProjects: true,
  strategies: ['browser-session', 'oauth-pkce'],
  specTarget: CHATGPT_BACKEND_API_SPEC_TARGET,
  oauth: CHATGPT_OAUTH,
  baseUrl: CHATGPT_BASE_URL,

  async authHeaders(cred: ConnectorCredential): Promise<Record<string, string>> {
    const h: Record<string, string> = {};
    if (cred.cookie) h.cookie = cred.cookie;
    if (cred.accessToken) h.authorization = `Bearer ${cred.accessToken}`;
    return h;
  },

  /**
   * #7515: the session request goes through the shared client (same origin only, redirects refused, paced, counted)
   * with the cookie alone, and never refreshes itself. A refusal throws the client's terminal error (forbidden,
   * rate limited, auth) instead of being swallowed; a session with no token returns false.
   */
  async refreshAccessToken(cred: ConnectorCredential, client: ConnectorClient): Promise<boolean> {
    if (!cred.cookie) return false; // nothing durable to re-mint from
    const body = await client.fetchJSON<SessionResponse>('/api/auth/session', { headers: { cookie: cred.cookie }, refresh: false });
    if (!body?.accessToken) return false;
    cred.accessToken = body.accessToken;
    if (body.expires) {
      const ms = Date.parse(body.expires);
      if (Number.isFinite(ms)) cred.expiresAt = ms;
    }
    return true;
  },

  async probe(client: ConnectorClient, signal?: AbortSignal): Promise<ProbeResult> {
    try {
      const res = await client.fetchJSON<ListResponse>(
        '/backend-api/conversations?offset=0&limit=1&order=updated',
        { signal },
      );
      if (!res || !Array.isArray(res.items)) {
        return { ok: false, kind: 'drift', detail: 'conversations probe returned no items array' };
      }
      return { ok: true };
    } catch (e) {
      return probeFailure(e);
    }
  },

  async *listConversations(
    client: ConnectorClient,
    opts: { signal?: AbortSignal; stopBefore?: string; wholeProjects?: boolean } = {},
  ): AsyncGenerator<ConversationStub> {
    // Pass 1: active threads. Pass 2: archived (D3.1). Pass 3: each Project's
    // chats (#13304). Each pass breaks at its own since-bound; the run
    // watermark is the max updatedAt seen across ALL passes (the orchestrator
    // tracks it).
    const seen = new Set<string>();
    yield* listPass(client, false, opts.stopBefore, seen, opts.signal);
    yield* listPass(client, true, opts.stopBefore, seen, opts.signal);
    yield* projectPass(client, opts.wholeProjects ? undefined : opts.stopBefore, seen, opts.signal);
  },

  async fetchConversation(
    client: ConnectorClient,
    id: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const conv = await client.fetchJSON<Record<string, unknown>>(
      `/backend-api/conversation/${encodeURIComponent(id)}`,
      { signal: opts.signal },
    );
    if (!conv || typeof conv !== 'object' || typeof conv.mapping !== 'object' || conv.mapping === null) {
      throw new Error(`chatgpt: conversation ${id} has no mapping tree (shape drift)`);
    }
    // The detail payload may omit conversation_id — inject it so the export
    // adapter's session-id resolution is stable and slugs don't collide.
    if (typeof conv.conversation_id !== 'string') conv.conversation_id = id;
    return conv;
  },

  sessionInstructions(): string {
    return [
      'Connect ChatGPT with your browser session cookie:',
      '  1. Open https://chatgpt.com in a browser where you are logged in.',
      '  2. Open DevTools → Network, refresh, click any request to chatgpt.com.',
      '  3. Copy the full `Cookie:` request header value.',
      '  4. Run: gbrain connectors auth chatgpt --cookie -   (paste, then Ctrl-D)',
      '',
      'Your cookie is stored only on this machine at ~/.gbrain/connectors/chatgpt.json (0600)',
      'and is sent only to chatgpt.com. If a sync is blocked by a Cloudflare challenge,',
      'use the official export instead (Settings → Data controls → Export) and',
      '`gbrain transcripts ingest conversations.json`.',
    ].join('\n');
  },
};
