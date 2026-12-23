/**
 * Notices that this machine's disk was put back to an older copy. What arrived since that copy and was on no page yet, as
 * messages of groups the owner hasn't written in, is gone then: the app delivers each message once. The brain's database
 * keeps the time of the collector's last report; when it knows a later one than the queue's file, the file is an old copy.
 */
import type { MessageQueue } from './queue.ts';

const SHOWN_FOR_MS = 30 * 86_400_000;
interface Start { from: number; to: number | null }
const start = (queue: MessageQueue): Start | null => JSON.parse(queue.get('before_start') ?? 'null') as Start | null;

/** Writes down what the file knew before anything is collected; stays until `compareReports` has looked at it. */
export function noteStart(queue: MessageQueue): void {
  const last = queue.get('last_ok_at');
  if (last && !queue.get('before_start')) queue.set('before_start', JSON.stringify({ from: Number(last), to: null } satisfies Start));
}

/** The first good report after a start: from here on messages arrive again. */
export function noteReport(queue: MessageQueue, now: number): void {
  const before = start(queue);
  if (before && before.to === null) queue.set('before_start', JSON.stringify({ ...before, to: now } satisfies Start));
}

/** Compares with the database's time of the last report, and returns the one it should keep now; null: none yet. */
export function compareReports(queue: MessageQueue, known: number | null): number | null {
  const before = start(queue);
  if (before && known !== null && known > before.from) {
    // Its end isn't known before the collector is connected again, and the database's time is needed until then.
    if (before.to === null) return null;
    queue.set('gap', JSON.stringify(before));
  }
  queue.set('before_start', null);
  return Number(queue.get('last_ok_at')) || null;
}

export function possibleGap(queue: MessageQueue, now: number = Date.now()): { from: string; to: string } | null {
  const gap = JSON.parse(queue.get('gap') ?? 'null') as { from: number; to: number } | null;
  return gap && gap.to > now - SHOWN_FOR_MS ? { from: new Date(gap.from).toISOString(), to: new Date(gap.to).toISOString() } : null;
}
