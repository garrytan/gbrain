import type { RemirrorEffectState } from '../../engine-sql/segmented-mirror-effects.ts';
import { withdrawalEffectsData, type WithdrawalEffectsSpec } from '../../engine-sql/persistence-journal.ts';
import type { TopologyChangeInsert, SourceMembership } from '../../engine-sql/persistence-claims.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { managedServed, heldRefusal } from './managed-hold.ts';
import { refusing } from './constraint-errors.ts';
import type { WriteWatermarkRow, SourceCheckoutRoot, UnembeddedPageSummary } from '../../engine-sql/applied-watermark-reads.ts';
import type { SourceStateRow } from '../../engine-sql/write-misc.ts';
import type { SourceDetailRow } from '../../engine.ts';
import { refuseMember, requireTextColumn } from './common.ts';
import type { WriteRequest } from '../../persistence/model.ts';
import type { LocalWriterListRow, LocalWriterRotation } from '../../engine-sql/persistence-state.ts';
import type { WriteRequestProgress, OutstandingBySource } from '../../engine-sql/persistence-journal.ts';
import type { TopologyChange } from '../../engine-sql/persistence-claims.ts';
import { uuidText, requestRow, topologyRow, withDates } from '../store-codec.ts';
/**
 * The persistence state members the import and put paths reach (BrainEngine readManagedModeRows, ownsSchemaTables,
 * readLocalWriterRow, insertLocalWriterRow): the one brain row's stored mode, the store owning its
 * own tables, and the local writer registration every CLI write checks (persistence/identity.ts registerLocalWriter).
 */
import type { LocalWriterInsert, LocalWriterRow } from '../../engine-sql/persistence-state.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, type StoreMember } from './common.ts';
import { transaction } from './transactions.ts';

/** The stored brain mode: `enabled` and `mode_epoch` (text) of the persistence brain row. */
async function readBrainMode(brain: StoreBrain, member: string): Promise<{ enabled: boolean; mode_epoch: string }> {
  return storeCall({ member }, () => brain.writerReleaseRows({ kind: 'brain_mode' }));
}

/** The one singleton row with the stored brain mode (gbrain-store `persistence::worktrees::release`; classic until activated). */
export const readManagedModeRows: StoreMember<[], Array<{ enabled: unknown }>> = async (brain) =>
  [{ enabled: (await readBrainMode(brain, 'readManagedModeRows')).enabled }];

/** The brain's one process opens its store file, so it owns every table and may apply migrations. */
export const ownsSchemaTables: StoreMember<[], boolean> = async () => true;

/**
 * The registration row of a local writer, or undefined. `lock` asks PGLite for FOR SHARE so a revocation waits; the
 * store runs one write transaction at a time, so a read never overlaps a revocation and the option changes nothing.
 * `revoked_at` comes back as a Date, as PGLite returns a timestamptz.
 */
export const readLocalWriterRow: StoreMember<[id: string, opts?: { lock?: boolean }], LocalWriterRow | undefined> =
  async (brain, id) => {
    const row = await storeCall({ member: 'readLocalWriterRow' }, () => brain.readLocalWriter(id)) as
      { lane: string; credential_hash: string; grant_ceiling: LocalWriterRow['grant_ceiling']; revoked_at: string | null } | null;
    if (!row) return undefined;
    return { lane: row.lane, credential_hash: row.credential_hash, grant_ceiling: row.grant_ceiling, revoked_at: row.revoked_at === null ? null : new Date(row.revoked_at) };
  };

/** The current receipt authority projection, without the private credential hash. */
export const localWriterReceiptGrant: StoreMember<[id: string, opts?: { lock?: boolean }], Pick<LocalWriterRow, 'lane' | 'revoked_at' | 'grant_ceiling'> | undefined> = async (brain, id) => {
  const row = await readLocalWriterRow(brain, id);
  return row ? { lane: row.lane, revoked_at: row.revoked_at, grant_ceiling: row.grant_ceiling } : undefined;
};

