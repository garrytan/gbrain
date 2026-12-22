import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

/**
 * Race `work` against a wall-clock budget. Returns 'deadline' if the timer
 * fired first (the caller then renders whatever its accumulator collected — a
 * PARTIAL pack), or undefined if the work finished in time. This is the
 * substrate the push path's 400ms budget needs; assembleTurnContext has no
 * built-in abort, so arms must mutate a shared accumulator as they resolve.
 */
export async function raceDeadline(work: Promise<void>, ms?: number): Promise<string | undefined> {
  if (!ms || ms <= 0) {
    await work.catch((err) => { // silent-read-ok: pack assembly arms are fail-soft unless an engine capability refusal fires
      rethrowCapabilityRefusal(err);
    });
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), ms);
  });
  let timedOut = false;
  const done = work.then(
    () => undefined,
    (err) => { // silent-read-ok: pack assembly arms are fail-soft unless an engine capability refusal fires before the deadline
      if (!timedOut && isEngineCapabilityRefusal(err)) throw err;
      return undefined;
    },
  );
  try {
    const result = await Promise.race([done, timeout]);
    if (result === 'deadline') {
      timedOut = true;
      return 'deadline';
    }
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
