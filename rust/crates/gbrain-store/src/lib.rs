//! The record store of the gbrain Rust engine.
//!
//! Layers, from the bottom:
//! - `kv`: the narrow key-value trait everything is written against (`redb_kv` is the redb
//!   implementation and the only file that names redb);
//! - `Store`: one open brain. It owns the format record, the brain id and every typed operation.
//!
//! This crate has no JavaScript types. `gbrain-napi` turns each `Store` method into an async
//! addon method and each `StoreError::code` into a JavaScript `Error.code`.

pub mod access_derive;
mod access_flag;
mod access_key_split;
pub mod access_member_links;
pub mod access_members;
pub mod access_migrations;
pub mod access_policy;
pub mod access_record;
pub mod access_rules;
pub mod call_context;
mod cascade;
pub mod chronicle_reads;
pub mod chunks;
pub mod cli_reads;
pub mod clock_floor;
pub mod commit_log;
pub mod commit_profile;
pub mod concept_rebuild;
pub mod config;
pub mod consumers;
mod counter_op;
pub mod diverged_tail;
pub mod env;
pub mod error;
pub mod fence;
#[cfg(test)]
mod fingerprint_fixture;
#[cfg(feature = "fjall")]
pub mod fjall_kv;
pub mod follower;
pub mod format;
pub mod git_gap_census;
pub mod journal;
pub(crate) mod jsonb;
pub(crate) mod jsonb_exact;
pub(crate) mod keyed_index;
pub mod keys;
pub mod keyspaces;
pub mod kv;
pub mod leases;
pub(crate) mod legacy_postings;
pub mod link_slug_reads;
pub mod links;
pub mod lock_skips;
pub mod occ_kv;
pub mod open_writes;
mod owner_only;
mod owner_only_marks;
mod page_columns;
mod page_index;
mod page_projection;
mod page_withdrawals;
pub mod pages;
pub mod primary;
pub mod read_shared;
pub mod redb_kv;
pub mod replica;
pub mod retrieval_feedback;
pub mod scope;
pub mod search;
pub mod seed;
pub mod shared_skill_catalog;
pub mod shared_skill_members;
pub mod shared_skill_publication;
pub mod slug_spelling_repair;
pub mod slug_spellings;
pub mod snapshot;
pub mod sources;
pub mod swap_fence;
pub mod takeover;
#[cfg(test)]
mod test_support;
pub mod timeline;

// One module per planned family (docs/designs/RUST_ENGINE_INTERFACES.md). Each is listed once, here,
// so building a family never edits this list.
pub mod access_read_log;
pub mod alias_fanout_reads;
pub mod aliases;
pub mod budget_ledger;
pub mod chat_usage;
pub mod chronicle_ledger;
pub mod chronicle_state;
pub mod chunk_queries;
pub mod code_edges;
pub mod content_setup;
pub mod contradictions;
pub mod cycle_window;
#[cfg(test)]
mod derivation_walks;
pub mod dream;
pub mod dream_config;
pub mod dream_reads;
pub mod drift_conflicts;
pub mod edge_proposals;
pub mod embedding_catalog;
pub mod embedding_install;
pub mod embeddings;
pub mod engine_migration;
pub mod entity_identities;
pub mod eval_capture;
pub mod eval_harness_catalog;
pub mod eval_harness_reads;
pub mod extract_bookkeeping;
pub mod extraction;
pub mod facts;
pub mod federation_exposure;
pub mod field_usage;
pub mod file_claims;
pub mod generations;
pub mod guest_marks;
pub mod guest_promotions;
pub mod guest_sources;
pub mod handover_reads;
pub mod identity_auto;
pub mod identity_reviews;
pub mod import_members;
pub mod int4;
pub mod jobs;
pub mod keyword;
pub mod label_door;
pub mod large_page;
pub mod link_queries;
pub mod list_reads;
pub mod meeting_pages;
pub mod memory_mutation_reads;
pub mod mention_state;
pub mod moved_page_reads;
pub mod ontology;
pub mod page_body;
pub mod page_embedding_budget;
pub mod page_extraction_state;
pub mod page_mutation_reads;
pub mod page_ops;
pub mod page_visibility;
pub mod persistence;
pub mod purge_version_bodies;
pub mod question_reads;
pub mod raw_files;
pub mod reason_tombstones;
pub mod relations;
pub mod remote_links;
pub mod repair_attribution;
pub mod repair_failed_writes;
pub mod repair_fence_scans;
pub mod repair_plan_scans;
pub mod repair_scans;
pub mod repair_secret_spans;
pub mod repair_twin_merge;
pub mod repair_versions;
pub mod restore;
pub mod salience;
pub mod schema_detect;
pub mod secret_store;
pub mod session_state;
pub mod source_cr_mode;
pub mod stats;
pub mod synopsis_tier;
pub mod tail_reads;
pub mod takes;
pub mod telemetry;
pub mod timeline_queries;
pub mod transactions;
pub mod trust;
pub mod vectors;
pub mod verify;
mod version_prune;
pub mod volunteer_events;
pub mod wanted_links;
pub mod write_attribution;
pub mod write_guards;
pub mod write_misc;
pub mod write_origin;
mod write_receipt;
pub(crate) mod write_scope;
pub mod write_trust;
mod write_watch;

use serde::Serialize;
use serde::de::DeserializeOwned;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub use crate::commit_log::{CommitPosition, LogPage};
pub use crate::env::{Env, SystemEnv};
pub use crate::error::{Result, StoreError};
pub use crate::format::{
    FORMAT_VERSION, FORMAT_VERSIONS, FormatRecord, LOG_FORMAT_VERSION, OPENED_FORMATS,
    SEEDED_FORMAT_VERSION,
};
pub use crate::kv::{FileBackend, Kv, KvRead, KvWrite};
pub use crate::write_origin::WriteOrigin;

/// The TypeScript schema version a fresh brain reports as `getConfig('version')`
/// (`LATEST_SCHEMA_VERSION`, `src/core/schema-migrations/latest.generated.ts`). The binding passes
/// the live value at open; this is the default for tests.
pub const DEFAULT_SCHEMA_VERSION: u32 = 319;

#[derive(Debug, Clone)]
pub struct OpenOptions {
    /// What a fresh brain stores as config `version`.
    pub schema_version: u32,
    /// Recorded in `FORMAT` when a brain is created.
    pub engine_abi: u32,
    pub catalog_version: u32,
    pub created_by: String,
    /// Opt-in: let many write transactions run at once (`occ_kv`). Off, the brain admits one
    /// writer at a time, as before. The binding turns it on with
    /// `GBRAIN_RUST_CONCURRENT_WRITES=1`.
    pub concurrent_writes: bool,
    /// Run the keyword index build on a background thread while the index is incomplete
    /// (`keyword/index_build.rs`). Off, the index is built only by
    /// [`Store::keyword_index_build_step`]; writes keep it in step either way.
    pub keyword_index_builder: bool,
    /// Config rows a fresh brain starts with besides `version`, in the order given: the
    /// caller's embedding identity (`embedding_model`, `embedding_dimensions`) and
    /// `chunk_strategy`, the rows the SQL engines' schema seeds. The store has no default of
    /// its own; an existing brain keeps the rows it has.
    pub initial_config: Vec<(String, String)>,
    /// The caller's write-gate detector version (the TypeScript `WRITE_GATE_DETECTOR_VERSION`). A fresh
    /// brain records the write gate's scan baseline under it, as migration v227 does on the SQL engines;
    /// `None` records it under `DEFAULT_WRITE_GATE_DETECTOR_VERSION`.
    pub write_gate_detector_version: Option<u32>,
    /// Multi-user mode (I-0, `GBRAIN_RUST_MULTIUSER=1` or config `engine.rust.multiuser: true`, resolved by the
    /// caller per brain). It implies `concurrent_writes`, and protected entry points then require a lease fence
    /// (`leases.rs`). Off (the default), the store behaves exactly as without the field.
    pub multiuser: bool,
    /// Test seam (groundwork G1): open over [`kv::Unserialized`], so the store reports no
    /// `serialized_transactions` and every lock skip refuses `engine_capability_missing`. Off by
    /// default; nothing in production turns it on.
    pub withhold_serialized_transactions: bool,
    /// The commit log and write origin sub-switches (`commit_log.rs`). Read only when the brain runs in
    /// multi-user mode (`multiuser` or its config row, I-0.v2); off, or with the mode off, the store writes, reads
    /// and returns exactly what it did before they existed.
    pub multiuser_writes: MultiUserWrites,
    /// Leave the format number of a store that holds a seed record as the store has it, instead of moving it to
    /// `format::SEEDED_FORMAT_VERSION` (`seed::mark_seeded_at_open`). For the seed that resumes a partial store: it
    /// checks that the build and the schema match the ones that started the seed before it writes a row, and a build
    /// that refuses the resume must leave a store the build that started the seed still opens. The seed's first write
    /// to the store moves it (`seed::claim`, the follow writers), so no row of this build is stored at the native number.
    /// A store this build would upgrade (an older build wrote it) is refused with `format_upgrade_refused` before any
    /// record of it is written, whether a seed owns it or not: no build resumes a seed another build started, and the
    /// upgrade would leave a store the older build refuses (`gbrain engine shadow seed --restart` clears it). Before it
    /// creates or writes anything, the open classes the directory from `FORMAT` and one read-only read of the record
    /// file (its presence, its tables, the commit sequence and every record the open reads before it writes, `config`
    /// `version` included): empty-fresh (no `FORMAT` file, and a record file that is missing, has no byte or no table,
    /// or holds nothing but a commit sequence of 0) is set up as a new brain, and healthy-current (this build's format,
    /// a commit, and records that read) is opened. An older store is `format_upgrade_refused`, a store another handle
    /// holds `store_locked`, a well-formed format this build does not open `format_unknown`, and every other store
    /// `store_corrupt`: a `FORMAT` that does not parse or names another brain, a record file redb does not read or with
    /// other tables, a format record with no commit, a store with no format record that holds any entry or commit, and
    /// a record the open-time steps cannot read. The write that sets up a new brain judges the store again, with the
    /// commit sequence read inside it. The format is read from the records, never from `FORMAT` alone. A record file a
    /// crash left needing redb's recovery gets that recovery first, which rewrites pages but no record; a clean file
    /// keeps every byte.
    pub keep_seed_format: bool,
    /// False: the directory must already hold a brain (its record file); `open_dir` creates no file or folder
    /// and refuses with `store_missing` otherwise, also when the store moves away during the open. True (the default) creates a missing brain, as before.
    pub create_missing: bool,
    /// The replica-ack settings' texts by environment name (`replica::TIMEOUT_ENV`, `replica::MAX_WAITERS_ENV`),
    /// from a caller that reads its own environment (the napi binding sends the TypeScript process's values). A
    /// name not listed is read from this process's environment. Read only with the commit log on.
    pub replica_ack_env: Vec<(String, String)>,
}

/// The commit log and write origin sub-switches of multi-user mode (`GBRAIN_RUST_COMMIT_LOG=1`,
/// `GBRAIN_RUST_WRITE_ORIGIN=1`). Each field is off by default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MultiUserWrites {
    /// Keep a commit record per commit. A brain opened with it becomes a commit log brain
    /// (`LOG_FORMAT_VERSION`), which a writable open without it refuses.
    pub commit_log: bool,
    /// Stamp journal rows with this machine, this engine run and the writing principal.
    pub write_origin: bool,
    /// This machine's host id (`host.json`); required with `write_origin`.
    pub host_id: Option<String>,
    /// The log's retention cap in bytes (`commit_log::DEFAULT_RETENTION_BYTES` when `None`).
    pub log_retention_bytes: Option<u64>,
}

impl MultiUserWrites {
    fn any(&self) -> bool {
        self.commit_log || self.write_origin
    }
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            schema_version: DEFAULT_SCHEMA_VERSION,
            engine_abi: 1,
            catalog_version: 0,
            created_by: format!("gbrain-store {}", env!("CARGO_PKG_VERSION")),
            concurrent_writes: false,
            keyword_index_builder: true,
            initial_config: Vec::new(),
            write_gate_detector_version: None,
            multiuser: false,
            withhold_serialized_transactions: false,
            multiuser_writes: MultiUserWrites::default(),
            keep_seed_format: false,
            create_missing: true,
            replica_ack_env: Vec::new(),
        }
    }
}

/// What `open` tells the caller about the brain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreInfo {
    pub brain_id: String,
    pub format_version: u32,
    pub schema_version: u32,
    /// True when this open created the brain.
    pub created: bool,
    /// True when the brain keeps a commit log and this open writes it (multi-user mode). Not
    /// serialized while false, so the open result keeps its shape.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub commit_log: bool,
    /// True when the brain runs in multi-user mode (`Store::multiuser`). Left out of the serialized info when false,
    /// so an open with the mode off reports exactly what it did before.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub multiuser: bool,
    /// The `serialized_transactions` capability this store promises for as long as it is open
    /// ([`Store::serialized_transactions`]); the TypeScript engine reports the capability from it.
    pub serialized_transactions: bool,
}

/// The config row that turns multi-user mode on for one brain (I-0): `engine.rust.multiuser` set to `true` or `1`.
pub const MULTIUSER_CONFIG_KEY: &str = "engine.rust.multiuser";

fn multiuser_config_on(value: Option<&[u8]>) -> bool {
    matches!(value, Some(b"true") | Some(b"1"))
}

