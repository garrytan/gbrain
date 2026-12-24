/**
 * Notices that this machine's disk was put back to an older copy. What arrived since that copy and was on no page yet, as
 * messages of groups the owner hasn't written in, is gone then: the app delivers each message once. The brain's database
 * keeps the time of the collector's last report; when it knows a later one than the queue's file, the file is an old copy.
 */
import type { MessageQueue } from './queue.ts';

const SHOWN_FOR_MS = 30 * 86_400_000;
/** From the last report the file knew at a start to the first one after it; null until that has come. */
interface Start { from: number; to: number | null }
const starts = (queue: MessageQueue): Start[] => JSON.parse(queue.get('starts') ?? '[]') as Start[];

/** Writes down what the file knew before anything is collected; stays until `compareReports` has looked at it. */
export function noteStart(queue: MessageQueue): void {
  const from = Number(queue.get('last_ok_at'));
  const before = starts(queue);
  if (from && before.at(-1)?.to !== null) queue.set('starts', JSON.stringify([...before, { from, to: null } satisfies Start]));
}

/** The first good report after a start: from here on messages arrive again. */
export function noteReport(queue: MessageQueue, now: number): void {
  const before = starts(queue);
  const last = before.at(-1);
  if (last?.to === null) queue.set('starts', JSON.stringify([...before.slice(0, -1), { from: last.from, to: now }]));
}

/** Compares with the database's time of the last report, and returns the one it should keep now; null: none yet. */
export function compareReports(queue: MessageQueue, known: number | null): number | null {
  // The start in whose silence that report falls: the file didn't know it any more. An old copy brings its own old
  // starts along, and those ended before it.
  const gap = known === null ? undefined : starts(queue).find(({ from, to }) => from < known && (to === null || known < to));
  // Its end isn't known before the collector is connected again, and the database's time is needed until then.
  if (gap?.to === null) return null;
  if (gap) queue.set('gap', JSON.stringify(gap));
  queue.set('starts', null);
  return Number(queue.get('last_ok_at')) || null;
}

export function possibleGap(queue: MessageQueue, now: number = Date.now()): { from: string; to: string } | null {
  const gap = JSON.parse(queue.get('gap') ?? 'null') as { from: number; to: number } | null;
  return gap && gap.to > now - SHOWN_FOR_MS ? { from: new Date(gap.from).toISOString(), to: new Date(gap.to).toISOString() } : null;
}
