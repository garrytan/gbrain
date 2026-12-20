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
    /// Explicit compaction execution mode override (`None` derives `Manual` when thresholds are `(0, 0)` else `OpportunisticInline`).
    pub compaction_mode: Option<CompactionMode>,
    /// Optional inline compaction time budget in milliseconds before deferring cleanly.
    pub inline_compact_deadline_ms: Option<u64>,
    /// Emit progress notices to stderr for corrupt rebuilds and large inline compactions.
    pub emit_stderr_progress: bool,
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
            compaction_mode: None,
            inline_compact_deadline_ms: None,
            emit_stderr_progress: false,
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
    /// Sets explicit compaction execution mode (`Background`, `OpportunisticInline`, `Defer`, `Manual`).
    pub const fn with_compaction_mode(mut self, mode: CompactionMode) -> Self {
        self.compaction_mode = Some(mode);
        self
    }
    /// Sets optional inline compaction deadline in milliseconds.
    pub const fn with_inline_compact_deadline_ms(mut self, ms: Option<u64>) -> Self {
        self.inline_compact_deadline_ms = ms;
        self
    }
    /// Enables or disables stderr progress notices on large inline compactions and rebuilds.
    pub const fn with_stderr_progress(mut self, emit: bool) -> Self {
        self.emit_stderr_progress = emit;
        self
    }
    pub(crate) fn validate(&self) -> Result<(), crate::Error> {
        let zero_thresh =
            self.auto_compact_chunk_threshold == 0 && self.auto_compact_bytes_threshold == 0;
        if zero_thresh
            && matches!(
                self.compaction_mode,
                Some(CompactionMode::OpportunisticInline | CompactionMode::Background)
            )
        {
            return Err(crate::Error::invalid_argument(
                "compaction_mode",
                "cannot combine with_auto_compact(0, 0) with an active auto-compaction mode",
            ));
        }
        Ok(())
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
        let compaction_mode = self.compaction_mode.unwrap_or(if manual {
            CompactionMode::Manual
        } else {
            CompactionMode::OpportunisticInline
        });
        IndexOptions {
            compact_chunk_threshold: cap(self.auto_compact_chunk_threshold),
            compact_bytes_threshold: cap(self.auto_compact_bytes_threshold),
            compaction_mode,
            corrupt_recovery: self.corrupt_recovery,
            redb_read_cache_bytes: self.redb_read_cache_bytes,
            emit_stderr_progress: self.emit_stderr_progress,
            inline_compact_deadline_ms: self.inline_compact_deadline_ms,
            ..IndexOptions::default()
        }
    }
}