/// One open brain. All methods take `&self` and the store is shared across threads. A brain opened
/// with `open_dir` and `concurrent_writes` runs any number of write transactions at once
/// (`occ_kv`): conflicting writes serialize as under Postgres row locks, disjoint writes do not
/// wait. Without it the brain admits one write transaction at a time. A brain opened over another
/// `Kv` with `open_kv` gets that `Kv`'s concurrency. Reads are snapshot reads and never wait.
pub struct Store {
    pub(crate) kv: Arc<dyn Kv>,
    pub(crate) env: Arc<dyn Env>,
    /// Decoded vectors, kept across reads (`vectors.rs`). It is fed from committed snapshots
    /// only.
    #[allow(dead_code)] // the vector search family reads it
    pub(crate) vectors: vectors::VectorCache,
    /// The keyword vectors rebuilt for searches and write checks (`keyword/vector_cache.rs`): one
    /// cache per open brain, shared with its transactions' stores and its index builder's store.
    keyword_vectors: Arc<keyword::KeywordVectors>,
    /// The write trust context: the transaction-local trust settings (`write_trust.rs`).
    pub(crate) write_context: write_trust::WriteContextSlot,
    /// What `open` told the caller. Shared with the store's views; a restore that rotates the brain id
    /// updates it, so the open handle never reports the id the restore replaced.
    info: Arc<Mutex<StoreInfo>>,
    /// The open transaction this store runs on (`transactions.rs`); `None` for the brain's own
    /// store, whose writes each commit on their own.
    pub(crate) bound: Option<Arc<transactions::OpenTransaction>>,
    /// The single-flight table of the open brain (`transactions.rs`), shared by every store on it.
    pub(crate) flights: Arc<transactions::SingleFlight>,
    /// The keyword index build this store runs (`keyword/index_build.rs`); dropping the store
    /// stops it after its current batch. `None` on a bound store and on the builder's own store.
    builder: Mutex<Option<keyword::Builder>>,
    /// `OpenOptions::keyword_index_builder` as this store was opened (false on the stores above).
    runs_builder: bool,
    /// True when the open-time scan could not store the member-access flag and this process reads
    /// it as `'1'` (`access_flag::scan_at_open`).
    pub(crate) flag_assumed: bool,
    /// A read-only open met an older native store it could not mark: every read of this handle sees the brain as held
    /// (`owner_only_marks::mark_native_at_open`, `AssumedHeldRead`).
    pub(crate) held_assumed: bool,
    /// A read-only open met a store an older build followed after this build seeded it and could not record that: every
    /// read of this handle sees the mirror marker as `owner_only_marks::MIRROR_DROPPED` (`DroppedMirrorRead`).
    pub(crate) mirror_dropped_assumed: bool,
    /// The brain directory, when the store was opened on one (`open_dir`, `open_dir_read_only`):
    /// the snapshot copies its `FORMAT` (`snapshot.rs`). `None` over `open_kv`.
    pub(crate) dir: Option<PathBuf>,
    /// Multi-user mode: this open's host and engine run (`None` while the mode is off), and
    /// whether journal rows are stamped with them.
    pub(crate) origin: Option<Arc<commit_log::scope::RowOrigin>>,
    pub(crate) stamp_rows: bool,
    /// Where the commit log starts, on a commit log brain.
    pub(crate) log_since: Option<CommitPosition>,
    /// The position of the newest commit a write or transaction of this handle (or of a store bound
    /// to it, or a sibling) finished with: `Store::last_commit_position`.
    pub(crate) last_position: Arc<Mutex<Option<CommitPosition>>>,
    /// `OpenOptions::multiuser` as the brain was opened; bound and sibling stores copy it.
    multiuser: bool,
    /// The start times of this brain's open writes in multi-user mode (`open_writes.rs`), shared by
    /// every store of the brain; the cycle's listing instant stays before the oldest.
    pub(crate) open_writes: Arc<open_writes::OpenWrites>,
    /// The primary's write fence (`primary.rs`), shared with bound and sibling stores.
    pub(crate) primary: Arc<primary::PrimarySlot>,
    /// Replica acks (`replica.rs`), shared with bound and sibling stores.
    pub(crate) replicas: Arc<replica::ReplicaSet>,
    /// The keyword pre-fold's hint (`keyword/prefold.rs`): a cache, checked at every step, that
    /// only a store with one writer uses.
    pub(crate) prefold: Arc<keyword::PrefoldHint>,
    /// Whether the records have one writer (no concurrent-writer statistics), read once at open:
    /// such a store's writes pre-fold, others fold (`keyword/prefold.rs`).
    pub(crate) one_writer: bool,
    /// The writes in flight, by start time (`write_watch.rs`): what holds the cycle's listing instant back.
    pub(crate) writes: Arc<write_watch::WriteWatch>,
}

/// The record file of a brain directory, with one writer or many. Only for the storage bake-off:
/// a build with the `fjall` feature (never the addon's) keeps the records in a fjall database
/// instead when `GBRAIN_RUST_BAKEOFF_STORE=fjall`.
/// The record file of `dir`; with `create` false only one that is already there (never created).
/// `kept_file` is the record file the look of an open that keeps the format number read (`classify_kept_dir`): it is
/// opened for writing only through the look's own handle and only while it is still what the look read, and `None` comes
/// back, with nothing written, when it is not (`redb_kv::RedbKv::open_kept`). A plain open passes `None` and opens the
/// record file at its path.
fn open_records_as(
    dir: &Path,
    concurrent: bool,
    create: bool,
    known: &[u32],
    keep_seed_format: bool,
    kept_file: Option<redb_kv::KeptFile>,
) -> Result<Option<Arc<dyn Kv>>> {
    debug_assert!(
        kept_file.is_none() || keep_seed_format,
        "only a kept open looks first"
    );
    #[cfg(feature = "fjall")]
    if std::env::var("GBRAIN_RUST_BAKEOFF_STORE").is_ok_and(|v| v == "fjall") {
        let kv = fjall_kv::FjallKv::open_dir(&dir.join("records.fjall"))?;
        return Ok(Some(if concurrent {
            Arc::new(occ_kv::OccKv::new_fjall(kv)?)
        } else {
            Arc::new(kv)
        }));
    }
    let path = dir.join(format::RECORDS_FILE);
    let kv = match kept_file {
        Some(kept) => match redb_kv::RedbKv::open_kept(&path, kept, create)? {
            Some(kv) => kv,
            None => return Ok(None),
        },
        None if create => redb_kv::RedbKv::open_path(&path)?,
        None => redb_kv::RedbKv::open_existing_path(&path)?,
    };
    Ok(Some(if concurrent {
        // An open that keeps the format number never upgrades; `open_kv_in` refuses such a store.
        if !keep_seed_format {
            upgrade_before_occ(&kv, known)?;
        }
        Arc::new(occ_kv::OccKv::new(kv)?)
    } else {
        Arc::new(kv)
    }))
}

/// For an open that keeps the format number (`OpenOptions::keep_seed_format`) of a store whose records are at `version`:
/// `format_unknown` for a number this build does not open (checked first, so a number of another line is never taken
/// for an older one), then `format_upgrade_refused` when this build would upgrade it.
fn refuse_kept_upgrade(version: u32, known: &[u32]) -> Result<()> {
    format::check_version_in(version, known)?;
    if format::needs_upgrade(version) {
        // `gbrain engine shadow seed` reads both numbers from this message (`refusedFormats`); keep their wording.
        return Err(StoreError::new(
            error::FORMAT_UPGRADE_REFUSED,
            format!(
                "the store is at format {version}, which an older gbrain build wrote; this open keeps the format number, \
                 so it did not upgrade the store to format {} and wrote no record",
                format::FORMAT_VERSION
            ),
        ));
    }
    Ok(())
}

/// For an open that keeps the format number: a store with a seed record but no format record is damaged (the format
/// record is the first record any store gets), so it is refused before the open would set it up as a new brain.
fn kept_store_without_format() -> StoreError {
    StoreError::new(
        error::STORE_CORRUPT,
        "the store holds a seed record but no format record, so its records are damaged; this open keeps the format \
         number, so it did not set the store up as a new brain and wrote no record",
    )
}

/// For an open that keeps the format number: the only store it sets up as a new brain is an empty one, a directory with no
/// `FORMAT` file whose records hold nothing (no record, and no commit). Any other store without a format record is
/// damaged (the format record is the first record any store gets, and `FORMAT` is written after it), so it is refused
/// before the open writes a record.
fn kept_damaged_store() -> StoreError {
    StoreError::new(
        error::STORE_CORRUPT,
        "the store has no format record but is not empty (it has a FORMAT file or holds records), so its records are \
         damaged; this open keeps the format number, so it did not set the store up as a new brain and wrote no record",
    )
}

/// For an open that keeps the format number: a record file that is not one (redb does not read it, or it holds tables a
/// record file never has) is damaged.
fn kept_unreadable_store(why: &str) -> StoreError {
    StoreError::new(
        error::STORE_CORRUPT,
        format!(
            "the record file is not one this build reads ({why}), so the store is damaged; this open keeps the format \
             number, so it wrote no record"
        ),
    )
}

/// What an open that keeps the format number found a brain directory to be ([`classify_kept_dir`]): the only two classes
/// it opens. Every other store is refused before the open writes anything: `format_unknown` for a format this build does
/// not open, `format_upgrade_refused` for an older store, `store_locked` for a store another handle has open, and
/// `store_corrupt` for every other store.
#[derive(Debug, PartialEq, Eq)]
enum KeptClass {
    /// No `FORMAT` file, and a record file that is missing, has no byte, has no record table, or holds nothing but a commit
    /// sequence of 0: the open sets it up as a new brain.
    EmptyFresh,
    /// A store at this build's format with at least one commit, whose every record the open reads before it writes passes
    /// ([`judge_kept_store`]).
    HealthyCurrent,
}

/// Classifies the brain directory `dir` for an open that keeps the format number, from its `FORMAT` file and one read
/// of its record file (`redb_kv::look`) that changes no record: the file's presence and tables, its commit sequence and
/// the records the open reads. See [`KeptClass`] for the classes and the refusals. With the class comes the record file
/// the look read, held open (or that it found none): the writable open opens only that file, through the look's handle
/// (`open_records_as`). `None`, with nothing written, when another record file took the place of the one the look
/// opened (`redb_kv::look`): the open then reads `FORMAT` again and looks at the new file (`Store::open_dir_in`).
type KeptLook = Option<(KeptClass, redb_kv::KeptFile)>;

fn classify_kept_dir(dir: &Path, known: &[u32]) -> Result<KeptLook> {
    let on_disk = format::read_in_as(dir, known, error::STORE_CORRUPT)?;
    let fresh_unless_format_file = |file| {
        if on_disk.is_some() {
            Err(kept_damaged_store())
        } else {
            Ok(Some((KeptClass::EmptyFresh, file)))
        }
    };
    let Some(look) = redb_kv::look(&dir.join(format::RECORDS_FILE))? else {
        return Ok(None);
    };
    let snapshot = match look {
        redb_kv::RecordsLook::Missing => {
            return fresh_unless_format_file(redb_kv::KeptFile::Missing);
        }
        redb_kv::RecordsLook::NoBytes(held) => {
            return fresh_unless_format_file(redb_kv::KeptFile::Held(held));
        }
        redb_kv::RecordsLook::Locked => {
            return Err(StoreError::new(
                error::STORE_LOCKED,
                "another handle or process already has this brain open; this open keeps the format number, so it \
                 wrote no record",
            ));
        }
        redb_kv::RecordsLook::Unreadable(why) => return Err(kept_unreadable_store(&why)),
        redb_kv::RecordsLook::Read(snapshot) => snapshot,
    };
    if !snapshot.other_tables().is_empty() {
        return Err(kept_unreadable_store(&format!(
            "it holds tables a record file never has: {}",
            snapshot.other_tables().join(", ")
        )));
    }
    let class = classify_kept_records(&snapshot, on_disk.as_ref(), known)?;
    Ok(Some((class, redb_kv::KeptFile::Held(snapshot.into_held()))))
}

/// The class of a store whose record file the look read (`snapshot`) and whose `FORMAT` file is `on_disk`
/// ([`classify_kept_dir`]).
fn classify_kept_records(
    snapshot: &redb_kv::RecordsSnapshot,
    on_disk: Option<&format::FormatRecord>,
    known: &[u32],
) -> Result<KeptClass> {
    let fresh = || {
        if on_disk.is_some() {
            Err(kept_damaged_store())
        } else {
            Ok(KeptClass::EmptyFresh)
        }
    };
    let Some(read) = snapshot.records() else {
        return fresh();
    };
    let sequence = snapshot.sequence()?;
    match read.get(&keys::meta("format"))? {
        Some(bytes) => {
            let stored = kept_format_record(&bytes, known)?;
            if sequence == 0 {
                return Err(StoreError::new(
                    error::STORE_CORRUPT,
                    "the store holds a format record but no commit, so its records are damaged; this open keeps the \
                     format number, so it wrote no record",
                ));
            }
            judge_kept_store(&stored, on_disk, known, read)?;
            Ok(KeptClass::HealthyCurrent)
        }
        None if read.get(&keys::meta(seed::MANIFEST))?.is_some() => {
            Err(kept_store_without_format())
        }
        None if on_disk.is_some() || sequence != 0 || snapshot.holds_entries()? => {
            Err(kept_damaged_store())
        }
        None => Ok(KeptClass::EmptyFresh),
    }
}

/// The format record `bytes` as an open that keeps the format number reads it: `format_unknown` for a number this build
/// does not open (judged before the rest of the record, as `FORMAT` is), `store_corrupt` for a record that does not
/// parse.
fn kept_format_record(bytes: &[u8], known: &[u32]) -> Result<StoredFormat> {
    let value: serde_json::Value = serde_json::from_slice(bytes)?;
    let version = value
        .get("format_version")
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| {
            StoreError::new(
                error::STORE_CORRUPT,
                "the format record has no format_version",
            )
        })?;
    format::check_version_in(version, known)?;
    Ok(serde_json::from_value(value)?)
}

