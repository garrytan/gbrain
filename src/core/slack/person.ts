/**
 * Slack read as the person: every conversation they are in (direct and group
 * messages, private and public channels), one page per conversation and day,
 * with their own user token. This part knows no database. It takes a `SlackApi`
 * and a `SlackShelf`, which saves pages and the position on whichever engine
 * holds the brain.
 *
 * What has to be read is kept as spans of time per conversation, and is read
 * newest first in steps of whole days. Each round reads a conversation's last
 * `LOOKBACK_DAYS`, and every day that changed is made again from scratch, so
 * edits, deletions and replies arrive. Once a day the round goes back
 * `THREAD_DAYS` from the last time, which finds replies to older threads and, by reading every
 * recently active thread again, edited replies, which Slack reports nowhere
 * else. Older history is a span of its own, read after what is new.
 *
 * Nothing waits forever, however short the runs are: a step that is done is
 * not repeated in its round, the conversations take turns step by step, the
 * next round of one begins when the last is through, a day that fails or
 * that a run ends in is set aside and tried by itself later, and a run that
 * didn't get through the older history leaves it the start of the next one.
 *
 * With `start`, nothing written before that moment is read into a page, except
 * the first message of an older thread that got replies after it.
 *
 * Nothing is ever removed because Slack stopped answering: a page goes only
 * when a complete read of its day came back without messages. A revoked token,
 * a workspace or a conversation the person left, and the days a free workspace
 * hides all leave the pages as they are. So do messages a workspace deletes by
 * age: after a day, a message that is gone counts as deleted only while Slack
 * still shows an older one in the same conversation. Otherwise the
 * day is made from both: what its page has, and what Slack shows now.
 *
 * Every page is private, and a shelf that others could read is refused before
 * the first request.
 */
import { ConnectorAuthError, ConnectorNetworkError, ConnectorRateLimitedError, ConnectorRunLimitError } from '../connectors/client.ts';
import { connectorRender } from '../connectors/connector-text.ts';
import { parseMarkdown } from '../markdown.ts';
import { classifyConnectorError } from '../connectors/item-holds.ts';
import { SlackAging, type SlackPageMessage } from './aging.ts';
import { CollectorStoppedError, type CollectorStop } from '../connectors/saving.ts';
import { SlackScopeMissingError, type SlackApi, type SlackHistoryPage } from './client.ts';
import { forwardedMessages, markOf, nextSlackDay, renderSlackDay, skippedMessage, slackAlignToDay, slackDayFingerprint, slackDayKey, slackDayMessages, slackDayStartMs, slackPagePath, slackStandingLines, slackStillThere, slackStoredMessages } from './render.ts';
import { SLACK_CHAT_KINDS, type SlackAccount, type SlackChannelInfo, type SlackChat, type SlackChatKind, type SlackMessage, type SlackSkippable, type SlackUser } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const LOOKBACK_DAYS = 7;
export const THREAD_DAYS = 60;
/** A conversation without a message for this long is quiet, and is looked at every `QUIET_EVERY_MS` instead of every run. */
const QUIET_AFTER_MS = 14 * DAY;
const QUIET_EVERY_MS = 3 * HOUR;
/** A conversation or a day that failed is tried again after this long. */
const AGAIN_EVERY_MS = 3 * HOUR;
/** So much of a run goes to older history at most, so new messages don't wait for it. */
const HISTORY_MS = 10 * 60_000;
/** After so many failures in a row it isn't one conversation's or one day's trouble. */
const FAILURES_IN_A_ROW = 5;
/** Slack's own trouble, which says nothing about the conversation that was asked for. */
const SLACK_IS_DOWN = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);
const PEOPLE_MAX_AGE_MS = 7 * DAY;
const SAVE_POSITION_EVERY_MS = 30_000;

export interface SlackPersonSettings {
  /** The IANA zone whose midnight starts a page. It stays what it was for the first page. */
  timezone: string;
  /** Epoch ms; nothing older is loaded. Null: everything Slack still has. It can be moved back later, which loads what lies between; a later one changes nothing, unless the position is gone (`checkChange` refuses it). */
  start: number | null;
  /** The kinds of conversation to read. */
  kinds: readonly SlackChatKind[];
  /** Conversation ids the owner leaves out. Nothing is asked about them. */
  leaveOut: readonly string[];
  skip: readonly SlackSkippable[];
}

