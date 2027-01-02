//! Frozen Stage 1 Unified Single-LSN Commit-Point & Wire-Schema Contract (v1).
//!
//! Canonical Rust interface header shared across:
//! - Track 1 (Filters / Packed CSR Graph / 1024-dim Vectors)
//! - Track 2 (Incremental Cleanup / Crash Recovery / Fail-Closed Privacy)
//! - Track 3 (Preallocated Single-LSN WAL / Fair UDS Queue / SQLite Control)
//! - External verification & comparator harnesses
//!
//! # Core Invariants
//! 1. `#![forbid(unsafe_code)]` across every library crate.
//! 2. ONE preallocated Castagnoli CRC32C-framed monotonic-LSN logical op WAL is the SOLE durable commit point.
//! 3. Atomic `STORE_FORMAT_VERSION = 2` fence against v1 (`#12087`), paired with explicit `downgrade --to-v1`.
//! 4. Every reader (`search`, `get_page`, `get_backlinks`, `write-request`, `--readonly`, `export`, `backup`)
//!    observes ONE `ConsistentSnapshot(checkpoint_lsn, durable_wal_tail)` masking lagging derived views
//!    BEFORE ranking, IDF computation, or aggregation.
//! 5. Bounded WAL retention (`max_wal_retain_bytes`, default `2 GiB`) prevents stalled non-checkpoint
//!    consumers from exhausting disk or wedging writers, transitioning evicted consumers to clean snapshot resync.
//! 6. First-class reserved wire fields for `supersedes` DAG edges, valid-time `as-of` timestamps,
//!    structured assertions, and two-axis completeness headers to avoid later wire rewrites.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::{Acquire, Relaxed, Release}};
use std::time::{Duration, Instant};

// ============================================================================
// 1. Format Fence, WAL Framing, Retention & Admission Constants
// ============================================================================

/// On-disk store format version v1 (merged `garrytan/gbrain#12087`).
pub const STORE_FORMAT_VERSION_V1: u32 = 1;
/// On-disk store format version v2 (Unified Single-LSN WAL + tiered manifest fence).
pub const STORE_FORMAT_VERSION: u32 = 2;
/// Authoritative format magic header for v1 stores in `META_SCHEMA["format"]`.
pub const STORE_FORMAT_MAGIC_V1: &[u8; 20] = b"GBRAIN-NEXT-STORE-V1";
/// Authoritative format magic header for v2 stores in `META_SCHEMA["format"]`.
pub const STORE_FORMAT_MAGIC_V2: &[u8; 20] = b"GBRAIN-NEXT-STORE-V2";

/// Legacy v1 single-segment BM25 manifest version (`GBBM2502`).
pub const SEGMENT_MANIFEST_VERSION_V1: u32 = 2;
/// Tiered immutable BM25 segment manifest version (`GBBM2503`).
pub const SEGMENT_MANIFEST_VERSION: u32 = 3;

/// Fixed 8-byte magic header for v2 preallocated WAL segments.
pub const WAL_MAGIC: &[u8; 8] = b"GBWAL002";
/// Wire version inside `WalSegmentHeader`.
pub const WAL_VERSION: u32 = 2;
/// Fixed size of `WalSegmentHeader` in bytes (8-byte aligned).
pub const WAL_SEGMENT_HEADER_BYTES: usize = 64;
/// Fixed size of `WalBatchHeader` in bytes (8-byte aligned).
pub const WAL_BATCH_HEADER_BYTES: usize = 72;
/// Fixed size of `WalBatchTrailer` in bytes (`commit_lsn: u64`).
pub const WAL_BATCH_TRAILER_BYTES: usize = 8;
/// Magic word for a committed WAL batch frame (`"WBA2"` little-endian).
/// `0x0000_0000` marks clean end-of-log inside preallocated zero-filled space.
pub const WAL_BATCH_FRAME_MAGIC: u32 = 0x5742_4132;
/// Segment header flag indicating physical space was preallocated (`fallocate` or zero-fill).
pub const WAL_FLAG_PREALLOCATED: u32 = 1 << 0;
/// Batch header flag indicating every op in this frame belongs to one multi-op atomic transaction.
pub const WAL_BATCH_FLAG_ATOMIC_TX: u32 = 1 << 0;
/// Batch header flag bit 1: payload starts with a u32 transaction-boundary table for atomic multi-waiter group commits.
pub const WAL_BATCH_FLAG_TX_BOUNDARIES: u32 = 1 << 1;

/// Default preallocated WAL segment size (`64 MiB`).
pub const DEFAULT_WAL_SEGMENT_BYTES: u64 = 64 * 1024 * 1024;
/// Default maximum retained WAL bytes pinned by stalled consumers (`2 GiB`).
pub const DEFAULT_MAX_WAL_RETAIN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Default leader group-commit max wait window in milliseconds (`0 ms` when idle).
pub const DEFAULT_GROUP_COMMIT_MAX_WAIT_MS: u64 = 5;
/// Default max operations coalesced into one `FullSync` leader batch.
pub const DEFAULT_GROUP_COMMIT_MAX_OPS: usize = 64;

/// Pre-frozen UDS fair admission global queue capacity (`S/R-4`).
pub const DEFAULT_MAX_QUEUE: usize = 256;

/// The chunk has its embedding.
pub const EMB_READY: u8 = 0;
/// The chunk has no text to embed.
pub const EMB_EMPTY: u8 = 1;
/// The chunk has no embedding and none is on the way.
pub const EMB_NULL: u8 = 2;
/// The chunk's embedding failed its checks and must not be used.
pub const EMB_QUARANTINED: u8 = 3;
/// The chunk waits for its embedding.
pub const EMB_PENDING: u8 = 4;
/// Pre-frozen per-client queue cap preventing noisy-neighbor starvation (`S/R-4`).
pub const DEFAULT_MAX_QUEUE_PER_CLIENT: usize = 16;
/// Pre-frozen aggregate queued request bytes cap (`16 MiB`, `S/R-4`).
pub const DEFAULT_MAX_QUEUE_BYTES: usize = 16 * 1024 * 1024;
/// Pre-frozen queue wait timeout in milliseconds (`timeout(not_started, exit 124)`).
pub const DEFAULT_QUEUE_TIMEOUT_MS: u64 = 2_000;

/// Maximum exact unsigned integer across JSON / IEEE-754 boundaries (`2^53 - 1`).
pub const MAX_SAFE_INT: u64 = (1_u64 << 53) - 1;

// ============================================================================
// 2. Pure-Safe Castagnoli CRC32C (Polynomial 0x82F6_3B78)
// ============================================================================

/// The first row is for one byte, and row `n` for one with `n` more after it, so eight bytes are done in one step.
const CRC32C_TABLE: [[u32; 256]; 8] = {
    let (mut t, mut i) = ([[0_u32; 256]; 8], 0);
    while i < 256 {
        let (mut c, mut j) = (i as u32, 0);
        while j < 8 {
            c = if (c & 1) != 0 {
                (c >> 1) ^ 0x82F6_3B78
            } else {
                c >> 1
            };
            j += 1;
        }
        t[0][i] = c;
        i += 1;
    }
    let mut n = 1;
    while n < 8 {
        i = 0;
        while i < 256 {
            t[n][i] = (t[n - 1][i] >> 8) ^ t[0][(t[n - 1][i] & 0xff) as usize];
            i += 1;
        }
        n += 1;
    }
    t
};

/// Computes Castagnoli CRC32C over `bytes`.
#[inline]
pub fn crc32c(bytes: &[u8]) -> u32 {
    crc32c_update(0, bytes)
}

/// Extends an existing Castagnoli CRC32C checksum with `bytes`.
#[inline]
pub fn crc32c_update(seed: u32, bytes: &[u8]) -> u32 {
    let (eights, rest) = bytes.as_chunks::<8>();
    let c = eights.iter().fold(!seed, |c, b| {
        let n = u64::from_le_bytes(*b) ^ u64::from(c);
        (0..8).fold(0, |c, i| c ^ CRC32C_TABLE[7 - i][(n >> (8 * i)) as usize & 0xff])
    });
    !rest.iter().fold(c, |c, &b| {
        CRC32C_TABLE[0][((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8)
    })
}

/// More than there are processors, because most of them wait for the disk.
const READERS: usize = 32;
/// Work that takes longer than this gets a thread for each processor, and `READERS` only if that isn't enough. Threads take time to begin, and more of
/// them than processors help only while they wait for a disk.
const ALONE: Duration = Duration::from_micros(500);
const FOR_DISK: Duration = Duration::from_millis(10);

/// Does `work` for each number below `count`, many at a time, and gives what came of it in their order. After an error nothing new is begun.
pub fn side_by_side<T: Send, E: Send>(count: usize, work: impl Fn(usize) -> Result<T, E> + Sync) -> Result<Vec<T>, E> {
    let next = AtomicUsize::new(0);
    let some = || {
        let mut done = Vec::new();
        loop {
            let n = next.fetch_add(1, Relaxed);
            if n >= count {
                return Ok(done);
            }
            done.push((n, work(n).inspect_err(|_| next.store(count, Relaxed))?));
        }
    };
    let done = AtomicBool::new(false);
    let mut all = std::thread::scope(|s| {
        // Little work is done sooner than so many threads are there.
        let others = (count > 1).then(|| {
            s.spawn(|| {
                let (began, mut threads) = (Instant::now(), Vec::new());
                let processors = std::thread::available_parallelism().map_or(1, usize::from);
                for (after, most) in [(ALONE, processors.min(READERS)), (FOR_DISK, READERS)] {
                    while !done.load(Acquire) && began.elapsed() < after {
                        std::thread::park_timeout(after.saturating_sub(began.elapsed()));
                    }
                    let left = if done.load(Acquire) { 0 } else { count.saturating_sub(next.load(Relaxed)) };
                    threads.extend((threads.len() + 1..most.min(threads.len() + 1 + left)).map(|_| s.spawn(some)));
                }
                threads
            })
        });
        let mine = some();
        done.store(true, Release);
        let join = |t: std::thread::ScopedJoinHandle<'_, _>| t.join().unwrap_or_else(|e| std::panic::resume_unwind(e));
        let others = others.map_or_else(Vec::new, |t| {
            t.thread().unpark();
            t.join().unwrap_or_else(|e| std::panic::resume_unwind(e))
        });
        std::iter::once(mine).chain(others.into_iter().map(join)).collect::<Result<Vec<_>, E>>()
    })?;
    let mut all: Vec<_> = all.drain(..).flatten().collect();
    all.sort_unstable_by_key(|d| d.0);
    Ok(all.into_iter().map(|d| d.1).collect())
}

// ============================================================================
// 3. Monotonic LSN, Store Format Fence & Downgrade Contract
// ============================================================================

/// Monotonic 1-based Logical Sequence Number (`Lsn::ZERO` = empty store).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(transparent))]
pub struct Lsn(pub u64);

impl Lsn {
    /// Empty log sentinel (`0`).
    pub const ZERO: Self = Self(0);

    /// Returns the raw monotonic `u64` value.
    #[inline]
    pub const fn get(self) -> u64 {
        self.0
    }

    /// Advances by `delta` checking for overflow.
    #[inline]
    pub const fn checked_add(self, delta: u64) -> Option<Self> {
        match self.0.checked_add(delta) {
            Some(v) => Some(Self(v)),
            None => None,
        }
    }
}

/// Errors returned by contract codecs, format fences, and WAL validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContractError {
    /// Magic bytes or structural invariant invalid.
    CorruptHeader(&'static str),
    /// Castagnoli CRC32C verification failed.
    CrcMismatch(&'static str),
    /// Store or WAL version incompatible with this binary (`unsupported_format_version`).
    UnsupportedVersion {
        /// Version found on disk.
        found: u32,
        /// Version expected by this binary.
        expected: u32,
    },
    /// LSN continuity violated (gap, regression, or trailer mismatch).
    LsnDiscontinuity {
        /// Expected LSN.
        expected: Lsn,
        /// Observed LSN.
        found: Lsn,
    },
    /// Store UUID mismatch between `StoreFormatV2Meta` and WAL segment header.
    StoreUuidMismatch,
    /// Invalid field value or completeness/DAG invariant violation.
    InvalidInvariant(&'static str),
    /// Invalid selector, identifier, or caller argument (fail-closed, never widened).
    InvalidArgument(&'static str),
    /// Consumer slot was evicted under `max_wal_retain_bytes` and must resync via snapshot.
    WalSegmentReclaimed {
        /// Evicted consumer's last acknowledged LSN.
        consumer_acked_lsn: Lsn,
        /// Oldest retained WAL floor LSN.
        wal_floor_lsn: Lsn,
    },
    /// Kernel is poisoned after `FullSync` EIO (`fsyncgate` fail-closed invariant).
    KernelPoisoned {
        /// Correlation id for diagnostics.
        correlation_id: String,
    },
}

impl fmt::Display for ContractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CorruptHeader(m) => write!(f, "corrupt header: {m}"),
            Self::CrcMismatch(m) => write!(f, "crc32c mismatch: {m}"),
            Self::UnsupportedVersion { found, expected } => write!(
                f,
                "unsupported_format_version: found v{found}, expected v{expected} (run `gbrain-next downgrade --to-v1` for v1 readers)"
            ),
            Self::LsnDiscontinuity { expected, found } => {
                write!(f, "LSN discontinuity: expected {}, found {}", expected.0, found.0)
            }
            Self::StoreUuidMismatch => write!(f, "WAL segment store_uuid does not match store metadata"),
            Self::InvalidInvariant(m) => write!(f, "contract invariant violation: {m}"),
            Self::InvalidArgument(m) => write!(f, "invalid argument: {m}"),
            Self::WalSegmentReclaimed {
                consumer_acked_lsn,
                wal_floor_lsn,
            } => write!(
                f,
                "wal_segment_reclaimed: consumer acked_lsn={} < wal_floor_lsn={}; snapshot resync required",
                consumer_acked_lsn.0, wal_floor_lsn.0
            ),
            Self::KernelPoisoned { correlation_id } => {
                write!(f, "rust_next_kernel_poisoned (correlation_id={correlation_id})")
            }
        }
    }
}

impl std::error::Error for ContractError {}

/// Authoritative v2 store format metadata persisted in `META_SCHEMA["format"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct StoreFormatV2Meta {
    /// Must equal `STORE_FORMAT_VERSION` (`2`).
    pub format_version: u32,
    /// Must equal `SEGMENT_MANIFEST_VERSION` (`3`).
    pub segment_manifest_version: u32,
    /// Unique 128-bit store identity bound into every WAL segment header.
    pub store_uuid: [u8; 16],
    /// UTC creation timestamp in microseconds.
    pub created_at_us: i64,
    /// UTC timestamp when upgraded from v1, or `0` if created natively as v2.
    pub upgraded_from_v1_at_us: i64,
    /// Persisted one-time fence proving legacy 16-hex `B-privacy` withdrawal backfill finished.
    pub withdrawal_backfill_completed: bool,
}

impl StoreFormatV2Meta {
    /// Fixed encoded length in bytes (`20 + 4 + 4 + 16 + 8 + 8 + 1 + 3 + 4 = 68`).
    pub const ENCODED_BYTES: usize = 68;

    /// Encodes `StoreFormatV2Meta` with v2 magic and trailing Castagnoli CRC32C.
    pub fn encode(self) -> [u8; Self::ENCODED_BYTES] {
        let mut out = [0_u8; Self::ENCODED_BYTES];
        out[0..20].copy_from_slice(STORE_FORMAT_MAGIC_V2);
        out[20..24].copy_from_slice(&self.format_version.to_le_bytes());
        out[24..28].copy_from_slice(&self.segment_manifest_version.to_le_bytes());
        out[28..44].copy_from_slice(&self.store_uuid);
        out[44..52].copy_from_slice(&self.created_at_us.to_le_bytes());
        out[52..60].copy_from_slice(&self.upgraded_from_v1_at_us.to_le_bytes());
        out[60] = u8::from(self.withdrawal_backfill_completed);
        let crc = crc32c(&out[0..64]);
        out[64..68].copy_from_slice(&crc.to_le_bytes());
        out
    }

    /// Decodes `StoreFormatV2Meta`, failing closed on v1 magic, future version magic, or version mismatch.
    pub fn decode(bytes: &[u8]) -> Result<Self, ContractError> {
        if bytes.len() >= 24 && &bytes[0..20] == STORE_FORMAT_MAGIC_V1 {
            let v = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            return Err(ContractError::UnsupportedVersion {
                found: v,
                expected: STORE_FORMAT_VERSION,
            });
        }
        if bytes.len() >= 24 && &bytes[0..19] == b"GBRAIN-NEXT-STORE-V" && &bytes[0..20] != STORE_FORMAT_MAGIC_V2 {
            let v = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            return Err(ContractError::UnsupportedVersion {
                found: v,
                expected: STORE_FORMAT_VERSION,
            });
        }
        if bytes.len() != Self::ENCODED_BYTES || &bytes[0..20] != STORE_FORMAT_MAGIC_V2 {
            return Err(ContractError::CorruptHeader("META_SCHEMA v2 format magic/length mismatch"));
        }
        let expected_crc = u32::from_le_bytes([bytes[64], bytes[65], bytes[66], bytes[67]]);
        if expected_crc != crc32c(&bytes[0..64]) {
            return Err(ContractError::CrcMismatch("META_SCHEMA v2 CRC32C mismatch"));
        }
        let format_version = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if format_version != STORE_FORMAT_VERSION {
            return Err(ContractError::UnsupportedVersion {
                found: format_version,
                expected: STORE_FORMAT_VERSION,
            });
        }
        let mut store_uuid = [0_u8; 16];
        store_uuid.copy_from_slice(&bytes[28..44]);
        Ok(Self {
            format_version,
            segment_manifest_version: u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]),
            store_uuid,
            created_at_us: i64::from_le_bytes(bytes[44..52].try_into().unwrap_or([0; 8])),
            upgraded_from_v1_at_us: i64::from_le_bytes(bytes[52..60].try_into().unwrap_or([0; 8])),
            withdrawal_backfill_completed: bytes[60] != 0,
        })
    }
}

