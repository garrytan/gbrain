/**
 * One Slack channel day → one `slack` page at `slack/<channel-id>/<yyyy-mm-dd>.md`,
 * in the inline-date chat layout the conversation parser reads
 * (`**Speaker** (YYYY-MM-DD H:MM AM): text`, the `imessage-slack` builtin).
 * The day boundary is midnight in the source's time zone; every anchor carries
 * its own UTC date and time, so a thread reply posted on a later day is dated
 * correctly. Thread replies follow their parent, marked `↳`. A forwarded message
 * follows the message that forwarded it, marked `↪`, as its original author's own turn.
 *
 * Frontmatter is serialized as data. Every Slack-authored field passes through
 * `neutralizeOutsideText` on its own, after each continuation line loses its
 * leading whitespace (the parser trims lines, so an indented anchor-shaped line
 * would otherwise read as a turn), and a continuation line shaped like any builtin chat anchor is escaped too, so
 * pasted lines cannot make another pattern win the parser's scoring. Nothing run-specific is rendered, so an
 * unchanged day renders byte-identical and publishes nothing.
 */
import { createHash } from 'node:crypto';
import { dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { BUILTIN_PATTERNS } from '../conversation-parser/builtins.ts';
import { withoutOwnText } from '../google/own-text-section.ts';
import { withAgedOut, type SlackPageMessage } from './aging.ts';
import type { SlackAccount, SlackChannelInfo, SlackMessage, SlackSkippable, SlackUser } from './types.ts';

/** A rendered page larger than this is held, never truncated. */
export const MAX_SLACK_PAGE_BYTES = 2 * 1024 * 1024;
/** Bumped when the render changes, so every day in the lookback re-renders once. */
const RENDER_VERSION = 1;
const DELETED = '_(message deleted)_';
const REPLY = '↳ ';
const BROADCAST = `${REPLY}(thread reply, also sent to the channel) `;
const FORWARD = '↪ (forwarded by ';
/** The first line of a message on a page. One without words ends behind the colon when it is the page's last. */
const MESSAGE_RE = /^\*\*(.+?)\*\* \((\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}) ([AP])M\):(?: (.*))?$/;

export class SlackPageTooLargeError extends Error {
  readonly code = 'connector_item_too_large';
  constructor(readonly bytes: number) {
    super(`the rendered Slack day page is ${bytes} bytes, over the ${MAX_SLACK_PAGE_BYTES}-byte limit; it was held, not truncated`);
    this.name = 'SlackPageTooLargeError';
  }
}

const tsMs = (ts: string) => Math.round(Number(ts) * 1000);

function zoneParts(ms: number, zone: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms));
  return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

/** The calendar day (YYYY-MM-DD) an instant falls on in `zone`. */
export function slackDayKey(ms: number, zone: string): string {
  const p = zoneParts(ms, zone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** The instant (epoch ms) a day starts in `zone`: midnight local time, found by correcting for the zone's offset. */
export function slackDayStartMs(day: string, zone: string): number {
  const wall = Date.parse(`${day}T00:00:00Z`);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = zoneParts(guess, zone);
    const offset = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - guess;
    const next = wall - offset;
    if (next === guess) break;
    guess = next;
  }
  if (slackDayKey(guess, zone) === day && slackDayKey(guess - 1000, zone) !== day) return guess;
  // Midnight skipped or repeated by a DST change (Africa/Cairo, Asia/Beirut): the first second whose local day is `day`.
  let lo = guess - 3 * 3_600_000;
  let hi = guess + 3 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (slackDayKey(mid, zone) >= day) hi = mid; else lo = mid;
  }
  return hi;
}

/** The start of the day that holds `ms` in `zone`. */
export const slackAlignToDay = (ms: number, zone: string) => slackDayStartMs(slackDayKey(ms, zone), zone);

/** The day after `day` (calendar arithmetic, zone-independent). */
export function nextSlackDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export function slackPagePath(channelId: string, day: string): string {
  return `slack/${channelId}/${day}.md`;
}