/// For an open that keeps the format number, on a store whose format record is `stored` and whose `FORMAT` file is
/// `on_disk`: every refusal the open can make, made before it writes anything. `format_unknown` and
/// `format_upgrade_refused` (`refuse_kept_upgrade`); `store_corrupt` when `FORMAT` names another brain and the record
/// does not say it rotated away from it (the check a plain open makes after it opens); `format_unknown` for a keyword
/// index of a newer layout (`keyword::open_index`); and every record the open-time steps read before they write that
/// they cannot read: the native-store and mirror marks (`owner_only_marks::judge_at_open`), the sweep records the
/// source-index repair indexes (`page_body::purge_record::judge_at_open`) and the schema version (`config.version`).
fn judge_kept_store(
    stored: &StoredFormat,
    on_disk: Option<&format::FormatRecord>,
    known: &[u32],
    read: &dyn KvRead,
) -> Result<()> {
    // A commit log brain's records are those of its base format (`FormatLog::base_format`): that is the number this build
    // would upgrade.
    match &stored.log {
        Some(log) => {
            format::check_version_in(stored.format_version, known)?;
            refuse_kept_upgrade(log.base_format, known)?;
        }
        None => refuse_kept_upgrade(stored.format_version, known)?,
    }
    if let Some(on_disk) = on_disk
        && on_disk.brain_id != stored.brain_id
        && stored.rotated_from.as_deref() != Some(on_disk.brain_id.as_str())
    {
        return Err(StoreError::new(
            error::STORE_CORRUPT,
            "FORMAT names a different brain than the record file; this open keeps the format number, so it wrote \
             no record",
        ));
    }
    keyword::check_index_state(read)?;
    config::read_config(read, "version")?;
    owner_only_marks::judge_at_open(read)?;
    page_body::purge_record::judge_at_open(read)
}

#[cfg(test)]
thread_local! {
    /// Runs once after an open that keeps the format number has classified the store (`classify_kept_dir`) and before
    /// it opens the record file for writing: the seam a test uses to change the store between the two.
    pub(crate) static AFTER_KEPT_LOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Runs once after `open_dir_once` read `FORMAT` and before it writes one: the seam for a `FORMAT` put in place between.
    pub(crate) static BEFORE_FORMAT_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Runs a pending format upgrade on the record file itself, before the concurrent-writes layer
/// wraps it. The upgrade is still one write transaction, but its writes go to the record file's
/// own transaction instead of the concurrent layer's in-memory write set, which would hold every
/// key the upgrade deletes until it commits (a format-14 upgrade over 2 million legacy postings
/// peaked at about 1 GB that way, against about 150 MB here). A format this build does not open is
/// left to `open_kv_in`, which refuses it.
fn upgrade_before_occ(kv: &dyn Kv, known: &[u32]) -> Result<()> {
    let stored: Option<StoredFormat> = get_json(&*kv.snapshot()?, &keys::meta("format"))?;
    match stored {
        Some(s) if known.contains(&s.format_version) && format::needs_upgrade(s.format_version) => {
            upgrade_format(kv).map(|_| ())
        }
        _ => Ok(()),
    }
}

/// How many times an open that keeps the format number reads `FORMAT` and looks again when another record file takes the
/// place of the one its look opened, during the look or before the writable open, or when its look had to recover the
/// file first (`Store::open_dir_in`).
const KEPT_OPEN_TRIES: usize = 4;

/// How many times `Store::write` runs a transaction that keeps losing conflicts.
const WRITE_RETRY_LIMIT: u32 = 1_000;

pub(crate) fn get_json<T: DeserializeOwned>(read: &dyn KvRead, key: &[u8]) -> Result<Option<T>> {
    match read.get(key)? {
        Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        None => Ok(None),
    }
}

pub(crate) fn put_json<T: Serialize>(tx: &mut dyn KvWrite, key: &[u8], value: &T) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    // `get_json` and every other reader decode with serde_json's nesting limit, so a record nested
    // deeper than that would be stored and then read back only as `store_corrupt`. Refuse it here,
    // before anything is written, as the caller's own input.
    if json_depth(&bytes) > READABLE_JSON_DEPTH {
        return Err(StoreError::invalid(format!(
            "a value nested more than {READABLE_JSON_DEPTH} levels deep (with the record around it) cannot be stored"
        )));
    }
    tx.put(key, &bytes)
}

/// The deepest nesting serde_json reads back with its default recursion limit (128 frames: a record
/// 128 levels deep fails with "recursion limit exceeded").
const READABLE_JSON_DEPTH: usize = 127;

/// The deepest array or object nesting of serialized JSON, ignoring brackets inside strings.
fn json_depth(bytes: &[u8]) -> usize {
    let (mut depth, mut max, mut in_string, mut escaped) = (0usize, 0usize, false, false);
    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                max = max.max(depth);
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    max
}

impl Store {
    /// Opens the brain in directory `dir`, creating it when it holds no brain yet.
    ///
    /// Errors: `store_locked` when another handle or process owns it, `format_unknown` for a
    /// `FORMAT` or format record this build does not read, `store_io` and `store_corrupt`.
    pub fn open_dir(dir: &Path, options: OpenOptions) -> Result<Store> {
        Store::open_dir_in(dir, options, OPENED_FORMATS)
    }

    /// `open_dir` on the clock `env` instead of the system clock: a promotion opens the brain on the clock it judged
    /// the old primary's lease on (`follower.rs`).
    pub fn open_dir_with_env(dir: &Path, options: OpenOptions, env: Arc<dyn Env>) -> Result<Store> {
        Store::open_dir_on(dir, options, OPENED_FORMATS, env)
    }

    /// `open_dir` for a build that opens only the formats in `known`: the seam the older-build
    /// tests use (`format::check_version_in`).
    pub(crate) fn open_dir_in(dir: &Path, options: OpenOptions, known: &[u32]) -> Result<Store> {
        Store::open_dir_on(dir, options, known, Arc::new(SystemEnv))
    }

    fn open_dir_on(
        dir: &Path,
        options: OpenOptions,
        known: &[u32],
        env: Arc<dyn Env>,
    ) -> Result<Store> {
        for _ in 0..KEPT_OPEN_TRIES {
            if let Some(store) = Store::open_dir_once(dir, &options, known, &env)? {
                return Ok(store);
            }
        }
        Err(StoreError::new(
            error::STORE_LOCKED,
            "another record file took the place of the one this open read, each time it looked; this open keeps the \
             format number, so it wrote no record",
        ))
    }

    /// One [`Store::open_dir_on`]: `None` when an open that keeps the format number finds another record file in the
    /// place of the one its look opened, during the look or before it opens it for writing (nothing written; the open
    /// reads `FORMAT` and looks again).
    fn open_dir_once(
        dir: &Path,
        options: &OpenOptions,
        known: &[u32],
        env: &Arc<dyn Env>,
    ) -> Result<Option<Store>> {
        // An open that keeps the format number classifies the store before it creates or writes anything
        // (`classify_kept_dir`) and opens for writing only the record file it read; the writable open below judges the
        // records again (`open_kv_with`), for a store another handle changed in place in between.
        let mut kept_file = None;
        let mut kept_fresh = false;
        if options.keep_seed_format {
            let Some((class, file)) = classify_kept_dir(dir, known)? else {
                return Ok(None);
            };
            kept_fresh = class == KeptClass::EmptyFresh;
            kept_file = Some(file);
            #[cfg(test)]
            if let Some(hook) = AFTER_KEPT_LOOK.with(|h| h.borrow_mut().take()) {
                hook();
            }
        }
        // With `create_missing` false nothing below creates a file or folder: the directory and its
        // record file must be there, and a store moved away mid-open is refused, not recreated.
        if !options.create_missing && !dir.join(format::RECORDS_FILE).is_file() {
            return Err(StoreError::new(
                error::STORE_MISSING,
                format!(
                    "{} holds no brain (no {}); nothing was created",
                    dir.display(),
                    format::RECORDS_FILE
                ),
            ));
        }
        if options.create_missing {
            fs::create_dir_all(dir)
                .map_err(|e| StoreError::io(format!("creating {}: {e}", dir.display())))?;
        }
        // FORMAT is judged before the record file is opened: a newer brain is never touched.
        let existing = format::read_in(dir, known)?;
        // A store the look classed new had no `FORMAT`; one that has it now was put in place since: look again.
        if kept_fresh && existing.is_some() {
            return Ok(None);
        }
        // Multi-user mode from the brain's own config row picks the concurrent store at open; read without opening the
        // file for writing. A file redb must repair first reads as off here; the open below still reads the row.
        let records = dir.join(format::RECORDS_FILE);
        let config_on = multiuser_config_on(
            redb_kv::peek(&records, &config::config_key(MULTIUSER_CONFIG_KEY)?).as_deref(),
        );
        // The record file read without opening it for writing: when it cannot be (redb must recover it
        // first), the brain's config row is unknown here, not off.
        let readable =
            !records.exists() || redb_kv::peek(&records, &keys::meta("format")).is_some();
        // The commit log counts only in multi-user mode (I-0.v2). Refused up front only when the mode
        // is known off; when it cannot be known yet, the open below decides before any write.
        let log_on =
            options.multiuser_writes.commit_log && (options.multiuser || config_on || !readable);
        // A commit log brain (or one whose switch to the log was under way, or whose record names the
        // log format at all) is never opened for writing without the log: nothing may commit that the
        // log would miss, and the refusal comes before the record file is opened, so no byte changes.
        if existing
            .as_ref()
            .is_some_and(|f| f.log.is_some() || f.format_version == LOG_FORMAT_VERSION)
            && !log_on
        {
            return Err(log_required());
        }
        // An open that keeps the format number read the format record in its look, and opens no file by its path after it.
        if existing.is_none() && !options.keep_seed_format {
            // Without FORMAT the record file says which format it is. Read that without
            // opening the file for writing, so a newer brain is refused with every byte as it was.
            let peeked = redb_kv::peek(&dir.join(format::RECORDS_FILE), &keys::meta("format"));
            if let Some(stored) =
                peeked.and_then(|b| serde_json::from_slice::<StoredFormat>(&b).ok())
            {
                format::check_version_in(stored.format_version, known)?;
                if (stored.log.is_some() || stored.format_version == LOG_FORMAT_VERSION) && !log_on
                {
                    return Err(log_required());
                }
            }
        }
        let concurrent = options.concurrent_writes || options.multiuser || config_on;
        let Some(kv) = open_records_as(
            dir,
            concurrent,
            options.create_missing,
            known,
            options.keep_seed_format,
            kept_file,
        )?
        else {
            return Ok(None);
        };
        let mut store = Store::open_kv_with(
            kv,
            env.clone(),
            options.clone(),
            known,
            OpenMode::Write { dir: Some(dir) },
            existing.as_ref(),
        )?;
        store.dir = Some(dir.to_path_buf());
        if store.multiuser && !concurrent {
            // The config row turned multi-user mode on but could not be read before the open (redb
            // recovered the file first): open again, now on the concurrent store the mode needs.
            drop(store);
            return Store::open_dir_on(
                dir,
                OpenOptions {
                    concurrent_writes: true,
                    ..options.clone()
                },
                known,
                env.clone(),
            )
            .map(Some);
        }
        // FORMAT follows the records: written when missing (a crash before it, or a deleted
        // file) and repaired when it is behind the records.
        let record = store.format_record(options)?;
        #[cfg(test)]
        if let Some(hook) = BEFORE_FORMAT_WRITE.with(|h| h.borrow_mut().take()) {
            hook();
        }
        match existing {
            // A restore that rotated the brain id committed the record first: FORMAT still names
            // the id the record says it rotated from, and is rebuilt from the record below.
            Some(on_disk)
                if on_disk.brain_id != record.brain_id
                    && !store.rotated_from(&on_disk.brain_id)? =>
            {
                return Err(StoreError::new(
                    error::STORE_CORRUPT,
                    "FORMAT names a different brain than the record file",
                ));
            }
            Some(on_disk) if on_disk == record => {}
            // A FORMAT a restore put in place after `read_in` is never overwritten: the caller retries and judges it.
            None if !format::write_new(dir, &record)?
                && !matches!(format::read_in(dir, known), Ok(Some(now)) if now == record) =>
            {
                return Err(StoreError::new(
                    error::STORE_LOCKED,
                    "FORMAT appeared during the open; nothing was overwritten",
                ));
            }
            None => {}
            Some(_) => format::write(dir, &record)?,
        }
        Ok(Some(store))
    }

    /// Opens an existing brain in `dir` only to read: no byte of the record file or of `FORMAT`
    /// changes, and the keyword index builder does not run. A write through the store is refused
    /// with `read_only_transaction`, and so is an open that would have to write: a brain with no
    /// records yet, one on an older format (a plain open upgrades it) or one whose keyword index
    /// must be reset. An incomplete keyword index stays incomplete; the members scan for it.
    ///
    /// Errors: those of `open_dir`, `store_io` when `dir` holds no record file or the file was not
    /// closed cleanly (redb repairs only on a writable open), and `store_locked` while a writable
    /// handle has the brain open.
    pub fn open_dir_read_only(dir: &Path) -> Result<Store> {
        let existing = format::read_in(dir, OPENED_FORMATS)?;
        let kv = Arc::new(redb_kv::RedbReadOnlyKv::open_path(
            &dir.join(format::RECORDS_FILE),
        )?);
        let options = OpenOptions {
            keyword_index_builder: false,
            ..OpenOptions::default()
        };
        let mut store = Store::open_kv_in(
            kv,
            Arc::new(SystemEnv),
            options,
            OPENED_FORMATS,
            OpenMode::ReadOnly,
        )?;
        store.dir = Some(dir.to_path_buf());
        if let Some(on_disk) = existing
            && on_disk.brain_id != store.brain_id()
            && !store.rotated_from(&on_disk.brain_id)?
        {
            return Err(StoreError::new(
                error::STORE_CORRUPT,
                "FORMAT names a different brain than the record file",
            ));
        }
        Ok(store)
    }

