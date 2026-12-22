/**
 * The managed_persistence hold on the store members that serve managed mode (store-capabilities.ts HELD_FOR_CALLERS).
 *
 * The managed-mode stores (gitDurabilityStore, gitEffectStore, topologyStore, manualLinkStore) and
 * claimCoalescedGitEffects replaced statements their callers sent through executeRaw. While this engine does not report
 * `managed_persistence` (every user's Rust brain), each call refuses as the typed managed-persistence operation, at
 * the same point (the call, not the store's creation), so nothing ran and no caller sees a different answer than before
 * these members existed. A test engine with the hold lifted (test/engine-parity/rust-managed.ts) reports the capability
 * and the calls are served.
 */
import { capabilityMissing } from '../../engine-capability-errors.ts';

/** Whether `engine` serves managed mode (the hold is lifted on it). */
export function managedServed(engine: unknown): boolean {
  const caps = (engine as { capabilities?: ReadonlySet<string> }).capabilities;
  return caps?.has('managed_persistence') === true;
}

/** The managed hold's typed managed-persistence refusal; it runs before the store can do any work. */
export function heldRefusal(_engine: unknown, member = 'managed persistence store'): Promise<never> {
  return Promise.reject(capabilityMissing('managed_persistence', member));
}

/** `store` as `engine` may use it: every method refuses as executeRaw did while the hold is on. */
export function heldStore<S extends object>(engine: unknown, store: S): S {
  if (managedServed(engine)) return store;
  const held = {} as Record<string, unknown>;
  for (const key of Object.keys(store)) held[key] = () => heldRefusal(engine, key);
  return held as S;
}
