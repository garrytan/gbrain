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
 * keep a child from making an empty store at a path a reseed vacated. A lock held by anyone else refuses at once: the
 * child fails closed (its supervisor restarts it with backoff) and the reseed waits a few seconds.
 * The lock is held for the length of one open, never for a drill; a drill does not take it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { takeFileLock } from './file-lock.ts';
import { readSeedRecord } from './seed.ts';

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