/** Whole days still to read: from <= time < to. `threads`: with every thread that had a reply since then, because Slack doesn't show that a reply was edited. */
interface SlackSpan { from: number; to: number; threads?: number }

export interface SlackChatPosition {
  /** When its last round began. Everything before was read at least once, except `recent` and `older`. Null: never. */
  read_to: number | null;
  /** When the last read over `THREAD_DAYS` began. */
  threads_at: number;
  /** The newest message seen. */
  newest: number | null;
  /** What is left of its round. The next one begins when it is through, so that new messages can't keep what lies behind them waiting. */
  recent: SlackSpan | null;
  /** Older history still to read, the newest first. */
  older: SlackSpan[];
  /** The number of its last step for `recent`. The lowest is next. */
  turn: number;
  /** The days with a page that may be read again, which `begin` sorts out: the fingerprint of the messages it was made from. */
  days: Record<string, string>;
  /** Days set aside because their page could not be made or saved, or the run ended in them, with when to try them again. */
  again?: Record<string, number>;
  /** The people of a group message, which has no name of its own. */
  members?: string[];
  /** It could not be read, and is tried again then. */
  failed_until?: number;
  /** What could not be read of it the last time. */
  failed?: 'recent' | 'older';
}

export interface SlackPersonPosition {
  version: 1;
  account: { team: string; user: string } | null;
  timezone?: string;
  start?: number | null;
  chats: Record<string, SlackChatPosition>;
  /** Everyone the pages name, and when they were looked up. */
  people: Record<string, SlackUser & { at: number }>;
  /** How many steps for `recent` there were. */
  turns: number;
  /** A page was saved. Until then another time zone or a later start begins anew. */
  has_pages?: true;
  /** The last run ended before it was through with the older history's part. */
  older_waits?: boolean;
}

export interface SlackPersonPage { path: string; markdown: string; chat: string; day: string }

/** Where the pages and the position go. Saving a page again, or removing one that isn't there, must change nothing. */
export interface SlackShelf {
  /** Throws unless only the owner can read what is saved here. */
  assertOwnerOnly(): Promise<void>;
  position(): Promise<SlackPersonPosition | null>;
  /** With `chat`, nothing but that conversation's part and what belongs to none has changed since the last time. */
  savePosition(position: SlackPersonPosition, chat?: string): Promise<void>;
  /** False when the page was there already, word for word. */
  savePage(page: SlackPersonPage): Promise<boolean>;
  /** The day's page as it is saved, with a save that is still on its way. */
  page(path: string, chat: string, day: string, asItStands?: boolean): Promise<string | null>;
  /** The days of a conversation that have a page, for a position that doesn't know them. */
  days?(chat: string): Promise<string[]>;
  removePage(path: string, chat: string, day: string): Promise<void>;
  /** Tells the owner what could not be read or made. Saving or removing the day's page takes that back, and `readAgain` a whole conversation. */
  setAside?(error: unknown, chat: string, day?: string): Promise<void>;
  readAgain?(chat: string): Promise<void>;
  /** What the owner was told of and is due for another try, also when the position doesn't know it: after `--full`, or a run that was killed. */
  toldOf?(): Array<{ chat: string; day?: string }>;
}

/** Why a run ended before it was through. The position is saved, and the next run goes on from there. */
export type SlackStop = CollectorStop;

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
const unread = (): SlackChatPosition => ({ read_to: null, threads_at: 0, newest: null, recent: null, older: [], turn: 0, days: {} });
const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

