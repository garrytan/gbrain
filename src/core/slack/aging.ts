/**
 * Tells what people deleted in Slack from what Slack dropped by age. A
 * workspace can delete its messages after some days, and a free one hides them;
 * both look like a deletion, and neither may take a message out of the brain.
 *
 * Slack drops the oldest first. So a missing message counts as deleted only if
 * it is less than a day old, or while Slack still shows something older in the
 * same conversation. The older ones are asked for after the message was found
 * missing, so what ages out in between can't pass for a deletion.
 *
 * Every message on a page is known by its Slack id, which the page's header
 * keeps. Pages from before that are compared by minute, speaker and words.
 */
import type { SlackApi } from './client.ts';
import type { SlackMessage } from './types.ts';

const DAY = 86_400_000;

/** A message on a day page. */
export interface SlackPageMessage {
  /** Its Slack id, which is when it was sent. */
  ts: string;
  /** The page shows only that it was deleted. */
  isPlace: boolean;
  isReply: boolean;
  /** When the thread began that it answers, for a reply that was also sent to the channel. `0`: unknown. */
  thread: string | null;
  /** The Slack id of the message it answers, for a reply below that one. */
  parent: string | null;
  /** As it stands on the page, with what it forwards. */
  lines: string[];
  /** The mark of its text as Slack said it, for one whose text somebody changed on the page. */
  mark?: string;
}

const ms = (ts: string) => Number(ts) * 1000;
/** A reply may go with its thread, so it is as old as that. When nobody knows the thread, one of the last day was deleted. */
const ageFrom = (m: SlackPageMessage, now: number) =>
  Math.floor(ms(m.thread && Number(m.thread) === 0 && now - ms(m.ts) < DAY ? m.ts : m.thread ?? (m.parent && ms(m.parent) < ms(m.ts) ? m.parent : m.ts)));

/** Without what Slack shows in place of a deleted message that has replies. */
export const present = (messages: readonly SlackMessage[]) => messages.filter(m => m.subtype !== 'tombstone');

/** One run's answers, so that each conversation is asked about as seldom as possible. */
export class SlackAging {
  /** By conversation: the moment up to which Slack showed nothing in this run. */
  private readonly nothingBefore = new Map<string, number>();

  constructor(private readonly api: Pick<SlackApi, 'historyPage'>, private readonly now: () => number, private readonly signal?: AbortSignal) {}

  /** Whether a message of that time (or a reply in a thread that began then), which Slack doesn't show any more, aged out. */
  async isAged(chat: string, gone: number): Promise<boolean> {
    // The age it has now: it may have become a day old, and aged out, since the run began.
    if (this.now() - gone < DAY) return false;
    if (gone > (this.nothingBefore.get(chat) ?? 0)) {
      // Up to the next millisecond, so that a thread's first message counts when Slack still shows it.
      if (present((await this.api.historyPage(chat, { oldest: 0, latest: (gone + 1) / 1000 }, this.signal)).messages).length > 0) return false;
      this.nothingBefore.set(chat, gone);
    }
    return true;
  }

  /** What a page has, and Slack dropped by age. */
  async agedOut(chat: string, stored: readonly SlackPageMessage[], shown: readonly SlackMessage[]): Promise<SlackPageMessage[]> {
    const now = new Map(shown.map(m => [m.ts, m.subtype === 'tombstone']));
    const gone = stored.filter(m => now.get(m.ts) ?? true).filter(m => !(m.isPlace && now.has(m.ts)));
    const at = this.now(), ages = [...new Set(gone.map(m => ageFrom(m, at)))].sort((a, b) => a - b);
    // The oldest go first, so those that aged out end somewhere, and everything after was deleted.
    let aged = 0;
    for (let end = ages.length; aged < end;) {
      const middle = (aged + end) >> 1;
      if (await this.isAged(chat, ages[middle]!)) aged = middle + 1; else end = middle;
    }
    return gone.filter(m => ages.indexOf(ageFrom(m, at)) < aged);
  }
}

/** A day of which Slack dropped messages by age: what it shows now, with the others in their places. */
export function withAgedOut(shown: readonly SlackPageMessage[], aged: readonly SlackPageMessage[]): SlackPageMessage[] {
  const out = [...shown];
  for (const m of aged) {
    const place = out.findIndex(o => o.ts === m.ts);
    if (place >= 0) { out[place] = m; continue; }
    const parent = m.parent ? out.findIndex(o => o.ts === m.parent) : -1;
    let at = parent + 1;
    while (at < out.length && (parent >= 0 ? out[at]!.isReply && ms(out[at]!.ts) <= ms(m.ts) : out[at]!.isReply || ms(out[at]!.ts) <= ms(m.ts))) at++;
    out.splice(at, 0, m);
  }
  return out;
}
