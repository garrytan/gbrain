/**
 * The retention purge's bookkeeping statements as typed members (persistence/derived-origin-hold.ts readOwedPurges,
 * pruneOwedPurges and pruneDerivedOriginParks; persistence/purge-parks.ts prunePurgeParks, recordPurgeFailure and
 * notePurgeSourceWriter; persistence/purge-deleted.ts selectPurgeCandidates, readRederiveHeldConcepts and purgeExpired).
 * Each text is the one its caller sends through `executeRaw`, and the Rust store serves the same members
 * (src/core/rust-engine/store-members/retention-purge.ts).
 *
 * The records are `op_checkpoints` rows: the derived-origin park (op `derived-origin-park`) and owed-purge record
 * (op `owed-page-purge`) keyed by page id, and the managed purge's failure park (op `purge-deleted-park`) keyed by
 * `[source, slug, deleted_us]`. Every function runs on the engine (or transaction) it is given, so inside a purge
 * transaction the write is part of it.
 */
import type { BrainEngine } from '../engine.ts';
import { identityDowngradePurgeHold } from './identity-downgrade-purge-hold.ts';
import { atomRetirementPurgeHold } from '../persistence/atom-retirement-hold.ts';
import { derivedRetirementPurgeHold } from '../persistence/derived-retirement-hold.ts';
import { sourceDeletePurgeHold } from '../persistence/source-delete-tombstones.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** One owed-purge record as stored (`completed_keys -> 0`): the source, the page id, its tombstone and the owner's request. */
export interface OwedPurgeRecord { source_id: string; page_id: number | string; deleted_us: string; request_id: string }

/** One parked origin a manual purge's preview counts as released. */
export interface ReleasedPurgeOrigin { slug: string; source_id: string; deleted_at: Date | string }

/** The new fields a failure record takes (purge-parks.ts recordPurgeFailure). */
export interface PurgeFailureRow { op: string; key: string; first: string; code: string | null; reason: string; failedAt: string; version: string }

const DELETED_US = (alias: string) => `floor(extract(epoch FROM ${alias}.deleted_at)*1000000)::bigint::text`;
const OWED_TOMBSTONE = `EXISTS (SELECT 1 FROM pages p WHERE p.id::text = o.fingerprint AND p.deleted_at IS NOT NULL AND ${DELETED_US('p')} = o.completed_keys->0->>'deleted_us')`;
/** The park's page is still a tombstone (derived-origin-hold.ts `TOMBSTONE`). */
const TOMBSTONE = 'EXISTS (SELECT 1 FROM pages p WHERE p.id::text = o.fingerprint AND p.deleted_at IS NOT NULL)';
/** The failure record's tombstone still exists as recorded (purge-parks.ts `LIVE_TOMBSTONE`). */
const LIVE_TOMBSTONE = `EXISTS (SELECT 1 FROM pages p WHERE p.source_id=o.completed_keys->0->>'source_id' AND p.slug=o.completed_keys->0->>'slug'
  AND p.deleted_at IS NOT NULL AND floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text=o.completed_keys->0->>'deleted_us')`;

/** derived-origin-hold.ts readOwedPurges; `$1` the owed-purge op. */
export const OWED_PURGES_SQL = `SELECT o.completed_keys->0 AS owed FROM op_checkpoints o WHERE o.op=$1 AND ${OWED_TOMBSTONE}
    ORDER BY o.fingerprint COLLATE "C"`;
/** derived-origin-hold.ts pruneOwedPurges; `$1` the owed-purge op. */
export const PRUNE_OWED_PURGES_SQL = `DELETE FROM op_checkpoints o WHERE o.op=$1 AND NOT ${OWED_TOMBSTONE}`;
/** derived-origin-hold.ts pruneDerivedOriginParks; `$1` the park op. */
export const PRUNE_ORIGIN_PARKS_SQL = `DELETE FROM op_checkpoints o WHERE o.op=$1 AND NOT ${TOMBSTONE}`;
/** purge-parks.ts prunePurgeParks; `$1` the purge park op. */
export const PRUNE_PURGE_PARKS_SQL = `DELETE FROM op_checkpoints o WHERE o.op=$1 AND NOT ${LIVE_TOMBSTONE}`;
/** purge-parks.ts recordPurgeFailure; `$1` op, `$2` key, `$3` the first record as `[park]` text, `$4..$7` the new fields. */
export const RECORD_PURGE_FAILURE_SQL = `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT (op,fingerprint) DO UPDATE SET updated_at=now(), completed_keys=jsonb_build_array((op_checkpoints.completed_keys->0)
      || jsonb_build_object('failures', COALESCE((op_checkpoints.completed_keys->0->>'failures')::int, 0) + 1, 'code', $4::text, 'reason', $5::text, 'failed_at', $6::text, 'version', $7::text))`;
