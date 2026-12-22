#![forbid(unsafe_code)]

pub mod csr;
pub mod facts;
mod generation;
pub mod meta;
pub mod roaring_idx;
pub mod schema_registry;

pub use csr::{CsrEdge, PackedCsrGraph};
pub use facts::{
    FactRecord, FactStore, FactVectorState, WithdrawalKey, fact_fingerprint_v1,
    fact_fingerprint_v2, normalize_lowered_claim,
};
pub use meta::{
    DemandMetaStore, FLAG_COMPRESSED, FLAG_DELETED, FLAG_MEMBER_PAGE, FLAG_NEEDS_REDERIVE,
    FLAG_OVERSIZED, FLAG_PUBLIC_WORLD, FLAG_PURGED, FLAG_QUARANTINED, FixedPageMeta,
    MetaBuildEntry, PageView, active_slug_hash_path,
};
pub use schema_registry::{
    PAGE_DEPENDENT_TABLES, SYSTEM_TABLES, descriptor_for_family, merge_blocking_tables,
    page_dependent_tables_by_class, total_page_fk_columns,
};
pub use roaring_idx::{
    AclPolicyRule, DemandRoaringIndex, EMB_EMPTY, EMB_NULL, EMB_PENDING, EMB_QUARANTINED,
    EMB_READY, PageChunkRange, Policy5AclCache, RoaringBuildInput,
};