    /// Opens a brain on any `Kv`: the entry point for the simulation and for tests that run the
    /// store on a fault-injecting disk. Creates the brain's records when the store is empty.
    pub fn open_kv(kv: Arc<dyn Kv>, env: Arc<dyn Env>, options: OpenOptions) -> Result<Store> {
        Store::open_kv_in(
            kv,
            env,
            options,
            OPENED_FORMATS,
            OpenMode::Write { dir: None },
        )
    }

    fn open_kv_in(
        kv: Arc<dyn Kv>,
        env: Arc<dyn Env>,
        options: OpenOptions,
        known: &[u32],
        mode: OpenMode<'_>,
    ) -> Result<Store> {
        Store::open_kv_with(kv, env, options, known, mode, None)
    }

    /// `open_kv_in` for a store whose `FORMAT` file is `on_disk`: an open that keeps the format number judges it before it
    /// writes anything (`judge_kept_store`, `kept_damaged_store`).
    fn open_kv_with(
        kv: Arc<dyn Kv>,
        env: Arc<dyn Env>,
        options: OpenOptions,
        known: &[u32],
        mode: OpenMode<'_>,
        on_disk: Option<&format::FormatRecord>,
    ) -> Result<Store> {
        let kv: Arc<dyn Kv> = if options.withhold_serialized_transactions {
            Arc::new(kv::Unserialized(kv))
        } else {
            kv
        };
        let kv_serializes = kv.serializes_explicit_transactions();
        let read_only = matches!(mode, OpenMode::ReadOnly);
        // Multi-user mode: the caller's resolved switch, or the brain's own config row (I-0). The commit log and
        // write origin sub-switches count only while it is on (I-0.v2).
        let multiuser_on = options.multiuser
            || multiuser_config_on(
                config::read_config(&*kv.snapshot()?, MULTIUSER_CONFIG_KEY)?
                    .as_deref()
                    .map(str::as_bytes),
            );
        // Multi-user mode: the store's clock never runs below the newest durable commit time (`M\0ctime`, I-4.v2.1;
        // `clock_floor.rs`), the commit clock and the write origin included: one floor, read here at open.
        let env: Arc<dyn Env> = if multiuser_on {
            let floor = kv.last_commit_time()?.unwrap_or(0);
            Arc::new(clock_floor::ClockFloor::new(env, floor))
        } else {
            env
        };
        let off = MultiUserWrites::default();
        let multiuser = if multiuser_on {
            &options.multiuser_writes
        } else {
            &off
        };
        // Replica ack settings: read only with the log on, so a bad value never refuses an open with the switch off.
        let replica_settings = if multiuser.commit_log && !read_only {
            replica::ReplicaAckSettings::from_lookup(|name| {
                options
                    .replica_ack_env
                    .iter()
                    .find(|(key, _)| key == name)
                    .map(|(_, text)| text.clone())
                    .or_else(|| std::env::var(name).ok())
            })?
        } else {
            replica::ReplicaAckSettings::default()
        };
        if !read_only && multiuser.any() && multiuser.host_id.as_deref().is_none_or(str::is_empty) {
            // Before any write: an origin without its machine is refused, never stamped empty.
            return Err(StoreError::invalid(HOST_ID_REQUIRED));
        }
        // This open's origin: minted only in multi-user mode, so an open with the mode off draws
        // nothing from `env` it did not draw before.
        let origin = (!read_only && multiuser.any()).then(|| {
            Arc::new(commit_log::scope::RowOrigin {
                host_id: multiuser.host_id.clone().unwrap_or_default(),
                incarnation: commit_log::uuid_v7(&*env),
            })
        });
        let log_settings = || commit_log::LogSettings {
            retention_bytes: multiuser
                .log_retention_bytes
                .unwrap_or(commit_log::DEFAULT_RETENTION_BYTES),
            default_origin: WriteOrigin {
                host_id: origin
                    .as_ref()
                    .map(|o| o.host_id.clone())
                    .unwrap_or_default(),
                incarnation: origin
                    .as_ref()
                    .map(|o| o.incarnation.clone())
                    .unwrap_or_default(),
                writer_id: String::new(),
            },
        };
        let snapshot = kv.snapshot()?;
        let stored: Option<StoredFormat> = get_json(&*snapshot, &keys::meta("format"))?;
        // A writable open with the log on, on records that hold a primary lease, starts fail-closed
        // (`primary.rs`): decided here, before this open writes anything, and it then writes nothing.
        let fail_closed = !read_only
            && multiuser.commit_log
            && primary::state_at_open(&*snapshot)? != primary::PrimaryState::NeverArmed;
        drop(snapshot);
        // A log brain opened for writing with the mode or the log off is refused here, before this
        // open changes anything about the adapter: a store already open on it keeps its clock.
        if !read_only
            && !multiuser.commit_log
            && stored
                .as_ref()
                .is_some_and(|f| f.format_version == LOG_FORMAT_VERSION)
        {
            return Err(log_required());
        }
        // Multi-user mode: every accepted transaction gets a strictly increasing commit time, kept
        // durable with its data, from this open on (its own upkeep writes included). An adapter reused
        // from an open with the mode on keeps no commit clock into one with it off.
        // Multi-user mode also reserves each id range on disk before it hands an id out (`occ_kv.rs`,
        // "Id sequences"), so no id is handed out twice across a crash; with the mode off nothing changes.
        if !read_only {
            if multiuser_on {
                kv.set_commit_clock(env.clone(), None)?;
            } else {
                kv.clear_commit_clock();
            }
            kv.set_id_reservation(multiuser_on);
        }
        let mut log_enabled = false;
        let mut held_assumed = false;
        let mut mirror_dropped_assumed = false;
        let (stored, created) = match stored {
            Some(stored) if stored.format_version == LOG_FORMAT_VERSION => {
                format::check_version_in(stored.format_version, known)?;
                let log = stored.log.ok_or_else(|| {
                    StoreError::new(
                        error::STORE_CORRUPT,
                        "the format record says commit log format but names no log",
                    )
                })?;
                format::check_version(log.base_format)?;
                if !read_only {
                    if !multiuser.commit_log {
                        return Err(log_required());
                    }
                    // Before any write of this open: every one of them is logged.
                    kv.enable_commit_log(log_settings())?;
                    log_enabled = true;
                }
                if options.keep_seed_format {
                    judge_kept_store(&stored, on_disk, known, &*kv.snapshot()?)?;
                }
                // A base below this build's format is upgraded to `FORMAT_VERSION`: a native base by the native steps, the
                // older seeded number (`format::OLDER_SEEDED_FORMATS`) also to `SEEDED_FORMAT_VERSION`; this build's seeded
                // number is not a step in that line, so a log brain over it is not upgraded.
                let stored = if format::needs_upgrade(log.base_format) {
                    if fail_closed {
                        return Err(primary::not_served_open("upgrade the store format"));
                    }
                    upgrade_format(&*kv)?
                } else {
                    stored
                };
                (held_assumed, mirror_dropped_assumed) = open_native_marks(&*kv, fail_closed)?;
                (stored, false)
            }
            Some(stored) => {
                format::check_version_in(stored.format_version, known)?;
                if stored.log.is_some() {
                    return Err(StoreError::new(
                        error::STORE_CORRUPT,
                        "the format record names a commit log on a format without one",
                    ));
                }
                // A native store below this build's format is upgraded to `FORMAT_VERSION`; a seeded store is not a step in
                // that line (`format::SEEDED_FORMAT_VERSION`), and a native store that holds a seed record from an
                // earlier build moves to the seeded number after the upgrade (`seed::mark_seeded_at_open`).
                if options.keep_seed_format {
                    judge_kept_store(&stored, on_disk, known, &*kv.snapshot()?)?;
                }
                let stored = if format::needs_upgrade(stored.format_version) {
                    if fail_closed {
                        return Err(primary::not_served_open("upgrade the store format"));
                    }
                    upgrade_format(&*kv)?
                } else {
                    stored
                };
                // A fail-closed open writes nothing (`primary.rs`), so it leaves the number where it is; the next open
                // that may write moves it.
                let stored = if options.keep_seed_format || fail_closed {
                    stored
                } else {
                    seed::mark_seeded_at_open(&*kv, stored)?
                };
                (held_assumed, mirror_dropped_assumed) = open_native_marks(&*kv, fail_closed)?;
                (stored, false)
            }
            None => {
                let fresh = StoredFormat {
                    format_version: FORMAT_VERSION,
                    brain_id: env.new_uuid(),
                    created_at_us: env.now_micros(),
                    log: None,
                    rotated_from: None,
                };
                // Exclusive: nothing else commits while it is open, so what it reads, the commit sequence included, is
                // what it commits on.
                let mut tx = kv.begin_write_exclusive()?;
                // Another handle may have created the brain between the read and this write.
                if let Some(raced) = get_json::<StoredFormat>(&*tx, &keys::meta("format"))? {
                    format::check_version_in(raced.format_version, known)?;
                    if options.keep_seed_format {
                        judge_kept_store(&raced, on_disk, known, &*tx)?;
                    }
                    drop(tx);
                    (raced, false)
                } else if options.keep_seed_format && tx.get(&keys::meta(seed::MANIFEST))?.is_some()
                {
                    // Dropped uncommitted: nothing of a new brain is written.
                    return Err(kept_store_without_format());
                } else if options.keep_seed_format
                    && (on_disk.is_some() || kv.version()? != 0 || tx.holds_entries()?)
                {
                    // An open that keeps the format number sets up only an empty store: no `FORMAT` file, no commit
                    // and no entry, read inside this write.
                    return Err(kept_damaged_store());
                } else {
                    put_json(&mut *tx, &keys::meta("format"), &fresh)?;
                    // This build's store: its own source writers hold (`owner_only_marks::mark_native_at_open`).
                    tx.put(
                        &owner_only_marks::native_key(),
                        owner_only_marks::NATIVE_VERSION,
                    )?;
                    seed(&mut *tx, &*env, &options)?;
                    tx.commit()?;
                    (fresh, true)
                }
            }
        };
        // Multi-user mode on a brain without a log yet: switch it to the log now, before the
        // open-time upkeep below, so that upkeep is logged too.
        let stored = if multiuser.commit_log && !read_only && !log_enabled {
            if fail_closed {
                return Err(primary::not_served_open(
                    "switch the brain to the commit log",
                ));
            }
            let stored = activate_log(&*kv, stored, &options, mode)?;
            kv.enable_commit_log(log_settings())?;
            stored
        } else {
            stored
        };
        // Sweep records kept before their source index existed get it. A fail-closed open leaves this upkeep
        // to `serve_as_primary` (`Store::finish_open_upkeep`), refusing only an index of a newer layout now; until
        // then its writes are refused and keyword reads use no index that is not complete.
        let (needs_build, flag_assumed) = if fail_closed {
            keyword::check_index_state(&*kv.snapshot()?)?;
            (false, access_flag::scan_without_write(&*kv)?)
        } else {
            page_body::purge_record::backfill_source_index(&*kv, &|_| Ok(()))?;
            let index = keyword::open_index(&*kv, &|_| Ok(()))?;
            (
                index.needs_build,
                !created && access_flag::scan_at_open(&*kv)?,
            )
        };
        // The schema version is the config the TypeScript migrations keep; a brain that has none
        // (it never was seeded) reports 0.
        let schema_version = config::read_config(&*kv.snapshot()?, "version")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        // A multi-user brain with no commit time yet (just created or just turned on) commits one now, so the records it
        // was seeded with stay below the floor of every later open; a read-only open writes nothing.
        if multiuser_on && !read_only && !fail_closed && kv.last_commit_time()?.is_none() {
            kv.begin_write()?.commit()?;
        }
        let one_writer = kv.occ_stats().is_none();
        let commit_log_on = kv.commit_log_enabled();
        // A logged brain whose records hold a primary lease starts fail-closed (`primary.rs`); any
        // other store is never armed and reads nothing more.
        let primary_state = if fail_closed {
            primary::PrimaryState::Lost(primary::PRIMARY_NOT_SERVED)
        } else if commit_log_on && !read_only {
            primary::PrimaryState::NeverArmed
        } else {
            primary::PrimaryState::Unwatched
        };
        Ok(Store {
            kv,
            env,
            vectors: vectors::VectorCache::default(),
            keyword_vectors: Arc::default(),
            write_context: write_trust::WriteContextSlot::default(),
            info: Arc::new(Mutex::new(StoreInfo {
                brain_id: stored.brain_id,
                format_version: stored.format_version,
                schema_version,
                created,
                commit_log: commit_log_on,
                multiuser: multiuser_on,
                // Multi-user mode runs explicit transactions optimistically (I-1, I-8): they no
                // longer hold the writer.
                serialized_transactions: kv_serializes && !multiuser_on,
            })),
            log_since: stored.log.map(|l| l.since),
            last_position: Arc::new(Mutex::new(None)),
            bound: None,
            flights: Arc::default(),
            builder: Mutex::new(None),
            runs_builder: options.keyword_index_builder,
            flag_assumed,
            held_assumed,
            mirror_dropped_assumed,
            dir: None,
            stamp_rows: multiuser.write_origin && origin.is_some(),
            origin,
            multiuser: multiuser_on,
            open_writes: Arc::default(),
            primary: Arc::new(primary::PrimarySlot::new(primary_state)),
            replicas: Arc::new(replica::ReplicaSet::new(replica_settings)),
            prefold: Arc::new(keyword::PrefoldHint::default()),
            one_writer,
            writes: Arc::new(write_watch::WriteWatch::default()),
        })
        .inspect(|store| {
            if needs_build && store.runs_builder {
                store.start_keyword_index_builder();
            }
        })
    }