/** purge-parks.ts notePurgeSourceWriter (writer not active); `$1` op, `$2` source id. */
export const MARK_PURGE_PARKS_INACTIVE_SQL = `UPDATE op_checkpoints SET completed_keys=jsonb_build_array((completed_keys->0) || '{"inactive_seen":true}'::jsonb)
      WHERE op=$1 AND completed_keys->0->>'source_id'=$2 AND completed_keys->0->>'inactive_seen' IS NULL`;

/** purge-deleted.ts selectPurgeCandidates (no managed persistence): the parked origins the run frees; `$1` release, `$2` exclude ids, `$3` hours. */
export function releasedPurgeOriginsSql(): string {
  return `SELECT p.slug, p.source_id, p.deleted_at FROM pages p
      WHERE p.id = ANY($1::int[]) AND p.id <> ALL($2::int[]) AND p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($3 || ' hours')::interval
        AND ${identityDowngradePurgeHold('p')} AND ${atomRetirementPurgeHold('p')} AND ${derivedRetirementPurgeHold('p')} AND ${sourceDeletePurgeHold('p')}`;
}

/** purge-deleted.ts readRederiveHeldConcepts: the concept tombstones a purge input hid, whose re-derive mark is at their delete. */
export const REDERIVE_HELD_CONCEPTS_SQL = `SELECT p.id FROM pages p WHERE p.deleted_at IS NOT NULL AND p.type = 'concept'
    AND EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text AND n.marked_at = p.deleted_at)`;
/** purge-deleted.ts purgeExpired (the in-purge recheck's read); `$1` hours. */
export const EXPIRED_PAGE_IDS_SQL = `SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1 || ' hours')::interval`;

/** Every owed-purge record of `op` whose tombstone still exists as recorded, by fingerprint. */
export async function listOwedPurgeRecords(exec: Raw, op: string): Promise<Array<{ owed: OwedPurgeRecord | string }>> {
  return exec.executeRaw<{ owed: OwedPurgeRecord | string }>(OWED_PURGES_SQL, [op]);
}

/** Drops the owed-purge records of `op` whose tombstone was removed, restored or deleted again. */
export async function pruneOwedPurgeRecords(exec: Raw, op: string): Promise<void> {
  await exec.executeRaw(PRUNE_OWED_PURGES_SQL, [op]);
}

/** Drops the parks of `op` whose page was restored or purged. */
export async function pruneOriginParkRecords(exec: Raw, op: string): Promise<void> {
  await exec.executeRaw(PRUNE_ORIGIN_PARKS_SQL, [op]);
}

/** Drops the failure records of `op` whose tombstone was purged, restored or deleted again. */
export async function prunePurgeParkRecords(exec: Raw, op: string): Promise<void> {
  await exec.executeRaw(PRUNE_PURGE_PARKS_SQL, [op]);
}

/** Records one more failure of a tombstone (the first stores `first`, the `[park]` text; a repeat bumps `failures`). */
export async function recordPurgeFailureRecord(exec: Raw, row: PurgeFailureRow): Promise<void> {
  await exec.executeRaw(RECORD_PURGE_FAILURE_SQL, [row.op, row.key, row.first, row.code, row.reason, row.failedAt, row.version]);
}

/** Marks the failure records of `sourceId` seen while its writer was not active (`inactive_seen`), once each. */
export async function markPurgeParksInactive(exec: Raw, op: string, sourceId: string): Promise<void> {
  await exec.executeRaw(MARK_PURGE_PARKS_INACTIVE_SQL, [op, sourceId]);
}

/** The parked origins among `release` (none of `excludeIds`) expired past `hours`, under the purge's other holds. */
export async function listReleasedPurgeOrigins(exec: Raw, release: readonly number[], excludeIds: readonly number[], hours: string): Promise<ReleasedPurgeOrigin[]> {
  return exec.executeRaw<ReleasedPurgeOrigin>(releasedPurgeOriginsSql(), [[...release], [...excludeIds], hours]);
}

/** The concept tombstones a purge input hid whose re-derive mark is still open at their delete (#9653), by no order. */
export async function listRederiveHeldConceptIds(exec: Raw): Promise<number[]> {
  return (await exec.executeRaw<{ id: number | string }>(REDERIVE_HELD_CONCEPTS_SQL)).map(row => Number(row.id));
}

/** The ids of every tombstone expired past `hours`, in no order. */
export async function listExpiredPageIds(exec: Raw, hours: string): Promise<number[]> {
  return (await exec.executeRaw<{ id: number | string }>(EXPIRED_PAGE_IDS_SQL, [hours])).map(row => Number(row.id));
}
