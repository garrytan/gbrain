/**
 * The managed-sync reads `gbrain doctor` and `get_brain_health` make over `op_checkpoints`
 * (engine-sql/doctor-checkpoints.ts and doctor-sync.ts), answered from the op checkpoint rows, sources and requests the
 * store keeps (rust/docs/store/cli-reads-doctor-checkpoints.md, cli-reads-doctor-sync.md). The cursor (`managed-sync`),
 * failure (`managed-sync-failure`) and pass (`managed-sync-pass`) rows are written through the typed checkpoint writers
 * (`writeOpCheckpointRecord`, `recordManagedSyncFailure`), so a Rust brain has them and these members read them as the
 * statements do. Rows list in the store's byte order where the statements leave their order to the database.
 */
import type { ManagedSyncFailure } from '../../persistence/sync-failures.ts';
import type { CheckpointRow, ManagedSyncCursorFailureRow } from './managed-sync-rows-model.ts';
import { readManagedSyncFailureRows } from './sync-status-reads.ts';
import { listManagedSyncFailureKeys, listManagedSyncOrphanRows } from './managed-sync-orphans.ts';
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { first, listRecords, loadSources, notDone, text } from './managed-sync-rows-model.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const CURSOR_OP = 'managed-sync';
const FAILURE_OP = 'managed-sync-failure';
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** The fingerprints of unfinished cursors that no failure row recorded after the cursor was saved hides. */
export const listUnfinishedManagedSyncCursors: Member<'listUnfinishedManagedSyncCursors'> = async brain => {
  const member = 'listUnfinishedManagedSyncCursors';
  const failures = new Map((await listRecords(brain, member, FAILURE_OP)).map(row => [row.fingerprint, row]));
  return (await listRecords(brain, member, CURSOR_OP))
    .filter(cursor => notDone(first(cursor)) && !(failures.has(cursor.fingerprint) && failures.get(cursor.fingerprint)!.updated_at_us < cursor.updated_at_us))
    .map(cursor => cursor.fingerprint);
};

/** The failure rows of live source incarnations (archived sources too) that have no cursor row. */
export const listManagedSyncPassStops: Member<'listManagedSyncPassStops'> = async (brain, sourceIds) => {
  const member = 'listManagedSyncPassStops';
  const sources = await loadSources(brain, member);
  const cursors = new Set((await listRecords(brain, member, CURSOR_OP)).map(row => row.fingerprint));
  return (await listRecords(brain, member, FAILURE_OP)).flatMap(row => {
    const failure = first(row);
    const id = text(failure, 'source_id');
    const live = id !== null && sources.get(id)?.incarnation === text(failure, 'source_incarnation');
    if (!live || (sourceIds && !sourceIds.includes(id)) || cursors.has(row.fingerprint)) return [];
    return [{ fingerprint: row.fingerprint, updated_at: row.updated_at, failure: failure as ManagedSyncFailure }];
  });
};

/** The headers of unfinished cursors of registered sources: the current incarnation, or one the cursor recorded none of. */
export const listManagedSyncBacklogHeaders: Member<'listManagedSyncBacklogHeaders'> = async brain => {
  const member = 'listManagedSyncBacklogHeaders';
  const sources = await loadSources(brain, member);
  return (await listRecords(brain, member, CURSOR_OP)).flatMap(row => {
    const header = first(row);
    const source = sources.get(text(header, 'sourceId') ?? '');
    const recorded = text(header, 'incarnation');
    return source && notDone(header) && (recorded === null || recorded === source.incarnation) ? [header as never] : [];
  });
};

/** One pass row: its record, write time and the clock at the read. */
export const readManagedSyncPassRow: Member<'readManagedSyncPassRow'> = async (brain, op, fingerprint) => {
  const row: CheckpointRow | null = await storeCall({ member: 'readManagedSyncPassRow' }, () => brain.readOpCheckpointRow(op, fingerprint));
  return row ? { value: (first(row) ?? null) as never, updated_at: row.updated_at, read_at: new Date().toISOString() } : null;
};