    /// A store on the same records with no transaction and no builder: the build thread's handle.
    fn sibling(&self) -> Store {
        Store {
            kv: self.kv.clone(),
            env: self.env.clone(),
            vectors: vectors::VectorCache::default(),
            keyword_vectors: self.keyword_vectors.clone(),
            write_context: write_trust::WriteContextSlot::default(),
            info: Arc::clone(&self.info),
            bound: None,
            flights: self.flights.clone(),
            builder: Mutex::new(None),
            runs_builder: false,
            flag_assumed: self.flag_assumed,
            held_assumed: self.held_assumed,
            mirror_dropped_assumed: self.mirror_dropped_assumed,
            dir: self.dir.clone(),
            origin: self.origin.clone(),
            stamp_rows: self.stamp_rows,
            log_since: self.log_since,
            last_position: self.last_position.clone(),
            multiuser: self.multiuser,
            open_writes: self.open_writes.clone(),
            primary: self.primary.clone(),
            replicas: self.replicas.clone(),
            prefold: Arc::new(keyword::PrefoldHint::default()),
            one_writer: self.one_writer,
            writes: Arc::clone(&self.writes),
        }
    }

    /// Whether the format record says this brain's id was rotated away from `id` (a restore gave
    /// it a fresh one and `FORMAT` has not caught up yet).
    fn rotated_from(&self, id: &str) -> Result<bool> {
        let stored: Option<StoredFormat> = get_json(&*self.kv.snapshot()?, &keys::meta("format"))?;
        Ok(stored.is_some_and(|s| s.rotated_from.as_deref() == Some(id)))
    }

    /// The open-time upkeep a fail-closed open leaves (`open_kv_in`), run by `serve_as_primary` before the fence is
    /// armed: the sweep-record index backfill and the keyword index repair. Returns whether the keyword index build
    /// should run. On a store that ran it at open, each step reads one record and writes nothing.
    fn finish_open_upkeep(&self, fence: &dyn Fn(&mut dyn KvWrite) -> Result<()>) -> Result<bool> {
        page_body::purge_record::backfill_source_index(&*self.kv, fence)?;
        Ok(keyword::open_index(&*self.kv, fence)?.needs_build)
    }

