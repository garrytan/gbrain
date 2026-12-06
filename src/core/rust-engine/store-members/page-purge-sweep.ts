/**
 * The deletes and reads of a page purge's sweep, its segment storage and its slug stores (BrainEngine deletePurgedPageTrustProposals, deletePurgedPageHolds,
 * deletePurgedPageGateReceipts, deletePurgedPageFacts, deletePurgedPageFiles, listPageTimelineReceipts, listPageSegmentShas,
 * countPageManifestRows, deletePageStagings, deletePageSegmentTexts, sweepPageTextsForClaims, listPageChangeReasons,
 * listRequestsRecordingReasons, deletePurgedSlugStoreRows, deletePurgedSlugHolds and listPageSecretOccurrences; SQL in engine-sql/page-purge-sweep.ts,
 * facts-purge.ts and purge-slug-stores.ts), served from the store's decide, trust, write-gate, fact, file, journal, version,
 * page-body, take-proposal, loop and alias records (gbrain-store `eval_capture/decide_proposals/purge.rs`,
 * `trust/proposals/purge.rs`, `trust/write_gate/purge.rs`, `facts/page_purge_sweep.rs`, `facts/page_purge_journal.rs`,
 * `raw_files/purge.rs`, `page_body/purge_sweep.rs`; rust/docs/store/facts.md).
 *
 * Each member sends the arguments of its BrainEngine member; the store call keeps its own name (snake case in the store). The
 * members whose SQL has no order (`RETURNING`, `UNION`) answer sorted by the same comparator as the SQL engines' functions
 * (`byText`, `byId`). The deletes take no row lock: the store admits one write transaction at a time, so the transaction a
 * purge opens already serializes its writers.
 *
 * Answered here, without a store call:
 * - `listPageSecretOccurrences`: the Rust store reads the occurrences of the purged pages itself, in `deletePurgedSlugStoreRows`.
 * `deletePurgedSlugStoreRows` answers `core_edit_notices: 0` (the store keeps no core edit notices). The store keeps a secret store and
 * scrubs it in the same write (its occurrences and sealed originals, counted in `removed` when any went), so it answers `secretStore: false`
 * and the purge runs no SQL scrub on top (persistence/purge-slug-stores.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