function stopOf(error: unknown, signal?: AbortSignal): SlackStop | null {
  const message = error instanceof Error ? error.message : String(error);
  if (signal?.aborted) return { reason: 'cancelled', message: 'slack: the run was cancelled' };
  if (error instanceof ConnectorAuthError) return { reason: 'signed_out', message };
  if (error instanceof SlackScopeMissingError) return { reason: 'permission_missing', message };
  if (error instanceof ConnectorRateLimitedError) return { reason: 'rate_limited', message, ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
  if (error instanceof ConnectorRunLimitError) return { reason: 'run_limit', message };
  return error instanceof StopRun || error instanceof CollectorStoppedError ? error.stop : null;
}

/** Slack didn't answer, or not with an answer: nothing is wrong with the account, and the next run tries again. */
const unreachable = (error: unknown): SlackStop | null => error instanceof ConnectorNetworkError || ['network', 'http_5xx'].includes(classifyConnectorError(error).code) ? { reason: 'failing', message: error instanceof Error ? error.message : String(error) } : null;

/** The same days in as few spans as they need, the newest first. */
function joined(spans: readonly SlackSpan[]): SlackSpan[] {
  const out: SlackSpan[] = [];
  for (const span of [...spans].sort((a, b) => b.to - a.to)) {
    const last = out.at(-1);
    if (last && span.to >= last.from) Object.assign(last, { from: Math.min(last.from, span.from), threads: Math.min(last.threads ?? Infinity, span.threads ?? Infinity) }); else out.push({ ...span });
  }
  return out;
}

/** Where reading begins for a `start`: earlier, because a thread from before it may have replies from after it. Midnight before 1970 began is below 0, which is no time for Slack. */
const firstRead = (start: number | null, timezone: string) => Math.max(0, slackAlignToDay(start === null ? 0 : start - THREAD_DAYS * DAY, timezone));

class StopRun extends Error { constructor(readonly stop: SlackStop) { super(stop.message); } }

export interface SlackPersonOpts {
  now?: () => number;
  signal?: AbortSignal;
  /** Whose messages these are, when the brain knows it apart from the position. */
  account?: { team: string; user: string };
}

/** One run. Throws for a wrong token and for a shelf that can't take pages; everything else is in the result. */
export async function readSlackAsPerson(api: SlackApi, shelf: SlackShelf, settings: SlackPersonSettings, opts: SlackPersonOpts = {}): Promise<SlackPersonResult> {
  await shelf.assertOwnerOnly();
  const result: SlackPersonResult = { saved: 0, removed: 0, read: 0, moreHistory: false, problems: [], stopped: null };
  let account: SlackAccount;
  try { account = await api.authTest(opts.signal); } catch (error) {
    result.stopped = stopOf(error, opts.signal) ?? unreachable(error);
    if (result.stopped) return { ...result, moreHistory: true };
    throw error;
  }
  if (account.botId || !account.botUserId) throw new SlackPersonMismatchError('connector_bot_token', 'slack: this is an app\'s own token, which reads only the channels the app was added to; the User OAuth Token (xoxp-…) is needed');
  const position = await shelf.position() ?? { version: 1, account: null, chats: {}, people: {}, turns: 0 };
  const who = { team: account.teamId, user: account.botUserId };
  const wrong = [opts.account, position.account].find(a => a && (a.team !== who.team || a.user !== who.user));
  if (wrong) {
    throw new SlackPersonMismatchError('connector_account_changed', wrong.team !== who.team
      ? 'slack: this token belongs to another workspace than the one these pages came from' : 'slack: this token belongs to another person than the one these pages came from');
  }
  if (!position.has_pages && position.account && (position.timezone !== settings.timezone || (settings.start ?? 0) > (position.start ?? 0))) {
    Object.assign(position, { timezone: settings.timezone, start: settings.start, chats: Object.fromEntries(Object.keys(position.chats).map(id => [id, unread()])) });
    await shelf.savePosition(position);
  }
  const moved = position.start !== undefined && position.start !== null && (settings.start === null || settings.start < position.start) ? position.start : null;
  if (!position.account || moved !== null) {
    // Before the first page, so that a run that breaks off can't be continued with somebody else's token.
    position.account = who;
    position.timezone ??= settings.timezone;
    if (position.start === undefined || moved !== null) position.start = settings.start;
    if (moved !== null) {
      const to = slackDayStartMs(nextSlackDay(slackDayKey(moved, position.timezone)), position.timezone);
      const from = firstRead(position.start, position.timezone);
      for (const at of Object.values(position.chats)) {
        if (at.read_to !== null && from < to) at.older = joined([...at.older, { from, to }]);
        // These pages lack the replies from before the old start, and what Slack shows of the day itself is still the same.
        for (const day of Object.keys(at.days)) if (slackDayStartMs(day, position.timezone) < to) at.days[day] = '';
      }
    }
    await shelf.savePosition(position);
  }
  await new PersonRun(api, shelf, { ...settings, timezone: position.timezone ?? settings.timezone, start: position.start ?? null }, opts, account, position, result).run();
  return result;
}

class PersonRun {
  private readonly now: () => number;
  private readonly runStart: number;
  private readonly signal?: AbortSignal;
  private failures = 0;
  private readonly aging: SlackAging;
  private positionSavedAt: number;
  /** Conversations nobody has read before. They are loaded at half the pace. */
  private readonly firstTime = new Set<string>();
  /** What `byDay` left out of the days it made last. Who skips something later keeps what the pages have of it. */
  private skipped: SlackMessage[] = [];

  constructor(private readonly api: SlackApi, private readonly shelf: SlackShelf, private readonly settings: SlackPersonSettings, opts: SlackPersonOpts,
    private readonly account: SlackAccount, private readonly position: SlackPersonPosition, private readonly result: SlackPersonResult) {
    this.now = opts.now ?? Date.now;
    this.signal = opts.signal;
    this.runStart = this.positionSavedAt = this.now();
    this.aging = new SlackAging(api, this.now, this.signal);
  }

  async run(): Promise<void> {
    this.result.moreHistory = true;
    try {
      const chats = (await this.api.conversations(this.signal, this.settings.kinds))
        .filter(chat => this.settings.kinds.includes(chat.kind) && !this.settings.leaveOut.includes(chat.id))
        .sort((a, b) => SLACK_CHAT_KINDS.indexOf(a.kind) - SLACK_CHAT_KINDS.indexOf(b.kind));
      const listed = new Set(chats.map(chat => chat.id));
      for (const { id } of chats) {
        const at = this.chatPosition(id);
        if (at.read_to === null || (at.recent && at.newest === null)) this.firstTime.add(id);
      }
      for (const id of Object.keys(this.position.chats)) if (!listed.has(id)) await this.readWell(id);
      for (const { chat, day } of this.shelf.toldOf?.() ?? []) {
        if (!listed.has(chat)) { if (day === undefined) await this.shelf.readAgain?.(chat); continue; }
        const at = this.chatPosition(chat);
        if (day === undefined) at.failed = at.failed === 'older' && at.older.length ? 'older' : 'recent'; else (at.again ??= {})[day] ??= this.runStart;
      }
      try {
        for (const chat of chats) {
          if (!this.position.chats[chat.id]?.recent && this.isDue(chat)) this.begin(this.chatPosition(chat.id));
          await this.knowDays(chat.id);
        }
        const isOlderFirst = this.position.older_waits === true;
        this.position.older_waits = !isOlderFirst;
        if (isOlderFirst) await this.readOlder(chats);
        await this.readRecent(chats);
        if (!isOlderFirst) await this.readOlder(chats);
        this.position.older_waits = false;
      } finally {
        this.result.moreHistory = chats.some(chat => {
          const at = this.position.chats[chat.id];
          return !at || at.read_to === null || at.recent !== null || at.older.length > 0 || at.again !== undefined;
        });
      }
    } catch (error) {
      this.result.stopped = stopOf(error, this.signal) ?? unreachable(error);
      if (!this.result.stopped) {
        await this.shelf.savePosition(this.position).catch(() => undefined);
        throw error;
      }
    }
    await this.shelf.savePosition(this.position);
  }

  private isDue(chat: SlackChat): boolean {
    const at = this.position.chats[chat.id];
    if (!at || at.read_to === null) return true;
    const since = this.runStart - at.read_to;
    if (chat.isArchived) return since >= DAY;
    return since >= QUIET_EVERY_MS || (at.newest !== null && this.runStart - at.newest < QUIET_AFTER_MS);
  }

  /** Begins a conversation's next round: what has to be read from now on. Nothing is asked of Slack yet. */
  private begin(at: SlackChatPosition): void {
    const now = this.runStart;
    const isFirst = at.read_to === null;
    const withThreads = !isFirst && now - at.threads_at >= DAY;
    // A late reply shows only at the first message of its thread, so a look at threads goes back `THREAD_DAYS` from the last one.
    const from = this.dayStart(withThreads ? Math.max(at.threads_at, now - 2 * DAY) - THREAD_DAYS * DAY : now - LOOKBACK_DAYS * DAY);
    const threads = withThreads ? at.threads_at - LOOKBACK_DAYS * DAY : undefined;
    if (isFirst || withThreads) {
      const last = isFirst ? firstRead(this.settings.start, this.settings.timezone) : Math.max(0, this.dayStart(at.threads_at - THREAD_DAYS * DAY));
      // After a longer time without a run, the days further back are read as older history.
      if (last < from) at.older = joined([{ from: last, to: from, threads }, ...at.older]);
      at.threads_at = now;
    }
    const next = at.older[0];
    // Days the older history hasn't come to yet are left to it.
    at.recent = { from: next && next.from <= from ? Math.max(from, next.to) : from, to: now, threads };
    at.read_to = now;
    const kept = Math.min(at.recent.from, this.dayStart(at.threads_at - THREAD_DAYS * DAY));
    for (const day of Object.keys(at.days)) {
      const start = this.startOf(day);
      if (start < kept && at.again?.[day] === undefined && !at.older.some(span => start >= span.from && start < span.to)) delete at.days[day];
    }
  }

  /**
   * The days that have a page and are read now. After `--full`, or a run that was killed right after a page, the position
   * doesn't know them all, and nobody would look at the page of a day of which Slack shows nothing any more.
   */
  private async knowDays(id: string): Promise<void> {
    const at = this.position.chats[id];
    const spans = at ? [...at.recent ? [at.recent] : [], ...at.older] : [];
    if (spans.length === 0) return;
    for (const day of await this.shelf.days?.(id) ?? []) {
      const start = this.startOf(day);
      if (spans.some(span => start >= span.from && start < span.to)) at!.days[day] ??= '';
    }
  }

  /** What is new: one step for each conversation in turn, until nothing is left. */
  private async readRecent(chats: readonly SlackChat[]): Promise<void> {
    const open = new Map(chats.filter(chat => this.position.chats[chat.id]?.recent && !this.isWaiting(chat)).map(chat => [chat.id, chat]));
    const looked = new Set<string>();
    while (open.size > 0) {
      const next = [...open.values()].reduce((a, b) => this.chatPosition(b.id).turn < this.chatPosition(a.id).turn ? b : a);
      const at = this.chatPosition(next.id);
      this.result.read += looked.has(next.id) ? 0 : 1;
      looked.add(next.id);
      const span = at.recent!;
      const { to } = span;
      this.api.takeTime(this.firstTime.has(next.id));
      const isRead = await this.attempt(next.id, async () => { if (await this.step(next, at, span)) at.recent = null; }, 'recent').finally(() => {
        // Without progress, because the run was over, it keeps its turn.
        if (span.to !== to) at.turn = ++this.position.turns;
      });
      if (isRead) delete at.failed_until; else at.failed_until = this.runStart + AGAIN_EVERY_MS;
      if (!isRead || !at.recent) open.delete(next.id);
      await this.savePositionSometimes();
    }
  }

  /** Older history for a while, always in the conversation that has come back least far, then the days set aside. */
  private async readOlder(chats: readonly SlackChat[]): Promise<void> {
    const until = this.now() + HISTORY_MS;
    this.api.takeTime(true);
    const open = new Map(chats.filter(chat => this.position.chats[chat.id]?.older.length && !this.isWaiting(chat)).map(chat => [chat.id, chat]));
    const to = (chat: SlackChat) => this.chatPosition(chat.id).older[0]!.to;
    while (open.size > 0 && this.now() < until) {
      const next = [...open.values()].reduce((a, b) => to(b) > to(a) ? b : a);
      const at = this.chatPosition(next.id);
      const isRead = await this.attempt(next.id, async () => { if (await this.step(next, at, at.older[0]!)) at.older.shift(); }, 'older');
      if (!isRead || at.older.length === 0) open.delete(next.id);
      await this.savePositionSometimes();
    }
    await this.tryAgain(chats);
  }

  private isWaiting(chat: SlackChat): boolean { return (this.position.chats[chat.id]?.failed_until ?? 0) > this.runStart; }

  /** Runs `work` for one conversation or day. Its own trouble is noted and the run goes on; anything wider ends the run. */
  private async attempt(chat: string, work: () => Promise<void>, what: 'recent' | 'older' | { day: string }): Promise<boolean> {
    const day = typeof what === 'string' ? undefined : what.day;
    const failuresBefore = this.failures;
    try {
      this.signal?.throwIfAborted();
      await work();
      if (this.failures === failuresBefore) this.failures = 0;
      if (this.position.chats[chat]!.failed === what) await this.readWell(chat);
      return true;
    } catch (error) {
      const failure = classifyConnectorError(error);
      if (stopOf(error, this.signal) || failure.scope !== 'item') throw error;
      const { slackError } = error as { slackError?: string };
      const code = slackError ?? failure.code;
      this.result.problems.push({ chat, ...(day ? { day } : {}), code });
      // An answer from Slack about this one conversation, or a day that is too large, says nothing about the next.
      if ((!slackError || SLACK_IS_DOWN.has(slackError)) && failure.class === 'transient' && ++this.failures >= FAILURES_IN_A_ROW) throw new StopRun({ reason: 'failing', message: `slack: ${this.failures} reads or saves failed in a row (${code}); the run stopped` });
      await this.shelf.setAside?.(error, chat, day);
      if (typeof what === 'string') this.position.chats[chat]!.failed = what;
      return false;
    }
  }

  private async readWell(chat: string): Promise<void> {
    if (!this.position.chats[chat]!.failed) return;
    await this.shelf.readAgain?.(chat);
    delete this.position.chats[chat]!.failed;
  }

  private chatPosition(id: string): SlackChatPosition {
    return this.position.chats[id] ??= unread();
  }

  private async savePositionSometimes(): Promise<void> {
    if (this.now() - this.positionSavedAt < SAVE_POSITION_EVERY_MS) return;
    await this.shelf.savePosition(this.position);
    this.positionSavedAt = this.now();
  }

  private dayStart(at: number): number { return slackAlignToDay(at, this.settings.timezone); }

  private startOf(day: string): number { return slackDayStartMs(day, this.settings.timezone); }

  private skippedOn(day: string): SlackMessage[] { return this.skipped.filter(m => slackDayKey(ms(m.ts), this.settings.timezone) === day); }

  /** The messages of a day that its page has although the owner skips them since. */
  private async skippedSince(chat: string, day: string): Promise<SlackMessage[]> {
    const skipped = this.skippedOn(day), markdown = skipped.length ? await this.shelf.page(slackPagePath(chat, day), chat, day) : null;
    if (markdown === null) return [];
    const { compiled_truth: text, frontmatter } = parseMarkdown(markdown);
    const there = new Set(slackStoredMessages({ text, ids: frontmatter.slack_ids }, this.startOf(day), []).map(m => m.ts));
    return skipped.filter(m => there.has(m.ts));
  }

  /** What the day's page has and keeps beside what is read now: what Slack dropped by age, and what the owner skips since. Null when the page stays as it is, because it can't be compared or nothing else is left of it. */
  private async agedOut(chat: string, day: string, messages: SlackMessage[], replies: ReadonlyMap<string, SlackMessage[]>): Promise<SlackPageMessage[] | null> {
    const path = slackPagePath(chat, day), markdown = await this.shelf.page(path, chat, day);
    if (markdown === null) return [];
    const start = this.startOf(day);
    const { compiled_truth: text, frontmatter: { slack_ids: ids } } = parseMarkdown(markdown);
    const skipped = this.skippedOn(day), users = this.position.people;
    const shown = slackDayMessages({ messages: [...messages, ...skipped], replies, users, skip: [] });
    const stored = slackStoredMessages({ text, ids }, start, shown);
    if (!stored.length) return skipped.length && !messages.length || await this.aging.isAged(chat, start) ? null : [];
    const made = new Set(slackDayMessages({ messages, replies, users, skip: this.settings.skip }).map(m => m.ts));
    const left = new Map(shown.filter(m => !made.has(m.ts)).map(m => [m.ts, m]));
    const kept = [...stored.filter(m => left.has(m.ts)), ...await this.aging.agedOut(chat, stored.filter(m => !left.has(m.ts)), [...messages, ...skipped, ...[...replies.values()].flat()])];
    if (!kept.length) return [];
    // `stored` is the page as it was made. What the owner took off it since stays off, and what they corrected stays corrected.
    const standing = await this.shelf.page(path, chat, day, true);
    const still = slackStandingLines(standing === null ? '' : parseMarkdown(standing).compiled_truth, stored);
    const out = slackStillThere(kept, still).map(m => {
      const since = m.isPlace || markOf(m) !== m.mark ? undefined : left.get(m.ts)?.lines;
      return since ? { ...m, lines: since, mark: undefined } : m;
    });
    return out.length || messages.length || still.size ? out : null;
  }

  /** What belongs on a page: with `start`, a message from before it only if its thread got a reply since. */
  private wanted(m: SlackMessage): boolean {
    const { start } = this.settings;
    return (start === null || ms(m.ts) >= start || ((m.reply_count ?? 0) > 0 && ms(m.latest_reply) >= start));
  }

  private byDay(messages: readonly SlackMessage[]): Map<string, SlackMessage[]> {
    const days = new Map<string, SlackMessage[]>();
    this.skipped = messages.filter(m => skippedMessage(m, this.settings.skip));
    for (const m of [...messages].sort((a, b) => Number(a.ts) - Number(b.ts))) {
      if (!this.wanted(m) || skippedMessage(m, this.settings.skip)) continue;
      const day = slackDayKey(ms(m.ts), this.settings.timezone);
      const list = days.get(day);
      if (list) list.push(m); else days.set(day, [m]);
    }
    return days;
  }

  /**
   * Reads the newest days of a span, at least one of them whole, and takes each off the span when it is done.
   * A request ends anywhere in a day, so that day waits for the next step. True when nothing of the span is left.
   */
  private async step(chat: SlackChat, at: SlackChatPosition, span: SlackSpan): Promise<boolean> {
    // First, because these requests belong to no day that could be set aside. What they bring is kept.
    const info = await this.named(chat, at);
    const messages: SlackMessage[] = [];
    let cursor: string | null = null;
    let earliest = '';
    do {
      const page: SlackHistoryPage = await this.api.historyPage(chat.id, { oldest: span.from / 1000, latest: span.to / 1000, cursor }, this.signal).catch(error => {
        // Until here it was all one day.
        if (earliest && this.isOutOfTime(error)) this.setAside(at, earliest, span);
        throw error;
      });
      messages.push(...page.messages);
      cursor = page.next;
      earliest = messages.length ? slackDayKey(messages.reduce((min, m) => Math.min(min, ms(m.ts)), Infinity), this.settings.timezone) : '';
    } while (cursor && !messages.some(m => slackDayKey(ms(m.ts), this.settings.timezone) !== earliest));
    const newest = messages.reduce((max, m) => Math.max(max, ms(m.ts)), 0);
    if (newest > (at.newest ?? 0)) at.newest = newest;
    const end = cursor ? this.startOf(nextSlackDay(earliest)) : span.from;
    const days = this.byDay(messages);
    const saved = Object.keys(at.days).filter(day => this.startOf(day) >= end && this.startOf(day) < span.to);
    for (const day of [...new Set([...days.keys(), ...saved])].sort().reverse()) {
      const start = this.startOf(day);
      if (start < end) continue;
      const list = days.get(day);
      // One set aside is read by itself.
      if (!list || at.again?.[day] === undefined) {
        await this.follow(info, at, day, list, span.threads).catch(error => {
          if (this.isOutOfTime(error)) this.setAside(at, day, span);
          throw error;
        });
      }
      span.to = start;
    }
    span.to = end;
    return span.to <= span.from;
  }

  /** Brings a day's page to what the history shows of it now. */
  private async follow(info: SlackChannelInfo, at: SlackChatPosition, day: string, list: SlackMessage[] = [], threads = Infinity): Promise<void> {
    const skipped = at.days[day]?.includes('+') ? this.skippedOn(day) : null;
    if (at.days[day] !== this.print(info, list, skipped) || [...list, ...skipped ?? []].some(m => ms(m.latest_reply) >= threads)) await this.saveDay(info, at, day, list);
  }

  private isOutOfTime(error: unknown): boolean { return ['run_limit', 'rate_limited', 'cancelled'].includes(stopOf(error, this.signal)?.reason ?? ''); }

  /** Leaves a day the run ended in for later, so that the next run goes on behind it. */
  private setAside(at: SlackChatPosition, day: string, span: SlackSpan): void {
    (at.again ??= {})[day] ??= this.runStart;
    span.to = this.startOf(day);
  }

  /**
   * The days set aside, each read by itself and the longest waiting first. At the full pace: one a run ended in has more
   * threads than fit into a run at half of it.
   */
  private async tryAgain(chats: readonly SlackChat[]): Promise<void> {
    this.api.takeTime(false);
    const days = chats.flatMap(chat => Object.entries(this.position.chats[chat.id]?.again ?? {}).map(([day, due]) => ({ chat, day, due })))
      .filter(({ due }) => due <= this.runStart).sort((a, b) => a.due - b.due);
    for (const { chat, day } of days) {
      const at = this.position.chats[chat.id]!;
      at.again![day] = this.runStart + AGAIN_EVERY_MS;
      await this.attempt(chat.id, async () => {
        const start = this.startOf(day);
        const latest = Math.min(this.runStart, this.startOf(nextSlackDay(day)));
        const messages: SlackMessage[] = [];
        let cursor: string | null = null;
        do {
          const page: SlackHistoryPage = await this.api.historyPage(chat.id, { oldest: start / 1000, latest: latest / 1000, cursor }, this.signal);
          messages.push(...page.messages);
          cursor = page.next;
        } while (cursor);
        await this.saveDay(await this.named(chat, at), at, day, this.byDay(messages).get(day) ?? []);
      }, { day });
      await this.savePositionSometimes();
    }
  }

  private settled(at: SlackChatPosition, day: string): void {
    if (at.again) delete at.again[day];
    if (at.again && Object.keys(at.again).length === 0) delete at.again;
  }

  /** Makes and saves one day from all its messages, with what aged out of them on its page. One that has neither goes. A failure sets the day aside. */
  private async saveDay(info: SlackChannelInfo, at: SlackChatPosition, day: string, messages: SlackMessage[]): Promise<void> {
    let isGone = false, since: SlackMessage[] = [];
    const isSaved = await this.attempt(info.id, async () => {
      const replies = new Map<string, SlackMessage[]>();
      since = await this.skippedSince(info.id, day);
      for (const m of [...messages, ...since]) {
        if (!(m.reply_count ?? 0) || m.subtype === 'thread_broadcast') continue;
        replies.set(m.ts, (await this.api.replies(info.id, m.ts, this.signal)).filter(r => this.settings.start === null || ms(r.ts) >= this.settings.start));
      }
      await this.knowPeople([...messages, ...since, ...[...replies.values()].flat()].flatMap(m => [m, ...forwardedMessages(m)])
        .flatMap(m => [...(m.user ? [m.user] : []), ...[...(m.text ?? '').matchAll(MENTION_RE)].map(match => match[1]!)]));
      const aged = await this.agedOut(info.id, day, messages, replies);
      // A page that can't be compared stays as it is.
      if (!aged) return;
      const path = slackPagePath(info.id, day);
      isGone = !messages.length && !aged.length;
      if (isGone) return this.shelf.removePage(path, info.id, day);
      const markdown = connectorRender(renderSlackDay({ channel: info, day, timezone: this.settings.timezone, account: this.account, messages, replies,
        users: this.position.people, privateOnly: true, skip: this.settings.skip, aged }), { path, slack_channel_id: info.id });
      if (await this.shelf.savePage({ path, markdown, chat: info.id, day })) this.result.saved++;
      this.position.has_pages = true;
    }, { day });
    if (!isSaved) { (at.again ??= {})[day] = this.runStart + AGAIN_EVERY_MS; return; }
    this.settled(at, day);
    const print = this.print(info, messages, since.length ? this.skippedOn(day) : null);
    if (isGone && at.days[day] !== undefined && at.days[day] !== print) this.result.removed++;
    // Also for a day without messages: its page may stay for what the owner wrote on it, and isn't made again each time.
    at.days[day] = print;
    // At once: a day the position doesn't know would be made again from what Slack shows by then, which can be less.
    await this.shelf.savePosition(this.position, info.id);
  }

  /** `skipped`: for a page that has some of them from before they were skipped. */
  private print(info: SlackChannelInfo, messages: readonly SlackMessage[], skipped: readonly SlackMessage[] | null): string {
    const of = (list: readonly SlackMessage[]) => slackDayFingerprint({ channel: info, messages: [...list].sort((a, b) => Number(a.ts) - Number(b.ts)), privateOnly: true }).slice(0, 12);
    return skipped ? `${of(messages)}+${of(skipped)}` : of(messages);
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

  /**
   * Looks up the names that are missing or a week old, one by one: a run that ends here keeps each, however large the
   * workspace is. `users.list` would have to be read to its end.
   */
  private async knowPeople(ids: readonly string[]): Promise<void> {
    const { people } = this.position;
    for (const id of new Set(ids)) {
      if (!/^[UW][A-Z0-9]+$/.test(id) || (people[id] && this.runStart - people[id].at < PEOPLE_MAX_AGE_MS)) continue;
      const known = people[id];
      let at = this.runStart;
      const shown = await this.api.userInfo(id, this.signal).catch(error => {
        if (!known || stopOf(error, this.signal) || classifyConnectorError(error).scope !== 'item') throw error;
        // The known name will do until the next try.
        at += AGAIN_EVERY_MS - PEOPLE_MAX_AGE_MS;
        return null;
      });
      // Someone Slack doesn't show any more keeps the name.
      people[id] = { ...shown ?? known ?? { name: id, deleted: false, bot: false }, at };
    }
  }
}
