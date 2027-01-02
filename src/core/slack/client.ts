/**
 * Slack Web API client for the slack source kind, each call a GET with the
 * token as a bearer header (never in a query string or a body). A bot reads the
 * channels it was added to; a person's own token reads every conversation the
 * person is in (`users.conversations`, person.ts). Slack answers application errors inside
 * HTTP 200 bodies (`ok: false`); `classifySlackBody` turns them into the
 * connector client's typed errors. Requests are spaced for Slack's Tier 3
 * limits (about 50 a minute; `users.list` for Tier 2, 20 a minute), and a 429
 * waits for its Retry-After. What nobody waits for goes at half that pace
 * (`takeTime`): Slack counts everything that uses the same app in a workspace
 * together, and the rest stays for the person's other programs.
 */
import { setTimeout as sleepFor } from 'node:timers/promises';
import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorClient, ConnectorRateLimitedError, type ConnectorFetch } from '../connectors/client.ts';
import { SLACK_CHAT_KINDS, type SlackAccount, type SlackChannelInfo, type SlackChat, type SlackChatKind, type SlackMessage, type SlackUser } from './types.ts';

export const SLACK_BASE_URL = 'https://slack.com';
const PAGE_LIMIT = 200;
/** The least time between two `users.list` calls, ms (Tier 2). */
const USERS_LIST_DELAY_MS = 3000;
/** Cursor pages one listing may walk before it is treated as runaway. */
const MAX_PAGES = 500;

/** A Slack application error that is not auth, permission, a channel the app cannot read, or a rate limit. */
export class SlackApiError extends Error {
  readonly code = 'connector_provider_error';
  constructor(readonly method: string, readonly slackError: string) {
    super(`slack: ${method} failed (${slackError})`);
    this.name = 'SlackApiError';
  }
}

/** A channel the app cannot read: not invited (`not_in_channel`), or private and not visible to it (`channel_not_found`). */
export class SlackChannelUnavailableError extends Error {
  readonly code = 'connector_channel_unavailable';
  constructor(readonly channelId: string, readonly slackError: string) {
    super(slackError === 'not_in_channel'
      ? `slack: the app is not a member of channel ${channelId}; invite it there with /invite @<your app>`
      : `slack: channel ${channelId} was not found; check the id, and for a private channel invite the app with /invite @<your app>`);
    this.name = 'SlackChannelUnavailableError';
  }
}

/** The token lacks a permission the method needs: every conversation of that kind is refused alike. */
export class SlackScopeMissingError extends ConnectorAccessDeniedError {
  constructor(method: string, needed: string) {
    super(`slack: the app token lacks the ${needed} scope for ${method}; add it under OAuth & Permissions and reinstall the app`);
    this.name = 'SlackScopeMissingError';
  }
}

/** A Slack response missing a field it must carry: the item is held, never published partially. */
export class SlackShapeDriftError extends Error {
  readonly code = 'connector_shape_drift';
  constructor(what: string) {
    super(`slack: the response is missing ${what}; the Slack API may have changed`);
    this.name = 'SlackShapeDriftError';
  }
}

const AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type']);
const DENIED_ERRORS = new Set(['access_denied', 'no_permission', 'team_access_not_granted', 'ekm_access_denied', 'org_login_required']);
const CHANNEL_ERRORS = new Set(['not_in_channel', 'channel_not_found']);

