//! Embedded `Brain` facade with compile-time `LocalHandle` and `RemoteHandle` trust boundaries.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::{self, Write as _};
use std::fs;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use gbrain_next_domain::{
    ABI_VERSION, AbiInfo, AccessScope, BackendKind, CallerAccess, ChunkId, DoctorCheck,
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, HandleTrustCeiling, LocalAuthority, MEMBER_PAGE_PREFIX,
    MemberId, NativeCounters, PageId, PageReaders, PageSlug as Sl, PolicyCaps, Principal,
    RemoteExecutionGuard, RequestId, SCHEMA_FORMAT_VERSION, SafeText, SourceNamespace as Ns,
    TimestampUs, TrustCaller, WireCallerAccess, compare_timestamp_tie_bytes, normalize_alias,
    normalize_claim_fingerprint, parse_withdrawn_tag, wire_schema_fingerprint,
};
use gbrain_next_index::{
    CompactionReceipt, CorruptRecoveryPolicy, DEFAULT_TARGET_CHUNK_WORDS, IndexError, IndexStats,
    IndexStatusSnapshot, IngestOptions, IngestReport, LexicalIndex, SearchRequest, SearchResponse,
    extract_wiki_links, ingest_markdown_dir_with_batch_hook, parse_document, parse_facts_fence,
    read_index_status, redact_legacy_forgotten_rows, scrub_blocked_fact_lines,
};
use gbrain_next_storage::{
    ALIASES, CHUNKS, ChunkWriteInput, CommitReceipt, DEFAULT_MAX_IDEMPOTENCY_KEYS,
    DIRTY_MARKER_FILE_NAME, DurabilityMode, FactBlockKind, FactPurgeInput, FactWithdrawalInput,
    IndexLogOpKind, IntegritySummary, LINKS, LinkRow, LinkWriteInput, MAX_BATCH_BYTES,
    MAX_BATCH_OPS, OpenMode, PAGE_BODIES, PAGE_ID_TO_SLOT, PAGE_META, POISON_MARKER_FILE_NAME,
    POLICY_SETS, PageMetaRow, PageWriteInput, PolicyKey, STORE_FILE_NAME, Storage, StorageError,
    StorageHealth, StoreUnreadableReason, WRITER_LIVE_LOCK_FILE_NAME, WriteBatch, WriteOp,
    check_fact_blocked_tx, decode_full_body, fact_fingerprint_v1_hex, fact_fingerprint_v2_hex,
    has_any_fact_tombstones, legacy_withdrawn_prefix_16, now_utc_us,
};
use redb::{
    Builder, ConcurrencyMode, ReadOnlyDatabase, ReadTransaction, ReadableDatabase, ReadableTable,
    TableDefinition,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use unicode_normalization::UnicodeNormalization as _;

use crate::error::Error;
use crate::options::OpenOptions;
use crate::types::{
    AliasMatch, BacklinkEntry, BrainDoctorReport, CloseReceipt, DeleteMode, DeleteReceipt,
    ExportReport, ForgetReceipt, PageDocument, PageSlice, PutPageReceipt, PutPageRequest,
    RememberReceipt, ResolvedAlias, WriteRequestReceipt,
};

type Res<T> = Result<T, Error>;
type Rid = Option<RequestId>;
type LKey = (String, String, String);
const F_BEGIN: &str = "<!--- gbrain:facts:begin -->";
const F_END: &str = "<!--- gbrain:facts:end -->";
const F_HDR: &str = "| # | Fact | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|";
const FACT_KINDS: &[&str] = &["event", "preference", "commitment", "belief", "fact"];
const IDEM_FILE: &str = ".gbrain-idem.jsonl";
const MAX_IDEM_CACHE: usize = DEFAULT_MAX_IDEMPOTENCY_KEYS;
const PAGE_ALIASES_TBL: TableDefinition<u32, &[u8]> = TableDefinition::new("page_aliases");
const ERASURE_NOTE: &str =
    "Withdrawn from active memory; history, source files, and backups are not physically erased.";
static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Idem(String, u64, u64, u32, u32, #[serde(default)] u32);
#[derive(Debug, Clone, Serialize, Deserialize)]
struct IdemLine {
    k: String,
    v: Idem,
}
#[derive(Default)]
struct IdemStore {
    entries: HashMap<String, Idem>,
    order: VecDeque<String>,
    lines: usize,
}
impl IdemStore {
    fn load(path: &Path) -> Self {
        let mut s = Self::default();
        let Ok(raw) = fs::read_to_string(path) else {
            return s;
        };
        for line in raw.lines() {
            if let Ok(row) = serde_json::from_str::<IdemLine>(line) {
                s.insert_mem(row.k, row.v);
                s.lines += 1;
            }
        }
        s
    }
    fn insert_mem(&mut self, k: String, v: Idem) {
        if self.entries.insert(k.clone(), v).is_none() {
            self.order.push_back(k);
        }
        while self.entries.len() > MAX_IDEM_CACHE {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&old);
        }
    }
}
#[derive(Clone, Copy)]
struct UpdateDocOpts {
    fact_gate: bool,
    preserve_existing_policy: bool,
    skip_if_zero: bool,
    heal_preexisting_tombstones: bool,
}
enum UpdateDocOutcome {
    Committed(PutPageReceipt, u32),
    Noop { request_id: String, epoch: u64 },
}
struct PutCtx<'a> {
    sc: &'a AccessScope,
    rmt: bool,
    caller_key: &'a str,
    replace_explicit_links: bool,
    fact_gate: bool,
    preserve_existing_policy: bool,
    remember_claim: Option<&'a str>,
}

struct PutVerify<'a> {
    title: &'a str,
    body: &'a str,
    page_type: &'a str,
    policy: &'a PolicyKey,
    aliases: &'a [String],
    links: &'a [LinkWriteInput],
    updated_at_us: Option<TimestampUs>,
    member_owner_id: Option<&'a MemberId>,
}

#[derive(Default)]
struct IdemReq {
    scoped: Option<RequestId>,
    orig: Option<String>,
    hash: Option<String>,
    meta_n: u32,
    explicit: bool,
}

mod sealed {
    pub trait Sealed {}
}
/// Sealed trait defining compile-time trust boundary behavior for [`ScopedBrain`].
pub trait TrustBoundary: sealed::Sealed + Clone + Send + Sync {
    /// `fn access_scope`.
    fn access_scope(&self) -> AccessScope;
    /// `fn is_remote`.
    fn is_remote(&self) -> bool;
    /// `fn caller_key`.
    fn caller_key(&self) -> String;
}

/// Compile-time witness for trusted local operations (private field prevents forging).
#[derive(Clone)]
pub struct LocalTrust {
    authority: LocalAuthority,
}
impl sealed::Sealed for LocalTrust {}
impl TrustBoundary for LocalTrust {
    fn access_scope(&self) -> AccessScope {
        AccessScope::trusted_local(
            &self.authority,
            false,
            false,
            None,
            PolicyCaps::all_supported(),
        )
    }
    fn is_remote(&self) -> bool {
        false
    }
    fn caller_key(&self) -> String {
        "local".into()
    }
}

/// Compile-time witness for untrusted remote operations (private fields prevent widening).
#[derive(Clone)]
pub struct RemoteTrust {
    _guard: RemoteExecutionGuard,
    caller: CallerAccess,
    key: String,
}
impl sealed::Sealed for RemoteTrust {}
impl TrustBoundary for RemoteTrust {
    fn access_scope(&self) -> AccessScope {
        AccessScope::remote(self.caller.clone(), None, PolicyCaps::all_supported())
    }
    fn is_remote(&self) -> bool {
        true
    }
    fn caller_key(&self) -> String {
        self.key.clone()
    }
}

/// `LocalHandle`.
pub type LocalHandle = ScopedBrain<LocalTrust>;
/// `RemoteHandle`.
pub type RemoteHandle = ScopedBrain<RemoteTrust>;

struct BrainInner {
    dir: PathBuf,
    idx: Option<LexicalIndex>,
    index_open_error: Option<String>,
    st: Arc<Storage>,
    opts: OpenOptions,
    next_p: AtomicU64,
    next_c: AtomicU64,
    req_seq: AtomicU64,
    watermarks_stale: AtomicBool,
    import_lock: Mutex<()>,
    wlock: Mutex<()>,
    ro_db: ReadOnlyDatabase,
    idem: Mutex<IdemStore>,
}

/// Embeddable, in-process `gbrain-next` handle (`Clone + Send + Sync`).
#[derive(Clone)]
pub struct Brain {
    inner: Arc<BrainInner>,
}
/// Trust-bounded handle returned by [`Brain::local`] or [`Brain::remote`].
#[derive(Clone)]
pub struct ScopedBrain<T: TrustBoundary> {
    inner: Arc<BrainInner>,
    trust: T,
}

const _: () = {
    const fn ss<T: Send + Sync>() {}
    ss::<Brain>();
    ss::<LocalHandle>();
    ss::<RemoteHandle>();
};

impl fmt::Debug for Brain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Brain({:?})", self.inner.dir)
    }
}
impl<T: TrustBoundary> fmt::Debug for ScopedBrain<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ScopedBrain(remote={})", self.trust.is_remote())
    }
}

fn sha_hex(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update((p.len() as u64).to_le_bytes());
        h.update(p.as_bytes());
    }
    format!("{:x}", h.finalize())
}
fn local_scope(inc_del: bool) -> AccessScope {
    let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).expect("LocalFull");
    AccessScope::trusted_local(&auth, false, inc_del, None, PolicyCaps::all_supported())
}
fn now_ts() -> TimestampUs {
    TimestampUs::new(now_utc_us().max(1)).expect("utc ts")
}
fn lk_in(l: &LinkWriteInput) -> LKey {
    (
        l.to_source.as_str().into(),
        l.to_slug.as_str().into(),
        l.link_type.as_str().into(),
    )
}
fn lk_row(l: &LinkRow) -> LKey {
    (
        l.to_source.as_str().into(),
        l.to_slug.as_str().into(),
        l.link_type.as_str().into(),
    )
}
fn to_lin(l: LinkRow) -> LinkWriteInput {
    LinkWriteInput {
        link_type: l.link_type,
        to_source: l.to_source,
        to_slug: l.to_slug,
        created_at_us: l.created_at_us,
    }
}

fn sync_parent_dir(path: &Path) {
    if let Some(par) = path.parent()
        && let Ok(dir) = fs::File::open(par)
    {
        let _ = dir.sync_all();
    }
}

fn write_0600(path: &Path, bytes: &[u8], atomic: bool, dur: DurabilityMode) -> Res<()> {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dest = if atomic {
        path.with_extension(format!("tmp-{}-{seq}", std::process::id()))
    } else {
        path.into()
    };
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.mode(0o600);
    }
    let mut f = o
        .open(&dest)
        .map_err(|e| Error::io("write", e.to_string()))?;
    f.write_all(bytes)?;
    if atomic {
        if dur == DurabilityMode::FullSync {
            f.sync_all()?;
        }
        drop(f);
        if let Err(e) = fs::rename(&dest, path) {
            let _ = fs::remove_file(&dest);
            return Err(Error::io("rename", e.to_string()));
        }
        if dur == DurabilityMode::FullSync {
            sync_parent_dir(path);
        }
    }
    Ok(())
}

fn append_0600(path: &Path, line: &[u8], dur: DurabilityMode) -> Res<()> {
    let mut o = fs::OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.mode(0o600);
    }
    let mut f = o
        .open(path)
        .map_err(|e| Error::io("append", e.to_string()))?;
    f.write_all(line)?;
    if dur == DurabilityMode::FullSync {
        f.sync_data()?;
    }
    Ok(())
}

fn scope_remote_rid(caller_key: &str, orig: &str) -> Res<RequestId> {
    let h = format!(
        "{:x}",
        Sha256::digest(format!("{caller_key}|{orig}").as_bytes())
    );
    Ok(RequestId::new(format!("rmt:{}", &h[..32]))?)
}

fn derive_member_id(slug: &Sl) -> Option<MemberId> {
    slug.as_str()
        .strip_prefix(MEMBER_PAGE_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .and_then(|id| MemberId::new(id).ok())
}

fn is_sole_member_caller(sc: &AccessScope, mp: &Principal) -> bool {
    let TrustCaller::Remote(caller) = sc.caller() else {
        return false;
    };
    if caller.audience.is_some() || !caller.audience_identities.is_empty() {
        return false;
    }
    let mut mems = caller.identity.iter().filter(|p| p.member_id().is_some());
    matches!((mems.next(), mems.next()), (Some(first), None) if first == mp)
}

/// Clamps `page_readers` for `memory/members/<id>` pages to the owning member (or `Nobody` if invalid).
pub fn clamp_member_page_readers(slug: &Sl, readers: &PageReaders) -> PageReaders {
    if !slug.as_str().starts_with(MEMBER_PAGE_PREFIX) {
        return readers.clone();
    }
    let member_reader = derive_member_id(slug)
        .and_then(|id| Principal::normalize(&format!("member:{}", id.as_str())));
    match (member_reader, readers) {
        (None, _) | (_, PageReaders::Nobody) => PageReaders::Nobody,
        (Some(mp), PageReaders::Unrestricted) => PageReaders::AllowList(vec![mp]),
        (Some(mp), PageReaders::AllowList(ps)) => {
            if ps.contains(&mp) {
                PageReaders::AllowList(vec![mp])
            } else {
                PageReaders::Nobody
            }
        }
    }
}

/// Returns `true` if `dir` (or any nested subdirectory) contains a `.gbrain/access*` folder rulebook.
pub fn has_folder_access_rulebook(dir: &Path) -> Res<bool> {
    match fs::metadata(dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    }
    for ent in fs::read_dir(dir)? {
        let ent = ent?;
        let (p, ft) = (ent.path(), ent.file_type()?);
        if ent.file_name() == ".gbrain" {
            let is_gbrain_dir = if ft.is_dir() {
                true
            } else if ft.is_symlink() {
                match fs::metadata(&p) {
                    Ok(m) => m.is_dir(),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                    Err(e) => return Err(e.into()),
                }
            } else {
                false
            };
            if is_gbrain_dir {
                for cand in [
                    "access",
                    "access.yml",
                    "access.yaml",
                    "access.json",
                    "access.approved",
                ] {
                    match fs::symlink_metadata(p.join(cand)) {
                        Ok(_) => return Ok(true),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                }
            }
        }
        if ft.is_dir() && has_folder_access_rulebook(&p)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn map_ro_db_err(err: redb::DatabaseError) -> StorageError {
    match err {
        redb::DatabaseError::DatabaseAlreadyOpen => StorageError::StoreLocked {
            message: "redb store already open".into(),
        },
        redb::DatabaseError::UpgradeRequired(v) => StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::UnsupportedFormatVersion,
            message: format!("redb v{v} requires upgrade"),
            remediation: None,
        },
        redb::DatabaseError::RepairAborted => StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::IntegrityFailed,
            message: "unclean store cannot open read-only".into(),
            remediation: Some("reopen ReadWrite to verify".into()),
        },
        redb::DatabaseError::Storage(s) => StorageError::from(s),
        other => StorageError::io(format!("redb ro: {other}")),
    }
}

fn open_ro_db_for(dir: &Path, cache_bytes: usize, st: &Storage) -> Res<ReadOnlyDatabase> {
    let path = dir.join(STORE_FILE_NAME);
    let mut o = fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        o.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
                .bits()
                .cast_signed(),
        );
    }
    let file = o
        .open(&path)
        .map_err(|e| st.poison_external("ro_read_io", &format!("open store ro: {e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| st.poison_external("ro_read_io", &format!("stat store ro: {e}")))?;
    if !meta.is_file() {
        return Err(st
            .poison_external("ro_read_io", "store.redb is not a regular file")
            .into());
    }
    if meta.len() == 0 {
        return Err(StorageError::corrupt("store.redb is 0 bytes").into());
    }
    let mut b = Builder::new();
    b.set_concurrency_mode(ConcurrencyMode::SingleWriter);
    b.set_cache_size(cache_bytes.min(4 * 1024 * 1024));
    b.open_read_only_with_backend(redb::backends::FileBackend::new(file))
        .map_err(|e| match map_ro_db_err(e) {
            StorageError::IoFailure { message } => {
                st.poison_external("ro_read_io", &message).into()
            }
            other => other.into(),
        })
}

impl Brain {
    /// Opens or creates an embedded brain directory in-process.
    pub fn open(path: impl AsRef<Path>, opts: OpenOptions) -> Res<Self> {
        opts.validate()?;
        let dir = path.as_ref().to_path_buf();
        let st = Arc::new(Storage::open(&dir, opts.to_storage_options()).map_err(|e| {
            let err: Error = e.into();
            if err.code() == "rust_store_unreadable" && err.reason() == Some("store_missing") {
                err.with_fix_command(format!("gbrain-next init --brain {}", dir.display()))
            } else {
                err
            }
        })?);
        let degraded_ok = |e: &IndexError| {
            opts.mode == OpenMode::ReadOnly
                && opts.allow_degraded_index
                && matches!(
                    e,
                    IndexError::Corrupt { .. }
                        | IndexError::Rebuilding { .. }
                        | IndexError::Storage(StorageError::ReadOnly { .. })
                )
        };
        let (idx, index_open_error) =
            match LexicalIndex::open(&dir, Arc::clone(&st), opts.to_index_options()) {
                Ok(idx) => {
                    if opts.sync_on_open && !st.is_poisoned() {
                        match idx.sync_from_storage_persisted() {
                            Ok(_) => (Some(idx), None),
                            Err(IndexError::Rebuilding { .. })
                                if opts.corrupt_recovery
                                    == CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync =>
                            {
                                (Some(idx), None)
                            }
                            Err(ref e) if degraded_ok(e) => (None, Some(e.to_string())),
                            Err(e) => return Err(e.into()),
                        }
                    } else {
                        (Some(idx), None)
                    }
                }
                Err(ref e) if degraded_ok(e) => (None, Some(e.to_string())),
                Err(e) => return Err(e.into()),
            };
        let ro_db = open_ro_db_for(&dir, opts.redb_read_cache_bytes, &st)?;
        if opts.mode == OpenMode::ReadWrite
            && !st.is_poisoned()
            && !st.has_withdrawals_backfill_marker()?
        {
            backfill_legacy_withdrawals_once(&ro_db, &st)?;
        }
        let idem = if opts.mode == OpenMode::ReadWrite {
            IdemStore::load(&dir.join(IDEM_FILE))
        } else {
            IdemStore::default()
        };
        let inner = Arc::new(BrainInner {
            dir,
            idx,
            index_open_error,
            st,
            opts,
            next_p: AtomicU64::new(1),
            next_c: AtomicU64::new(1),
            req_seq: AtomicU64::new(1),
            watermarks_stale: AtomicBool::new(false),
            import_lock: Mutex::new(()),
            wlock: Mutex::new(()),
            ro_db,
            idem: Mutex::new(idem),
        });
        inner.refresh_watermarks()?;
        Ok(Self { inner })
    }
    /// Opens a brain strictly locally for offline repair (`gbrain-next index compact --full`).
    pub fn open_for_repair(path: impl AsRef<Path>, mut opts: OpenOptions) -> Res<Self> {
        if opts.mode == OpenMode::ReadOnly {
            return Err(Error::invalid_argument(
                "mode",
                "index compact --full requires read-write access (cannot combine with --readonly)",
            ));
        }
        opts.validate()?;
        let dir = path.as_ref().to_path_buf();
        opts.mode = OpenMode::ReadWrite;
        opts.create_if_missing = false;
        opts.corrupt_recovery = CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen;
        opts.allow_degraded_index = false;
        opts.compaction_mode = Some(gbrain_next_index::CompactionMode::Manual);
        Self::open(&dir, opts).map_err(|e| {
            if e.code() == "rust_store_locked" {
                e.with_fix_command(format!(
                    "stop gbrain-next serve, then run gbrain-next index compact --full --brain '{}'",
                    dir.display()
                ))
            } else {
                e
            }
        })
    }
    /// Explicitly drains any active background compaction/rebuild before dropping this handle.
    pub fn close(self) -> CloseReceipt {
        if let Some(ref idx) = self.inner.idx {
            let (drained, abandoned_merges) = idx.drain_background();
            return CloseReceipt {
                drained,
                abandoned_merges,
            };
        }
        CloseReceipt {
            drained: true,
            abandoned_merges: 0,
        }
    }
    /// Returns the strictly local `.gbrain-index-status.json` telemetry snapshot if available.
    pub fn index_status(&self) -> Option<IndexStatusSnapshot> {
        if self.inner.opts.mode == OpenMode::ReadOnly {
            read_index_status(&self.inner.dir)
                .ok()
                .flatten()
                .or_else(|| self.inner.idx.as_ref().map(LexicalIndex::current_status))
        } else {
            self.inner
                .idx
                .as_ref()
                .map(LexicalIndex::current_status)
                .or_else(|| read_index_status(&self.inner.dir).ok().flatten())
        }
    }
    /// Records live UDS connection telemetry into the local `.gbrain-index-status.json` file.
    pub fn record_uds_metrics(&self, peak_uds_clients: u64, uds_rejections_total: u64) {
        if let Some(ref idx) = self.inner.idx {
            idx.record_uds_metrics(peak_uds_clients, uds_rejections_total);
        }
    }
    /// Returns the last and maximum compaction `publish_lock` hold duration in microseconds.
    pub fn publish_lock_hold_us(&self) -> (u64, u64) {
        self.inner
            .idx
            .as_ref()
            .map_or((0, 0), LexicalIndex::publish_lock_hold_us)
    }
    /// Returns true when the lexical index base segment already covers the latest epoch with zero pending log chunks and no active error.
    pub fn is_base_up_to_date(&self) -> bool {
        self.inner
            .idx
            .as_ref()
            .is_some_and(LexicalIndex::is_base_up_to_date)
    }
    /// Returns current lexical index statistics (or default when opened with degraded index).
    pub fn index_stats(&self) -> IndexStats {
        self.inner
            .idx
            .as_ref()
            .map_or_else(IndexStats::default, LexicalIndex::stats)
    }
    /// Compacts only the underlying `redb` storage file without rebuilding the BM25 index.
    pub fn compact_storage_only(&self) -> Res<bool> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        Ok(self.inner.st.compact()?)
    }
    /// `local`.
    pub fn local(&self) -> LocalHandle {
        let authority =
            LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).expect("LocalFull");
        ScopedBrain {
            inner: Arc::clone(&self.inner),
            trust: LocalTrust { authority },
        }
    }
    /// `remote`.
    pub fn remote(&self, caller: CallerAccess) -> RemoteHandle {
        let key = format!("{:x}", Sha256::digest(format!("{caller:?}").as_bytes()));
        ScopedBrain {
            inner: Arc::clone(&self.inner),
            trust: RemoteTrust {
                _guard: RemoteExecutionGuard::new(),
                caller,
                key,
            },
        }
    }
    /// `remote_from_wire`.
    pub fn remote_from_wire(&self, wire: WireCallerAccess) -> Res<RemoteHandle> {
        Ok(self.remote(CallerAccess::from_wire(wire)?))
    }
    /// `remote_anonymous`.
    pub fn remote_anonymous(&self) -> RemoteHandle {
        self.remote(CallerAccess::fail_closed_remote())
    }
    /// `dir`.
    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }
    /// `is_durable`.
    pub fn is_durable(&self) -> bool {
        self.inner.st.is_durable()
    }
    /// `is_poisoned`.
    pub fn is_poisoned(&self) -> bool {
        self.inner.st.is_poisoned()
    }
    /// Compacts the derived BM25 lexical index AND underlying `redb` storage.
    pub fn compact(&self) -> Res<CompactionReceipt> {
        self.compact_with_storage(true)
    }
    /// Compacts the derived BM25 lexical index, optionally also compacting `redb` (`--storage`).
    pub fn compact_with_storage(&self, compact_storage: bool) -> Res<CompactionReceipt> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let r = self.inner.with_idx(LexicalIndex::compact)?;
        if compact_storage {
            let _ = self.inner.st.compact()?;
        }
        Ok(r)
    }
    /// `import_dir`.
    pub fn import_dir(&self, source_dir: &Path, opts: &IngestOptions) -> Res<IngestReport> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let idx = self.inner.require_index()?;
        if has_folder_access_rulebook(source_dir)? {
            return Err(Error::capability_unsupported(
                "folder_acl_migration",
                "Markdown directory contains .gbrain/access folder rulebooks; keyless M2a cannot enforce folder rulebooks on direct import",
            ));
        }
        // Acquire import_lock BEFORE wlock so lock order is strictly import_lock -> wlock -> ingest_lock (zero AB-BA deadlock across concurrent import_dir calls).
        let _import_guard = self
            .inner
            .import_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut guard = Some(self.inner.lock());
        let mut init_opts = opts.clone();
        init_opts.starting_page_id = init_opts
            .starting_page_id
            .max(self.inner.next_p.load(Ordering::Acquire));
        init_opts.starting_chunk_id = init_opts
            .starting_chunk_id
            .max(self.inner.next_c.load(Ordering::Acquire));
        let res = ingest_markdown_dir_with_batch_hook(idx, source_dir, &init_opts, |np, nc| {
            self.inner.next_p.fetch_max(np, Ordering::AcqRel);
            self.inner.next_c.fetch_max(nc, Ordering::AcqRel);
            self.inner.watermarks_stale.store(false, Ordering::Release);
            // Release BrainInner.wlock between batches so concurrent writers proceed AND per-batch compaction bounds peak RAM.
            drop(guard.take());
            if let Err(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) =
                idx.maybe_compact()
            {
                return Err(e);
            }
            guard = Some(self.inner.lock());
            Ok((
                self.inner.next_p.load(Ordering::Acquire),
                self.inner.next_c.load(Ordering::Acquire),
            ))
        });
        match res {
            Ok(rep) => {
                self.inner
                    .next_p
                    .fetch_max(rep.next_page_id, Ordering::AcqRel);
                self.inner
                    .next_c
                    .fetch_max(rep.next_chunk_id, Ordering::AcqRel);
                self.inner.watermarks_stale.store(false, Ordering::Release);
                let _ = idx.sync_from_storage_persisted()?;
                drop(guard);
                let _ = self.inner.post_write_compact()?;
                Ok(rep)
            }
            Err(err) => {
                if guard.is_none() {
                    guard = Some(self.inner.lock());
                }
                if let Ok((_, pages)) = self.inner.st.snapshot_page_state()
                    && let Some(&mp) = pages.keys().max()
                {
                    self.inner
                        .next_p
                        .fetch_max(mp.saturating_add(1), Ordering::AcqRel);
                }
                if self.inner.refresh_watermarks().is_err() {
                    self.inner.watermarks_stale.store(true, Ordering::Release);
                }
                drop(guard);
                Err(err.into())
            }
        }
    }
    /// `export_dir`.
    pub fn export_dir(&self, dest_dir: &Path, src: Option<&Ns>) -> Res<ExportReport> {
        self.local().export_dir(dest_dir, src)
    }
    /// `doctor`.
    pub fn doctor(&self) -> Res<BrainDoctorReport> {
        self.inner.doctor_inner(false)
    }
    /// `verify_integrity`.
    pub fn verify_integrity(&self) -> Res<IntegritySummary> {
        let _ = self.inner.check_healthy()?;
        Ok(self.inner.st.verify_integrity()?)
    }
}

