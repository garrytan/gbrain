/**
 * Tells what people deleted in Slack from what Slack dropped by age. A
 * workspace can delete its messages after some days, and a free one hides them;
 * both look like a deletion, and neither may take a page out of the brain.
 *
 * Slack drops the oldest first. So a missing message counts as deleted only if
 * it is less than a day old, or while Slack still shows something older in the
 * same conversation. The older ones are asked for after the message was found
 * missing, so what ages out in between can't pass for a deletion.
 */
import type { SlackApi } from './client.ts';
import type { SlackMessage } from './types.ts';

const DAY = 86_400_000;
const MINUTE = 60_000;

/** Without what Slack shows in place of a deleted message that has replies. */
export const present = (messages: readonly SlackMessage[]) => messages.filter(m => m.subtype !== 'tombstone');

/** One run's answers, so that each conversation is asked about as seldom as possible. */
export class SlackAging {
  /** By conversation: the moment before which Slack showed nothing in this run. */
  private readonly nothingBefore = new Map<string, number>();

  constructor(private readonly api: Pick<SlackApi, 'historyPage'>, private readonly now: () => number, private readonly signal?: AbortSignal) {}

  /** Whether a message sent at `gone`, which Slack doesn't show any more, aged out. */
  async isAged(chat: string, gone: number): Promise<boolean> {
    // The age it has now: it may have become a day old, and aged out, since the run began.
    if (this.now() - gone < DAY) return false;
    if (gone > (this.nothingBefore.get(chat) ?? 0)) {
      if (present((await this.api.historyPage(chat, { oldest: 0, latest: gone / 1000 }, this.signal)).messages).length > 0) return false;
      this.nothingBefore.set(chat, gone);
    }
    return true;
  }

  /** Whether some of what a stored day page has aged out. One that can't be compared counts as missing something from the start of its day. */
  async isDayAged(chat: string, page: SlackStoredDay, shown: readonly SlackMessage[], dayStart: number): Promise<boolean> {
    const gone = page.entries.length ? oldestGone(page, shown) : dayStart;
    return gone !== null && await this.isAged(chat, gone);
  }
}

/** A message of a day page with what it forwards, its time to the minute. `isPlace`: the page shows only that it was deleted. `isBroadcast`: a thread reply also sent to the channel. */
export interface SlackPageEntry { at: number; isPlace: boolean; isBroadcast: boolean; isReply: boolean; speaker: string; said: string; lines: string[] }

/** A stored day page. `thread`: when the oldest thread began that has such a reply on it. */
export interface SlackStoredDay { entries: SlackPageEntry[]; thread: string | null }

/**
 * When the oldest message was sent that a page has and Slack doesn't show any more, or shows only the place of. Null when
 * nothing is missing. A page knows the minute of a message, so the messages of a minute are counted. A missing reply that
 * was also sent to the channel counts from the beginning of its thread, because it may have gone with the thread.
 */
export function oldestGone(page: SlackStoredDay, shown: readonly SlackMessage[]): number | null {
  // While Slack shows the thread's first message, the thread hasn't aged out, so what is asked for has to include it.
  const thread = page.thread === null ? Infinity : Math.floor(Number(page.thread) * 1000) + 1;
  const gone = (entries: readonly SlackPageEntry[], messages: readonly SlackMessage[]) => {
    const left = new Map<number, number>();
    for (const m of messages) {
      const at = Math.floor(Math.round(Number(m.ts) * 1000) / MINUTE) * MINUTE;
      left.set(at, (left.get(at) ?? 0) + 1);
    }
    return entries.filter(({ at }) => {
      const count = left.get(at) ?? 0;
      left.set(at, count - 1);
      return count <= 0;
    }).map(({ at, isBroadcast }) => isBroadcast ? Math.min(at, thread) : at);
  };
  const all = [...gone(page.entries, shown), ...gone(page.entries.filter(e => !e.isPlace), present(shown))];
  return all.length ? Math.min(...all) : null;
}

/**
 * A day of which Slack dropped messages by age: what the stored page has, and what Slack shows now. A message in both is
 * taken from Slack, edited or not; one that only the page has stays where it was.
 */
export function withAgedEntries(stored: readonly SlackPageEntry[], shown: readonly SlackPageEntry[]): SlackPageEntry[] {
  const out = [...shown];
  const now = new Map<SlackPageEntry, SlackPageEntry>();
  const taken = new Set<SlackPageEntry>();
  const pair = (isSame: (was: SlackPageEntry, is: SlackPageEntry) => boolean) => {
    for (const was of stored) {
      const is = now.has(was) ? undefined : shown.find(e => e.at === was.at && !taken.has(e) && isSame(was, e));
      if (is) { now.set(was, is); taken.add(is); }
    }
  };
  pair((was, is) => was.said === is.said);
  pair((was, is) => !was.isPlace && !is.isPlace && was.speaker === is.speaker);
  pair((was, is) => !was.isPlace && is.isPlace && was.isReply === is.isReply);
  let next = 0;
  for (const was of stored) {
    const is = now.get(was);
    if (is) {
      const at = out.indexOf(is);
      if (is.isPlace && !was.isPlace) out[at] = was;
      next = at + 1;
    } else {
      // A message that began a thread or stood alone goes behind the thread before it.
      if (!was.isReply) while (next > 0 && out[next]?.isReply) next++;
      out.splice(next++, 0, was);
    }
  }
  return out;
}
