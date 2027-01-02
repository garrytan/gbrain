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

  constructor(private readonly api: Pick<SlackApi, 'historyPage'>, private readonly runStart: number, private readonly signal?: AbortSignal) {}

  /** Whether a message sent at `gone`, which Slack doesn't show any more, aged out. */
  async isAged(chat: string, gone: number): Promise<boolean> {
    if (this.runStart - gone < DAY) return false;
    if (gone > (this.nothingBefore.get(chat) ?? 0)) {
      if (present((await this.api.historyPage(chat, { oldest: 0, latest: gone / 1000 }, this.signal)).messages).length > 0) return false;
      this.nothingBefore.set(chat, gone);
    }
    return true;
  }
}

/** A message of a stored page, to the minute; `isPlace` when the page shows only that it was deleted. */
export interface SlackPageEntry { at: number; isPlace: boolean }

/**
 * When the oldest message was sent that a page has and Slack doesn't show any more, or shows only the place of. Null when
 * nothing is missing. A page knows the minute of a message, so the messages of a minute are counted.
 */
export function oldestGone(page: readonly SlackPageEntry[], shown: readonly SlackMessage[]): number | null {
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
    }).map(({ at }) => at);
  };
  const all = [...gone(page, shown), ...gone(page.filter(e => !e.isPlace), present(shown))];
  return all.length ? Math.min(...all) : null;
}
