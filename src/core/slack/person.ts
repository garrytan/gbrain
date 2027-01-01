/**
 * Slack read as the person: every conversation they are in (direct and group
 * messages, private and public channels), one page per conversation and day,
 * with their own user token. This part knows no database. It takes a `SlackApi`
 * and a `SlackShelf`, which saves pages and the position on whichever engine
 * holds the brain.
 *
 * A run has two halves. First what is new: each conversation's last
 * `LOOKBACK_DAYS` are read whole and every day that changed is made again from
 * scratch, so edits, deletions and replies arrive. Once a day the same read
 * goes back `THREAD_DAYS`, which finds replies to older threads and, by reading
 * every recently active thread again, edited replies, which Slack reports
 * nowhere else. Then the past: older history is read backwards, whole days at a
 * time and the newest first across all conversations, and goes on where the
 * last run stopped. A day that fails, or that a run ends in, is set aside and
 * tried by itself later.
 *
 * Nothing waits forever, however short the runs are. The conversation whose
 * last full read is longest ago comes first. One that used up a whole run by
 * itself goes last the next time and is read over `LOOKBACK_DAYS` only. And a
 * run that didn't come to the older history leaves it the start of the next.
 *
 * With `start`, nothing written before that moment is read into a page, except
 * the first message of an older thread that got replies after it.
 *
 * Nothing is ever removed because Slack stopped answering: a page goes only
 * when a complete read of its day came back without messages. A revoked token,
 * a workspace or a conversation the person left, and the days a free workspace
 * hides all leave the pages as they are. So do messages a workspace deletes by
 * age: past `LOOKBACK_DAYS`, a message that is gone counts as deleted only
 * while Slack still shows an older one in the same conversation.
 *
 * Every page is private, and a shelf that others could read is refused before
 * the first request.
 */
import { ConnectorAuthError, ConnectorRateLimitedError, ConnectorRunLimitError } from '../connectors/client.ts';
import { connectorRender } from '../connectors/connector-text.ts';
import { classifyConnectorError } from '../connectors/item-holds.ts';
import { SlackScopeMissingError, type SlackApi, type SlackHistoryPage } from './client.ts';
import { forwardedMessages, nextSlackDay, renderSlackDay, skippedMessage, slackAlignToDay, slackDayFingerprint, slackDayKey, slackDayStartMs, slackPagePath } from './render.ts';
import { SLACK_CHAT_KINDS, type SlackAccount, type SlackChannelInfo, type SlackChat, type SlackChatKind, type SlackMessage, type SlackSkippable, type SlackUser } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const LOOKBACK_DAYS = 7;
export const THREAD_DAYS = 60;
/** A conversation without a message for this long is quiet, and is looked at every `QUIET_EVERY_MS` instead of every run. */
const QUIET_AFTER_MS = 14 * DAY;
const QUIET_EVERY_MS = 3 * HOUR;
/** A day set aside after a failure is tried again after this long. */
const AGAIN_EVERY_MS = 3 * HOUR;
/** So much of a run goes to older history at most, so new messages don't wait for it. */
const HISTORY_MS = 10 * 60_000;
/** After so many failures in a row it isn't one conversation's or one day's trouble. */
const FAILURES_IN_A_ROW = 5;
const PEOPLE_MAX_AGE_MS = 7 * DAY;
/** More unknown people than this are looked up with the workspace's list instead of one by one. */
const PEOPLE_ONE_BY_ONE = 30;
/** So much of that list is read at most (5,000 people). In a larger workspace the others are looked up one by one, so a run always gets further. */
const PEOPLE_LIST_PAGES = 25;
const SAVE_POSITION_EVERY_MS = 30_000;