    /// Starts the background build unless one is running on this store.
    fn start_keyword_index_builder(&self) {
        let mut slot = self.builder.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|b| !b.finished()) {
            return;
        }
        *slot = Some(keyword::Builder::start(self.sibling()));
    }

    /// The keyword index state (`None`: this store keeps no index state).
    pub fn keyword_index_state(&self) -> Result<Option<keyword::KeywordIndexState>> {
        Ok(keyword::read_index_state(&*self.read()?)?.map(Into::into))
    }

    /// Runs one build batch of at most `max_pages` pages in its own write transaction and returns
    /// the state it leaves: what the background build does, for callers that step it themselves.
    pub fn keyword_index_build_step(
        &self,
        max_pages: usize,
    ) -> Result<Option<keyword::KeywordIndexState>> {
        Ok(self
            .write(|w| keyword::build_batch(w, max_pages))?
            .map(Into::into))
    }

    /// Compares the stored keyword postings with the postings rebuilt from the first `max_pages`
    /// pages (every page when `None`). Reads one snapshot; writes nothing.
    pub fn keyword_index_verify(
        &self,
        max_pages: Option<u64>,
    ) -> Result<keyword::KeywordIndexReport> {
        let _vectors = self.keyword_vector_scope();
        keyword::verify_index(&*self.read()?, max_pages)
    }

    /// Drops every keyword posting and marks the index incomplete in one transaction, then starts
    /// the build (when this store runs builds). Searches scan until the build completes.
    pub fn keyword_index_rebuild(&self) -> Result<()> {
        self.write(keyword::reset_index)?;
        if self.runs_builder {
            self.start_keyword_index_builder();
        }
        Ok(())
    }

    /// A store on the same brain whose reads and writes run inside `tx` (`transactions.rs`).
    pub(crate) fn bound_to(&self, tx: Arc<transactions::OpenTransaction>) -> Store {
        Store {
            kv: self.kv.clone(),
            // One time for the whole transaction, as PGLite's now() (`transactions.rs`, "Time"): in
            // multi-user mode the start the transaction registered as an open write (`open_writes.rs`).
            env: Arc::new(match tx.registration.start() {
                Some(started_us) => {
                    transactions::TransactionClock::starting_at(self.env.clone(), started_us)
                }
                None => transactions::TransactionClock::starting_now(self.env.clone()),
            }),
            // The cache holds committed snapshots only; a transaction reads its own uncommitted
            // writes, so its store starts with an empty cache of its own, which a savepoint or
            // transaction rollback clears (`transactions.rs`).
            vectors: vectors::VectorCache::default(),
            // Keyword vectors are a pure function of their text, so the transaction shares the
            // brain's cache (`keyword/vector_cache.rs`).
            keyword_vectors: self.keyword_vectors.clone(),
            // The write trust context belongs to the transaction's handle, not the shared store: it
            // starts empty and ends with the handle (`write_trust.rs`, "Lifetime").
            write_context: write_trust::WriteContextSlot::default(),
            info: Arc::clone(&self.info),
            bound: Some(tx),
            flights: self.flights.clone(),
            builder: Mutex::new(None),
            runs_builder: false,
            flag_assumed: self.flag_assumed,
            held_assumed: self.held_assumed,
            mirror_dropped_assumed: self.mirror_dropped_assumed,
            dir: self.dir.clone(),
            origin: self.origin.clone(),
            stamp_rows: self.stamp_rows,
            log_since: self.log_since,
            last_position: self.last_position.clone(),
            multiuser: self.multiuser,
            open_writes: self.open_writes.clone(),
            primary: self.primary.clone(),
            replicas: self.replicas.clone(),
            // One hint for the brain's writes, in a transaction or not: the walk goes on where
            // the last step left it (`keyword/prefold.rs`).
            prefold: Arc::clone(&self.prefold),
            one_writer: self.one_writer,
            writes: Arc::clone(&self.writes),
        }
    }

    /// Opens this store's keyword vector cache for the store call running on this thread
    /// (`keyword/vector_cache.rs`); it closes when the returned scope drops.
    pub(crate) fn keyword_vector_scope(&self) -> keyword::VectorScope {
        keyword::open_vector_scope(&self.keyword_vectors)
    }

    pub fn info(&self) -> StoreInfo {
        self.info.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn brain_id(&self) -> String {
        self.info().brain_id
    }

    /// A seed call moved the committed store to the seeded-store number (`seed::publish_seeded_format`).
    pub(crate) fn set_format_version(&self, version: u32) {
        self.info
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .format_version = version;
    }

    /// A restore gave the committed store a fresh brain id (`restore_quarantine`).
    pub(crate) fn set_brain_id(&self, id: &str) {
        self.info.lock().unwrap_or_else(|e| e.into_inner()).brain_id = id.to_string();
    }

    /// True when the brain was opened in multi-user mode (`OpenOptions::multiuser`).
    pub fn multiuser(&self) -> bool {
        self.multiuser
    }

    /// The commit sequence of the latest commit.
    pub fn commit_version(&self) -> Result<u64> {
        // Inside an optimistic transaction (multi-user mode): its snapshot's, checked at its commit.
        if let Some(seen) = self.bound_commit_version() {
            return seen;
        }
        self.kv.version()
    }

    /// Commits, conflicts and batch sizes of the concurrent write path since open (`None` when
    /// the brain was opened over a single-writer `Kv`).
    pub fn occ_stats(&self) -> Option<occ_kv::OccStatsSnapshot> {
        self.kv.occ_stats()
    }

    /// The `serialized_transactions` capability: true while explicit transactions hold the store's
    /// writer ([`kv::Kv::serializes_explicit_transactions`]) and the brain is not in multi-user mode,
    /// whose explicit transactions run optimistically (interface I-8). True in both store modes with
    /// multi-user mode off.
    pub fn serialized_transactions(&self) -> bool {
        self.kv.serializes_explicit_transactions() && !self.multiuser
    }

    /// The one assertion a lock skip calls. On this path a SQL engine takes a lock (a row lock, an
    /// advisory lock, `SKIP LOCKED`, a page-key lock) and the store takes none: while explicit
    /// transactions hold the writer (`serialized_transactions`), no other commit lands inside the
    /// caller's transaction. In multi-user mode (optimistic explicit transactions) the skip passes
    /// only when the site has a guarantee proven under that mode ([`lock_skips::MULTIUSER_PROVEN`]:
    /// a read validated at commit, a compare-and-set, a single-flight key, a commutative counter).
    /// Otherwise it refuses `engine_capability_missing` naming `site`, before anything is read or
    /// written, so a skip never races. Every call site is counted by
    /// `test/serialized-transactions-guard.test.ts`.
    pub fn assert_serialized_transactions(&self, site: &str) -> Result<()> {
        if self.serialized_transactions() {
            return Ok(());
        }
        let optimistic = self.multiuser && self.kv.serializes_explicit_transactions();
        if optimistic && lock_skips::proven(site).is_some() {
            return Ok(());
        }
        let why = if optimistic {
            "has no guarantee proven under multi-user mode, whose explicit transactions run optimistically"
        } else {
            "skips a lock that only explicit transactions holding the store's writer make safe, and this store does not serialize explicit transactions"
        };
        Err(StoreError::new(
            error::ENGINE_CAPABILITY_MISSING,
            format!("serialized_transactions: {site} {why}"),
        ))
    }

    /// Releases the brain: the record file closes and its lock is given up when the last
    /// reference to the underlying engine is dropped.
    pub fn close(self) {}

    /// A consistent state to read: a snapshot, or the bound transaction's own view (its writes
    /// included).
    pub(crate) fn read(&self) -> Result<Box<dyn KvRead>> {
        let read = match &self.bound {
            Some(tx) => tx.reader(),
            None => self.kv.snapshot()?,
        };
        // A process whose open-time scan could not store the member-access flag reads it as '1'
        // everywhere, the privacy policies' own reads of it included (`access_flag.rs`).
        let read = if self.flag_assumed {
            access_flag::AssumedFlagRead::wrap(read)
        } else {
            read
        };
        // A read-only open of an older native store could not record the owner-only hold: this handle reads it as held
        // (`owner_only_marks::mark_native_at_open`).
        let read = if self.held_assumed {
            owner_only_marks::AssumedHeldRead::wrap(read)
        } else {
            read
        };
        // A read-only open of a store an older build followed could not record it: this handle reads the marker it
        // would have written (`owner_only_marks::check_mirror_at_open`).
        Ok(if self.mirror_dropped_assumed {
            owner_only_marks::DroppedMirrorRead::wrap(read)
        } else {
            read
        })
    }

    /// Runs `f` in a write transaction and commits when it returns `Ok`. An `Err` rolls back.
    /// On a store bound to a transaction, `f` is one statement of it: kept when it returns `Ok`,
    /// dropped when it returns `Err`, committed with the transaction.
    ///
    /// On a store with concurrent writers (`OccKv`) a transaction that read something another
    /// commit changed is run again from a fresh snapshot, so `f` may run more than once; only the
    /// last run's writes are kept. Before each rerun it queues for the keys it lost on, the way a
    /// Postgres writer waits on a row lock. Callers never see `write_conflict` unless a write
    /// loses `WRITE_RETRY_LIMIT` times in a row. A bound statement runs once: the transaction
    /// holds the store's exclusive writer, so nothing can conflict with it.
    ///
    /// Either way `f` writes through the store's write handle chain ([`write_chain`]), made fresh
    /// for each run: a put of a page record that names readers sets the member-access flag in the
    /// same write (`access_flag::FlaggingWriter`).
    pub(crate) fn write<T>(&self, f: impl FnMut(&mut dyn KvWrite) -> Result<T>) -> Result<T> {
        self.write_under(None, f)
    }

    /// [`Store::write`] under the trust context `trust` instead of the handle's write settings. The
    /// shadow seed (`seed.rs`) copies rows with the tiers another engine stored for them.
    pub(crate) fn write_as<T>(
        &self,
        trust: crate::trust::WriteTrust,
        f: impl FnMut(&mut dyn KvWrite) -> Result<T>,
    ) -> Result<T> {
        self.write_under(Some(trust), f)
    }

    /// The body of [`Store::write`] and [`Store::write_as`]: `trust` is the context to stamp under,
    /// or `None` for the handle's write settings.
    fn write_under<T>(
        &self,
        trust: Option<crate::trust::WriteTrust>,
        mut f: impl FnMut(&mut dyn KvWrite) -> Result<T>,
    ) -> Result<T> {
        let _vectors = self.keyword_vector_scope();
        let stamp_trust = || -> Result<crate::trust::WriteTrust> {
            match &trust {
                Some(trust) => Ok(trust.clone()),
                None => self.write_trust(),
            }
        };
        if let Some(tx) = &self.bound {
            // A bound store's env is the transaction's clock (`transactions.rs`, "Time").
            let _clock = crate::env::transaction_clock::open(self.env.clone());
            let trust = stamp_trust()?;
            let meta = self.meta_scope(&trust);
            let _trust = crate::write_trust::stamp_context::open(trust);
            let fencer = self.fencer();
            // On one writer a statement stages and steps as a write of its own does, under the
            // hint it shares with the store that opened the transaction (`keyword/prefold.rs`).
            // A rollback that takes the statement back takes its step's cursor record back with
            // it. Concurrent writers fold as before.
            let one_writer = self.one_writer;
            let ticket = self.prefold.ticket();
            let upkeep = if one_writer {
                keyword::Upkeep::Prefold {
                    hint: &self.prefold,
                    ticket,
                }
            } else {
                keyword::Upkeep::Fold
            };
            // Nothing the vector cache reads while the statement runs is kept (`vectors::CacheGuard`).
            let _statement = self.vectors.statement();
            let out = tx.statement(|w| {
                let fence = fencer.fence(&*w)?;
                // Each statement reads the scope and the lease fences again.
                let scope = self.write_context.scope(|| self.env.now_micros());
                let value = write_chain(w, &scope, upkeep, &mut f)?;
                if let Some(meta) = with_fence(meta.meta(), fence) {
                    w.set_commit_meta(meta);
                }
                Ok(value)
            });
            if one_writer {
                match &out {
                    Ok(_) => self.prefold.publish(ticket),
                    Err(_) => self.prefold.reset(),
                }
            }
            return out;
        }
        // Multi-user mode: the write is open from here until it commits or gives up, every rerun
        // included, so the cycle's listing instant stays before its stamps (`open_writes.rs`).
        let _open = if self.multiuser {
            self.open_writes.open(&*self.env).1
        } else {
            open_writes::OpenWrite::none()
        };
        // Until this write commits or fails, a page it writes may not be visible to a reader, and carries the time it began
        // (`write_watch.rs`; in multi-user mode the listing instant is held back by `open_writes.rs` above).
        let _in_flight = self.writes.begin(self.env.now_micros());
        // The primary fence is judged again in every run: a state or lease change before a retry is seen.
        let fencer = self.fencer();
        let one_writer = self.one_writer;
        let mut locked: std::collections::BTreeSet<Vec<u8>> = std::collections::BTreeSet::new();
        let mut attempt = 0u32;
        // One absolute deadline for every run (multi-user mode only; `None` waits as before).
        let deadline = call_context::deadline();
        loop {
            let mut tx = if locked.is_empty() {
                self.kv.begin_write()?
            } else if deadline.is_some() {
                self.kv.begin_write_locked_until(&locked, deadline)?
            } else {
                self.kv.begin_write_locked(&locked)?
            };
            let ticket = self.prefold.ticket();
            let upkeep = if one_writer {
                keyword::Upkeep::Prefold {
                    hint: &self.prefold,
                    ticket,
                }
            } else {
                keyword::Upkeep::Fold
            };
            let outcome = {
                let _clock = crate::env::transaction_clock::open(self.env.clone());
                let trust = stamp_trust()?;
                let meta = self.meta_scope(&trust);
                let _trust = crate::write_trust::stamp_context::open(trust);
                let fence = fencer.fence(&*tx);
                let body = std::time::Instant::now();
                // Each attempt reads the scope and the lease fences again.
                let scope = self.write_context.scope(|| self.env.now_micros());
                match fence.and_then(|fence| {
                    write_chain(&mut *tx, &scope, upkeep, &mut f).map(|v| (v, fence))
                }) {
                    Ok((value, fence)) => {
                        commit_profile::note_write_body(body);
                        if let Some(meta) = with_fence(meta.meta(), fence) {
                            tx.set_commit_meta(meta);
                        }
                        tx.commit_position().map(|at| {
                            self.note_commit(at);
                            value
                        })
                    }
                    Err(e) => Err(e),
                }
            };
            // The pre-fold's cursor moves only with a kept commit; any failure forgets the hint.
            match &outcome {
                Ok(_) => self.prefold.publish(ticket),
                Err(_) => self.prefold.reset(),
            }
            match outcome {
                Err(e) if e.code == error::WRITE_CONFLICT => {
                    attempt += 1;
                    if attempt >= WRITE_RETRY_LIMIT {
                        return Err(StoreError::new(
                            error::WRITE_CONFLICT,
                            format!("gave up after {attempt} attempts: {}", e.message),
                        ));
                    }
                    if let Some(key) = occ_kv::conflict_key(&e) {
                        locked.insert(key);
                    }
                }
                other => return other,
            }
        }
    }

    fn format_record(&self, options: &OpenOptions) -> Result<FormatRecord> {
        let info = self.info();
        Ok(FormatRecord {
            format_version: info.format_version,
            engine_abi: options.engine_abi,
            catalog_version: options.catalog_version,
            schema_version: info.schema_version,
            brain_id: info.brain_id,
            created_by: options.created_by.clone(),
            log: self.log_since.map(|since| format::FormatLog { since }),
        })
    }

    /// The commit-meta scope of one write run in multi-user mode (`None` while it is off, so the
    /// write runs exactly as before): journal rows the run admits are stamped with this open's
    /// origin, and the commit names the run's requests and principal.
    fn meta_scope(&self, trust: &crate::trust::WriteTrust) -> MetaScope {
        let attribution = &trust.attribution;
        MetaScope {
            // A frame for every write run, the mode off included, so a write that runs inside another
            // brain's write never sees that brain's origin or adds to its requests.
            guard: commit_log::scope::open(
                self.origin
                    .as_ref()
                    .filter(|_| self.stamp_rows)
                    .map(|o| (**o).clone()),
            ),
            origin: self.origin.clone(),
            request_id: attribution.request_id.clone(),
            writer: attribution.principal_kind.as_ref().map(|kind| {
                format!(
                    "{kind}:{}",
                    attribution.principal_id.as_deref().unwrap_or("")
                )
            }),
        }
    }

    /// Installs the accept hook of this brain's record file (`commit_log::AcceptHook`), for
    /// observation only: called for each accepted transaction, in commit order, with its position and
    /// its commit time. Starts the commit clock when the brain's open did not (multi-user mode starts
    /// it at open). Install it before the brain takes writes.
    pub fn set_accept_hook(&self, hook: commit_log::AcceptHook) -> Result<()> {
        // The commit clock writes its durable time only while the multi-user switch is on.
        if !self.multiuser {
            return Err(StoreError::new(
                error::INVALID_STATE,
                "the accept hook needs multi-user mode (GBRAIN_RUST_MULTIUSER=1)",
            ));
        }
        self.kv.set_commit_clock(self.env.clone(), Some(hook))
    }

    /// The newest durable commit time (multi-user mode, `commit_log::CommitClock`): the floor every
    /// later commit time is above, across restarts and other processes opening this store. `None`
    /// before the first timed commit.
    pub fn last_commit_time(&self) -> Result<Option<i64>> {
        self.kv.last_commit_time()
    }

    /// Where the commit log starts, when this brain keeps one (`None` otherwise).
    pub fn commit_log_since(&self) -> Option<CommitPosition> {
        self.log_since
    }

    /// Up to `max` commit records after `after` (`None`: from where the log starts), read from
    /// one snapshot (I-4). The records carry every key family, so this is a store-internal read:
    /// nothing outside the store and its tests reads them. `invalid_state` when the brain keeps
    /// no log.
    pub fn read_commit_log(&self, after: Option<CommitPosition>, max: usize) -> Result<LogPage> {
        commit_log::read_commit_log(&*self.kv.snapshot()?, after, max)
    }

    /// The position the newest finished write or transaction of this handle committed at
    /// (`None` before the first). Writes that commit nothing report the end of the batch they saw.
    pub fn last_commit_position(&self) -> Option<CommitPosition> {
        *self.last_position.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Notes a finished commit's position; the newest one wins when several finish at once.
    pub(crate) fn note_commit(&self, at: CommitPosition) {
        let mut last = self.last_position.lock().unwrap_or_else(|p| p.into_inner());
        if last.is_none_or(|l| at > l) {
            *last = Some(at);
        }
    }

    /// `read_commit_log` with every record as the bytes the store holds, unchanged (I-4.v2), for a
    /// wire that ships them to a follower (`follower::Follower::apply_raw`). The page's `records`
    /// are left empty; both come from one snapshot.
    pub fn read_commit_log_raw(
        &self,
        after: Option<CommitPosition>,
        max: usize,
    ) -> Result<(LogPage, commit_log::RawRecords)> {
        let read = self.kv.snapshot()?;
        let mut page = commit_log::read_commit_log(&*read, after, max)?;
        let mut raw = Vec::with_capacity(page.records.len());
        for record in std::mem::take(&mut page.records) {
            let bytes = read
                .get(&commit_log::record_key(record.position))?
                .ok_or_else(|| {
                    StoreError::new(
                        error::STORE_CORRUPT,
                        "a commit record went missing mid-read",
                    )
                })?;
            raw.push((record.position, bytes));
        }
        Ok((page, raw))
    }
}

/// One write run's commit-meta scope (`Store::meta_scope`).
struct MetaScope {
    guard: commit_log::scope::Guard,
    /// `None` while multi-user mode is off: the write then sets no commit meta.
    origin: Option<Arc<commit_log::scope::RowOrigin>>,
    request_id: Option<String>,
    writer: Option<String>,
}

impl MetaScope {
    /// The run's commit meta, or `None` while multi-user mode is off.
    fn meta(&self) -> Option<commit_log::CommitMeta> {
        let origin = self.origin.as_ref()?;
        Some(commit_log::scope::meta_of(
            Some(origin),
            self.guard.take(),
            self.request_id.clone(),
            self.writer.clone(),
        ))
    }
}

/// A run's commit meta with the primary fence it was written under (`primary.rs`), if any.
fn with_fence(
    meta: Option<commit_log::CommitMeta>,
    fence: Option<commit_log::CommitFence>,
) -> Option<commit_log::CommitMeta> {
    match (meta, fence) {
        (meta, None) => meta,
        (meta, Some(fence)) => Some(commit_log::CommitMeta {
            fence: Some(Box::new(fence)),
            ..meta.unwrap_or_default()
        }),
    }
}

/// How `open_kv_in` may touch the records: a writable open (with the brain directory, for the
/// `FORMAT` stamp of a switch to the commit log), or a read-only one.
#[derive(Clone, Copy)]
enum OpenMode<'a> {
    Write { dir: Option<&'a Path> },
    ReadOnly,
}

/// The message of the refusal of a multi-user open that asks for the commit log or write origin
/// without naming this machine (`invalid_argument`): every commit record and stamped row names it. The binding's caller opens again with the host id when it sees it.
pub const HOST_ID_REQUIRED: &str = "multi-user write origin needs this machine's host id (GBRAIN_RUST_COMMIT_LOG=1 or GBRAIN_RUST_WRITE_ORIGIN=1); nothing was changed";

/// The refusal of a writable open of a commit log brain without the log.
fn log_required() -> StoreError {
    StoreError::new(
        error::FORMAT_UNKNOWN,
        format!(
            "this brain keeps a commit log (store format {LOG_FORMAT_VERSION}) and is opened for writing only with the log on: set GBRAIN_RUST_MULTIUSER=1; nothing was changed"
        ),
    )
}

/// Switches a brain to the commit log in one exclusive write: the format record becomes the log
/// format (keeping the base format as `log.base_format`) and the log's meta record is written,
/// with `since` the position of this very commit. `FORMAT` is stamped first, so an older build
/// refuses the brain before it opens the record file even if this commit never lands; the open
/// writes `FORMAT` again from the records afterwards.
/// Its one raw write holds only the format record and the log's meta record, no page record, so it
/// needs no flagging writer (`access_flag.rs` counts it).
fn activate_log(
    kv: &dyn Kv,
    stored: StoredFormat,
    options: &OpenOptions,
    mode: OpenMode<'_>,
) -> Result<StoredFormat> {
    let mut tx = kv.begin_write_exclusive()?;
    let mut current: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap_or(stored);
    if current.log.is_some() {
        return Ok(current);
    }
    let since = CommitPosition::new(kv.version()? + 1, 0);
    current.log = Some(StoredLog {
        since,
        base_format: current.format_version,
    });
    current.format_version = LOG_FORMAT_VERSION;
    if let OpenMode::Write { dir: Some(dir) } = mode {
        let schema_version = config::read_config(&*tx, "version")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        format::write(
            dir,
            &FormatRecord {
                format_version: LOG_FORMAT_VERSION,
                engine_abi: options.engine_abi,
                catalog_version: options.catalog_version,
                schema_version,
                brain_id: current.brain_id.clone(),
                created_by: options.created_by.clone(),
                log: Some(format::FormatLog { since }),
            },
        )?;
    }
    put_json(&mut *tx, &keys::meta("format"), &current)?;
    commit_log::write_activation(&mut *tx, since)?;
    let at = tx.commit_position()?;
    if at != since {
        return Err(StoreError::new(
            error::STORE_CORRUPT,
            format!(
                "the commit log's activation committed at {}, not at {}",
                at.token(),
                since.token()
            ),
        ));
    }
    Ok(current)
}

/// The open-time owner-only checks of an existing store (`owner_only_marks::mark_native_at_open` and
/// `check_mirror_at_open`): whether this handle must read the store as held, and whether it must read the
/// mirror marker as dropped. A fail-closed open (`primary.rs`) writes nothing, so it records neither: it
/// reads a store without the native-store marker as held, which hides more and shows nothing, and the next
/// open that may write records the marks.
fn open_native_marks(kv: &dyn Kv, fail_closed: bool) -> Result<(bool, bool)> {
    if fail_closed {
        let unmarked = kv
            .snapshot()?
            .get(&owner_only_marks::native_key())?
            .is_none();
        return Ok((unmarked, false));
    }
    Ok((
        owner_only_marks::mark_native_at_open(kv)?,
        owner_only_marks::check_mirror_at_open(kv)?,
    ))
}

/// Runs `f` on the store's write handle chain over `inner`: every `Store::write` run (one OCC
/// attempt, or one bound statement) goes through it, and it ends the run's handle work before
/// the run is kept. Today the chain is
/// `keyword::IndexingWriter(write_scope::ScopeGuardWriter(access_flag::FlaggingWriter(keyed_index::KeyedWriter(inner))))`;
/// the scope guard checks every guarded row change the run makes against `scope` (`write_scope.rs`)
/// and writes nothing of its own. A wrapper added later
/// goes inside the flagging writer, and each wrapper forwards the special `KvWrite` primitives (`allocate`,
/// `raise_counter`, `add_i64`, `counter_below`). The keyed writer flushes last, after the keyword postings, so it
/// sees every record the run wrote.
fn write_chain<T>(
    inner: &mut dyn KvWrite,
    scope: &write_scope::WriteScope,
    upkeep: keyword::Upkeep<'_>,
    f: &mut impl FnMut(&mut dyn KvWrite) -> Result<T>,
) -> Result<T> {
    // The engine swap's fence, read on this run's own transaction so the read joins its read set.
    swap_fence::check(&*inner)?;
    let mut keyed = keyed_index::KeyedWriter::new(inner);
    let value = {
        let mut flagging = access_flag::FlaggingWriter(&mut keyed);
        let mut guard = write_scope::ScopeGuardWriter::new(&mut flagging, scope);
        let mut indexing = keyword::IndexingWriter::new(&mut guard, upkeep);
        let value = f(&mut indexing)?;
        indexing.flush()?;
        value
    };
    keyed.flush()?;
    Ok(value)
}

/// The format record kept inside the store (the copy `FORMAT` is rebuilt from).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub(crate) struct StoredFormat {
    pub format_version: u32,
    pub brain_id: String,
    pub created_at_us: i64,
    /// Set on a commit log brain (`LOG_FORMAT_VERSION`); absent, and not written, otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<StoredLog>,
    /// Set by a restore that gave the brain a fresh id: the id it had before. `FORMAT` is rebuilt
    /// from this record, so one that still names this id is stale, not another brain's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotated_from: Option<String>,
}