/** Stores a local writer unless its id or credential hash is registered already; true when this call stored it. */
export const insertLocalWriterRow: StoreMember<[row: LocalWriterInsert], boolean> = (brain, row) =>
  storeCall({ member: 'insertLocalWriterRow' }, () => brain.insertLocalWriterRow({
    id: row.id, lane: row.lane, credentialHash: row.credentialHash, grantCeiling: row.grant,
  }));

export const listLocalWriters: StoreMember<[opts: { before: string | null; limit: number }], LocalWriterListRow[]> =
  async (brain, opts) => {
    // The cursor reads as `$1::uuid` reads it (any case, braces, optional hyphens); anything else throws Postgres's message.
    const before = opts.before === null ? null : uuidText(opts.before);
    const rows = await storeCall({ member: 'listLocalWriters' }, () => brain.listLocalWriters(before, opts.limit)) as
      Array<{ id: string; lane: string; grant_ceiling: LocalWriterListRow['grant_ceiling']; revoked_at: string | null; created_at: string }>;
    return rows.map(row => ({ id: row.id, lane: row.lane, grant_ceiling: row.grant_ceiling,
      revoked_at: row.revoked_at === null ? null : new Date(row.revoked_at), created_at: new Date(row.created_at) }));
  };

/**
 * Replaces a local writer in one store write (persistence/identity.ts rotateLocalWriter): false, nothing written, when
 * the old registration holds another lane or credential. Both ids read as `$1::uuid` reads them; a duplicate id or
 * credential hash throws the 23505 the SQL engines raise.
 */
export const rotateLocalWriterRow: StoreMember<[rotation: LocalWriterRotation], boolean> = (brain, rotation) =>
  refusing('rotateLocalWriterRow', () => brain.rotateLocalWriter(uuidText(rotation.oldId), rotation.oldCredentialHash, {
    id: uuidText(rotation.next.id), lane: rotation.next.lane, credentialHash: rotation.next.credentialHash, grantCeiling: rotation.next.grant,
  }));

/** Revokes a local writer without removing its registration. */
export const revokeLocalWriterRow: StoreMember<[id: string], boolean> = (brain, id) =>
  storeCall({ member: 'revokeLocalWriterRow' }, () => brain.revokeLocalWriter(id));

/** The request a principal admitted under `requestId` (a uuid), or null: the full row with SQL-compatible dates. */
export const readWriteRequest: StoreMember<[principalKind: string, principalId: string, requestId: string], WriteRequest | null> =
  async (brain, kind, id, requestId) => requestRow(await storeCall({ member: 'readWriteRequest' }, () => brain.readWriteRequest({ kind, id }, requestId)));

/** The progress columns of one request, with SQL-compatible dates. */
export const readWriteRequestProgress: StoreMember<[id: string, opts?: { signal?: AbortSignal }], WriteRequestProgress | null> = async (brain, id) => {
  const row = requestRow<WriteRequest>(await storeCall({ member: 'readWriteRequestProgress' }, () => brain.readWriteRequestById(id)));
  if (!row) return null;
  return { state: row.state, error_code: row.error_code, error_message: row.error_message, completed_at: row.completed_at, updated_at: row.updated_at,
    blocked_reason: row.blocked_reason, outcome: row.outcome, deferred_refresh_id: row.deferred_refresh_id, deferred_import_from: row.deferred_import_from };
};

/** The sources holding outstanding requests of one principal, most first; a tie in byte order of the source id, as Postgres sorts `COLLATE "C"`. */

export const countOutstandingBySource: StoreMember<[principalKind: string, principalId: string], OutstandingBySource[]> = (brain, principalKind, principalId) =>
  storeCall({ member: 'countOutstandingBySource' }, () => brain.countOutstandingBySource(principalKind, principalId));

/** Recovering topology changes for one host. */
export const listTopologyRecoveries: StoreMember<[hostId: string, after: string | null, limit: number], TopologyChange[]> = async (brain, hostId, after, limit) =>
  ((await storeCall({ member: 'listTopologyRecoveries' }, () => brain.listTopologyRecoveries(hostId, after, limit))) as unknown[]).map(row => topologyRow(row)!);

