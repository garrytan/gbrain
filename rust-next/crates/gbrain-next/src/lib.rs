//! Public embeddable Rust facade for `gbrain-next` (Direction B keyless redb + BM25 engine).
//! ```no_run
//! use gbrain_next::{Brain, OpenOptions, PutPageRequest};
//! use gbrain_next_domain::{PageSlug, SourceNamespace};
//! use gbrain_next_index::SearchRequest;
//! # fn demo() -> Result<(), gbrain_next::Error> {
//! let b = Brain::open("/tmp/my-brain", OpenOptions::default())?;
//! b.local().put_page(PutPageRequest::new(SourceNamespace::new("notes")?, PageSlug::new("hello")?, "Hello", "# Hello\nKeyless."))?;
//! assert!(!b.local().search(&SearchRequest::new("Keyless", 5))?.hits.is_empty());
//! # Ok(()) }
//! ```
//! Compile-time trust boundaries reject local-only methods on [`RemoteHandle`]:
//! ```compile_fail
//! fn bad(b: &gbrain_next::Brain) { let _ = b.remote_anonymous().export_dir(std::path::Path::new("/tmp"), None); }
//! ```
//! ```compile_fail
//! fn bad(b: &gbrain_next::Brain, w: &gbrain_next_storage::WriteBatch) { let _ = b.remote_anonymous().commit_batch(w); }
//! ```

#![forbid(unsafe_code)]

mod brain;
mod error;
mod options;
mod types;

pub use brain::{
    Brain, LocalHandle, LocalTrust, RemoteHandle, RemoteTrust, ScopedBrain, TrustBoundary,
    clamp_member_page_readers, has_folder_access_rulebook, split_frontmatter,
};
pub use error::{
    AGENT_OPERATOR_CONTRACT_VERSION, AgentErrorEnvelope, BlockedFactRef, ERROR_REGISTRY, Error,
    ErrorFix, ErrorRegistryEntry, all_error_codes, lookup_error_code,
};
pub use gbrain_next_index::{
    CompactionMode, INDEX_STATUS_FILE, IndexStatusError, IndexStatusSnapshot, TierStatus,
    read_index_status,
};
pub use options::OpenOptions;
pub use types::{
    AliasMatch, BacklinkEntry, BrainDoctorReport, CloseReceipt, DeleteMode, DeleteReceipt,
    ExportReport, ForgetReceipt, PageDocument, PageSlice, PutPageReceipt, PutPageRequest,
    RememberReceipt, ResolvedAlias, WriteRequestReceipt,
};

/// Ergonomic re-exports for embedded Rust callers.
pub mod prelude {
    pub use crate::{Brain, CloseReceipt, DeleteMode, Error, OpenOptions, PutPageRequest};
    pub use gbrain_next_domain::{CallerAccess, PageSlug, SourceNamespace};
    pub use gbrain_next_index::{CompactionMode, SearchRequest};
    pub use gbrain_next_storage::DurabilityMode;
}
