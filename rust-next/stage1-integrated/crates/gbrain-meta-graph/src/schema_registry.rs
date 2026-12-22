#![forbid(unsafe_code)]

use gbrain_contract::{
    CascadePolicy, DependentFamily, PageDependentTableDescriptor, PageId, SystemTableDescriptor,
    TableClass, define_page_dependent_table, define_system_table,
};

// Durable / Primary page-dependent tables (17 PG16 FK tables across 26 FKs + facts = 18 families).
define_page_dependent_table!(
    FACTS_TABLE,
    name = "facts",
    key = PageId,
    val = u64,
    family = DependentFamily::Facts,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &[],
);
define_page_dependent_table!(
    TIMELINE_ENTRIES_TABLE,
    name = "timeline_entries",
    key = PageId,
    val = u64,
    family = DependentFamily::TimelineEntries,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id", "event_page_id"],
);
define_page_dependent_table!(
    TAGS_TABLE,
    name = "tags",
    key = PageId,
    val = u32,
    family = DependentFamily::Tags,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    TAKES_TABLE,
    name = "takes",
    key = PageId,
    val = u64,
    family = DependentFamily::Takes,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    RAW_DATA_TABLE,
    name = "raw_data",
    key = PageId,
    val = u64,
    family = DependentFamily::RawData,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    LINKS_TABLE,
    name = "links",
    key = PageId,
    val = u64,
    family = DependentFamily::Links,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["from_page_id", "to_page_id", "origin_page_id"],
);
define_page_dependent_table!(
    WANTED_LINKS_TABLE,
    name = "wanted_links",
    key = PageId,
    val = u64,
    family = DependentFamily::WantedLinks,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["origin_page_id"],
);
define_page_dependent_table!(
    LINK_RELATIONSHIPS_TABLE,
    name = "link_relationships",
    key = PageId,
    val = u64,
    family = DependentFamily::LinkRelationships,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["from_page_id", "to_page_id"],
);
define_page_dependent_table!(
    LINK_TRANSITIONS_TABLE,
    name = "link_transitions",
    key = PageId,
    val = u64,
    family = DependentFamily::LinkTransitions,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["from_page_id", "to_page_id", "origin_page_id"],
);
define_page_dependent_table!(
    LINK_EDGE_PROPOSALS_TABLE,
    name = "link_edge_proposals",
    key = PageId,
    val = u64,
    family = DependentFamily::LinkEdgeProposals,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["from_page_id", "a_to_page_id", "b_to_page_id", "ending_to_page_id"],
);
define_page_dependent_table!(
    PAGE_VERSIONS_TABLE,
    name = "page_versions",
    key = PageId,
    val = u64,
    family = DependentFamily::PageVersions,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    FILES_TABLE,
    name = "files",
    key = PageId,
    val = u64,
    family = DependentFamily::Files,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    ENTITY_IDENTITIES_TABLE,
    name = "entity_identities",
    key = PageId,
    val = u64,
    family = DependentFamily::EntityIdentities,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    GUEST_MARKS_TABLE,
    name = "guest_marks",
    key = PageId,
    val = u64,
    family = DependentFamily::GuestMarks,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    GUEST_PROMOTIONS_TABLE,
    name = "guest_promotions",
    key = PageId,
    val = u64,
    family = DependentFamily::GuestPromotions,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["guest_page_id"],
);
define_page_dependent_table!(
    PAGE_LABEL_GUARDS_TABLE,
    name = "page_label_guards",
    key = PageId,
    val = u64,
    family = DependentFamily::PageLabelGuards,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::BlockMergeIfPresent,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    SECRET_STORE_OCCURRENCE_TABLE,
    name = "secret_store_occurrence",
    key = PageId,
    val = u64,
    family = DependentFamily::SecretStoreOccurrence,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    SYNTHESIS_EVIDENCE_TABLE,
    name = "synthesis_evidence",
    key = PageId,
    val = u64,
    family = DependentFamily::SynthesisEvidence,
    class = TableClass::DurablePrimary,
    policy = CascadePolicy::TransferOnMerge,
    fk_columns = &["synthesis_page_id"],
);