/// Authoritative v1 store format metadata persisted in `format.meta` by `downgrade --to-v1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct StoreFormatV1Meta {
    /// Must equal `STORE_FORMAT_VERSION_V1` (`1`).
    pub format_version: u32,
    /// Must equal `SEGMENT_MANIFEST_VERSION_V1` (`2`).
    pub segment_manifest_version: u32,
    /// Unique 128-bit store identity preserved from the source store.
    pub store_uuid: [u8; 16],
    /// UTC downgrade timestamp in microseconds.
    pub downgraded_at_us: i64,
    /// Last v2 LSN completely drained before writing v1 format metadata.
    pub drained_through_lsn: u64,
}

impl StoreFormatV1Meta {
    /// Fixed encoded length in bytes (`20 + 4 + 4 + 16 + 8 + 8 + 4 + 4 = 68`).
    pub const ENCODED_BYTES: usize = 68;

    /// Encodes `StoreFormatV1Meta` with v1 magic and trailing Castagnoli CRC32C.
    pub fn encode(self) -> [u8; Self::ENCODED_BYTES] {
        let mut out = [0_u8; Self::ENCODED_BYTES];
        out[0..20].copy_from_slice(STORE_FORMAT_MAGIC_V1);
        out[20..24].copy_from_slice(&self.format_version.to_le_bytes());
        out[24..28].copy_from_slice(&self.segment_manifest_version.to_le_bytes());
        out[28..44].copy_from_slice(&self.store_uuid);
        out[44..52].copy_from_slice(&self.downgraded_at_us.to_le_bytes());
        out[52..60].copy_from_slice(&self.drained_through_lsn.to_le_bytes());
        // bytes 60..64 reserved = 0
        let crc = crc32c(&out[0..64]);
        out[64..68].copy_from_slice(&crc.to_le_bytes());
        out
    }

    /// Decodes `StoreFormatV1Meta`, failing closed on v2/future format magic or CRC mismatch.
    pub fn decode(bytes: &[u8]) -> Result<Self, ContractError> {
        if bytes.len() >= 24 && &bytes[0..19] == b"GBRAIN-NEXT-STORE-V" && &bytes[0..20] != STORE_FORMAT_MAGIC_V1 {
            let v = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            return Err(ContractError::UnsupportedVersion {
                found: v,
                expected: STORE_FORMAT_VERSION_V1,
            });
        }
        if bytes.len() == 32 && &bytes[0..20] == STORE_FORMAT_MAGIC_V1 {
            let format_version = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            if format_version != STORE_FORMAT_VERSION_V1 {
                return Err(ContractError::UnsupportedVersion {
                    found: format_version,
                    expected: STORE_FORMAT_VERSION_V1,
                });
            }
            return Ok(Self {
                format_version,
                segment_manifest_version: SEGMENT_MANIFEST_VERSION_V1,
                store_uuid: [0_u8; 16],
                downgraded_at_us: i64::from_le_bytes(bytes[24..32].try_into().unwrap_or([0; 8])),
                drained_through_lsn: 0,
            });
        }
        if bytes.len() != Self::ENCODED_BYTES || &bytes[0..20] != STORE_FORMAT_MAGIC_V1 {
            return Err(ContractError::CorruptHeader("META_SCHEMA v1 format magic/length mismatch"));
        }
        let expected_crc = u32::from_le_bytes([bytes[64], bytes[65], bytes[66], bytes[67]]);
        if expected_crc != crc32c(&bytes[0..64]) {
            return Err(ContractError::CrcMismatch("META_SCHEMA v1 CRC32C mismatch"));
        }
        let format_version = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if format_version != STORE_FORMAT_VERSION_V1 {
            return Err(ContractError::UnsupportedVersion {
                found: format_version,
                expected: STORE_FORMAT_VERSION_V1,
            });
        }
        let mut store_uuid = [0_u8; 16];
        store_uuid.copy_from_slice(&bytes[28..44]);
        Ok(Self {
            format_version,
            segment_manifest_version: u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]),
            store_uuid,
            downgraded_at_us: i64::from_le_bytes(bytes[44..52].try_into().unwrap_or([0; 8])),
            drained_through_lsn: u64::from_le_bytes(bytes[52..60].try_into().unwrap_or([0; 8])),
        })
    }
}

/// Deterministic summary emitted by `gbrain-next downgrade --to-v1`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct DowngradeToV1Receipt {
    /// Last LSN drained and checkpointed into v1 `store.redb` before flipping magic.
    pub drained_through_lsn: Lsn,
    /// Number of live pages materialized into the v1 single-segment `GBBM2502` index.
    pub live_pages_materialized: u64,
    /// Number of v2 WAL segment files removed after atomic v1 commit.
    pub wal_segments_removed: u64,
    /// Target format version (`1`).
    pub target_format_version: u32,
}

// ============================================================================
// 4. Preallocated WAL Segment & Batch Frame Headers
// ============================================================================

/// 64-byte fixed header at offset `0` of every preallocated WAL segment file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalSegmentHeader {
    /// Must equal `WAL_VERSION` (`2`).
    pub version: u32,
    /// 1-based monotonic segment identifier (`wal-00000000000000000001.log`).
    pub segment_id: u64,
    /// Preallocated file length in bytes (`>= WAL_SEGMENT_HEADER_BYTES`).
    pub segment_size_bytes: u64,
    /// First LSN permitted in this segment.
    pub base_lsn: Lsn,
    /// Store UUID matching `StoreFormatV2Meta::store_uuid`.
    pub store_uuid: [u8; 16],
    /// Bitmask of `WAL_FLAG_*`.
    pub flags: u32,
}

impl WalSegmentHeader {
    /// Encodes this header to exactly `WAL_SEGMENT_HEADER_BYTES` (64 bytes) with CRC32C.
    pub fn encode(self) -> [u8; WAL_SEGMENT_HEADER_BYTES] {
        let mut buf = [0_u8; WAL_SEGMENT_HEADER_BYTES];
        buf[0..8].copy_from_slice(WAL_MAGIC);
        buf[8..12].copy_from_slice(&self.version.to_le_bytes());
        buf[12..20].copy_from_slice(&self.segment_id.to_le_bytes());
        buf[20..28].copy_from_slice(&self.segment_size_bytes.to_le_bytes());
        buf[28..36].copy_from_slice(&self.base_lsn.get().to_le_bytes());
        buf[36..52].copy_from_slice(&self.store_uuid);
        buf[52..56].copy_from_slice(&self.flags.to_le_bytes());
        // bytes 56..60 reserved = 0
        let crc = crc32c(&buf[0..60]);
        buf[60..64].copy_from_slice(&crc.to_le_bytes());
        buf
    }

    /// Decodes and CRC32C-verifies a 64-byte WAL segment header.
    pub fn decode(buf: &[u8; WAL_SEGMENT_HEADER_BYTES]) -> Result<Self, ContractError> {
        if &buf[0..8] != WAL_MAGIC {
            return Err(ContractError::CorruptHeader("WAL segment magic mismatch"));
        }
        let expected_crc = u32::from_le_bytes([buf[60], buf[61], buf[62], buf[63]]);
        if expected_crc != crc32c(&buf[0..60]) {
            return Err(ContractError::CrcMismatch("WAL segment header CRC32C mismatch"));
        }
        let version = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
        if version != WAL_VERSION {
            return Err(ContractError::UnsupportedVersion {
                found: version,
                expected: WAL_VERSION,
            });
        }
        let mut store_uuid = [0_u8; 16];
        store_uuid.copy_from_slice(&buf[36..52]);
        Ok(Self {
            version,
            segment_id: u64::from_le_bytes(buf[12..20].try_into().unwrap_or([0; 8])),
            segment_size_bytes: u64::from_le_bytes(buf[20..28].try_into().unwrap_or([0; 8])),
            base_lsn: Lsn(u64::from_le_bytes(buf[28..36].try_into().unwrap_or([0; 8]))),
            store_uuid,
            flags: u32::from_le_bytes([buf[52], buf[53], buf[54], buf[55]]),
        })
    }
}

