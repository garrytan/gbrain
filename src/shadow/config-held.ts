/**
 * The settings the seal compares (seal.ts `config_differs`), digested the same way on both sides: the database's `config`
 * rows, read in the check's snapshot, and the rows the Rust store actually holds (`getAllConfig`, asked of the follow
 * child as `configHeld`). The digest is of the values themselves, never of the digest entries the reconciler left
 * behind (those record what the store was told, not what it holds), so a store whose settings were changed, dropped
 * or never applied refuses.
 *
 * Two kinds of row are set apart, because the store writes them itself and the seed does not make them equal:
 * - `version`: the store keeps its own schema version (`import_config` drops the database's, `config_version_differs`).
 * - The rows a new store's open writes (`STORE_OPENED_CONFIG`, the list in rust/crates/gbrain-store/src/seed.rs): the
 *   seed imports the database's value over each, so they are compared one by one when the database holds the key, and
 *   excused here when it does not. That excuse is safe only beside the seal's other settings check, the digest of the
 *   rows the store was told (seal.ts): a row the store imported and the database later deleted is still in those, so
 *   the seal refuses it there, and the database's own `version` is compared there too.
 * Only digests travel on the control channel, and the names of the opened rows, which are fixed.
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

/** The store's own schema version: never compared. */
const OWN_VERSION = 'version';
const KEY: readonly ColumnMeta[] = [{ name: 'key', type: 'text', category: 'S', collatable: true, generated: false }];

export interface HeldConfig {
  /** The rows that are neither `version` nor an opened row. */
  rows: number;
  /** Lowercase hex interval digest of those rows, in sort-key order. */
  digest: string;
  /** Each opened row held (but `version`): its lowercase hex row digest. */
  opened: Record<string, string>;
}

/**
 * Digests a `config` relation given as key and value pairs. Pairs, never a plain object built by assignment: a key such as
 * `__proto__` would then be dropped, not counted.
 */
export function heldConfig(values: Iterable<readonly [key: string, value: string]>): HeldConfig {
  const rows: Array<{ sort: Buffer; digest: Buffer }> = [];
  const opened: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of values) {
    if (key === OWN_VERSION) continue;
    const digest = rowDigest({ key, value });
    if (STORE_OPENED_CONFIG.includes(key)) opened[key] = digest.toString('hex');
    else rows.push({ sort: sortKey(KEY, [key]), digest });
  }
  rows.sort((a, b) => Buffer.compare(a.sort, b.sort));
  return { rows: rows.length, digest: intervalDigest(rows).toString('hex'), opened };
}

/**
 * Whether the store's settings (`store`, as the child answered) differ from the database's (`db`): any row added,
 * removed or changed, but an opened row the database does not hold. An answer of the wrong shape differs.
 */
export function heldConfigDiffers(store: HeldConfig | null | undefined, db: HeldConfig): boolean {
  if (!store || typeof store !== 'object' || store.rows !== db.rows || store.digest !== db.digest) return true;
  const opened = store.opened && typeof store.opened === 'object' ? store.opened : null;
  if (!opened) return true;
  return Object.entries(db.opened).some(([key, digest]) => opened[key] !== digest);
}
