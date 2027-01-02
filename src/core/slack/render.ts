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
  // Version 2 once gives the pages from before the header's message ids the thread of a reply that was also sent to the channel.
  const version = input.messages.some(m => m.subtype === 'thread_broadcast') ? 2 : RENDER_VERSION;
  return createHash('sha256').update(JSON.stringify([version, input.channel.name, input.channel.isPrivate, input.privateOnly, rows])).digest('hex').slice(0, 32);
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

interface SlackPageBlock { minute: number; words: string; lines: string[] }
const minuteOf = (ts: string) => Math.floor(tsMs(ts) / 60_000) * 60_000;

/** What looks like a message on a day page, each with the lines up to the next one. */
function messageBlocks(text: string): SlackPageBlock[] {
  const blocks: SlackPageBlock[] = [];
  let open: string[] | null = null;
  for (const line of withoutOwnText(text).split('\n')) {
    const [, , day, hour, minute, half, words = ''] = MESSAGE_RE.exec(line) ?? [];
    if (day !== undefined && !words.startsWith(FORWARD)) {
      open = [line];
      // A page's last line loses the space at its end.
      blocks.push({ minute: Date.parse(`${day}T${String(Number(hour) % 12 + (half === 'P' ? 12 : 0)).padStart(2, '0')}:${minute}:00Z`), words: `${words} `, lines: open });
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

/**
 * What stands on a page now of each of its messages, `made`, as they were when it was saved: those of its lines that are
 * still there, and nothing for one without any. A line counts as the same as on `ownTextBeside`, apart from spaces around
 * it, so that each one is either a message's or, when somebody wrote or changed it, kept with their notes. Where several
 * messages have a line, the one that also has most of the next ones gets it, then the one the line before belongs to, then
 * the next one. A message without its first line has its place and the rest.
 */
export function slackStandingLines(text: string, made: readonly SlackPageMessage[]): Map<string, string[]> {
  const now = withoutOwnText(text.replace(/\r\n?/g, '\n')).split('\n').map(line => line.trim()).filter(Boolean);
  const was = made.map(m => m.lines.map(line => line.trim())), there = was.map(lines => lines.map(() => false));
  const having = new Map<string, Set<number>>();
  for (const [at, lines] of was.entries()) for (const line of lines) having.set(line, (having.get(line) ?? new Set()).add(at));
  for (let n = 0, open = 0; n < now.length;) {
    let best = { at: -1, from: 0, length: 0 };
    const isCloser = (at: number) => (at < open ? 1 : 0) < (best.at < open ? 1 : 0);
    for (const at of having.get(now[n]!) ?? []) {
      const from = was[at]!.findIndex((line, i) => line === now[n] && !there[at]![i]);
      if (from < 0) continue;
      let length = 1;
      while (from + length < was[at]!.length && !there[at]![from + length] && was[at]![from + length] === now[n + length]) length++;
      if (length > best.length || length === best.length && isCloser(at)) best = { at, from, length };
    }
    if (best.length) { there[best.at]!.fill(true, best.from, best.from + best.length); open = best.at; }
    n += best.length || 1;
  }
  return new Map(made.flatMap((m, at) => {
    const lines = m.lines.filter((_, i) => there[at]![i]);
    return lines.length ? [[m.ts, there[at]![0] ? lines : [saying(m, ''), ...lines]] as const] : [];
  }));
}

/** Of `kept`, what stands on the page now, `still` (slackStandingLines): without what somebody took off it, and as corrected. */
export function slackStillThere(kept: readonly SlackPageMessage[], still: ReadonlyMap<string, string[]>): SlackPageMessage[] {
  const answered = new Set(kept.filter(m => still.has(m.ts)).map(m => m.parent));
  return kept.flatMap(m => {
    const lines = still.get(m.ts);
    // An answer is found and aged by the message above it, so that one keeps its place.
    if (!lines || isSlackPlace(m, lines)) return answered.has(m.ts) ? [slackPlaceOf(m)] : [];
    return [{ ...m, lines, mark: m.mark ?? markOf(m) }];
  });
}

/**
 * The messages on a stored day page, without what others wrote on it. The page's header says which they are, and each has the
 * lines of its minute with its mark, or the next ones left there when somebody changed its text. On a page from before that,
 * what looks like a message is one, and has the id of the one in `shown` that says the same. One that was edited, or whose
 * author has a new name, has that of the one of its kind left in its minute, when both have as many of those. Any other is
 * taken for the first of its minute, which keeps it when in doubt.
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
  const taken = new Set(shown.map(m => m.ts)), ids = new Map<SlackPageBlock, SlackPageMessage>();
  const markerOf = (b: SlackPageBlock) => [BROADCAST, REPLY].find(mark => b.words.startsWith(mark)) ?? '';
  const pair = (ofBlock: (b: SlackPageBlock) => string, ofShown: (m: SlackPageMessage) => string, isEnough: (were: number, are: number) => boolean) => {
    const found = new Set(ids.values());
    const now = Map.groupBy(shown.filter(m => !found.has(m)), m => `${minuteOf(m.ts)} ${ofShown(m)}`);
    for (const [key, were] of Map.groupBy(blocks.filter(b => !ids.has(b)), b => `${b.minute} ${ofBlock(b)}`)) {
      const are = now.get(key) ?? [];
      if (isEnough(were.length, are.length)) were.forEach((b, i) => ids.set(b, are[i]!));
    }
  };
  pair(textOf, textOf, (were, are) => are >= were);
  pair(markerOf, m => m.thread ? BROADCAST : m.isReply ? REPLY : '', (were, are) => are === were);
  const firstOf = (minute: number): string => {
    for (let at = minute * 1000; ; at++) {
      const ts = (at / 1e6).toFixed(6);
      if (!taken.has(ts)) { taken.add(ts); return ts; }
    }
  };
  // Slack puts nothing on a day that is older than it.
  return blocks.filter(b => b.minute >= Math.floor(dayStart / 60_000) * 60_000).map(b => {
    const is = ids.get(b), marker = markerOf(b);
    return below({ ts: is?.ts ?? firstOf(b.minute), lines: b.lines, isReply: marker === REPLY, thread: marker === BROADCAST ? is?.thread ?? '0' : null,
      isPlace: b.lines.length === 1 && b.words.slice(marker.length).trim() === DELETED });
  });
}

/** A person's own Slack is thousands of pages that change all day: saved and searchable, but no model is paid to read one. */
const NO_PAID_READING = { facts_backstop: false, extract_atoms: false, conversation_parseable: false };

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
    ...(channel.kind ? NO_PAID_READING : {}),
  };
  const lines = [`# ${inline(names.title)} ${day}`, '',
    `${names.line} (${channel.id}) · **Day:** ${day} (${input.timezone}${channel.kind && input.timezone !== 'UTC' ? ', message times in UTC' : ''}) · **Messages:** ${count}`, '', ...messages.flatMap(m => m.lines)];
  const page = `---\n${dumpFrontmatterYaml(frontmatter, { lineWidth: 1000 })}---\n\n${lines.join('\n')}\n`;
  const bytes = Buffer.byteLength(page, 'utf8');
  if (bytes > MAX_SLACK_PAGE_BYTES) throw new SlackPageTooLargeError(bytes);
  return page;
}