/// 72-byte fixed header preceding each group-committed WAL batch payload.
///
/// On-disk frame layout (8-byte aligned end-to-end):
/// `[WalBatchHeader (72 B)] [payload (payload_len B)] [commit_lsn: u64 (8 B)] [0..7 zero pad]`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalBatchHeader {
    /// Number of logical ops encoded in payload (`>= 1`).
    pub op_count: u32,
    /// First LSN in this batch (`prev_lsn + 1`).
    pub first_lsn: Lsn,
    /// Last LSN in this batch (`first_lsn + op_count - 1`).
    pub last_lsn: Lsn,
    /// Immediately preceding committed LSN (`first_lsn - 1`).
    pub prev_lsn: Lsn,
    /// Batch commit timestamp in UTC microseconds.
    pub tx_timestamp_us: i64,
    /// Monotonic ACL policy epoch after applying this batch.
    pub policy_epoch: u64,
    /// Monotonic caller-grant revocation epoch after applying this batch.
    pub caller_grant_epoch: u64,
    /// Byte length of the serialized op payload.
    pub payload_len: u32,
    /// Castagnoli CRC32C of the serialized op payload.
    pub payload_crc32c: u32,
    /// Reserved batch flags (must be `0` in v2).
    pub flags: u32,
}

impl WalBatchHeader {
    /// Computes the total aligned frame size on disk including header, payload, trailer, and padding.
    #[inline]
    pub const fn aligned_frame_bytes(payload_len: u32) -> usize {
        let raw = WAL_BATCH_HEADER_BYTES + (payload_len as usize) + WAL_BATCH_TRAILER_BYTES;
        (raw + 7) & !7
    }

    /// Validates internal LSN invariants before encoding or after decoding.
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.op_count == 0 {
            return Err(ContractError::InvalidInvariant("batch op_count must be >= 1"));
        }
        let expected_first = self
            .prev_lsn
            .checked_add(1)
            .ok_or(ContractError::InvalidInvariant("prev_lsn overflow"))?;
        if self.first_lsn != expected_first {
            return Err(ContractError::LsnDiscontinuity {
                expected: expected_first,
                found: self.first_lsn,
            });
        }
        let expected_last = self
            .first_lsn
            .checked_add(u64::from(self.op_count) - 1)
            .ok_or(ContractError::InvalidInvariant("last_lsn overflow"))?;
        if self.last_lsn != expected_last {
            return Err(ContractError::LsnDiscontinuity {
                expected: expected_last,
                found: self.last_lsn,
            });
        }
        Ok(())
    }

    /// Encodes this header to exactly `WAL_BATCH_HEADER_BYTES` (72 bytes) with CRC32C.
    pub fn encode(self) -> Result<[u8; WAL_BATCH_HEADER_BYTES], ContractError> {
        self.validate()?;
        let mut buf = [0_u8; WAL_BATCH_HEADER_BYTES];
        buf[0..4].copy_from_slice(&WAL_BATCH_FRAME_MAGIC.to_le_bytes());
        buf[4..8].copy_from_slice(&self.op_count.to_le_bytes());
        buf[8..16].copy_from_slice(&self.first_lsn.get().to_le_bytes());
        buf[16..24].copy_from_slice(&self.last_lsn.get().to_le_bytes());
        buf[24..32].copy_from_slice(&self.prev_lsn.get().to_le_bytes());
        buf[32..40].copy_from_slice(&self.tx_timestamp_us.to_le_bytes());
        buf[40..48].copy_from_slice(&self.policy_epoch.to_le_bytes());
        buf[48..56].copy_from_slice(&self.caller_grant_epoch.to_le_bytes());
        buf[56..60].copy_from_slice(&self.payload_len.to_le_bytes());
        buf[60..64].copy_from_slice(&self.payload_crc32c.to_le_bytes());
        buf[64..68].copy_from_slice(&self.flags.to_le_bytes());
        let crc = crc32c(&buf[0..68]);
        buf[68..72].copy_from_slice(&crc.to_le_bytes());
        Ok(buf)
    }

    /// Decodes a 72-byte batch header. Returns `Ok(None)` only on an all-zero 72-byte EOF slot.
    pub fn decode(buf: &[u8; WAL_BATCH_HEADER_BYTES]) -> Result<Option<Self>, ContractError> {
        if buf.iter().all(|&b| b == 0) {
            return Ok(None);
        }
        let magic = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
        if magic != WAL_BATCH_FRAME_MAGIC {
            return Err(ContractError::CorruptHeader("WAL batch frame magic mismatch"));
        }
        let expected_crc = u32::from_le_bytes([buf[68], buf[69], buf[70], buf[71]]);
        if expected_crc != crc32c(&buf[0..68]) {
            return Err(ContractError::CrcMismatch("WAL batch header CRC32C mismatch"));
        }
        let hdr = Self {
            op_count: u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]),
            first_lsn: Lsn(u64::from_le_bytes(buf[8..16].try_into().unwrap_or([0; 8]))),
            last_lsn: Lsn(u64::from_le_bytes(buf[16..24].try_into().unwrap_or([0; 8]))),
            prev_lsn: Lsn(u64::from_le_bytes(buf[24..32].try_into().unwrap_or([0; 8]))),
            tx_timestamp_us: i64::from_le_bytes(buf[32..40].try_into().unwrap_or([0; 8])),
            policy_epoch: u64::from_le_bytes(buf[40..48].try_into().unwrap_or([0; 8])),
            caller_grant_epoch: u64::from_le_bytes(buf[48..56].try_into().unwrap_or([0; 8])),
            payload_len: u32::from_le_bytes([buf[56], buf[57], buf[58], buf[59]]),
            payload_crc32c: u32::from_le_bytes([buf[60], buf[61], buf[62], buf[63]]),
            flags: u32::from_le_bytes([buf[64], buf[65], buf[66], buf[67]]),
        };
        hdr.validate()?;
        Ok(Some(hdr))
    }
}

// ============================================================================
// 5. Reserved Structured-Assertion Wire Types
// ============================================================================

/// Four-valued epistemic predicate state for structured assertions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum PredicateState {
    /// Explicitly affirmed in authorized evidence.
    ExplicitPositive,
    /// Explicitly negated/falsified in authorized evidence (e.g., explicitly unsigned).
    ExplicitlyFalsified,
    /// Never recorded in authorized evidence — MUST NEVER coerce to `ExplicitlyFalsified`.
    MissingEvidence,
    /// Contradictory records on the same effective entity without superseding resolution.
    Conflicting,
}

/// Structured machine-readable reason why completeness could not be established.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum IncompleteReason {
    /// `W34`: multi-batch pagination failed mid-flight and cannot checkpoint complete.
    InterruptedPagination,
    /// Structured index scan hit truncation or an unavailable shard.
    PartialIndexShard,
    /// Originating corpus had failed/skipped document extraction.
    IncompleteCorpusExtraction,
    /// One or more required originating sources were never indexed.
    UnindexedSource,
    /// Query hit a hard row/time ceiling before exhausting the universe.
    QueryTruncated,
    /// Access policy failed closed during scan.
    PolicyFailClosed,
}

/// Two-axis completeness header persisted on WAL checkpoints and structured assertions.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct TwoAxisCompletenessHeader {
    /// Axis 1: 100% of indexed structured records scanned/ingested without drops.
    pub structured_evidence_completeness: bool,
    /// Axis 2: 100% of originating corpus documents extracted and ingested.
    pub originating_document_completeness: bool,
    /// Non-empty iff either axis is `false`; empty iff both axes are `true`.
    pub incomplete_reasons: Vec<IncompleteReason>,
    /// Snapshot LSN at which these two axes were evaluated.
    pub snapshot_lsn: Lsn,
    /// Optional valid-time `as_of` UTC microseconds cutoff (`W32` byte-order ties).
    pub as_of_us: Option<i64>,
    /// `W34` batch run identifier linking multi-batch ingest receipts.
    pub batch_run_id: Option<u64>,
    /// `W34` completed batch count vs expected total (`completed < total` => incomplete!).
    pub batches_completed: u32,
    /// `W34` expected total batches in `batch_run_id`.
    pub batches_expected: u32,
}

impl TwoAxisCompletenessHeader {
    /// Validates the two-axis conjunction and `W34` partial-batch guard.
    pub fn validate(&self) -> Result<(), ContractError> {
        let complete =
            self.structured_evidence_completeness && self.originating_document_completeness;
        if complete && !self.incomplete_reasons.is_empty() {
            return Err(ContractError::InvalidInvariant(
                "complete two-axis header must carry zero incomplete_reasons",
            ));
        }
        if !complete && self.incomplete_reasons.is_empty() {
            return Err(ContractError::InvalidInvariant(
                "incomplete two-axis header must name at least one IncompleteReason",
            ));
        }
        if self.batches_expected > 0
            && self.batches_completed < self.batches_expected
            && self.structured_evidence_completeness
        {
            return Err(ContractError::InvalidInvariant(
                "W34 violation: partial multi-batch run cannot mark structured_evidence_completeness=true",
            ));
        }
        Ok(())
    }
}

/// Reserved first-class `supersedes` DAG edge record (write-time acyclicity enforced).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct SupersedesEdgeOp {
    /// Newer assertion/fact id that supersedes `older_fact_id`.
    pub newer_fact_id: u64,
    /// Older superseded assertion/fact id (`newer_fact_id != older_fact_id`).
    pub older_fact_id: u64,
    /// UTC microsecond timestamp when recorded.
    pub recorded_at_us: i64,
    /// Optional valid-time start UTC microseconds for the supersession.
    pub valid_from_us: Option<i64>,
    /// Short human/audit provenance reason.
    pub reason: String,
}

/// First-class structured assertion record with valid-time `as-of` bounds.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct StructuredAssertionRecord {
    /// Stable positive assertion/fact identifier (`1..=MAX_SAFE_INT`).
    pub assertion_id: u64,
    /// Owning source namespace.
    pub source_id: String,
    /// Normalized entity slug (or `None` for subjectless/unbacked assertions).
    pub entity_slug: Option<String>,
    /// Originating page slug (honoring `GST-2346` `memory/members/<id>` isolation).
    pub source_markdown_slug: Option<String>,
    /// Originating page dense slot resolved at ingestion for Policy-5 ACL enforcement and purge cascade.
    #[cfg_attr(feature = "serde", serde(default))]
    pub origin_dense_slot: Option<u32>,
    /// Schema-agnostic predicate identifier (e.g., `renewal_signature_status`).
    pub predicate_key: String,
    /// Four-valued epistemic state.
    pub predicate_state: PredicateState,
    /// Canonical claim text.
    pub claim_text: String,
    /// SHA-256 v2 PG-parity normalized fingerprint (`FINGERPRINT_PUNCTUATION` + dot-folding).
    pub fingerprint_v2: [u8; 32],
    /// SHA-256 v1 legacy normalized fingerprint (lowercase + whitespace collapse).
    pub fingerprint_v1: [u8; 32],
    /// Optional superseded assertion id (forms acyclic `supersedes` DAG).
    pub supersedes: Option<u64>,
    /// UTC microsecond timestamp when recorded (`W32` tie-break via deterministic byte order).
    pub recorded_at_us: i64,
    /// Inclusive valid-time start (`None` = `-inf`).
    pub valid_from_us: Option<i64>,
    /// Exclusive valid-time end (`None` = `+inf`). Half-open `[valid_from, valid_until)`.
    pub valid_until_us: Option<i64>,
    /// Grounded originating document id.
    pub provenance_doc_id: String,
    /// Grounded buried governing section id (`H4`).
    pub provenance_section_id: String,
    /// Verbatim grounded excerpt.
    pub verbatim_quote: String,
    /// Two-axis completeness header attached at ingestion time.
    pub completeness: TwoAxisCompletenessHeader,
}

// ============================================================================
// 6. Packed Binary Edge Delta & Canonical Unified WalOp Enum
// ============================================================================

/// Compact 1-byte link type tag for packed binary CSR/WAL adjacency deltas.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[repr(u8)]
pub enum LinkKind {
    /// Generic wiki link.
    WikiLink = 1,
    /// Mention link.
    Mention = 2,
    /// Generic relation edge.
    RelatesTo = 3,
    /// Reserved first-class `supersedes` DAG edge.
    Supersedes = 4,
    /// Other typed edge.
    Other = 255,
}

/// Packed edge mutation opcode (1 byte).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[repr(u8)]
pub enum EdgeDeltaOp {
    /// Insert or refresh edge.
    Add = 1,
    /// Delete/tombstone edge (handling high-churn net link contraction).
    Remove = 2,
}

/// Compact 10-byte fixed-width packed binary edge delta (`src_slot: u32, dst_slot: u32, kind: u8, op: u8`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct PackedEdgeDelta {
    /// Source page dense slot.
    pub src_slot: u32,
    /// Destination page dense slot.
    pub dst_slot: u32,
    /// Link kind tag (including `LinkKind::Supersedes`).
    pub kind: LinkKind,
    /// Add or Remove mutation.
    pub op: EdgeDeltaOp,
}

