/**
 * X API v2 client for reading, each call a GET with the app's own key as a bearer header. Nothing here can post, like or
 * send.
 *
 * X answers in two spellings: `post.fields`, `referenced_posts`, `repost_count` are the newer, `tweet.fields`,
 * `referenced_tweets`, `retweet_count` the older. The newer is asked first; an app that refuses it is asked in the older,
 * and either is read.
 *
 * X refuses with a problem type in the body, which says more than the status: a key that is wrong, credit that is used
 * up, an access the app doesn't have, and one post that can't be seen all arrive as 401 to 403. `refusal` reads it.
 */
import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorClient, ConnectorCredentialFormatError, ConnectorForbiddenError, ConnectorHttpError, ConnectorNetworkError, ConnectorRateLimitedError, ConnectorRunLimitError, type ConnectorFetch } from '../connectors/client.ts';
import { CollectorStoppedError } from '../connectors/saving.ts';
import type { XAccount, XNumbers, XPost, XReference, XStream, XUser } from './types.ts';
import type { XHold, XPurpose, XUsage } from './usage.ts';

export const X_BASE_URL = 'https://api.x.com';
/** X gives the newest posts of an account up to here, and nothing older, without saying so. */
export const X_REACH: Readonly<Record<XStream, number>> = { posts: 3200, mentions: 800 };
/** So far back the search of recent posts goes, a little less than X's 7 days. */
export const X_RECENT_MS = 7 * 86_400_000 - 10 * 60_000;
const TIMELINE_BEGINS = Date.parse('2010-11-06T00:00:00Z');
const PAGE = 100;
const SMALLEST_PAGE = { listed: 5, search: 10 } as const;

/** X's answer misses something it always has: nothing is made of it. */
export class XShapeError extends Error {
  readonly code = 'connector_shape_drift';
  constructor(what: string) {
    super(`x: the answer is missing ${what}; X may have changed its API`);
    this.name = 'XShapeError';
  }
}

/** The app may not search X's whole archive. Everything else works. */
export class XArchiveRefusedError extends ConnectorAccessDeniedError {
  constructor() {
    super('x: this app may not search all posts since 2006 (the full-archive search), which needs pay-per-use or Enterprise access at X');
    this.name = 'XArchiveRefusedError';
  }
}

/** The account isn't there, or X doesn't show it to this app. */
export class XAccountUnavailableError extends ConnectorAccessDeniedError {
  constructor(readonly why: 'not_found' | 'suspended' | 'protected', who: string) {
    super(why === 'protected' ? `x: ${who} is a protected account, whose posts an app's own key can't read`
      : why === 'suspended' ? `x: X has suspended ${who}` : `x: there is no account ${who} at X`);
    this.name = 'XAccountUnavailableError';
  }
}

export interface XRange { from: number; to: number; next?: string | null }
export interface XPage { posts: XPost[]; next: string | null }

export interface XApi {
  account(who: { handle: string } | { id: string }, signal?: AbortSignal): Promise<XAccount>;
  /** One page of a timeline, the newest first, from <= time < to. */
  listed(stream: XStream, user: string, range: XRange, signal?: AbortSignal): Promise<XPage>;
  /** The same from a search: `archive` since 2006, `recent` the last 7 days. */
  search(where: 'archive' | 'recent', query: string, range: Partial<XRange>, opts?: { purpose?: XPurpose; most?: number; signal?: AbortSignal }): Promise<XPage>;
  /** Posts by ID. `gone`: X says they don't exist or may not be shown. One in neither wasn't answered. */
  posts(ids: readonly string[], opts?: { purpose?: XPurpose; signal?: AbortSignal }): Promise<{ found: Map<string, XPost>; gone: Set<string> }>;
  users(ids: readonly string[], opts?: { purpose?: XPurpose; signal?: AbortSignal }): Promise<Map<string, XUser>>;
}

export interface XConnection {
  token: string;
  userAgent: string;
  fetchImpl?: ConnectorFetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRequests?: number;
  minDelayMs?: number;
  deadlineAt?: number;
}
export interface XClientOpts extends XConnection { usage: XUsage }

type Raw = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((v): v is Raw => typeof v === 'object' && v !== null) : []);
const raw = (value: unknown): Raw => (typeof value === 'object' && value !== null ? value as Raw : {});
const ID = /^\d{1,25}$/;
/** X answered and handed out nothing, or nothing was asked. After any other error it may have charged. */
const isUnpaid = (error: unknown) => (error instanceof CollectorStoppedError ? ['run_limit', 'rate_limited'].includes(error.stop.reason)
  : error instanceof ConnectorNetworkError ? error.isUnsent : [ConnectorAccessDeniedError, ConnectorAuthError, ConnectorCredentialFormatError, ConnectorForbiddenError, ConnectorHttpError, ConnectorRateLimitedError, ConnectorRunLimitError].some(type => error instanceof type));