/** Slack mrkdwn entities to plain text: mentions by name, channel and group names, link labels, and the three HTML escapes. */
export function slackText(text: string, userName: (id: string) => string): string {
  return text.replace(/<([^<>]+)>/g, (_whole, inner: string) => {
    const bar = inner.indexOf('|');
    const target = bar >= 0 ? inner.slice(0, bar) : inner;
    const label = bar >= 0 ? inner.slice(bar + 1) : null;
    if (target.startsWith('@')) return `@${label ?? userName(target.slice(1))}`;
    if (target.startsWith('#')) return `#${label ?? target.slice(1)}`;
    if (target.startsWith('!subteam^')) return label ?? '@group';
    if (target.startsWith('!date^')) return label ?? '';
    if (target.startsWith('!')) return `@${label ?? target.slice(1)}`;
    if (!label || label === target || label === target.replace(/^mailto:/, '')) return label ?? target;
    return `${label} (${target})`;
  }).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** A file by name, with its link on Slack. The file itself is never read. */
function fileText(f: NonNullable<SlackMessage['files']>[number]): string {
  if (f.mode === 'tombstone') return '[file deleted]';
  const name = `[file: ${(f.name ?? f.title ?? 'attachment').replace(/[[\]]/g, ' ')}]`;
  return typeof f.permalink === 'string' && /^https:\/\/([a-z0-9-]+\.)+slack\.com\/[^\s()<>[\]]+$/i.test(f.permalink) ? `${name}(${f.permalink})` : name;
}

/** Outside text on one line: whitespace collapsed, then neutralized. */
const inline = (text: string) => neutralizeOutsideText(text.replace(/\s+/g, ' ').trim());
/** A speaker name inside gbrain's own anchor: no emphasis, colon, bracket or parenthesis can break out of it. */
const speakerName = (text: string) => inline(text.replace(/[*:()[\]]/g, ' ')) || 'Unknown';

function anchorTime(ts: string): string {
  const iso = new Date(tsMs(ts)).toISOString();
  const hour = Number(iso.slice(11, 13));
  return `${iso.slice(0, 10)} ${hour % 12 || 12}:${iso.slice(14, 16)} ${hour < 12 ? 'AM' : 'PM'}`;
}

export interface SlackDayInput {
  channel: SlackChannelInfo;
  day: string;
  timezone: string;
  account: SlackAccount;
  /** The day's top-level messages, oldest first. */
  messages: SlackMessage[];
  /** Thread replies by parent ts, oldest first. */
  replies: ReadonlyMap<string, SlackMessage[]>;
  users: Readonly<Record<string, SlackUser>>;
  privateOnly: boolean;
  skip: readonly SlackSkippable[];
  /** What the stored page has, and Slack dropped by age. */
  aged?: readonly SlackPageMessage[];
}

/** Whether a message is left out of the page (T11 skips; Slack's own thread-join noise is never a turn). */
export function skippedMessage(m: SlackMessage, skip: readonly SlackSkippable[]): boolean {
  if (m.subtype === 'bot_message' || (!m.user && m.bot_id)) return skip.includes('bot_message');
  if (m.subtype === 'channel_join') return skip.includes('channel_join');
  return false;
}

/**
 * The messages `m` forwards, each as its original author's message. Slack's `fallback` stands in for missing words, without
 * the date and name it opens with. Each takes the forward's own time, so the day stays in order for the parser and for fact
 * extraction, which skips turns older than its last read; `writtenAt` is when the original was posted, when Slack says so.
 */
export function forwardedMessages(m: SlackMessage): Array<SlackMessage & { writtenAt: string | null }> {
  if (m.subtype === 'tombstone' || !Array.isArray(m.attachments)) return [];
  const words = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);
  return m.attachments.filter(a => a?.is_share === true).flatMap(a => {
    const [name, fallback] = [words(a.author_name), words(a.fallback)];
    const opening = fallback && name ? /^\[[^\]]*\] /.exec(fallback)?.[0] : undefined;
    const text = words(a.text) ?? (opening && fallback!.startsWith(`${opening}${name}: `) ? words(fallback!.slice(opening.length + name!.length + 2)) : fallback);
    if (!text) return [];
    const at = typeof a.ts === 'string' || typeof a.ts === 'number' ? Number(a.ts) : NaN;
    return [{ ts: m.ts, user: words(a.author_id), username: name, text, writtenAt: at > 0 && at <= Number(m.ts) ? String(a.ts) : null }];
  });
}

