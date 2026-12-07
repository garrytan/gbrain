/**
 * The capabilities the Rust engine reports (engine-capabilities.ts): one whose every member in the Rust member table
 * (members.ts) is served from the store. A capability with a member still refusing is not reported, so a caller that
 * asks for it (`hasCapability`) is told no instead of meeting the refusal halfway through its work. A capability also
 * needs the ones it is built on (CAPABILITY_REQUIRES, followed all the way down), so it is not reported while one of those
 * is refused, even when every member filed under its own name is served.
 */
import type { Capability, EngineCapabilities } from '../engine-capabilities.ts';
import { RUST_ENGINE_MEMBERS } from './members.ts';
import { STORE_MEMBERS } from './store-members/index.ts';

/**
 * What a capability stands on. Managed persistence runs its admission and refresh steps through the publication journal,
 * and the journal writes each step in one transaction, so a brain that cannot run a transaction cannot hold either.
 */
const CAPABILITY_REQUIRES: Readonly<Partial<Record<Capability, readonly Capability[]>>> = {
  managed_persistence: ['persistence_journal', 'transactions'],
  persistence_journal: ['transactions'],
};

export function servedCapabilities(): EngineCapabilities {
  const refusing = new Set<string>();
  const present = new Set<string>();
  for (const [member, cls] of Object.entries(RUST_ENGINE_MEMBERS)) {
    if (cls === 'implemented') continue;
    present.add(cls);
    if (!(member in STORE_MEMBERS)) refusing.add(cls);
  }
  const served = new Set([...present].filter((c) => !refusing.has(c)) as Capability[]);
  // Drop a capability whose requirement is not served, until none is left to drop (a capability two steps above a
  // refused one goes even when the one between them is listed alone).
  for (let dropped = true; dropped;) {
    dropped = false;
    for (const capability of served) {
      if (CAPABILITY_REQUIRES[capability]?.some((needed) => !served.has(needed))) { served.delete(capability); dropped = true; }
    }
  }
  return served;
}
