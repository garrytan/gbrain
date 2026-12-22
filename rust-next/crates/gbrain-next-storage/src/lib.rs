//! `gbrain-next-storage`: pure-Rust persistent embedded ACID storage on `redb 5.0.1`.

#![forbid(unsafe_code)]

pub mod codec;
pub mod durability;
pub mod error;
pub mod overlay;
pub mod schema;
pub mod storage;

pub use codec::{
    Decoder, MAX_DECODE_BLOB_BYTES, MAX_DECODE_STRING_BYTES, MAX_DECODE_VEC_ITEMS,
    MAX_SECTIONS_PER_PAGE, SectionSpan, decode_full_body, encode_body_blob, hydrate_body_range,
    hydrate_body_section, make_slug_key, normalize_sections, prefix_upper_bound,
};
pub use durability::{
    DIRTY_MARKER_FILE_NAME, DurabilityMode, OWNER_LOCK_FILE_NAME, OpenMode, OsStorageHooks,
    OwnerLock, POISON_MARKER_FILE_NAME, RECOVERY_GEN_FILE_NAME, STORE_FILE_NAME, StorageHooks,
    WRITER_LIVE_LOCK_FILE_NAME, atomic_write_0600, is_durability_unsupported, next_correlation_id,
    now_utc_us, run_open_durability_probe, sync_dir,
};
pub use error::{PoisonRecord, StorageError, StoreUnreadableReason};
pub use overlay::{
    ChunkWriteInput, DEFAULT_IDEMPOTENCY_MIN_RETENTION_US, DEFAULT_MAX_IDEMPOTENCY_KEYS,
    FactPurgeInput, FactWithdrawalInput, LinkWriteInput, MAX_BATCH_BYTES, MAX_BATCH_OPS,
    PageWriteInput, WriteBatch, WriteOp,
};
pub use schema::{
    ALIASES, BACKLINKS, BATCH_RECEIPTS, BatchReceipt, BatchReceiptStatus, CHUNKS, ChunkRow,
    EXTRACTION_LEDGER, ExtractionLedgerRow, ExtractionStatus, FACT_PURGES, FACT_WITHDRAWALS,
    FactBlockKind, FactBlockMatch, FactPurgeRow, FactWithdrawalRow, IDEMPOTENCY_KEYS,
    INDEX_COVERAGE, INDEX_LOG, IdempotencyRecord, IndexCoverageRow, IndexLogEntry,
    IndexLogMutation, IndexLogOpKind, LINKS, LinkRow, META_KEY_FORMAT,
    META_KEY_WITHDRAWALS_BACKFILL, META_SCHEMA, PAGE_BODIES, PAGE_ID_TO_SLOT, PAGE_META,
    POLICY_SETS, PageMetaRow, PolicyKey, SLUG_INDEX, SOURCE_MANIFEST, STORE_FORMAT_MAGIC,
    STORE_FORMAT_VERSION, SourceManifestRow, StoreFormatMeta, fact_fingerprint_v1_hex,
    fact_fingerprint_v2_hex, legacy_withdrawn_prefix_16, make_fact_ledger_key,
};
pub use storage::{
    AliasLookup, CommitReceipt, DEFAULT_CACHE_SIZE_BYTES, IntegritySummary, OpenOptions,
    PageStateSnapshot, Storage, StorageHealth, StorageIoStats, check_fact_blocked_tx,
    has_any_fact_tombstones,
};
