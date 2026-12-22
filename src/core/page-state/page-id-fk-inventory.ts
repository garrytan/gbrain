/**
 * Complete classification of every `FOREIGN KEY ... REFERENCES public.pages(id)`
 * column in the schema, driving `movePageIdReferences` and pinned by schema
 * drift-guard tests on both PGLite and PostgreSQL.
 *
 * Adding a migration with a new `REFERENCES pages(id)` column fails the drift
 * guard until the column is explicitly classified here as:
 *   - `repoint`: durable rows relocated from the retired page id to the survivor
 *     (deduplicating on unique keys where needed),
 *   - `merge`: monotonic/additive per-page state merged into the survivor (higher
 *     label guard tier, summed spend/budget, stricter budget state, higher clock),
 *   - `stay_with_retired`: body-revision-bound derived/staging/cache rows or
 *     immutable-trigger rows that intentionally remain on the retired row.
 */

export type PageIdFkDisposition = 'repoint' | 'merge' | 'stay_with_retired';

export interface PageIdFkEntry {
  readonly table: string;
  readonly column: string;
  readonly disposition: PageIdFkDisposition;
  readonly rationale: string;
}

export const PAGE_ID_FK_INVENTORY: readonly PageIdFkEntry[] = Object.freeze([
  // --- Relocated graph, link, timeline, version, redaction, and attachment FKs ---
  { table: 'links', column: 'from_page_id', disposition: 'repoint', rationale: 'Outbound graph edges follow the surviving page with composite-key dedup.' },
  { table: 'links', column: 'to_page_id', disposition: 'repoint', rationale: 'Inbound graph edges follow the surviving page with composite-key dedup.' },
  { table: 'links', column: 'origin_page_id', disposition: 'repoint', rationale: 'Provenance origin of derived/stated edges follows the surviving page.' },
  { table: 'link_relationships', column: 'from_page_id', disposition: 'repoint', rationale: 'Materialized temporal relationship state follows the surviving source endpoint.' },
  { table: 'link_relationships', column: 'to_page_id', disposition: 'repoint', rationale: 'Materialized temporal relationship state follows the surviving target endpoint.' },
  { table: 'link_transitions', column: 'from_page_id', disposition: 'repoint', rationale: 'Dated edge transitions follow the surviving source endpoint with identity dedup.' },
  { table: 'link_transitions', column: 'to_page_id', disposition: 'repoint', rationale: 'Dated edge transitions follow the surviving target endpoint with identity dedup.' },
  { table: 'link_transitions', column: 'origin_page_id', disposition: 'repoint', rationale: 'Dated edge transitions keep their origin page across fallback renames.' },
  { table: 'link_edge_proposals', column: 'from_page_id', disposition: 'repoint', rationale: 'Edge contradiction proposals follow the surviving source page.' },
  { table: 'link_edge_proposals', column: 'a_to_page_id', disposition: 'repoint', rationale: 'Edge contradiction proposals follow the surviving first candidate endpoint.' },
  { table: 'link_edge_proposals', column: 'b_to_page_id', disposition: 'repoint', rationale: 'Edge contradiction proposals follow the surviving second candidate endpoint.' },
  { table: 'link_edge_proposals', column: 'ending_to_page_id', disposition: 'repoint', rationale: 'Nullable ending target on edge contradiction proposals follows the survivor.' },
  { table: 'wanted_links', column: 'origin_page_id', disposition: 'repoint', rationale: 'Unresolved authored link references follow their originating page.' },
  { table: 'timeline_entries', column: 'page_id', disposition: 'repoint', rationale: 'Timeline rows follow the surviving page under withTrustKeep.' },
  { table: 'timeline_entries', column: 'event_page_id', disposition: 'repoint', rationale: 'Event-page timeline links follow the surviving page under withTrustKeep.' },
  { table: 'page_versions', column: 'page_id', disposition: 'repoint', rationale: 'Historical page versions stay attached to the surviving page.' },
  { table: 'secret_store_occurrence', column: 'page_id', disposition: 'repoint', rationale: 'Redacted secret occurrences follow the survivor so purge cascade finds them.' },
  { table: 'files', column: 'page_id', disposition: 'repoint', rationale: 'File attachments follow the surviving page id and slug.' },
  { table: 'tags', column: 'page_id', disposition: 'repoint', rationale: 'Page tags follow the survivor, preserving user-added tag_source on collision.' },
  { table: 'takes', column: 'page_id', disposition: 'repoint', rationale: 'Takes follow the survivor under withTrustKeep while dropping purged claims and keeping child synthesis_evidence and drift_decisions intact.' },
  { table: 'synthesis_evidence', column: 'synthesis_page_id', disposition: 'repoint', rationale: 'Synthesis citation links follow the surviving synthesis page (paired with take_page_id relocation).' },
  { table: 'raw_data', column: 'page_id', disposition: 'repoint', rationale: 'Attached structured raw_data records follow the survivor with per-source dedup.' },
  { table: 'entity_identities', column: 'page_id', disposition: 'repoint', rationale: 'Cross-source entity identity bindings follow the survivor while preserving canonical status.' },
  { table: 'guest_promotions', column: 'guest_page_id', disposition: 'repoint', rationale: 'Guest-to-target promotion lineage follows the surviving guest page.' },
  { table: 'chronicle_page_state', column: 'page_id', disposition: 'repoint', rationale: 'Chronicle extraction ledger and campaign cost rows follow the survivor with updated slug.' },
  { table: 'extract_atoms_page_state', column: 'page_id', disposition: 'repoint', rationale: 'Atom extraction failure counts and poison-page tombstones follow the survivor.' },

  // --- Merged monotonic/additive per-page invariants ---
  { table: 'page_label_guards', column: 'page_id', disposition: 'merge', rationale: 'Owner privacy-label guard tier merges monotonically (highest trust rank wins) so renames cannot weaken label protection.' },
  { table: 'page_derivation_spend', column: 'page_id', disposition: 'merge', rationale: 'Per-page derivation spend sums onto the survivor per family so renames cannot reset spend caps.' },
  { table: 'page_embedding_budget', column: 'page_id', disposition: 'merge', rationale: 'Per-page embedding budget sums spend/calls and preserves strictest state (capped > held > open) and tightest cap.' },
  { table: 'conversation_publication_clock', column: 'page_id', disposition: 'merge', rationale: 'Conversation extraction publication clock carries GREATEST(seq) so the counter never regresses.' },

  // --- Explicitly retained with the retired page row ---
  { table: 'guest_marks', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Immutable by guest_marks_immutable trigger; guest sources are database-only and marks leave only with their page.' },
  { table: 'content_chunks', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Derived text/vector chunks are bound to the retired row body_generation and text_projection_revision; the survivor owns its own chunks.' },
  { table: 'page_body_manifest', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Segmented body chunk manifest is bound to the retired row body_storage and body_generation.' },
  { table: 'page_body_stagings', column: 'page_id', disposition: 'stay_with_retired', rationale: 'In-flight segmented-write staging buffers belong strictly to the specific page row they stage.' },
  { table: 'page_segment_derivations', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Per-segment derivation watermarks reference occurrence_ids on the retired row manifest.' },
  { table: 'page_view_digests', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Derived byte/line digest cache keyed to the retired row revision; recomputed on demand for the survivor.' },
  { table: 'page_extraction_state', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Byte/SHA extraction watermark describes the retired row body; copying it onto the survivor could skip extracting newer survivor content.' },
  { table: 'page_facts_reconcile', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Fact reconcile watermark tracks reconciled_revision against the retired row knowledge_revision.' },
  { table: 'page_mention_state', column: 'page_id', disposition: 'stay_with_retired', rationale: 'Mention index watermark tracks mention_revision against the retired row knowledge_revision.' },
]);

export const PAGE_ID_FK_BY_KEY: ReadonlyMap<string, PageIdFkEntry> = new Map(
  PAGE_ID_FK_INVENTORY.map(entry => [`${entry.table}.${entry.column}`, entry]),
);