/** The pass rows of the sources' live incarnations (every source, archived too, when `sourceIds` is omitted). */
export const listLiveManagedSyncPassRows: Member<'listLiveManagedSyncPassRows'> = async (brain, op, sourceIds) => {
  const member = 'listLiveManagedSyncPassRows';
  const sources = await loadSources(brain, member);
  const rows = new Map((await listRecords(brain, member, op)).map(row => [row.fingerprint, row]));
  const readAt = new Date().toISOString();
  return [...sources].flatMap(([id, source]) => {
    const row = rows.get(`${id}:${source.incarnation}`);
    return row && (!sourceIds || sourceIds.includes(id)) ? [{ source_id: id, value: first(row) as never, updated_at: row.updated_at, read_at: readAt }] : [];
  });
};

/** The non-archived sources whose unfinished cursor waits at its checkpoint step. */
export const listCheckpointBlockedSources: Member<'listCheckpointBlockedSources'> = async (brain, sourceIds) => {
  const member = 'listCheckpointBlockedSources';
  const sources = await loadSources(brain, member);
  const blocked = new Set<string>();
  for (const row of await listRecords(brain, member, CURSOR_OP)) {
    const cursor = first(row);
    const id = text(cursor, 'sourceId');
    if (id === null || sources.get(id)?.archived !== false || !notDone(cursor) || (sourceIds && !sourceIds.includes(id))) continue;
    if (text(cursor, 'pending', 'intent', 'kind') === 'managed_sync_checkpoint') blocked.add(id);
  }
  return [...blocked].sort(byteOrder);
};

/** The open identity-downgrade records of `op` and the live slugs at their new path, as the store reads them with their page join. */
export const listOpenIdentityDowngrades: Member<'listOpenIdentityDowngrades'> = async (brain, op, sourceIds) =>
  await storeCall({ member: 'listOpenIdentityDowngrades' },
    () => brain.readIdentityDowngradeRows({ op, sourceIds: sourceIds ? [...sourceIds] : null })) as Awaited<ReturnType<BrainEngine['listOpenIdentityDowngrades']>>;

/** The purge-failure records whose tombstone still exists as recorded (the store matches the page's deletion microsecond). */
export const listPurgeParks: Member<'listPurgeParks'> = async (brain, op) =>
  await storeCall({ member: 'listPurgeParks' }, () => brain.listPurgeParks(op)) as Awaited<ReturnType<BrainEngine['listPurgeParks']>>;

/** The unfinished cursors of live source incarnations with their failure row and manifest path, and the receipt of the pending request. */
export const listManagedSyncCursorFailureRows: Member<'listManagedSyncCursorFailureRows'> = async (brain, sourceIds) => {
  const member = 'listManagedSyncCursorFailureRows';
  const rows = await readManagedSyncFailureRows(brain, sourceIds) as unknown as ManagedSyncCursorFailureRow[];
  const cursors = new Map((await listRecords(brain, member, CURSOR_OP)).map(row => [row.fingerprint, first(row)]));
  const requests = new Map<string, Array<{ request_id: string; source_incarnation: string; state: string; error_code: string | null; error_message: string | null; error_detail?: unknown; principal_kind: string; principal_id: string }>>();
  for (const row of rows) {
    const cursor = cursors.get(row.cursor_key);
    const { sourceId, incarnation } = row.value;
    if (!requests.has(sourceId)) requests.set(sourceId, await storeCall({ member, sourceId }, () => brain.listSourceRequestRows(sourceId)));
    const wanted = (text(cursor, 'pending', 'requestId') ?? '').toLowerCase();
    const request = wanted === '' ? undefined : requests.get(sourceId)!.find(r => r.request_id.toLowerCase() === wanted
      && r.source_incarnation === String(incarnation) && r.principal_id === text(cursor, 'authority', 'writer', 'principal', 'id')
      && r.principal_kind === text(cursor, 'authority', 'writer', 'principal', 'kind'));
    row.receipt = request ? { state: request.state, request_id: request.request_id, error_code: request.error_code, error_message: request.error_message, error_detail: (request.error_detail ?? null) as never } as never : null;
  }
  return rows;
};

/** The five rowsets the orphan classification reads; `movedMessage` is the refusal message of a checkpoint that lost the `last_commit` race. */
export const listManagedSyncOrphanRowsets: Member<'listManagedSyncOrphanRowsets'> = (brain, sourceIds, movedMessage) =>
  listManagedSyncOrphanRows(brain, sourceIds, movedMessage);

/** Which cursor keys still have a durable `managed-sync-failure` row, under any incarnation. */
export const listDurableManagedSyncFailureKeys: Member<'listDurableManagedSyncFailureKeys'> = (brain, keys) =>
  listManagedSyncFailureKeys(brain, keys);