function methodOf(pathOrUrl: string): string {
  return pathOrUrl.replace(/^https?:\/\/[^/]+/, '').replace(/^\/api\//, '').split('?')[0] ?? pathOrUrl;
}

/** Throws the typed error for an `ok: false` body; returns for an `ok: true` one. Exported for tests. */
export function classifySlackBody(body: unknown, pathOrUrl: string, now: number): void {
  const value = body as { ok?: unknown; error?: unknown; needed?: unknown } | null;
  if (value?.ok === true) return;
  const error = typeof value?.error === 'string' ? value.error : 'unknown_error';
  const method = methodOf(pathOrUrl);
  if (AUTH_ERRORS.has(error)) throw new ConnectorAuthError(`slack: the token was rejected (${error})`);
  if (error === 'missing_scope') {
    const needed = typeof value?.needed === 'string' ? value.needed : 'a required';
    throw new SlackScopeMissingError(method, needed);
  }
  if (DENIED_ERRORS.has(error)) throw new ConnectorAccessDeniedError(`slack: ${method} was refused (${error})`);
  if (CHANNEL_ERRORS.has(error)) {
    const channel = new URL(pathOrUrl, SLACK_BASE_URL).searchParams.get('channel') ?? 'unknown';
    throw new SlackChannelUnavailableError(channel, error);
  }
  if (error === 'ratelimited') throw new ConnectorRateLimitedError(`slack: ${method} was rate limited`, now + 60_000);
  throw new SlackApiError(method, error);
}

const CHAT_TYPES: Record<SlackChatKind, string> = { dm: 'im', group_dm: 'mpim', private_channel: 'private_channel', channel: 'public_channel' };

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

function slackUser(id: string, raw: Record<string, unknown>): SlackUser {
  const profile = (raw.profile ?? {}) as Record<string, unknown>;
  return { name: str(profile.display_name) ?? str(profile.real_name) ?? str(raw.real_name) ?? str(raw.name) ?? id, deleted: raw.deleted === true, bot: raw.is_bot === true };
}

/** One conversation of `users.conversations`. A direct message has no name of its own, only the other person's id. */
function slackChat(raw: Record<string, unknown>): SlackChat {
  const id = str(raw?.id);
  if (!id) throw new SlackShapeDriftError('users.conversations.channels[].id');
  const kind = raw.is_im === true ? 'dm' : raw.is_mpim === true ? 'group_dm' : raw.is_private === true ? 'private_channel' : 'channel';
  return { id, kind, name: str(raw.name) ?? id, with: str(raw.user), isArchived: raw.is_archived === true };
}

export interface SlackHistoryPage { messages: SlackMessage[]; next: string | null }

export interface SlackClientOpts {
  token: string;
  userAgent: string;
  fetchImpl?: ConnectorFetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRequests?: number;
  deadlineAt?: number;
  /** Spacing between requests, ms. Default 1200 (Tier 3). */
  minDelayMs?: number;
  /** Messages asked for at a time, at most 999. Default 200. */
  messagesPerRequest?: number;
}

export interface SlackApi {
  authTest(signal?: AbortSignal): Promise<SlackAccount>;
  conversationInfo(channel: string, signal?: AbortSignal): Promise<SlackChannelInfo>;
  /** Every top-level message with oldest <= ts < latest (epoch seconds), oldest first. */
  history(channel: string, oldest: number, latest: number, signal?: AbortSignal): Promise<SlackMessage[]>;
  /** The replies in a thread, oldest first, without the parent. */
  replies(channel: string, threadTs: string, signal?: AbortSignal): Promise<SlackMessage[]>;
  usersList(signal?: AbortSignal): Promise<Map<string, SlackUser>>;
  /** Every conversation of these kinds the token's person is in. The token needs the permissions of these kinds only. */
  conversations(signal?: AbortSignal, kinds?: readonly SlackChatKind[]): Promise<SlackChat[]>;
  /** The user ids in a conversation. */
  members(channel: string, signal?: AbortSignal): Promise<string[]>;
  /** One person, also one of another workspace (Slack Connect), whom users.list leaves out. Null: Slack doesn't show them. */
  userInfo(id: string, signal?: AbortSignal): Promise<SlackUser | null>;
  /** One page of top-level messages with oldest <= ts < latest (epoch seconds), in Slack's order: the newest first. */
  historyPage(channel: string, range: { oldest: number; latest: number; cursor?: string | null }, signal?: AbortSignal): Promise<SlackHistoryPage>;
  /** One users.list request: refuses as the full listing would (a missing users:read scope) without walking the workspace. */
  usersProbe(signal?: AbortSignal): Promise<void>;
  /** From here on at half the pace, or at the full one again. */
  takeTime(isSlow: boolean): void;
}

export function slackApi(opts: SlackClientOpts): SlackApi {
  const now = opts.now ?? Date.now;
  const spacing = opts.minDelayMs ?? 1200;
  let slower = 1;
  const client = new ConnectorClient({
    baseUrl: SLACK_BASE_URL,
    headers: async () => ({ authorization: `Bearer ${opts.token}` }),
    userAgent: opts.userAgent,
    minDelayMs: () => spacing * slower,
    requestTimeoutMs: 60_000,
    maxResponseBytes: 16 * 1024 * 1024,
    validate: (body, pathOrUrl) => classifySlackBody(body, pathOrUrl, now()),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.deadlineAt !== undefined ? { deadlineAt: opts.deadlineAt } : {}),
    ...(opts.maxRequests !== undefined ? { maxRequests: opts.maxRequests } : {}),
    now,
  });
  const messagesPerRequest = Math.min(999, Math.max(1, opts.messagesPerRequest ?? PAGE_LIMIT));
  const get = <T>(method: string, params: Record<string, string>, signal?: AbortSignal) =>
    client.fetchJSON<T & { response_metadata?: { next_cursor?: string } }>(`/api/${method}?${new URLSearchParams(params).toString()}`, { signal });
  const wait = opts.sleep ?? ((ms: number, signal?: AbortSignal) => sleepFor(ms, undefined, { signal }));
  async function paged<T>(method: string, params: Record<string, string>, field: string, signal?: AbortSignal, more: { limit?: number; delayMs?: number } = {}): Promise<T[]> {
    const out: T[] = [];
    let cursor = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      if (page > 0 && more.delayMs) await wait(more.delayMs, signal);
      const body = await get<Record<string, unknown>>(method, { ...params, limit: String(more.limit ?? PAGE_LIMIT), ...(cursor ? { cursor } : {}) }, signal);
      const items = body[field];
      if (!Array.isArray(items)) throw new SlackShapeDriftError(`${method}.${field}`);
      out.push(...items as T[]);
      cursor = body.response_metadata?.next_cursor ?? '';
      if (!cursor) return out;
    }
    throw new SlackApiError(method, `more than ${MAX_PAGES} pages`);
  }
  return {
    async authTest(signal) {
      const body = await get<{ team_id?: unknown; team?: unknown; user_id?: unknown; bot_id?: unknown; enterprise_id?: unknown }>('auth.test', {}, signal);
      const teamId = str(body.team_id);
      if (!teamId) throw new SlackShapeDriftError('auth.test.team_id');
      return { teamId, enterpriseId: str(body.enterprise_id), team: str(body.team), botUserId: str(body.user_id), botId: str(body.bot_id) };
    },
    async conversationInfo(channel, signal) {
      const body = await get<{ channel?: Record<string, unknown> }>('conversations.info', { channel }, signal);
      const raw = body.channel;
      const id = str(raw?.id);
      if (!raw || !id) throw new SlackShapeDriftError('conversations.info.channel.id');
      if (raw.is_im === true || raw.is_mpim === true) throw new SlackApiError('conversations.info', 'direct messages are not a channel source');
      if (raw.is_member === false) throw new SlackChannelUnavailableError(id, 'not_in_channel');
      return { id, name: str(raw.name) ?? id, isPrivate: raw.is_private === true, isArchived: raw.is_archived === true };
    },
    async history(channel, oldest, latest, signal) {
      const messages = await paged<SlackMessage>('conversations.history',
        { channel, oldest: oldest.toFixed(6), latest: latest.toFixed(6), inclusive: 'true' }, 'messages', signal, { limit: messagesPerRequest });
      for (const m of messages) if (!str(m?.ts)) throw new SlackShapeDriftError('conversations.history.messages[].ts');
      const at = (m: SlackMessage) => Number(m.ts);
      return messages.filter(m => at(m) >= oldest && at(m) < latest).sort((a, b) => at(a) - at(b));
    },
    async replies(channel, threadTs, signal) {
      const messages = await paged<SlackMessage>('conversations.replies', { channel, ts: threadTs }, 'messages', signal, { limit: messagesPerRequest });
      for (const m of messages) if (!str(m?.ts)) throw new SlackShapeDriftError('conversations.replies.messages[].ts');
      return messages.filter(m => m.ts !== threadTs).sort((a, b) => Number(a.ts) - Number(b.ts));
    },
    takeTime(isSlow) { slower = isSlow ? 2 : 1; },
    async usersProbe(signal) {
      await get('users.list', { limit: '1' }, signal);
    },
    async usersList(signal) {
      const members = await paged<Record<string, unknown>>('users.list', {}, 'members', signal, { delayMs: opts.minDelayMs === 0 ? 0 : USERS_LIST_DELAY_MS });
      const users = new Map<string, SlackUser>();
      for (const m of members) {
        const id = str(m?.id);
        if (id) users.set(id, slackUser(id, m));
      }
      return users;
    },
    async conversations(signal, kinds = SLACK_CHAT_KINDS) {
      const channels = await paged<Record<string, unknown>>('users.conversations', { types: kinds.map(kind => CHAT_TYPES[kind]).join(','), exclude_archived: 'false' }, 'channels', signal);
      return channels.map(slackChat);
    },
    async members(channel, signal) {
      return (await paged<unknown>('conversations.members', { channel }, 'members', signal)).filter((id): id is string => str(id) !== null);
    },
    async userInfo(id, signal) {
      try {
        const { user } = await get<{ user?: Record<string, unknown> }>('users.info', { user: id }, signal);
        if (!user) throw new SlackShapeDriftError('users.info.user');
        return slackUser(id, user);
      } catch (e) {
        if (e instanceof SlackApiError && (e.slackError === 'user_not_found' || e.slackError === 'user_not_visible')) return null;
        throw e;
      }
    },
    async historyPage(channel, { oldest, latest, cursor }, signal) {
      const body = await get<{ messages?: SlackMessage[] }>('conversations.history',
        { channel, oldest: oldest.toFixed(6), latest: latest.toFixed(6), inclusive: 'true', limit: String(messagesPerRequest), ...(cursor ? { cursor } : {}) }, signal);
      if (!Array.isArray(body.messages)) throw new SlackShapeDriftError('conversations.history.messages');
      for (const m of body.messages) if (!str(m?.ts)) throw new SlackShapeDriftError('conversations.history.messages[].ts');
      return { messages: body.messages.filter(m => Number(m.ts) >= oldest && Number(m.ts) < latest), next: body.response_metadata?.next_cursor || null };
    },
  };
}