impl BrainInner {
    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.wlock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn is_poisoned(&self) -> bool {
        self.st.is_poisoned()
    }
    fn st(&self) -> Res<Arc<Storage>> {
        if self.st.is_poisoned() {
            return Err(self.st.health().unwrap_err().into());
        }
        Ok(Arc::clone(&self.st))
    }
    fn require_index(&self) -> Res<&LexicalIndex> {
        self.idx.as_ref().ok_or_else(|| {
            IndexError::Corrupt {
                message: format!(
                    "lexical index unavailable (opened with allow_degraded_index): {}",
                    self.index_open_error
                        .as_deref()
                        .unwrap_or("index not opened")
                ),
            }
            .into()
        })
    }
    fn with_idx<R>(&self, f: impl FnOnce(&LexicalIndex) -> Result<R, IndexError>) -> Res<R> {
        f(self.require_index()?).map_err(Into::into)
    }
    fn check_healthy(&self) -> Res<StorageHealth> {
        self.st.health().map_err(Into::into)
    }
    fn require_writable(&self) -> Res<()> {
        if self.opts.mode == OpenMode::ReadOnly {
            return Err(StorageError::ReadOnly {
                message: "cannot mutate brain opened in ReadOnly mode".into(),
            }
            .into());
        }
        Ok(())
    }
    fn latch_ro_io_poison(&self, detail: &str) -> Error {
        self.st.poison_external("ro_read_io", detail).into()
    }
    fn ro<R>(&self, f: impl FnOnce(&ReadTransaction) -> Res<R>) -> Res<R> {
        let _ = self.check_healthy()?;
        let rx = match self.ro_db.begin_read().map_err(Error::from) {
            Ok(rx) => rx,
            Err(e) if e.code() == "database_error" => {
                return Err(self.latch_ro_io_poison(&e.to_string()));
            }
            Err(e) => return Err(e),
        };
        let out = match f(&rx) {
            Ok(v) => v,
            Err(e) if e.code() == "database_error" => {
                return Err(self.latch_ro_io_poison(&e.to_string()));
            }
            Err(e) => return Err(e),
        };
        let _ = self.check_healthy()?;
        Ok(out)
    }
    fn refresh_watermarks(&self) -> Res<()> {
        if self.opts.mode == OpenMode::ReadWrite && !self.is_poisoned() {
            let (np, nc) = self.ro(|rx| {
                let mp = rx
                    .open_table(PAGE_ID_TO_SLOT)?
                    .last()?
                    .map_or(0, |(k, _)| k.value());
                let mc = rx.open_table(CHUNKS)?.last()?.map_or(0, |(k, _)| k.value());
                Ok((mp.saturating_add(1), mc.saturating_add(1)))
            })?;
            self.next_p.fetch_max(np, Ordering::AcqRel);
            self.next_c.fetch_max(nc, Ordering::AcqRel);
            self.watermarks_stale.store(false, Ordering::Release);
        }
        Ok(())
    }
    fn req_id(&self, pfx: &str) -> Res<RequestId> {
        Ok(RequestId::new(format!(
            "{pfx}-{}-{}",
            now_utc_us(),
            self.req_seq.fetch_add(1, Ordering::Relaxed)
        ))?)
    }
    fn policy_in_rx(rx: &ReadTransaction, r: &PageMetaRow) -> Res<PolicyKey> {
        let tbl = rx.open_table(POLICY_SETS)?;
        let g = tbl
            .get(r.acl_ref.0)?
            .ok_or_else(|| Error::corrupt("missing policy"))?;
        Ok(PolicyKey::decode(g.value())?)
    }
    fn aliases_for_slot_in_rx(rx: &ReadTransaction, slot: u32) -> Res<Vec<String>> {
        let pa = rx.open_table(PAGE_ALIASES_TBL)?;
        let Some(g) = pa.get(slot)? else {
            return Ok(Vec::new());
        };
        let norms: Vec<String> = serde_json::from_slice(g.value())
            .map_err(|e| Error::corrupt(format!("corrupt page_aliases: {e}")))?;
        let al_tbl = rx.open_table(ALIASES)?;
        let mut out = Vec::with_capacity(norms.len());
        let sb = slot.to_be_bytes();
        for norm in norms {
            let mut key = Vec::with_capacity(norm.len() + 5);
            key.extend_from_slice(norm.as_bytes());
            key.push(0);
            key.extend_from_slice(&sb);
            if let Some(v) = al_tbl.get(key.as_slice())? {
                let raw = std::str::from_utf8(v.value())
                    .map_err(|_| Error::corrupt("bad UTF-8 alias"))?;
                out.push(raw.to_owned());
            }
        }
        out.sort();
        out.dedup();
        Ok(out)
    }
    fn links_for_slot_in_rx(rx: &ReadTransaction, slot: u32) -> Res<Vec<LinkRow>> {
        let tbl = rx.open_table(LINKS)?;
        let b = slot.to_be_bytes();
        let pfx = [b[0], b[1], b[2], b[3], 0];
        let mut out = Vec::new();
        for entry in tbl.range(pfx.as_slice()..)? {
            let (k, v) = entry?;
            if !k.value().starts_with(&pfx) {
                break;
            }
            out.push(LinkRow::decode(v.value())?);
        }
        Ok(out)
    }
    fn meta_map(&self, slots: impl IntoIterator<Item = u32>) -> Res<HashMap<u32, PageMetaRow>> {
        self.ro(|rx| {
            let tbl = rx.open_table(PAGE_META)?;
            let mut m = HashMap::new();
            for s in slots {
                if let Some(g) = tbl.get(s)? {
                    m.insert(s, PageMetaRow::decode(g.value())?);
                }
            }
            Ok(m)
        })
    }
    fn record_idem(&self, key: &str, entry: Idem, explicit: bool) {
        if self.opts.mode != OpenMode::ReadWrite || !explicit {
            return;
        }
        let mut st = self
            .idem
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        st.insert_mem(key.into(), entry.clone());
        st.lines += 1;
        let path = self.dir.join(IDEM_FILE);
        if st.lines >= MAX_IDEM_CACHE * 2 {
            let mut buf = Vec::with_capacity(st.entries.len() * 96);
            for k in &st.order {
                if let Some(v) = st.entries.get(k)
                    && let Ok(line) = serde_json::to_string(&IdemLine {
                        k: k.clone(),
                        v: v.clone(),
                    })
                {
                    buf.extend_from_slice(line.as_bytes());
                    buf.push(b'\n');
                }
            }
            if write_0600(&path, &buf, true, self.opts.durability).is_ok() {
                st.lines = st.entries.len();
            }
        } else if let Ok(mut line) = serde_json::to_string(&IdemLine {
            k: key.into(),
            v: entry,
        }) {
            line.push('\n');
            let _ = append_0600(&path, line.as_bytes(), self.opts.durability);
        }
    }
    fn replay_put_hit(
        &self,
        idem: &IdemReq,
        src: &Ns,
        slug: &Sl,
    ) -> Res<Option<(PutPageReceipt, u32)>> {
        let (Some(sr), Some(lh)) = (&idem.scoped, &idem.hash) else {
            return Ok(None);
        };
        let st = self.st()?;
        let Some(rec) = st.get_idempotency_record(sr.as_str())? else {
            return Ok(None);
        };
        let hit = {
            let st = self
                .idem
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.entries.get(sr.as_str()).cloned()
        };
        let Some(h) = hit else {
            return Ok(None);
        };
        if h.0 != *lh {
            return Err(Error::conflict(
                "request_id already committed with a different payload",
            ));
        }
        let r = PutPageReceipt {
            request_id: idem.orig.clone().unwrap_or_else(|| sr.as_str().into()),
            page_id: PageId::new(h.1)?,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            epoch: rec.committed_epoch,
            idempotent_replay: true,
            durable: self.check_healthy()?.durable,
            chunk_count: h.3,
            link_count: h.4,
            auto_compacted: false,
        };
        Ok(Some((r, h.5)))
    }
    fn replay_put(
        &self,
        idem: &IdemReq,
        src: &Ns,
        slug: &Sl,
        sc: &AccessScope,
        rmt: bool,
        verify: Option<&PutVerify<'_>>,
    ) -> Res<Option<(PutPageReceipt, u32)>> {
        if let Some(hit) = self.replay_put_hit(idem, src, slug)? {
            return Ok(Some(hit));
        }
        let Some(sr) = &idem.scoped else {
            return Ok(None);
        };
        let st = self.st()?;
        let Some(rec) = st.get_idempotency_record(sr.as_str())? else {
            return Ok(None);
        };
        // Sidecar missing/truncated after redb commit: verify strictly against unmerged request inputs without persisting heuristic hashes.
        let health = self.check_healthy()?;
        let Some(v) = verify else {
            return Err(Error::conflict(
                "request_id already committed; sidecar metadata unavailable to verify payload",
            ));
        };
        if health.epoch != rec.committed_epoch {
            return Err(Error::conflict(
                "request_id already committed at an earlier epoch; sidecar metadata unavailable",
            ));
        }
        let lk = if rmt { sc.clone() } else { local_scope(true) };
        let cur_meta = match st.get_page_meta_by_slug(src, slug, &lk) {
            Ok(m) => m,
            Err(StorageError::NotFound) => {
                return Err(Error::conflict(
                    "request_id already committed with a different payload",
                ));
            }
            Err(e) => return Err(e.into()),
        };
        let log_entries = st.read_index_log_since(rec.committed_epoch.saturating_sub(1))?;
        let log_ok = log_entries.iter().any(|e| {
            e.epoch == rec.committed_epoch
                && e.mutations.len() == 1
                && e.mutations[0].kind == IndexLogOpKind::UpsertPage
                && e.mutations[0].page_id == cur_meta.page_id
        });
        if !log_ok {
            return Err(Error::conflict(
                "request_id already committed with a different payload",
            ));
        }
        let (_, cur_body, _) = st.read_full_body(cur_meta.page_id, &lk)?;
        let (cur_pol, cur_aliases) = self.ro(|rx| {
            Ok((
                Self::policy_in_rx(rx, &cur_meta)?,
                Self::aliases_for_slot_in_rx(rx, cur_meta.dense_slot)?,
            ))
        })?;
        let cur_links = st.links_from(cur_meta.page_id, &local_scope(true))?;
        let want_al: HashSet<_> = v
            .aliases
            .iter()
            .map(|a| normalize_alias(a))
            .filter(|n| !n.is_empty())
            .collect();
        let got_al: HashSet<_> = cur_aliases.iter().map(|a| normalize_alias(a)).collect();
        let want_lk: HashSet<_> = v.links.iter().map(lk_in).collect();
        let got_lk: HashSet<_> = cur_links.iter().map(lk_row).collect();
        let ts_ok = v
            .updated_at_us
            .is_none_or(|t| cur_meta.effective_date_us == t);
        if cur_meta.title.as_str() != v.title
            || cur_body != v.body
            || cur_meta.page_type.as_str() != v.page_type
            || cur_pol.canonicalized() != v.policy.canonicalized()
            || cur_meta.member_owner_id.as_ref() != v.member_owner_id
            || !ts_ok
            || got_al != want_al
            || got_lk != want_lk
        {
            return Err(Error::conflict(
                "request_id already committed with a different payload",
            ));
        }
        let lc = if rmt {
            st.links_from(cur_meta.page_id, sc)
                .map_or(0, |ls| ls.len() as u32)
        } else {
            cur_links.len() as u32
        };
        let r = PutPageReceipt {
            request_id: idem.orig.clone().unwrap_or_else(|| sr.as_str().into()),
            page_id: cur_meta.page_id,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            epoch: rec.committed_epoch,
            idempotent_replay: true,
            durable: health.durable,
            chunk_count: cur_meta.chunk_count,
            link_count: lc,
            auto_compacted: false,
        };
        Ok(Some((r, idem.meta_n)))
    }
    fn replay_delete(
        &self,
        idem: &IdemReq,
        src: &Ns,
        slug: &Sl,
        purged: bool,
    ) -> Res<Option<DeleteReceipt>> {
        let (Some(sr), Some(lh)) = (&idem.scoped, &idem.hash) else {
            return Ok(None);
        };
        let st = self.st()?;
        let Some(rec) = st.get_idempotency_record(sr.as_str())? else {
            return Ok(None);
        };
        let hit = {
            let st = self
                .idem
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.entries.get(sr.as_str()).cloned()
        };
        let health = self.check_healthy()?;
        let Some(h) = hit else {
            return Err(Error::conflict(
                "request_id already committed; sidecar metadata unavailable to verify delete payload",
            ));
        };
        if h.0 != *lh {
            return Err(Error::conflict(
                "request_id already committed with a different payload",
            ));
        }
        let pid = PageId::new(h.1)?;
        Ok(Some(DeleteReceipt {
            request_id: idem.orig.clone().unwrap_or_else(|| sr.as_str().into()),
            page_id: pid,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            purged,
            epoch: rec.committed_epoch,
            idempotent_replay: true,
            durable: health.durable,
        }))
    }

    fn post_write_compact(&self) -> Res<bool> {
        let Some(idx) = self.idx.as_ref() else {
            return Ok(false);
        };
        match idx.maybe_compact() {
            Ok(compacted) => Ok(compacted),
            Err(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) => Err(e.into()),
            Err(_) => Ok(false),
        }
    }

