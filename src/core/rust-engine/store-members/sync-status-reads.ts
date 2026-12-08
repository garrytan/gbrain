/**
 * The row reads `gbrain sync status` makes (engine-sql/sync-status-reads.ts), answered from the store's sources, cycle
 * locks, config and op checkpoint rows (rust/docs/store/journal.md, "TypeScript journal members").
 *
 * The store keeps the write request, effect, worktree, source binding, worktree refresh and derived generation rows
 * that managed writes leave, and these reads answer from them as the SQL does: the committed row (the managed-sync pages
 * committed in the last ten minutes, a held Git push, a held fence generation and the newest managed-sync commit), the
 * head request of the source's bound worktree, the recovery probe, the receipt beside each managed-sync cursor, and the
 * failed writeback and open refresh of the source row (gbrain-store `persistence::sync_status_reads`). A brain nothing
 * has written to answers each one's empty state. The rest of the reads come from the source row, the drain lock, the
 * pass and withheld-delete rows, the admission setting and its pinned probe, and the managed-sync cursor, failure and
 * manifest checkpoint rows.
 *
 * The identity-downgrade records are read with their page join in the store (gbrain-store
 * `persistence::identity_downgrade`; rust/docs/store/persistence.md, "Identity-downgrade read").
 * Checkpoint rows list in byte order, where the SQL orders by the database collation; they agree on ASCII keys.
 */
import { APPLE_CONTACTS_PENDING_DELETES_OP, APPLE_CONTACTS_REVIEW_OP } from '../../apple-contacts/review-status.ts';
import { syncLockId } from '../../db-lock.ts';
import { MANAGED_SYNC_PASS_OP, summaryFingerprint } from '../../engine-sql/sync-hold-store.ts';
import type { IdentityDowngradeCarry, IdentityDowngradeOldPage, IdentityRemedySideRow, SyncStatusSourceRow } from '../../engine-sql/sync-status-reads.ts';
import type { SourceStateRow } from '../../engine-sql/write-misc.ts';
import type { CycleLockRow, SourceDetailRow } from '../../engine.ts';
import { SYNC_ADMISSION_KEY, SYNC_ADMISSION_SETTING_PARAMS } from '../../persistence/sync-admission.ts';
import { SYNC_DELETES_WITHHELD_OP } from '../../persistence/sync-pass-row.ts';
import { IDENTITY_DOWNGRADE_OP } from '../../persistence/sync-status-sql.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

interface CheckpointRow { fingerprint: string; completed_keys: unknown; updated_at: string }
type JsonObject = Record<string, unknown>;

/** `completed_keys->0`, or null. */
const first = (row: CheckpointRow | null | undefined): JsonObject | null => {
  const keys = row?.completed_keys;
  return Array.isArray(keys) && keys[0] !== undefined && keys[0] !== null ? keys[0] as JsonObject : null;
};

/** `x->>'name'`: the text of a JSON value, or null. */
const text = (value: unknown): string | null =>
  value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);

/** The ids `p.completed_keys->0->'obligations'->'converged'->'writeback'` lists, as text: none unless it is an array. */
function writebackIds(value: JsonObject | null): string[] {
  const obligations = value?.obligations as JsonObject | null | undefined;
  const converged = obligations && typeof obligations === 'object' ? obligations.converged as JsonObject | null | undefined : undefined;
  const writeback = converged && typeof converged === 'object' ? converged.writeback : undefined;
  return Array.isArray(writeback) ? writeback.map(text).filter((id): id is string => id !== null) : [];
}

const millis = (value: unknown): number => new Date(value as string).getTime();

function readRow(brain: StoreBrain, member: string, op: string, fingerprint: string): Promise<CheckpointRow | null> {
  return storeCall({ member }, () => brain.readOpCheckpointRow(op, fingerprint));
}

/** `COALESCE(btrim(value), '') NOT IN ('', 'normal')`: btrim strips spaces only. */
const restricted = (stored: string | null): boolean => !['', 'normal'].includes((stored ?? '').replace(/^ +| +$/g, ''));

/**
 * The source row. The admission probes run as the SQL's do: null while the stored value reads as normal; otherwise
 * `pinned` is whether the pass row is `open`, holds the live drain lease's token and started before `set_at` (when
 * the dating row matches the stored value), and `destructive` is false (no managed delete or keep_db reconcile request
 * is admitted while managed writes are held).
 */