export interface SlackPersonSettings {
  /** The IANA zone whose midnight starts a page. Another zone or start needs a new position. */
  timezone: string;
  /** Epoch ms; nothing older is loaded. Null: everything Slack still has. */
  start: number | null;
  /** The kinds of conversation to read. */
  kinds: readonly SlackChatKind[];
  /** Conversation ids the owner leaves out. Nothing is asked about them. */
  leaveOut: readonly string[];
  skip: readonly SlackSkippable[];
}

export interface SlackChatPosition {
  /** Everything before this was read at least once, except what is `missing`. */
  read_to: number | null;
  read_at: number;
  /** When the last read over `THREAD_DAYS` was. */
  threads_at: number;
  /** The newest message seen. */
  newest: number | null;
  /** Older history still to read, the newest first: from <= time < to. */
  missing: Array<{ from: number; to: number }>;
  /** The days of the last `THREAD_DAYS` that have a page: the fingerprint of the messages it was made from, the first one's time, and when it was made. */
  days: Record<string, { print: string; first: number; read_at: number }>;
  /** Days set aside because their page could not be made or saved, or the run ended in them, with when to try them again. */
  again?: Record<string, number>;
  /** The people of a group message, which has no name of its own. */
  members?: string[];
  failing?: true;
  /** It used up a run that began with it. */
  too_long?: true;
}

export interface SlackPersonPosition {
  version: 1;
  account: { team: string; user: string } | null;
  chats: Record<string, SlackChatPosition>;
  people: Record<string, SlackUser>;
  people_at: number | null;
  /** The last run ended before it came to the older history. */
  history_waits?: boolean;
}

export interface SlackPersonPage { path: string; markdown: string; chat: string; day: string }

/** Where the pages and the position go. Saving a page again, or removing one that isn't there, must change nothing. */
export interface SlackShelf {
  /** Throws unless only the owner can read what is saved here. */
  assertOwnerOnly(): Promise<void>;
  position(): Promise<SlackPersonPosition | null>;
  savePosition(position: SlackPersonPosition): Promise<void>;
  /** False when the page was there already, word for word. */
  savePage(page: SlackPersonPage): Promise<boolean>;
  removePage(path: string): Promise<void>;
}

/** Why a run ended before it was through. The position is saved, and the next run goes on from there. */
export interface SlackStop { reason: 'signed_out' | 'permission_missing' | 'rate_limited' | 'run_limit' | 'cancelled' | 'failing'; message: string; retryAt?: number }

export interface SlackPersonResult {
  saved: number;
  removed: number;
  /** Conversations looked at in this run. */
  read: number;
  /** Something is still missing: older history, or a day set aside. */
  moreHistory: boolean;
  /** By id only, so they can be shown in a log. */
  problems: Array<{ chat: string; day?: string; code: string }>;
  stopped: SlackStop | null;
}

/** The token isn't this person's: another person, another workspace, or a bot. Nothing was read. */
export class SlackPersonMismatchError extends Error {
  constructor(readonly code: 'connector_account_changed' | 'connector_bot_token', message: string) {
    super(message);
    this.name = 'SlackPersonMismatchError';
  }
}

const ms = (ts: string | undefined) => Number(ts ?? NaN) * 1000;
const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