impl PackedEdgeDelta {
    /// Encoded binary size in bytes (10 bytes vs ~140+ bytes duplicated JSON in v1).
    pub const ENCODED_BYTES: usize = 10;

    /// Encodes to exactly 10 bytes little-endian.
    #[inline]
    pub const fn encode(self) -> [u8; Self::ENCODED_BYTES] {
        let s = self.src_slot.to_le_bytes();
        let d = self.dst_slot.to_le_bytes();
        [s[0], s[1], s[2], s[3], d[0], d[1], d[2], d[3], self.kind as u8, self.op as u8]
    }
}

/// Derived view kind tracked by checkpoint watermarks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum DerivedViewKind {
    /// Primary key-value / `redb` checkpoint tables (`PAGE_META`, `PAGE_BODIES`, `IDEMPOTENCY_KEYS`).
    StorageCheckpoint,
    /// Tiered immutable BM25 segments (`GBBM2503`).
    Bm25Segments,
    /// Packed binary CSR forward+reverse adjacency slabs.
    CsrGraph,
    /// Pure-safe `pread` quantized `1,024`-dim vector index + FP16 rerank store.
    VectorIndex,
    /// Roaring metadata/ACL/tag bitmaps.
    MetadataBitmaps,
}

/// Chunk payload carried in a logical `PutPage` / `EditPage` WAL op.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalChunkPayload {
    /// Stable chunk id.
    pub chunk_id: u64,
    /// Buried section ordinal (`H4`).
    pub section_id: u16,
    /// Chunk embedding state (`EMB_READY=0`, `EMB_EMPTY=1`, `EMB_NULL=2`, `EMB_QUARANTINED=3`, `EMB_PENDING=4`).
    #[cfg_attr(feature = "serde", serde(default))]
    pub emb_state: u8,
    /// UTF-8 chunk text.
    pub text: String,
}

/// Logical operation union written atomically inside one CRC32C-framed WAL batch.
///
/// Every logical operation carries its own monotonically assigned `Lsn` and optional
/// idempotency `request_id` + `payload_sha256`, deleting `.gbrain-idem.jsonl` and separate edge logs.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(tag = "op", rename_all = "snake_case"))]
pub enum WalOp {
    /// Upsert page metadata, body, chunks, aliases, and packed edges atomically.
    PutPage {
        /// Dense page slot.
        dense_slot: u32,
        /// Stable 53-bit page id.
        page_id: u64,
        /// Source namespace.
        source_id: String,
        /// Normalized page slug.
        slug: String,
        /// Page title.
        title: String,
        /// Page type tag.
        page_type: String,
        /// Uncompressed body text.
        body: String,
        /// Interned ACL policy ref.
        acl_ref: u32,
        /// Static public-world flag (`a11 F1`).
        is_public_world: bool,
        /// Optional owning member id (`GST-2346`).
        member_owner_id: Option<String>,
        /// Effective UTC microsecond timestamp.
        effective_date_us: i64,
        /// Monotonic page revision.
        revision: u64,
        /// Chunk payloads.
        chunks: Vec<WalChunkPayload>,
        /// Packed binary edge deltas for this page.
        edge_deltas: Vec<PackedEdgeDelta>,
        /// Optional idempotency key.
        request_id: Option<String>,
        /// Optional SHA-256 hex digest of canonical request payload.
        payload_sha256: Option<String>,
    },
    /// Soft-delete page (sets `deleted_at_us`; immediately masks lagging derived views).
    DeletePage {
        /// Dense page slot.
        dense_slot: u32,
        /// Stable page id.
        page_id: u64,
        /// UTC soft-delete timestamp.
        deleted_at_us: i64,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Irreversible hard purge (cascades chunks/links/facts; immediately masks lagging views).
    PurgePage {
        /// Dense page slot.
        dense_slot: u32,
        /// Stable page id.
        page_id: u64,
        /// UTC purge timestamp.
        purged_at_us: i64,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Update ACL policy definition or page->policy binding (bumps `policy_epoch`).
    UpdatePolicy {
        /// Target ACL policy ref.
        acl_ref: u32,
        /// Canonical JSON policy payload.
        policy_json: String,
        /// Whether this policy belongs to static `visible_world` (`a11 F1`).
        is_public_world: bool,
        /// Dense slots rebound to this policy.
        affected_slots: Vec<u32>,
        /// New monotonic `policy_epoch`.
        new_policy_epoch: u64,
    },
    /// Revoke a caller principal's grant or rule (bumps `caller_grant_epoch`).
    RevokeGrant {
        /// Revoked principal identifier.
        principal_id: String,
        /// Optional revoked rule id (`None` revokes all caller grants).
        revoked_rule_id: Option<String>,
        /// New monotonic `caller_grant_epoch`.
        new_caller_grant_epoch: u64,
        /// UTC revocation timestamp.
        revoked_at_us: i64,
    },
    /// Grant a caller principal access to an ACL policy ref (bumps `caller_grant_epoch`).
    GrantPrincipal {
        /// Granted principal identifier.
        principal_id: String,
        /// Target ACL policy ref.
        acl_ref: u32,
        /// New monotonic `caller_grant_epoch`.
        new_caller_grant_epoch: u64,
        /// UTC grant timestamp.
        granted_at_us: i64,
    },
    /// Standalone packed binary edge mutation batch (supports high-churn link contraction).
    MutateEdgesPacked {
        /// Compact 10-byte edge deltas.
        deltas: Vec<PackedEdgeDelta>,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Track 1 `1,024`-dim vector upsert (`vector_bytes = None` preserves keyword-only `NULL`-vector chunks).
    UpsertVectorChunk {
        /// Target chunk id.
        chunk_id: u64,
        /// Owning dense slot.
        dense_slot: u32,
        /// Registered vector space id.
        vector_space_id: u32,
        /// Quantized or FP16 payload (`None` = explicit `NULL`-vector keyword-only chunk).
        vector_bytes: Option<Vec<u8>>,
    },
    /// Structured assertion with valid-time `as-of` bounds and completeness header.
    AssertStructuredFact {
        /// Full structured assertion record.
        record: StructuredAssertionRecord,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Reserved Stage 2a `supersedes` DAG edge op.
    AddSupersedesEdge {
        /// Acyclic supersession edge.
        edge: SupersedesEdgeOp,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Fail-closed `B-privacy` fact withdrawal (PG v2 + legacy v1 + 16-hex prefix + `GST-2346`).
    WithdrawFact {
        /// Owning source namespace.
        source_id: String,
        /// `Some(slug)` scopes to one entity/member page; `None` = `"*"` (never reaches `memory/members/*`).
        subject: Option<String>,
        /// SHA-256 v2 normalized fingerprint.
        fingerprint_v2: [u8; 32],
        /// SHA-256 v1 normalized fingerprint.
        fingerprint_v1: [u8; 32],
        /// Optional legacy `#12087` 16-hex truncated struck prefix.
        legacy_prefix_16hex: Option<String>,
        /// UTC withdrawal timestamp.
        withdrawn_at_us: i64,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Hard irreversible fact purge tombstone (surfaces canonical `fact_purged`).
    PurgeFact {
        /// Owning source namespace.
        source_id: String,
        /// Entity or `None` (`"*"`).
        subject: Option<String>,
        /// SHA-256 v2 normalized fingerprint.
        fingerprint_v2: [u8; 32],
        /// Optional SHA-256 v1 normalized fingerprint for legacy records.
        #[cfg_attr(feature = "serde", serde(default))]
        fingerprint_v1: Option<[u8; 32]>,
        /// Optional legacy 16-hex truncated struck prefix.
        #[cfg_attr(feature = "serde", serde(default))]
        legacy_prefix_16hex: Option<String>,
        /// UTC purge timestamp.
        purged_at_us: i64,
        /// Optional idempotency key.
        request_id: Option<String>,
    },
    /// Two-axis completeness and batch-coverage receipt record.
    RecordCompletenessCheckpoint {
        /// Owning source namespace.
        source_id: String,
        /// Validated two-axis completeness header.
        header: TwoAxisCompletenessHeader,
    },
    /// Records derived-view watermark advancement (optimization checkpoint only; WAL remains SoR).
    CheckpointMarker {
        /// Derived view whose watermark advanced.
        view: DerivedViewKind,
        /// Highest LSN durably materialized in `view`.
        applied_lsn: Lsn,
        /// Monotonic manifest generation number.
        manifest_gen: u64,
    },
    /// Durable v355 authoritative domain state mutation committed atomically in the single-LSN WAL.
    V355Mutation {
        /// Optional idempotency request identifier.
        request_id: Option<String>,
        /// Canonical JSON payload for the v355 domain mutation.
        payload_json: String,
    },
}

// ============================================================================
// 7. ConsistentSnapshot(checkpoint_lsn, durable_wal_tail) & WalTailMask
// ============================================================================

/// Uncommitted policy override held in `WalTailMask` for `checkpoint_lsn < lsn <= durable_lsn`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalPolicyOverride {
    /// New ACL ref active at `lsn`.
    pub acl_ref: u32,
    /// Updated static public-world flag (`a11 F1`).
    pub is_public_world: bool,
    /// LSN at which the policy change committed in WAL.
    pub lsn: Lsn,
}

/// Uncommitted ACL-rule policy override held in `WalTailMask` for `acl_ref` updates
/// that affect already-checkpointed pages even when `affected_slots` is empty.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalAclPolicyOverride {
    /// Updated canonical ACL rule JSON.
    pub policy_json: String,
    /// Updated static public-world flag.
    pub is_public_world: bool,
    /// LSN at which the policy change committed in WAL.
    pub lsn: Lsn,
}

/// Uncommitted fact withdrawal or purge held in `WalTailMask`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalWithdrawalEntry {
    /// Source namespace.
    pub source_id: String,
    /// `Some(slug)` or `None` (`"*"`).
    pub subject: Option<String>,
    /// SHA-256 v2 fingerprint.
    pub fingerprint_v2: [u8; 32],
    /// Optional SHA-256 v1 fingerprint (present for legacy v1 records; never zero-filled).
    #[cfg_attr(feature = "serde", serde(default))]
    pub fingerprint_v1: Option<[u8; 32]>,
    /// Optional legacy 16-hex truncated struck prefix.
    #[cfg_attr(feature = "serde", serde(default))]
    pub legacy_prefix_16hex: Option<String>,
    /// True for irreversible `PurgeFact`, false for `WithdrawFact`.
    pub is_purge: bool,
    /// LSN at which this withdrawal/purge committed in WAL.
    pub lsn: Lsn,
}

/// Pre-ranking mask computed strictly over committed WAL frames in `(checkpoint_lsn, durable_lsn]`.
///
/// INVARIANT: Every reader MUST apply `WalTailMask` BEFORE BM25/vector scoring, IDF subtraction,
/// graph edge traversal, or fact aggregation so lagging derived views NEVER leak uncommitted
/// deletes, purges, ACL/grant revocations, or withdrawals.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalTailMask {
    /// Slots soft-deleted or hard-purged in `wal_tail` (shadowed out of every older view).
    pub deleted_or_purged_slots: BTreeSet<u32>,
    /// Slots upserted/edited in `wal_tail` mapped to their latest WAL LSN (shadows older tiers).
    pub shadowed_slots: BTreeMap<u32, Lsn>,
    /// Slots whose ACL policy changed in `wal_tail`.
    pub policy_overrides: BTreeMap<u32, WalPolicyOverride>,
    /// ACL-ref-level policy updates in `wal_tail` (masks already-checkpointed pages bound to `acl_ref`).
    #[cfg_attr(feature = "serde", serde(default))]
    pub acl_policy_overrides: BTreeMap<u32, WalAclPolicyOverride>,
    /// Principals whose grants were blanket-revoked in `wal_tail` mapped to `caller_grant_epoch`.
    pub revoked_principals: BTreeMap<String, u64>,
    /// Per-rule grants revoked in `wal_tail` mapped to `caller_grant_epoch`.
    #[cfg_attr(feature = "serde", serde(default))]
    pub revoked_rule_grants: BTreeMap<(String, u32), u64>,
    /// Per-rule grants explicitly re-granted in `wal_tail` after a revocation, mapped to `caller_grant_epoch`.
    #[cfg_attr(feature = "serde", serde(default))]
    pub regranted_rule_grants: BTreeMap<(String, u32), u64>,
    /// Facts withdrawn or purged in `wal_tail`.
    pub fact_tombstones: Vec<WalWithdrawalEntry>,
    /// Packed edge deltas committed in `wal_tail`.
    pub edge_deltas: Vec<PackedEdgeDelta>,
}

impl WalTailMask {
    fn principal_alias(principal_id: &str) -> String {
        if let Some(bare) = principal_id.strip_prefix("member:") {
            bare.to_string()
        } else {
            format!("member:{principal_id}")
        }
    }

    /// Returns `true` iff `dense_slot` is deleted, purged, or superseded by a newer WAL op.
    #[inline]
    pub fn is_older_view_slot_masked(&self, dense_slot: u32) -> bool {
        self.deleted_or_purged_slots.contains(&dense_slot)
            || self.shadowed_slots.contains_key(&dense_slot)
    }

    /// Returns `true` iff `dense_slot` was deleted or purged in `wal_tail`.
    #[inline]
    pub fn is_deleted_or_purged(&self, dense_slot: u32) -> bool {
        self.deleted_or_purged_slots.contains(&dense_slot)
    }

    /// Returns `true` iff `principal_id` (or its `member:` alias) has ANY blanket or per-rule
    /// revocation at or after `cached_grant_epoch`.
    pub fn is_principal_revoked_since(&self, principal_id: &str, cached_grant_epoch: u64) -> bool {
        let alias = Self::principal_alias(principal_id);
        let blanket = self
            .revoked_principals
            .get(principal_id)
            .is_some_and(|&rev_epoch| rev_epoch >= cached_grant_epoch)
            || self
                .revoked_principals
                .get(&alias)
                .is_some_and(|&rev_epoch| rev_epoch >= cached_grant_epoch);
        if blanket {
            return true;
        }
        self.revoked_rule_grants.iter().any(|((p, _), &rev_epoch)| {
            rev_epoch >= cached_grant_epoch && (p == principal_id || p == &alias)
        })
    }

    /// Returns `true` iff `(principal_id, acl_ref)` is revoked at or after `cached_grant_epoch`
    /// and has not been explicitly re-granted at a strictly higher epoch.
    pub fn is_rule_grant_revoked_since(
        &self,
        principal_id: &str,
        acl_ref: u32,
        cached_grant_epoch: u64,
    ) -> bool {
        let alias = Self::principal_alias(principal_id);
        let max_regrant = self
            .regranted_rule_grants
            .get(&(principal_id.to_string(), acl_ref))
            .copied()
            .into_iter()
            .chain(self.regranted_rule_grants.get(&(alias.clone(), acl_ref)).copied())
            .max();
        let max_blanket_revoke = self
            .revoked_principals
            .get(principal_id)
            .copied()
            .into_iter()
            .chain(self.revoked_principals.get(&alias).copied())
            .max();
        let max_rule_revoke = self
            .revoked_rule_grants
            .get(&(principal_id.to_string(), acl_ref))
            .copied()
            .into_iter()
            .chain(self.revoked_rule_grants.get(&(alias, acl_ref)).copied())
            .max();
        let max_revoke = max_blanket_revoke.into_iter().chain(max_rule_revoke).max();
        match max_revoke {
            Some(rev_epoch) if rev_epoch >= cached_grant_epoch => {
                !max_regrant.is_some_and(|rg| rg > rev_epoch)
            }
            _ => false,
        }
    }

    /// Resolves the effective `(acl_ref, is_public_world, optional_policy_json)` override for a
    /// page slot whose checkpointed ACL ref is `checkpoint_acl_ref`.
    pub fn resolve_policy_override(
        &self,
        dense_slot: u32,
        checkpoint_acl_ref: u32,
    ) -> Option<(u32, bool, Option<&str>)> {
        let slot_ov = self.policy_overrides.get(&dense_slot);
        let effective_acl_ref = slot_ov.map_or(checkpoint_acl_ref, |ov| ov.acl_ref);
        let acl_ov = self
            .acl_policy_overrides
            .get(&effective_acl_ref)
            .filter(|a| effective_acl_ref != 0 || !a.is_public_world);
        match (slot_ov, acl_ov) {
            (Some(s), Some(a)) => {
                let effective_public = if a.lsn >= s.lsn {
                    a.is_public_world
                } else {
                    s.is_public_world && a.is_public_world
                };
                Some((effective_acl_ref, effective_public, Some(a.policy_json.as_str())))
            }
            (Some(s), None) => Some((s.acl_ref, s.is_public_world, None)),
            (None, Some(a)) => Some((
                effective_acl_ref,
                a.is_public_world,
                Some(a.policy_json.as_str()),
            )),
            (None, None) => None,
        }
    }
}

/// Atomic read coordinate shared by ALL readers (`search`, `get_page`, `get_backlinks`,
/// `write-request`, `--readonly`, `export`, `backup`).
///
/// `checkpoint_lsn` is read inside the same checkpoint read transaction; `durable_lsn` is captured
/// at snapshot open and strictly satisfies `checkpoint_lsn <= durable_lsn`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct ConsistentSnapshot {
    /// Highest LSN materialized in the pinned checkpoint read transaction.
    pub checkpoint_lsn: Lsn,
    /// Highest synchronously durable (`FullSync`) WAL LSN visible to this snapshot.
    pub durable_lsn: Lsn,
    /// Monotonic ACL policy epoch at `durable_lsn` (cache key part 1).
    pub policy_epoch: u64,
    /// Monotonic caller-grant revocation epoch at `durable_lsn` (cache key part 2).
    pub caller_grant_epoch: u64,
    /// Pre-ranking mask covering `(checkpoint_lsn, durable_lsn]`.
    pub wal_tail_mask: WalTailMask,
}

impl ConsistentSnapshot {
    /// Validates monotonic snapshot bounds (`checkpoint_lsn <= durable_lsn`).
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.checkpoint_lsn > self.durable_lsn {
            return Err(ContractError::LsnDiscontinuity {
                expected: self.durable_lsn,
                found: self.checkpoint_lsn,
            });
        }
        Ok(())
    }

