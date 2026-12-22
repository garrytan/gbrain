//! The faulty disk, stores and ops shared by the tests carried over from the retired first Rust
//! engine (tag `archive/legacy-rust-engine`).
#![allow(dead_code)]

use gbrain_contract::{
    DerivedViewKind, DurableFs, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta, PredicateState,
    StructuredAssertionRecord, TwoAxisCompletenessHeader, WAL_SEGMENT_HEADER_BYTES, WalBatchHeader,
    WalOp, WriteRequestStatus,
};
use gbrain_wal::codec::encode_ops;
use gbrain_wal::{SimDiskFs, WalConfig, WalEngine, WalError, WalRecoveredState};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const UUID: [u8; 16] = [0xA1; 16];
pub const SEG1: &str = "wal/wal-00000000000000000001.log";
pub const META: &str = "format.meta";
pub const POISON: &str = "poison.marker";
pub const RECEIPTS: &str = "wal/idempotency_receipts.json";
pub const POLICIES: &str = "wal/acl_policy_state.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Io {
    Read,
    Preallocate,
    Write,
    SetLen,
    Sync,
    SyncDir,
    Rename,
    Remove,
}

#[derive(Clone, Copy, Debug)]
pub enum Act {
    Pass,
    Fail,
    Deny,
    Panic,
    PanicHalfway,
    PanicAfter,
}

pub type Hook = Box<dyn FnMut(Io, &str) -> Act + Send>;

pub struct Range {
    path: String,
    offset: u64,
    before: Vec<u8>,
    len: usize,
}

/// Runs a hook before every call to the disk below it. It also models what Linux does after a
/// failed fsync: the pages are marked clean, so reads keep showing the new bytes and the next
/// fsync succeeds without writing them. Only writing them again makes them dirty again.
pub struct FaultFs {
    inner: Arc<dyn DurableFs>,
    hook: Mutex<Hook>,
    dirty: Mutex<Vec<Range>>,
    dropped: Mutex<Vec<Range>>,
}

impl FaultFs {
    pub fn new(inner: Arc<dyn DurableFs>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            hook: Mutex::new(Box::new(|_, _| Act::Pass)),
            dirty: Mutex::default(),
            dropped: Mutex::default(),
        })
    }

    pub fn on(&self, hook: impl FnMut(Io, &str) -> Act + Send + 'static) {
        *self.hook.lock().unwrap() = Box::new(hook);
    }

    /// From change number `n` (0-based) on, every change fails and nothing reaches the disk.
    pub fn power_off_at(&self, n: u64) -> Arc<AtomicU64> {
        let calls = Arc::new(AtomicU64::new(0));
        let seen = Arc::clone(&calls);
        self.on(move |io, _| {
            if io == Io::Read || seen.fetch_add(1, Ordering::SeqCst) < n {
                Act::Pass
            } else {
                Act::Fail
            }
        });
        calls
    }

    /// Loses power: unsynced bytes go, and so do the bytes a failed fsync dropped.
    pub fn lose_power(&self, sim: &SimDiskFs) {
        sim.crash_drop_unsynced();
        for r in self.dropped.lock().unwrap().drain(..) {
            sim.write_at(Path::new(&r.path), r.offset, &r.before)
                .unwrap();
            sim.full_sync_file(Path::new(&r.path)).unwrap();
        }
        self.dirty.lock().unwrap().clear();
    }

    fn run<T>(
        &self,
        io: Io,
        path: &Path,
        forward: impl FnOnce() -> io::Result<T>,
        halfway: impl FnOnce(),
    ) -> io::Result<T> {
        let key = path.to_string_lossy().into_owned();
        let act = (self.hook.lock().unwrap())(io, &key);
        match act {
            Act::Pass => forward(),
            Act::Fail => {
                if io == Io::Sync {
                    let mut dirty = self.dirty.lock().unwrap();
                    let (failed, rest) = dirty.drain(..).partition(|r| r.path == key);
                    *dirty = rest;
                    self.dropped.lock().unwrap().extend::<Vec<Range>>(failed);
                }
                Err(io::Error::from_raw_os_error(5))
            }
            Act::Deny => Err(io::ErrorKind::PermissionDenied.into()),
            Act::Panic => panic!("injected panic before {io:?}"),
            Act::PanicHalfway => {
                halfway();
                panic!("injected panic halfway through {io:?}")
            }
            Act::PanicAfter => {
                let _ = forward();
                panic!("injected panic after {io:?}")
            }
        }
    }
}