/// `log` of the format record of a commit log brain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
pub(crate) struct StoredLog {
    /// The activation commit.
    pub since: CommitPosition,
    /// The format the records are in: the base format migrations run from.
    pub base_format: u32,
}

/// The config key of the write gate's scan baseline (TypeScript `WRITE_GATE_SCAN_BASELINE_KEY`).
pub const WRITE_GATE_SCAN_BASELINE_KEY: &str = "write_gate.scan_baseline";

/// The detector version a fresh brain's scan baseline carries when the caller names none (the TypeScript
/// `WRITE_GATE_DETECTOR_VERSION` when this store was written).
pub const DEFAULT_WRITE_GATE_DETECTOR_VERSION: u32 = 2;

/// Upgrades a brain in an older format to `FORMAT_VERSION` in one write transaction, so a crash
/// leaves either the old brain or the new one. Format 1 to 2 folds the JSON counter records into
/// the per-counter records; 2 to 3 rewrites the projection jobs in their compact form
/// (`format.rs`); an upgrade from format 3 or older starts an empty, incomplete keyword index
/// (`keyword/index_build.rs`), 4 to 5 rewrites nothing (a take stored before its trust tier
/// reads `unknown`), so a format-4 brain keeps its postings, and 5 to 6 carries over the records
/// the v0.60.766.0 addon's shadow seed kept in other shapes (`seed/format_5.rs`), 6 to 7 moves the
/// loop mutes off the take purge prefix (`facts/key_split.rs`), 7 to 8 moves the shared-skill
/// token secret off the member links' prefix (`access_key_split.rs`), 8 or 9 to 12 builds the keyed
/// lookups (`keyed_index.rs`), 12 to 13 writes nothing (a brain before 13 has no pending keyword
/// record, `keyword/pending.rs`), 13 or older to 14 deletes the legacy word postings
/// (`legacy_postings.rs`), 14 to 20 writes nothing (a brain before 20 has no pre-folded
/// keyword key, `keyword/prefold.rs`) and 20 to 25 builds the segment-text lookups
/// (`keyed_index::build_segment_refs`). The format record is re-read inside the transaction:
/// another handle on the same records may have upgraded the brain first. A store at this build's seeded number
/// (`SEEDED_FORMAT_VERSION`) is not upgraded: the seed moves a store to that number (`seed::mark_seeded_at_open`) after
/// its native upgrade. A store at an older seeded number (`format::OLDER_SEEDED_FORMATS`, 19) takes the native steps
/// from the format its records are at (20) and moves to `SEEDED_FORMAT_VERSION`, in the same one transaction.
fn upgrade_format(kv: &dyn Kv) -> Result<StoredFormat> {
    upgrade_format_to(kv, FORMAT_VERSION)
}

/// [`upgrade_format`] to `target`, the format it stamps. Each step runs only for a brain older
/// than the format that introduced it, never because the brain is older than `target`, so a later
/// format's upgrade does not run an earlier format's step again. Tests pass a `target` above
/// `FORMAT_VERSION` to act as the next build.
fn upgrade_format_to(kv: &dyn Kv, target: u32) -> Result<StoredFormat> {
    let mut tx = kv.begin_write_exclusive()?;
    let stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?
        .ok_or_else(|| StoreError::new(error::STORE_CORRUPT, "the format record went missing"))?;
    // A commit log brain keeps its records' format as `log.base_format`: the steps run from it,
    // inside the log (the caller enabled it), and only the base moves.
    let base_version = stored
        .log
        .map_or(stored.format_version, |log| log.base_format);
    format::check_version(base_version)?;
    // A seeded store holds the records of a native format (`format::records_format`): an older seeded number takes the
    // native steps from there and moves to `SEEDED_FORMAT_VERSION`; this build's seeded number has nothing to do.
    let seeded = format::is_seeded(base_version);
    let base = format::records_format(base_version);
    if base >= target {
        return Ok(stored);
    }
    let mut stored = stored;
    if base == 1 {
        chunks::fold_format_1_stats(&mut *tx)?;
        journal::fold_format_1_counters(&mut *tx)?;
    }
    if base <= 2 {
        persistence::projection_queue::compact_format_2_jobs(&mut *tx)?;
    }
    if base <= 3 {
        // Format 4 keeps keyword postings: the build starts from an empty, incomplete index.
        keyword::reset_index(&mut *tx)?;
    }
    // Format 5 stores a take's trust tier in its record. A take stored before reads `unknown`, the
    // column default, so the step rewrites nothing; the number keeps an older build from rewriting
    // a take without its tier.
    // Format 6: the records the v0.60.766.0 addon's shadow seed wrote at format 5 in other shapes
    // are carried over to this build's, or the brain is refused with the re-seed steps.
    if base <= 5 {
        let from = base;
        seed::carry_over_format_5(&mut *tx).map_err(|e| {
            carry_over_failure(
                e,
                format!("store format {from} was not upgraded: carrying over its records failed"),
                format!(
                    "this brain was written by an older gbrain Rust addon (store format {from}) and holds a record this build cannot carry over"
                ),
            )
        })?;
    }
    // Format 7: the loop mutes leave the take purge ledger's `F 0x10` prefix for `F 0x11`, or the
    // brain is refused naming the record that is neither.
    if base <= 6 {
        let from = base;
        facts::key_split::split_take_purges_from_loop_mutes(&mut *tx).map_err(|e| {
            carry_over_failure(
                e,
                format!("store format {from} was not upgraded: sorting its take purges from its loop mutes failed"),
                format!(
                    "this brain (store format {from}) holds a record this build cannot sort into the take purge ledger or the loop mutes"
                ),
            )
        })?;
    }
    // Format 8: the shared-skill token secret leaves the member links' `x 0x04` prefix for `x 0x0d`,
    // or the brain is refused naming the record that is neither.
    if base <= 7 {
        let from = base;
        access_key_split::split_token_secret_from_member_links(&mut *tx).map_err(|e| {
            carry_over_failure(
                e,
                format!("store format {from} was not upgraded: sorting its token secret from its member links failed"),
                format!(
                    "this brain (store format {from}) holds a record this build cannot sort into the access member links or the shared-skill token secret"
                ),
            )
        })?;
    }
    // Format 9 built the keyed lookups (`keyed_index.rs`); format 12 added the updated-order
    // entry (`keyed_index::REBUILT_AT_FORMAT`). Both are built from the records, after every step above has left them in
    // this build's shapes: every keyed entry is dropped and rewritten in this one transaction.
    if base < keyed_index::REBUILT_AT_FORMAT {
        keyed_index::rebuild(&mut *tx)?;
    } else if base < keyed_index::SEGMENT_REFS_AT_FORMAT {
        // The segment-text entries (`keyed_index::SEGMENT_NAMED`, `SEGMENT_RECORDED`) are built from the manifest rows and
        // recorded texts, in this one transaction; the other keyed entries are kept as they are.
        keyed_index::build_segment_refs(&mut *tx)?;
    }
    // The legacy word postings are gone (`legacy_postings.rs`), deleted in this one transaction,
    // for a brain older than the format that dropped them.
    if base < legacy_postings::DROPPED_AT_FORMAT {
        legacy_postings::delete_all(&mut *tx)?;
    }
    // Format 20 lets the pre-fold (`keyword/prefold.rs`) write a pending document's posting keys
    // ahead of its forward record. A brain before 20 has no such key, so the step writes nothing:
    // only the number moves, and a build that stops at 14 refuses the brain.
    let number = if seeded {
        format::SEEDED_FORMAT_VERSION
    } else {
        target
    };
    match stored.log.as_mut() {
        Some(log) => log.base_format = number,
        None => stored.format_version = number,
    }
    put_json(&mut *tx, &keys::meta("format"), &stored)?;
    // A store an earlier build seeded (it holds a seed record) moves to the seeded number in this same transaction,
    // so no commit leaves it at the native number, where a build of the native line would open it and read it
    // without its row marks. This holds for an open that keeps the seed's number too: the upgrade has already
    // changed that number, so no build that opened the store before can open it now.
    seed::set_seeded_format_if_seeded(&mut *tx)?;
    let stored = get_json(&*tx, &keys::meta("format"))?.unwrap_or(stored);
    tx.commit()?;
    Ok(stored)
}

/// What the open reports when a format carry-over step fails. A record the step cannot convert is
/// `shadow_reseed_required`, naming the record and the re-seed steps. A file system or storage
/// engine failure (`StoreError::is_storage_failure`) keeps its own code and says nothing about
/// re-seeding, because it is not about the records and a re-seed would not fix it. Either way the
/// transaction is dropped and nothing changed.
fn carry_over_failure(e: StoreError, failed: String, refused: String) -> StoreError {
    if e.is_storage_failure() {
        return StoreError::new(
            e.code,
            format!("{failed}: {}; nothing was changed", e.message),
        );
    }
    StoreError::new(
        error::SHADOW_RESEED_REQUIRED,
        format!(
            "{refused}: {}; nothing was changed. Re-seed the shadow store: {}",
            e.message,
            seed::RESEED_STEPS
        ),
    )
}

/// Records a fresh brain starts with, written in the same transaction as its format record: the
/// schema version config (`getConfig('version')`), the caller's `initial_config` rows, the trust backfill
/// completion and the write-gate scan baseline (what migrations v226 and v227 write on an empty brain), the
/// `default` source, the shared-skill catalog token secret and a complete, empty keyword index.
fn seed(tx: &mut dyn KvWrite, env: &dyn Env, options: &OpenOptions) -> Result<()> {
    tx.put(
        &keys::text(keys::CONFIG, &["version"]),
        options.schema_version.to_string().as_bytes(),
    )?;
    // Migration v226 marks the trust backfill complete on an empty brain (`trust.backfill_completed_at`, millisecond ISO
    // text), so doctor `trust_tiers` does not ask a fresh brain to run it. A caller's `initial_config` row of the same
    // key wins.
    let now = env::iso(env.now_micros());
    tx.put(
        &keys::text(keys::CONFIG, &["trust.backfill_completed_at"]),
        format!("{}Z", &now[..now.len() - 4]).as_bytes(),
    )?;
    // Migration v227: no row is older than the write gate, so the legacy trust scan and `trust claim-sources` have
    // nothing to cover (`write_gate.scan_baseline`), recorded under the caller's detector version.
    tx.put(
        &keys::text(keys::CONFIG, &[WRITE_GATE_SCAN_BASELINE_KEY]),
        scan_baseline(
            options
                .write_gate_detector_version
                .unwrap_or(DEFAULT_WRITE_GATE_DETECTOR_VERSION),
        )
        .as_bytes(),
    )?;
    for (key, value) in &options.initial_config {
        if key.is_empty() || key == "version" {
            return Err(StoreError::invalid(format!(
                "initial config key {key:?} is not allowed"
            )));
        }
        tx.put(&keys::text(keys::CONFIG, &[key.as_str()]), value.as_bytes())?;
    }
    access_flag::record_scan_done(tx)?;
    sources::seed_default_source(tx, env)?;
    shared_skill_members::seed_state(tx, env)?;
    // No documents yet, so the keyword index is complete.
    keyword::seed_complete_index(tx)
}

/// The scan baseline of an empty brain, as Postgres prints the `jsonb` that migration v227 stores
/// (shorter keys first): the gate is live from the first row, so the legacy scan has nothing to read.
fn scan_baseline(detector: u32) -> String {
    format!(
        r#"{{"until": {{"facts": 0, "pages": 0, "takes": 0, "timeline_entries": 0}}, "detector_version": {detector}}}"#
    )
}

#[cfg(test)]
mod concurrency_tests {
    use super::*;
    use std::sync::mpsc::channel;
    use std::time::Duration;

    fn open(name: &str) -> (Store, std::path::PathBuf) {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let options = OpenOptions {
            concurrent_writes: true,
            ..OpenOptions::default()
        };
        let store = Store::open_dir(&dir.join("brain"), options).unwrap();
        (store, dir)
    }

    fn key(n: u8) -> Vec<u8> {
        keys::meta(&format!("test/{n}"))
    }

