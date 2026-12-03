/**
 * The store admission lock: `<shadow dir>/store-admission.lock`. It orders two kinds of actor around the Rust store path
 * (`<shadow dir>/store`) that the redb lock cannot order, because the redb lock lives INSIDE the store directory and a
 * reseed moves that directory away:
 *
 * - a reseed holds it across its whole retire phase, from its last look at the store to the end of the `seed.json` move, so
 *   the vacant `store` path between its two renames is never open to anyone else;
 * - a shadow child holds it only around its open of the store, and the open is an ADMISSION, never a creation: the store
 *   directory and a `seed.json` must both exist, and `seed.json` must still name the same seed after the open. A child that
 *   passed those checks against the old seed, then lost the race to a reseed, opens nothing (the lock was not free) or
 *   notices the new seed and closes what it opened.
 *
 * The addon has no open-without-create mode, so the existence and identity checks, made while the lock is held, are what
 * keep a child from making an empty store at a path a reseed vacated. EVERY open that can take ownership is admitted, not
 * only the first: a client whose owner exits later runs the election again and would otherwise open (and create) the store
 * with no check, so `storeGuard` is handed to the engine as its admission hook, which runs before each election.
 * A lock held by anyone else is waited for briefly (`storeGuard`); still held, the open is refused (`store_admission_busy`).
 * The first open then makes the child go quiet, so the parent's watchdog restarts it; a later takeover fails that call, and
 * the next call asks again. A takeover that finds another seed (`seed_changed`) can never succeed in that child, whose seed
 * is fixed at its first open: the child goes quiet for good, and the restart opens the store under the new seed. The reseed waits a few seconds for the lock the same way.
 * The lock is held for the length of one open, never for a drill; a drill does not take it.
 *
 * `seed.json` is only half of the identity: the store holds its own seed record (the one every follow call checks). An admission
 * therefore also asks the OPEN store which seed it holds, through the engine's `verifyStore` hook (`StoreGuard.verifyStore`), and
 * refuses a store with no seed record (`store_unseeded`: an empty `store/` beside a `seed.json`, as a partial restore leaves), the
 * store of another seed (`store_seed_mismatch`), and a store whose addon cannot say which seed it holds (`store_unverified`: an
 * addon built before `storedSeedId`, or a failed call). Each refusal closes what was opened; none names an evidence epoch, and none
 * is transient, so the child stays up with no engine and answers `unavailable` until a reseed replaces the store.
 *
 * An engine that finds ANOTHER process owning the store has no store of its own to ask: it would read through an owner whose seed it
 * never saw. The same hook is handed `null` then and refuses (`owner_unverified`) before the engine takes the connection, so a
 * shadow child never compares through an owner it could not verify. That refusal is transient: the child names no evidence epoch,
 * answers `unavailable`, and asks again on each heartbeat, so once the owner has gone its own open takes the store and verifies it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { takeFileLock } from './file-lock.ts';
import { readSeedRecord } from './seed.ts';
import type { RustStore } from '../core/rust-engine/store.ts';

export const storeAdmissionPath = (dir: string): string => join(dir, 'store-admission.lock');
const takeoverPath = (dir: string): string => join(dir, 'store-admission.lock.takeover');

const refused = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Takes the lock; null when someone holds it, or the shadow directory is gone. */
export function takeStoreAdmission(dir: string, now: number = Date.now()): (() => void) | null {
  try { return takeFileLock(storeAdmissionPath(dir), takeoverPath(dir), now); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; // the shadow directory is gone: there is nothing to admit
    throw e;
  }
}

export interface StoreAdmission {
  /** The seed the store was admitted under. */
  seedId: string;
  /** True while `seed.json` still names that seed. Asked after the open, before the lock is released. */
  same(): boolean;
  release(): void;
}

/**
 * Admits one open of the shadow store. Throws a coded error, and creates nothing, when the lock is held (`store_admission_busy`),
 * the store directory is absent (`store_absent`) or there is no `seed.json` (`seed_absent`).
 */
export function admitStoreOpen(dir: string, now: number = Date.now()): StoreAdmission {
  const release = takeStoreAdmission(dir, now);
  if (!release) throw refused('store_admission_busy', 'the Rust store is being moved or opened by another process');
  try {
    if (!existsSync(join(dir, 'store'))) throw refused('store_absent', 'the Rust store directory does not exist, and a shadow child never creates it');
    const seed = readSeedRecord(dir);
    if (!seed) throw refused('seed_absent', 'there is no seed.json, so there is no seed for the Rust store to belong to');
    return { seedId: seed.seed_id, same: () => readSeedRecord(dir)?.seed_id === seed.seed_id, release };
  } catch (e) {
    release();
    throw e;
  }
}