// Derived / Cache page-dependent tables (13 PG16 FK tables across 13 FKs, all rebuildable).
define_page_dependent_table!(
    CONTENT_CHUNKS_TABLE,
    name = "content_chunks",
    key = PageId,
    val = u64,
    family = DependentFamily::ContentChunks,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    CHRONICLE_PAGE_STATE_TABLE,
    name = "chronicle_page_state",
    key = PageId,
    val = u64,
    family = DependentFamily::ChroniclePageState,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    CONVERSATION_PUBLICATION_CLOCK_TABLE,
    name = "conversation_publication_clock",
    key = PageId,
    val = u64,
    family = DependentFamily::ConversationPublicationClock,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    EXTRACT_ATOMS_PAGE_STATE_TABLE,
    name = "extract_atoms_page_state",
    key = PageId,
    val = u64,
    family = DependentFamily::ExtractAtomsPageState,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_BODY_MANIFEST_TABLE,
    name = "page_body_manifest",
    key = PageId,
    val = u64,
    family = DependentFamily::PageBodyManifest,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_BODY_STAGINGS_TABLE,
    name = "page_body_stagings",
    key = PageId,
    val = u64,
    family = DependentFamily::PageBodyStagings,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_DERIVATION_SPEND_TABLE,
    name = "page_derivation_spend",
    key = PageId,
    val = u64,
    family = DependentFamily::PageDerivationSpend,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_EMBEDDING_BUDGET_TABLE,
    name = "page_embedding_budget",
    key = PageId,
    val = u64,
    family = DependentFamily::PageEmbeddingBudget,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_EXTRACTION_STATE_TABLE,
    name = "page_extraction_state",
    key = PageId,
    val = u64,
    family = DependentFamily::PageExtractionState,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_FACTS_RECONCILE_TABLE,
    name = "page_facts_reconcile",
    key = PageId,
    val = u64,
    family = DependentFamily::PageFactsReconcile,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_MENTION_STATE_TABLE,
    name = "page_mention_state",
    key = PageId,
    val = u64,
    family = DependentFamily::PageMentionState,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_SEGMENT_DERIVATIONS_TABLE,
    name = "page_segment_derivations",
    key = PageId,
    val = u64,
    family = DependentFamily::PageSegmentDerivations,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);
define_page_dependent_table!(
    PAGE_VIEW_DIGESTS_TABLE,
    name = "page_view_digests",
    key = PageId,
    val = u64,
    family = DependentFamily::PageViewDigests,
    class = TableClass::DerivedCache,
    policy = CascadePolicy::RebuildableIndex,
    fk_columns = &["page_id"],
);

// Non-page-keyed system tables.
define_system_table!(
    PAGES_SYSTEM_TABLE,
    name = "pages",
    key = String,
    val = u64,
    exempt_reason = "primary page authority table (target of page foreign keys)",
);
define_system_table!(
    SOURCES_SYSTEM_TABLE,
    name = "sources",
    key = String,
    val = u64,
    exempt_reason = "logical source registry keyed by source_id",
);
define_system_table!(
    ACL_POLICIES_SYSTEM_TABLE,
    name = "acl_policies",
    key = u32,
    val = u64,
    exempt_reason = "Policy-5 ACL policy definitions keyed by acl_ref",
);
define_system_table!(
    WAL_SEGMENTS_SYSTEM_TABLE,
    name = "wal_segments",
    key = u64,
    val = u64,
    exempt_reason = "durable WAL segment metadata keyed by segment_id",
);

/// Complete static registry of all page-dependent families covering every FK to `pages(id)`
/// (30 FK-bearing tables across 39 FK columns) plus `facts`.
pub const PAGE_DEPENDENT_TABLES: &[PageDependentTableDescriptor] = &[
    FACTS_TABLE,
    TIMELINE_ENTRIES_TABLE,
    TAGS_TABLE,
    TAKES_TABLE,
    RAW_DATA_TABLE,
    LINKS_TABLE,
    WANTED_LINKS_TABLE,
    LINK_RELATIONSHIPS_TABLE,
    LINK_TRANSITIONS_TABLE,
    LINK_EDGE_PROPOSALS_TABLE,
    PAGE_VERSIONS_TABLE,
    FILES_TABLE,
    ENTITY_IDENTITIES_TABLE,
    GUEST_MARKS_TABLE,
    GUEST_PROMOTIONS_TABLE,
    PAGE_LABEL_GUARDS_TABLE,
    SECRET_STORE_OCCURRENCE_TABLE,
    SYNTHESIS_EVIDENCE_TABLE,
    CONTENT_CHUNKS_TABLE,
    CHRONICLE_PAGE_STATE_TABLE,
    CONVERSATION_PUBLICATION_CLOCK_TABLE,
    EXTRACT_ATOMS_PAGE_STATE_TABLE,
    PAGE_BODY_MANIFEST_TABLE,
    PAGE_BODY_STAGINGS_TABLE,
    PAGE_DERIVATION_SPEND_TABLE,
    PAGE_EMBEDDING_BUDGET_TABLE,
    PAGE_EXTRACTION_STATE_TABLE,
    PAGE_FACTS_RECONCILE_TABLE,
    PAGE_MENTION_STATE_TABLE,
    PAGE_SEGMENT_DERIVATIONS_TABLE,
    PAGE_VIEW_DIGESTS_TABLE,
];