    #[test]
    fn a_write_does_not_wait_for_another_open_write_on_other_keys() {
        let (store, dir) = open("occ-parallel");
        let store = Arc::new(store);
        let (inside_tx, inside) = channel();
        let (release_tx, release) = channel::<()>();
        let a = {
            let store = store.clone();
            std::thread::spawn(move || {
                store
                    .write(|tx| {
                        tx.put(&key(1), b"a")?;
                        let _ = inside_tx.send(());
                        let _ = release.recv_timeout(Duration::from_secs(30));
                        Ok(())
                    })
                    .unwrap()
            })
        };
        inside.recv().unwrap();
        // A is mid-transaction. On a single-writer store this write would block until A ends.
        let (done_tx, done) = channel();
        let b = {
            let store = store.clone();
            std::thread::spawn(move || {
                store.write(|tx| tx.put(&key(2), b"b")).unwrap();
                let _ = done_tx.send(());
            })
        };
        done.recv_timeout(Duration::from_secs(10))
            .expect("a disjoint write waited for an open write");
        release_tx.send(()).unwrap();
        a.join().unwrap();
        b.join().unwrap();
        let read = store.read().unwrap();
        assert_eq!(read.get(&key(1)).unwrap().as_deref(), Some(&b"a"[..]));
        assert_eq!(read.get(&key(2)).unwrap().as_deref(), Some(&b"b"[..]));
        drop(read);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_write_whose_read_went_stale_runs_again_and_is_the_last_writer() {
        let (store, dir) = open("occ-stale");
        let store = Arc::new(store);
        store.write(|tx| tx.put(&key(1), b"0")).unwrap();
        let (inside_tx, inside) = channel();
        let (release_tx, release) = channel::<()>();
        let a = {
            let store = store.clone();
            std::thread::spawn(move || {
                let mut runs = 0;
                store
                    .write(|tx| {
                        runs += 1;
                        let seen = tx.get(&key(1))?.unwrap();
                        if runs == 1 {
                            let _ = inside_tx.send(());
                            let _ = release.recv_timeout(Duration::from_secs(30));
                        }
                        let mut next = seen.clone();
                        next.extend_from_slice(b"+a");
                        tx.put(&key(1), &next)
                    })
                    .unwrap();
                runs
            })
        };
        inside.recv().unwrap();
        // B changes what A read while A is open.
        store
            .write(|tx| {
                let mut v = tx.get(&key(1))?.unwrap();
                v.extend_from_slice(b"+b");
                tx.put(&key(1), &v)
            })
            .unwrap();
        release_tx.send(()).unwrap();
        assert_eq!(a.join().unwrap(), 2, "the stale write was not run again");
        // As under a Postgres row lock: A saw B's update and wrote after it. Nothing is lost.
        let read = store.read().unwrap();
        assert_eq!(read.get(&key(1)).unwrap().as_deref(), Some(&b"0+b+a"[..]));
        drop(read);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn read_modify_write_increments_from_many_threads_are_never_lost() {
        let (store, dir) = open("occ-increments");
        let store = Arc::new(store);
        let threads: Vec<_> = (0..16)
            .map(|_| {
                let store = store.clone();
                std::thread::spawn(move || {
                    for _ in 0..50 {
                        store
                            .write(|tx| {
                                let n = tx
                                    .get(&key(1))?
                                    .map(|b| u64::from_be_bytes(b.try_into().unwrap()))
                                    .unwrap_or(0);
                                tx.put(&key(1), &(n + 1).to_be_bytes())
                            })
                            .unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let read = store.read().unwrap();
        let n = u64::from_be_bytes(read.get(&key(1)).unwrap().unwrap().try_into().unwrap());
        assert_eq!(n, 16 * 50);
        let stats = store.occ_stats().unwrap();
        assert!(stats.batches <= stats.commits);
        drop(read);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn write_skew_is_refused_as_serializable_postgres_would() {
        // Two writers each read both keys and write one. One of them must see the other's write.
        let (store, dir) = open("occ-skew");
        let store = Arc::new(store);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = (1..=2u8)
            .map(|me| {
                let (store, barrier) = (store.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let mut first = true;
                    store
                        .write(|tx| {
                            let other = tx.get(&key(3 - me))?;
                            if first {
                                first = false;
                                barrier.wait();
                            }
                            if other.is_none() {
                                tx.put(&key(me), b"on")?;
                            }
                            Ok(())
                        })
                        .unwrap();
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let read = store.read().unwrap();
        let on = (1..=2)
            .filter(|n| read.get(&key(*n)).unwrap().is_some())
            .count();
        assert_eq!(on, 1, "both writers acted on a stale read");
        drop(read);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// What an older build does with a newer brain (rust/docs/store/format.md, "Older builds"): it
/// refuses before it writes anything, with `format_unknown`, and leaves every file as it was.
/// `Store::open_dir_in` opens with the format list an older build was shipped with.
#[cfg(test)]
mod older_build_tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    /// Every file under `dir`, by path, with its bytes.
    fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut out = BTreeMap::new();
        let mut todo = vec![dir.to_path_buf()];
        while let Some(at) = todo.pop() {
            for entry in fs::read_dir(&at).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    todo.push(path);
                } else {
                    out.insert(path.clone(), fs::read(&path).unwrap());
                }
            }
        }
        out
    }

    /// A closed brain with one committed record, stamped `version` in `FORMAT` and in its format
    /// record. At `FORMAT_VERSION` it is this build's own format; above it, the stamp is all an
    /// older build looks at before it refuses.
    fn brain_at(name: &str, version: u32) -> PathBuf {
        let dir = fresh_dir(name).join("brain");
        let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
        store
            .write(|tx| {
                tx.put(&keys::meta("test/older-build"), b"kept")?;
                let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap();
                stored.format_version = version;
                put_json(tx, &keys::meta("format"), &stored)
            })
            .unwrap();
        drop(store);
        let mut record = format::read(&dir).unwrap().unwrap();
        record.format_version = version;
        format::write(&dir, &record).unwrap();
        dir
    }

    fn assert_refused(dir: &Path, known: &[u32], version: u32) {
        // The message names the base formats only, not the commit log format (`format::check_version_in`).
        let named: Vec<u32> = known
            .iter()
            .copied()
            .filter(|v| *v != LOG_FORMAT_VERSION)
            .collect();
        let before = files(dir);
        let err = Store::open_dir_in(dir, OpenOptions::default(), known)
            .err()
            .expect("an older build must refuse a newer brain");
        assert_eq!(err.code, crate::error::FORMAT_UNKNOWN);
        assert_eq!(
            err.message,
            format!(
                "this brain has store format {version}, newer than the formats this build opens ({named:?}); nothing was changed"
            )
        );
        let after = files(dir);
        let changed: Vec<String> = before
            .keys()
            .chain(after.keys())
            .filter(|path| before.get(*path) != after.get(*path))
            .map(|path| {
                let (a, b) = (before.get(path), after.get(path));
                let first = match (a, b) {
                    (Some(a), Some(b)) => a
                        .iter()
                        .zip(b.iter())
                        .position(|(x, y)| x != y)
                        .map(|i| (i, a[i], b[i])),
                    _ => None,
                };
                format!(
                    "{} ({:?} -> {:?} bytes, first differing byte {first:?})",
                    path.strip_prefix(dir).unwrap_or(path).display(),
                    a.map(Vec::len),
                    b.map(Vec::len)
                )
            })
            .collect();
        assert!(
            changed.is_empty(),
            "a refused open changed files: {changed:?}"
        );
    }

    #[test]
    fn a_format_2_build_refuses_a_format_3_brain_and_changes_no_byte() {
        let dir = brain_at("older-2-vs-3", 3);
        assert_refused(&dir, &[1, 2], 3);
        // Without FORMAT the format record decides, still before any write.
        fs::remove_file(dir.join(format::FORMAT_FILE)).unwrap();
        assert_refused(&dir, &[1, 2], 3);
        // The brain is whole: this build opens it, rebuilds FORMAT and reads the record.
        let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
        let kept = store.read().unwrap().get(&keys::meta("test/older-build"));
        assert_eq!(kept.unwrap().as_deref(), Some(&b"kept"[..]));
        drop(store);
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }

    /// A real commit log brain (written by this build with the log on) is refused by a build that
    /// opens only the base formats, with and without `FORMAT`, and no byte changes; this build's
    /// own refusal message names the base formats only.
    #[test]
    fn a_build_without_the_log_refuses_a_log_brain_and_changes_no_byte() {
        let dir = fresh_dir("older-vs-log").join("brain");
        let options = OpenOptions {
            multiuser: true,
            multiuser_writes: MultiUserWrites {
                commit_log: true,
                host_id: Some("d0000000-0000-4000-8000-0000000000d1".into()),
                ..MultiUserWrites::default()
            },
            keyword_index_builder: false,
            ..OpenOptions::default()
        };
        let store = Store::open_dir(&dir, options).unwrap();
        store
            .write(|tx| tx.put(&keys::meta("test/older-build"), b"kept"))
            .unwrap();
        drop(store);
        assert_refused(&dir, FORMAT_VERSIONS, LOG_FORMAT_VERSION);
        fs::remove_file(dir.join(format::FORMAT_FILE)).unwrap();
        assert_refused(&dir, FORMAT_VERSIONS, LOG_FORMAT_VERSION);
        let _ = fs::remove_dir_all(dir.parent().unwrap());
        // An unknown format: this build's refusal lists the base formats as it always did.
        let err = format::check_version_in(99, OPENED_FORMATS).unwrap_err();
        assert_eq!(
            err.message,
            format!(
                "this brain has store format 99, newer than the formats this build opens ({FORMAT_VERSIONS:?}); nothing was changed"
            )
        );
    }

    /// An open that must find its brain refuses an empty or missing directory and creates nothing; the default still
    /// creates one.
    #[test]
    fn an_open_without_create_missing_refuses_a_directory_without_a_brain_and_creates_nothing() {
        let root = fresh_dir("create-missing");
        let missing = root.join("gone");
        let options = || OpenOptions {
            create_missing: false,
            keyword_index_builder: false,
            ..OpenOptions::default()
        };
        let err = Store::open_dir(&missing, options()).err().unwrap();
        assert_eq!(err.code, error::STORE_MISSING);
        assert!(!missing.exists(), "the refused open created the directory");
        fs::create_dir_all(&missing).unwrap();
        assert_eq!(
            Store::open_dir(&missing, options()).err().unwrap().code,
            error::STORE_MISSING
        );
        assert_eq!(
            fs::read_dir(&missing).unwrap().count(),
            0,
            "the refused open wrote into the folder"
        );
        // A FORMAT file without the record file is no brain either; the open writes nothing.
        fs::write(missing.join(format::FORMAT_FILE), b"{}").unwrap();
        assert_eq!(
            Store::open_dir(&missing, options()).err().unwrap().code,
            error::STORE_MISSING
        );
        assert!(
            !missing.join(format::RECORDS_FILE).exists(),
            "the refused open created the record file"
        );
        fs::remove_file(missing.join(format::FORMAT_FILE)).unwrap();
        // The default creates it, and then an open that must find it does.
        drop(
            Store::open_dir(
                &missing,
                OpenOptions {
                    keyword_index_builder: false,
                    ..OpenOptions::default()
                },
            )
            .unwrap(),
        );
        drop(Store::open_dir(&missing, options()).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_open_on_a_given_clock_without_create_missing_refuses_a_missing_brain_and_creates_nothing()
    {
        // `open_dir_with_env` is the open a promotion runs (`follower.rs`); it shares `open_dir_on` with `open_dir`,
        // so `create_missing` false refuses there too and leaves no folder behind.
        let root = fresh_dir("create-missing-env");
        let missing = root.join("gone");
        let options = || OpenOptions {
            create_missing: false,
            keyword_index_builder: false,
            ..OpenOptions::default()
        };
        let err = Store::open_dir_with_env(&missing, options(), Arc::new(SystemEnv))
            .err()
            .unwrap();
        assert_eq!(err.code, error::STORE_MISSING);
        assert!(!missing.exists(), "the refused open created the directory");
        // The default still creates it on this path, and then an open that must find it does.
        drop(
            Store::open_dir_with_env(
                &missing,
                OpenOptions {
                    keyword_index_builder: false,
                    ..OpenOptions::default()
                },
                Arc::new(SystemEnv),
            )
            .unwrap(),
        );
        drop(Store::open_dir_with_env(&missing, options(), Arc::new(SystemEnv)).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn every_build_refuses_the_next_format_and_changes_no_byte() {
        for n in 1..=FORMAT_VERSION {
            let known: Vec<u32> = (1..=n).collect();
            let dir = brain_at(&format!("older-{n}-vs-next"), n + 1);
            assert_refused(&dir, &known, n + 1);
            fs::remove_file(dir.join(format::FORMAT_FILE)).unwrap();
            assert_refused(&dir, &known, n + 1);
            let _ = fs::remove_dir_all(dir.parent().unwrap());
        }
        // This build's own list: every format from 1 to 9, then 12, 13, 14, the previous seeded-store number 19,
        // the previous native number 20, its own and the seeded-store number (formats 10, 11, 15 to 17 and 21 to
        // 24 belong to other lanes and are not opened, 16 is void and 18 is the commit log format, which
        // `OPENED_FORMATS` lists and `FORMAT_VERSIONS` does not; `format::SEEDED_FORMAT_VERSION` is off the native line).
        let mut own: Vec<u32> = (1..=9).collect();
        own.extend([
            12,
            13,
            14,
            19,
            20,
            FORMAT_VERSION,
            format::SEEDED_FORMAT_VERSION,
        ]);
        assert_eq!(FORMAT_VERSIONS, own.as_slice());
    }

    /// The build before the segment-text index opens formats up to 20 (and the seeded number 19). It must refuse a
    /// brain this build wrote, because it would write pages without keeping the index up to date, and it must
    /// change no byte while it refuses.
    #[test]
    fn the_build_before_the_segment_text_index_refuses_a_brain_this_build_wrote_and_changes_no_byte()
     {
        const PREVIOUS_BUILD_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20];
        let dir = brain_at("previous-build-vs-25", FORMAT_VERSION);
        assert_eq!(FORMAT_VERSION, 25);
        assert_refused(&dir, PREVIOUS_BUILD_KNOWN, FORMAT_VERSION);
        fs::remove_file(dir.join(format::FORMAT_FILE)).unwrap();
        assert_refused(&dir, PREVIOUS_BUILD_KNOWN, FORMAT_VERSION);
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }
}

#[cfg(test)]
mod json_depth_tests {
    use super::json_depth;

    #[test]
    fn brackets_inside_strings_and_escaped_quotes_do_not_count() {
        assert_eq!(json_depth(br#"1"#), 0);
        assert_eq!(json_depth(br#"{"a":[1,{"b":[]}]}"#), 4);
        assert_eq!(json_depth(br#"{"a":"[[[{{{","b":"\"[["}"#), 1);
        assert_eq!(json_depth(br#"["\\",[[]]]"#), 3);
    }
}