    fn put_locked(
        &self,
        ctx: &PutCtx<'_>,
        mut req: PutPageRequest,
        idem: IdemReq,
        extra_ops: Vec<WriteOp>,
    ) -> Res<PutPageReceipt> {
        let _ = self.check_healthy()?;
        self.require_writable()?;
        if self.watermarks_stale.load(Ordering::Acquire) {
            self.refresh_watermarks()?;
        }
        if req.slug.as_str().split('/').any(|s| s.starts_with('.')) {
            return Err(Error::invalid_argument(
                "slug",
                "dot-prefixed slug segments (including '.gbrain') are reserved and not permitted",
            ));
        }
        if req.title.trim().is_empty() {
            return Err(Error::invalid_argument("title", "must not be empty"));
        }
        // Validate caller-supplied SafeText/MemberId inputs and exact sidecar idempotency BEFORE any hidden-page lookup.
        let title_safe = SafeText::new(req.title)?;
        let explicit_owner = req.member_owner_id.map(MemberId::new).transpose()?;
        for a in &req.aliases {
            if !normalize_alias(a).is_empty() {
                let _ = SafeText::new(a.clone())?;
            }
        }
        if ctx.rmt
            && (req.policy_key.is_some()
                || req.mark_private
                || req.ignore_body_frontmatter
                || explicit_owner.is_some())
        {
            return Err(Error::permission_denied(
                "remote callers cannot set policy_key, mark_private, ignore_body_frontmatter, or member_owner_id",
            ));
        }
        let mut derived_owner = None;
        let mut member_default_pol = None;
        if let Some(rest) = req.slug.as_str().strip_prefix(MEMBER_PAGE_PREFIX) {
            let seg = rest.split('/').next().unwrap_or(rest);
            let mem_id = MemberId::new(seg);
            let mem_p = mem_id
                .as_ref()
                .ok()
                .and_then(|id| Principal::normalize(&format!("member:{}", id.as_str())));
            if ctx.rmt {
                let (Ok(mid), Some(mp)) = (mem_id, mem_p) else {
                    return Err(Error::permission_denied("invalid member page slug"));
                };
                if !is_sole_member_caller(ctx.sc, &mp) {
                    return Err(Error::permission_denied(
                        "remote callers can only create their own memory/members/<id> page",
                    ));
                }
                member_default_pol = Some(mp);
                derived_owner = Some(mid);
            } else if let Ok(mid) = mem_id {
                derived_owner = Some(mid);
            }
        }
        if let Some((hit, _)) = self.replay_put_hit(&idem, &req.source, &req.slug)? {
            return Ok(hit);
        }
        let lk = if ctx.rmt {
            ctx.sc.clone()
        } else {
            local_scope(true)
        };
        let st = self.st()?;
        let cur = match st.get_page_meta_by_slug(&req.source, &req.slug, &lk) {
            Ok(m) => Some(m),
            Err(StorageError::NotFound) => None,
            Err(e) => return Err(e.into()),
        };
        let ts = req.updated_at_us.unwrap_or_else(now_ts);
        // Capture raw ## Facts rows before redacting legacy plaintext `forgotten:` rows purely in memory
        // so PAGE_BODIES, CHUNKS, BM25, LINKS, and replay_put never persist forgotten plaintext while
        // struck_withdrawals, contradiction checks, and post-hidden-slug check_fact_blocked see original claims.
        let raw_parsed_facts = parse_facts_fence(&req.body, &req.slug);
        let (redacted_body, n_redacted) = redact_legacy_forgotten_rows(&req.body);
        if n_redacted > 0 {
            if !ctx.replace_explicit_links {
                let old_w: HashSet<(String, String)> =
                    extract_wiki_links(&req.body, &req.source, ts)
                        .into_iter()
                        .map(|l| {
                            (
                                l.to_source.as_str().to_owned(),
                                l.to_slug.as_str().to_owned(),
                            )
                        })
                        .collect();
                if !old_w.is_empty() {
                    let new_w: HashSet<(String, String)> =
                        extract_wiki_links(&redacted_body, &req.source, ts)
                            .into_iter()
                            .map(|l| {
                                (
                                    l.to_source.as_str().to_owned(),
                                    l.to_slug.as_str().to_owned(),
                                )
                            })
                            .collect();
                    req.extra_links.retain(|l| {
                        if l.link_type.as_str() != "wiki_link" {
                            return true;
                        }
                        let key = (
                            l.to_source.as_str().to_owned(),
                            l.to_slug.as_str().to_owned(),
                        );
                        !old_w.contains(&key) || new_w.contains(&key)
                    });
                }
            }
            req.body = redacted_body;
        }
        let cur_live = cur.as_ref().is_some_and(|m| m.deleted_at_us.is_none());
        let (cur_pol, cur_al, cur_body) = match cur.as_ref().filter(|_| cur_live) {
            Some(m) => self.ro(|rx| {
                let ob = if !ctx.replace_explicit_links && ctx.rmt {
                    rx.open_table(PAGE_BODIES)?
                        .get(m.dense_slot)?
                        .map(|bg| decode_full_body(bg.value()).map(|(b, _, _)| b))
                        .transpose()?
                } else {
                    None
                };
                Ok((
                    Some(Self::policy_in_rx(rx, m)?),
                    Self::aliases_for_slot_in_rx(rx, m.dense_slot)?,
                    ob,
                ))
            })?,
            None => (None, Vec::new(), None),
        };
        let req_policy_key = req.policy_key.clone();
        let mut expected_pol = req
            .policy_key
            .or(cur_pol)
            .unwrap_or_else(|| PolicyKey::public_world(req.source.clone()));
        if req.mark_private {
            expected_pol.is_private = true;
        }
        if !cur_live && let Some(mp) = member_default_pol {
            expected_pol.page_readers = PageReaders::AllowList(vec![mp]);
        }
        let p = parse_document(
            "document.md",
            &req.body,
            &req.source,
            &expected_pol,
            DEFAULT_TARGET_CHUNK_WORDS,
            ts,
        )?;
        let keep_pol = req.ignore_body_frontmatter || ctx.preserve_existing_policy;
        let pp = p.page_type.as_str();
        let ptype = if keep_pol {
            if req.page_type.trim().is_empty() {
                "note".to_owned()
            } else {
                req.page_type
            }
        } else if req.page_type.trim().is_empty() || (req.page_type == "note" && pp != "note") {
            pp.to_owned()
        } else {
            req.page_type
        };
        let ptype_safe = SafeText::new(ptype)?;
        let mut final_policy = if keep_pol {
            expected_pol.clone()
        } else {
            p.policy.clone()
        };
        apply_derived_page_type_policy(ptype_safe.as_str(), &mut final_policy);
        final_policy.page_readers =
            clamp_member_page_readers(&req.slug, &final_policy.page_readers);
        if ctx.rmt {
            let mut exp_cmp = expected_pol.clone();
            exp_cmp.page_readers = clamp_member_page_readers(&req.slug, &exp_cmp.page_readers);
            if !keep_pol && final_policy.canonicalized() != exp_cmp.canonicalized() {
                return Err(Error::permission_denied(
                    "remote callers cannot modify page ACL via frontmatter or derived page_type",
                ));
            }
            let cm = final_policy.to_chunk_policy_meta(req.slug.clone(), false);
            if !cm.allows(ctx.sc) {
                return Err(Error::permission_denied("access denied"));
            }
            if ctx.fact_gate && !cm.allows_fact(ctx.sc) {
                return Err(Error::not_found(None));
            }
        }
        // Unmerged incoming-request verification data for same-epoch sidecar-miss replay (never inherits cur_pol/cur_al/cur links).
        let unmerged_verify = if ctx.replace_explicit_links {
            None
        } else {
            let mut ubase =
                req_policy_key.unwrap_or_else(|| PolicyKey::public_world(req.source.clone()));
            if req.mark_private {
                ubase.is_private = true;
            }
            let mut upol = if keep_pol {
                ubase
            } else {
                parse_document(
                    "document.md",
                    &req.body,
                    &req.source,
                    &ubase,
                    DEFAULT_TARGET_CHUNK_WORDS,
                    ts,
                )?
                .policy
            };
            apply_derived_page_type_policy(ptype_safe.as_str(), &mut upol);
            upol.page_readers = clamp_member_page_readers(&req.slug, &upol.page_readers);
            let mut u_aliases = req.aliases.clone();
            if !keep_pol {
                u_aliases.extend(p.aliases.iter().map(|a| a.as_str().to_owned()));
            }
            let mut u_links = p.links.clone();
            u_links.extend(req.extra_links.iter().cloned());
            Some((upol, u_aliases, u_links))
        };
        let unmerged_owner = explicit_owner.clone().or_else(|| derived_owner.clone());
        let verify_holder = unmerged_verify.as_ref().map(|(upol, ual, ulk)| PutVerify {
            title: title_safe.as_str(),
            body: req.body.as_str(),
            page_type: ptype_safe.as_str(),
            policy: upol,
            aliases: ual.as_slice(),
            links: ulk.as_slice(),
            updated_at_us: req.updated_at_us,
            member_owner_id: unmerged_owner.as_ref(),
        });
        if let Some((hit, _)) = self.replay_put(
            &idem,
            &req.source,
            &req.slug,
            ctx.sc,
            ctx.rmt,
            verify_holder.as_ref(),
        )? {
            return Ok(hit);
        }

        let (mut links, mut seen_l) = (p.links, HashSet::new());
        if !ctx.replace_explicit_links
            && cur_live
            && let Some(m) = &cur
        {
            let vis: HashSet<_> = if ctx.rmt {
                st.links_from(m.page_id, ctx.sc)?
                    .into_iter()
                    .map(|l| lk_row(&l))
                    .collect()
            } else {
                HashSet::new()
            };
            let old_body_wiki: HashSet<(String, String)> = cur_body
                .as_deref()
                .map(|ob| {
                    extract_wiki_links(ob, &m.source_id, m.effective_date_us)
                        .into_iter()
                        .map(|l| {
                            (
                                l.to_source.as_str().to_owned(),
                                l.to_slug.as_str().to_owned(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            for ex in st.links_from(m.page_id, &local_scope(true))? {
                let keep = if ex.link_type.as_str() != "wiki_link" {
                    true
                } else if ctx.rmt
                    && !vis.contains(&lk_row(&ex))
                    && !old_body_wiki.contains(&(
                        ex.to_source.as_str().to_owned(),
                        ex.to_slug.as_str().to_owned(),
                    ))
                {
                    st.get_page_meta_by_slug(&ex.to_source, &ex.to_slug, &local_scope(true))
                        .is_ok()
                } else {
                    false
                };
                if keep {
                    links.push(to_lin(ex));
                }
            }
        }
        links.extend(req.extra_links);
        links.retain(|l| seen_l.insert(lk_in(l)));
        let mut raw_a = if req.aliases.is_empty() && !keep_pol {
            cur_al
        } else {
            req.aliases
        };
        if !keep_pol {
            raw_a.extend(p.aliases.into_iter().map(|a| a.as_str().to_owned()));
        }
        let (mut seen_a, mut aliases) = (HashSet::new(), Vec::with_capacity(raw_a.len()));
        for a in raw_a {
            let n = normalize_alias(&a);
            if !n.is_empty() && seen_a.insert(n) {
                aliases.push(SafeText::new(a)?);
            }
        }
        let pid = cur.as_ref().map_or_else(
            || PageId::new(self.next_p.fetch_add(1, Ordering::AcqRel)),
            |m| Ok(m.page_id),
        )?;
        let chunks = p
            .chunks
            .into_iter()
            .map(|(section_id, byte_start, byte_end, doc_len)| {
                Ok(ChunkWriteInput {
                    chunk_id: ChunkId::new(self.next_c.fetch_add(1, Ordering::AcqRel))?,
                    section_id,
                    byte_start,
                    byte_end,
                    doc_len,
                })
            })
            .collect::<Res<Vec<_>>>()?;
        let (orig_id, rid) = if let (Some(o), Some(s)) = (idem.orig, idem.scoped) {
            (o, s)
        } else {
            let auto = self.req_id("put")?;
            let o = auto.as_str().to_owned();
            let s = if ctx.rmt {
                scope_remote_rid(ctx.caller_key, &o)?
            } else {
                auto
            };
            (o, s)
        };
        let (cc, lc) = (chunks.len() as u32, links.len() as u32);
        if req.slug.as_str().starts_with(MEMBER_PAGE_PREFIX)
            && let Some(exp) = &explicit_owner
            && derived_owner.as_ref() != Some(exp)
        {
            return Err(Error::invalid_argument(
                "member_owner_id",
                "member_owner_id must match memory/members/<id> slug prefix",
            ));
        }
        // Pure-input checks (same-request struck+active contradiction + full WriteBatch::validate_pure caps) run BEFORE any hidden-slug DB check so invalid remote requests have zero slug-existence oracle.
        let mut struck_withdrawals: Vec<FactWithdrawalInput> = Vec::new();
        let mut req_struck_keys: HashSet<String> = HashSet::new();
        let mut seen_struck_dedup: HashSet<(Option<String>, Option<String>, Option<String>)> =
            HashSet::new();
        for frow in &raw_parsed_facts {
            if !frow.active
                && (frow.forgotten || parse_withdrawn_tag(&frow.claim).is_some())
                && let Some(w_op) =
                    withdrawn_input_from_struck_row(&req.source, &req.slug, &frow.claim, ts)
            {
                if let Some(ref v2) = w_op.fp_v2 {
                    req_struck_keys.insert(format!("v2:{v2}"));
                }
                if let Some(ref v1) = w_op.fp_v1 {
                    req_struck_keys.insert(format!("v1:{v1}"));
                }
                if let Some(ref l16) = w_op.legacy_prefix_16 {
                    req_struck_keys.insert(format!("l16:{l16}"));
                }
                let dk = (
                    w_op.fp_v2.clone(),
                    w_op.fp_v1.clone(),
                    w_op.legacy_prefix_16.clone(),
                );
                if seen_struck_dedup.insert(dk) {
                    struck_withdrawals.push(w_op);
                }
            }
        }
        if !req_struck_keys.is_empty() {
            for frow in &raw_parsed_facts {
                if frow.active || (!frow.forgotten && parse_withdrawn_tag(&frow.claim).is_none()) {
                    let claim_v2 = fact_fingerprint_v2_hex(&frow.claim);
                    let v2k = format!("v2:{claim_v2}");
                    let v1k = format!("v1:{}", fact_fingerprint_v1_hex(&frow.claim));
                    let l16k = format!("l16:{}", legacy_withdrawn_prefix_16(&frow.claim));
                    let l16_v2k = format!("l16:{}", &claim_v2[..16]);
                    if req_struck_keys.contains(&v2k)
                        || req_struck_keys.contains(&v1k)
                        || req_struck_keys.contains(&l16k)
                        || req_struck_keys.contains(&l16_v2k)
                    {
                        return Err(Error::fact_withdrawn(Some(frow.row_num), &claim_v2[..16]));
                    }
                }
            }
        }
        let owner = explicit_owner
            .or_else(|| {
                cur.as_ref()
                    .filter(|_| cur_live)
                    .and_then(|m| m.member_owner_id.clone())
            })
            .or(derived_owner);
        let mut ledger_ops = extra_ops;
        if !struck_withdrawals.is_empty() {
            ledger_ops.push(WriteOp::RecordFactWithdrawals(struck_withdrawals));
        }
        let up = PageWriteInput {
            page_id: pid,
            source_id: req.source.clone(),
            slug: req.slug.clone(),
            title: title_safe,
            member_owner_id: owner,
            page_type: ptype_safe,
            policy: final_policy,
            effective_date_us: ts,
            body: req.body,
            sections: p.sections,
            chunks,
            links,
            aliases,
        };
        let mut ops = Vec::with_capacity(1 + ledger_ops.len());
        ops.push(WriteOp::UpsertPage(Box::new(up)));
        ops.extend(ledger_ops);
        let wb = WriteBatch {
            request_id: rid.clone(),
            ops,
        };
        // Validate ALL composite size/encoding/vec/batch caps purely in memory BEFORE hidden-slug lookup (zero oracle).
        wb.validate_pure()?;
        // Security: reject unauthorized remote writes to hidden private slugs BEFORE DB-backed check_fact_blocked so withdrawn/purged facts on hidden private pages cannot be probed.
        if ctx.rmt
            && cur.is_none()
            && st
                .get_page_meta_by_slug(&req.source, &req.slug, &local_scope(true))
                .is_ok()
        {
            return Err(Error::permission_denied("access denied"));
        }
        // B-privacy: fail closed pre-write (side_effects: none) on remember_claim and any plaintext ## Facts row (active or struck ~~...~~) matching FACT_PURGES or FACT_WITHDRAWALS across ALL visibilities.
        if let Some(claim) = ctx.remember_claim
            && let Some(hit) = st.check_fact_blocked(&req.source, &req.slug, claim)?
        {
            return Err(match hit.kind {
                FactBlockKind::Purged => Error::fact_purged(None, &hit.fingerprint_prefix),
                FactBlockKind::Withdrawn => Error::fact_withdrawn(None, &hit.fingerprint_prefix),
            });
        }
        for frow in &raw_parsed_facts {
            let has_plaintext = frow.active || parse_withdrawn_tag(&frow.claim).is_none();
            if !has_plaintext {
                continue;
            }
            if let Some(hit) = st.check_fact_blocked(&req.source, &req.slug, &frow.claim)? {
                return Err(match hit.kind {
                    FactBlockKind::Purged => {
                        Error::fact_purged(Some(frow.row_num), &hit.fingerprint_prefix)
                    }
                    FactBlockKind::Withdrawn => {
                        Error::fact_withdrawn(Some(frow.row_num), &hit.fingerprint_prefix)
                    }
                });
            }
        }
        let r = {
            let idx = self.require_index()?;
            match idx.commit_persisted(&wb) {
                Ok(r) => r,
                Err(gbrain_next_index::IndexError::Storage(StorageError::Conflict { message }))
                    if ctx.rmt
                        && message.starts_with("slug ")
                        && message.contains("already owned") =>
                {
                    return Err(Error::permission_denied("access denied"));
                }
                Err(e) => return Err(e.into()),
            }
        };
        let auto_compacted = false;
        let vis_lc = if ctx.rmt {
            st.links_from(pid, ctx.sc).map_or(0, |ls| ls.len() as u32)
        } else {
            lc
        };
        if let Some(lh) = idem.hash {
            self.record_idem(
                rid.as_str(),
                Idem(lh, pid.get(), r.epoch, cc, vis_lc, idem.meta_n),
                idem.explicit,
            );
        }
        Ok(PutPageReceipt {
            request_id: orig_id,
            page_id: pid,
            source: req.source.as_str().into(),
            slug: req.slug.as_str().into(),
            epoch: r.epoch,
            idempotent_replay: r.replayed,
            durable: r.durable,
            chunk_count: cc,
            link_count: vis_lc,
            auto_compacted,
        })
    }

    fn get_inner(&self, sc: &AccessScope, src: &Ns, slug: &Sl) -> Res<PageDocument> {
        let st = self.st()?;
        let _ = self.check_healthy()?;
        for _ in 0..4 {
            let ep0 = self.check_healthy()?.epoch;
            let meta = st.get_page_meta_by_slug(src, slug, sc)?;
            let (bm, body, _) = match st.read_full_body(meta.page_id, sc) {
                Ok(v) if v.0.revision == meta.revision && v.0.acl_ref == meta.acl_ref => v,
                Ok(_) => continue,
                Err(StorageError::NotFound) if self.check_healthy()?.epoch != ep0 => continue,
                Err(e) => return Err(e.into()),
            };
            let links = match st.links_from(meta.page_id, sc) {
                Ok(v) => v,
                Err(StorageError::NotFound) if self.check_healthy()?.epoch != ep0 => continue,
                Err(e) => return Err(e.into()),
            };
            let al = self.ro(|rx| {
                let pm = rx.open_table(PAGE_META)?;
                let Some(mg) = pm.get(meta.dense_slot)? else {
                    return Ok(None);
                };
                let rm = PageMetaRow::decode(mg.value())?;
                if rm.page_id != meta.page_id
                    || rm.revision != meta.revision
                    || rm.acl_ref != meta.acl_ref
                {
                    return Ok(None);
                }
                Ok(Some(Self::aliases_for_slot_in_rx(rx, meta.dense_slot)?))
            })?;
            // Verify per-page revision/acl_ref parity instead of global store epoch so concurrent writes to other pages never livelock.
            let page_unchanged = match st.get_page_meta(meta.page_id, sc) {
                Ok(m2) => m2.revision == meta.revision && m2.acl_ref == meta.acl_ref,
                Err(StorageError::NotFound) => false,
                Err(e) => return Err(e.into()),
            };
            if page_unchanged && let Some(aliases) = al {
                return Ok(PageDocument {
                    meta: bm,
                    body,
                    links,
                    aliases,
                });
            }
        }
        Err(Error::owner_unavailable(
            "concurrent writes prevented consistent page read; retry",
            false,
        ))
    }

    fn scrub_body_for_read(&self, src: &Ns, slug: &Sl, body: String) -> Res<(String, bool)> {
        if !body.contains('|') {
            return Ok((body, false));
        }
        self.ro(|rx| {
            if !has_any_fact_tombstones(rx)? {
                return Ok((body, false));
            }
            let (scrubbed, did) = scrub_blocked_fact_lines(rx, src, slug, &body)?;
            Ok(if did { (scrubbed, true) } else { (body, false) })
        })
    }

    fn heal_preexisting_tombstoned_rows(
        &self,
        src: &Ns,
        slug: &Sl,
        body: &str,
    ) -> Res<(String, bool, Vec<FactWithdrawalInput>)> {
        if !body.contains("gbrain:facts:begin") {
            return Ok((body.to_owned(), false, Vec::new()));
        }
        let mut in_page_struck: HashSet<String> = HashSet::new();
        for frow in parse_facts_fence(body, slug) {
            if !frow.active && (frow.forgotten || parse_withdrawn_tag(&frow.claim).is_some()) {
                if let Some(hex) = parse_withdrawn_tag(&frow.claim) {
                    if hex.len() == 64 {
                        in_page_struck.insert(format!("v2:{hex}"));
                        in_page_struck.insert(format!("v1:{hex}"));
                    } else {
                        in_page_struck.insert(format!("l16:{hex}"));
                    }
                } else if !frow.claim.trim().is_empty() {
                    let v2 = fact_fingerprint_v2_hex(&frow.claim);
                    in_page_struck.insert(format!("v2:{v2}"));
                    in_page_struck.insert(format!("v1:{}", fact_fingerprint_v1_hex(&frow.claim)));
                    in_page_struck
                        .insert(format!("l16:{}", legacy_withdrawn_prefix_16(&frow.claim)));
                    in_page_struck.insert(format!("l16:{}", &v2[..16]));
                }
            }
        }
        self.ro(|rx| {
            let has_ledger = has_any_fact_tombstones(rx)?;
            if !has_ledger && in_page_struck.is_empty() {
                return Ok((body.to_owned(), false, Vec::new()));
            }
            let (mut f, mut in_f, mut changed) = (None::<u8>, false, false);
            let mut out = String::with_capacity(body.len());
            let mut seen_w: HashSet<String> = HashSet::new();
            let mut healed_withdrawals: Vec<FactWithdrawalInput> = Vec::new();
            let ts = now_ts();
            for line in body.split_inclusive('\n') {
                let eol = if line.ends_with("\r\n") {
                    "\r\n"
                } else if line.ends_with('\n') {
                    "\n"
                } else {
                    ""
                };
                let tr = line.trim();
                if !step_fence(tr, &mut f) && f.is_none() {
                    if tr.ends_with("gbrain:facts:begin -->") {
                        in_f = true;
                        out.push_str(line);
                        continue;
                    }
                    if tr.ends_with("gbrain:facts:end -->") {
                        in_f = false;
                        out.push_str(line);
                        continue;
                    }
                    if in_f && tr.len() >= 2 && tr.starts_with('|') && tr.ends_with('|') {
                        let mut cols: Vec<&str> =
                            tr[1..tr.len() - 1].split('|').map(str::trim).collect();
                        if cols.len() >= 10 && cols[0].parse::<u32>().is_ok() {
                            let claim = match split_struck_claim(cols[1]) {
                                None => Some(cols[1].trim()),
                                Some(plain) if parse_withdrawn_tag(plain.trim()).is_none() => {
                                    Some(plain.trim())
                                }
                                Some(_) => None,
                            };
                            if let Some(c) = claim {
                                let ledger_hit = if has_ledger {
                                    check_fact_blocked_tx(rx, src, slug, c)?
                                } else {
                                    None
                                };
                                let v2 = fact_fingerprint_v2_hex(c);
                                let in_page_hit = !in_page_struck.is_empty()
                                    && (in_page_struck.contains(&format!("v2:{v2}"))
                                        || in_page_struck.contains(&format!(
                                            "v1:{}",
                                            fact_fingerprint_v1_hex(c)
                                        ))
                                        || in_page_struck.contains(&format!(
                                            "l16:{}",
                                            legacy_withdrawn_prefix_16(c)
                                        ))
                                        || in_page_struck.contains(&format!("l16:{}", &v2[..16])));
                                let kind = ledger_hit
                                    .as_ref()
                                    .map(|h| h.kind)
                                    .or_else(|| in_page_hit.then_some(FactBlockKind::Withdrawn));
                                if let Some(kind) = kind {
                                    changed = true;
                                    match kind {
                                        FactBlockKind::Purged => continue,
                                        FactBlockKind::Withdrawn => {
                                            if ledger_hit.is_none() && seen_w.insert(v2.clone()) {
                                                healed_withdrawals.push(
                                                    FactWithdrawalInput::for_claim(
                                                        src.clone(),
                                                        Some(slug.clone()),
                                                        c,
                                                        ts,
                                                        SafeText::new("withdrawn").expect("valid"),
                                                    ),
                                                );
                                            }
                                            let tag = format!("~~[withdrawn:{}]~~", &v2[..16]);
                                            cols[1] = &tag;
                                            let ctx_val = if cols[9].starts_with("forgotten:") {
                                                cols[9].to_owned()
                                            } else {
                                                "forgotten: withdrawn".to_owned()
                                            };
                                            cols[9] = &ctx_val;
                                            out.push('|');
                                            for col in &cols {
                                                out.push(' ');
                                                out.push_str(col);
                                                out.push_str(" |");
                                            }
                                            out.push_str(eol);
                                            continue;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                out.push_str(line);
            }
            Ok((out, changed, healed_withdrawals))
        })
    }

    fn doctor_inner(&self, rmt: bool) -> Res<BrainDoctorReport> {
        let fp = wire_schema_fingerprint();
        let fp_ok = fp == EXPECTED_SCHEMA_FINGERPRINT_FNV1A;
        let handle_poisoned = self.st.is_poisoned();
        let disk_poisoned = self.dir.join(POISON_MARKER_FILE_NAME).exists();
        let (mode, durability_mode, durable, epoch, page_count, chunk_count, st_poisoned) =
            if handle_poisoned {
                (
                    self.opts.mode,
                    self.opts.durability,
                    self.st.is_durable(),
                    0,
                    0,
                    0,
                    true,
                )
            } else {
                match self.st.health() {
                    Ok(h) => (
                        h.mode,
                        h.durability_mode,
                        h.durable,
                        h.epoch,
                        h.page_count,
                        h.chunk_count,
                        h.poisoned,
                    ),
                    Err(StorageError::KernelPoisoned { .. }) => (
                        self.opts.mode,
                        self.opts.durability,
                        self.st.is_durable(),
                        0,
                        0,
                        0,
                        true,
                    ),
                    Err(e) => return Err(e.into()),
                }
            };
        let (is, idx_ok) = self
            .idx
            .as_ref()
            .map_or_else(|| (IndexStats::default(), false), |idx| (idx.stats(), true));
        let idx_detail = if let Some(err) = &self.index_open_error {
            format!("degraded ({err}); reopen ReadWrite to rebuild lexical index")
        } else {
            format!(
                "epoch={} base={} micro={}",
                is.epoch, is.base_epoch, is.micro_segments
            )
        };
        let (dok, dd) = match (mode, durable, durability_mode) {
            (OpenMode::ReadOnly, _, _) => (true, "read_only"),
            (_, true, DurabilityMode::FullSync) => (true, "full_sync durable=true"),
            _ => (false, "barrier durable=false"),
        };
        let ck = |n: &str, ok, d: &str| DoctorCheck {
            name: n.into(),
            ok,
            detail: d.into(),
        };
        let poisoned = st_poisoned || handle_poisoned || disk_poisoned;
        let dirty_path = self.dir.join(DIRTY_MARKER_FILE_NAME);
        let dirty_unclean = if mode == OpenMode::ReadOnly && dirty_path.exists() {
            match fs::File::open(self.dir.join(WRITER_LIVE_LOCK_FILE_NAME)) {
                Ok(f) => f.try_lock_shared().is_ok() && dirty_path.exists(),
                Err(_) => dirty_path.exists(),
            }
        } else {
            false
        };
        let mut checks = vec![
            ck("schema_fingerprint", fp_ok, fp),
            ck("durability", dok, dd),
            ck(
                "poison_state",
                !poisoned,
                if poisoned {
                    "poisoned (marker or handle); reopen ReadWrite to run d33 recovery"
                } else {
                    "healthy"
                },
            ),
            ck("lexical_index", idx_ok, &idx_detail),
        ];
        if dirty_unclean {
            checks.push(ck(
                "crash_marker",
                false,
                "unclean .dirty.marker with no live writer; reopen ReadWrite for recovery",
            ));
        }
        let (mut index_status, status_err) = if mode == OpenMode::ReadWrite {
            if let Some(ref idx) = self.idx {
                (Some(idx.current_status()), None)
            } else {
                match read_index_status(&self.dir) {
                    Ok(st) => (st, None),
                    Err(e) => (None, Some(e.to_string())),
                }
            }
        } else {
            match read_index_status(&self.dir) {
                Ok(Some(st)) => (Some(st), None),
                Ok(None) => (self.idx.as_ref().map(LexicalIndex::current_status), None),
                Err(e) => (None, Some(e.to_string())),
            }
        };
        let mut bg_error_active = false;
        let mut bg_fatal = false;
        if let Some(ref err_s) = status_err {
            bg_error_active = true;
            bg_fatal = true;
            checks.push(ck(
                "index_status",
                false,
                &format!("unreadable .gbrain-index-status.json: {err_s}"),
            ));
        } else if let Some(ref st) = index_status
            && let Some(ref le) = st.last_error
        {
            bg_error_active = true;
            bg_fatal = !le.retryable || le.attempts >= 3;
            checks.push(ck(
                "background_compaction",
                false,
                &format!(
                    "{} (retryable={}, attempts={}): {}",
                    le.code, le.retryable, le.attempts, le.message
                ),
            ));
        }
        if rmt
            && let Some(ref mut st) = index_status
            && let Some(ref mut le) = st.last_error
        {
            le.trace_path = None;
            le.fix = None;
        }
        let degraded = poisoned || dirty_unclean || !idx_ok || bg_error_active;
        let ok = fp_ok && !poisoned && !dirty_unclean && idx_ok && !bg_fatal;
        let tc = if rmt {
            HandleTrustCeiling::RemoteOnly
        } else {
            HandleTrustCeiling::LocalFull
        };
        let abi = AbiInfo {
            abi_version: ABI_VERSION,
            schema_format_version: SCHEMA_FORMAT_VERSION,
            backend: BackendKind::StandaloneEmbedded,
            crate_version: env!("CARGO_PKG_VERSION").into(),
            trust_ceiling: tc,
            schema_fingerprint_fnv1a: fp.into(),
            build_target: format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS),
            vector_spaces: Vec::new(),
            native_counters: NativeCounters::snapshot(),
        };
        Ok(BrainDoctorReport {
            ok,
            degraded,
            mode,
            durability_mode,
            durable,
            epoch,
            page_count,
            chunk_count,
            poisoned,
            abi,
            index: is,
            index_status,
            checks,
        })
    }
}

fn doc_to_put(
    m: PageMetaRow,
    pol: Option<PolicyKey>,
    body: String,
    aliases: Vec<String>,
    extra_links: Vec<LinkWriteInput>,
) -> PutPageRequest {
    PutPageRequest {
        source: m.source_id,
        slug: m.slug,
        page_type: m.page_type.as_str().into(),
        title: m.title.as_str().into(),
        body,
        policy_key: pol,
        mark_private: false,
        ignore_body_frontmatter: false,
        member_owner_id: m.member_owner_id.map(|o| o.as_str().into()),
        aliases,
        extra_links,
        request_id: None,
        updated_at_us: None,
    }
}

impl<T: TrustBoundary> ScopedBrain<T> {
    fn scope(&self) -> AccessScope {
        self.trust.access_scope()
    }
    fn idem_req(&self, rid: Rid, hash: impl FnOnce() -> String) -> Res<IdemReq> {
        let Some(r) = rid else {
            return Ok(IdemReq::default());
        };
        let orig = r.as_str().to_owned();
        let scoped = if self.trust.is_remote() {
            scope_remote_rid(&self.trust.caller_key(), &orig)?
        } else if orig.starts_with("rmt:") {
            return Err(Error::invalid_argument(
                "request_id",
                "reserved remote prefix 'rmt:'",
            ));
        } else {
            r
        };
        Ok(IdemReq {
            scoped: Some(scoped),
            orig: Some(orig),
            hash: Some(hash()),
            meta_n: 0,
            explicit: true,
        })
    }

    fn update_doc_locked(
        &self,
        src: &Ns,
        slug: &Sl,
        idem: IdemReq,
        fact_gate: bool,
        preserve_existing_policy: bool,
        f: impl FnOnce(&mut String, &mut Vec<String>, &mut Vec<LinkWriteInput>) -> Res<u32>,
    ) -> Res<(PutPageReceipt, u32)> {
        match self.update_doc_locked_with(
            src,
            slug,
            idem,
            UpdateDocOpts {
                fact_gate,
                preserve_existing_policy,
                skip_if_zero: false,
                heal_preexisting_tombstones: true,
            },
            |body, aliases, exp, _| f(body, aliases, exp),
        )? {
            UpdateDocOutcome::Committed(r, n) => Ok((r, n)),
            UpdateDocOutcome::Noop { .. } => unreachable!("skip_if_zero is false"),
        }
    }

    fn update_doc_locked_with(
        &self,
        src: &Ns,
        slug: &Sl,
        mut idem: IdemReq,
        opts: UpdateDocOpts,
        f: impl FnOnce(
            &mut String,
            &mut Vec<String>,
            &mut Vec<LinkWriteInput>,
            &mut Vec<WriteOp>,
        ) -> Res<u32>,
    ) -> Res<UpdateDocOutcome> {
        let st = self.inner.st()?;
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let mut outcome = {
            let _g = self.inner.lock();
            let sc = self.scope();
            if let Some((hit, n)) =
                self.inner
                    .replay_put(&idem, src, slug, &sc, self.trust.is_remote(), None)?
            {
                return Ok(UpdateDocOutcome::Committed(hit, n));
            }
            let doc = self.inner.get_inner(&sc, src, slug)?;
            if opts.fact_gate
                && self.trust.is_remote()
                && !st.allows_fact_for_page(doc.meta.page_id, &sc)?
            {
                return Err(Error::not_found(None));
            }
            let pol = self
                .inner
                .ro(|rx| BrainInner::policy_in_rx(rx, &doc.meta))?;
            let op = parse_document(
                "document.md",
                &doc.body,
                &doc.meta.source_id,
                &pol,
                DEFAULT_TARGET_CHUNK_WORDS,
                doc.meta.effective_date_us,
            )?;
            let old_w: HashSet<_> = op.links.iter().map(lk_in).collect();
            let vis: HashSet<_> = doc.links.iter().map(lk_row).collect();
            let (mut exp, hid): (Vec<_>, Vec<_>) = st
                .links_from(doc.meta.page_id, &local_scope(true))?
                .into_iter()
                .map(to_lin)
                .filter(|l| !old_w.contains(&lk_in(l)))
                .partition(|l| vis.contains(&lk_in(l)));
            let (mut body, did_heal, healed_withdrawals) = if opts.heal_preexisting_tombstones {
                let (healed, did_heal, withdrawals) = self
                    .inner
                    .heal_preexisting_tombstoned_rows(src, slug, &doc.body)?;
                (
                    if did_heal { healed } else { doc.body },
                    did_heal,
                    withdrawals,
                )
            } else {
                (doc.body, false, Vec::new())
            };
            let (mut aliases, mut extra_ops) = (doc.aliases, Vec::new());
            if !healed_withdrawals.is_empty() {
                extra_ops.push(WriteOp::RecordFactWithdrawals(healed_withdrawals));
            }
            idem.meta_n = f(&mut body, &mut aliases, &mut exp, &mut extra_ops)?;
            if opts.skip_if_zero && idem.meta_n == 0 && !did_heal {
                return Ok(UpdateDocOutcome::Noop {
                    request_id: idem.orig.unwrap_or_else(|| "noop".into()),
                    epoch: self.inner.check_healthy()?.epoch,
                });
            }
            exp.extend(hid);
            let mn = idem.meta_n;
            let ck = self.trust.caller_key();
            let ctx = PutCtx {
                sc: &sc,
                rmt: self.trust.is_remote(),
                caller_key: &ck,
                replace_explicit_links: true,
                fact_gate: opts.fact_gate,
                preserve_existing_policy: opts.preserve_existing_policy,
                remember_claim: None,
            };
            let mut req = doc_to_put(
                doc.meta,
                (!self.trust.is_remote()).then_some(pol),
                body,
                aliases,
                exp,
            );
            if self.trust.is_remote() {
                req.member_owner_id = None;
            }
            let r = self.inner.put_locked(&ctx, req, idem, extra_ops)?;
            UpdateDocOutcome::Committed(r, mn)
        };
        if let UpdateDocOutcome::Committed(ref mut r, _) = outcome
            && !r.idempotent_replay
        {
            r.auto_compacted = self.inner.post_write_compact()?;
        }
        Ok(outcome)
    }

    fn scan_ordered(
        &self,
        src: Option<&Ns>,
        inc_del: bool,
        since: Option<TimestampUs>,
        pt: Option<&str>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        let _ = self.inner.check_healthy()?;
        let sc = if inc_del && !self.trust.is_remote() {
            local_scope(true)
        } else {
            self.scope()
        };
        let mut rows = self.inner.st()?.scan_page_meta(&sc, src, None)?;
        rows.retain(|r| {
            pt.is_none_or(|p| r.page_type.as_str() == p)
                && since.is_none_or(|s| r.effective_date_us >= s)
        });
        rows.sort_by(|a, b| {
            compare_timestamp_tie_bytes(
                b.effective_date_us,
                a.slug.as_str(),
                a.effective_date_us,
                b.slug.as_str(),
            )
        });
        rows.truncate(lim);
        Ok(rows)
    }

    /// `put_page`.
    pub fn put_page(&self, mut req: PutPageRequest) -> Res<PutPageReceipt> {
        let _ = self.inner.check_healthy()?;
        if self.trust.is_remote()
            && (req.policy_key.is_some()
                || req.mark_private
                || req.ignore_body_frontmatter
                || req.member_owner_id.is_some())
        {
            return Err(Error::permission_denied(
                "remote callers cannot set policy_key, mark_private, ignore_body_frontmatter, or member_owner_id",
            ));
        }
        let rid = req.request_id.take();
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                "put",
                req.source.as_str(),
                req.slug.as_str(),
                &req.page_type,
                &req.title,
                &req.body,
                req.member_owner_id.as_deref().unwrap_or(""),
                &format!(
                    "{:?}{}{}{:?}{:?}{:?}",
                    req.policy_key,
                    req.mark_private,
                    req.ignore_body_frontmatter,
                    req.updated_at_us,
                    req.aliases,
                    req.extra_links
                ),
            ])
        })?;
        let mut receipt = {
            let _g = self.inner.lock();
            let sc = self.scope();
            let ck = self.trust.caller_key();
            let ctx = PutCtx {
                sc: &sc,
                rmt: self.trust.is_remote(),
                caller_key: &ck,
                replace_explicit_links: false,
                fact_gate: false,
                preserve_existing_policy: false,
                remember_claim: None,
            };
            self.inner.put_locked(&ctx, req, idem, Vec::new())?
        };
        if !receipt.idempotent_replay {
            receipt.auto_compacted = self.inner.post_write_compact()?;
        }
        Ok(receipt)
    }

    /// `edit_page`.
    pub fn edit_page(
        &self,
        src: &Ns,
        slug: &Sl,
        old: Option<&str>,
        new_t: &str,
        rid: Rid,
    ) -> Res<PutPageReceipt> {
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                "edit",
                src.as_str(),
                slug.as_str(),
                old.unwrap_or("\0"),
                new_t,
            ])
        })?;
        match self.update_doc_locked_with(
            src,
            slug,
            idem,
            UpdateDocOpts {
                fact_gate: false,
                preserve_existing_policy: false,
                skip_if_zero: false,
                heal_preexisting_tombstones: old.is_some(),
            },
            |body, _, _, _| {
                *body = match old {
                    Some(o) if body.matches(o).count() == 1 => body.replacen(o, new_t, 1),
                    Some(o) => {
                        return Err(Error::invalid_argument(
                            "old_text",
                            if body.contains(o) {
                                "matches multiple"
                            } else {
                                "not found"
                            },
                        ));
                    }
                    None => new_t.into(),
                };
                Ok(0)
            },
        )? {
            UpdateDocOutcome::Committed(r, _) => Ok(r),
            UpdateDocOutcome::Noop { .. } => unreachable!("skip_if_zero is false"),
        }
    }

    /// `delete_page`.
    pub fn delete_page(
        &self,
        src: &Ns,
        slug: &Sl,
        mode: DeleteMode,
        rid: Rid,
    ) -> Res<DeleteReceipt> {
        let st = self.inner.st()?;
        let _ = self.inner.check_healthy()?;
        let purged = match mode {
            DeleteMode::Soft => false,
            DeleteMode::Purge { .. } if self.trust.is_remote() => {
                return Err(Error::permission_denied(
                    "permanent --purge is local CLI only",
                ));
            }
            DeleteMode::Purge {
                confirm_purge: true,
            } => true,
            DeleteMode::Purge {
                confirm_purge: false,
            } => {
                return Err(Error::confirmation_required(
                    "purge_confirmation_required",
                    &format!("Purging '{slug}' is permanent. Pass --purge --confirm-purge."),
                    Some(format!("gbrain-next delete {slug} --purge --confirm-purge")),
                ));
            }
        };
        self.inner.require_writable()?;
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                "delete",
                src.as_str(),
                slug.as_str(),
                if purged { "1" } else { "0" },
            ])
        })?;
        let receipt = {
            let _g = self.inner.lock();
            if let Some(hit) = self.inner.replay_delete(&idem, src, slug, purged)? {
                return Ok(hit);
            }
            let lk = if purged && !self.trust.is_remote() {
                local_scope(true)
            } else {
                self.scope()
            };
            let pid = st.get_page_meta_by_slug(src, slug, &lk)?.page_id;
            let (orig_id, id) = if let (Some(o), Some(s)) = (idem.orig, idem.scoped) {
                (o, s)
            } else {
                let auto = self.inner.req_id("del")?;
                let o = auto.as_str().to_owned();
                let s = if self.trust.is_remote() {
                    scope_remote_rid(&self.trust.caller_key(), &o)?
                } else {
                    auto
                };
                (o, s)
            };
            let ts = now_ts();
            let mut ops = Vec::new();
            if purged {
                let (_, body, _) = st.read_full_body(pid, &local_scope(true))?;
                let mut purge_inputs: Vec<FactPurgeInput> = Vec::new();
                let mut withdrawal_inputs: Vec<FactWithdrawalInput> = Vec::new();
                let mut seen_purges: HashSet<String> = HashSet::new();
                let mut seen_withdrawals: HashSet<(
                    Option<String>,
                    Option<String>,
                    Option<String>,
                )> = HashSet::new();
                for frow in parse_facts_fence(&body, slug) {
                    if frow.active || parse_withdrawn_tag(&frow.claim).is_none() {
                        let fp2 = fact_fingerprint_v2_hex(&frow.claim);
                        if seen_purges.insert(fp2) {
                            purge_inputs.push(FactPurgeInput::for_claim(
                                src.clone(),
                                Some(slug.clone()),
                                &frow.claim,
                                ts,
                            ));
                        }
                    } else if let Some(w) =
                        withdrawn_input_from_struck_row(src, slug, &frow.claim, ts)
                    {
                        let dk = (w.fp_v2.clone(), w.fp_v1.clone(), w.legacy_prefix_16.clone());
                        if seen_withdrawals.insert(dk) {
                            withdrawal_inputs.push(w);
                        }
                    }
                }
                if !purge_inputs.is_empty() {
                    ops.push(WriteOp::RecordFactPurges(purge_inputs));
                }
                if !withdrawal_inputs.is_empty() {
                    ops.push(WriteOp::RecordFactWithdrawals(withdrawal_inputs));
                }
                ops.push(WriteOp::PurgePage { page_id: pid });
            } else {
                ops.push(WriteOp::SoftDeletePage {
                    page_id: pid,
                    deleted_at_us: ts,
                });
            }
            let r = self.inner.with_idx(|idx| {
                idx.commit_persisted(&WriteBatch {
                    request_id: id.clone(),
                    ops,
                })
            })?;
            if let Some(h) = idem.hash {
                self.inner.record_idem(
                    id.as_str(),
                    Idem(h, pid.get(), r.epoch, 0, 0, 0),
                    idem.explicit,
                );
            }
            DeleteReceipt {
                request_id: orig_id,
                page_id: pid,
                source: src.as_str().into(),
                slug: slug.as_str().into(),
                purged,
                epoch: r.epoch,
                idempotent_replay: r.replayed,
                durable: r.durable,
            }
        };
        if !receipt.idempotent_replay {
            let _ = self.inner.post_write_compact()?;
        }
        Ok(receipt)
    }

