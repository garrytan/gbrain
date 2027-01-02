/**
 * Reads what WhatsApp sent, from the disk. Most of it is read at once, but a part of the phone's older history has to be
 * fetched, and its address may take the connection and never answer. So what came after such a part waits for it only
 * `history` long. Then the part is fetched beside everything else, in rounds that give each part twice as long as the
 * round before, up to `mostHistory`: a slow line gets its time, and one dead address doesn't hold up the other parts.
 */
import type { MessageQueue } from '../queue.ts';
import type { ChatMessage } from '../types.ts';
import { readArrival, type BaileysRead, type Directory } from './read.ts';

export const HISTORY_WAITS = { history: 20_000, mostHistory: 30 * 60_000 };

export interface ArrivalReader {
  /** All but the parts of the history that could not be fetched before. `retry`: also the rest of what could not be read. `late`: a part wasn't there in time. */
  read(retry?: boolean): Promise<{ added: number; late: boolean }>;
  /** One round for those parts. */
  history(): Promise<{ added: number; late: boolean }>;
}

/** `ending` cuts the downloads off; what was being fetched then stays as it was. */
export function arrivalReader(queue: MessageQueue, directory: Directory, baileys: BaileysRead, ending: AbortSignal,
  waits: typeof HISTORY_WAITS = HISTORY_WAITS, named: (message: ChatMessage) => Promise<void> = async () => {}): ArrivalReader {
  /** A part has just taken too long: the next ones aren't waited for, or many of them would hold up a message for long. */
  let slow = false;
  let round = waits.history * 2;
  /**
   * Only the download runs beside the rest. What was read goes into the queue one arrival after the other: a message both
   * in the history and on its own is known as one only once the first of them is in, with every ID its sender has.
   */
  let turns: Promise<void> = Promise.resolve();
  const turn = (): Promise<() => void> => {
    const before = turns;
    let done = () => {};
    turns = new Promise(resolve => { done = resolve; });
    return before.then(() => done);
  };

  async function pass(opts: { retry?: boolean; history?: boolean }, ms: () => number): Promise<{ added: number; late: boolean }> {
    let late = false;
    let release = () => {};
    const within = async <T>(download: (signal?: AbortSignal) => Promise<T>, atHand: boolean): Promise<T> => {
      if (atHand) return download();
      const cut = new AbortController();
      const end = () => cut.abort(new Error('GBrain is stopping'));
      const limit = ms();
      const tooLate = () => { late = slow = true; cut.abort(new Error(limit ? `no full answer within ${Math.ceil(limit / 1000)} seconds` : 'others are waited for first')); };
      const gone = new Promise<never>((_, reject) => cut.signal.addEventListener('abort', () => reject(cut.signal.reason), { once: true }));
      gone.catch(() => {});
      const timer = setTimeout(tooLate, limit);
      ending.addEventListener('abort', end, { once: true });
      if (ending.aborted) end(); else if (!limit) tooLate();
      try { return await (cut.signal.aborted ? gone : Promise.race([download(cut.signal), gone])); } finally {
        clearTimeout(timer);
        ending.removeEventListener('abort', end);
      }
    };
    try {
      const { added } = await queue.readArrivals(async arrival => {
        // The arrival before this one is in the queue by now.
        release();
        release = opts.history ? () => {} : await turn();
        const messages = await readArrival(arrival, directory, baileys, !opts.history ? within : async (download, atHand) => {
          const history = await within(download, atHand);
          release = await turn();
          return history;
        });
        for (const message of messages) await named(message);
        return messages;
      }, { ...opts, ending });
      return { added, late };
    } finally { release(); }
  }

  return {
    async read(retry = false) {
      const done = await pass({ retry }, () => (slow ? 0 : waits.history));
      return done;
    },
    async history() {
      const done = await pass({ history: true }, () => round);
      slow = done.late;
      round = slow ? Math.min(round * 2, waits.mostHistory) : waits.history * 2;
      return done;
    },
  };
}
