/** A made-up X behind the API routes the collector calls. Placeholder people only. */
import { json } from './connector-fixture.ts';

export interface FakePost {
  id: string;
  at: number;
  author: string;
  text: string;
  refs?: Array<{ type: 'replied_to' | 'quoted' | 'retweeted'; id: string }>;
  versions?: string[];
  numbers?: Record<string, number>;
  more?: Record<string, unknown>;
}

export interface FakeX {
  users: Record<string, { name: string; username: string; protected?: boolean }>;
  posts: FakePost[];
  /** Whose mentions are asked for, by handle in the text. */
  calls: string[];
  /** So many of the newest a timeline gives. */
  reach?: { tweets: number; mentions: number };
  /** Which spelling the app takes. Default: the newer. */
  spelling?: 'post' | 'tweet';
  /** Problem of an ID asked for by itself. Default: not found. */
  problems?: Record<string, string | null>;
  /** Left out of every list, though it is there. */
  unlisted?: Set<string>;
  /** Answers with this instead, when it returns something. */
  answer?: (path: string, params: URLSearchParams) => Response | undefined;
}

const problem = (name: string, status: number, headers = {}) => json({ type: `https://api.x.com/2/problems/${name}`, title: name, detail: name, status }, status, headers);
export const xProblem = problem;

let next = 1_000_000;
export const xPost = (at: number, author: string, text: string, more: Partial<FakePost> = {}): FakePost => ({ id: String(++next), at, author, text, ...more });

export function xFetch(fake: FakeX) {
  const wire = (p: FakePost) => {
    const isOld = fake.spelling === 'tweet';
    return {
      id: p.id, text: p.text, created_at: new Date(p.at).toISOString(), author_id: p.author,
      ...(p.refs ? { [isOld ? 'referenced_tweets' : 'referenced_posts']: p.refs.map(r => ({ ...r, type: !isOld && r.type === 'retweeted' ? 'reposted' : r.type })) } : {}),
      [isOld ? 'edit_history_tweet_ids' : 'edit_history_post_ids']: p.versions ?? [p.id],
      public_metrics: p.numbers ?? { reply_count: 0, [isOld ? 'retweet_count' : 'repost_count']: 0, like_count: 1 },
      ...p.more,
    };
  };
  return async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const p = u.searchParams;
    fake.calls.push(`${u.pathname}${p.get('query') ? `?${p.get('query')}` : ''}`);
    if (init.method !== 'GET') throw new Error('the collector only reads');
    if (!new Headers(init.headers).get('authorization')?.startsWith('Bearer ')) return problem('unsupported-authentication', 403);
    const answer = fake.answer?.(u.pathname, p);
    if (answer) return answer;
    const user = u.pathname.match(/^\/2\/users\/(?:by\/username\/(\w+)|(\d+))$/);
    if (user) {
      const id = user[2] ?? Object.keys(fake.users).find(k => fake.users[k]!.username.toLowerCase() === user[1]!.toLowerCase());
      const found = id ? fake.users[id] : undefined;
      return found ? json({ data: { id, ...found } }) : json({ errors: [{ value: id, type: 'https://api.x.com/2/problems/resource-not-found' }] });
    }
    if (u.pathname === '/2/users') {
      const ids = p.get('ids')!.split(',');
      return json({ data: ids.filter(id => fake.users[id]).map(id => ({ id, ...fake.users[id] })) });
    }
    if (!p.get(`${fake.spelling ?? 'post'}.fields`)) return problem('invalid-request', 400);
    if (u.pathname === '/2/tweets') {
      const ids = p.get('ids')!.split(',');
      if (ids.length > 100) return problem('invalid-request', 400);
      const missing = ids.filter(id => !fake.posts.some(x => x.id === id));
      return json({
        data: ids.flatMap(id => fake.posts.filter(x => x.id === id)).map(wire),
        ...(missing.length ? { errors: missing.filter(id => fake.problems?.[id] !== null).map(id => ({ resource_id: id, type: `https://api.x.com/2/problems/${fake.problems?.[id] ?? 'resource-not-found'}` })) } : {}),
      });
    }
    const size = Number(p.get('max_results'));
    let hits = fake.posts.filter(x => !fake.unlisted?.has(x.id)).sort((a, b) => b.at - a.at || Number(b.id) - Number(a.id));
    const timeline = u.pathname.match(/^\/2\/users\/(\d+)\/(tweets|mentions)$/);
    if (timeline) {
      if (size < 5 || size > 100) return problem('invalid-request', 400);
      const kind = timeline[2] as 'tweets' | 'mentions';
      const handle = `@${fake.users[timeline[1]!]!.username}`;
      hits = hits.filter(x => kind === 'tweets' ? x.author === timeline[1] : x.text.includes(handle)).slice(0, (fake.reach ?? { tweets: 3200, mentions: 800 })[kind]);
      if (p.get('start_time') && Date.parse(p.get('start_time')!) < Date.parse('2010-11-06T00:00:00Z')) return problem('invalid-request', 400);
    } else if (/^\/2\/tweets\/search\/(all|recent)$/.test(u.pathname)) {
      if (size < 10 || size > 100) return problem('invalid-request', 400);
      const words = p.get('query')!.split(' ');
      hits = hits.filter(x => words.every(w => w.startsWith('-from:') ? x.author !== w.slice(6) : w.startsWith('from:') ? x.author === w.slice(5) : x.text.includes(w)));
    } else throw new Error(`Unexpected X route ${u.pathname}`);
    const from = Date.parse(p.get('start_time') ?? '2006-01-01T00:00:00Z');
    const to = Date.parse(p.get('end_time') ?? '2100-01-01T00:00:00Z');
    hits = hits.filter(x => x.at >= from && x.at < to);
    // A mark for the next page belongs to one question.
    const question = [p.get('start_time'), p.get('end_time')].join('~');
    const [asked, mark] = (p.get('pagination_token') ?? p.get('next_token') ?? `${question}|0`).split('|');
    if (asked !== question) return problem('invalid-request', 400);
    const start = Number(mark);
    return json({ data: hits.slice(start, start + size).map(wire), meta: { result_count: Math.min(size, hits.length - start), ...(start + size < hits.length ? { next_token: `${question}|${start + size}` } : {}) } });
  };
}