    /// `get_page`.
    pub fn get_page(&self, src: &Ns, slug: &Sl) -> Res<PageDocument> {
        let mut doc = self.inner.get_inner(&self.scope(), src, slug)?;
        let raw_body = doc.body.clone();
        let (scrubbed, did) = self.inner.scrub_body_for_read(src, slug, doc.body)?;
        doc.body = scrubbed;
        if did {
            filter_scrubbed_wiki_links(
                &mut doc.links,
                src,
                &raw_body,
                &doc.body,
                doc.meta.effective_date_us,
            );
        }
        Ok(doc)
    }

    /// `get_page_slice`.
    pub fn get_page_slice(
        &self,
        src: &Ns,
        spec: &str,
        lr: Option<(usize, usize)>,
        section_id: Option<u16>,
    ) -> Res<PageSlice> {
        let (raw, frag) = parse_line_frag(spec)?;
        let slug = Sl::new(raw)?;
        let (st, sc) = (self.inner.st()?, self.scope());
        for _ in 0..4 {
            let ep0 = self.inner.check_healthy()?.epoch;
            let meta = st.get_page_meta_by_slug(src, &slug, &sc)?;
            if let Some(sid) = section_id {
                let (sp, raw_content) = match st.hydrate_section(meta.page_id, sid, &sc) {
                    Ok(v) => v,
                    Err(StorageError::NotFound) if self.inner.check_healthy()?.epoch != ep0 => {
                        continue;
                    }
                    Err(e) => return Err(e.into()),
                };
                let unchanged = match st.get_page_meta_by_slug(src, &slug, &sc) {
                    Ok(m2) => {
                        m2.page_id == meta.page_id
                            && m2.revision == meta.revision
                            && m2.acl_ref == meta.acl_ref
                    }
                    Err(StorageError::NotFound) => false,
                    Err(e) => return Err(e.into()),
                };
                if unchanged {
                    let (content, _) = self.inner.scrub_body_for_read(src, &slug, raw_content)?;
                    let truncated = sp.byte_end - sp.byte_start < meta.body_len;
                    return Ok(PageSlice {
                        total_lines: content.lines().count(),
                        truncated,
                        meta,
                        line_range: None,
                        section_id: Some(sid),
                        content,
                    });
                }
                continue;
            }
            let (bm, raw_body, _) = match st.read_full_body(meta.page_id, &sc) {
                Ok(v) if v.0.revision == meta.revision => v,
                Ok(_) => continue,
                Err(StorageError::NotFound) if self.inner.check_healthy()?.epoch != ep0 => {
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let (body, _) = self.inner.scrub_body_for_read(src, &slug, raw_body)?;
            let lines: Vec<_> = body.lines().collect();
            let total = lines.len();
            let (content, truncated, line_range) = match lr.or(frag) {
                Some((s, e)) if s > 0 && e >= s => {
                    let (lo, hi) = (s.saturating_sub(1).min(total), e.min(total));
                    (
                        lines[lo..hi].join("\n"),
                        lo > 0 || hi < total,
                        Some((s, hi.max(s))),
                    )
                }
                Some(_) => {
                    return Err(Error::invalid_argument(
                        "line_range",
                        "1-based start <= end required",
                    ));
                }
                None => (body, false, None),
            };
            return Ok(PageSlice {
                meta: bm,
                line_range,
                total_lines: total,
                section_id: None,
                content,
                truncated,
            });
        }
        Err(Error::owner_unavailable(
            "page modified concurrently during slice read",
            false,
        ))
    }

    /// `search`.
    pub fn search(&self, req: &SearchRequest) -> Res<SearchResponse> {
        let _ = self.inner.check_healthy()?;
        let sc = self.scope();
        self.inner.with_idx(|idx| idx.search(req, &sc))
    }
    /// `list_pages`.
    pub fn list_pages(
        &self,
        src: Option<&Ns>,
        pt: Option<&str>,
        inc_del: bool,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.scan_ordered(src, inc_del, None, pt, if lim == 0 { 100 } else { lim })
    }
    /// `timeline`.
    pub fn timeline(
        &self,
        src: Option<&Ns>,
        since: Option<TimestampUs>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.scan_ordered(src, false, since, None, if lim == 0 { 50 } else { lim })
    }

    /// `find_pages`.
    pub fn find_pages(
        &self,
        pattern: &str,
        src: Option<&Ns>,
        pt: Option<&str>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        let _ = self.inner.check_healthy()?;
        let pat = pattern.trim().to_lowercase();
        if pat.is_empty() {
            return Err(Error::invalid_argument("pattern", "must not be empty"));
        }
        let glob = pat.contains('*') || pat.contains('?');
        let pat_chars: Vec<char> = if glob {
            pat.chars().collect()
        } else {
            Vec::new()
        };
        let mut sc = Vec::new();
        for r in self.inner.st()?.scan_page_meta(&self.scope(), src, None)? {
            if pt.is_some_and(|p| r.page_type.as_str() != p) {
                continue;
            }
            let (sl, tl) = (
                r.slug.as_str().to_lowercase(),
                r.title.as_str().to_lowercase(),
            );
            let rk = if glob {
                (glob_match(&pat_chars, &sl) || glob_match(&pat_chars, &tl)).then_some(1_u8)
            } else if sl == pat || tl == pat {
                Some(0)
            } else if sl.starts_with(&pat) || tl.starts_with(&pat) {
                Some(1)
            } else if sl.contains(&pat) || tl.contains(&pat) {
                Some(2)
            } else {
                None
            };
            if let Some(k) = rk {
                sc.push((k, r));
            }
        }
        sc.sort_by_key(|(k, r)| {
            (
                *k,
                r.source_id.as_str().to_owned(),
                r.slug.as_str().to_owned(),
            )
        });
        sc.truncate(if lim == 0 { 50 } else { lim });
        Ok(sc.into_iter().map(|(_, r)| r).collect())
    }

    /// `links_from`.
    pub fn links_from(&self, src: &Ns, slug: &Sl) -> Res<Vec<LinkRow>> {
        let (st, sc) = (self.inner.st()?, self.scope());
        let _ = self.inner.check_healthy()?;
        for _ in 0..4 {
            let ep0 = self.inner.check_healthy()?.epoch;
            let meta = st.get_page_meta_by_slug(src, slug, &sc)?;
            let mut links = match st.links_from(meta.page_id, &sc) {
                Ok(v) => v,
                Err(StorageError::NotFound) if self.inner.check_healthy()?.epoch != ep0 => continue,
                Err(e) => return Err(e.into()),
            };
            if !links.iter().any(|l| l.link_type.as_str() == "wiki_link") {
                let unchanged = match st.get_page_meta(meta.page_id, &sc) {
                    Ok(m2) => m2.revision == meta.revision && m2.acl_ref == meta.acl_ref,
                    Err(StorageError::NotFound) => false,
                    Err(e) => return Err(e.into()),
                };
                if unchanged {
                    return Ok(links);
                }
                continue;
            }
            let consistent = self.inner.ro(|rx| {
                let pm = rx.open_table(PAGE_META)?;
                let Some(mg) = pm.get(meta.dense_slot)? else {
                    return Ok(false);
                };
                let rm = PageMetaRow::decode(mg.value())?;
                if rm.page_id != meta.page_id
                    || rm.revision != meta.revision
                    || rm.acl_ref != meta.acl_ref
                {
                    return Ok(false);
                }
                let pb = rx.open_table(PAGE_BODIES)?;
                let Some(bg) = pb.get(meta.dense_slot)? else {
                    return Ok(false);
                };
                if has_any_fact_tombstones(rx)? {
                    let (raw_body, _, _) = decode_full_body(bg.value())?;
                    if raw_body.contains('|') {
                        let (scrubbed, did) =
                            scrub_blocked_fact_lines(rx, &meta.source_id, &meta.slug, &raw_body)?;
                        if did {
                            filter_scrubbed_wiki_links(
                                &mut links,
                                &meta.source_id,
                                &raw_body,
                                &scrubbed,
                                meta.effective_date_us,
                            );
                        }
                    }
                }
                Ok(true)
            })?;
            if consistent {
                return Ok(links);
            }
        }
        Err(Error::owner_unavailable(
            "concurrent writes prevented consistent links read; retry",
            false,
        ))
    }

    /// `backlinks_to`.
    pub fn backlinks_to(&self, src: &Ns, slug: &Sl) -> Res<Vec<BacklinkEntry>> {
        let (st, sc) = (self.inner.st()?, self.scope());
        let _ = self.inner.check_healthy()?;
        let links = st.backlinks_to(src, slug, &sc)?;
        let metas = if links.is_empty() {
            HashMap::new()
        } else {
            self.inner.meta_map(links.iter().map(|l| l.from_slot))?
        };
        let mut out = Vec::with_capacity(links.len());
        for link in links {
            let Some(meta) = metas.get(&link.from_slot) else {
                continue;
            };
            let from = match st.get_page_meta(meta.page_id, &sc) {
                Ok(m) => m,
                Err(StorageError::NotFound) => continue,
                Err(e) => return Err(e.into()),
            };
            out.push(BacklinkEntry { from, link });
        }
        if out.iter().any(|e| e.link.link_type.as_str() == "wiki_link") {
            let allow_deleted = matches!(
                sc.caller(),
                gbrain_next_domain::TrustCaller::TrustedLocal {
                    include_deleted: true,
                    ..
                }
            );
            let allowed_by_slot = self.inner.ro(|rx| {
                if !has_any_fact_tombstones(rx)? {
                    return Ok(None);
                }
                let pm = rx.open_table(PAGE_META)?;
                let pb = rx.open_table(PAGE_BODIES)?;
                let lt = rx.open_table(LINKS)?;
                let target_src = src.as_str();
                let target_slug = slug.as_str();
                let mut cache: HashMap<u32, bool> = HashMap::new();
                for entry in &out {
                    if entry.link.link_type.as_str() != "wiki_link" {
                        continue;
                    }
                    let slot = entry.from.dense_slot;
                    if cache.contains_key(&slot) {
                        continue;
                    }
                    let Some(mg) = pm.get(slot)? else {
                        cache.insert(slot, false);
                        continue;
                    };
                    let m = PageMetaRow::decode(mg.value())?;
                    if m.page_id != entry.from.page_id
                        || m.source_id != entry.from.source_id
                        || m.slug != entry.from.slug
                        || m.acl_ref != entry.from.acl_ref
                        || m.member_owner_id != entry.from.member_owner_id
                        || (m.deleted_at_us.is_some() && !allow_deleted)
                    {
                        cache.insert(slot, false);
                        continue;
                    }
                    let mut lk = Vec::with_capacity(
                        4 + 1 + "wiki_link".len() + 1 + target_src.len() + 1 + target_slug.len(),
                    );
                    lk.extend_from_slice(&slot.to_be_bytes());
                    lk.push(0);
                    lk.extend_from_slice(b"wiki_link");
                    lk.push(0);
                    lk.extend_from_slice(target_src.as_bytes());
                    lk.push(0);
                    lk.extend_from_slice(target_slug.as_bytes());
                    if lt.get(lk.as_slice())?.is_none() {
                        cache.insert(slot, false);
                        continue;
                    }
                    let Some(bg) = pb.get(slot)? else {
                        cache.insert(slot, false);
                        continue;
                    };
                    let (raw_body, _, _) = decode_full_body(bg.value())?;
                    let mut kept = true;
                    if raw_body.contains('|') {
                        let (scrubbed, did) =
                            scrub_blocked_fact_lines(rx, &m.source_id, &m.slug, &raw_body)?;
                        if did {
                            let old_has =
                                extract_wiki_links(&raw_body, &m.source_id, m.effective_date_us)
                                    .into_iter()
                                    .any(|l| {
                                        l.to_source.as_str() == target_src
                                            && l.to_slug.as_str() == target_slug
                                    });
                            if old_has {
                                let new_has = extract_wiki_links(
                                    &scrubbed,
                                    &m.source_id,
                                    m.effective_date_us,
                                )
                                .into_iter()
                                .any(|l| {
                                    l.to_source.as_str() == target_src
                                        && l.to_slug.as_str() == target_slug
                                });
                                if !new_has {
                                    kept = false;
                                }
                            }
                        }
                    }
                    cache.insert(slot, kept);
                }
                Ok(Some(cache))
            })?;
            if let Some(allowed_by_slot) = allowed_by_slot {
                out.retain(|e| {
                    e.link.link_type.as_str() != "wiki_link"
                        || allowed_by_slot
                            .get(&e.from.dense_slot)
                            .copied()
                            .unwrap_or(false)
                });
            }
        }
        out.sort_by_key(|e| {
            (
                e.from.source_id.as_str().to_owned(),
                e.from.slug.as_str().to_owned(),
                e.link.link_type.as_str().to_owned(),
            )
        });
        Ok(out)
    }

    /// `add_link`.
    pub fn add_link(
        &self,
        fs: &Ns,
        fsl: &Sl,
        ts: Option<&Ns>,
        tsl: &Sl,
        k: &str,
        r: Rid,
    ) -> Res<PutPageReceipt> {
        self.mutate_link((fs, fsl), (ts, tsl), k, r, true)
    }
    /// `remove_link`.
    pub fn remove_link(
        &self,
        fs: &Ns,
        fsl: &Sl,
        ts: Option<&Ns>,
        tsl: &Sl,
        k: &str,
        r: Rid,
    ) -> Res<PutPageReceipt> {
        self.mutate_link((fs, fsl), (ts, tsl), k, r, false)
    }

    fn mutate_link(
        &self,
        (fs, fsl): (&Ns, &Sl),
        (ts, tsl): (Option<&Ns>, &Sl),
        kind: &str,
        rid: Rid,
        add: bool,
    ) -> Res<PutPageReceipt> {
        let k = kind.trim().to_owned();
        if k.is_empty() {
            return Err(Error::invalid_argument("kind", "must not be empty"));
        }
        let tgt = ts.unwrap_or(fs).clone();
        let op = if add { "add_link" } else { "remove_link" };
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                op,
                fs.as_str(),
                fsl.as_str(),
                tgt.as_str(),
                tsl.as_str(),
                &k,
            ])
        })?;
        Ok(self
            .update_doc_locked(fs, fsl, idem, false, true, |body, _, links| {
                if add {
                    links.push(LinkWriteInput {
                        link_type: SafeText::new(k)?,
                        to_source: tgt,
                        to_slug: tsl.clone(),
                        created_at_us: now_ts(),
                    });
                } else {
                    links.retain(|l| {
                        !(l.to_source == tgt && l.to_slug == *tsl && l.link_type.as_str() == k)
                    });
                    if matches!(k.as_str(), "wiki_link" | "mentions") {
                        let nb = unlink_wikilinks(body, fs, &tgt, tsl);
                        validate_unlinked_body(body, &nb, fs, fsl)?;
                        if k == "wiki_link"
                            && extract_wiki_links(&nb, fs, TimestampUs::new(1).expect("valid"))
                                .iter()
                                .any(|l| l.to_source == tgt && l.to_slug == *tsl)
                        {
                            return Err(Error::invalid_argument(
                                "link",
                                "wiki_link lives inside an immutable facts block; use forget or edit_page",
                            ));
                        }
                        *body = nb;
                    }
                }
                Ok(0)
            })?
            .0)
    }

    /// `resolve_alias`.
    pub fn resolve_alias(&self, raw_alias: &str) -> Res<ResolvedAlias> {
        let (st, sc) = (self.inner.st()?, self.scope());
        let _ = self.inner.check_healthy()?;
        if normalize_alias(raw_alias).is_empty() {
            return Err(Error::invalid_argument("alias", "must not be empty"));
        }
        let lk = st.resolve_alias(raw_alias, &sc)?;
        let metas = if lk.matches.is_empty() {
            HashMap::new()
        } else {
            self.inner.meta_map(lk.matches.iter().map(|(s, _)| *s))?
        };
        let mut matches = Vec::with_capacity(lk.matches.len());
        for (slot, raw) in lk.matches {
            let Some(meta) = metas.get(&slot) else {
                continue;
            };
            let v = match st.get_page_meta(meta.page_id, &sc) {
                Ok(v) => v,
                Err(StorageError::NotFound) => continue,
                Err(e) => return Err(e.into()),
            };
            matches.push(AliasMatch {
                page_id: v.page_id,
                source: v.source_id.as_str().into(),
                slug: v.slug.as_str().into(),
                title: v.title.as_str().into(),
                raw_alias: raw.as_str().into(),
            });
        }
        matches.sort_by_key(|a| (a.source.clone(), a.slug.clone()));
        let collision = matches.len() > 1;
        Ok(ResolvedAlias {
            raw_alias: raw_alias.into(),
            normalized_alias: lk.normalized,
            collision,
            matches,
        })
    }

    /// `remember`.
    pub fn remember(
        &self,
        (src, slug): (&Ns, &Sl),
        fact: &str,
        kind: &str,
        origin: &str,
        prov: &str,
        rid: Rid,
    ) -> Res<RememberReceipt> {
        let st = self.inner.st()?;
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let (fact, kind) = (sanitize_fact_cell(fact), kind.trim().to_lowercase());
        if fact.is_empty() {
            return Err(Error::invalid_argument("fact", "must not be empty"));
        }
        if !FACT_KINDS.contains(&kind.as_str()) {
            return Err(Error::invalid_argument(
                "kind",
                "must be event|preference|commitment|belief|fact",
            ));
        }
        let fp = normalize_claim_fingerprint(&fact);
        let fp_v2 = fact_fingerprint_v2_hex(&fact);
        let fp_v1 = fact_fingerprint_v1_hex(&fact);
        let fp_l16 = legacy_withdrawn_prefix_16(&fact);
        let fp_v2_16 = &fp_v2[..16];
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                "remember",
                src.as_str(),
                slug.as_str(),
                &fact,
                &kind,
                origin,
                prov,
            ])
        })?;
        let mk_rcpt = |request_id, page_id, already_present, epoch| RememberReceipt {
            request_id,
            page_id,
            entity_slug: slug.as_str().into(),
            claim_fingerprint: fp.clone(),
            kind: kind.clone(),
            already_present,
            epoch,
        };
        let (rcpt, committed_new) = {
            let _g = self.inner.lock();
            let sc = self.scope();
            if let Some((h, _)) =
                self.inner
                    .replay_put(&idem, src, slug, &sc, self.trust.is_remote(), None)?
            {
                return Ok(mk_rcpt(h.request_id, h.page_id, false, h.epoch));
            }
            let lk = if self.trust.is_remote() {
                sc.clone()
            } else {
                local_scope(true)
            };
            let cur = match self.inner.get_inner(&lk, src, slug) {
                Ok(d) => Some(d),
                Err(e) if e.code() == "not_found" => None,
                Err(e) => return Err(e),
            };
            if self.trust.is_remote() {
                match &cur {
                    Some(d) if !st.allows_fact_for_page(d.meta.page_id, &sc)? => {
                        return Err(Error::not_found(None));
                    }
                    None => {
                        let mut create_pol = PolicyKey::public_world(src.clone());
                        if let Some(rest) = slug.as_str().strip_prefix(MEMBER_PAGE_PREFIX) {
                            let seg = rest.split('/').next().unwrap_or(rest);
                            let mp = MemberId::new(seg).ok().and_then(|id| {
                                Principal::normalize(&format!("member:{}", id.as_str()))
                            });
                            if let Some(mp) = mp.filter(|p| is_sole_member_caller(&sc, p)) {
                                create_pol.page_readers = PageReaders::AllowList(vec![mp]);
                            } else {
                                return Err(Error::permission_denied(
                                    "remote callers can only create their own memory/members/<id> page",
                                ));
                            }
                        }
                        if !create_pol
                            .to_chunk_policy_meta(slug.clone(), false)
                            .allows_fact(&sc)
                        {
                            return Err(Error::not_found(None));
                        }
                    }
                    _ => {}
                }
            }
            // When cur.is_some() (caller already sees the page), check FACT_PURGES/FACT_WITHDRAWALS before any noop shortcut.
            // When cur.is_none(), delegate pure WriteBatch::validate_pure() -> hidden-slug check -> check_fact_blocked to put_locked (zero oracle!).
            if cur.is_some()
                && let Some(hit) = st.check_fact_blocked(src, slug, &fact)?
            {
                return Err(match hit.kind {
                    FactBlockKind::Purged => Error::fact_purged(None, &hit.fingerprint_prefix),
                    FactBlockKind::Withdrawn => {
                        Error::fact_withdrawn(None, &hit.fingerprint_prefix)
                    }
                });
            }
            let cur_live = cur.as_ref().is_some_and(|d| d.meta.deleted_at_us.is_none());
            let mut next_n = 1_u32;
            let mut kept_withdrawn = Vec::new();
            if let Some(d) = &cur {
                let mut active_match = false;
                for row in parse_facts_fence(&d.body, slug) {
                    if cur_live {
                        next_n = next_n.max(row.row_num.saturating_add(1));
                    }
                    let tag_hex = parse_withdrawn_tag(&row.claim);
                    let rfp = normalize_claim_fingerprint(&row.claim);
                    let is_withdrawn_row = !row.active && (row.forgotten || tag_hex.is_some());
                    let row_matches_withdrawn = is_withdrawn_row
                        && (tag_hex.as_deref().is_some_and(|h| {
                            h == fp_v2 || h == fp_v1 || h == fp_v2_16 || h == fp_l16
                        }) || (tag_hex.is_none() && rfp == fp));
                    if row_matches_withdrawn {
                        return Err(Error::fact_withdrawn(None, fp_v2_16));
                    }
                    if cur_live && row.active && rfp == fp {
                        active_match = true;
                    }
                    if !cur_live && is_withdrawn_row {
                        let is_purged = tag_hex.is_none()
                            && matches!(
                                st.check_fact_blocked(src, slug, &row.claim)?,
                                Some(hit) if hit.kind == FactBlockKind::Purged
                            );
                        if !is_purged {
                            let tag = if let Some(hex) = tag_hex {
                                format!("[withdrawn:{hex}]")
                            } else {
                                format!(
                                    "[withdrawn:{}]",
                                    &fact_fingerprint_v2_hex(&row.claim)[..16]
                                )
                            };
                            let idx = kept_withdrawn.len() + 1;
                            kept_withdrawn.push(format!(
                                "| {idx} | ~~{tag}~~ | fact | high | private | notable |  |  |  | forgotten: redacted |"
                            ));
                        }
                    }
                }
                if active_match {
                    return Ok(mk_rcpt(
                        idem.orig.unwrap_or_else(|| "noop".into()),
                        d.meta.page_id,
                        true,
                        self.inner.check_healthy()?.epoch,
                    ));
                }
                if !cur_live {
                    next_n = u32::try_from(kept_withdrawn.len())
                        .unwrap_or(u32::MAX)
                        .saturating_add(1);
                }
            }
            let row = format!(
                "| {next_n} | {fact} | {kind} | high | shared | notable |  |  | {} | origin={}; fp={fp} |",
                sanitize_fact_cell(prov),
                sanitize_fact_cell(origin)
            );
            let cur_was_none = cur.is_none();
            let mut rem_extra_ops = Vec::new();
            let mut put = if cur_live && let Some(d) = cur {
                let pol = self.inner.ro(|rx| BrainInner::policy_in_rx(rx, &d.meta))?;
                let (base_body, healed, healed_withdrawals) = self
                    .inner
                    .heal_preexisting_tombstoned_rows(src, slug, &d.body)?;
                if !healed_withdrawals.is_empty() {
                    rem_extra_ops.push(WriteOp::RecordFactWithdrawals(healed_withdrawals));
                }
                let mut raw_ls = st.links_from(d.meta.page_id, &local_scope(true))?;
                if healed {
                    filter_scrubbed_wiki_links(
                        &mut raw_ls,
                        src,
                        &d.body,
                        &base_body,
                        d.meta.effective_date_us,
                    );
                }
                let ls = raw_ls.into_iter().map(to_lin).collect();
                doc_to_put(
                    d.meta,
                    (!self.trust.is_remote()).then_some(pol),
                    append_fact(&base_body, &row),
                    d.aliases,
                    ls,
                )
            } else {
                let raw_seg = slug.as_str().rsplit('/').next().unwrap_or(slug.as_str());
                let t_raw = raw_seg.replace('-', " ");
                let t = if t_raw.trim().is_empty() {
                    raw_seg.to_owned()
                } else {
                    t_raw
                };
                let rows_block = if kept_withdrawn.is_empty() {
                    row
                } else {
                    format!("{}\n{row}", kept_withdrawn.join("\n"))
                };
                let mut p = PutPageRequest::new(
                    src.clone(),
                    slug.clone(),
                    t.clone(),
                    format!("# {t}\n\n## Facts\n\n{F_BEGIN}\n{F_HDR}\n{rows_block}\n{F_END}\n"),
                );
                p.page_type = "entity".into();
                p
            };
            if self.trust.is_remote() {
                put.member_owner_id = None;
            }
            let ck = self.trust.caller_key();
            let ctx = PutCtx {
                sc: &sc,
                rmt: self.trust.is_remote(),
                caller_key: &ck,
                replace_explicit_links: cur_live,
                fact_gate: true,
                preserve_existing_policy: cur_live,
                remember_claim: cur_was_none.then_some(fact.as_str()),
            };
            let r = self.inner.put_locked(&ctx, put, idem, rem_extra_ops)?;
            (
                mk_rcpt(r.request_id, r.page_id, false, r.epoch),
                !r.idempotent_replay,
            )
        };
        if committed_new {
            let _ = self.inner.post_write_compact()?;
        }
        Ok(rcpt)
    }

    /// `forget`.
    pub fn forget(
        &self,
        src: &Ns,
        slug: &Sl,
        claim: &str,
        reason: &str,
        rid: Rid,
    ) -> Res<ForgetReceipt> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let tgt = claim.trim();
        if tgt.is_empty() {
            return Err(Error::invalid_argument("claim", "must not be empty"));
        }
        let idem = self.idem_req(rid, || {
            sha_hex(&["forget", src.as_str(), slug.as_str(), tgt, reason])
        })?;
        match self.update_doc_locked_with(
            src,
            slug,
            idem,
            UpdateDocOpts {
                fact_gate: true,
                preserve_existing_policy: true,
                skip_if_zero: true,
                heal_preexisting_tombstones: true,
            },
            |body, _, _, extra_ops| {
                let (nb, n, struck) = strike_facts(body, tgt, reason)?;
                *body = nb;
                if let Some(claim_raw) = struck {
                    let why_txt = if reason.trim().is_empty() {
                        "user_requested".to_owned()
                    } else {
                        sanitize_fact_cell(reason)
                    };
                    let reason_safe = SafeText::new(why_txt)
                        .unwrap_or_else(|_| SafeText::new("user_requested").expect("valid"));
                    extra_ops.push(WriteOp::RecordFactWithdrawal(
                        FactWithdrawalInput::for_claim(
                            src.clone(),
                            Some(slug.clone()),
                            &claim_raw,
                            now_ts(),
                            reason_safe,
                        ),
                    ));
                }
                Ok(n)
            },
        )? {
            UpdateDocOutcome::Committed(r, withdrawn_count) => Ok(ForgetReceipt {
                request_id: r.request_id,
                entity_slug: slug.as_str().into(),
                withdrawn_count,
                epoch: r.epoch,
                erasure_note: ERASURE_NOTE.into(),
            }),
            UpdateDocOutcome::Noop { request_id, epoch } => Ok(ForgetReceipt {
                request_id,
                entity_slug: slug.as_str().into(),
                withdrawn_count: 0,
                epoch,
                erasure_note: ERASURE_NOTE.into(),
            }),
        }
    }

    /// `write_request`.
    pub fn write_request(&self, req_id: &str) -> Res<WriteRequestReceipt> {
        let _ = self.inner.check_healthy()?;
        let idem = self.idem_req(Some(RequestId::new(req_id)?), String::new)?;
        let rec = self
            .inner
            .st()?
            .get_idempotency_record(idem.scoped.as_ref().map_or(req_id, RequestId::as_str))?;
        let sha = (!self.trust.is_remote())
            .then(|| {
                rec.as_ref().map(|r| {
                    r.request_sha256
                        .iter()
                        .fold(String::with_capacity(64), |mut s, b| {
                            let _ = write!(s, "{b:02x}");
                            s
                        })
                })
            })
            .flatten();
        Ok(WriteRequestReceipt {
            request_id: req_id.into(),
            status: if rec.is_some() {
                "committed"
            } else {
                "not_found"
            }
            .into(),
            epoch: rec.as_ref().map(|r| r.committed_epoch),
            payload_sha256: sha,
            committed_at_us: rec.and_then(|r| TimestampUs::new(r.created_at_us.max(1)).ok()),
        })
    }

    /// `doctor`.
    pub fn doctor(&self) -> Res<BrainDoctorReport> {
        self.inner.doctor_inner(self.trust.is_remote())
    }
}