impl DurableFs for FaultFs {
    fn preallocate_file(&self, p: &Path, n: u64) -> io::Result<()> {
        self.run(
            Io::Preallocate,
            p,
            || self.inner.preallocate_file(p, n),
            || {},
        )
    }
    fn write_at(&self, p: &Path, off: u64, data: &[u8]) -> io::Result<()> {
        let path = p.to_string_lossy().into_owned();
        let forward = || {
            let mut before = vec![0; data.len()];
            let _ = self.inner.read_at(p, off, &mut before);
            self.inner.write_at(p, off, data)?;
            let len = data.len();
            let covered = |r: &Range| {
                r.path == path && off <= r.offset && r.offset + r.len as u64 <= off + len as u64
            };
            self.dropped.lock().unwrap().retain(|r| !covered(r));
            self.dirty.lock().unwrap().push(Range {
                path: path.clone(),
                offset: off,
                before,
                len,
            });
            Ok(())
        };
        let half = || {
            self.inner
                .write_at(p, off, &data[..data.len() / 2])
                .unwrap()
        };
        self.run(Io::Write, p, forward, half)
    }
    fn read_at(&self, p: &Path, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read_at(p, off, buf)
    }
    fn read_all(&self, p: &Path) -> io::Result<Vec<u8>> {
        self.run(Io::Read, p, || self.inner.read_all(p), || {})
    }
    fn set_len(&self, p: &Path, len: u64) -> io::Result<()> {
        self.run(Io::SetLen, p, || self.inner.set_len(p, len), || {})
    }
    fn file_len(&self, p: &Path) -> io::Result<u64> {
        self.inner.file_len(p)
    }
    fn full_sync_file(&self, p: &Path) -> io::Result<()> {
        let forward = || {
            self.inner.full_sync_file(p)?;
            let key = p.to_string_lossy();
            self.dirty.lock().unwrap().retain(|r| r.path != key);
            Ok(())
        };
        self.run(Io::Sync, p, forward, || {})
    }
    fn sync_dir(&self, p: &Path) -> io::Result<()> {
        self.run(Io::SyncDir, p, || self.inner.sync_dir(p), || {})
    }
    fn atomic_rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.run(Io::Rename, to, || self.inner.atomic_rename(from, to), || {})
    }
    fn remove_file(&self, p: &Path) -> io::Result<()> {
        self.run(Io::Remove, p, || self.inner.remove_file(p), || {})
    }
    fn list_dir(&self, p: &Path) -> io::Result<Vec<String>> {
        self.inner.list_dir(p)
    }
    fn exists(&self, p: &Path) -> bool {
        self.inner.exists(p)
    }
}

pub fn is_log(path: &str) -> bool {
    path.starts_with("wal/wal-0")
}

pub fn cfg(segment_bytes: u64) -> WalConfig {
    WalConfig {
        segment_bytes,
        gc_max_wait_ms: 0,
        ..Default::default()
    }
}

pub fn read_only(segment_bytes: u64) -> WalConfig {
    WalConfig {
        read_only: true,
        ..cfg(segment_bytes)
    }
}

pub type Opened = Result<(Arc<WalEngine>, WalRecoveredState), WalError>;

pub fn try_open(fs: Arc<dyn DurableFs>, cfg: WalConfig) -> Opened {
    WalEngine::open_or_create(fs, cfg, UUID)
}

pub fn open(fs: Arc<dyn DurableFs>) -> (Arc<WalEngine>, WalRecoveredState) {
    try_open(fs, cfg(8192)).unwrap()
}

pub fn refusal(fs: Arc<dyn DurableFs>, cfg: WalConfig, what: &str) -> WalError {
    match try_open(fs, cfg) {
        Err(e) => e,
        Ok((_, rec)) => panic!(
            "{what}: opened at {:?} instead of refusing",
            rec.durable_lsn
        ),
    }
}

pub type Files = BTreeMap<String, Vec<u8>>;

pub fn files(fs: &dyn DurableFs) -> Files {
    let mut out = Files::new();
    for (dir, prefix) in [("", ""), ("wal", "wal/")] {
        for name in fs.list_dir(Path::new(dir)).unwrap() {
            let path = format!("{prefix}{name}");
            if let Ok(bytes) = fs.read_all(Path::new(&path)) {
                out.insert(path, bytes);
            }
        }
    }
    out
}

pub fn put_file(fs: &dyn DurableFs, path: &str, bytes: &[u8]) {
    let p = Path::new(path);
    fs.set_len(p, 0).unwrap();
    fs.write_at(p, 0, bytes).unwrap();
    fs.full_sync_file(p).unwrap();
    fs.sync_dir(p.parent().unwrap()).unwrap();
    fs.sync_dir(Path::new("")).unwrap();
}

pub fn disk_with(files: &Files) -> Arc<SimDiskFs> {
    let sim = Arc::new(SimDiskFs::new());
    for (path, bytes) in files {
        put_file(&*sim, path, bytes);
    }
    sim
}

pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(name: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("gbrain-archived-{name}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Sets a stop flag even when an assertion fails, so that a failing test ends instead of hanging.
pub struct StopOnDrop<'a>(pub &'a AtomicBool);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Every file below `dir`, whatever its name.
pub fn tree(dir: &Path) -> Files {
    let mut out = Files::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in std::fs::read_dir(d).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                let bytes = std::fs::read(&path).unwrap();
                out.insert(path.to_string_lossy().into_owned(), bytes);
            }
        }
    }
    out
}

pub fn contains(bytes: &[u8], needle: &str) -> bool {
    bytes.windows(needle.len()).any(|w| w == needle.as_bytes())
}