/** The lifecycle receipt of (principal, request id), or null; its two timestamps as Dates, as PGLite returns them. */

export const readTopologyChange: StoreMember<[principalId: string, requestId: string], TopologyChange | null> = async (brain, principalId, requestId) =>
  topologyRow(await storeCall({ member: 'readTopologyChange' }, () => brain.readTopologyChange(principalId, requestId)));

import type { WriteRequestGroupInsert, WriteCancellation, WriteCancelResult, WriteRequestListFilter } from '../../engine-sql/persistence-journal.ts';
import type { CompletedWriteRow, WriteRequestInsert } from '../../engine-sql/persistence-journal.ts';
export const listWriteRequestRows: StoreMember<[principalKind: string, principalId: string, sourceId: string, filter: WriteRequestListFilter], WriteRequest[]> =
  async (brain, kind, id, sourceId, filter) => {
    const rows = await storeCall({ member: 'listWriteRequestRows' }, () => brain.listWriteRequestRows({ kind, id }, sourceId, filter)) as unknown[];
    return rows.map(row => requestRow<WriteRequest>(row)!);
  };

export const listWriteRequestsByRequestIds: StoreMember<[requestIds: readonly string[]], WriteRequest[]> = async (brain, requestIds) => {
  if (!requestIds.length) return [];
  const rows = await storeCall({ member: 'listWriteRequestsByRequestIds' }, () => brain.listWriteRequestsByRequestIds([...requestIds])) as unknown[];
  return rows.map(row => requestRow<WriteRequest>(row)!);
};

export const insertWriteRequestGroup: StoreMember<[group: WriteRequestGroupInsert], WriteRequest[]> = async (brain, group) => {
  const rows = group.items.map(item => ({
    principalKind: group.principalKind, principalId: group.principalId, requestId: item.requestId, operation: group.operation,
    sourceId: group.sourceId, sourceIncarnation: group.sourceIncarnation, pageId: item.pageId, slug: item.slug, worktreeId: group.worktreeId,
    topologyGeneration: group.topologyGeneration, digest: item.digest, intent: item.intent, authority: group.authority, intentBytes: item.intentBytes,
    terminalReservation: item.terminalReservation, targetKind: 'page', protocolVersion: 1, admitterVersion: group.admitterVersion,
    admitterHostId: group.admitterHostId, counterKeys: group.counterKeys, clientRequestId: item.clientRequestId, state: 'queued', deferredRefreshId: null,
  } satisfies WriteRequestInsert));
  if (!rows.length) return [];
  const stored = await storeCall({ member: 'insertWriteRequestGroup' }, () => brain.insertWriteRequestGroup(rows)) as unknown[];
  return stored.map(row => requestRow<WriteRequest>(row)!);
};

export const cancelWriteRow: StoreMember<[cancel: WriteCancellation], WriteCancelResult | null> = async (brain, cancel) => {
  const result = await storeCall({ member: 'cancelWriteRow' }, () => brain.cancelWriteRow(cancel)) as { status: WriteCancelResult['status']; row: unknown } | null;
  return result ? { status: result.status, row: requestRow<CompletedWriteRow>(result.row)! } as WriteCancelResult : null;
};

import type { ClaimExpiry, ClaimHeadSpec } from '../../engine-sql/persistence-claims.ts';
export const expireStaleWriteClaims: StoreMember<[expiry: ClaimExpiry, opts?: { signal?: AbortSignal; direct?: boolean }], void> = async (brain, expiry, opts) => {
  opts?.signal?.throwIfAborted();
  await storeCall({ member: 'expireStaleWriteClaims' }, () => brain.expireStaleWriteClaims(expiry));
};

export const hasClaimableWrite: StoreMember<[hostId: string, excludeRoots: string[], opts?: { priority?: boolean | null; signal?: AbortSignal }], boolean> =
  (brain, hostId, excludeRoots, opts) =>
    storeCall({ member: 'hasClaimableWrite' }, () => brain.hasClaimableWrite({ hostId, excludeRoots, priority: opts?.priority ?? null }));