impl LocalHandle {
    /// `add_alias`.
    pub fn add_alias(&self, src: &Ns, slug: &Sl, alias: &str, rid: Rid) -> Res<PutPageReceipt> {
        let norm = normalize_alias(alias);
        if norm.is_empty() {
            return Err(Error::invalid_argument("alias", "must not be empty"));
        }
        let idem = self.idem_req(rid, || {
            sha_hex(&["add_alias", src.as_str(), slug.as_str(), &norm])
        })?;
        Ok(self
            .update_doc_locked(src, slug, idem, false, true, |_, aliases, _| {
                if !aliases.iter().any(|a| normalize_alias(a) == norm) {
                    aliases.push(alias.into());
                }
                Ok(0)
            })?
            .0)
    }
    /// Records a durable fact withdrawal fence and atomically scrubs matching active rows from live pages
    /// (subject None means source-wide wildcard, excluding `memory/members/` per GST-2346).
    pub fn record_fact_withdrawal(
        &self,
        src: &Ns,
        subject: Option<&Sl>,
        claim: &str,
        reason: &str,
        rid: Rid,
    ) -> Res<CommitReceipt> {
        self.record_fact_tombstone_and_scrub(src, subject, claim, Some(reason), false, rid)
    }
    /// Records a durable fact purge tombstone and atomically removes matching active rows from live pages
    /// (subject None means source-wide wildcard, excluding `memory/members/` per GST-2346).
    pub fn record_fact_purge(
        &self,
        src: &Ns,
        subject: Option<&Sl>,
        claim: &str,
        rid: Rid,
    ) -> Res<CommitReceipt> {
        self.record_fact_tombstone_and_scrub(src, subject, claim, None, true, rid)
    }
    fn record_fact_tombstone_and_scrub(
        &self,
        src: &Ns,
        subject: Option<&Sl>,
        claim: &str,
        reason: Option<&str>,
        purge: bool,
        rid: Rid,
    ) -> Res<CommitReceipt> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let cleaned = sanitize_fact_cell(claim);
        if cleaned.is_empty() {
            return Err(Error::invalid_argument("claim", "must not be empty"));
        }
        let why_txt = match reason {
            Some(r) if !r.trim().is_empty() => sanitize_fact_cell(r),
            _ => "user_requested".to_owned(),
        };
        let reason_safe = SafeText::new(why_txt.clone())?;
        let target_v2 = fact_fingerprint_v2_hex(&cleaned);
        let target_v1 = fact_fingerprint_v1_hex(&cleaned);
        let req_id = match rid {
            Some(r) => r,
            None => self.inner.req_id(if purge { "prg" } else { "wdr" })?,
        };
        let (rec, scrubbed_any) = {
            let _g = self.inner.lock();
            if self.inner.watermarks_stale.load(Ordering::Acquire) {
                self.inner.refresh_watermarks()?;
            }
            let st = self.inner.st()?;
            let ts = now_ts();
            // Commit [tombstone_op] alone under caller req_id as the durable ACID idempotency anchor
            // (its SHA-256 excludes wall-clock ts, so replays survive sidecar loss and interrupted scrubs).
            let tombstone_op = if purge {
                WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                    src.clone(),
                    subject.cloned(),
                    &cleaned,
                    ts,
                ))
            } else {
                WriteOp::RecordFactWithdrawal(FactWithdrawalInput::for_claim(
                    src.clone(),
                    subject.cloned(),
                    &cleaned,
                    ts,
                    reason_safe,
                ))
            };
            let rec = self.inner.with_idx(|idx| {
                idx.commit_persisted(&WriteBatch {
                    request_id: req_id.clone(),
                    ops: vec![tombstone_op],
                })
            })?;
            // Always scan and scrub any remaining matching live pages (idempotent; resumes interrupted scrubs).
            let scrubbed_upserts: Vec<WriteOp> = self.inner.ro(|rx| {
                let bodies_tbl = rx.open_table(PAGE_BODIES)?;
                let mut candidates: Vec<PageMetaRow> = Vec::new();
                if let Some(slug) = subject {
                    match st.get_page_meta_by_slug(src, slug, &local_scope(true)) {
                        Ok(m) if m.deleted_at_us.is_none() => candidates.push(m),
                        Ok(_) | Err(StorageError::NotFound) => {}
                        Err(e) => return Err(e.into()),
                    }
                } else {
                    let meta_tbl = rx.open_table(PAGE_META)?;
                    for item in meta_tbl.iter()? {
                        let (_, v) = item?;
                        let meta = PageMetaRow::decode(v.value())?;
                        if meta.deleted_at_us.is_none()
                            && meta.source_id == *src
                            && !meta.slug.as_str().starts_with(MEMBER_PAGE_PREFIX)
                        {
                            candidates.push(meta);
                        }
                    }
                }
                let mut out = Vec::new();
                for meta in candidates {
                    let Some(bg) = bodies_tbl.get(meta.dense_slot)? else {
                        continue;
                    };
                    let (body, _, _) = decode_full_body(bg.value())?;
                    if !body.contains("gbrain:facts:begin") {
                        continue;
                    }
                    let (new_body, changed) = scrub_facts_for_ledger_tombstone(
                        &body, &target_v2, &target_v1, purge, &why_txt,
                    );
                    if changed == 0 {
                        continue;
                    }
                    let policy = BrainInner::policy_in_rx(rx, &meta)?;
                    let aliases: Vec<SafeText> =
                        BrainInner::aliases_for_slot_in_rx(rx, meta.dense_slot)?
                            .into_iter()
                            .filter_map(|a| SafeText::new(a).ok())
                            .collect();
                    let old_body_wikis: HashSet<LKey> = parse_document(
                        "document.md",
                        &body,
                        &meta.source_id,
                        &policy,
                        DEFAULT_TARGET_CHUNK_WORDS,
                        ts,
                    )
                    .map(|op| op.links.iter().map(lk_in).collect())
                    .unwrap_or_default();
                    let p = parse_document(
                        "document.md",
                        &new_body,
                        &meta.source_id,
                        &policy,
                        DEFAULT_TARGET_CHUNK_WORDS,
                        ts,
                    )?;
                    let (mut links, mut seen_l) = (p.links, HashSet::new());
                    for ex in BrainInner::links_for_slot_in_rx(rx, meta.dense_slot)? {
                        if ex.link_type.as_str() != "wiki_link"
                            || !old_body_wikis.contains(&lk_row(&ex))
                        {
                            links.push(to_lin(ex));
                        }
                    }
                    links.retain(|l| seen_l.insert(lk_in(l)));
                    let chunks = p
                        .chunks
                        .into_iter()
                        .map(|(section_id, byte_start, byte_end, doc_len)| {
                            Ok(ChunkWriteInput {
                                chunk_id: ChunkId::new(
                                    self.inner.next_c.fetch_add(1, Ordering::AcqRel),
                                )?,
                                section_id,
                                byte_start,
                                byte_end,
                                doc_len,
                            })
                        })
                        .collect::<Res<Vec<_>>>()?;
                    out.push(WriteOp::UpsertPage(Box::new(PageWriteInput {
                        page_id: meta.page_id,
                        source_id: meta.source_id,
                        slug: meta.slug,
                        title: meta.title,
                        member_owner_id: meta.member_owner_id,
                        page_type: meta.page_type,
                        policy,
                        effective_date_us: ts,
                        body: new_body,
                        sections: p.sections,
                        chunks,
                        links,
                        aliases,
                    })));
                }
                Ok(out)
            })?;
            let did_scrub = !scrubbed_upserts.is_empty();
            if did_scrub {
                // Pack batches in O(N) using validated_op_budget with full 128-byte request_id headroom
                // so link/alias/meta-heavy pages never trip MAX_BATCH_BYTES or recompress quadratically.
                let max_payload_bytes = MAX_BATCH_BYTES.saturating_sub(128);
                let mut cur_ops: Vec<WriteOp> = Vec::new();
                let mut cur_bytes: usize = 0;
                for op in scrubbed_upserts {
                    let op_bytes = WriteBatch::validated_op_budget(&op)?;
                    if !cur_ops.is_empty()
                        && (cur_ops.len() >= MAX_BATCH_OPS
                            || cur_bytes.saturating_add(op_bytes) > max_payload_bytes)
                    {
                        let fid = self.inner.req_id("wsc")?;
                        self.inner.with_idx(|idx| {
                            idx.commit_persisted(&WriteBatch {
                                request_id: fid,
                                ops: std::mem::take(&mut cur_ops),
                            })
                        })?;
                        cur_bytes = 0;
                    }
                    cur_bytes = cur_bytes.saturating_add(op_bytes);
                    cur_ops.push(op);
                }
                if !cur_ops.is_empty() {
                    let fid = self.inner.req_id("wsc")?;
                    self.inner.with_idx(|idx| {
                        idx.commit_persisted(&WriteBatch {
                            request_id: fid,
                            ops: cur_ops,
                        })
                    })?;
                }
            }
            (rec, did_scrub)
        };
        if !rec.replayed || scrubbed_any {
            let _ = self.inner.post_write_compact()?;
        }
        Ok(rec)
    }
    /// Commits a raw storage `WriteBatch` and runs post-write compaction outside the writer lock.
    pub fn commit_batch(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        let _ = self.inner.check_healthy()?;
        self.inner.require_writable()?;
        let rec = {
            let _g = self.inner.lock();
            let rec = self.inner.with_idx(|idx| idx.commit_persisted(batch))?;
            let (mut max_p, mut max_c) = (0_u64, 0_u64);
            for op in &batch.ops {
                if let WriteOp::UpsertPage(u) = op {
                    max_p = max_p.max(u.page_id.get().saturating_add(1));
                    for ch in &u.chunks {
                        max_c = max_c.max(ch.chunk_id.get().saturating_add(1));
                    }
                }
            }
            if max_p > 0 {
                self.inner.next_p.fetch_max(max_p, Ordering::AcqRel);
            }
            if max_c > 0 {
                self.inner.next_c.fetch_max(max_c, Ordering::AcqRel);
            }
            rec
        };
        if !rec.replayed {
            let _ = self.inner.post_write_compact()?;
        }
        Ok(rec)
    }
    /// Reads the persisted `PolicyKey` of a page (local-only).
    pub fn page_policy(&self, src: &Ns, slug: &Sl) -> Res<PolicyKey> {
        let _ = self.inner.check_healthy()?;
        let meta = self
            .inner
            .st()?
            .get_page_meta_by_slug(src, slug, &local_scope(true))?;
        self.inner.ro(|rx| BrainInner::policy_in_rx(rx, &meta))
    }
    /// `export_dir`.
    pub fn export_dir(&self, dest: &Path, src: Option<&Ns>) -> Res<ExportReport> {
        let _ = self.inner.check_healthy()?;
        if dest.exists() {
            if !dest.is_dir() {
                return Err(Error::invalid_argument(
                    "dir",
                    "export destination exists and is not a directory",
                ));
            }
            if fs::read_dir(dest)?.next().is_some() {
                return Err(Error::invalid_argument(
                    "dir",
                    "export destination directory must be empty",
                ));
            }
        }
        // Capture PAGE_META, POLICY_SETS, PAGE_ALIASES, and PAGE_BODIES in one atomic redb ReadTransaction.
        let snapshot = self.inner.ro(|rx| {
            let pm = rx.open_table(PAGE_META)?;
            let pb = rx.open_table(PAGE_BODIES)?;
            let mut items = Vec::new();
            for entry in pm.iter()? {
                let (slot_g, val_g) = entry?;
                let slot = slot_g.value();
                let row = PageMetaRow::decode(val_g.value())?;
                if row.deleted_at_us.is_some() {
                    continue;
                }
                if let Some(s) = src
                    && &row.source_id != s
                {
                    continue;
                }
                let pol = BrainInner::policy_in_rx(rx, &row)?;
                let aliases = BrainInner::aliases_for_slot_in_rx(rx, slot)?;
                let mut links = BrainInner::links_for_slot_in_rx(rx, slot)?;
                let blob = pb
                    .get(slot)?
                    .ok_or_else(|| Error::corrupt(format!("missing body blob for slot {slot}")))?;
                let (mut body, _, _) = decode_full_body(blob.value())?;
                if has_any_fact_tombstones(rx)? && body.contains('|') {
                    let (scrubbed, did) =
                        scrub_blocked_fact_lines(rx, &row.source_id, &row.slug, &body)?;
                    if did {
                        filter_scrubbed_wiki_links(
                            &mut links,
                            &row.source_id,
                            &body,
                            &scrubbed,
                            row.effective_date_us,
                        );
                        body = scrubbed;
                    }
                }
                items.push((row, pol, aliases, links, body));
            }
            items.sort_by(|a, b| {
                a.0.source_id
                    .as_str()
                    .cmp(b.0.source_id.as_str())
                    .then_with(|| a.0.slug.as_str().cmp(b.0.slug.as_str()))
            });
            Ok(items)
        })?;
        let _ = self.inner.check_healthy()?;
        // Read-only preflight: validate all rows and render before creating directories or writing any file.
        let mut seen_files: HashSet<String> = HashSet::with_capacity(snapshot.len());
        let mut seen_dirs: HashSet<String> = HashSet::new();
        let mut planned: Vec<(PathBuf, String)> = Vec::with_capacity(snapshot.len());
        for (row, pol, aliases, links, body) in snapshot {
            if !pol.folder_rule_ids.is_empty()
                || pol.derived_from_other_member_memory
                || !pol.is_safe_chunk
                || !pol.derived_origin_labelled_for.is_empty()
                || matches!(&pol.page_readers, PageReaders::AllowList(l) if l.len() > 256)
            {
                return Err(Error::capability_unsupported(
                    "folder_acl_export",
                    "non-frontmatter ACL rules cannot be exported losslessly to Markdown",
                ));
            }
            if let Some(owner) = &row.member_owner_id {
                let derived = derive_member_id(&row.slug);
                if derived.as_ref() != Some(owner) {
                    return Err(Error::capability_unsupported(
                        "member_owner_acl_export",
                        "member_owner_id on non-memory/members/<id> slug cannot be exported losslessly to Markdown",
                    ));
                }
            }
            if row.slug.as_str().split('/').any(|s| s.starts_with('.')) {
                return Err(Error::capability_unsupported(
                    "folder_acl_export",
                    "dot-prefixed slug segments cannot be exported losslessly to Markdown",
                ));
            }
            let mut rel = PathBuf::from(row.source_id.as_str());
            for comp in Path::new(row.slug.as_str()).components() {
                let Component::Normal(seg) = comp else {
                    return Err(Error::invalid_argument("slug", "unsafe path"));
                };
                rel.push(seg);
            }
            rel.as_mut_os_string().push(".md");
            let rel_fold = fold_nfc_path(&rel);
            if seen_dirs.contains(&rel_fold) || !seen_files.insert(rel_fold) {
                return Err(Error::invalid_argument(
                    "slug",
                    format!("export collision '{}'", rel.display()),
                ));
            }
            let mut anc = rel.parent();
            while let Some(dir) = anc {
                if dir.as_os_str().is_empty() {
                    break;
                }
                let df = fold_nfc_path(dir);
                if seen_files.contains(&df) {
                    return Err(Error::invalid_argument(
                        "slug",
                        format!("export collision '{}'", rel.display()),
                    ));
                }
                seen_dirs.insert(df);
                anc = dir.parent();
            }
            let md = render_md(&row, &body, &aliases, &pol, &links)?;
            let rt = parse_document(
                "document.md",
                &md,
                &row.source_id,
                &PolicyKey::public_world(row.source_id.clone()),
                DEFAULT_TARGET_CHUNK_WORDS,
                row.effective_date_us,
            )?;
            let mut rt_pol = rt.policy;
            rt_pol.page_readers = clamp_member_page_readers(&row.slug, &rt_pol.page_readers);
            if rt_pol.canonicalized() != pol.canonicalized() {
                return Err(Error::capability_unsupported(
                    "folder_acl_export",
                    "page ACL or frontmatter cannot round-trip losslessly through Markdown export",
                ));
            }
            planned.push((rel, md));
        }
        create_dir_all_0700(dest)?;
        let (mut pages, mut bytes) = (0_u64, 0_u64);
        for (rel, md) in planned {
            let full = dest.join(rel);
            if let Some(p) = full.parent() {
                create_dir_all_0700(p)?;
            }
            if fs::symlink_metadata(&full).is_ok() {
                return Err(Error::invalid_argument(
                    "slug",
                    format!("export collision '{}'", full.display()),
                ));
            }
            write_0600(&full, md.as_bytes(), true, self.inner.opts.durability)?;
            pages += 1;
            bytes += md.len() as u64;
        }
        Ok(ExportReport {
            pages_exported: pages,
            bytes_written: bytes,
        })
    }
}

