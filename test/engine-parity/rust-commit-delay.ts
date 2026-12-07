/**
 * Test-only forcing for the Rust multi-user arm: delay the commit of every optimistic transaction whose single-flight
 * page keys are exactly one given page, so the key stays held for `ms` longer than the transaction's work.
 *
 * Why: a page publication that also locks that page as a link endpoint (coordinator.ts lockPageKeys, keys sorted, so it
 * takes its own page first) is then refused by wait-die (gbrain-store transactions.rs SingleFlight::acquire: it already
 * holds a key and the holder is older) and runOptimisticTransaction reruns it at once, at most
 * OPTIMISTIC_TRANSACTION_RETRIES more times, with no wait for the page key. When the holder's commit takes longer than
 * those reruns (about 15 ms on an idle machine; a slow fsync under IO load does it naturally), the publication ends
 * `revision_conflict` ("lost to concurrent writers 9 times in a row"). This holds the key long enough to make that
 * happen on every run.
 *
 * It wraps the addon's `Brain` class, the per-attempt handle optimistic-transaction.ts constructs, and only changes
 * the timing of `commitTransaction`; what is committed is unchanged. Returns the function that restores the class.
 */
import type { BrainEngine } from '../../src/core/engine.ts';

type BrainClass = new (...args: unknown[]) => object;

export function delayCommitsHoldingOnly(engine: BrainEngine, slug: string, ms: number): () => void {
  const addon = (engine as unknown as { addon?: { Brain?: BrainClass } }).addon;
  const original = addon?.Brain;
  if (!addon || !original || !(ms > 0)) return () => undefined;
  addon.Brain = new Proxy(original, {
    construct(target, args) {
      const brain = Reflect.construct(target, args) as Record<PropertyKey, unknown>;
      let holdsOnlySlug = false;
      return new Proxy(brain, {
        get(t, prop) {
          const value = Reflect.get(t, prop, t);
          if (typeof value !== 'function') return value;
          if (prop === 'holdPageKeys') {
            return (...a: unknown[]) => {
              const keys = (a[0] as Array<{ slug?: string }> | undefined) ?? [];
              if (keys.length === 1 && keys[0]?.slug === slug) holdsOnlySlug = true;
              return (value as (...x: unknown[]) => unknown).apply(t, a);
            };
          }
          if (prop === 'commitTransaction') {
            return (...a: unknown[]) => holdsOnlySlug
              ? new Promise(resolve => setTimeout(resolve, ms)).then(() => (value as (...x: unknown[]) => unknown).apply(t, a))
              : (value as (...x: unknown[]) => unknown).apply(t, a);
          }
          return (value as (...x: unknown[]) => unknown).bind(t);
        },
      });
    },
  });
  return () => { addon.Brain = original; };
}

/**
 * Test-only forcing, deterministic: an older transaction takes the page key `slug` and keeps it for `ms`. A page
 * publication that also locks `slug` (a link endpoint) and starts while it is held is younger and already holds its own
 * page key, so wait-die refuses it on every rerun (each rerun keeps its first age) and it ends `revision_conflict`
 * after OPTIMISTIC_TRANSACTION_RETRIES reruns. Resolves `held` once the key is taken; `done` settles when it commits.
 */
export function holdPageKeyFor(engine: BrainEngine, sourceId: string, slug: string, ms: number): { held: Promise<void>; done: Promise<void> } {
  let taken!: () => void;
  const held = new Promise<void>(resolve => { taken = resolve; });
  const done = engine.transaction(async (tx) => {
    await tx.lockPageKeys([{ sourceId, slug }]);
    taken();
    await new Promise(resolve => setTimeout(resolve, ms));
  });
  done.catch(() => taken());
  return { held, done };
}