export const readSyncStatusSourceRow: StoreMember<[sourceId: string], SyncStatusSourceRow<never, never, never> | null> = async (brain, sourceId) => {
  const member = 'readSyncStatusSourceRow';
  const state: SourceStateRow | null = await storeCall({ member, sourceId }, () => brain.readSourceState(sourceId));
  if (!state || state.archived === true) return null;
  const detail: SourceDetailRow | null = await storeCall({ member, sourceId }, () => brain.getSource(sourceId));
  if (!detail) return null;
  const incarnation = String(state.incarnation);
  const key = summaryFingerprint(sourceId, incarnation);
  const locks: CycleLockRow[] = await storeCall({ member }, () => brain.readCycleLocks({ by: 'id', lockId: syncLockId(sourceId) }));
  const pass = await readRow(brain, member, MANAGED_SYNC_PASS_OP, key);
  const withheld = await readRow(brain, member, SYNC_DELETES_WITHHELD_OP, key);
  const [, setOp, setFingerprint] = SYNC_ADMISSION_SETTING_PARAMS;
  const stored: string | null = await storeCall({ member }, () => brain.getConfig(SYNC_ADMISSION_KEY));
  const dating = first(await readRow(brain, member, setOp, setFingerprint));
  const rowValue = text(dating?.value);
  let pinned: boolean | null = null;
  let destructive: boolean | null = null;
  if (restricted(stored)) {
    const setAt = rowValue !== null && rowValue === stored ? text(dating?.set_at) : null;
    const value = first(pass);
    const telemetry = value?.telemetry as JsonObject | undefined;
    const lease = locks.find(lock => millis(lock.ttl_expires_at) > millis(lock.db_now));
    pinned = !!value && !!lease && String(lease.acquisition_token) === text(value.lease_token) && text(telemetry?.outcome) === 'open'
      && (setAt === null || millis(text(telemetry?.started_at)) < millis(setAt));
    destructive = false;
  }
  const extras: { writeback_failed: string | null; refresh: unknown } =
    await storeCall({ member, sourceId }, () => brain.syncStatusSourceExtras(sourceId, writebackIds(first(pass))));
  const reviews = await readRow(brain, member, APPLE_CONTACTS_REVIEW_OP, sourceId);
  const heldDeletes = await readRow(brain, member, APPLE_CONTACTS_PENDING_DELETES_OP, sourceId);
  return {
    incarnation, last_commit: detail.last_commit, last_sync_at: detail.last_sync_at, drain_lock: locks.length > 0,
    pass_value: first(pass) as never, pass_updated_at: pass?.updated_at ?? null, pass_read_at: new Date().toISOString(), withheld: first(withheld) as never,
    admission_stored: stored, admission_row_value: rowValue, admission_set_at: text(dating?.set_at), admission_pinned: pinned, admission_destructive: destructive,
    writeback_failed: extras.writeback_failed, refresh: extras.refresh as never, identity_reviews: reviews?.completed_keys ?? null, held_deletes: heldDeletes?.completed_keys ?? null,
    config: detail.config,
  };
};

/** The soft-deleted page a downgrade record names (gbrain-store `persistence::identity_downgrade`), or null. */
export const readIdentityDowngradeOldPage: StoreMember<[sourceId: string, path: string, slug: string], IdentityDowngradeOldPage | null> = (brain, sourceId, path, slug) =>
  storeCall({ member: 'readIdentityDowngradeOldPage', sourceId }, () => brain.readIdentityDowngradeOldPage(sourceId, path, slug));

/** What an old page carries into a downgrade record (the store's facts, links and alias rows). */
export const countIdentityDowngradeCarry: StoreMember<[sourceId: string, slug: string, pageId: number], IdentityDowngradeCarry> = (brain, sourceId, slug, pageId) => {
  if (!Number.isSafeInteger(pageId) || pageId < 1) refuseMember('countIdentityDowngradeCarry', 'a page id that is not a positive integer');
  return storeCall({ member: 'countIdentityDowngradeCarry', sourceId }, () => brain.countIdentityDowngradeCarry(sourceId, slug, pageId));
};

/** One page of the source by id or slug, deleted or not, as the identity remedy binds it, or null. */
export const readIdentityRemedySide: StoreMember<[sourceId: string, by: { pageId: number } | { slug: string }], IdentityRemedySideRow | null> = (brain, sourceId, by) => {
  if ('pageId' in by && (!Number.isSafeInteger(by.pageId) || by.pageId < 1)) refuseMember('readIdentityRemedySide', 'a page id that is not a positive integer');
  return storeCall({ member: 'readIdentityRemedySide', sourceId }, () =>
    brain.readIdentityRemedySide(sourceId, 'pageId' in by ? by.pageId : null, 'slug' in by ? by.slug : null));
};

/** The open identity-downgrade records, oldest first, each with the live slugs at its new path (null when none). */
export const readIdentityDowngradeRows: StoreMember<[sourceIds: readonly string[] | null], Array<{ record: never; new_slugs: string[] | null }>> = async (brain, sourceIds) =>
  await storeCall({ member: 'readIdentityDowngradeRows' },
    () => brain.readIdentityDowngradeRows({ op: IDENTITY_DOWNGRADE_OP, sourceIds: sourceIds ? [...sourceIds] : null })) as Array<{ record: never; new_slugs: string[] | null }>;