fn sanitize_fact_cell(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| match c {
            '\r' | '\n' | '\t' => ' ',
            '|' => '/',
            x => x,
        })
        .collect::<String>()
        .replace("~~", "--")
        .replace("<!--", "[--")
        .replace("-->", "--]")
        .trim()
        .to_owned()
}
fn step_fence(tr: &str, f: &mut Option<u8>) -> bool {
    let Some(m) = tr
        .starts_with("```")
        .then_some(b'`')
        .or_else(|| tr.starts_with("~~~").then_some(b'~'))
    else {
        return false;
    };
    if *f == Some(m) {
        *f = None;
    } else if f.is_none() {
        *f = Some(m);
    }
    true
}
fn parse_line_frag(spec: &str) -> Res<(&str, Option<(usize, usize)>)> {
    let Some((slug, frag)) = spec.split_once('#') else {
        return Ok((spec, None));
    };
    let r = frag
        .strip_prefix("line=")
        .ok_or_else(|| Error::invalid_argument("slug", "expected #line=N or #line=A-B"))?;
    let (a, b) = r.split_once('-').unwrap_or((r, r));
    let pn = |s: &str| {
        s.parse::<usize>()
            .map_err(|_| Error::invalid_argument("line_range", "invalid line number"))
    };
    Ok((slug, Some((pn(a)?, pn(b)?))))
}
fn glob_match(p: &[char], text: &str) -> bool {
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti, mut star, mut m) = (0_usize, 0, None::<usize>, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            (pi, ti) = (pi + 1, ti + 1);
        } else if pi < p.len() && p[pi] == '*' {
            (star, m, pi) = (Some(pi), ti, pi + 1);
        } else if let Some(s) = star {
            (pi, m, ti) = (s + 1, m + 1, m + 1);
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}
fn append_fact(body: &str, row: &str) -> String {
    let eol = if body.contains("\r\n") { "\r\n" } else { "\n" };
    let (mut f, mut in_f, mut out, mut ins) = (
        None,
        false,
        String::with_capacity(body.len() + row.len() + 64),
        false,
    );
    for line in body.split_inclusive('\n') {
        let tr = line.trim();
        if !step_fence(tr, &mut f) && f.is_none() {
            if tr.ends_with("gbrain:facts:begin -->") {
                in_f = true;
            } else if in_f && tr.ends_with("gbrain:facts:end -->") && !ins {
                out.push_str(row);
                out.push_str(eol);
                (ins, in_f) = (true, false);
            }
        }
        out.push_str(line);
    }
    if ins {
        if !out.ends_with('\n') {
            out.push_str(eol);
        }
        out
    } else {
        format!(
            "{}{eol}{eol}## Facts{eol}{eol}{F_BEGIN}{eol}{F_HDR}{eol}{row}{eol}{F_END}{eol}",
            body.trim_end()
        )
    }
}
fn claim_tokens(s: &str) -> Vec<&str> {
    const EDGE_PUNCT: &[char] = &[
        '.', ',', ';', ':', '!', '?', '(', ')', '[', ']', '{', '}', '"', '\'',
    ];
    s.split_whitespace()
        .map(|tok| {
            let trimmed = tok.trim_matches(EDGE_PUNCT);
            if trimmed.is_empty() { tok } else { trimmed }
        })
        .collect()
}
fn contains_claim_tokens(haystack: &str, needle: &str) -> bool {
    let h = claim_tokens(haystack);
    let n = claim_tokens(needle);
    !n.is_empty() && h.len() >= n.len() && h.windows(n.len()).any(|w| w == n.as_slice())
}
fn withdrawn_input_from_struck_row(
    src: &Ns,
    slug: &Sl,
    raw_claim: &str,
    ts: TimestampUs,
) -> Option<FactWithdrawalInput> {
    let reason = SafeText::new("backfill").ok()?;
    if let Some(hex) = parse_withdrawn_tag(raw_claim) {
        if hex.len() == 64 {
            return Some(FactWithdrawalInput {
                source_id: src.clone(),
                subject: Some(slug.clone()),
                fp_v2: Some(hex),
                fp_v1: None,
                legacy_prefix_16: None,
                withdrawn_at_us: ts,
                reason,
            });
        }
        return Some(FactWithdrawalInput::for_legacy_prefix(
            src.clone(),
            Some(slug.clone()),
            &hex,
            ts,
            reason,
        ));
    }
    let cleaned = sanitize_fact_cell(raw_claim);
    if cleaned.is_empty() {
        return None;
    }
    Some(FactWithdrawalInput::for_claim(
        src.clone(),
        Some(slug.clone()),
        &cleaned,
        ts,
        reason,
    ))
}