/** A day's top-level messages that change its page: replies are fetched only for a day whose fingerprint moved. */
export function slackDayFingerprint(input: Pick<SlackDayInput, 'channel' | 'messages'> & { privateOnly: boolean }): string {
  const rows = input.messages.map(m => {
    const forwards = forwardedMessages(m);
    return [m.ts, m.subtype ?? '', m.user ?? '', m.text ?? '', m.edited?.ts ?? '', m.reply_count ?? 0, m.latest_reply ?? '',
      (m.files ?? []).map(fileText), m.bot_profile?.name ?? m.username ?? '',
      ...(forwards.length ? [forwards.map(f => [f.writtenAt, f.user ?? '', f.username ?? '', f.text])] : [])];
  });
  return createHash('sha256').update(JSON.stringify([RENDER_VERSION, input.channel.name, input.channel.isPrivate, input.privateOnly, rows])).digest('hex').slice(0, 32);
}

function messageLines(m: SlackMessage, users: Readonly<Record<string, SlackUser>>, marker: string): string[] {
  const user = m.user ? users[m.user] : undefined;
  const base = m.user ? user?.name ?? m.user : m.bot_profile?.name ?? m.username ?? m.bot_id ?? 'Unknown';
  const forwards = forwardedMessages(m);
  const speaker = `${speakerName(base)}${user?.deleted ? ' (deactivated)' : ''}${user?.bot || (!m.user && m.bot_id) ? ' (bot)' : ''}`;
  const userName = (id: string) => users[id]?.name ?? id;
  const files = (m.files ?? []).map(fileText);
  const said = !m.text?.trim() && !files.length && forwards.length ? '_(forwarded a message)_' : slackText(m.text ?? '', userName);
  const lines = m.subtype === 'tombstone' ? [DELETED]
    : neutralizeOutsideText([said, files.join(' ')].filter(Boolean).join('\n').split(/\r\n?|[\n\u2028\u2029]/).map(line => line.trimStart()).filter(Boolean).join('\n')).split('\n');
  const edited = m.edited ? ' _(edited)_' : '';
  const first = lines.shift() ?? '';
  const text = `${marker}${!marker && first.startsWith(FORWARD) ? '\\' : ''}${first}`;
  for (let i = 0; i < lines.length; i++) if (BUILTIN_PATTERNS.some(p => p.regex.test(lines[i]!.trim()))) lines[i] = `\\${lines[i]}`;
  // An author the workspace does not list goes by the name Slack sent with the forward.
  const quoted = forwards.flatMap(f => messageLines({ ...f, user: f.user && users[f.user] && users[f.user]!.name !== f.user ? f.user : undefined, username: f.username ?? f.user },
    users, `${FORWARD}${speakerName(base)}${f.writtenAt ? `, written ${anchorTime(f.writtenAt)}` : ''}) `));
  if (!lines.length) return [`**${speaker}** (${anchorTime(m.ts)}): ${text}${edited}`, ...quoted];
  return [`**${speaker}** (${anchorTime(m.ts)}): ${text}`, ...lines.slice(0, -1), `${lines.at(-1)}${edited}`, ...quoted];
}

/** What a page calls its conversation: in the title and in its first line, where people's names must not read like a message. */
function chatNames(channel: SlackChannelInfo): { title: string; line: string } {
  const name = channel.name.replace(/\s+/g, ' ').trim();
  if (channel.kind === 'dm') return { title: `Slack DM with ${name}`, line: `**Direct message:** with ${speakerName(name)}` };
  if (channel.kind === 'group_dm') return { title: `Slack group DM with ${name}`, line: `**Group message:** with ${speakerName(name)}` };
  return { title: `#${name}`, line: `**Channel:** #${inline(name)}` };
}

/**
 * A message in the page's header: its Slack id in base 36, whether it is a reply (`+`), was also sent to the channel (`@` and
 * the thread's id) or is only a deleted one's place (`-`), and after a `.` a mark of its text, which tells its lines from
 * others of the same minute.
 */
const shortId = (ts: string) => Math.round(Number(ts) * 1e6).toString(36);
const longId = (short: string) => (parseInt(short, 36) / 1e6).toFixed(6);
const textOf = (m: Pick<SlackPageMessage, 'lines'>) => m.lines.join('\n').trimEnd();
export const markOf = (m: Pick<SlackPageMessage, 'lines'>) => (parseInt(createHash('sha256').update(textOf(m)).digest('hex').slice(0, 8), 16) % 36 ** 4).toString(36);
const headerWord = (m: SlackPageMessage) => `${shortId(m.ts)}${m.thread ? `@${shortId(m.thread)}` : m.isReply ? '+' : ''}${m.isPlace ? '-' : ''}.${m.mark ?? markOf(m)}`;
const WORD_RE = /^([0-9a-z]+)(?:@([0-9a-z]+)|(\+))?(-)?\.([0-9a-z]+)$/;