    /// Composite cache key for any per-caller allow-set bitmap cache (prevents stale revocations).
    #[inline]
    pub const fn acl_cache_epoch_key(&self) -> (u64, u64) {
        (self.policy_epoch, self.caller_grant_epoch)
    }
}

// ============================================================================
// 8. Bounded WAL Retention (`max_wal_retain_bytes`) & Consumer Slot Registry
// ============================================================================

/// Registered WAL consumer kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum WalConsumerKind {
    /// Primary storage/index checkpointer (pinned; advances `checkpoint_lsn`).
    IndexCheckpointer,
    /// Streaming AEAD incremental backup shipper.
    AeadBackupShipper,
    /// Continuous reverse-changelog shipper to standby PG16.
    ReversePgTailShipper,
    /// External `--readonly` tailing reader.
    ReadOnlyReader,
}

/// Lifecycle state of one WAL retention slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum WalConsumerState {
    /// Consumer is actively tailing WAL within `max_wal_retain_bytes`.
    Active {
        /// Last LSN acknowledged by this consumer.
        acked_lsn: Lsn,
        /// Last heartbeat timestamp in UTC microseconds.
        last_heartbeat_us: i64,
    },
    /// Consumer lagged past `max_wal_retain_bytes`; WAL segments were reclaimed so writers never wedge.
    /// Consumer MUST perform a clean `ConsistentSnapshot` resync before resuming WAL tailing.
    EvictedRequiresSnapshotResync {
        /// Consumer's stale `acked_lsn` at eviction time.
        evicted_at_lsn: Lsn,
        /// New retained WAL floor LSN after reclamation.
        new_wal_floor_lsn: Lsn,
        /// UTC eviction timestamp.
        evicted_at_us: i64,
    },
}

/// Consumer retention slot record.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalConsumerSlot {
    /// Stable consumer slot name (e.g., `"reverse-pg-standby"`).
    pub consumer_id: String,
    /// Consumer role.
    pub kind: WalConsumerKind,
    /// Current active or evicted state.
    pub state: WalConsumerState,
}

/// Metadata for one closed or active WAL segment used by retention enforcement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WalSegmentInfo {
    /// Monotonic segment id.
    pub segment_id: u64,
    /// First LSN in segment.
    pub first_lsn: Lsn,
    /// Last LSN in segment (for closed segments).
    pub last_lsn: Lsn,
    /// Physical bytes allocated on disk.
    pub bytes_on_disk: u64,
    /// True iff this segment is sealed (no longer active for appends).
    pub sealed: bool,
}

/// Enforces `max_wal_retain_bytes` by evicting the laggiest non-checkpoint consumers and
/// returning the list of sealed segment IDs strictly below `checkpoint_lsn` eligible for reclamation.
///
/// INVARIANT: Writers NEVER fail or block because a backup, reverse-PG, or RO consumer stalled.
pub fn enforce_wal_retention_cap(
    max_wal_retain_bytes: u64,
    checkpoint_lsn: Lsn,
    now_us: i64,
    segments: &[WalSegmentInfo],
    consumers: &mut [WalConsumerSlot],
) -> Vec<u64> {
    let mut total_bytes: u64 = segments.iter().map(|s| s.bytes_on_disk).sum();
    let mut reclaimable_segments: Vec<u64> = Vec::new();

    // Candidate sealed segments already durably reflected in checkpoint_lsn.
    let mut sorted_segs: Vec<WalSegmentInfo> = segments.to_vec();
    sorted_segs.sort_by_key(|s| s.segment_id);

    let mut max_reclaimed_last_lsn: Option<Lsn> = None;

    for seg in &sorted_segs {
        if !seg.sealed || seg.last_lsn > checkpoint_lsn {
            break;
        }
        // Check whether any active non-checkpoint consumer still pins this segment.
        let pinned_by_active = consumers.iter().any(|c| {
            c.kind != WalConsumerKind::IndexCheckpointer
                && matches!(c.state, WalConsumerState::Active { acked_lsn, .. } if acked_lsn < seg.last_lsn)
        });

        if !pinned_by_active {
            reclaimable_segments.push(seg.segment_id);
            max_reclaimed_last_lsn = Some(
                max_reclaimed_last_lsn.map_or(seg.last_lsn, |cur| cur.max(seg.last_lsn)),
            );
            total_bytes = total_bytes.saturating_sub(seg.bytes_on_disk);
        } else if total_bytes > max_wal_retain_bytes {
            // Over retention cap: evict every active non-checkpoint consumer pinning this segment
            // so writers never fill disk; evicted consumers cleanly fall back to snapshot resync.
            let new_floor = seg.last_lsn.checked_add(1).unwrap_or(seg.last_lsn);
            for c in consumers.iter_mut() {
                if c.kind != WalConsumerKind::IndexCheckpointer
                    && let WalConsumerState::Active { acked_lsn, .. } = c.state
                    && acked_lsn < seg.last_lsn
                {
                    c.state = WalConsumerState::EvictedRequiresSnapshotResync {
                        evicted_at_lsn: acked_lsn,
                        new_wal_floor_lsn: new_floor,
                        evicted_at_us: now_us,
                    };
                }
            }
            reclaimable_segments.push(seg.segment_id);
            max_reclaimed_last_lsn = Some(
                max_reclaimed_last_lsn.map_or(seg.last_lsn, |cur| cur.max(seg.last_lsn)),
            );
            total_bytes = total_bytes.saturating_sub(seg.bytes_on_disk);
        } else {
            // Segment is pinned and total WAL size is within cap; stop so reclamation stays a strict prefix.
            break;
        }
    }

    // Advance new_wal_floor_lsn on all evicted consumers to the exact post-reclamation WAL floor
    // so no consumer attempts to resume inside an already-reclaimed segment range.
    if let Some(last_reclaimed) = max_reclaimed_last_lsn {
        let final_floor = last_reclaimed.checked_add(1).unwrap_or(last_reclaimed);
        for c in consumers.iter_mut() {
            if let WalConsumerState::EvictedRequiresSnapshotResync {
                new_wal_floor_lsn, ..
            } = &mut c.state
                && *new_wal_floor_lsn < final_floor
            {
                *new_wal_floor_lsn = final_floor;
            }
        }
    }

    reclaimable_segments
}

// ============================================================================
// 9. `write-request` Wire Contract (`status: "committed"` + optional `checkpoint_state`)
// ============================================================================

/// Canonical `write-request` status preserving backward compatibility with v1 clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum WriteRequestStatus {
    /// Durably committed in WAL (and optionally checkpointed).
    Committed,
    /// Accepted and still pending execution.
    Pending,
    /// Unknown request id (never committed).
    NotFound,
    /// Outcome indeterminate (e.g., `FullSync` EIO poisoning; caller must reconcile).
    Unknown,
}

/// Optional checkpoint progression state for committed write requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum CheckpointState {
    /// Durably flushed (`FullSync`) in the preallocated WAL; visible via `ConsistentSnapshot`,
    /// not yet folded into the `redb`/derived checkpoint.
    WalDurable,
    /// Folded into the materialized checkpoint (`lsn <= checkpoint_lsn`).
    Checkpointed,
}

/// Wire receipt returned by `gbrain-next write-request <id>` / MCP `get_write_request`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WriteRequestReceiptV2 {
    /// Client or server-generated idempotency key.
    pub request_id: String,
    /// Backward-compatible status (`"committed"` once WAL-durable).
    pub status: WriteRequestStatus,
    /// Optional monotonic commit epoch / LSN alias for v1 clients.
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub epoch: Option<u64>,
    /// Optional exact WAL LSN for v2 clients.
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub lsn: Option<Lsn>,
    /// Optional checkpoint state (`"wal_durable"` | `"checkpointed"`).
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub checkpoint_state: Option<CheckpointState>,
    /// Optional canonical payload SHA-256 hex digest.
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub payload_sha256: Option<String>,
    /// Optional UTC microsecond commit timestamp.
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub committed_at_us: Option<i64>,
}