fn backfill_legacy_withdrawals_once(ro_db: &ReadOnlyDatabase, st: &Storage) -> Res<()> {
    let rx = ro_db.begin_read()?;
    let meta_tbl = rx.open_table(PAGE_META)?;
    let bodies_tbl = rx.open_table(PAGE_BODIES)?;
    let ts = now_ts();
    let mut rows = Vec::new();
    for item in meta_tbl.iter()? {
        let (slot_g, v) = item?;
        let meta = PageMetaRow::decode(v.value())?;
        if slot_g.value() != meta.dense_slot {
            return Err(StorageError::corrupt(format!(
                "PAGE_META slot mismatch: key={} row={}",
                slot_g.value(),
                meta.dense_slot
            ))
            .into());
        }
        let bg = bodies_tbl.get(meta.dense_slot)?.ok_or_else(|| {
            StorageError::corrupt(format!("missing PAGE_BODIES for slot {}", meta.dense_slot))
        })?;
        let (body, _, _) = decode_full_body(bg.value())?;
        for frow in parse_facts_fence(&body, &meta.slug) {
            if !frow.active
                && (frow.forgotten || parse_withdrawn_tag(&frow.claim).is_some())
                && let Some(w) =
                    withdrawn_input_from_struck_row(&meta.source_id, &meta.slug, &frow.claim, ts)
            {
                rows.push(w);
            }
        }
    }
    drop((bodies_tbl, meta_tbl, rx));
    let _ = st.record_withdrawals_backfill(&rows)?;
    Ok(())
}

fn filter_scrubbed_wiki_links(
    links: &mut Vec<LinkRow>,
    src: &Ns,
    raw_body: &str,
    scrubbed_body: &str,
    ts: TimestampUs,
) {
    let old_w: HashSet<(String, String)> = extract_wiki_links(raw_body, src, ts)
        .into_iter()
        .map(|l| {
            (
                l.to_source.as_str().to_owned(),
                l.to_slug.as_str().to_owned(),
            )
        })
        .collect();
    if old_w.is_empty() {
        return;
    }
    let new_w: HashSet<(String, String)> = extract_wiki_links(scrubbed_body, src, ts)
        .into_iter()
        .map(|l| {
            (
                l.to_source.as_str().to_owned(),
                l.to_slug.as_str().to_owned(),
            )
        })
        .collect();
    links.retain(|l| {
        if l.link_type.as_str() != "wiki_link" {
            return true;
        }
        let key = (
            l.to_source.as_str().to_owned(),
            l.to_slug.as_str().to_owned(),
        );
        !old_w.contains(&key) || new_w.contains(&key)
    });
}

fn split_struck_claim(cell: &str) -> Option<&str> {
    cell.strip_prefix("~~").and_then(|s| s.strip_suffix("~~"))
}

fn scrub_facts_for_ledger_tombstone(
    body: &str,
    target_v2: &str,
    target_v1: &str,
    purge: bool,
    why: &str,
) -> (String, usize) {
    let mut f = None;
    let mut in_f = false;
    let mut changed = 0_usize;
    let mut out = String::with_capacity(body.len());
    for line in body.split_inclusive('\n') {
        let tr = line.trim();
        if !step_fence(tr, &mut f) && f.is_none() {
            if tr.ends_with("gbrain:facts:begin -->") {
                in_f = true;
            } else if tr.ends_with("gbrain:facts:end -->") {
                in_f = false;
            } else if in_f
                && let Some(inner) = tr.strip_prefix('|').and_then(|s| s.strip_suffix('|'))
            {
                let mut c: Vec<String> = inner.split('|').map(|s| s.trim().into()).collect();
                if c.len() >= 10 && c[0].parse::<u32>().is_ok() {
                    let candidate = match split_struck_claim(&c[1]) {
                        None => Some(c[1].as_str()),
                        Some(plain) if parse_withdrawn_tag(plain).is_none() => Some(plain),
                        Some(_) => None,
                    };
                    if let Some(claim_text) = candidate {
                        let row_v2 = fact_fingerprint_v2_hex(claim_text);
                        let row_v1 = fact_fingerprint_v1_hex(claim_text);
                        if row_v2 == target_v2 || row_v1 == target_v1 {
                            changed += 1;
                            if purge {
                                continue;
                            }
                            let eol = if line.ends_with("\r\n") {
                                "\r\n"
                            } else if line.ends_with('\n') {
                                "\n"
                            } else {
                                ""
                            };
                            c[1] = format!("~~[withdrawn:{}]~~", &row_v2[..16]);
                            c[9] = format!("forgotten: {why}");
                            let _ = write!(out, "| {} |{eol}", c.join(" | "));
                            continue;
                        }
                    }
                }
            }
        }
        out.push_str(line);
    }
    (out, changed)
}

