/**
 * The reads of a fact purge's plan, its dry run and `--match` (src/core/engine-sql/facts-purge.ts and
 * facts-purge-plan.ts), served from rust/crates/gbrain-store/src/facts/purge_plan.rs. Each member sends the arguments
 * of its BrainEngine member; the store call keeps its own name (the store method in parentheses below).
 *
 * Answered here, without a store call, because the store keeps no such rows:
 * - `listStagingPartEdges`: the raw upload parts (`page_body_staging_parts`) are not kept, so no part edge exists.
 * - `listDerivedRows` is facts-purge.ts's: the store keeps no derivation edges, so no row is derived.
 * - `setPurgeProbeTimeout`: a store read has no statement deadline to set.
 *
 * The inventory probes (`countPurgeProbe`, `listPurgeProbeItems`) send the probe's shape (purgeProbeShape). The store
 * answers the named probes (`links`, `timeline_entries`, `raw_data`) and the whole-table probes of every inventory
 * table it keeps (facts/purge_probe.rs `table_rows`, plus `wanted_links`); a table the store does not keep at all
 * holds no row (0, or no item). The swept stores a fact purge's receipt probes (the belief and generation ledgers, files, open
 * loops, page aliases, held writes, trust proposals, the effect queue and the segmented-body stores) stream their rows through
 * `for_each_table_row`, so a count stops at its bound. The store keeps no raw upload part, derivation sweep record or
 * retrieval event, feedback or weight record, so a probe of those finds nothing. The belief ledger's table probe is a plain
 * count of the store's own events; the receipt's ledger report reads the recorded values through lane 3's member instead
 * (`listBeliefEventsForPurgeProbe`, served by belief-purge.ts). A named `raw_data` probe names its rows by the `raw_data.id` the store keeps; it refuses
 * its item list only when a matching record was written before the store kept that id (its next putRawData adds one).
 *
 * A page purge receipt's store probes (engine-sql/purge-verify.ts) run through the same two members, as
 * `countPurgeStoreProbe` and `listPurgeStoreProbeItems` (facts/purge_store_probe.rs). The store answers `slug_key` for the
 * stores it keeps (pages, facts, take proposals, open loops, page and slug aliases, eval candidates, files, write-gate
 * holds, the mention gazetteer), `page_rows`, `fact_refs`, `trust_proposals`, `page_requests`, `page_segment_texts`, `segment_texts` and
 * `effect_payload`. It keeps no rows of `core_edit_notices`, the retrieval event, link, feedback and weight stores,
 * `context_volunteer_events` or `query_cache`, so a probe of one finds nothing without a store
 * call. The fact purge receipt's `fingerprint` probe (the fact, take and take proposal stores) and `claim_text` probe (pages,
 * chunks, versions and journal requests; facts/purge_claim_probe.rs) run there too. A `claim_text` probe of `core_edit_notices`
 * finds nothing without a store call, as a `slug_key` probe of it does.
 */
import type { BrainEngine } from '../../engine.ts';
import { escapeFenceCell } from '../../fence-shared.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** (store `hasLivePageSlug`) */
export const purgeSubjectPageLive: Member<'purgeSubjectPageLive'> = (brain, sourceId, slug) =>
  storeCall({ member: 'purgeSubjectPageLive' }, () => brain.hasLivePageSlug({ sourceId, slug }));

/** (store `readPurgeTakePages`) */
export const listPurgePagesById: Member<'listPurgePagesById'> = (brain, sourceId, pageIds) =>
  storeCall({ member: 'listPurgePagesById' }, () => brain.readPurgeTakePages({ sourceId, pageIds: [...pageIds] }));

/** The store gets the same three needles the SQL binds: lowered, exact and the lowered fence cell. */
export const listStagingsHoldingClaim: Member<'listStagingsHoldingClaim'> = (brain, sourceId, claim) =>
  storeCall({ member: 'listStagingsHoldingClaim' }, () => brain.listStagingsHoldingClaim({
    sourceId, claimLower: claim.toLowerCase(), claim, cellLower: escapeFenceCell(claim).toLowerCase() }));

/** The store keeps no raw staging parts, so there is no part edge to read. */
export const listStagingPartEdges: Member<'listStagingPartEdges'> = async () => [];

/** (store `matchPurgeCandidates`) */
export const listPurgeMatchCandidates: Member<'listPurgeMatchCandidates'> = (brain, sourceId, text) =>
  storeCall({ member: 'listPurgeMatchCandidates' }, () => brain.matchPurgeCandidates({ sourceId, text }));

export const listRequestsCarryingClaim: Member<'listRequestsCarryingClaim'> = (brain, q) =>
  storeCall({ member: 'listRequestsCarryingClaim' }, () => brain.listRequestsCarryingClaim({
    sourceId: q.sourceId, claimLower: q.claimLower, claimJson: q.claimJson, reason: q.reason, limit: q.limit }));

/**
 * The claims' derivation forms: each claim normalized as the fact fingerprint does, then folded (a final sigma to sigma, a dotted
 * i to i), distinct, in byte order, none empty (store `listDerivationClaimForms`). No claim makes no store call.
 */
export const listDerivationClaimForms: Member<'listDerivationClaimForms'> = async (brain, claims) => {
  const list = [...new Set(claims.filter(Boolean))];
  if (!list.length) return [];
  return await storeCall({ member: 'listDerivationClaimForms' }, () => brain.listDerivationClaimForms({ claims: list })) as string[];
};
