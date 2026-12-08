/**
 * Doctor reads, second set (src/core/engine-sql/doctor-derived.ts), on the Rust engine. Two kinds of member:
 *  - served from the store's records (rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs,
 *    doctor_derived_health.rs, doctor_derived_ledgers.rs and doctor_derived_cover.rs; the budget holds from
 *    embeddings.rs; the generation ledger reads from generations/doctor_reads.rs and generations/activations.rs; the
 *    7-day extract rollup from extract_bookkeeping.rs, whose day rows the extract rollup writer adds to;
 *    rust/docs/store/cli-reads-doctor-derived.md);
 *  - answered empty with no store call: `listRecordedTombstones`, whose consumer expires each tombstone as a belief
 *    `page.expired` event and the store keeps no writer for that event (see the member).
 * Every member of `DOCTOR_DERIVED_MEMBERS` is one of the two; none is left to refuse with `engine_capability_missing`.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

// ---- served from the store's records (rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs) ----------------------

export const countSafeIndexPending: Member<'countSafeIndexPending'> = async (brain, sourceIds) =>
  storeCall({ member: 'countSafeIndexPending' }, () => brain.countSafeIndexPending(sourceIds ?? null));
export const countCredentialProjectionPending: Member<'countCredentialProjectionPending'> = async (brain, sourceIds) =>
  storeCall({ member: 'countCredentialProjectionPending' }, () => brain.countCredentialProjectionPending(sourceIds ?? null));
export const countDerivedVisibility: Member<'countDerivedVisibility'> = async (brain, sourceIds) =>
  storeCall({ member: 'countDerivedVisibility' }, () => brain.countDerivedVisibility(sourceIds));

/**
 * Expired tombstones of a source the belief ledger records. Answered empty on purpose: the store holds the belief
 * events and the tombstones, but its only delete is the typed purge, which appends no `page.expired` event, and the
 * consumer (persistence/purge-deleted.ts `expireRecordedTombstones`) removes each listed tombstone through raw SQL
 * inside a belief batch the Rust engine does not run. Listing them would send `purge-deleted` down that path.
 */
export const listRecordedTombstones: Member<'listRecordedTombstones'> = async () => [];
// ---- the 7-day extract rollup, from the store's day rows (extract_bookkeeping.rs list_extract_rollup_days) -----------

/** A stored `extract_rollup_7d` day row as the store returns it. */
interface RollupDayRow {
  kind: string; source_id: string; day: string; cost_usd: number; halt_count: number; eval_fail_count: number; eval_pass_count: number;
  round_completed_count: number; expected_limit_count: number; rollup_write_failures: number; halt_reasons: Record<string, unknown>;
  updated_at_us: number;
}
