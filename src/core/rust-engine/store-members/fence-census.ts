/**
 * The fence census members (src/core/engine-sql/fence-census.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_fence.rs, rust/docs/store/cli-reads-doctor-fence.md).
 *
 * Every member but the trend and budget ledger reads is served from the store: the sources and pages the census scans, and the census's own
 * `op_checkpoints` rows (the scan record and the candidate parts), which the store writes in its housekeeping key space.
 * The trend rows (`fence-trend`) are written by the sync and page-write paths through typed members (`upsertFenceTrendRunRecord`,
 * `insertOpCheckpointIfAbsent`; store-members/fence-repair-records.ts), and the trend read lists the op's parents and keeps the
 * first record of each whose source is asked and whose day is not before `fromDay` (ISO days compare as text). The census reads
 * sync holds through `readGitHoldRecords` (store-members/sync-hold-store.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listFenceCensusSources: Member<'listFenceCensusSources'> = (brain, sourceIds) =>
  storeCall({ member: 'listFenceCensusSources' }, () => brain.listFenceCensusSources({ sourceIds: sourceIds ? [...sourceIds] : null }));
