import type { BrainEngine } from '../engine.ts';

/** How many of a pack's reads run before they are asked for: a card is itself several reads, and the pool serves other requests too. */
const READS_AHEAD = 4;

/**
 * The independent reads of one pack, each made once under its key. `ahead` starts a read before the pack gets to it, a
 * few at a time, so a pack waits for its slowest card and not for the sum of them (#14919); `get` is the read's answer,
 * and starts it if nothing did. The pack still takes the answers one by one in its own order, so what it holds does not
 * depend on which read came back first. An engine with a single connection gains nothing from waiting reads, which would
 * only queue in front of the caller's next one: there `ahead` does nothing. Nothing is started once `stopped`.
 */
export function packReads(engine: BrainEngine, stopped: () => boolean) {
  const early = !engine.capabilities?.has('single_owner');
  const reads = new Map<string, Promise<unknown>>();
  const waiting: Array<() => Promise<unknown>> = [];
  let running = 0;
  const get = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    const made = reads.get(key) ?? read();
    reads.set(key, made);
    return made as Promise<T>;
  };
  const startNext = () => {
    while (running < READS_AHEAD && waiting.length && !stopped()) {
      running++;
      const done = () => { running--; startNext(); };
      waiting.shift()!().then(done, done); // a failed read fails again where the pack asks for it
    }
  };
  const ahead = <T>(key: string, read: () => Promise<T>): void => {
    if (!early || reads.has(key)) return;
    waiting.push(() => get(key, read));
    startNext();
  };
  return { early, get, ahead };
}