/// The names of the files that hold `needle`.
pub fn holding(files: &Files, needle: &str) -> Vec<String> {
    let hit = |(path, bytes): (&String, &Vec<u8>)| contains(bytes, needle).then(|| path.clone());
    files.iter().filter_map(hit).collect()
}

/// Where the last frame of a log ends.
pub fn log_end(log: &[u8]) -> usize {
    let mut at = WAL_SEGMENT_HEADER_BYTES;
    while at < log.len() && log[at] != 0 {
        let payload_len = u32::from_le_bytes(log[at + 56..at + 60].try_into().unwrap());
        at += WalBatchHeader::aligned_frame_bytes(payload_len);
    }
    at
}

pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 >> 8
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

pub fn page(slot: u32, request: Option<&str>, body: &str) -> WalOp {
    WalOp::PutPage {
        dense_slot: slot,
        page_id: u64::from(slot) + 1,
        source_id: "default".into(),
        slug: format!("notes/p{slot}"),
        title: format!("Page {slot}"),
        page_type: "note".into(),
        body: body.into(),
        acl_ref: 0,
        is_public_world: false,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_000,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: request.map(Into::into),
        payload_sha256: None,
    }
}

pub fn policy(acl_ref: u32) -> WalOp {
    WalOp::UpdatePolicy {
        acl_ref,
        policy_json: "{}".into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 0,
    }
}

pub fn revoke(principal: &str, rule: Option<&str>) -> WalOp {
    WalOp::RevokeGrant {
        principal_id: principal.into(),
        revoked_rule_id: rule.map(Into::into),
        new_caller_grant_epoch: 0,
        revoked_at_us: 5,
    }
}

pub fn grant(principal: &str, acl_ref: u32) -> WalOp {
    WalOp::GrantPrincipal {
        principal_id: principal.into(),
        acl_ref,
        new_caller_grant_epoch: 0,
        granted_at_us: 4,
    }
}

pub fn edges(request: Option<&str>) -> WalOp {
    let edge = |kind, op| PackedEdgeDelta {
        src_slot: 1,
        dst_slot: u32::MAX,
        kind,
        op,
    };
    WalOp::MutateEdgesPacked {
        deltas: vec![
            edge(LinkKind::Mention, EdgeDeltaOp::Add),
            edge(LinkKind::Other, EdgeDeltaOp::Remove),
        ],
        request_id: request.map(Into::into),
    }
}

pub fn complete() -> TwoAxisCompletenessHeader {
    TwoAxisCompletenessHeader {
        structured_evidence_completeness: true,
        originating_document_completeness: true,
        incomplete_reasons: vec![],
        snapshot_lsn: Lsn(1),
        as_of_us: None,
        batch_run_id: None,
        batches_completed: 0,
        batches_expected: 0,
    }
}

pub fn fact(id: u64, text: &str, request: Option<&str>) -> WalOp {
    WalOp::AssertStructuredFact {
        record: StructuredAssertionRecord {
            assertion_id: id,
            source_id: "default".into(),
            entity_slug: Some("companies/acme-example".into()),
            source_markdown_slug: None,
            origin_dense_slot: Some(1),
            predicate_key: "status".into(),
            predicate_state: PredicateState::ExplicitPositive,
            claim_text: text.into(),
            fingerprint_v2: [2; 32],
            fingerprint_v1: [1; 32],
            supersedes: None,
            recorded_at_us: 7,
            valid_from_us: None,
            valid_until_us: None,
            provenance_doc_id: "doc-1".into(),
            provenance_section_id: "s-1".into(),
            verbatim_quote: text.into(),
            completeness: complete(),
        },
        request_id: request.map(Into::into),
    }
}

pub fn marker(view: DerivedViewKind, applied_lsn: Lsn, manifest_gen: u64) -> WalOp {
    WalOp::CheckpointMarker {
        view,
        applied_lsn,
        manifest_gen,
    }
}

/// An op's bytes without the epoch, which the log assigns.
pub fn canon(op: &WalOp) -> Vec<u8> {
    let mut op = op.clone();
    match &mut op {
        WalOp::UpdatePolicy {
            new_policy_epoch: e,
            ..
        }
        | WalOp::RevokeGrant {
            new_caller_grant_epoch: e,
            ..
        }
        | WalOp::GrantPrincipal {
            new_caller_grant_epoch: e,
            ..
        } => *e = 0,
        _ => {}
    }
    encode_ops(&[op])
}

pub fn canons(ops: &[(Lsn, WalOp)]) -> Vec<(u64, Vec<u8>)> {
    ops.iter().map(|(lsn, op)| (lsn.get(), canon(op))).collect()
}

pub fn status(wal: &WalEngine, request: &str) -> WriteRequestStatus {
    wal.get_write_request(request).status
}

/// Scrubs everything written so far out of the log.
pub fn checkpoint_and_scrub(wal: &WalEngine) -> Result<(), WalError> {
    wal.mark_checkpointed(wal.durable_lsn(), 1)?;
    wal.physical_scrub_wal(wal.checkpoint_lsn())?;
    Ok(())
}
