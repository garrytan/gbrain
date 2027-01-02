/** A synthetic Slack workspace behind the Web API routes the slack source calls. Placeholder names only. */
import { json } from './connector-fixture.ts';

export interface FakeSlackMessage {
  ts: string; user?: string; text: string; subtype?: string; edited?: { ts: string };
  bot_id?: string; bot_profile?: { name: string }; files?: Array<{ name: string; permalink?: string; mode?: string }>;
  attachments?: Array<Record<string, unknown>>;
  /** Replies (each with thread_ts set to this message's ts on the wire). */
  replies?: FakeSlackMessage[];
  /** The thread of a reply that was also sent to the channel. */
  thread_ts?: string;
}
export interface FakeSlackChannel { id: string; name: string; isPrivate?: boolean; member?: boolean; archived?: boolean; messages: FakeSlackMessage[];
  /** A direct message with this person; a group message with these. */
  with?: string; members?: string[];
  /** When a message was sent that Slack shows all along. What goes missing after it was deleted by someone, and didn't age out. */
  olderAt?: number;
}
export interface FakeSlack {
  teamId: string;
  channels: FakeSlackChannel[];
  users: Record<string, { name: string; deleted?: boolean; bot?: boolean }>;
  calls: string[];
  rateLimited?: boolean;
  /** Messages per history page, to exercise the cursor. */
  pageSize?: number;
  /** Web API methods that refuse with missing_scope (a token without that method's scope). */
  missingScope?: string[];
  /** The person whose token it is. Without it, the token is a bot's. */
  person?: string;
  /** People of another workspace: users.info knows them, users.list doesn't. */
  elsewhere?: Record<string, { name: string }>;
  /** Answers every call that matches with this error inside HTTP 200. */
  refuse?: (method: string, channel: string | null) => string | undefined;
  /** Answers this many calls, then HTTP 429 with this Retry-After once. */
  limitAfter?: { calls: number; retryAfter: number };
  /** A free workspace: older messages are held back. */
  hiddenBefore?: number;
}

const wire = (m: FakeSlackMessage) => ({ type: 'message', ts: m.ts, text: m.text,
  ...(m.user ? { user: m.user } : {}), ...(m.subtype ? { subtype: m.subtype } : {}), ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}), ...(m.edited ? { edited: m.edited } : {}),
  ...(m.bot_id ? { bot_id: m.bot_id } : {}), ...(m.bot_profile ? { bot_profile: m.bot_profile } : {}), ...(m.files ? { files: m.files } : {}), ...(m.attachments ? { attachments: m.attachments } : {}),
  ...(m.replies?.length ? { thread_ts: m.ts, reply_count: m.replies.length, latest_reply: m.replies.at(-1)!.ts } : {}) });

export function slackFetch(fake: FakeSlack) {
  return async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    const p = u.searchParams;
    fake.calls.push(p.get('channel') ? `${method}:${p.get('channel')}` : method);
    if (u.toString().includes('xox') || String(init.body ?? '').includes('xox')) throw new Error('token outside the authorization header');
    if (fake.rateLimited) return json({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': '600' });
    if (fake.missingScope?.includes(method)) return json({ ok: false, error: 'missing_scope', needed: 'users:read' });
    if (fake.limitAfter && fake.limitAfter.calls-- === 0) return json({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': String(fake.limitAfter.retryAfter) });
    const refused = fake.refuse?.(method, p.get('channel'));
    if (refused) return json({ ok: false, error: refused });
    if (method === 'auth.test') return json({ ok: true, team_id: fake.teamId, team: 'Acme Example', user_id: fake.person ?? 'UBOT00001', ...(fake.person ? {} : { bot_id: 'BBOT000001' }) });
    if (method === 'users.conversations') {
      const start = Number(p.get('cursor') || 0);
      const size = fake.pageSize ?? 200;
      const mine = fake.channels.filter(c => c.member !== false);
      return json({ ok: true, channels: mine.slice(start, start + size).map(c => ({ id: c.id, is_archived: !!c.archived,
        ...(c.with ? { is_im: true, user: c.with } : { name: c.name, is_private: !!c.isPrivate, is_mpim: !!c.members }) })),
      response_metadata: { next_cursor: start + size < mine.length ? String(start + size) : '' } });
    }
    if (method === 'users.info') {
      const id = p.get('user')!;
      const user = fake.users[id] ?? fake.elsewhere?.[id];
      return user ? json({ ok: true, user: { id, profile: { display_name: user.name } } }) : json({ ok: false, error: 'user_not_found' });
    }
    if (method === 'users.list') {
      const start = Number(p.get('cursor') || 0);
      const size = 200;
      const all = Object.entries(fake.users);
      return json({ ok: true, members: all.slice(start, start + size).map(([id, u]) => ({ id, name: u.name.toLowerCase(), deleted: !!u.deleted, is_bot: !!u.bot,
        profile: { display_name: u.name, real_name: u.name } })), response_metadata: { next_cursor: start + size < all.length ? String(start + size) : '' } });
    }
    const channel = fake.channels.find(c => c.id === p.get('channel'));
    if (!channel || (channel.isPrivate && channel.member === false)) return json({ ok: false, error: 'channel_not_found' });
    if (method === 'conversations.info') {
      return json({ ok: true, channel: { id: channel.id, name: channel.name, is_private: !!channel.isPrivate, is_archived: false, is_member: channel.member !== false } });
    }
    if (channel.member === false) return json({ ok: false, error: 'not_in_channel' });
    if (method === 'conversations.members') return json({ ok: true, members: channel.members ?? [], response_metadata: { next_cursor: '' } });
    if (method === 'conversations.history') {
      if (Number(p.get('oldest')) < 0) return json({ ok: false, error: 'invalid_ts_oldest' });
      const oldest = Math.max(Number(p.get('oldest')), fake.hiddenBefore ?? 0); const latest = Number(p.get('latest'));
      const all = channel.olderAt ? [...channel.messages, { ts: slackTs(channel.olderAt), user: 'UALICE0001', text: 'Sent long before.' }] : channel.messages;
      const hits = all.filter(m => Number(m.ts) >= oldest && Number(m.ts) <= latest).sort((a, b) => Number(b.ts) - Number(a.ts));
      const size = fake.pageSize ?? 200;
      const start = Number(p.get('cursor') || 0);
      const next = start + size < hits.length ? String(start + size) : '';
      return json({ ok: true, messages: hits.slice(start, start + size).map(wire), has_more: !!next, ...(fake.hiddenBefore ? { is_limited: true } : {}), response_metadata: { next_cursor: next } });
    }
    if (method === 'conversations.replies') {
      const parent = channel.messages.find(m => m.ts === p.get('ts'));
      if (!parent) return json({ ok: false, error: 'thread_not_found' });
      return json({ ok: true, messages: [wire(parent), ...(parent.replies ?? []).map(r => ({ ...wire(r), thread_ts: parent.ts }))], response_metadata: { next_cursor: '' } });
    }
    return json({ ok: false, error: 'unknown_method' });
  };
}

/** A Slack ts for an epoch-ms instant (seconds with a microsecond suffix). */
export const slackTs = (ms: number, seq = 1) => `${Math.floor(ms / 1000)}.${String(seq).padStart(6, '0')}`;

/** A synthetic bot token, assembled at runtime so no token-shaped literal sits in the source. */
export const slackTestToken = (label = 'synthetic-fixture') => ['xoxb', label].join('-');
