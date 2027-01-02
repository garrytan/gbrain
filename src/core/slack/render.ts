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
import { withoutOwnText } from '../google/own-text-section.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { BUILTIN_PATTERNS } from '../conversation-parser/builtins.ts';
import { withAgedEntries, type SlackPageEntry, type SlackStoredDay } from './aging.ts';
import type { SlackAccount, SlackChannelInfo, SlackMessage, SlackSkippable, SlackUser } from './types.ts';

/** A rendered page larger than this is held, never truncated. */
export const MAX_SLACK_PAGE_BYTES = 2 * 1024 * 1024;
/** Bumped when the render changes, so every day in the lookback re-renders once. */
const RENDER_VERSION = 1;
const DELETED = '_(message deleted)_';
const REPLY = '↳ ';
const BROADCAST = `${REPLY}(thread reply, also sent to the channel) `;
/** The first line of a message on a page, but not of one it forwards. */
const ENTRY_RE = /^\*\*(.+?)\*\* \((\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}) ([AP])M\): (?!↪ \(forwarded by )(.*)$/;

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
  /** What the stored page has, when Slack dropped some of it by age. */
  aged?: SlackStoredDay;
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
  const text = `${marker}${lines.shift() ?? ''}`;
  for (let i = 0; i < lines.length; i++) if (BUILTIN_PATTERNS.some(p => p.regex.test(lines[i]!.trim()))) lines[i] = `\\${lines[i]}`;
  // An author the workspace does not list goes by the name Slack sent with the forward.
  const quoted = forwards.flatMap(f => messageLines({ ...f, user: f.user && users[f.user] && users[f.user]!.name !== f.user ? f.user : undefined, username: f.username ?? f.user },
    users, `↪ (forwarded by ${speakerName(base)}${f.writtenAt ? `, written ${anchorTime(f.writtenAt)}` : ''}) `));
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

/** The messages and replies of a day page, each with the lines under it up to the next one or an empty line. */
export function slackPageEntries(text: string): SlackPageEntry[] {
  const entries: SlackPageEntry[] = [];
  let open: SlackPageEntry | null = null;
  for (const line of text.split('\n')) {
    const [, speaker, day, hour, minute, half, said] = ENTRY_RE.exec(line) ?? [];
    if (said !== undefined) {
      const isBroadcast = said.startsWith(BROADCAST);
      open = { at: Date.parse(`${day}T${String(Number(hour) % 12 + (half === 'P' ? 12 : 0)).padStart(2, '0')}:${minute}:00Z`), isPlace: said.endsWith(DELETED),
        isBroadcast, isReply: !isBroadcast && said.startsWith(REPLY), speaker: speaker!, said, lines: [line] };
      entries.push(open);
    } else if (!line.trim()) open = null;
    else if (open) { open.lines.push(line); open.said += `\n${line}`; }
  }
  return entries;
}

/** What a stored day page has, without what others wrote on it. */
export function slackStoredDay({ compiled_truth, frontmatter }: { compiled_truth: string; frontmatter?: Record<string, unknown> | null }): SlackStoredDay {
  const thread = frontmatter?.slack_thread_ts;
  return { entries: slackPageEntries(withoutOwnText(compiled_truth)), thread: typeof thread === 'string' && Number(thread) > 0 ? thread : null };
}

export function renderSlackDay(input: SlackDayInput): string {
  const { channel, day } = input;
  const isPrivate = input.privateOnly || channel.isPrivate;
  const shown = input.messages.filter(m => !skippedMessage(m, input.skip));
  let body: string[] = [];
  let count = 0;
  for (const m of shown) {
    const broadcast = m.subtype === 'thread_broadcast';
    body.push(...messageLines(m, input.users, broadcast ? BROADCAST : ''));
    count++;
    if (broadcast) continue;
    for (const reply of input.replies.get(m.ts) ?? []) {
      if (reply.subtype === 'thread_broadcast' || skippedMessage(reply, input.skip)) continue;
      body.push(...messageLines(reply, input.users, REPLY));
      count++;
    }
  }
  if (input.aged) {
    const entries = withAgedEntries(input.aged.entries, slackPageEntries(body.join('\n')));
    body = entries.flatMap(e => e.lines);
    count = entries.length;
  }
  const threads = [input.aged?.thread, ...shown.filter(m => m.subtype === 'thread_broadcast').map(m => m.thread_ts)].filter(ts => !!ts).sort((a, b) => Number(a) - Number(b));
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
    ...(threads[0] ? { slack_thread_ts: threads[0] } : {}),
    ...(isPrivate ? { visibility: 'private' } : {}),
  };
  const lines = [`# ${inline(names.title)} ${day}`, '',
    `${names.line} (${channel.id}) · **Day:** ${day} (${input.timezone}) · **Messages:** ${count}`, '', ...body];
  const page = `---\n${dumpFrontmatterYaml(frontmatter, { lineWidth: 1000 })}---\n\n${lines.join('\n')}\n`;
  const bytes = Buffer.byteLength(page, 'utf8');
  if (bytes > MAX_SLACK_PAGE_BYTES) throw new SlackPageTooLargeError(bytes);
  return page;
}