/// Non-page-keyed system tables registered via `define_system_table!`.
pub const SYSTEM_TABLES: &[SystemTableDescriptor] = &[
    PAGES_SYSTEM_TABLE,
    SOURCES_SYSTEM_TABLE,
    ACL_POLICIES_SYSTEM_TABLE,
    WAL_SEGMENTS_SYSTEM_TABLE,
];

/// Exhaustive compile-time-checked lookup from `DependentFamily` to its registered descriptor.
/// Adding any new variant to `DependentFamily` without registering it here fails compilation.
pub const fn descriptor_for_family(family: DependentFamily) -> &'static PageDependentTableDescriptor {
    match family {
        DependentFamily::Facts => &FACTS_TABLE,
        DependentFamily::TimelineEntries => &TIMELINE_ENTRIES_TABLE,
        DependentFamily::Tags => &TAGS_TABLE,
        DependentFamily::Takes => &TAKES_TABLE,
        DependentFamily::RawData => &RAW_DATA_TABLE,
        DependentFamily::Links => &LINKS_TABLE,
        DependentFamily::WantedLinks => &WANTED_LINKS_TABLE,
        DependentFamily::LinkRelationships => &LINK_RELATIONSHIPS_TABLE,
        DependentFamily::LinkTransitions => &LINK_TRANSITIONS_TABLE,
        DependentFamily::LinkEdgeProposals => &LINK_EDGE_PROPOSALS_TABLE,
        DependentFamily::PageVersions => &PAGE_VERSIONS_TABLE,
        DependentFamily::Files => &FILES_TABLE,
        DependentFamily::EntityIdentities => &ENTITY_IDENTITIES_TABLE,
        DependentFamily::GuestMarks => &GUEST_MARKS_TABLE,
        DependentFamily::GuestPromotions => &GUEST_PROMOTIONS_TABLE,
        DependentFamily::PageLabelGuards => &PAGE_LABEL_GUARDS_TABLE,
        DependentFamily::SecretStoreOccurrence => &SECRET_STORE_OCCURRENCE_TABLE,
        DependentFamily::SynthesisEvidence => &SYNTHESIS_EVIDENCE_TABLE,
        DependentFamily::ContentChunks => &CONTENT_CHUNKS_TABLE,
        DependentFamily::ChroniclePageState => &CHRONICLE_PAGE_STATE_TABLE,
        DependentFamily::ConversationPublicationClock => &CONVERSATION_PUBLICATION_CLOCK_TABLE,
        DependentFamily::ExtractAtomsPageState => &EXTRACT_ATOMS_PAGE_STATE_TABLE,
        DependentFamily::PageBodyManifest => &PAGE_BODY_MANIFEST_TABLE,
        DependentFamily::PageBodyStagings => &PAGE_BODY_STAGINGS_TABLE,
        DependentFamily::PageDerivationSpend => &PAGE_DERIVATION_SPEND_TABLE,
        DependentFamily::PageEmbeddingBudget => &PAGE_EMBEDDING_BUDGET_TABLE,
        DependentFamily::PageExtractionState => &PAGE_EXTRACTION_STATE_TABLE,
        DependentFamily::PageFactsReconcile => &PAGE_FACTS_RECONCILE_TABLE,
        DependentFamily::PageMentionState => &PAGE_MENTION_STATE_TABLE,
        DependentFamily::PageSegmentDerivations => &PAGE_SEGMENT_DERIVATIONS_TABLE,
        DependentFamily::PageViewDigests => &PAGE_VIEW_DIGESTS_TABLE,
    }
}

/// Returns all registered descriptors matching `class`.
pub fn page_dependent_tables_by_class(class: TableClass) -> Vec<&'static PageDependentTableDescriptor> {
    PAGE_DEPENDENT_TABLES
        .iter()
        .filter(|d| d.class == class)
        .collect()
}

/// Returns all descriptors that block page merge when rows are present.
pub fn merge_blocking_tables() -> Vec<&'static PageDependentTableDescriptor> {
    PAGE_DEPENDENT_TABLES
        .iter()
        .filter(|d| d.policy == CascadePolicy::BlockMergeIfPresent)
        .collect()
}

/// Returns the total count of registered foreign-key columns referencing `pages(id)`.
pub fn total_page_fk_columns() -> usize {
    PAGE_DEPENDENT_TABLES.iter().map(|d| d.fk_columns.len()).sum()
}