export const selectClaimableWrite: StoreMember<[spec: ClaimHeadSpec], WriteRequest | null> = async (brain, spec) =>
  requestRow<WriteRequest>(await storeCall({ member: 'selectClaimableWrite' }, () => brain.selectClaimableWrite({
    hostId: spec.hostId, excludeRoots: spec.excludeRoots, fifoRoots: spec.fifoRoots, laneRoots: spec.laneRoots, nonce: spec.nonce,
    syncSeen: spec.syncSeen, priority: spec.priority, leaseHolder: spec.leaseHolder })));

export const stampWorktreeHeartbeats: StoreMember<[hostId: string, opts?: { signal?: AbortSignal }], void> = async (brain, hostId, opts) => {
  opts?.signal?.throwIfAborted();
  await storeCall({ member: 'stampWorktreeHeartbeats' }, () => brain.stampWorktreeHeartbeats(hostId));
};

export const readWriteWatermarkRow = async function readWriteWatermarkRow(this: RustEngine, brain: StoreBrain, sourceId: string): Promise<WriteWatermarkRow> {
  // Source identity and journal aggregation must share the SQL member's single snapshot.
  if (!this._txScope) return transaction.call(this, brain,
    tx => tx.readWriteWatermarkRow(sourceId), { readOnly: true }) as Promise<WriteWatermarkRow>;
  const member = 'readWriteWatermarkRow';
  const source: SourceDetailRow | null = await storeCall({ member, sourceId }, () => brain.getSource(sourceId));
  const state: SourceStateRow | null = source ? await storeCall({ member, sourceId }, () => brain.readSourceState(sourceId)) : null;
  const journal = await storeCall({ member, sourceId }, () => brain.readRequestWatermark(sourceId, state?.incarnation ?? null)) as Pick<WriteWatermarkRow, 'pending_min' | 'pending_count' | 'pending_since' | 'newest_sequence'>;
  return withDates({ last_commit: source?.last_commit ?? null, last_sync_at: source?.last_sync_at ?? null, ...journal }, ['last_sync_at', 'pending_since']);
};

export const readSourceCheckoutRoot: StoreMember<[sourceId: string, hostId: string | null], SourceCheckoutRoot | null> = async (brain, sourceId, hostId) => {
  if (hostId !== null) refuseMember('readSourceCheckoutRoot', 'host-specific checkout bindings are not served');
  const state: SourceStateRow | null = await storeCall({ member: 'readSourceCheckoutRoot', sourceId }, () => brain.readSourceState(sourceId));
  return state ? { incarnation: state.incarnation, root: state.local_path } : null;
};

export const readUnembeddedPageSummary: StoreMember<[sourceId: string, column: string], UnembeddedPageSummary> = async (brain, sourceId, column) => {
  if (column !== 'embedding') refuseMember('readUnembeddedPageSummary', `column ${column}`);
  await requireTextColumn(brain, 'readUnembeddedPageSummary');
  const row: UnembeddedPageSummary = await storeCall({ member: 'readUnembeddedPageSummary', sourceId }, () => brain.readUnembeddedPageSummary(sourceId));
  return { ...row, oldest: row.oldest == null ? null : new Date(String(row.oldest)) };
};

import type { LaneHeadSpec, LaneHeadStamp, TransientCharge } from '../../engine-sql/persistence-claims.ts';
export const selectClaimableLaneHead = async function selectClaimableLaneHead(this: RustEngine, brain: StoreBrain, spec: LaneHeadSpec): Promise<WriteRequest | null> {
  if (!managedServed(this)) return heldRefusal(this);
  return requestRow<WriteRequest>(await storeCall({ member: 'selectClaimableLaneHead' }, () => brain.selectClaimableLaneHead({
    hostId: spec.hostId, worktreeId: spec.worktreeId, run: spec.run, seenSequence: spec.seenSequence, nonce: spec.nonce, priority: spec.priority })));
};

