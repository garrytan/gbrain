/**
 * The settings the seal compares (seal.ts `config_differs`), digested the same way on both sides: the database's `config`
 * rows, read in the check's snapshot, and the rows the Rust store actually holds (`getAllConfig`, asked of the follow
 * child as `configHeld`). The digest is of the values themselves, never of the digest entries the reconciler left
 * behind (those record what the store was told, not what it holds), so a store whose settings were changed, dropped
 * or never applied refuses.
 *
 * Two kinds of row are set apart, because the store writes them itself and the seed does not make them equal:
 * - `version`: the store keeps its own schema version (`import_config` drops the database's, `config_version_differs`).
 * - The rows every new store's open writes whatever its caller asks (`SELF_WRITTEN_CONFIG`): the seed imports the
 *   database's value over each, so they are compared one by one when the database holds the key, and excused here when
 *   it does not. That excuse is safe only beside the seal's other settings check, the digest of the rows the store was
 *   told (seal.ts): a row the store imported and the database later deleted is still in those, so the seal refuses it
 *   there, and the database's own `version` is compared there too.
 * The open also writes the chunk strategy and embedding identity, but only when its caller names them. On this trunk
 * src/core/rust-engine/store.ts names the strategy the SQL schema seeds (`chunk_strategy`) and the embedding identity only
 * for a brain it creates: those rows are compared like any other, so a store that holds one the database lacks refuses
 * (every real database holds `chunk_strategy`).
 * Only digests travel on the control channel, and the names of the self-written rows, which are fixed.
 */
import type { ColumnMeta } from '../core/persistence/engine-graduation.types.ts';
import { intervalDigest, rowDigest, sortKey } from './follow-digest.ts';

/** The config rows a new Rust store's open writes; pinned against rust/crates/gbrain-store/src/seed.rs by a test. */
export const STORE_OPENED_CONFIG: readonly string[] = [
  'version',
  'trust.backfill_completed_at',
  'write_gate.scan_baseline',
  'chunk_strategy',
  'embedding_model',
  'embedding_dimensions',
];

/** The rows of `STORE_OPENED_CONFIG` a new store's open writes with no caller option (migrations v226 and v227). */
export const SELF_WRITTEN_CONFIG: readonly string[] = ['trust.backfill_completed_at', 'write_gate.scan_baseline'];

/** The store's own schema version: never compared. */
const OWN_VERSION = 'version';
const KEY: readonly ColumnMeta[] = [{ name: 'key', type: 'text', category: 'S', collatable: true, generated: false }];

export interface HeldConfig {
  /** The rows that are neither `version` nor a self-written row. */
  rows: number;
  /** Lowercase hex interval digest of those rows, in sort-key order. */
  digest: string;
  /** Each self-written row held: its lowercase hex row digest. */
  opened: Record<string, string>;
}

/**
 * Digests a `config` relation one key and value at a time, in any order, keeping only each row's sort key and digest,
 * never its value. `add` takes the key as given: a key such as `__proto__` counts like any other.
 */
export function heldConfigBuilder(): { add(key: string, value: string): void; done(): HeldConfig } {
  const rows: Array<{ sort: Buffer; digest: Buffer }> = [];
  const opened: Record<string, string> = Object.create(null) as Record<string, string>;
  return {
    add(key, value) {
      if (key === OWN_VERSION) return;
      const digest = rowDigest({ key, value });
      if (SELF_WRITTEN_CONFIG.includes(key)) opened[key] = digest.toString('hex');
      else rows.push({ sort: sortKey(KEY, [key]), digest });
    },
    done() {
      rows.sort((a, b) => Buffer.compare(a.sort, b.sort));
      return { rows: rows.length, digest: intervalDigest(rows).toString('hex'), opened };
    },
  };
}

/**
 * Digests a `config` relation given as key and value pairs. Pairs, never a plain object built by assignment: a key such as
 * `__proto__` would then be dropped, not counted.
 */
export function heldConfig(values: Iterable<readonly [key: string, value: string]>): HeldConfig {
  const held = heldConfigBuilder();
  for (const [key, value] of values) held.add(key, value);
  return held.done();
}

/** Whether `was` (as it came over the control channel) is exactly `now`: the same rows, digest and self-written rows. */
export function sameHeldConfig(was: unknown, now: HeldConfig): boolean {
  if (!was || typeof was !== 'object') return false;
  const w = was as Partial<HeldConfig>;
  if (w.rows !== now.rows || w.digest !== now.digest || !w.opened || typeof w.opened !== 'object') return false;
  const keys = Object.keys(now.opened);
  return Object.keys(w.opened).length === keys.length && keys.every((key) => Object.hasOwn(w.opened!, key) && w.opened![key] === now.opened[key]);
}

/**
 * Whether the store's settings (`store`, as the child answered) differ from the database's (`db`): any row added,
 * removed or changed, but a self-written row the database does not hold. An answer of the wrong shape differs.
 */
export function heldConfigDiffers(store: HeldConfig | null | undefined, db: HeldConfig): boolean {
  if (!store || typeof store !== 'object' || store.rows !== db.rows || store.digest !== db.digest) return true;
  const opened = store.opened && typeof store.opened === 'object' ? store.opened : null;
  if (!opened) return true;
  return Object.entries(db.opened).some(([key, digest]) => opened[key] !== digest);
}