const withoutQuery = (path: string) => path.split('?')[0]!;
const problemOf = (value: unknown) => str(raw(value).type)?.replace(/^.*\/problems\//, '') ?? '';
/** What X says of a post, or of a person, that can't be read by anyone asking. */
const GONE = new Set(['resource-not-found', 'not-authorized-for-resource', 'resource-unavailable', 'disallowed-resource', 'user-suspended', 'user-deactivated']);

/** Throws for a refusal that says what is wrong. Returns for one the rules for every service fit. */
function refusal(res: Response, text: string, path: string, now: number): void {
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { return; }
  const type = problemOf(body) || problemOf(list(raw(body).errors)[0]);
  const where = withoutQuery(path);
  const resetAt = Number(res.headers.get('x-rate-limit-reset')) * 1000;
  const retryAt = resetAt > now ? resetAt : undefined;
  if (res.status === 402 || type === 'credits-depleted') throw new CollectorStoppedError({ reason: 'rate_limited', message: 'x: the credit for X\'s API is used up; add credit at console.x.com' });
  if (type === 'spend-cap-reached') throw new CollectorStoppedError({ reason: 'rate_limited', message: 'x: the spending limit set at console.x.com is reached' });
  if (type === 'usage-capped') throw new ConnectorRateLimitedError('x: the number of posts X allows this app is used up', retryAt);
  // A 429 with Retry-After is waited for.
  if (res.status === 429 && !res.headers.get('retry-after') && retryAt) throw new ConnectorRateLimitedError(`x: ${where} was asked too often`, retryAt);
  if (res.status === 401) throw new ConnectorAuthError('x: X refused the key (HTTP 401)');
  if (res.status === 403) {
    if (where.endsWith('/search/all')) throw new XArchiveRefusedError();
    if (type === 'unsupported-authentication') throw new ConnectorAuthError('x: this is not an app\'s own key (its Bearer Token)');
    throw new ConnectorAccessDeniedError(`x: X doesn't let this app read ${where}${type ? ` (${type})` : ''}`);
  }
  if (res.status === 400 || res.status === 404) throw new ConnectorHttpError(`x: HTTP ${res.status} on ${where}${type ? ` (${type})` : ''}`, res.status);
}

const MEDIA: Readonly<Record<string, XPost['media'][number]>> = { '3': 'photo', '7': 'video', '13': 'video', '16': 'gif' };
const REFERENCES: Readonly<Record<string, XReference>> = { replied_to: 'replied_to', quoted: 'quoted', reposted: 'reposted', retweeted: 'reposted' };

/** A post as X sends it, in either spelling. */
function postOf(value: Raw): XPost {
  const id = str(value.id);
  const at = Date.parse(str(value.created_at) ?? '');
  const author = str(value.author_id);
  if (!id || !ID.test(id)) throw new XShapeError('a post\'s id');
  if (!Number.isFinite(at)) throw new XShapeError('a post\'s created_at');
  if (!author || !ID.test(author)) throw new XShapeError('a post\'s author_id');
  const long = raw(value.note_post ?? value.note_tweet);
  const numbers = raw(value.public_metrics);
  const count = (...names: string[]) => names.map(name => numbers[name]).find((n): n is number => typeof n === 'number');
  const counts: XNumbers = { replies: count('reply_count'), reposts: count('repost_count', 'retweet_count'), quotes: count('quote_count'), likes: count('like_count'), bookmarks: count('bookmark_count'), views: count('impression_count', 'view_count') };
  const links = new Map<string, XPost['links'][number]>();
  for (const url of [...list(raw(long.entities).urls), ...list(raw(value.entities).urls)]) {
    const short = str(url.url);
    const full = str(url.unwound_url) ?? str(url.expanded_url);
    if (short && full && !links.has(short)) links.set(short, { short, url: full, ...(str(url.title) ? { title: str(url.title)! } : {}) });
  }
  const article = raw(value.article);
  const title = str(article.title);
  const articleText = str(article.plain_text) ?? str(article.text) ?? str(article.preview_text);
  const versions = (Array.isArray(value.edit_history_post_ids) ? value.edit_history_post_ids : Array.isArray(value.edit_history_tweet_ids) ? value.edit_history_tweet_ids : []).filter((v): v is string => typeof v === 'string' && ID.test(v));
  return {
    id, at, author,
    text: str(long.text) ?? str(value.text) ?? '',
    refs: list(value.referenced_posts ?? value.referenced_tweets).flatMap(ref => {
      const type = REFERENCES[str(ref.type) ?? ''];
      const to = str(ref.id);
      return type && to && ID.test(to) ? [{ type, id: to }] : [];
    }),
    versions: versions.length ? versions : [id],
    links: [...links.values()],
    media: (Array.isArray(raw(value.attachments).media_keys) ? raw(value.attachments).media_keys as unknown[] : []).map(key => MEDIA[String(key).split('_')[0]!] ?? 'attachment'),
    ...(title ? { article: { title, ...(articleText ? { text: articleText } : {}) } } : {}),
    numbers: Object.fromEntries(Object.entries(counts).filter(([, n]) => n !== undefined)),
  };
}

const COMMON_FIELDS = 'created_at,author_id,public_metrics,entities,attachments,article';
const SPELLINGS = [
  { param: 'post.fields', fields: `${COMMON_FIELDS},referenced_posts,edit_history_post_ids,note_post` },
  { param: 'tweet.fields', fields: `${COMMON_FIELDS},referenced_tweets,edit_history_tweet_ids,note_tweet` },
] as const;

function connect(opts: XConnection): ConnectorClient {
  const now = opts.now ?? Date.now;
  return new ConnectorClient({
    baseUrl: X_BASE_URL,
    headers: async () => ({ authorization: `Bearer ${opts.token}` }),
    userAgent: opts.userAgent,
    // The archive search takes one request a second; the rest allows more, and a run needs few.
    minDelayMs: opts.minDelayMs ?? 1050,
    requestTimeoutMs: 60_000,
    maxResponseBytes: 32 * 1024 * 1024,
    refused: (res, text, path) => refusal(res, text, path, now()),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.maxRequests !== undefined ? { maxRequests: opts.maxRequests } : {}),
    ...(opts.deadlineAt !== undefined ? { deadlineAt: opts.deadlineAt } : {}),
    now,
  });
}