// ============================================================================
// 10. Unified `DurableFs` Trait & 6 Mandatory Crash-Boundary Failpoints
// ============================================================================

/// The 6 mandatory failpoint-synchronized Linux `SIGKILL` crash boundaries (`S/R-3`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum CrashFailpoint {
    /// Boundary 1: WAL batch frame written to page cache, BEFORE `full_sync_file`.
    PreWalFsync,
    /// Boundary 2: WAL `full_sync_file` completed, BEFORE returning ack / checkpointing.
    PostWalFsyncPreAck,
    /// Boundary 3: New merged BM25/derived segment written to temp file, BEFORE `full_sync_file`.
    PreSegmentFsync,
    /// Boundary 4: New segment `full_sync_file` completed, BEFORE atomic `rename` into place.
    PreSegmentRename,
    /// Boundary 5: `CURRENT.tmp` written & synced, BEFORE atomic `rename` to `CURRENT` + `sync_dir`.
    PreCurrentRename,
    /// Boundary 6: `CURRENT` renamed & dir-synced, BEFORE unlinking superseded old segments.
    PreOldSegmentUnlink,
}

impl CrashFailpoint {
    /// All 6 mandatory crash boundaries in canonical verification order.
    pub const ALL: [Self; 6] = [
        Self::PreWalFsync,
        Self::PostWalFsyncPreAck,
        Self::PreSegmentFsync,
        Self::PreSegmentRename,
        Self::PreCurrentRename,
        Self::PreOldSegmentUnlink,
    ];

    /// Stable snake_case identifier used by failpoint env/IPC hooks and JSON receipts.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PreWalFsync => "pre_wal_fsync",
            Self::PostWalFsyncPreAck => "post_wal_fsync_pre_ack",
            Self::PreSegmentFsync => "pre_segment_fsync",
            Self::PreSegmentRename => "pre_segment_rename",
            Self::PreCurrentRename => "pre_current_rename",
            Self::PreOldSegmentUnlink => "pre_old_segment_unlink",
        }
    }
}

/// Unified durable filesystem abstraction co-clocked across real OS (`OsDurableFs`) and
/// deterministic power-loss simulation (`SimDiskFs`).
///
/// INVARIANT: `full_sync_file` MUST NEVER swallow `ENOTSUP` / `EOPNOTSUPP` / `EINVAL` / `ENOTTY`.
pub trait DurableFs: Send + Sync {
    /// Creates or opens a file preallocated to `size_bytes` (`fallocate` or zero-fill).
    fn preallocate_file(&self, rel_path: &Path, size_bytes: u64) -> io::Result<()>;

    /// Positional write at `offset` (does NOT imply durability until `full_sync_file`).
    fn write_at(&self, rel_path: &Path, offset: u64, data: &[u8]) -> io::Result<()>;

    /// Positional read at `offset` into `buf`, returning exact bytes read.
    fn read_at(&self, rel_path: &Path, offset: u64, buf: &mut [u8]) -> io::Result<usize>;

    /// Reads the entire file into a `Vec<u8>`.
    fn read_all(&self, rel_path: &Path) -> io::Result<Vec<u8>>;

    /// Truncates or extends a file to `len` bytes.
    fn set_len(&self, rel_path: &Path, len: u64) -> io::Result<()>;

    /// Returns current file length in bytes.
    fn file_len(&self, rel_path: &Path) -> io::Result<u64>;

    /// Strict no-fallback file durability flush (`F_FULLFSYNC` on Apple, `fdatasync` on Linux).
    /// MUST NEVER swallow `ENOTSUP`.
    fn full_sync_file(&self, rel_path: &Path) -> io::Result<()>;

    /// Durable directory metadata flush (`fsync(dir)`).
    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()>;

    /// Atomic POSIX rename within the store root.
    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()>;

    /// Unlinks a file within the store root.
    fn remove_file(&self, rel_path: &Path) -> io::Result<()>;

    /// Lists entry filenames inside `rel_dir`.
    fn list_dir(&self, rel_dir: &Path) -> io::Result<Vec<String>>;

    /// Returns `true` iff `rel_path` exists.
    fn exists(&self, rel_path: &Path) -> bool;

    /// Evicts any cached open file descriptor for `rel_path` (for example when sealing a WAL segment).
    fn evict_cached_fd(&self, _rel_path: &Path) {}

    /// Atomically writes a `0600` marker file (`temp + chmod 0600 + full_sync_file + rename + sync_dir`).
    fn write_atomic_0600(&self, rel_path: &Path, data: &[u8]) -> io::Result<()> {
        static NEXT_ATOMIC_SEQ: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(1);
        let seq = NEXT_ATOMIC_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp_name = format!(
            ".{}.tmp.{}.{seq}",
            rel_path.file_name().and_then(|s| s.to_str()).unwrap_or("tmp"),
            std::process::id()
        );
        let tmp_rel = rel_path.with_file_name(tmp_name);
        let _ = self.remove_file(&tmp_rel);
        let res = (|| -> io::Result<()> {
            self.write_at(&tmp_rel, 0, data)?;
            self.full_sync_file(&tmp_rel)?;
            self.atomic_rename(&tmp_rel, rel_path)?;
            let parent_rel = rel_path.parent().unwrap_or_else(|| Path::new(""));
            self.sync_dir(parent_rel)?;
            Ok(())
        })();
        if res.is_err() {
            let _ = self.remove_file(&tmp_rel);
        }
        res
    }
}

// ============================================================================
// 11. Machine-Readable `S/R-1..S/R-4` Verdict Schema
// ============================================================================

/// Standard machine-readable kill-switch verdict record for external verification.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct SrVerdictRecord {
    /// Kill-switch id (`"S/R-1a"`, `"S/R-1b"`, `"S/R-2"`, `"S/R-3"`, `"S/R-4"`).
    pub kill_switch: String,
    /// Candidate engine identifier (`"2A"`, `"2B"`, `"3A"`, `"3B-SQLite"`, etc.).
    pub candidate: String,
    /// Exact measured metric name.
    pub metric: String,
    /// Measured numeric value.
    pub value: f64,
    /// Pre-frozen threshold value.
    pub threshold: f64,
    /// Unit string (`"KiB/write"`, `"count"`, `"ms"`, `"ratio"`).
    pub unit: String,
    /// Pass/fail verdict against pre-frozen threshold.
    pub pass: bool,
    /// Git SHA or isolated workspace build digest.
    pub engine_sha: String,
    /// Non-empty execution proof (W1 counter / query count / crash count).
    pub proof_of_execution: String,
    /// Host CPU/RAM/OS/disk fingerprint.
    pub hardware_fingerprint: String,
    /// Observed cgroup limits string.
    pub cgroup_limits: String,
    /// Deterministic PRNG seed.
    pub seed: u64,
    /// Mandatory W1 positive-control proof (`true` iff positive control fired as expected).
    pub positive_control_fired: bool,
}

// ============================================================================
// 12. Orthogonal 2D Link Identity & Non-Widening Deletion Selector
// ============================================================================

/// Non-empty, non-whitespace-only UTF-8 string validated on construction and deserialization.
///
/// Rejects empty strings, whitespace-only strings, and embedded NUL bytes fail-closed so
/// callers cannot silently widen a narrow selector or collapse provenance keys.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(try_from = "String", into = "String"))]
pub struct NonEmptyString(String);

impl NonEmptyString {
    /// Validates and constructs a `NonEmptyString`.
    pub fn new(value: impl Into<String>) -> Result<Self, ContractError> {
        let s = value.into();
        if s.is_empty() || s.trim().is_empty() {
            return Err(ContractError::InvalidArgument(
                "value must be non-empty and not whitespace-only",
            ));
        }
        if s.as_bytes().contains(&0) {
            return Err(ContractError::InvalidArgument(
                "value must not contain NUL bytes",
            ));
        }
        Ok(Self(s))
    }

    /// Borrows the validated string slice.
    #[inline]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for NonEmptyString {
    type Error = ContractError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<NonEmptyString> for String {
    fn from(value: NonEmptyString) -> Self {
        value.0
    }
}

impl AsRef<str> for NonEmptyString {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for NonEmptyString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// First orthogonal dimension of link deletion: filter on `link_type`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(
    feature = "serde",
    serde(tag = "kind", content = "value", rename_all = "snake_case")
)]
pub enum LinkTypeFilter {
    /// Matches every link type (both typed and untyped).
    AllTypes,
    /// Matches only explicitly untyped links (`link_type == ""`).
    UntypedOnly,
    /// Matches only links with this exact non-empty `link_type`.
    Exact(NonEmptyString),
}

impl LinkTypeFilter {
    /// Parses a raw optional `link_type` selector without widening.
    ///
    /// - `None` -> `AllTypes`
    /// - `Some("")` -> `UntypedOnly` (NEVER widened to `AllTypes` or coerced to `"relates_to"`)
    /// - `Some(whitespace)` -> fail-closed `Err`
    /// - `Some(non_empty)` -> `Exact`
    pub fn from_optional_raw(raw: Option<&str>) -> Result<Self, ContractError> {
        match raw {
            None => Ok(Self::AllTypes),
            Some("") => Ok(Self::UntypedOnly),
            Some(s) => NonEmptyString::new(s).map(Self::Exact),
        }
    }

    /// Returns `true` iff `candidate_link_type` matches this filter.
    #[inline]
    pub fn matches(&self, candidate_link_type: &str) -> bool {
        match self {
            Self::AllTypes => true,
            Self::UntypedOnly => candidate_link_type.is_empty(),
            Self::Exact(expected) => candidate_link_type == expected.as_str(),
        }
    }
}

/// Second orthogonal dimension of link deletion: filter on provenance (`link_source`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(
    feature = "serde",
    serde(tag = "kind", content = "value", rename_all = "snake_case")
)]
pub enum LinkSourceFilter {
    /// Matches links regardless of provenance (`link_source`).
    AnySource,
    /// Matches only links carrying this exact non-empty provenance (`link_source`).
    Exact(NonEmptyString),
}

impl LinkSourceFilter {
    /// Parses a raw optional `provenance` (`link_source`) selector fail-closed.
    ///
    /// - `None` -> `AnySource`
    /// - `Some("")` or whitespace-only -> fail-closed `Err` (NEVER widened to `AnySource`)
    /// - `Some(non_empty)` -> `Exact`
    pub fn from_optional_raw(raw: Option<&str>) -> Result<Self, ContractError> {
        match raw {
            None => Ok(Self::AnySource),
            Some(s) => NonEmptyString::new(s).map(Self::Exact),
        }
    }

    /// Returns `true` iff `candidate_provenance` matches this filter.
    #[inline]
    pub fn matches(&self, candidate_provenance: &str) -> bool {
        match self {
            Self::AnySource => true,
            Self::Exact(expected) => candidate_provenance == expected.as_str(),
        }
    }
}

/// Orthogonal 2D link deletion selector: `LinkTypeFilter x LinkSourceFilter`.
///
/// Invariant: a narrow deletion request MUST NEVER silently become a broader deletion.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct LinkDeleteSelector {
    /// Link-type constraint (`AllTypes`, `UntypedOnly`, or `Exact`).
    pub link_type: LinkTypeFilter,
    /// Provenance (`link_source`) constraint (`AnySource` or `Exact`).
    pub provenance: LinkSourceFilter,
}

impl LinkDeleteSelector {
    /// Parses both orthogonal dimensions from raw optional strings fail-closed.
    ///
    /// When both dimensions are unconstrained (`(AllTypes, AnySource)`), `allow_unscoped_bulk`
    /// MUST be `true` or construction fails closed.
    pub fn from_raw(
        link_type: Option<&str>,
        provenance: Option<&str>,
        allow_unscoped_bulk: bool,
    ) -> Result<Self, ContractError> {
        let sel = Self {
            link_type: LinkTypeFilter::from_optional_raw(link_type)?,
            provenance: LinkSourceFilter::from_optional_raw(provenance)?,
        };
        if sel.is_unscoped_bulk() && !allow_unscoped_bulk {
            return Err(ContractError::InvalidArgument(
                "unscoped bulk link deletion requires explicit confirmation",
            ));
        }
        Ok(sel)
    }

    /// Explicit selector matching every link between a pair across all types and provenances.
    pub const fn all_between_pair() -> Self {
        Self {
            link_type: LinkTypeFilter::AllTypes,
            provenance: LinkSourceFilter::AnySource,
        }
    }

    /// Selector matching an exact `(link_type, provenance)` pair.
    pub fn exact(
        link_type: impl Into<String>,
        provenance: impl Into<String>,
    ) -> Result<Self, ContractError> {
        Ok(Self {
            link_type: LinkTypeFilter::Exact(NonEmptyString::new(link_type)?),
            provenance: LinkSourceFilter::Exact(NonEmptyString::new(provenance)?),
        })
    }