export interface StoreGuard {
  /** The engine's admission hook (`OpenRustEngineOptions.admit`): waits briefly for the lock, admits, and checks the seed is the one first admitted. */
  admit(): Promise<() => void>;
  /**
   * The engine's store hook (`OpenRustEngineOptions.verifyStore`): the open store must hold the seed this guard admitted. Throws
   * `store_unseeded` for a store with no seed record and `store_seed_mismatch` for another seed's; an addon that cannot say which
   * seed a store holds (no `storedSeedId`, or a call that fails) fails the open as `store_unverified`, since it cannot show the
   * store is the right one. Every failure of this check is one of these coded refusals. Handed `null` (the
   * engine joined another process's owner, whose store it cannot read) it throws `owner_unverified`: a child never compares
   * through an owner it could not verify, and asks again once the owner is gone.
   */
  verifyStore(store: Pick<RustStore, 'storedSeedId'> | null): Promise<void>;
  /** True while `seed.json` names the seed this guard first admitted (and before any admission). */
  same(): boolean;
  /** True once an admission was refused with `seed_changed`: every later one is refused too, so only a new child can open the store. */
  changed(): boolean;
}

/**
 * The admission of one child, for all of its opens. The first admission fixes the seed id; a later one (a takeover after the owner
 * went away) that finds another seed releases the lock and refuses with `seed_changed`, so a child never opens a store under a seed
 * it did not start with. With `expectSeedId` (the seed the child read before it opened, null when it read none), the first
 * admission is held to that seed the same way. A busy lock is retried every `pollMs` for up to `waitMs`, then refused (`store_admission_busy`).
 */
export function storeGuard(dir: string, o: { waitMs?: number; pollMs?: number; now?: () => number; expectSeedId?: string | null } = {}): StoreGuard {
  const now = o.now ?? Date.now;
  let seedId: string | null = null;
  // The seed the child read before its first open (its evidence epoch names it): when given, the first admission must find that
  // seed too, or a reseed that finished in between would be admitted while the child's evidence names the old one.
  const expected = o.expectSeedId;
  let changed = false;
  /** One try: the admission, or null while the lock is held by someone else. Any other refusal is thrown. */
  const attempt = (): StoreAdmission | null => {
    try { return admitStoreOpen(dir, now()); } catch (e) {
      if ((e as { code?: unknown } | null)?.code === 'store_admission_busy') return null;
      throw e;
    }
  };
  return {
    async admit(): Promise<() => void> {
      const deadline = now() + (o.waitMs ?? 2_000);
      for (;;) {
        const admitted = attempt();
        if (admitted) {
          const want = seedId ?? expected;
          if (want !== undefined && admitted.seedId !== want) {
            admitted.release();
            changed = true;
            throw refused('seed_changed', 'the seed changed since this child opened its store');
          }
          seedId = admitted.seedId;
          return admitted.release;
        }
        if (now() >= deadline) throw refused('store_admission_busy', 'the Rust store is being moved or opened by another process');
        await new Promise<void>(resolve => setTimeout(resolve, o.pollMs ?? 50));
      }
    },
    async verifyStore(store: Pick<RustStore, 'storedSeedId'> | null): Promise<void> {
      if (store === null) throw refused('owner_unverified', 'another process owns the Rust store, so this child cannot show it holds the seed seed.json names');
      if (seedId === null) throw refused('seed_absent', 'the store was opened with no admitted seed to hold it to');
      let held: string | null;
      try { held = await store.storedSeedId(); } catch { // silent-read-ok: the failure is the verdict, reported as the coded refusal thrown next
        throw refused('store_unverified', 'the Rust store could not say which seed it holds, so it cannot be shown to be the store of the seed seed.json names');
      }
      if (held !== null && typeof held !== 'string') throw refused('store_unverified', 'the Rust store answered with something that is no seed id');
      if (held === null) throw refused('store_unseeded', 'the Rust store holds no seed record, so it is not the store of any seed');
      if (held !== seedId) throw refused('store_seed_mismatch', 'the Rust store holds another seed than the one seed.json names');
    },
    same: () => seedId === null || readSeedRecord(dir)?.seed_id === seedId,
    changed: () => changed,
  };
}