/**
 * Whether X knows the key, and the ID of its project there. Costs nothing. Throws for a key X refuses; an app that may not
 * ask for its own usage has a key X knows.
 */
export async function xProject(opts: XConnection, signal?: AbortSignal): Promise<{ id: string | null }> {
  try {
    const body = raw(await connect(opts).fetchJSON<unknown>('/2/usage/tweets', { signal }));
    return { id: str(raw(body.data).project_id) ?? null };
  } catch (error) {
    if (error instanceof ConnectorAccessDeniedError) return { id: null };
    throw error;
  }
}

export function xApi(opts: XClientOpts): XApi {
  const { usage } = opts;
  const client = connect(opts);
  let spelling = 0;

  async function get(path: string, params: Record<string, string>, purpose: XPurpose, signal?: AbortSignal): Promise<Raw> {
    const query = new URLSearchParams(params).toString();
    const url = `${path}${query ? `?${query}` : ''}`;
    usage.request(purpose);
    try {
      return raw(await client.fetchJSON<unknown>(url, { signal }));
    } catch (error) {
      // What was searched for doesn't belong in a log.
      if (error instanceof Error && query) error.message = error.message.replaceAll(url, path);
      throw error;
    }
  }

  async function paidBy<T>(hold: XHold, ask: () => Promise<T>): Promise<T> {
    try { return await ask(); } catch (error) {
      if (isUnpaid(error)) hold.release();
      throw error;
    }
  }

  /** `params` gets how many may be asked for. Each request has a hold of its own. */
  async function getPosts(path: string, take: () => XHold, params: (size: number) => Record<string, string>, purpose: XPurpose, signal?: AbortSignal): Promise<{ posts: XPost[]; body: Raw }> {
    const first = spelling;
    for (;;) {
      const { param, fields } = SPELLINGS[spelling]!;
      const isLast = spelling === SPELLINGS.length - 1;
      const hold = take();
      try {
        const body = await paidBy(hold, () => get(path, { ...params(hold.size), [param]: fields }, purpose, signal));
        const data = list(body.data);
        hold.settle(data.flatMap(post => str(post.id) ?? []));
        // An app that doesn't know the spelling may leave the fields out instead of refusing.
        if (isLast || !data.length || data.some(post => post.created_at !== undefined)) return { posts: data.map(postOf), body };
        spelling++;
      } catch (error) {
        if (!(error instanceof ConnectorHttpError) || error.status !== 400) throw error;
        if (isLast) { spelling = first; throw error; }
        spelling++;
      }
    }
  }

  const time = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
  /** A timeline takes no start before November 2010; without one it begins at the first post. */
  const range = (r: Partial<XRange>, earliest = 0): Record<string, string> => ({
    ...(r.from !== undefined && r.from >= earliest ? { start_time: time(r.from) } : {}),
    ...(r.to !== undefined ? { end_time: time(r.to) } : {}),
  });
  const page = ({ posts, body }: { posts: XPost[]; body: Raw }): XPage => ({ posts, next: str(raw(body.meta).next_token) ?? null });
  async function inHundreds(ids: readonly string[], work: (some: string[]) => Promise<void>): Promise<void> {
    const all = [...new Set(ids)].filter(id => ID.test(id));
    for (let i = 0; i < all.length; i += PAGE) await work(all.slice(i, i + PAGE));
  }

  return {
    async account(who, signal) {
      const name = 'handle' in who ? `@${who.handle}` : `account ${who.id}`;
      // By its name it is asked only when the owner adds it, which a limit that is used up must not stop: that is where it is raised.
      const hold = 'handle' in who ? usage.hold('collect', 'users', { most: 1, least: 1 }, { isOwn: true }) : usage.hold('collect', 'users', { ids: [who.id] });
      let body: Raw;
      try {
        body = await get('handle' in who ? `/2/users/by/username/${encodeURIComponent(who.handle)}` : `/2/users/${who.id}`, { 'user.fields': 'protected' }, 'collect', signal);
      } catch (error) {
        // X charges for the same person once a day, while a computer without a network asks every half hour.
        hold.release();
        if (error instanceof ConnectorHttpError && error.status === 404) throw new XAccountUnavailableError('not_found', name);
        throw error;
      }
      const user = raw(body.data);
      const id = str(user.id);
      hold.settle(id ? [id] : []);
      if (!id) {
        const problem = problemOf(list(body.errors)[0]);
        const isSuspended = problem === 'user-suspended' || /suspended/i.test(str(list(body.errors)[0]?.detail) ?? '');
        if (GONE.has(problem)) throw new XAccountUnavailableError(isSuspended ? 'suspended' : 'not_found', name);
        throw new XShapeError('the account\'s id');
      }
      const handle = str(user.username);
      if (!handle || !ID.test(id)) throw new XShapeError('the account\'s username');
      return { id, handle, name: str(user.name) ?? handle, protected: user.protected === true };
    },
    async listed(stream, user, r, signal) {
      return page(await getPosts(`/2/users/${user}/${stream === 'posts' ? 'tweets' : 'mentions'}`, () => usage.hold('collect', 'posts', { most: PAGE, least: SMALLEST_PAGE.listed }),
        size => ({ max_results: String(size), ...range(r, TIMELINE_BEGINS), ...(r.next ? { pagination_token: r.next } : {}) }), 'collect', signal));
    },
    async search(where, query, r, { purpose = 'collect', most = PAGE, signal } = {}) {
      return page(await getPosts(`/2/tweets/search/${where === 'archive' ? 'all' : 'recent'}`, () => usage.hold(purpose, 'posts', { most: Math.min(PAGE, Math.max(SMALLEST_PAGE.search, most)), least: SMALLEST_PAGE.search }),
        size => ({ query, max_results: String(size), ...range(r), ...(r.next ? { next_token: r.next } : {}) }), purpose, signal));
    },
    async posts(ids, { purpose = 'collect', signal } = {}) {
      const found = new Map<string, XPost>();
      const gone = new Set<string>();
      await inHundreds(ids, async some => {
        const { posts, body } = await getPosts('/2/tweets', () => usage.hold(purpose, 'posts', { ids: some }), () => ({ ids: some.join(',') }), purpose, signal);
        for (const post of posts) found.set(post.id, post);
        for (const error of list(body.errors)) {
          const id = str(error.resource_id) ?? str(error.value);
          if (id && GONE.has(problemOf(error)) && !found.has(id)) gone.add(id);
        }
      });
      return { found, gone };
    },
    async users(ids, { purpose = 'collect', signal } = {}) {
      const users = new Map<string, XUser>();
      await inHundreds(ids, async some => {
        const hold = usage.hold(purpose, 'users', { ids: some });
        const data = list((await paidBy(hold, () => get('/2/users', { ids: some.join(',') }, purpose, signal))).data);
        hold.settle(data.flatMap(user => str(user.id) ?? []));
        for (const user of data) {
          const id = str(user.id);
          const handle = str(user.username);
          if (id && handle) users.set(id, { name: str(user.name) ?? handle, handle });
        }
      });
      return users;
    },
  };
}