export const stampLaneHeadClaim = async function stampLaneHeadClaim(this: RustEngine, brain: StoreBrain, stamp: LaneHeadStamp): Promise<(WriteRequest & { seen_sequence: string }) | null> {
  if (!managedServed(this)) return heldRefusal(this);
  return requestRow<WriteRequest & { seen_sequence: string }>(await storeCall({ member: 'stampLaneHeadClaim' }, () => brain.stampLaneHeadClaim({
    id: stamp.id, token: stamp.token, leaseMs: stamp.leaseMs, phaseJson: stamp.phaseJson })));
};

export const reclaimReleasedWrite = async function reclaimReleasedWrite(this: RustEngine, brain: StoreBrain, stamp: LaneHeadStamp): Promise<WriteRequest | null> {
  if (!managedServed(this)) return heldRefusal(this);
  return requestRow<WriteRequest>(await storeCall({ member: 'reclaimReleasedWrite' }, () => brain.reclaimReleasedWrite({
    id: stamp.id, token: stamp.token, leaseMs: stamp.leaseMs, phaseJson: stamp.phaseJson })));
};

export const chargeTransientInterruption = async function chargeTransientInterruption(this: RustEngine, brain: StoreBrain, charge: TransientCharge): Promise<{ transient_interruptions: number } | null> {
  if (!managedServed(this)) return heldRefusal(this);
  return storeCall({ member: 'chargeTransientInterruption' }, () => brain.chargeTransientInterruption({ id: charge.id, token: charge.token, baseMs: charge.baseMs, maxMs: charge.maxMs })) as Promise<{ transient_interruptions: number } | null>;
};

export const readTopologyChangeDigest: StoreMember<[requestId: string, sourceId: string], string | null> = async (brain, requestId, sourceId) =>
  (await storeCall({ member: 'readTopologyChangeDigest' }, () => brain.readTopologyChangeDigest(requestId, sourceId))) as string | null;

export const insertTopologyChange: StoreMember<[row: TopologyChangeInsert], TopologyChange> = async (brain, row) =>
  topologyRow(await refusing('insertTopologyChange', () => brain.insertTopologyChange(row)))!;

export const insertWithdrawalEffects: StoreMember<[spec: WithdrawalEffectsSpec], void> = async (brain, spec) => {
  await storeCall({ member: 'insertWithdrawalEffects' }, () => brain.insertWithdrawalEffects({ requestId: spec.requestId, sourceId: spec.sourceId,
    data: withdrawalEffectsData(spec) }));
};

export const insertRemirrorEffects: StoreMember<[requestId: string, sourceId: string, data: Record<string, unknown>], void> = async (brain, requestId, sourceId, data) => {
  await storeCall({ member: 'insertRemirrorEffects', sourceId }, () => brain.insertRemirrorEffects({ requestId, sourceId, data }));
};

export const readRemirrorEffects: StoreMember<[requestId: string], RemirrorEffectState[]> = (brain, requestId) =>
  storeCall({ member: 'readRemirrorEffects' }, () => brain.readRemirrorEffects(requestId)) as Promise<RemirrorEffectState[]>;

/** The admitted request row with its counter charge. A worktree or a refresh id that names no row refuses with the foreign-key violation PGLite gives. */
export const insertWriteRequest: StoreMember<[row: WriteRequestInsert], WriteRequest> = async (brain, row) =>
  requestRow<WriteRequest>(await storeCall({ member: 'insertWriteRequest' }, () => brain.insertWriteRequest(row)))!;

/** A source's incarnation and archive flag, or null. FOR SHARE changes nothing in one store write. */
export const readSourceMembership: StoreMember<[sourceId: string, opts?: { lock?: boolean | 'update' }], SourceMembership | null> = (brain, sourceId) =>
  storeCall({ member: 'readSourceMembership' }, () => brain.readSourceMembership(sourceId));
/** Consumer registry is intentionally absent from the native store; these public members refuse through the member table. */