/** What Slack shows of the day, as it stands on the page. */
export function slackDayMessages(input: Pick<SlackDayInput, 'messages' | 'replies' | 'users' | 'skip'>): SlackPageMessage[] {
  const out: SlackPageMessage[] = [];
  const put = (m: SlackMessage, marker: string, more: Pick<SlackPageMessage, 'isReply' | 'thread' | 'parent'>) => {
    const message = { ts: longId(shortId(m.ts)), isPlace: m.subtype === 'tombstone', ...more, lines: messageLines(m, input.users, marker) };
    out.push(message);
    return message;
  };
  for (const m of input.messages) {
    if (skippedMessage(m, input.skip)) continue;
    if (m.subtype === 'thread_broadcast') { put(m, BROADCAST, { isReply: false, thread: m.thread_ts ?? '0', parent: null }); continue; }
    const parent = put(m, '', { isReply: false, thread: null, parent: null }).ts;
    for (const reply of input.replies.get(m.ts) ?? []) {
      if (reply.subtype !== 'thread_broadcast' && !skippedMessage(reply, input.skip)) put(reply, REPLY, { isReply: true, thread: null, parent });
    }
  }
  return out;
}

/** `at`: the line of the page it begins in. */
interface SlackPageBlock { at: number; minute: number; words: string; lines: string[] }
const minuteOf = (ts: string) => Math.floor(tsMs(ts) / 60_000) * 60_000;

/** What looks like a message on a day page, each with the lines up to the next one. */
function messageBlocks(text: string): SlackPageBlock[] {
  const blocks: SlackPageBlock[] = [];
  let open: string[] | null = null;
  for (const [at, line] of withoutOwnText(text).split('\n').entries()) {
    const [, , day, hour, minute, half, words = ''] = MESSAGE_RE.exec(line) ?? [];
    if (day !== undefined && !words.startsWith(FORWARD)) {
      open = [line];
      // A page's last line loses the space at its end.
      blocks.push({ at, minute: Date.parse(`${day}T${String(Number(hour) % 12 + (half === 'P' ? 12 : 0)).padStart(2, '0')}:${minute}:00Z`), words: `${words} `, lines: open });
    } else if (!line.trim()) open = null;
    else open?.push(line);
  }
  return blocks;
}

/** A message's first line without its words, and with `words` in their place. */
function saying(m: SlackPageMessage, words: string): string {
  const first = m.lines[0]!, said = MESSAGE_RE.exec(first)?.[6];
  return `${said === undefined ? first : first.slice(0, first.length - said.length - 1)} ${[BROADCAST, REPLY].find(mark => `${said} `.startsWith(mark)) ?? ''}${words}`.trimEnd();
}

/** Whether `lines` are only the place of a message that said something else. */
export const isSlackPlace = (m: SlackPageMessage, lines: readonly string[]): boolean => m.mark !== undefined && lines.length === 1 && lines[0] === saying(m, DELETED);

/** A message whose text somebody took off the page while answers below it stay: only its place. */
export const slackPlaceOf = (m: SlackPageMessage): SlackPageMessage => ({ ...m, mark: m.mark ?? markOf(m), isPlace: true, lines: [saying(m, DELETED)] });

/** How alike two lines are by their words, from 0 to 1. */
function alike(one: string, other: string): number {
  const [a, b] = [new Set(one.split(/\s+/)), new Set(other.split(/\s+/))];
  return one === other ? 1 : a.intersection(b).size / a.union(b).size;
}

/** More pairs of lines than this are not compared: what was saved counts as standing there. */
const MAX_LINE_PAIRS = 4_000_000;

/**
 * What stands on a page now of each of its messages, `made`, as they were when it was saved: its lines, also changed ones,
 * and nothing for one that somebody took off. The lines of both are paired in their order so that as much as possible is
 * alike. A line that follows its message's one before counts more, so that a line two messages share, or a beginning, goes
 * to the one it stands with. A message without its first line has its place and the rest.
 */