function stopOf(error: unknown, signal?: AbortSignal): SlackStop | null {
  const message = error instanceof Error ? error.message : String(error);
  if (signal?.aborted) return { reason: 'cancelled', message: 'slack: the run was cancelled' };
  if (error instanceof ConnectorAuthError) return { reason: 'signed_out', message };
  if (error instanceof SlackScopeMissingError) return { reason: 'permission_missing', message };
  if (error instanceof ConnectorRateLimitedError) return { reason: 'rate_limited', message, ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
  if (error instanceof ConnectorRunLimitError) return { reason: 'run_limit', message };
  return error instanceof StopRun ? error.stop : null;
}
class StopRun extends Error { constructor(readonly stop: SlackStop) { super(stop.message); } }

export interface SlackPersonOpts { now?: () => number; signal?: AbortSignal }

/** One run. Throws for a wrong token and for a shelf that can't take pages; everything else is in the result. */
export async function readSlackAsPerson(api: SlackApi, shelf: SlackShelf, settings: SlackPersonSettings, opts: SlackPersonOpts = {}): Promise<SlackPersonResult> {
  await shelf.assertOwnerOnly();
  const result: SlackPersonResult = { saved: 0, removed: 0, read: 0, moreHistory: false, problems: [], stopped: null };
  let account: SlackAccount;
  try { account = await api.authTest(opts.signal); } catch (error) {
    result.stopped = stopOf(error, opts.signal);
    if (result.stopped) return result;
    throw error;
  }
  if (account.botId || !account.botUserId) throw new SlackPersonMismatchError('connector_bot_token', 'slack: this is an app\'s own token, which reads only the channels the app was added to; the User OAuth Token (xoxp-…) is needed');
  const position = await shelf.position() ?? { version: 1, account: null, chats: {}, people: {}, people_at: null };
  const who = { team: account.teamId, user: account.botUserId };
  if (position.account && (position.account.team !== who.team || position.account.user !== who.user)) {
    throw new SlackPersonMismatchError('connector_account_changed', position.account.team !== who.team
      ? 'slack: this token belongs to another workspace than the one these pages came from' : 'slack: this token belongs to another person than the one these pages came from');
  }
  if (!position.account) {
    // Before the first page, so that a run that breaks off can't be continued with somebody else's token.
    position.account = who;
    await shelf.savePosition(position);
  }
  await new PersonRun(api, shelf, settings, opts, account, position, result).run();
  return result;
}

class PersonRun {
  private readonly now: () => number;
  private readonly runStart: number;
  private readonly signal?: AbortSignal;
  private listing: Map<string, SlackUser> | null = null;
  private failures = 0;
  private positionSavedAt: number;

  constructor(private readonly api: SlackApi, private readonly shelf: SlackShelf, private readonly settings: SlackPersonSettings, opts: SlackPersonOpts,
    private readonly account: SlackAccount, private readonly position: SlackPersonPosition, private readonly result: SlackPersonResult) {
    this.now = opts.now ?? Date.now;
    this.signal = opts.signal;
    this.runStart = this.positionSavedAt = this.now();
  }

  async run(): Promise<void> {
    try {
      const chats = (await this.api.conversations(this.signal))
        .filter(chat => this.settings.kinds.includes(chat.kind) && !this.settings.leaveOut.includes(chat.id))
        .sort((a, b) => SLACK_CHAT_KINDS.indexOf(a.kind) - SLACK_CHAT_KINDS.indexOf(b.kind));
      const rank = (chat: SlackChat) => { const at = this.position.chats[chat.id]; return at?.too_long ? Infinity : at?.read_at ?? 0; };
      const due = chats.filter(chat => this.isDue(chat)).sort((a, b) => rank(a) === rank(b) ? 0 : rank(a) - rank(b));
      const historyFirst = this.position.history_waits === true;
      const readOld = async () => {
        this.position.history_waits = false;
        await this.readHistory(chats);
        await this.tryAgain(chats);
      };
      try {
        if (historyFirst) await readOld(); else this.position.history_waits = true;
        for (const [i, chat] of due.entries()) {
          const at = this.chatPosition(chat.id);
          try {
            if (!await this.attempt(chat.id, () => this.readNew(chat))) Object.assign(at, { failing: true, read_at: this.runStart });
          } catch (error) {
            if (i === 0 && !historyFirst && stopOf(error, this.signal)?.reason === 'run_limit') at.too_long = true;
            throw error;
          }
        }
        await readOld();
      } finally {
        this.result.moreHistory = chats.some(chat => {
          const at = this.position.chats[chat.id];
          return !at || at.read_to === null || at.missing.length > 0 || at.again !== undefined;
        });
      }
    } catch (error) {
      this.result.stopped = stopOf(error, this.signal);
      if (!this.result.stopped) {
        await this.shelf.savePosition(this.position).catch(() => undefined);
        throw error;
      }
    }
    await this.shelf.savePosition(this.position);
  }

  private isDue(chat: SlackChat): boolean {
    const at = this.position.chats[chat.id];
    if (!at || at.read_to === null) return !at?.failing || this.runStart - at.read_at >= QUIET_EVERY_MS;
    const since = this.runStart - at.read_at;
    if (chat.isArchived) return since >= DAY;
    return since >= QUIET_EVERY_MS || (!at.failing && at.newest !== null && this.runStart - at.newest < QUIET_AFTER_MS);
  }

  /** Runs `work` for one conversation or day. Its own trouble is noted and the run goes on; anything wider ends the run. */
  private async attempt(chat: string, work: () => Promise<void>, day?: string): Promise<boolean> {
    const failuresBefore = this.failures;
    try {
      this.signal?.throwIfAborted();
      await work();
      if (this.failures === failuresBefore) this.failures = 0;
      return true;
    } catch (error) {
      const failure = classifyConnectorError(error);
      if (stopOf(error, this.signal) || failure.scope !== 'item') throw error;
      const code = (error as { slackError?: string }).slackError ?? failure.code;
      this.result.problems.push({ chat, ...(day ? { day } : {}), code });
      // An answer from Slack about this one conversation, or a day that is too large, says nothing about the next.
      if (!(error as { slackError?: string }).slackError && failure.class === 'transient' && ++this.failures >= FAILURES_IN_A_ROW) throw new StopRun({ reason: 'failing', message: `slack: ${this.failures} reads or saves failed in a row (${code}); the run stopped` });
      return false;
    }
  }

  private chatPosition(id: string): SlackChatPosition {
    return this.position.chats[id] ??= { read_to: null, read_at: 0, threads_at: 0, newest: null, missing: [], days: {} };
  }

  private async savePositionSometimes(): Promise<void> {
    if (this.now() - this.positionSavedAt < SAVE_POSITION_EVERY_MS) return;
    await this.shelf.savePosition(this.position);
    this.positionSavedAt = this.now();
  }

  private dayStart(at: number): number { return slackAlignToDay(at, this.settings.timezone); }

  /** Whether a day is recent enough to be read again. */
  private isKept(day: string): boolean { return slackDayStartMs(day, this.settings.timezone) >= this.runStart - (THREAD_DAYS + 1) * DAY; }

  /** Whether a day's first message, which its page has, is gone. Messages age out from the oldest on, so the page may hold more than Slack still shows. */
  private isCut(at: SlackChatPosition, day: string, messages: readonly SlackMessage[]): boolean {
    const saved = at.days[day];
    return saved !== undefined && ms(messages[0]!.ts) > saved.first;
  }

  /** What belongs on a page: with `start`, a message from before it only if its thread got a reply since. */
  private wanted(m: SlackMessage): boolean {
    const { start, skip } = this.settings;
    return !skippedMessage(m, skip) && (start === null || ms(m.ts) >= start || ((m.reply_count ?? 0) > 0 && ms(m.latest_reply) >= start));
  }

  private byDay(messages: readonly SlackMessage[]): Map<string, SlackMessage[]> {
    const days = new Map<string, SlackMessage[]>();
    for (const m of [...messages].sort((a, b) => Number(a.ts) - Number(b.ts))) {
      if (!this.wanted(m)) continue;
      const day = slackDayKey(ms(m.ts), this.settings.timezone);
      const list = days.get(day);
      if (list) list.push(m); else days.set(day, [m]);
    }
    return days;
  }

  /** Every message with from <= time < to. */
  private async readAll(chat: string, from: number, to: number): Promise<{ messages: SlackMessage[]; limited: boolean }> {
    const messages: SlackMessage[] = [];
    let limited = false;
    let cursor: string | null = null;
    do {
      const page = await this.api.historyPage(chat, { oldest: from / 1000, latest: to / 1000, cursor }, this.signal);
      messages.push(...page.messages);
      limited ||= page.limited;
      cursor = page.next;
    } while (cursor);
    return { messages, limited };
  }

  private async readNew(chat: SlackChat): Promise<void> {
    const at = this.chatPosition(chat.id);
    const isFirst = at.read_to === null;
    const lookback = this.dayStart(this.runStart - LOOKBACK_DAYS * DAY);
    const withThreads = !isFirst && !at.too_long && this.runStart - at.threads_at >= DAY;
    let from = withThreads ? this.dayStart(this.runStart - THREAD_DAYS * DAY) : lookback;
    // After a long time without a run, what lies before is read as history, so that this read stays short.
    const gap = at.read_to !== null && this.dayStart(at.read_to) < from ? { from: this.dayStart(at.read_to), to: from } : null;
    // Older days are the history's, which hasn't come that far yet.
    if (at.missing.length) from = Math.max(from, at.missing[0]!.to);
    const { messages, limited } = await this.readAll(chat.id, from, this.runStart);
    this.result.read++;
    const info = await this.named(chat, at);
    const days = this.byDay(messages);
    const earliest = messages.length ? slackDayKey(messages.reduce((min, m) => Math.min(min, ms(m.ts)), Infinity), this.settings.timezone) : null;
    const mayHaveAgedOut = (day: string) => slackDayStartMs(day, this.settings.timezone) < lookback && (earliest === null || day <= earliest);
    for (const [day, list] of days) {
      if (mayHaveAgedOut(day) && this.isCut(at, day, list)) continue;
      if (at.again?.[day] !== undefined) continue;
      const saved = at.days[day];
      // Not twice within half a day, so that a conversation larger than one run gets through its threads over several.
      const isThreadActive = withThreads && this.runStart - (saved?.read_at ?? 0) >= DAY / 2 && list.some(m => ms(m.latest_reply) >= lookback);
      const print = slackDayFingerprint({ channel: info, messages: list, privateOnly: true });
      if (saved?.print !== print || isThreadActive) await this.saveDay(info, at, day, list);
    }
    for (const day of Object.keys(at.days)) {
      if (limited || days.has(day) || mayHaveAgedOut(day) || slackDayStartMs(day, this.settings.timezone) < from) continue;
      await this.attempt(chat.id, () => this.removeDay(chat.id, at, day), day);
    }
    const newest = messages.reduce((max, m) => Math.max(max, ms(m.ts)), 0);
    if (newest > (at.newest ?? 0)) at.newest = newest;
    if (isFirst && (this.settings.start === null || this.settings.start < from)) at.missing = [{ from: this.settings.start === null ? 0 : this.dayStart(this.settings.start), to: from }];
    if (gap) at.missing.unshift(gap);
    if (isFirst || withThreads) at.threads_at = this.runStart;
    at.read_to = at.read_at = this.runStart;
    delete at.failing;
    delete at.too_long;
    const isToCome = (day: string) => at.again?.[day] !== undefined || at.missing.some(r => slackDayStartMs(day, this.settings.timezone) >= r.from && slackDayStartMs(day, this.settings.timezone) < r.to);
    for (const day of Object.keys(at.days)) if (!this.isKept(day) && !isToCome(day)) delete at.days[day];
    await this.savePositionSometimes();
  }

  /** The days set aside, each read by itself and the longest waiting first. */
  private async tryAgain(chats: readonly SlackChat[]): Promise<void> {
    const days = chats.flatMap(chat => Object.entries(this.position.chats[chat.id]?.again ?? {}).map(([day, due]) => ({ chat, day, due })))
      .filter(({ due }) => due <= this.runStart).sort((a, b) => a.due - b.due);
    const lookback = this.dayStart(this.runStart - LOOKBACK_DAYS * DAY);
    for (const { chat, day } of days) {
      const at = this.position.chats[chat.id]!;
      at.again![day] = this.runStart + AGAIN_EVERY_MS;
      await this.attempt(chat.id, async () => {
        const start = slackDayStartMs(day, this.settings.timezone);
        const { messages } = await this.readAll(chat.id, start, Math.min(this.runStart, slackDayStartMs(nextSlackDay(day), this.settings.timezone)));
        const list = this.byDay(messages).get(day);
        // If messages aged out or were deleted, the next read over `THREAD_DAYS` sees.
        if (!list || (start < lookback && this.isCut(at, day, list))) this.settled(at, day);
        else await this.saveDay(await this.named(chat, at), at, day, list);
      }, day);
      await this.savePositionSometimes();
    }
  }

  private settled(at: SlackChatPosition, day: string): void {
    if (at.again) delete at.again[day];
    if (at.again && Object.keys(at.again).length === 0) delete at.again;
  }

  /** Older history, a few whole days at a time, always in the conversation that has come back least far. */
  private async readHistory(chats: readonly SlackChat[]): Promise<void> {
    const until = this.now() + HISTORY_MS;
    const open = new Map(chats.filter(chat => this.position.chats[chat.id]?.missing.length && !this.position.chats[chat.id]!.failing).map(chat => [chat.id, chat]));
    const to = (chat: SlackChat) => this.position.chats[chat.id]!.missing[0]!.to;
    while (open.size > 0 && this.now() < until) {
      const next = [...open.values()].reduce((a, b) => to(b) > to(a) ? b : a);
      const at = this.position.chats[next.id]!;
      const isRead = await this.attempt(next.id, () => this.readOlder(next, at));
      if (!isRead || at.missing.length === 0) open.delete(next.id);
      await this.savePositionSometimes();
    }
  }

  private async readOlder(chat: SlackChat, at: SlackChatPosition): Promise<void> {
    const range = at.missing[0]!;
    const { from, to } = range;
    const messages: SlackMessage[] = [];
    let cursor: string | null = null;
    let firstDay = '';
    // A request ends anywhere in a day. That day waits until it is whole, and at least one whole day comes with each step.
    do {
      const page: SlackHistoryPage = await this.api.historyPage(chat.id, { oldest: from / 1000, latest: to / 1000, cursor }, this.signal).catch(error => {
        // Until here it was all one day.
        if (firstDay && this.isOutOfTime(error)) {
          (at.again ??= {})[firstDay] ??= this.runStart;
          range.to = slackDayStartMs(firstDay, this.settings.timezone);
        }
        throw error;
      });
      messages.push(...page.messages);
      cursor = page.next;
      firstDay = messages.length ? slackDayKey(messages.reduce((min, m) => Math.min(min, ms(m.ts)), Infinity), this.settings.timezone) : '';
    } while (cursor && !messages.some(m => slackDayKey(ms(m.ts), this.settings.timezone) !== firstDay));
    const info = await this.named(chat, at);
    for (const [day, list] of [...this.byDay(messages)].reverse()) {
      if (cursor && day === firstDay) continue;
      if (at.again?.[day] === undefined && !this.isCut(at, day, list)) await this.saveDay(info, at, day, list);
      // Day by day, so that a run that ends here has come this far.
      range.to = slackDayStartMs(day, this.settings.timezone);
      await this.savePositionSometimes();
    }
    if (cursor) range.to = slackDayStartMs(nextSlackDay(firstDay), this.settings.timezone); else at.missing.shift();
  }

  private isOutOfTime(error: unknown): boolean { return ['run_limit', 'rate_limited'].includes(stopOf(error, this.signal)?.reason ?? ''); }

  /** Makes and saves one day from all its messages. A failure sets the day aside. */
  private async saveDay(info: SlackChannelInfo, at: SlackChatPosition, day: string, messages: SlackMessage[]): Promise<void> {
    const setAside = (until: number) => { (at.again ??= {})[day] = until; };
    const isSaved = await this.attempt(info.id, async () => {
      const replies = new Map<string, SlackMessage[]>();
      for (const m of messages) {
        if (!(m.reply_count ?? 0) || m.subtype === 'thread_broadcast') continue;
        replies.set(m.ts, (await this.api.replies(info.id, m.ts, this.signal)).filter(r => this.settings.start === null || ms(r.ts) >= this.settings.start));
      }
      await this.knowPeople([...messages, ...[...replies.values()].flat()].flatMap(m => [m, ...forwardedMessages(m)])
        .flatMap(m => [...(m.user ? [m.user] : []), ...[...(m.text ?? '').matchAll(MENTION_RE)].map(match => match[1]!)]));
      const path = slackPagePath(info.id, day);
      const markdown = connectorRender(renderSlackDay({ channel: info, day, timezone: this.settings.timezone, account: this.account, messages, replies,
        users: this.position.people, privateOnly: true, skip: this.settings.skip }), { path, slack_channel_id: info.id });
      if (await this.shelf.savePage({ path, markdown, chat: info.id, day })) this.result.saved++;
    }, day).catch(error => {
      if (this.isOutOfTime(error)) setAside(at.again?.[day] ?? this.runStart);
      throw error;
    });
    if (!isSaved) { setAside(this.runStart + AGAIN_EVERY_MS); return; }
    this.settled(at, day);
    if (this.isKept(day)) at.days[day] = { print: slackDayFingerprint({ channel: info, messages, privateOnly: true }), first: ms(messages[0]!.ts), read_at: this.runStart };
    else delete at.days[day];
  }

  private async removeDay(chat: string, at: SlackChatPosition, day: string): Promise<void> {
    await this.shelf.removePage(slackPagePath(chat, day));
    delete at.days[day];
    this.settled(at, day);
    this.result.removed++;
  }

  /** The conversation with the name its pages carry: the channel's, or the people's. */
  private async named(chat: SlackChat, at: SlackChatPosition): Promise<SlackChannelInfo> {
    let { name } = chat;
    const people = this.position.people;
    if (chat.kind === 'dm' && chat.with) {
      await this.knowPeople([chat.with]);
      name = chat.with === this.account.botUserId ? 'yourself' : people[chat.with]?.name ?? chat.with;
    } else if (chat.kind === 'group_dm') {
      const others = (at.members ??= await this.api.members(chat.id, this.signal)).filter(id => id !== this.account.botUserId);
      await this.knowPeople(others);
      if (others.length) name = others.map(id => people[id]?.name ?? id).sort().join(', ');
    }
    return { id: chat.id, kind: chat.kind, name, isPrivate: chat.kind !== 'channel', isArchived: chat.isArchived };
  }

  /** Looks up the names that are missing, and all of them again once a week. */
  private async knowPeople(ids: readonly string[]): Promise<void> {
    const { people } = this.position;
    const isOld = this.position.people_at === null || this.runStart - this.position.people_at >= PEOPLE_MAX_AGE_MS;
    const unknown = () => [...new Set(ids)].filter(id => /^[UW][A-Z0-9]+$/.test(id) && !people[id]);
    if (unknown().length === 0 && !isOld) return;
    if (!this.listing && (isOld || unknown().length > PEOPLE_ONE_BY_ONE)) {
      this.listing = await this.api.usersList(this.signal, PEOPLE_LIST_PAGES);
      this.position.people_at = this.runStart;
      for (const id of Object.keys(people)) {
        const now = this.listing.get(id);
        if (now) people[id] = now; else if (people[id]!.name === id) delete people[id];
      }
    }
    for (const id of unknown()) people[id] = this.listing?.get(id) ?? await this.api.userInfo(id, this.signal) ?? { name: id, deleted: false, bot: false };
  }
}
