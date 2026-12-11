/**
 * C-7 (#6892): keep the shared-skills content receipt (`shared_skills.content.v1.<source>.<incarnation>`) on the
 * canonical root when a topology change moves it. A writer transfer accept and a `sources set-path` rebind call
 * `rebindContentReceipts` inside their own transaction, so the receipt commits and rolls back with the move.
 * Only an owned receipt of this brain and the source's current incarnation is rewritten: its `root` becomes the
 * realpath of the host binding's root joined with the source's `relative_path` (nested sources included) and its
 * `root_identity` that directory's device and inode. A root that cannot be read leaves the receipt as it is.
 */
import { realpathSync, statSync, type BigIntStats } from 'node:fs';
import { resolve } from 'node:path';
import type { SqlEngine } from '../persistence/model.ts';
import type { ContentReceiptStore } from '../engine-sql/writer-admin.ts';

export type FilesystemId = number | string;
export interface RootFilesystemIdentity { device: FilesystemId; inode: FilesystemId }
export interface ContentReceiptRebind { source_id: string; source_incarnation: string; from: string | null; to: string }

const MAX_SAFE_FS_ID = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_FS_ID = BigInt(Number.MIN_SAFE_INTEGER);

/** Keeps safe-integer device/inode values as numbers for receipt compatibility and preserves out-of-range 64-bit IDs as exact decimal strings. */
export function serializeFilesystemId(id: bigint): FilesystemId {
  return id >= MIN_SAFE_FS_ID && id <= MAX_SAFE_FS_ID ? Number(id) : id.toString();
}

export function sameFilesystemId(a: unknown, b: unknown): boolean {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    try { return BigInt(a as bigint | number | string) === BigInt(b as bigint | number | string); } catch { return false; }
  }
  if (typeof a === 'number' && typeof b === 'number') return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a === b;
  if (typeof a === 'string' && typeof b === 'string') return /^-?\d+$/.test(a) && a === b;
  if ((typeof a === 'number' && Number.isSafeInteger(a) && typeof b === 'string' && /^-?\d+$/.test(b))
    || (typeof b === 'number' && Number.isSafeInteger(b) && typeof a === 'string' && /^-?\d+$/.test(a))) {
    try { return BigInt(a) === BigInt(b); } catch { return false; }
  }
  return false;
}

export function sameRootIdentity(
  a: { device?: unknown; inode?: unknown } | null | undefined,
  b: { device?: unknown; inode?: unknown } | null | undefined,
): boolean {
  return Boolean(a && b && sameFilesystemId(a.device, b.device) && sameFilesystemId(a.inode, b.inode));
}

/** The receipt's parsed JSON when it is an owned receipt of this brain and source incarnation, else null. */
export function ownedContentReceipt(raw: string | null | undefined, brainId: string, sourceId: string, incarnation: string): Record<string, unknown> | null {
  let receipt: unknown;
  try { receipt = JSON.parse(raw ?? ''); } catch { return null; }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const r = receipt as Record<string, unknown>;
  return r.version === 1 && r.brain_id === brainId && r.source_id === sourceId && r.source_incarnation === incarnation && r.owned_root === true ? r : null;
}

/** The directory's realpath with its device and inode, or null when it cannot be read. */
export function rootIdentity(
  path: string,
  stat: (p: string) => Pick<BigIntStats, 'dev' | 'ino' | 'isDirectory'> = p => statSync(p, { bigint: true }),
): { root: string; root_identity: RootFilesystemIdentity } | null {
  try {
    const root = realpathSync(path);
    const info = stat(root);
    return info.isDirectory()
      ? { root, root_identity: { device: serializeFilesystemId(info.dev), inode: serializeFilesystemId(info.ino) } }
      : null;
  } catch { return null; }
}

/**
 * Rebinds the owned content receipts of the sources bound to `worktreeIds` (only `sourceIds` when given) to their
 * root under `hostId`'s binding; returns what moved. Runs on the caller's transaction, through its store: the writer-admin
 * store (an accept), or `sqlContentReceiptStore(tx)` (engine-sql/writer-admin.ts) for a SQL transaction.
 */
export async function rebindContentReceipts(store: ContentReceiptStore, worktreeIds: string[], hostId: string, sourceIds?: string[]): Promise<ContentReceiptRebind[]> {
  const rows = await store.contentReceiptRows(worktreeIds, hostId, sourceIds);
  const moved: ContentReceiptRebind[] = [];
  for (const row of rows) {
    const receipt = ownedContentReceipt(row.value, row.brain_id, row.source_id, row.incarnation);
    const next = receipt && rootIdentity(resolve(row.local_path, row.relative_path));
    if (!receipt || !next) continue;
    const identity = receipt.root_identity as { device?: unknown; inode?: unknown } | undefined;
    if (receipt.root === next.root && sameRootIdentity(identity, next.root_identity)) continue;
    await store.swapConfigValue(row.key, JSON.stringify({ ...receipt, ...next }), row.value);
    moved.push({ source_id: row.source_id, source_incarnation: row.incarnation, from: typeof receipt.root === 'string' ? receipt.root : null, to: next.root });
  }
  return moved;
}