export function slackStandingLines(text: string, made: readonly SlackPageMessage[]): Map<string, string[]> {
  const was = made.flatMap(m => m.lines.map((line, at) => ({ m, text: line.trimEnd(), minute: at ? null : minuteOf(m.ts) })));
  const blocks = new Map(messageBlocks(text).map(b => [b.at, b.minute]));
  const all = withoutOwnText(text).split('\n').map((line, at) => ({ line, text: line.trimEnd(), minute: blocks.get(at) ?? null, of: null as SlackPageMessage | null }));
  const now = all.filter(l => l.text);
  const once = (lines: readonly { text: string }[]) => new Map([...Map.groupBy(lines.keys(), at => lines[at]!.text)].filter(([, at]) => at.length === 1).map(([line, at]) => [line, at[0]!]));
  const [onceWas, onceNow] = [once(was), once(now)];

  /** Pairs the lines after `w0` and `n0`, a pair already, up to `w1` and `n1`. */
  const pair = (w0: number, n0: number, w1: number, n1: number) => {
    const [rows, columns] = [w1 - w0, n1 - n0], width = columns + 1;
    if (rows * columns > MAX_LINE_PAIRS) { for (let w = w0 + 1; w <= w1; w++) if (was[w]) standing.add(was[w]!.m); return; }
    const best = new Float64Array((rows + 1) * width), paired = new Float64Array((rows + 1) * width).fill(-Infinity), follows = new Uint8Array((rows + 1) * width);
    if (w0 >= 0) paired[0] = 0;
    for (let r = 1; r <= rows; r++) for (let c = 1; c <= columns; c++) {
      const at = r * width + c, before = at - width - 1, a = was[w0 + r], b = now[n0 + c];
      if (a && b && a.minute === b.minute) {
        const same = alike(a.text, b.text), chained = a.minute === null ? paired[before]! + same + 0.6 : -Infinity, alone = a.minute !== null ? best[before]! + 1 + same : same >= 0.5 ? best[before]! + same : -Infinity;
        paired[at] = Math.max(chained, alone);
        follows[at] = Number(chained >= alone);
      }
      best[at] = Math.max(paired[at]!, best[at - width]!, best[at - 1]!);
    }
    let isPair = false;
    for (let r = rows, c = columns; r > 0 && c > 0;) {
      const at = r * width + c;
      if (isPair || best[at] === paired[at]) { now[n0 + c]!.of = was[w0 + r]!.m; isPair = follows[at] === 1; r--; c--; }
      else if (best[at] === best[at - width]) r--; else c--;
    }
  };
  const standing = new Set<SlackPageMessage>();
  // A line that is there once, before and now, is the same one. The longest run of those in order divides the page.
  const runs: Array<{ w: number; n: number; prior: number }> = [], ends: number[] = [];
  for (const [line, w] of onceWas) {
    const n = onceNow.get(line);
    if (n === undefined || was[w]!.minute !== now[n]!.minute) continue;
    let low = 0;
    for (let high = ends.length; low < high;) { const middle = (low + high) >> 1; if (runs[ends[middle]!]!.n < n) low = middle + 1; else high = middle; }
    runs.push({ w, n, prior: ends[low - 1] ?? -1 });
    ends[low] = runs.length - 1;
  }
  const fixed: Array<{ w: number; n: number }> = [];
  for (let at = ends.at(-1) ?? -1; at >= 0; at = runs[at]!.prior) fixed.unshift(runs[at]!);
  let last = { w: -1, n: -1 };
  for (const next of [...fixed, { w: was.length, n: now.length }]) { pair(last.w, last.n, next.w, next.n); last = next; }
  for (const { w, n } of fixed) now[n]!.of = was[w]!.m;

  // A message that was moved as it is.
  const there = new Set(now.map(l => l.of));
  for (const m of made) if (!there.has(m)) { const moved = now.find(l => !l.of && l.minute !== null && l.text === m.lines[0]!.trimEnd()); if (moved) moved.of = m; }
  const found = new Map<SlackPageMessage, { isWhole: boolean; lines: string[] }>();
  let open: SlackPageMessage | null = null;
  for (const l of all) {
    open = l.of ?? (l.text && l.minute === null ? open : null);
    if (!open) continue;
    const message = found.get(open) ?? { isWhole: false, lines: [] };
    if (l.minute !== null) message.isWhole = true;
    message.lines.push(l.line);
    found.set(open, message);
  }
  for (const m of standing) found.set(m, { isWhole: true, lines: m.lines });
  return new Map([...found].map(([m, { isWhole, lines }]) => [m.ts, isWhole ? lines : [saying(m, ''), ...lines]]));
}

/**
 * The messages on a stored day page, without what others wrote on it. The page's header says which they are, and each has the
 * lines of its minute with its mark, or the next ones left there when somebody changed its text. On a page from before that,
 * what looks like a message is one, and has the id of the one in `shown` that says the same; without one, or when there are
 * fewer of those, it is taken for the first of its minute, which keeps it when in doubt.
 */
