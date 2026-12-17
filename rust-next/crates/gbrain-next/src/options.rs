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
    /// `mode`.
    pub mode: OpenMode,
    /// `durability`.
    pub durability: DurabilityMode,
    /// `create_if_missing`.
    pub create_if_missing: bool,
    /// `redb_read_cache_bytes`.
    pub redb_read_cache_bytes: usize,
    /// `auto_compact_chunk_threshold`.
    pub auto_compact_chunk_threshold: u64,
    /// `auto_compact_bytes_threshold`.
    pub auto_compact_bytes_threshold: u64,
    /// `corrupt_recovery`.
    pub corrupt_recovery: CorruptRecoveryPolicy,
    /// `sync_on_open`.
    pub sync_on_open: bool,
    /// Allow opening in `ReadOnly` mode even when the derived BM25 index is missing or corrupt (for `doctor`, `export`, and storage reads).
    pub allow_degraded_index: bool,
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
            allow_degraded_index: false,
        }
    }
}

impl OpenOptions {
    /// `read_only`.
    pub fn read_only() -> Self {
        Self {
            mode: OpenMode::ReadOnly,
            create_if_missing: false,
            ..Self::default()
        }
    }
    /// `with_durability`.
    pub const fn with_durability(mut self, durability: DurabilityMode) -> Self {
        self.durability = durability;
        self
    }
    /// `with_auto_compact`.
    pub const fn with_auto_compact(mut self, chunks: u64, bytes: u64) -> Self {
        self.auto_compact_chunk_threshold = chunks;
        self.auto_compact_bytes_threshold = bytes;
        self
    }
    /// `with_degraded_index`.
    pub const fn with_degraded_index(mut self, allow: bool) -> Self {
        self.allow_degraded_index = allow;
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
        let manual =
            self.auto_compact_chunk_threshold == 0 && self.auto_compact_bytes_threshold == 0;
        let cap = |v: u64| if v == 0 { u64::MAX } else { v };
        IndexOptions {
            compact_chunk_threshold: cap(self.auto_compact_chunk_threshold),
            compact_bytes_threshold: cap(self.auto_compact_bytes_threshold),
            compaction_mode: if manual {
                CompactionMode::Manual
            } else {
                CompactionMode::OpportunisticInline
            },
            corrupt_recovery: self.corrupt_recovery,
            redb_read_cache_bytes: self.redb_read_cache_bytes,
            ..IndexOptions::default()
        }
    }
}
