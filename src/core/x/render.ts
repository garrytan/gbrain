/**
 * One day of an X account → one page of its own posts at `x/<user-id>/posts/<yyyy-mm-dd>.md`, and one of its mentions at
 * `x/<user-id>/mentions/<yyyy-mm-dd>.md`, in the chat layout the conversation parser reads
 * (`**Speaker** (YYYY-MM-DD H:MM AM): text`). The day begins at midnight in the source's time zone, every time is UTC.
 * Behind each post come its link and its public numbers. What it answers stands before it and what it quotes or reposts
 * after it, marked `↪`, as its author's own words and with the time of the post that shows it, so the page stays in order.
 *
 * A day with very many posts becomes several pages. Everything written at X goes through `neutralizeOutsideText`, and a
 * line that looks like the start of a message is escaped, so that no post can pass for another person's.
 */
import { createHash } from 'node:crypto';
import { dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { BUILTIN_PATTERNS } from '../conversation-parser/builtins.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { zoneLines, type XDays } from './days.ts';
import { xPostUrl, type XAccount, type XPost, type XStream, type XUser } from './types.ts';

const POSTS_PER_PAGE = 500;
const BYTES_PER_PAGE = 1024 * 1024;
/** Bumped when the page looks different, so that the days still looked at are made again. */
const RENDER_VERSION = 1;

export interface XDay {
  account: XAccount;
  stream: XStream;
  day: string;
  zones: XDays;
  /** The oldest first. */
  posts: readonly XPost[];
  /** The posts they answer, quote or repost, as far as X shows them. */
  others: ReadonlyMap<string, XPost>;
  users: ReadonlyMap<string, XUser>;
  /** X didn't give the whole day. */
  isPartial?: boolean;
}

export interface XRenderedPage { item: string; path: string; markdown: string }

/** The ID of a day's page for the store; a long day's further pages add their number. */
export const xDayItem = (stream: XStream, day: string, part = 1) => `${stream}/${day}${part > 1 ? `/${part}` : ''}`;

const inline = (text: string) => neutralizeOutsideText(text.replace(/\s+/g, ' ').trim());
/** Inside GBrain's own line, so nothing in a name can end it. */
const plainName = (text: string) => inline(text.replace(/[*:()[\]]/g, ' ')) || 'Unknown';

function timeOf(at: number): string {
  const iso = new Date(at).toISOString();
  const hour = Number(iso.slice(11, 13));
  return `${iso.slice(0, 10)} ${hour % 12 || 12}:${iso.slice(14, 16)} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** X's three escapes undone, and its short links replaced by where they lead. `shown`: posts whose text stands beside this one. */
export function xText(post: XPost, shown: ReadonlySet<string> = new Set()): string {
  let text = post.text;
  for (const { short, url } of post.links) {
    const to = /^https:\/\/(?:x|twitter)\.com\/[^/]+\/status\/(\d+)(\/(?:photo|video)\/\d+)?/.exec(url);
    const isNeedless = to && (shown.has(to[1]!) || (to[2] && to[1] === post.id));
    text = text.replaceAll(short, isNeedless ? '' : url);
  }
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
}

const NUMBERS: ReadonlyArray<[keyof XPost['numbers'], string, string]> = [
  ['replies', 'reply', 'replies'], ['reposts', 'repost', 'reposts'], ['quotes', 'quote', 'quotes'], ['likes', 'like', 'likes'], ['bookmarks', 'bookmark', 'bookmarks'], ['views', 'view', 'views'],
];
export const xNumbersText = (numbers: XPost['numbers']) => NUMBERS.flatMap(([key, one, many]) => {
  const n = numbers[key];
  return n === undefined ? [] : [`${n.toLocaleString('en-US')} ${n === 1 ? one : many}`];
}).join(', ');

function turn(speaker: string, at: number, marker: string, text: string, end: string[]): string[] {
  const lines = neutralizeOutsideText(text.split(/\r\n?|[\n\u2028\u2029]/).map(line => line.trimStart()).filter(Boolean).join('\n')).split('\n');
  const first = lines.shift() ?? '';
  return [`**${speaker}** (${timeOf(at)}): ${marker}${first}`, ...lines.map(line => BUILTIN_PATTERNS.some(p => p.regex.test(line.trim())) ? `\\${line}` : line), ...end];
}

function postLines(post: XPost, input: Pick<XDay, 'others' | 'users' | 'account'>): string[] {
  const who = (id: string): XUser | undefined => (id === input.account.id ? input.account : input.users.get(id));
  const speaker = (id: string) => { const user = who(id); return user ? `${plainName(user.name)} @${plainName(user.handle)}` : `Unknown ${id}`; };
  const link = (p: XPost) => xPostUrl(who(p.author)?.handle ?? 'i', p.id);
  const shown = new Set(post.refs.filter(ref => input.others.has(ref.id)).map(ref => ref.id));
  const words = (p: XPost, beside?: ReadonlySet<string>) => {
    const article = p.article ? [`Article: ${p.article.title}`, p.article.text ?? ''] : [];
    return [xText(p, beside), ...article, p.media.map(m => `[${m}]`).join(' ')].filter(Boolean).join('\n');
  };
  const other = (type: XPost['refs'][number]['type'], verb: string) => post.refs.filter(ref => ref.type === type).flatMap(ref => {
    const p = input.others.get(ref.id);
    return p ? turn(speaker(p.author), post.at, `↪ (${verb} by ${speaker(post.author)}, written ${timeOf(p.at)}) `, words(p) || '_(no text)_', [link(p)]) : [];
  });
  const hidden = post.refs.some(ref => ref.type === 'replied_to' && !shown.has(ref.id)) ? '_(answers a post that X doesn\'t show)_ ' : '';
  const isRepost = post.refs.some(ref => ref.type === 'reposted' && shown.has(ref.id));
  const edited = post.versions.length > 1 ? ' _(edited)_' : '';
  const numbers = isRepost ? '' : xNumbersText(post.numbers);
  return [
    ...other('replied_to', 'answered'),
    ...turn(speaker(post.author), post.at, isRepost ? '_(reposted)_' : hidden, isRepost ? '' : words(post, shown) || '_(no text)_', [`${link(post)}${numbers ? ` · ${numbers}` : ''}${edited}`]),
    ...other('quoted', 'quoted'), ...other('reposted', 'reposted'),
  ];
}

/** Changes when a page has to be made again, other than for its numbers. */
export const xDayPrint = (posts: readonly XPost[], isPartial = false): string =>
  hash([RENDER_VERSION, isPartial, posts.map(p => [p.id, p.text, p.refs, p.links, p.media, p.article ?? null, p.versions.length])]);
export const xNumbersPrint = (posts: readonly XPost[]): string => hash(posts.map(p => p.numbers));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

export function renderXDay(input: XDay): XRenderedPage[] {
  const { account, stream, day, zones } = input;
  const parts: Array<{ lines: string[]; ids: string[]; bytes: number }> = [];
  for (const post of input.posts) {
    const lines = postLines(post, input);
    const bytes = Buffer.byteLength(lines.join('\n'), 'utf8');
    let last = parts.at(-1);
    if (!last || last.ids.length >= POSTS_PER_PAGE || last.bytes + bytes > BYTES_PER_PAGE) parts.push(last = { lines: [], ids: [], bytes: 0 });
    last.lines.push(...lines);
    last.ids.push(post.id);
    last.bytes += bytes;
  }
  return parts.map(({ lines, ids }, i) => pageOf({ account, stream, day, zones }, i + 1, parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : '', ids,
    [...(input.isPartial && i === 0 ? ['_(X\'s list ended here. Earlier posts of this day may be missing.)_', ''] : []), ...lines], input.isPartial && i === 0));
}

/** A page of a day none of whose posts are on it any more, for what somebody wrote there. */
export const emptiedXPage = (account: XAccount, stream: XStream, day: string, zones: XDays, part: number): XRenderedPage =>
  pageOf({ account, stream, day, zones }, part, part > 1 ? ` (part ${part})` : '', [], ['_(No post of this day is on this page any more. What was written here stays.)_']);

/** The header tells a later run what nothing else does any more: whose midnights these are, and which posts are here. */
function pageOf({ account, stream, day, zones }: Pick<XDay, 'account' | 'stream' | 'day' | 'zones'>, part: number, of: string, ids: readonly string[], lines: readonly string[], isPartial = false): XRenderedPage {
  const title = `${stream === 'posts' ? 'Posts by' : 'Mentions of'} @${account.handle} on X ${day}${of}`;
  const timezone = zones.zoneOf(day);
  const frontmatter = {
    type: 'tweet', subtype: 'bundle', title, date: day, timezone, ...(zones.zones.length > 1 ? { timezones: zoneLines(zones.zones) } : {}),
    connector: 'x', x_user_id: account.id, x_handle: account.handle, x_stream: stream, posts: ids.length, post_ids: ids.join(' '), ...(isPartial ? { partial: true } : {}), visibility: 'private',
  };
  const head = [`# ${title}`, '', `**Account:** ${plainName(account.name)} @${account.handle} · **Day:** ${day} (${timezone}) · **Posts:** ${ids.length}`, ''];
  return {
    item: xDayItem(stream, day, part),
    path: `x/${account.id}/${stream}/${day}${part > 1 ? `-part-${part}` : ''}.md`,
    markdown: `---\n${dumpFrontmatterYaml(frontmatter, { lineWidth: 1000 })}---\n\n${[...head, ...lines].join('\n')}\n`,
  };
}