fn strike_facts(body: &str, target: &str, reason: &str) -> Res<(String, u32, Option<String>)> {
    let target = sanitize_fact_cell(target);
    let target = target.as_str();
    let tfp = normalize_claim_fingerprint(target);
    let why = if reason.trim().is_empty() {
        "user_requested".into()
    } else {
        sanitize_fact_cell(reason)
    };
    let lines: Vec<&str> = body.split_inclusive('\n').collect();
    let (mut f, mut in_f) = (None, false);
    let mut exact_hits: Vec<(usize, Vec<String>)> = Vec::new();
    let mut sub_hits: Vec<(usize, Vec<String>)> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let tr = line.trim();
        if !step_fence(tr, &mut f) && f.is_none() {
            if tr.ends_with("gbrain:facts:begin -->") {
                in_f = true;
            } else if tr.ends_with("gbrain:facts:end -->") {
                in_f = false;
            } else if in_f
                && let Some(inner) = tr.strip_prefix('|').and_then(|s| s.strip_suffix('|'))
            {
                let c: Vec<String> = inner.split('|').map(|s| s.trim().into()).collect();
                if c.len() >= 10
                    && c[0].parse::<u32>().is_ok()
                    && split_struck_claim(&c[1]).is_none()
                {
                    let cfp = normalize_claim_fingerprint(&c[1]);
                    if c[1].trim() == target.trim() || (!tfp.is_empty() && cfp == tfp) {
                        exact_hits.push((idx, c));
                    } else if !tfp.is_empty() && contains_claim_tokens(&cfp, &tfp) {
                        sub_hits.push((idx, c));
                    }
                }
            }
        }
    }
    let chosen = if exact_hits.is_empty() {
        sub_hits
    } else {
        exact_hits
    };
    if chosen.is_empty() {
        return Ok((body.to_owned(), 0, None));
    }
    if chosen.len() > 1 {
        return Err(Error::invalid_argument(
            "claim",
            format!(
                "claim matches multiple ({}) active facts; pass a more specific claim",
                chosen.len()
            ),
        ));
    }
    let (hit_idx, mut c) = chosen.into_iter().next().expect("checked len == 1");
    let raw_struck_claim = c[1].clone();
    let h = fact_fingerprint_v2_hex(&raw_struck_claim);
    (c[1], c[9]) = (
        format!("~~[withdrawn:{}]~~", &h[..16]),
        format!("forgotten: {why}"),
    );
    let mut out = String::with_capacity(body.len() + 64);
    for (idx, line) in lines.into_iter().enumerate() {
        if idx == hit_idx {
            let eol = if line.ends_with("\r\n") {
                "\r\n"
            } else if line.ends_with('\n') {
                "\n"
            } else {
                ""
            };
            let _ = write!(out, "| {} |{eol}", c.join(" | "));
        } else {
            out.push_str(line);
        }
    }
    Ok((out, 1, Some(raw_struck_claim)))
}
fn strip_multi_open_brackets(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut run = 0_usize;
    for ch in s.chars() {
        if ch == '[' {
            run += 1;
        } else {
            if run == 1 {
                out.push('[');
            }
            run = 0;
            out.push(ch);
        }
    }
    if run == 1 {
        out.push('[');
    }
    out
}
fn is_facts_delim_line(line: &str) -> bool {
    let t = line.trim();
    t.ends_with("gbrain:facts:begin -->") || t.ends_with("gbrain:facts:end -->")
}
fn validate_unlinked_body(old_body: &str, new_body: &str, fs: &Ns, fsl: &Sl) -> Res<()> {
    let (old_fm, _) = split_frontmatter(old_body);
    let (new_fm, _) = split_frontmatter(new_body);
    if old_fm != new_fm {
        return Err(Error::permission_denied(
            "remove_link cannot create or modify YAML frontmatter",
        ));
    }
    let pub_pol = PolicyKey::public_world(fs.clone());
    let ts = TimestampUs::new(1).expect("valid");
    let old_doc = parse_document(
        "document.md",
        old_body,
        fs,
        &pub_pol,
        DEFAULT_TARGET_CHUNK_WORDS,
        ts,
    )?;
    let new_doc = parse_document(
        "document.md",
        new_body,
        fs,
        &pub_pol,
        DEFAULT_TARGET_CHUNK_WORDS,
        ts,
    )?;
    if old_doc.policy.canonicalized() != new_doc.policy.canonicalized() {
        return Err(Error::permission_denied(
            "remove_link cannot alter frontmatter ACL policy",
        ));
    }
    let mut fence = None::<u8>;
    for (old_l, new_l) in old_body
        .split_inclusive('\n')
        .zip(new_body.split_inclusive('\n'))
    {
        if step_fence(old_l.trim_start(), &mut fence) || fence.is_some() {
            continue;
        }
        let mut f_new = None;
        if step_fence(new_l.trim_start(), &mut f_new) {
            return Err(Error::invalid_argument(
                "link",
                "remove_link label cannot synthesize a code fence",
            ));
        }
        if is_facts_delim_line(old_l) != is_facts_delim_line(new_l) {
            return Err(Error::invalid_argument(
                "link",
                "remove_link label cannot synthesize or remove a facts fence delimiter",
            ));
        }
    }
    let old_rows = parse_facts_fence(old_body, fsl);
    let new_rows = parse_facts_fence(new_body, fsl);
    let facts_unchanged = old_rows.len() == new_rows.len()
        && old_rows.iter().zip(&new_rows).all(|(o, n)| {
            o.row_num == n.row_num
                && o.claim == n.claim
                && o.active == n.active
                && o.forgotten == n.forgotten
                && o.superseded_by == n.superseded_by
                && o.kind == n.kind
                && o.confidence == n.confidence
                && o.visibility == n.visibility
                && o.notability == n.notability
                && o.valid_from == n.valid_from
                && o.valid_until == n.valid_until
                && o.source == n.source
                && o.context == n.context
        });
    if !facts_unchanged {
        return Err(Error::invalid_argument(
            "link",
            "remove_link cannot synthesize or alter facts table rows",
        ));
    }
    Ok(())
}
fn unlink_prose_segment(seg: &str, fsrc: &Ns, tsrc: &Ns, tslug: &Sl, out: &mut String) {
    let mut rest = seg;
    while let Some(s) = rest.find("[[") {
        out.push_str(&rest[..s]);
        let after = &rest[s + 2..];
        let Some(e) = after.find("]]") else {
            out.push_str("[[");
            rest = after;
            break;
        };
        let inner = &after[..e];
        let tail = &after[e + 2..];
        let (_, label) = inner.split_once('|').unwrap_or((inner, inner));
        let links = extract_wiki_links(
            &format!("[[{inner}]]"),
            fsrc,
            TimestampUs::new(1).expect("valid"),
        );
        let matches_target = links
            .iter()
            .any(|l| l.to_source == *tsrc && l.to_slug == *tslug);
        if matches_target {
            let mut clean = strip_multi_open_brackets(label.trim());
            if out.ends_with('[') {
                while clean.starts_with('[') {
                    clean.remove(0);
                }
            }
            if tail.starts_with('[') {
                while clean.ends_with('[') {
                    clean.pop();
                }
            }
            if clean.is_empty() && out.ends_with('[') && tail.starts_with('[') {
                out.push(' ');
            } else {
                out.push_str(&clean);
            }
        } else {
            let _ = write!(out, "[[{inner}]]");
        }
        rest = tail;
    }
    out.push_str(rest);
}
fn unlink_wikilinks(body: &str, fsrc: &Ns, tsrc: &Ns, tslug: &Sl) -> String {
    let (mut out, mut fence, mut in_facts) = (String::with_capacity(body.len()), None::<u8>, false);
    for line in body.split_inclusive('\n') {
        if step_fence(line.trim_start(), &mut fence) || fence.is_some() {
            out.push_str(line);
            continue;
        }
        let tr = line.trim();
        if tr.ends_with("gbrain:facts:begin -->") {
            in_facts = true;
            out.push_str(line);
            continue;
        }
        if tr.ends_with("gbrain:facts:end -->") {
            in_facts = false;
            out.push_str(line);
            continue;
        }
        if in_facts {
            out.push_str(line);
            continue;
        }
        let mut first = true;
        for (i, seg) in line.split('`').enumerate() {
            if !first {
                out.push('`');
            }
            first = false;
            if i % 2 == 0 {
                unlink_prose_segment(seg, fsrc, tsrc, tslug, &mut out);
            } else {
                out.push_str(seg);
            }
        }
    }
    out
}
fn has_unrepresentable_yaml_char(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c,
            '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f' | '\u{0085}' | '\u{2028}' | '\u{2029}'
        )
    })
}
fn has_bad_raw_yaml_line_char(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c,
            '\0'..='\x08' | '\x0a'..='\x1f' | '\u{0085}' | '\u{2028}' | '\u{2029}'
        )
    })
}
fn apply_derived_page_type_policy(ptype: &str, pol: &mut PolicyKey) {
    let t_low = ptype.trim().to_ascii_lowercase();
    if matches!(t_low.as_str(), "atom" | "question" | "concept" | "event") {
        pol.is_derived = true;
        pol.derived_origin_restricted = true;
        pol.is_private = true;
        if t_low == "question" {
            pol.owner_only = true;
        }
    }
}
fn ystr(s: &str) -> Res<String> {
    if has_unrepresentable_yaml_char(s) {
        return Err(Error::capability_unsupported(
            "folder_acl_export",
            "page metadata contains control or Unicode line-separator characters that cannot be exported losslessly to YAML frontmatter",
        ));
    }
    serde_json::to_string(s).map_err(|e| Error::io("yaml quote", e.to_string()))
}
fn fold_nfc_path(p: &Path) -> String {
    p.to_string_lossy()
        .nfc()
        .flat_map(char::to_lowercase)
        .collect()
}
fn create_dir_all_0700(dir: &Path) -> Res<()> {
    let mut missing = Vec::new();
    let mut cur = dir;
    while !cur.exists() {
        missing.push(cur.to_path_buf());
        match cur.parent() {
            Some(p) if !p.as_os_str().is_empty() => cur = p,
            _ => break,
        }
    }
    for p in missing.into_iter().rev() {
        match fs::create_dir(&p) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt as _;
                    fs::set_permissions(&p, fs::Permissions::from_mode(0o700))?;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
const MANAGED_FM_KEYS: &[&str] = &[
    "slug",
    "source",
    "type",
    "title",
    "aliases",
    "effective_date_us",
    "gbrain_links",
    "private",
    "owner_only",
    "visibility",
    "access",
    "confidentiality",
    "privacy",
    "derived_from",
    "pinned_question",
    "readable_by",
    "readable-by",
    "readableby",
    "readable by",
    "readers",
    "<<",
];
fn strip_one_eol(line: &str) -> &str {
    let s = line.strip_suffix('\n').unwrap_or(line);
    s.strip_suffix('\r').unwrap_or(s)
}
fn trim_ascii_ws(s: &str) -> &str {
    s.trim_matches(|c| matches!(c, ' ' | '\t'))
}
/// Splits optional leading YAML frontmatter from Markdown body using the same opener/closer
/// grammar as `gbrain-next-index` (UTF-8 BOM, leading blanks, `%YAML`/`%TAG` directives,
/// `---`/`---yaml`/`---yml` opener, and `---`/`...` closer).
pub fn split_frontmatter(body: &str) -> (Option<&str>, &str) {
    let clean = body.strip_prefix('\u{feff}').unwrap_or(body);
    let mut it = clean.split_inclusive('\n');
    let (mut off, mut saw_directive, mut saw_bad_leading) = (0_usize, false, false);
    let first = loop {
        let Some(line) = it.next() else {
            return (None, clean);
        };
        off += line.len();
        let raw_line = strip_one_eol(line);
        let u_tr = raw_line.trim();
        if u_tr.is_empty() {
            if has_bad_raw_yaml_line_char(raw_line) || !trim_ascii_ws(raw_line).is_empty() {
                saw_bad_leading = true;
            }
            continue;
        }
        let is_dir = (u_tr.starts_with("%YAML")
            && u_tr
                .as_bytes()
                .get(5)
                .is_none_or(|&b| b == b' ' || b == b'\t' || b == b'\r'))
            || (u_tr.starts_with("%TAG")
                && u_tr
                    .as_bytes()
                    .get(4)
                    .is_none_or(|&b| b == b' ' || b == b'\t' || b == b'\r'));
        if is_dir {
            if saw_bad_leading
                || raw_line.starts_with(char::is_whitespace)
                || has_bad_raw_yaml_line_char(raw_line)
            {
                return (None, clean);
            }
            saw_directive = true;
            continue;
        }
        break raw_line;
    };
    let ftr = trim_ascii_ws(first);
    if !first.trim().starts_with("---")
        || saw_bad_leading
        || first.starts_with([' ', '\t'])
        || !ftr.starts_with("---")
        || has_bad_raw_yaml_line_char(first)
    {
        return (None, clean);
    }
    let after = &ftr[3..];
    if after.starts_with('-') && !saw_directive {
        return (None, clean);
    }
    let supported_opener =
        after.is_empty() || after.eq_ignore_ascii_case("yaml") || after.eq_ignore_ascii_case("yml");
    if !supported_opener {
        return (None, clean);
    }
    let fm_start = off;
    for line in it {
        let line_start = off;
        off += line.len();
        let rl = strip_one_eol(line);
        if !rl.starts_with([' ', '\t'])
            && !has_bad_raw_yaml_line_char(rl)
            && matches!(trim_ascii_ws(rl), "---" | "...")
        {
            return (
                Some(&clean[fm_start..line_start]),
                clean[off..].trim_start_matches(['\r', '\n']),
            );
        }
    }
    (None, clean)
}
fn render_md(
    m: &PageMetaRow,
    body: &str,
    aliases: &[String],
    pol: &PolicyKey,
    links: &[LinkRow],
) -> Res<String> {
    let mut fm = String::from("---\n");
    for (k, v) in [
        ("slug", m.slug.as_str()),
        ("source", m.source_id.as_str()),
        ("type", m.page_type.as_str()),
        ("title", m.title.as_str()),
    ] {
        let _ = writeln!(fm, "{k}: {}", ystr(v)?);
    }
    let _ = writeln!(fm, "effective_date_us: {}", m.effective_date_us.get());
    if !aliases.is_empty() {
        let qa = aliases.iter().map(|a| ystr(a)).collect::<Res<Vec<_>>>()?;
        let _ = writeln!(fm, "aliases: [{}]", qa.join(", "));
    }
    if pol.is_private {
        let _ = writeln!(fm, "private: true");
    }
    if pol.owner_only {
        let _ = writeln!(fm, "owner_only: true");
    }
    if pol.is_derived || pol.derived_origin_restricted {
        let _ = writeln!(fm, "derived_from: exported");
    }
    match &pol.page_readers {
        PageReaders::Unrestricted => {}
        PageReaders::Nobody => {
            let _ = writeln!(fm, "readable_by: []");
        }
        PageReaders::AllowList(l) => {
            let qr = l
                .iter()
                .map(|p| ystr(p.as_str()))
                .collect::<Res<Vec<_>>>()?;
            let _ = writeln!(fm, "readable_by: [{}]", qr.join(", "));
        }
    }
    let body_wiki: HashSet<(String, String, String)> = parse_document(
        "document.md",
        body,
        &m.source_id,
        pol,
        DEFAULT_TARGET_CHUNK_WORDS,
        m.effective_date_us,
    )
    .map(|p| {
        p.links
            .into_iter()
            .map(|l| {
                (
                    l.link_type.as_str().to_owned(),
                    l.to_source.as_str().to_owned(),
                    l.to_slug.as_str().to_owned(),
                )
            })
            .collect()
    })
    .unwrap_or_default();
    let mut explicit: Vec<&LinkRow> = links
        .iter()
        .filter(|l| {
            !body_wiki.contains(&(
                l.link_type.as_str().to_owned(),
                l.to_source.as_str().to_owned(),
                l.to_slug.as_str().to_owned(),
            ))
        })
        .collect();
    explicit.sort_by(|a, b| {
        a.link_type
            .as_str()
            .cmp(b.link_type.as_str())
            .then_with(|| a.to_source.as_str().cmp(b.to_source.as_str()))
            .then_with(|| a.to_slug.as_str().cmp(b.to_slug.as_str()))
            .then_with(|| a.created_at_us.cmp(&b.created_at_us))
    });
    if !explicit.is_empty() {
        let _ = writeln!(fm, "gbrain_links:");
        for l in explicit {
            let enc = serde_json::json!({
                "link_type": l.link_type.as_str(),
                "to_source": l.to_source.as_str(),
                "to_slug": l.to_slug.as_str(),
                "created_at_us": l.created_at_us.get(),
            })
            .to_string();
            let _ = writeln!(fm, "  - {}", ystr(&enc)?);
        }
    }
    let (orig_fm, stripped) = split_frontmatter(body);
    let mut custom_fm = String::new();
    if let Some(raw_fm) = orig_fm {
        let mut skip_block = false;
        let mut saw_custom_key = false;
        for line in raw_fm.lines() {
            let rl = line.strip_suffix('\r').unwrap_or(line);
            let tr = rl.trim_start();
            if tr.is_empty() {
                continue;
            }
            let is_seq = rl.starts_with('-')
                && rl
                    .as_bytes()
                    .get(1)
                    .is_none_or(|b| matches!(b, b' ' | b'\t'));
            if rl.starts_with([' ', '\t']) || tr.starts_with('#') || is_seq {
                if !skip_block && (saw_custom_key || tr.starts_with('#')) {
                    if has_bad_raw_yaml_line_char(rl) {
                        return Err(Error::capability_unsupported(
                            "folder_acl_export",
                            "custom frontmatter contains control or Unicode line-separator characters that cannot be exported losslessly to YAML",
                        ));
                    }
                    if is_seq {
                        let _ = writeln!(custom_fm, "  {rl}");
                    } else {
                        let _ = writeln!(custom_fm, "{rl}");
                    }
                }
                continue;
            }
            let first = rl.as_bytes()[0];
            let key_start =
                first.is_ascii_alphanumeric() || matches!(first, b'_' | b'"' | b'\'' | b'<');
            if key_start && let Some((k, _)) = rl.split_once(':') {
                let key = k.trim().trim_matches(['"', '\'']).to_ascii_lowercase();
                if MANAGED_FM_KEYS.contains(&key.as_str()) {
                    skip_block = true;
                    continue;
                }
                skip_block = false;
                saw_custom_key = true;
                if has_bad_raw_yaml_line_char(rl) {
                    return Err(Error::capability_unsupported(
                        "folder_acl_export",
                        "custom frontmatter contains control or Unicode line-separator characters that cannot be exported losslessly to YAML",
                    ));
                }
                let _ = writeln!(custom_fm, "{rl}");
            } else if !skip_block && saw_custom_key {
                if has_bad_raw_yaml_line_char(rl) {
                    return Err(Error::capability_unsupported(
                        "folder_acl_export",
                        "custom frontmatter contains control or Unicode line-separator characters that cannot be exported losslessly to YAML",
                    ));
                }
                let _ = writeln!(custom_fm, "{rl}");
            }
        }
    }
    if !custom_fm.is_empty() {
        let base_pub = PolicyKey::public_world(m.source_id.clone());
        let probe = format!("---\n{custom_fm}---\n");
        let parsed = parse_document(
            "document.md",
            &probe,
            &m.source_id,
            &base_pub,
            DEFAULT_TARGET_CHUNK_WORDS,
            m.effective_date_us,
        )?;
        if parsed.policy.canonicalized() != base_pub.canonicalized() {
            return Err(Error::capability_unsupported(
                "folder_acl_export",
                "custom frontmatter cannot be exported losslessly without altering YAML policy semantics",
            ));
        }
        fm.push_str(&custom_fm);
    }
    let _ = writeln!(fm, "---\n\n{}", stripped.trim_end_matches('\n'));
    Ok(fm)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(PathBuf);
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn pass9_ro_io_poison_persist_fail_drops_storage_evicts_ro_and_keeps_dirty_marker() {
        let dir = TempDirGuard(std::env::temp_dir().join(format!(
            "gbrain-p9-poison-{}-{}",
            std::process::id(),
            now_utc_us()
        )));
        let _ = fs::remove_dir_all(&dir.0);
        fs::create_dir_all(&dir.0).unwrap();
        let rw = Brain::open(&dir.0, OpenOptions::default()).unwrap();
        let src = Ns::new("notes").unwrap();
        let sl = Sl::new("p1").unwrap();
        rw.local()
            .put_page(PutPageRequest::new(src.clone(), sl.clone(), "P1", "# P1"))
            .unwrap();
        let ro = Brain::open(&dir.0, OpenOptions::read_only()).unwrap();
        assert_eq!(
            ro.local().get_page(&src, &sl).unwrap().meta.title.as_str(),
            "P1"
        );

        // Hold an extra Arc<Storage> clone (modeling a concurrent in-flight reader/index call).
        let extra_st = Arc::clone(&rw.inner.st);
        // Pre-create a non-empty directory at poison.marker so OsStorageHooks::write_poison_artifacts
        // deterministically fails with EISDIR on every OS and UID (including root) while store.redb stays readable.
        let blocker = dir.0.join(POISON_MARKER_FILE_NAME).join("block");
        fs::create_dir_all(&blocker).unwrap();

        let err = rw
            .inner
            .latch_ro_io_poison("simulated ro_db EIO under ENOSPC");
        assert_eq!(err.code(), "rust_next_kernel_poisoned");
        assert!(rw.is_poisoned());
        assert!(rw.inner.st.is_poisoned());
        // Remove the EISDIR blocker so poison.marker is absent (modeling ENOSPC where no marker was written).
        fs::remove_dir_all(dir.0.join(POISON_MARKER_FILE_NAME)).unwrap();
        let hooks = gbrain_next_storage::OsStorageHooks::new(dir.0.clone());
        assert!(
            !gbrain_next_storage::StorageHooks::is_writer_lock_held(&hooks),
            "poison_external must release .gbrain-writer-live.lock on persist failure even while extra Arc<Storage> clones exist"
        );
        assert_eq!(
            rw.local().get_page(&src, &sl).unwrap_err().code(),
            "rust_next_kernel_poisoned"
        );
        assert!(dir.0.join(DIRTY_MARKER_FILE_NAME).exists());
        assert_eq!(
            ro.local().get_page(&src, &sl).unwrap_err().code(),
            "rust_next_kernel_poisoned",
            "concurrent ReadOnly handle must fail closed with rust_next_kernel_poisoned without poison.marker"
        );
        drop(ro);
        drop(extra_st);
        drop(rw);
        assert!(
            dir.0.join(DIRTY_MARKER_FILE_NAME).exists(),
            ".dirty.marker must remain on disk after Brain drop so next open runs d33 recovery"
        );
    }
}
