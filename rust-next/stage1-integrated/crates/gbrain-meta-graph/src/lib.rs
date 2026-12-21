#![forbid(unsafe_code)]

pub mod csr;
pub mod facts;
pub mod meta;
pub mod roaring_idx;

pub use csr::{CsrEdge, PackedCsrGraph};
pub use facts::{
    FactRecord, FactStore, FactVectorState, WithdrawalKey, fact_fingerprint_v1,
    fact_fingerprint_v2, normalize_lowered_claim,
};
pub use meta::{
    DemandMetaStore, FLAG_COMPRESSED, FLAG_DELETED, FLAG_MEMBER_PAGE, FLAG_NEEDS_REDERIVE,
    FLAG_OVERSIZED, FLAG_PUBLIC_WORLD, FLAG_PURGED, FLAG_QUARANTINED, FixedPageMeta,
    MetaBuildEntry, PageView,
};
pub use roaring_idx::{
    AclPolicyRule, DemandRoaringIndex, EMB_EMPTY, EMB_NULL, EMB_PENDING, EMB_QUARANTINED,
    EMB_READY, PageChunkRange, Policy5AclCache, RoaringBuildInput,
};
