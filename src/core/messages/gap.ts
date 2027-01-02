/**
 * Notices messages that are gone for good, and says from when to when.
 *
 * What arrived and was on no page yet is only in the queue's file, as messages of groups the owner hasn't written in, and
 * the app delivers each message once. When the file was lost or put back to an older copy, the time of the collector's last
 * report shows it: the brain keeps it too, and knows a later one. It keeps that one until the gap is written down, also when
 * a `gbrain sync` saves before the server has started. What the brain lost (save.ts) comes from the queue again, except for
 * messages that were on their page for so long that the queue has forgotten them.
 */
import type { MessageQueue } from './queue.ts';

const SHOWN_FOR_MS = 30 * 86_400_000;
/** From the last report the file knew at a start to the first one after it; null until that has come. */
interface Start { from: number; to: number | null }
interface Gap { from: number; to: number; noticed: number }
const starts = (queue: MessageQueue): Start[] => JSON.parse(queue.get('starts') ?? '[]') as Start[];
const gapOf = (queue: MessageQueue): Gap | null => JSON.parse(queue.get('gap') ?? 'null') as Gap | null;

/** Writes down what the file knew before anything is collected; stays until `compareReports` has looked at it. */
export function noteStart(queue: MessageQueue): void {
  const from = Number(queue.get('last_ok_at'));
  const before = starts(queue);
  if (from && before.at(-1)?.to !== null) queue.set('starts', JSON.stringify([...before, { from, to: null } satisfies Start]));
}

/** The first good report after a start: from here on messages arrive again. */
export function noteReport(queue: MessageQueue, now: number): void {
  if (!queue.get('first_ok_at')) queue.set('first_ok_at', String(now));
  const before = starts(queue);
  const last = before.at(-1);
  if (last?.to === null) queue.set('starts', JSON.stringify([...before.slice(0, -1), { from: last.from, to: now }]));
}

/** Adds a time in which messages are missing; until the owner has had time to see it, it grows with every new one. */
function noteGap(queue: MessageQueue, from: number, to: number, now: number): void {
  const before = possibleGap(queue, now) ? gapOf(queue)! : null;
  queue.set('gap', JSON.stringify({ from: Math.min(from, before?.from ?? from), to: Math.max(to, before?.to ?? to), noticed: now } satisfies Gap));
}

/** Messages that were on a page of the brain and are neither there nor in the queue any more. */
export const noteLost = (queue: MessageQueue, { first, last }: { first: number; last: number }, now: number): void => noteGap(queue, first, last, now);

/** Compares with the last report the brain knows, and returns the one it should keep now; null: none yet. */
export function compareReports(queue: MessageQueue, saved: { report: number | null; queues: Record<string, number> } | null, now: number = Date.now()): number | null {
  const known = saved?.report ?? null;
  const own = Number(queue.get('last_ok_at')) || null;
  if (known !== null) {
    // A new file, where there was one before: it starts in the silence after that one's last report.
    const first = Number(queue.get('first_ok_at')) || null;
    if (!Object.hasOwn(saved!.queues, queue.queueId) && !starts(queue).length && (first === null || first > known)) queue.set('starts', JSON.stringify([{ from: known - 1, to: first } satisfies Start]));
    // The start in whose silence that report falls: the file didn't know it any more. An old copy brings its own old
    // starts along, and those ended before it.
    let gap = starts(queue).find(({ from, to }) => from < known && (to === null || known < to));
    if (!gap && (own === null || own < known)) {
      gap = { from: own ?? known - 1, to: null };
      queue.set('starts', JSON.stringify([...starts(queue), gap]));
    }
    // Its end isn't known before the collector is connected again, and the brain's time is needed until then.
    if (gap?.to === null) return known;
    if (gap) noteGap(queue, gap.from, gap.to!, now);
  }
  queue.set('starts', null);
  return own;
}

export function possibleGap(queue: MessageQueue, now: number = Date.now()): { from: string; to: string } | null {
  const gap = gapOf(queue);
  return gap && gap.noticed > now - SHOWN_FOR_MS ? { from: new Date(gap.from).toISOString(), to: new Date(gap.to).toISOString() } : null;
}
