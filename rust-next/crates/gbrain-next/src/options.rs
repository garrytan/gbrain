//! Configuration options for opening an embedded [`crate::Brain`].

use gbrain_next_index::{
    CompactionMode, CorruptRecoveryPolicy, DEFAULT_COMPACT_BYTES_THRESHOLD,
    DEFAULT_COMPACT_CHUNK_THRESHOLD, DEFAULT_REDB_READ_CACHE_BYTES, IndexOptions,
};
use gbrain_next_storage::{DurabilityMode, OpenMode, OpenOptions as StorageOpenOptions};

/// Options controlling [`crate::Brain::open`].
#[must_use]
#[derive(Debug, Clone)]
pub struct OpenOptions {
    /// Read-write (default) or read-only open mode.
    pub mode: OpenMode,
    /// Durability contract (`FullSync` by default; `Barrier` requires explicit opt-in).
    pub durability: DurabilityMode,
    /// Create `store.redb` when absent in read-write mode.
    pub create_if_missing: bool,
    /// Read cache budget for `redb` (default 8 MiB).
    pub redb_read_cache_bytes: usize,
    /// Auto-compact after buffered delta chunks reach this threshold (`0` disables).
    pub auto_compact_chunk_threshold: u64,
    /// Auto-compact after buffered delta bytes reach this threshold (`0` disables).
    pub auto_compact_bytes_threshold: u64,
    /// Corrupt segment recovery policy.
    pub corrupt_recovery: CorruptRecoveryPolicy,
    /// Catch up derived lexical index on open.
    pub sync_on_open: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            mode: OpenMode::ReadWrite,
            durability: DurabilityMode::FullSync,
            create_if_missing: true,
            redb_read_cache_bytes: DEFAULT_REDB_READ_CACHE_BYTES,
            auto_compact_chunk_threshold: DEFAULT_COMPACT_CHUNK_THRESHOLD,
            auto_compact_bytes_threshold: DEFAULT_COMPACT_BYTES_THRESHOLD,
            corrupt_recovery: CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen,
            sync_on_open: true,
        }
    }
}

impl OpenOptions {
    /// Read-only options (never takes `.gbrain-owner.lock` and never creates files).
    pub fn read_only() -> Self {
        Self {
            mode: OpenMode::ReadOnly,
            create_if_missing: false,
            ..Self::default()
        }
    }
    /// Sets durability mode (`FullSync` or `Barrier`).
    pub const fn with_durability(mut self, durability: DurabilityMode) -> Self {
        self.durability = durability;
        self
    }

    /// Sets auto-compaction thresholds (`0` disables automatic compaction).
    pub const fn with_auto_compact(mut self, chunks: u64, bytes: u64) -> Self {
        self.auto_compact_chunk_threshold = chunks;
        self.auto_compact_bytes_threshold = bytes;
        self
    }
    pub(crate) fn to_storage_options(&self) -> StorageOpenOptions {
        StorageOpenOptions {
            mode: self.mode,
            durability: self.durability,
            create_if_missing: self.create_if_missing,
            cache_size_bytes: self.redb_read_cache_bytes,
            ..StorageOpenOptions::default()
        }
    }
    pub(crate) fn to_index_options(&self) -> IndexOptions {
        IndexOptions {
            compact_chunk_threshold: self.auto_compact_chunk_threshold.max(1),
            compact_bytes_threshold: self.auto_compact_bytes_threshold.max(1),
            compaction_mode: CompactionMode::Manual,
            corrupt_recovery: self.corrupt_recovery,
            redb_read_cache_bytes: self.redb_read_cache_bytes,
            ..IndexOptions::default()
        }
    }
}