    /// Selector matching untyped (`""`) links from a specific provenance.
    pub fn untyped_with_provenance(
        provenance: impl Into<String>,
    ) -> Result<Self, ContractError> {
        Ok(Self {
            link_type: LinkTypeFilter::UntypedOnly,
            provenance: LinkSourceFilter::Exact(NonEmptyString::new(provenance)?),
        })
    }

    /// Returns `true` iff both dimensions are unconstrained wildcards.
    #[inline]
    pub const fn is_unscoped_bulk(&self) -> bool {
        matches!(
            (&self.link_type, &self.provenance),
            (LinkTypeFilter::AllTypes, LinkSourceFilter::AnySource)
        )
    }

    /// Conjunctive 2D predicate evaluated on a stored link's `(link_type, provenance)`.
    #[inline]
    pub fn matches(&self, candidate_link_type: &str, candidate_provenance: &str) -> bool {
        self.link_type.matches(candidate_link_type)
            && self.provenance.matches(candidate_provenance)
    }
}

/// Full 2D link identity key `(src_slot, dst_slot, link_type, provenance)`.
///
/// Two links between the same page pair with distinct `provenance` values are distinct records;
/// removing one provenance preserves any sibling provenance and its projected graph edge.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct LinkIdentity {
    /// Source page dense slot.
    pub src_slot: u32,
    /// Destination page dense slot.
    pub dst_slot: u32,
    /// Canonical link type (`""` for explicitly untyped links).
    pub link_type: String,
    /// Non-empty link provenance (`link_source`, e.g., `"manual"`, `"auto"`).
    pub provenance: NonEmptyString,
}

impl LinkIdentity {
    /// Validates and constructs a 2D `LinkIdentity`.
    ///
    /// `link_type` may be `""` (explicitly untyped) or non-empty non-whitespace;
    /// whitespace-only `link_type` and empty/whitespace `provenance` fail closed.
    pub fn new(
        src_slot: u32,
        dst_slot: u32,
        link_type: impl Into<String>,
        provenance: impl Into<String>,
    ) -> Result<Self, ContractError> {
        let lt = link_type.into();
        if !lt.is_empty() {
            let _ = NonEmptyString::new(lt.clone())?;
        }
        let prov = NonEmptyString::new(provenance)?;
        Ok(Self {
            src_slot,
            dst_slot,
            link_type: lt,
            provenance: prov,
        })
    }

    /// Maps this link's `link_type` onto the compact CSR projection `LinkKind`.
    #[inline]
    pub fn csr_kind(&self) -> LinkKind {
        link_kind_for_type(&self.link_type)
    }
}

/// Maps a canonical `link_type` string onto its compact CSR projection `LinkKind`.
#[inline]
pub fn link_kind_for_type(link_type: &str) -> LinkKind {
    match link_type {
        "wikilink" | "wiki_link" => LinkKind::WikiLink,
        "mentions" | "mention" => LinkKind::Mention,
        "relates_to" => LinkKind::RelatesTo,
        "supersedes" => LinkKind::Supersedes,
        _ => LinkKind::Other,
    }
}

// ============================================================================
// 13. Schema-to-Registry Completeness (Page-Dependent vs System Tables)
// ============================================================================

/// Stable 53-bit page identity key. Intentionally does NOT implement `NotPageKeyed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct PageId(pub u64);

/// Dense storage slot key for a page. Intentionally does NOT implement `NotPageKeyed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct DenseSlot(pub u32);

/// Canonical `(source_id, slug)` page lookup key. Intentionally does NOT implement `NotPageKeyed`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct PageKey {
    /// Owning source identifier.
    pub source_id: String,
    /// Normalized page slug.
    pub slug: String,
}

/// Marker trait for table key types that are strictly NOT page-keyed.
///
/// `PageId`, `DenseSlot`, and `PageKey` intentionally do NOT implement `NotPageKeyed`, so
/// `define_system_table!` rejects any page-keyed table at compile time:
///
/// ```compile_fail
/// use gbrain_contract::{define_system_table, PageId};
/// define_system_table!(
///     BAD_SYS_TABLE,
///     name = "bad_page_table",
///     key = PageId,
///     val = u64,
///     exempt_reason = "should not compile"
/// );
/// ```
pub trait NotPageKeyed {}

impl NotPageKeyed for () {}
impl NotPageKeyed for u32 {}
impl NotPageKeyed for u64 {}
impl NotPageKeyed for [u8; 16] {}
impl NotPageKeyed for String {}
impl NotPageKeyed for &'static str {}

/// Storage durability class separating authoritative page-dependent state from rebuildable caches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum TableClass {
    /// Authoritative user/domain state that MUST NEVER be silently dropped on move/merge.
    DurablePrimary,
    /// Rebuildable index, digest, staging, or derivation cache that MUST NEVER be blindly moved.
    DerivedCache,
}

/// Authoritative merge/cascade policy enforced for every page-dependent table family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum CascadePolicy {
    /// Transfer durable rows from source page to surviving target page atomically (with dedupe).
    TransferOnMerge,
    /// Refuse blind merge while rows are present until explicitly resolved.
    BlockMergeIfPresent,
    /// Invalidate and rebuild derived/cache rows from canonical state; never blindly row-move.
    RebuildableIndex,
}

/// Exhaustive enumeration of all page-dependent table families across canonical SQL (30 FK tables,
/// 39 FKs) and first-class structured facts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum DependentFamily {
    /// Structured page facts (origin/subject-bound; durable primary).
    Facts,
    /// Page timeline and dated event rows (`page_id`, `event_page_id`).
    TimelineEntries,
    /// Page tags (`page_id`).
    Tags,
    /// Page takes / editorial judgments (`page_id`).
    Takes,
    /// Structured raw JSON payloads attached to a page (`page_id`).
    RawData,
    /// Directed 2D links (`from_page_id`, `to_page_id`, `origin_page_id`).
    Links,
    /// Unresolved outbound link targets (`origin_page_id`).
    WantedLinks,
    /// Temporal link relationships (`from_page_id`, `to_page_id`).
    LinkRelationships,
    /// Temporal link transitions (`from_page_id`, `to_page_id`, `origin_page_id`).
    LinkTransitions,
    /// Pending link-edge proposals (`from_page_id`, `a_to_page_id`, `b_to_page_id`, `ending_to_page_id`).
    LinkEdgeProposals,
    /// Historical page versions (`page_id`).
    PageVersions,
    /// File attachments (`page_id`).
    Files,
    /// Canonical entity identity bindings (`page_id`).
    EntityIdentities,
    /// Guest provenance marks (`page_id`).
    GuestMarks,
    /// Guest promotion records (`guest_page_id`).
    GuestPromotions,
    /// Explicit sensitivity/label write guards (`page_id`).
    PageLabelGuards,
    /// Secret-store occurrence audit references (`page_id`).
    SecretStoreOccurrence,
    /// Synthesis evidence citations (`synthesis_page_id`).
    SynthesisEvidence,
    /// Derived text chunks and embeddings (`page_id`).
    ContentChunks,
    /// Derived chronicle extraction cursor (`page_id`).
    ChroniclePageState,
    /// Derived conversation publication watermark (`page_id`).
    ConversationPublicationClock,
    /// Derived atom extraction checkpoint (`page_id`).
    ExtractAtomsPageState,
    /// Derived segmented body manifest (`page_id`).
    PageBodyManifest,
    /// Transient in-flight write staging (`page_id`).
    PageBodyStagings,
    /// Derived per-page derivation spend counter (`page_id`).
    PageDerivationSpend,
    /// Derived per-page embedding budget state (`page_id`).
    PageEmbeddingBudget,
    /// Derived extraction worker state (`page_id`).
    PageExtractionState,
    /// Derived fact-reconciliation checkpoint (`page_id`).
    PageFactsReconcile,
    /// Derived mention-scanner state (`page_id`).
    PageMentionState,
    /// Derived per-segment derivation cache (`page_id`).
    PageSegmentDerivations,
    /// Derived page-view digest cache (`page_id`).
    PageViewDigests,
}

impl DependentFamily {
    /// Complete ordered list of every `DependentFamily` variant for bijection verification.
    pub const ALL: &'static [Self] = &[
        Self::Facts,
        Self::TimelineEntries,
        Self::Tags,
        Self::Takes,
        Self::RawData,
        Self::Links,
        Self::WantedLinks,
        Self::LinkRelationships,
        Self::LinkTransitions,
        Self::LinkEdgeProposals,
        Self::PageVersions,
        Self::Files,
        Self::EntityIdentities,
        Self::GuestMarks,
        Self::GuestPromotions,
        Self::PageLabelGuards,
        Self::SecretStoreOccurrence,
        Self::SynthesisEvidence,
        Self::ContentChunks,
        Self::ChroniclePageState,
        Self::ConversationPublicationClock,
        Self::ExtractAtomsPageState,
        Self::PageBodyManifest,
        Self::PageBodyStagings,
        Self::PageDerivationSpend,
        Self::PageEmbeddingBudget,
        Self::PageExtractionState,
        Self::PageFactsReconcile,
        Self::PageMentionState,
        Self::PageSegmentDerivations,
        Self::PageViewDigests,
    ];
}

/// Compile-time metadata descriptor for one registered page-dependent table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageDependentTableDescriptor {
    /// Canonical storage/SQL table name.
    pub table_name: &'static str,
    /// Dependent family enum variant bound to this table.
    pub family: DependentFamily,
    /// Authoritative vs derived/cache classification.
    pub class: TableClass,
    /// Merge/cascade policy (compile-time verified against `class`).
    pub policy: CascadePolicy,
    /// Foreign-key columns referencing `pages(id)` (empty for subject/slug-bound tables).
    pub fk_columns: &'static [&'static str],
}

/// Compile-time metadata descriptor for one non-page-keyed system table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SystemTableDescriptor {
    /// Canonical system table name.
    pub table_name: &'static str,
    /// Explicit rationale for exemption from page-dependent merge/cascade handling.
    pub exempt_reason: &'static str,
}

/// Declares a page-dependent storage table bound to an exhaustive `DependentFamily` variant
/// and compile-time checked `(TableClass, CascadePolicy)` pairing.
///
/// Compile-time invariant enforced by the macro:
/// - `TableClass::DurablePrimary` MUST use `TransferOnMerge` or `BlockMergeIfPresent` (never `RebuildableIndex`).
/// - `TableClass::DerivedCache` MUST use `RebuildableIndex` (never `TransferOnMerge`).
///
/// ```compile_fail
/// use gbrain_contract::{define_page_dependent_table, CascadePolicy, DependentFamily, PageId, TableClass};
/// define_page_dependent_table!(
///     BAD_DURABLE,
///     name = "facts",
///     key = PageId,
///     val = String,
///     family = DependentFamily::Facts,
///     class = TableClass::DurablePrimary,
///     policy = CascadePolicy::RebuildableIndex,
///     fk_columns = &[],
/// );
/// ```
///
/// ```compile_fail
/// use gbrain_contract::{define_page_dependent_table, CascadePolicy, DependentFamily, PageId, TableClass};
/// define_page_dependent_table!(
///     BAD_DERIVED,
///     name = "page_view_digests",
///     key = PageId,
///     val = String,
///     family = DependentFamily::PageViewDigests,
///     class = TableClass::DerivedCache,
///     policy = CascadePolicy::TransferOnMerge,
///     fk_columns = &["page_id"],
/// );
/// ```
#[macro_export]
macro_rules! define_page_dependent_table {
    (
        $vis:vis $ident:ident,
        name = $table_name:expr,
        key = $key_ty:ty,
        val = $val_ty:ty,
        family = $family:expr,
        class = $class:expr,
        policy = $policy:expr,
        fk_columns = $fk_cols:expr $(,)?
    ) => {
        const _: () = {
            let _class_policy_ok: bool = matches!(
                ($class, $policy),
                (
                    $crate::TableClass::DurablePrimary,
                    $crate::CascadePolicy::TransferOnMerge
                ) | (
                    $crate::TableClass::DurablePrimary,
                    $crate::CascadePolicy::BlockMergeIfPresent
                ) | (
                    $crate::TableClass::DerivedCache,
                    $crate::CascadePolicy::RebuildableIndex
                )
            );
            assert!(
                _class_policy_ok,
                "invalid (TableClass, CascadePolicy): DurablePrimary cannot be RebuildableIndex and DerivedCache cannot TransferOnMerge"
            );
            let _ = core::mem::size_of::<$key_ty>();
            let _ = core::mem::size_of::<$val_ty>();
        };

        $vis const $ident: $crate::PageDependentTableDescriptor =
            $crate::PageDependentTableDescriptor {
                table_name: $table_name,
                family: $family,
                class: $class,
                policy: $policy,
                fk_columns: $fk_cols,
            };
    };
}