export function slackStoredMessages(page: { text: string; ids: unknown }, dayStart: number, shown: readonly SlackPageMessage[]): SlackPageMessage[] {
  const blocks = messageBlocks(page.text);
  let parent: string | null = null;
  const below = (m: Omit<SlackPageMessage, 'parent'>): SlackPageMessage => {
    if (!m.isReply) parent = m.ts;
    return { ...m, parent: m.isReply ? parent : null };
  };
  if (typeof page.ids === 'string') {
    const words = page.ids.split(' ').flatMap(word => {
      const [, id, thread, reply, place, mark] = WORD_RE.exec(word) ?? [];
      return id ? [{ ts: longId(id), thread: thread ? longId(thread) : null, isReply: !!reply, isPlace: !!place, mark: mark! }] : [];
    });
    const left = Map.groupBy(blocks, b => b.minute), lines = new Map<object, string[]>();
    const take = (word: typeof words[number], isIt: (lines: { lines: string[] }) => boolean) => {
      const there = left.get(minuteOf(word.ts)) ?? [], at = there.findIndex(isIt);
      if (at >= 0) lines.set(word, there.splice(at, 1)[0]!.lines);
    };
    for (const word of words) take(word, b => markOf(b) === word.mark);
    for (const word of words) if (!lines.has(word)) take(word, () => true);
    return words.flatMap(({ mark, ...word }, i) => {
      const there = lines.get(words[i]!), m = below({ ...word, lines: there ?? [] });
      return there ? [markOf(m) === mark ? m : { ...m, mark }] : [];
    });
  }
  const taken = new Set(shown.map(m => m.ts)), now = Map.groupBy(shown, m => `${minuteOf(m.ts)} ${textOf(m)}`);
  const were = Map.groupBy(blocks, b => `${b.minute} ${textOf(b)}`);
  const firstOf = (minute: number): string => {
    for (let at = minute * 1000; ; at++) {
      const ts = (at / 1e6).toFixed(6);
      if (!taken.has(ts)) { taken.add(ts); return ts; }
    }
  };
  // Slack puts nothing on a day that is older than it.
  return blocks.filter(b => b.minute >= Math.floor(dayStart / 60_000) * 60_000).map(b => {
    const key = `${b.minute} ${textOf(b)}`, same = now.get(key) ?? [];
    const is = same.length >= were.get(key)!.length ? same[were.get(key)!.indexOf(b)] : undefined;
    const marker = [BROADCAST, REPLY].find(mark => b.words.startsWith(mark)) ?? '';
    return below({ ts: is?.ts ?? firstOf(b.minute), lines: b.lines, isReply: marker === REPLY, thread: marker === BROADCAST ? is?.thread ?? '0' : null,
      isPlace: b.lines.length === 1 && b.words.slice(marker.length).trim() === DELETED });
  });
}

export function renderSlackDay(input: SlackDayInput): string {
  const { channel, day } = input;
  const isPrivate = input.privateOnly || channel.isPrivate;
  const messages = withAgedOut(slackDayMessages(input), input.aged ?? []);
  const count = messages.length;
  const names = chatNames(channel);
  const frontmatter: Record<string, unknown> = {
    type: 'slack',
    title: `${names.title} ${day}`,
    date: day,
    timezone: input.timezone,
    connector: 'slack',
    slack_team_id: input.account.teamId,
    slack_channel_id: channel.id,
    slack_channel: channel.name,
    ...(channel.kind ? { slack_chat_kind: channel.kind } : {}),
    messages: count,
    ...(count ? { slack_ids: messages.map(headerWord).join(' ') } : {}),
    ...(isPrivate ? { visibility: 'private' } : {}),
  };
  const lines = [`# ${inline(names.title)} ${day}`, '',
    `${names.line} (${channel.id}) · **Day:** ${day} (${input.timezone}) · **Messages:** ${count}`, '', ...messages.flatMap(m => m.lines)];
  const page = `---\n${dumpFrontmatterYaml(frontmatter, { lineWidth: 1000 })}---\n\n${lines.join('\n')}\n`;
  const bytes = Buffer.byteLength(page, 'utf8');
  if (bytes > MAX_SLACK_PAGE_BYTES) throw new SlackPageTooLargeError(bytes);
  return page;
}