/// Declares a non-page-keyed system table, statically asserting `KeyType: NotPageKeyed` so
/// `PageId`, `DenseSlot`, and `PageKey` tables can never masquerade as system tables.
#[macro_export]
macro_rules! define_system_table {
    (
        $vis:vis $ident:ident,
        name = $table_name:expr,
        key = $key_ty:ty,
        val = $val_ty:ty,
        exempt_reason = $reason:expr $(,)?
    ) => {
        const _: () = {
            const fn _assert_not_page_keyed<T: $crate::NotPageKeyed>() {}
            _assert_not_page_keyed::<$key_ty>();
            let _ = core::mem::size_of::<$val_ty>();
            assert!(!$reason.is_empty(), "system table exempt_reason must be non-empty");
        };

        $vis const $ident: $crate::SystemTableDescriptor = $crate::SystemTableDescriptor {
            table_name: $table_name,
            exempt_reason: $reason,
        };
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_and_batch_headers_roundtrip_and_detect_bitflip() {
        let uuid = [0xA5_u8; 16];
        let sh = WalSegmentHeader {
            version: WAL_VERSION,
            segment_id: 7,
            segment_size_bytes: DEFAULT_WAL_SEGMENT_BYTES,
            base_lsn: Lsn(1),
            store_uuid: uuid,
            flags: WAL_FLAG_PREALLOCATED,
        };
        let mut enc = sh.encode();
        assert_eq!(WalSegmentHeader::decode(&enc).unwrap(), sh);
        enc[15] ^= 0x01;
        assert!(matches!(
            WalSegmentHeader::decode(&enc),
            Err(ContractError::CrcMismatch(_))
        ));

        let payload = b"sample-wal-batch";
        let bh = WalBatchHeader {
            op_count: 3,
            first_lsn: Lsn(10),
            last_lsn: Lsn(12),
            prev_lsn: Lsn(9),
            tx_timestamp_us: 1_797_600_000_000_000,
            policy_epoch: 4,
            caller_grant_epoch: 2,
            payload_len: payload.len() as u32,
            payload_crc32c: crc32c(payload),
            flags: 0,
        };
        let mut benc = bh.encode().unwrap();
        assert_eq!(WalBatchHeader::decode(&benc).unwrap(), Some(bh));
        benc[40] ^= 0x80;
        assert!(matches!(
            WalBatchHeader::decode(&benc),
            Err(ContractError::CrcMismatch(_))
        ));
        assert_eq!(
            WalBatchHeader::decode(&[0_u8; WAL_BATCH_HEADER_BYTES]).unwrap(),
            None
        );
    }

    #[test]
    fn a_checksum_is_the_same_whatever_the_parts_it_was_made_of() {
        let bytes: Vec<u8> = (0..999_u32).map(|n| ((n * n) >> 3) as u8).collect();
        assert_eq!(crc32c(b"123456789"), 0xe306_9283);
        for cut in 0..40 {
            let one_by_one = bytes[cut..].iter().fold(0, |c, b| crc32c_update(c, &[*b]));
            assert_eq!(crc32c(&bytes[cut..]), one_by_one, "from {cut}");
        }
    }

    #[test]
    fn what_is_done_side_by_side_comes_back_in_order_and_an_error_ends_it() {
        let all = side_by_side(1000, |n| Ok::<_, ()>(n * 2)).unwrap();
        assert_eq!(all, (0..1000).map(|n| n * 2).collect::<Vec<_>>());
        assert_eq!(side_by_side(0, Ok::<_, ()>), Ok(Vec::new()));
        let done = AtomicUsize::new(0);
        let failed = side_by_side(1_000_000, |n| if n == 3 { Err("no") } else { Ok(done.fetch_add(1, Relaxed)) });
        assert_eq!(failed, Err("no"));
        assert!(done.load(Relaxed) < 1_000_000);
    }

    #[test]
    fn format_v2_fence_rejects_v1_and_roundtrips_v2() {
        let mut v1 = Vec::new();
        v1.extend_from_slice(STORE_FORMAT_MAGIC_V1);
        v1.extend_from_slice(&STORE_FORMAT_VERSION_V1.to_le_bytes());
        v1.extend_from_slice(&0_i64.to_le_bytes());
        assert!(matches!(
            StoreFormatV2Meta::decode(&v1),
            Err(ContractError::UnsupportedVersion {
                found: 1,
                expected: 2
            })
        ));

        let meta = StoreFormatV2Meta {
            format_version: STORE_FORMAT_VERSION,
            segment_manifest_version: SEGMENT_MANIFEST_VERSION,
            store_uuid: [0x42; 16],
            created_at_us: 123_456,
            upgraded_from_v1_at_us: 0,
            withdrawal_backfill_completed: true,
        };
        let bytes = meta.encode();
        assert_eq!(StoreFormatV2Meta::decode(&bytes).unwrap(), meta);
    }

    #[test]
    fn wal_retention_cap_evicts_stalled_consumer_and_reclaims_segments() {
        let segs = vec![
            WalSegmentInfo {
                segment_id: 1,
                first_lsn: Lsn(1),
                last_lsn: Lsn(100),
                bytes_on_disk: 64 * 1024 * 1024,
                sealed: true,
            },
            WalSegmentInfo {
                segment_id: 2,
                first_lsn: Lsn(101),
                last_lsn: Lsn(200),
                bytes_on_disk: 64 * 1024 * 1024,
                sealed: true,
            },
            WalSegmentInfo {
                segment_id: 3,
                first_lsn: Lsn(201),
                last_lsn: Lsn(250),
                bytes_on_disk: 64 * 1024 * 1024,
                sealed: false,
            },
        ];
        let mut consumers = vec![
            WalConsumerSlot {
                consumer_id: "checkpointer".into(),
                kind: WalConsumerKind::IndexCheckpointer,
                state: WalConsumerState::Active {
                    acked_lsn: Lsn(200),
                    last_heartbeat_us: 1000,
                },
            },
            WalConsumerSlot {
                consumer_id: "stalled-backup".into(),
                kind: WalConsumerKind::AeadBackupShipper,
                state: WalConsumerState::Active {
                    acked_lsn: Lsn(10),
                    last_heartbeat_us: 500,
                },
            },
        ];
        let reclaimed = enforce_wal_retention_cap(
            128 * 1024 * 1024,
            Lsn(200),
            2000,
            &segs,
            &mut consumers,
        );
        assert_eq!(reclaimed, vec![1, 2]);
        assert!(matches!(
            consumers[1].state,
            WalConsumerState::EvictedRequiresSnapshotResync {
                evicted_at_lsn: Lsn(10),
                new_wal_floor_lsn: Lsn(201),
                ..
            }
        ));
    }

    #[test]
    fn two_axis_completeness_rejects_w34_partial_batch_as_complete() {
        let bad = TwoAxisCompletenessHeader {
            structured_evidence_completeness: true,
            originating_document_completeness: true,
            incomplete_reasons: vec![],
            snapshot_lsn: Lsn(50),
            as_of_us: Some(1_700_000_000_000_000),
            batch_run_id: Some(9),
            batches_completed: 2,
            batches_expected: 3,
        };
        assert!(bad.validate().is_err());
    }

    #[test]
    fn wal_tail_mask_rule_revocation_regrant_and_acl_policy_override() {
        let mut mask = WalTailMask::default();
        mask.revoked_principals.insert("alice-example".into(), 5);
        mask.revoked_principals
            .insert("member:alice-example".into(), 5);
        mask.regranted_rule_grants
            .insert(("alice-example".into(), 3), 6);
        mask.regranted_rule_grants
            .insert(("member:alice-example".into(), 3), 6);
        mask.revoked_rule_grants
            .insert(("bob-example".into(), 7), 8);

        assert!(mask.is_principal_revoked_since("alice-example", 5));
        assert!(mask.is_principal_revoked_since("member:bob-example", 8));
        assert!(!mask.is_rule_grant_revoked_since("alice-example", 3, 5));
        assert!(mask.is_rule_grant_revoked_since("alice-example", 9, 5));
        assert!(mask.is_rule_grant_revoked_since("member:bob-example", 7, 8));
        assert!(!mask.is_rule_grant_revoked_since("member:bob-example", 9, 8));

        mask.acl_policy_overrides.insert(
            42,
            WalAclPolicyOverride {
                policy_json: r#"{"scope":"private"}"#.into(),
                is_public_world: false,
                lsn: Lsn(12),
            },
        );
        assert_eq!(
            mask.resolve_policy_override(99, 42),
            Some((42, false, Some(r#"{"scope":"private"}"#)))
        );

        // acl_ref == 0 honors restrictive policy-wide demotions (is_public_world == false)
        // and never applies policy-wide promotion (is_public_world == true).
        mask.acl_policy_overrides.insert(
            0,
            WalAclPolicyOverride {
                policy_json: r#"{"scope":"private-default"}"#.into(),
                is_public_world: false,
                lsn: Lsn(13),
            },
        );
        assert_eq!(
            mask.resolve_policy_override(55, 0),
            Some((0, false, Some(r#"{"scope":"private-default"}"#)))
        );
        mask.acl_policy_overrides.insert(
            0,
            WalAclPolicyOverride {
                policy_json: r#"{"scope":"public-default"}"#.into(),
                is_public_world: true,
                lsn: Lsn(14),
            },
        );
        assert_eq!(mask.resolve_policy_override(55, 0), None);
    }

    #[test]
    fn link_delete_selector_2d_orthogonal_non_widening_contract() {
        // Empty string link_type narrows strictly to UntypedOnly — NEVER widens to AllTypes or relates_to.
        let untyped_any = LinkDeleteSelector::from_raw(Some(""), None, false).unwrap();
        assert_eq!(untyped_any.link_type, LinkTypeFilter::UntypedOnly);
        assert_eq!(untyped_any.provenance, LinkSourceFilter::AnySource);
        assert!(untyped_any.matches("", "manual"));
        assert!(untyped_any.matches("", "auto"));
        assert!(!untyped_any.matches("relates_to", "manual"));
        assert!(!untyped_any.matches("mentions", "auto"));

        // Combined 2D constraints: (Exact, Exact) and (UntypedOnly, Exact).
        let mentions_auto = LinkDeleteSelector::from_raw(Some("mentions"), Some("auto"), false).unwrap();
        assert!(mentions_auto.matches("mentions", "auto"));
        assert!(!mentions_auto.matches("mentions", "manual"));
        assert!(!mentions_auto.matches("relates_to", "auto"));

        let untyped_manual = LinkDeleteSelector::from_raw(Some(""), Some("manual"), false).unwrap();
        assert!(untyped_manual.matches("", "manual"));
        assert!(!untyped_manual.matches("", "auto"));
        assert!(!untyped_manual.matches("mentions", "manual"));

        // Provenance-only filter: (AllTypes, Exact).
        let auto_only = LinkDeleteSelector::from_raw(None, Some("auto"), false).unwrap();
        assert!(auto_only.matches("", "auto"));
        assert!(auto_only.matches("mentions", "auto"));
        assert!(!auto_only.matches("mentions", "manual"));

        // Invalid / empty / whitespace selectors MUST fail closed, never widen.
        assert!(matches!(
            LinkDeleteSelector::from_raw(Some("mentions"), Some(""), false),
            Err(ContractError::InvalidArgument(_))
        ));
        assert!(matches!(
            LinkDeleteSelector::from_raw(None, Some("   "), false),
            Err(ContractError::InvalidArgument(_))
        ));
        assert!(matches!(
            LinkDeleteSelector::from_raw(Some("   "), Some("manual"), false),
            Err(ContractError::InvalidArgument(_))
        ));
        assert!(matches!(
            LinkDeleteSelector::from_raw(Some("bad\0type"), None, false),
            Err(ContractError::InvalidArgument(_))
        ));

        // Unscoped bulk deletion (AllTypes, AnySource) fails closed unless explicitly confirmed.
        assert!(matches!(
            LinkDeleteSelector::from_raw(None, None, false),
            Err(ContractError::InvalidArgument(_))
        ));
        let explicit_bulk = LinkDeleteSelector::from_raw(None, None, true).unwrap();
        assert!(explicit_bulk.is_unscoped_bulk());
        assert!(explicit_bulk.matches("", "manual"));
        assert!(explicit_bulk.matches("relates_to", "auto"));
    }

    #[test]
    fn non_empty_string_try_from_rejects_empty_and_whitespace() {
        assert!(NonEmptyString::try_from(String::new()).is_err());
        assert!(NonEmptyString::try_from("   ".to_string()).is_err());
        let ok = NonEmptyString::try_from("manual".to_string()).unwrap();
        assert_eq!(ok.as_str(), "manual");
    }

    #[test]
    fn dependent_table_and_system_table_macros_enforce_classification() {
        define_page_dependent_table!(
            TEST_FACTS,
            name = "facts",
            key = PageId,
            val = String,
            family = DependentFamily::Facts,
            class = TableClass::DurablePrimary,
            policy = CascadePolicy::TransferOnMerge,
            fk_columns = &[],
        );
        define_system_table!(
            TEST_SYS,
            name = "store_format_meta",
            key = [u8; 16],
            val = Vec<u8>,
            exempt_reason = "global store header",
        );
        assert_eq!(TEST_FACTS.family, DependentFamily::Facts);
        assert_eq!(TEST_FACTS.class, TableClass::DurablePrimary);
        assert_eq!(TEST_SYS.table_name, "store_format_meta");
        assert_eq!(DependentFamily::ALL.len(), 31);
    }
}
