//! Embedded `Brain` facade with compile-time `LocalHandle` and `RemoteHandle` trust boundaries.

use std::collections::{HashMap, HashSet};
use std::fmt::{self, Write as _};
use std::fs;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use gbrain_next_domain::{
    ABI_VERSION, AbiInfo, AccessScope, BackendKind, CallerAccess, ChunkId, DoctorCheck,
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, HandleTrustCeiling, KernelError, LocalAuthority, MemberId,
    NativeCounters, PageId, PageReaders, PageSlug as Sl, PolicyCaps, RemoteExecutionGuard,
    RequestId, SCHEMA_FORMAT_VERSION, SafeText, SourceNamespace as Ns, TimestampUs,
    WireCallerAccess, compare_timestamp_tie_bytes, normalize_alias, normalize_claim_fingerprint,
    wire_schema_fingerprint,
};
use gbrain_next_index::{
    CompactionReceipt, DEFAULT_TARGET_CHUNK_WORDS, IngestOptions, IngestReport, LexicalIndex,
    SearchRequest, SearchResponse, ingest_markdown_dir, parse_document, parse_facts_fence,
    tokenize_text,
};
use gbrain_next_storage::{
    ALIASES, CHUNKS, ChunkWriteInput, CommitReceipt, DurabilityMode, IntegritySummary, LinkRow,
    LinkWriteInput, OpenMode, PAGE_ID_TO_SLOT, PAGE_META, POLICY_SETS, PageMetaRow, PageWriteInput,
    PolicyKey, STORE_FILE_NAME, Storage, StorageError, WriteBatch, WriteOp, now_utc_us,
};
use redb::{Builder, ConcurrencyMode, ReadTransaction, ReadableDatabase, ReadableTable};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

use crate::error::Error;
use crate::options::OpenOptions;
use crate::types::{
    AliasMatch, BacklinkEntry, BrainDoctorReport, DeleteMode, DeleteReceipt, ExportReport,
    ForgetReceipt, PageDocument, PageSlice, PutPageReceipt, PutPageRequest, RememberReceipt,
    ResolvedAlias, WriteRequestReceipt,
};

type Res<T> = Result<T, Error>;
type Rid = Option<RequestId>;
type LKey = (String, String, String);
const F_BEGIN: &str = "<!--- gbrain:facts:begin -->";
const F_END: &str = "<!--- gbrain:facts:end -->";
const F_HDR: &str = "| # | Fact | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|";
const FACT_KINDS: &[&str] = &["event", "preference", "commitment", "belief", "fact"];
const IDEM_FILE: &str = ".gbrain-idem.json";
const ERASURE_NOTE: &str =
    "Withdrawn from active memory; history, source files, and backups are not physically erased.";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Idem(String, u64, u64, u32, u32, #[serde(default)] u32);
#[derive(Default)]
struct IdemReq {
    scoped: Option<RequestId>,
    orig: Option<String>,
    hash: Option<String>,
    meta_n: u32,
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
    st: Arc<Storage>,
    idx: LexicalIndex,
    opts: OpenOptions,
    next_p: AtomicU64,
    next_c: AtomicU64,
    req_seq: AtomicU64,
    wlock: Mutex<()>,
    idem: Mutex<HashMap<String, Idem>>,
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

fn write_0600(path: &Path, bytes: &[u8], atomic: bool) -> Res<()> {
    let dest = if atomic {
        path.with_extension(format!("tmp-{}", now_utc_us()))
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
        f.sync_all()?;
        drop(f);
        if let Err(e) = fs::rename(&dest, path) {
            let _ = fs::remove_file(&dest);
            return Err(Error::io("rename", e.to_string()));
        }
    }
    Ok(())
}

impl Brain {
    /// Opens or creates an embedded brain directory in-process.
    pub fn open(path: impl AsRef<Path>, opts: OpenOptions) -> Res<Self> {
        let dir = path.as_ref().to_path_buf();
        let st = Arc::new(Storage::open(&dir, opts.to_storage_options())?);
        let idx = LexicalIndex::open(&dir, Arc::clone(&st), opts.to_index_options())?;
        if opts.sync_on_open && !st.is_poisoned() {
            let _ = idx.sync_from_storage()?;
        }
        let idem = (opts.mode == OpenMode::ReadWrite)
            .then(|| {
                fs::read(dir.join(IDEM_FILE))
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok())
            })
            .flatten()
            .unwrap_or_default();
        let inner = Arc::new(BrainInner {
            dir,
            st,
            idx,
            opts,
            next_p: AtomicU64::new(1),
            next_c: AtomicU64::new(1),
            req_seq: AtomicU64::new(1),
            wlock: Mutex::new(()),
            idem: Mutex::new(idem),
        });
        inner.refresh_watermarks()?;
        Ok(Self { inner })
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
    /// `compact`.
    pub fn compact(&self) -> Res<CompactionReceipt> {
        self.inner.st.health()?;
        let r = self.inner.idx.compact()?;
        let _ = self.inner.st.compact()?;
        Ok(r)
    }
    /// `import_dir`.
    pub fn import_dir(&self, source_dir: &Path, opts: &IngestOptions) -> Res<IngestReport> {
        self.inner.st.health()?;
        let _g = self.inner.lock();
        let res = ingest_markdown_dir(&self.inner.idx, source_dir, opts);
        let _ = self.inner.refresh_watermarks();
        let rep = res?;
        let _ = self.inner.idx.sync_from_storage()?;
        Ok(rep)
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
        self.inner.st.health()?;
        Ok(self.inner.st.verify_integrity()?)
    }
}

impl BrainInner {
    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.wlock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn ro<R>(&self, f: impl FnOnce(&ReadTransaction) -> Res<R>) -> Res<R> {
        self.st.health()?;
        let path = self.dir.join(STORE_FILE_NAME);
        if !fs::symlink_metadata(&path)
            .map_err(|e| Error::io("store ro", e.to_string()))?
            .file_type()
            .is_file()
        {
            return Err(Error::io("store ro", "store.redb must be a regular file"));
        }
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
            .map_err(|e| Error::io("store ro", e.to_string()))?;
        let mut b = Builder::new();
        b.set_concurrency_mode(ConcurrencyMode::SingleWriter);
        b.set_cache_size(self.opts.redb_read_cache_bytes.min(4 * 1024 * 1024));
        let db = b
            .open_read_only_with_backend(redb::backends::FileBackend::new(file))
            .map_err(|e| Error::io("redb ro", e.to_string()))?;
        f(&db.begin_read()?)
    }
    fn refresh_watermarks(&self) -> Res<()> {
        if self.opts.mode == OpenMode::ReadWrite && !self.st.is_poisoned() {
            let (np, nc) = self.ro(|rx| {
                let mp = rx
                    .open_table(PAGE_ID_TO_SLOT)?
                    .last()?
                    .map_or(0, |(k, _)| k.value());
                let mc = rx.open_table(CHUNKS)?.last()?.map_or(0, |(k, _)| k.value());
                Ok((mp.saturating_add(1), mc.saturating_add(1)))
            })?;
            self.next_p.fetch_max(np, Ordering::Relaxed);
            self.next_c.fetch_max(nc, Ordering::Relaxed);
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
    fn alias_map_in_rx(rx: &ReadTransaction, only: Option<u32>) -> Res<HashMap<u32, Vec<String>>> {
        let mut map: HashMap<u32, Vec<String>> = HashMap::new();
        for row in rx.open_table(ALIASES)?.iter()? {
            let (key, val) = row?;
            let bytes = key.value();
            if bytes.len() >= 5 && bytes[bytes.len() - 5] == 0 {
                let slot =
                    u32::from_be_bytes(bytes[bytes.len() - 4..].try_into().unwrap_or([0; 4]));
                if only.is_none_or(|want| want == slot) {
                    let alias = std::str::from_utf8(val.value())
                        .map_err(|_| Error::corrupt("bad UTF-8 alias"))?;
                    map.entry(slot).or_default().push(alias.to_owned());
                }
            }
        }
        for aliases in map.values_mut() {
            aliases.sort();
            aliases.dedup();
        }
        Ok(map)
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
    fn record_idem(&self, key: &str, entry: Idem) -> Res<()> {
        if self.opts.mode != OpenMode::ReadWrite {
            return Ok(());
        }
        let mut map = self
            .idem
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.insert(key.into(), entry);
        let bytes = serde_json::to_vec(&*map).map_err(|e| Error::io("idem ser", e.to_string()))?;
        write_0600(&self.dir.join(IDEM_FILE), &bytes, true)
    }
    fn replay_put(
        &self,
        idem: &IdemReq,
        src: &Ns,
        slug: &Sl,
    ) -> Res<Option<(PutPageReceipt, u32)>> {
        let (Some(sr), Some(lh)) = (&idem.scoped, &idem.hash) else {
            return Ok(None);
        };
        let Some(rec) = self.st.get_idempotency_record(sr.as_str())? else {
            return Ok(None);
        };
        let map = self
            .idem
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(h) = map.get(sr.as_str()).filter(|e| e.0 == *lh) else {
            return Err(Error::conflict(
                "request_id already committed with a different payload",
            ));
        };
        let r = PutPageReceipt {
            request_id: idem.orig.clone().unwrap_or_else(|| sr.as_str().into()),
            page_id: PageId::new(h.1)?,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            epoch: rec.committed_epoch,
            idempotent_replay: true,
            durable: self.st.health()?.durable,
            chunk_count: h.3,
            link_count: h.4,
            auto_compacted: false,
        };
        Ok(Some((r, h.5)))
    }

    fn put_locked(
        &self,
        sc: &AccessScope,
        rmt: bool,
        req: PutPageRequest,
        idem: IdemReq,
    ) -> Res<PutPageReceipt> {
        if req.title.trim().is_empty() {
            return Err(Error::invalid_argument("title", "must not be empty"));
        }
        let lk = if rmt { sc.clone() } else { local_scope(true) };
        let cur = match self.st.get_page_meta_by_slug(&req.source, &req.slug, &lk) {
            Ok(m) => Some(m),
            Err(StorageError::NotFound) => None,
            Err(e) => return Err(e.into()),
        };
        if rmt
            && cur.is_none()
            && self
                .st
                .get_page_meta_by_slug(&req.source, &req.slug, &local_scope(true))
                .is_ok()
        {
            return Err(Error::permission_denied("access denied"));
        }
        if let Some((hit, _)) = self.replay_put(&idem, &req.source, &req.slug)? {
            return Ok(hit);
        }
        let pid = cur.as_ref().map_or_else(
            || PageId::new(self.next_p.fetch_add(1, Ordering::Relaxed)),
            |m| Ok(m.page_id),
        )?;
        let ts = req.updated_at_us.unwrap_or_else(now_ts);
        let (cur_pol, cur_al) = match &cur {
            Some(m) => self.ro(|rx| {
                Ok((
                    Some(Self::policy_in_rx(rx, m)?),
                    Self::alias_map_in_rx(rx, Some(m.dense_slot))?
                        .remove(&m.dense_slot)
                        .unwrap_or_default(),
                ))
            })?,
            None => (None, Vec::new()),
        };
        let bpol = req
            .policy_key
            .or(cur_pol)
            .unwrap_or_else(|| PolicyKey::public_world(req.source.clone()));
        let p = parse_document(
            &format!("{}.md", req.slug.as_str()),
            &req.body,
            &req.source,
            &bpol,
            DEFAULT_TARGET_CHUNK_WORDS,
            ts,
        )?;
        let chunks = p
            .chunks
            .into_iter()
            .map(|(section_id, byte_start, byte_end, doc_len)| {
                Ok(ChunkWriteInput {
                    chunk_id: ChunkId::new(self.next_c.fetch_add(1, Ordering::Relaxed))?,
                    section_id,
                    byte_start,
                    byte_end,
                    doc_len,
                })
            })
            .collect::<Res<Vec<_>>>()?;
        let (mut links, mut seen_l) = (p.links, HashSet::new());
        links.extend(req.extra_links);
        links.retain(|l| seen_l.insert(lk_in(l)));
        let mut raw_a = if req.aliases.is_empty() {
            cur_al
        } else {
            req.aliases
        };
        raw_a.extend(p.aliases.into_iter().map(|a| a.as_str().to_owned()));
        let (mut seen_a, mut aliases) = (HashSet::new(), Vec::with_capacity(raw_a.len()));
        for a in raw_a {
            let n = normalize_alias(&a);
            if !n.is_empty() && seen_a.insert(n) {
                aliases.push(SafeText::new(a)?);
            }
        }
        let rid = idem.scoped.map_or_else(|| self.req_id("put"), Ok)?;
        let (cc, lc, pp) = (
            chunks.len() as u32,
            links.len() as u32,
            p.page_type.as_str(),
        );
        let ptype = if req.page_type.trim().is_empty() || (req.page_type == "note" && pp != "note")
        {
            pp.to_owned()
        } else {
            req.page_type
        };
        let owner = req
            .member_owner_id
            .map(MemberId::new)
            .transpose()?
            .or_else(|| cur.and_then(|m| m.member_owner_id));
        let up = PageWriteInput {
            page_id: pid,
            source_id: req.source.clone(),
            slug: req.slug.clone(),
            title: SafeText::new(req.title)?,
            member_owner_id: owner,
            page_type: SafeText::new(ptype)?,
            policy: p.policy,
            effective_date_us: ts,
            body: req.body,
            sections: p.sections,
            chunks,
            links,
            aliases,
        };
        let b0 = self.idx.stats().base_epoch;
        let wb = WriteBatch {
            request_id: rid.clone(),
            ops: vec![WriteOp::UpsertPage(Box::new(up))],
        };
        let r = match self.idx.commit(&wb) {
            Ok(r) => r,
            Err(gbrain_next_index::IndexError::Storage(StorageError::Conflict { message }))
                if rmt && message.contains("already owned") =>
            {
                return Err(Error::permission_denied("access denied"));
            }
            Err(e) => return Err(e.into()),
        };
        if let Some(lh) = idem.hash {
            self.record_idem(
                rid.as_str(),
                Idem(lh, pid.get(), r.epoch, cc, lc, idem.meta_n),
            )?;
        }
        Ok(PutPageReceipt {
            request_id: idem.orig.unwrap_or_else(|| rid.as_str().into()),
            page_id: pid,
            source: req.source.as_str().into(),
            slug: req.slug.as_str().into(),
            epoch: r.epoch,
            idempotent_replay: r.replayed,
            durable: r.durable,
            chunk_count: cc,
            link_count: lc,
            auto_compacted: self.idx.stats().base_epoch > b0,
        })
    }

    fn get_inner(&self, sc: &AccessScope, src: &Ns, slug: &Sl) -> Res<PageDocument> {
        self.st.health()?;
        let meta = self.st.get_page_meta_by_slug(src, slug, sc)?;
        let (_, body, _) = self.st.read_full_body(meta.page_id, sc)?;
        let links = self.st.links_from(meta.page_id, sc)?;
        let al = self.ro(|rx| {
            Ok(Self::alias_map_in_rx(rx, Some(meta.dense_slot))?.remove(&meta.dense_slot))
        })?;
        Ok(PageDocument {
            meta,
            body,
            links,
            aliases: al.unwrap_or_default(),
        })
    }

    fn doctor_inner(&self, rmt: bool) -> Res<BrainDoctorReport> {
        let (h, is, fp) = (
            self.st.health()?,
            self.idx.stats(),
            wire_schema_fingerprint(),
        );
        let fp_ok = fp == EXPECTED_SCHEMA_FINGERPRINT_FNV1A;
        let (dok, dd) = match (h.mode, h.durable, h.durability_mode) {
            (OpenMode::ReadOnly, _, _) => (true, "read_only"),
            (_, true, DurabilityMode::FullSync) => (true, "full_sync durable=true"),
            _ => (false, "barrier durable=false"),
        };
        let ck = |n: &str, ok, d: &str| DoctorCheck {
            name: n.into(),
            ok,
            detail: d.into(),
        };
        let checks = vec![
            ck("schema_fingerprint", fp_ok, fp),
            ck("durability", dok, dd),
            ck(
                "poison_state",
                !h.poisoned,
                if h.poisoned {
                    "poisoned; reopen required"
                } else {
                    "healthy"
                },
            ),
            ck(
                "lexical_index",
                true,
                &format!(
                    "epoch={} base={} micro={}",
                    is.epoch, is.base_epoch, is.micro_segments
                ),
            ),
        ];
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
            ok: fp_ok && !h.poisoned,
            mode: h.mode,
            durability_mode: h.durability_mode,
            durable: h.durable,
            epoch: h.epoch,
            page_count: h.page_count,
            chunk_count: h.chunk_count,
            poisoned: h.poisoned,
            abi,
            index: is,
            checks,
        })
    }
}

fn doc_to_put(
    m: PageMetaRow,
    pol: PolicyKey,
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
        policy_key: Some(pol),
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
            let h = format!(
                "{:x}",
                Sha256::digest(format!("{}|{orig}", self.trust.caller_key()).as_bytes())
            );
            RequestId::new(format!("rmt:{}", &h[..32]))?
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
        })
    }

    fn update_doc_locked(
        &self,
        src: &Ns,
        slug: &Sl,
        mut idem: IdemReq,
        fact_gate: bool,
        f: impl FnOnce(&mut String, &mut Vec<String>, &mut Vec<LinkWriteInput>) -> Res<u32>,
    ) -> Res<(PutPageReceipt, u32)> {
        let st = &self.inner.st;
        st.health()?;
        let _g = self.inner.lock();
        let sc = self.scope();
        let doc = self.inner.get_inner(&sc, src, slug)?;
        if fact_gate && self.trust.is_remote() && !st.allows_fact_for_page(doc.meta.page_id, &sc)? {
            return Err(Error::not_found(None));
        }
        if let Some(hit) = self
            .inner
            .replay_put(&idem, &doc.meta.source_id, &doc.meta.slug)?
        {
            return Ok(hit);
        }
        let pol = self
            .inner
            .ro(|rx| BrainInner::policy_in_rx(rx, &doc.meta))?;
        let op = parse_document(
            &format!("{}.md", doc.meta.slug.as_str()),
            &doc.body,
            &doc.meta.source_id,
            &pol,
            DEFAULT_TARGET_CHUNK_WORDS,
            doc.meta.effective_date_us,
        )?;
        let old_w: HashSet<_> = op.links.iter().map(lk_in).collect();
        let vis: HashSet<_> = doc.links.iter().map(lk_row).collect();
        let (mut exp, hid): (Vec<_>, Vec<_>) = st
            .links_from(doc.meta.page_id, &local_scope(false))?
            .into_iter()
            .map(to_lin)
            .filter(|l| !old_w.contains(&lk_in(l)))
            .partition(|l| vis.contains(&lk_in(l)));
        let (mut body, mut aliases) = (doc.body, doc.aliases);
        idem.meta_n = f(&mut body, &mut aliases, &mut exp)?;
        exp.extend(hid);
        let mn = idem.meta_n;
        let r = self.inner.put_locked(
            &sc,
            self.trust.is_remote(),
            doc_to_put(doc.meta, pol, body, aliases, exp),
            idem,
        )?;
        Ok((r, mn))
    }

    fn scan_ordered(
        &self,
        src: Option<&Ns>,
        inc_del: bool,
        since: Option<TimestampUs>,
        pt: Option<&str>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.inner.st.health()?;
        let sc = if inc_del && !self.trust.is_remote() {
            local_scope(true)
        } else {
            self.scope()
        };
        let mut rows = self.inner.st.scan_page_meta(&sc, src, None)?;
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
        self.inner.st.health()?;
        if self.trust.is_remote() && (req.policy_key.is_some() || req.member_owner_id.is_some()) {
            return Err(Error::permission_denied(
                "remote callers cannot set policy_key or member_owner_id",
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
                    "{:?}{:?}{:?}{:?}",
                    req.policy_key, req.updated_at_us, req.aliases, req.extra_links
                ),
            ])
        })?;
        let _g = self.inner.lock();
        self.inner
            .put_locked(&self.scope(), self.trust.is_remote(), req, idem)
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
        Ok(self
            .update_doc_locked(src, slug, idem, false, |body, _, _| {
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
            })?
            .0)
    }

    /// `delete_page`.
    pub fn delete_page(
        &self,
        src: &Ns,
        slug: &Sl,
        mode: DeleteMode,
        rid: Rid,
    ) -> Res<DeleteReceipt> {
        let st = &self.inner.st;
        st.health()?;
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
        let idem = self.idem_req(rid, || {
            sha_hex(&[
                "delete",
                src.as_str(),
                slug.as_str(),
                if purged { "1" } else { "0" },
            ])
        })?;
        let _g = self.inner.lock();
        if let Some((h, _)) = self.inner.replay_put(&idem, src, slug)? {
            return Ok(DeleteReceipt {
                request_id: h.request_id,
                page_id: h.page_id,
                source: h.source,
                slug: h.slug,
                purged,
                epoch: h.epoch,
                idempotent_replay: true,
                durable: h.durable,
            });
        }
        let lk = if purged && !self.trust.is_remote() {
            local_scope(true)
        } else {
            self.scope()
        };
        let pid = st.get_page_meta_by_slug(src, slug, &lk)?.page_id;
        let id = idem.scoped.map_or_else(|| self.inner.req_id("del"), Ok)?;
        let op = if purged {
            WriteOp::PurgePage { page_id: pid }
        } else {
            WriteOp::SoftDeletePage {
                page_id: pid,
                deleted_at_us: now_ts(),
            }
        };
        let r = self.inner.idx.commit(&WriteBatch {
            request_id: id.clone(),
            ops: vec![op],
        })?;
        if let Some(h) = idem.hash {
            self.inner
                .record_idem(id.as_str(), Idem(h, pid.get(), r.epoch, 0, 0, 0))?;
        }
        Ok(DeleteReceipt {
            request_id: idem.orig.unwrap_or_else(|| id.as_str().into()),
            page_id: pid,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            purged,
            epoch: r.epoch,
            idempotent_replay: r.replayed,
            durable: r.durable,
        })
    }

    /// `get_page`.
    pub fn get_page(&self, src: &Ns, slug: &Sl) -> Res<PageDocument> {
        self.inner.get_inner(&self.scope(), src, slug)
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
        let (st, sc) = (&self.inner.st, self.scope());
        let meta = st.get_page_meta_by_slug(src, &Sl::new(raw)?, &sc)?;
        if let Some(sid) = section_id {
            let (sp, content) = st.hydrate_section(meta.page_id, sid, &sc)?;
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
        let (_, body, _) = st.read_full_body(meta.page_id, &sc)?;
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
        Ok(PageSlice {
            meta,
            line_range,
            total_lines: total,
            section_id: None,
            content,
            truncated,
        })
    }

    /// `search`.
    pub fn search(&self, req: &SearchRequest) -> Res<SearchResponse> {
        self.inner.st.health()?;
        Ok(self.inner.idx.search(req, &self.scope())?)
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
        self.inner.st.health()?;
        let pat = pattern.trim().to_lowercase();
        if pat.is_empty() {
            return Err(Error::invalid_argument("pattern", "must not be empty"));
        }
        let glob = pat.contains('*') || pat.contains('?');
        let mut sc = Vec::new();
        for r in self.inner.st.scan_page_meta(&self.scope(), src, None)? {
            if pt.is_some_and(|p| r.page_type.as_str() != p) {
                continue;
            }
            let (sl, tl) = (
                r.slug.as_str().to_lowercase(),
                r.title.as_str().to_lowercase(),
            );
            let rk = if glob {
                (glob_match(&pat, &sl) || glob_match(&pat, &tl)).then_some(1_u8)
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
        let (st, sc) = (&self.inner.st, self.scope());
        st.health()?;
        Ok(st.links_from(st.get_page_meta_by_slug(src, slug, &sc)?.page_id, &sc)?)
    }

    /// `backlinks_to`.
    pub fn backlinks_to(&self, src: &Ns, slug: &Sl) -> Res<Vec<BacklinkEntry>> {
        let (st, sc) = (&self.inner.st, self.scope());
        st.health()?;
        let links = st.backlinks_to(src, slug, &sc)?;
        let metas = if links.is_empty() {
            HashMap::new()
        } else {
            self.inner.meta_map(links.iter().map(|l| l.from_slot))?
        };
        let mut out: Vec<_> = links
            .into_iter()
            .filter_map(|link| {
                let from = st
                    .get_page_meta(metas.get(&link.from_slot)?.page_id, &sc)
                    .ok()?;
                Some(BacklinkEntry { from, link })
            })
            .collect();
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
            .update_doc_locked(fs, fsl, idem, false, |body, _, links| {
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
                    if k == "mentions" {
                        *body = unlink_wikilinks(body, fs, &tgt, tsl);
                    }
                }
                Ok(0)
            })?
            .0)
    }

    /// `resolve_alias`.
    pub fn resolve_alias(&self, raw_alias: &str) -> Res<ResolvedAlias> {
        let (st, sc) = (&self.inner.st, self.scope());
        st.health()?;
        if normalize_alias(raw_alias).is_empty() {
            return Err(Error::invalid_argument("alias", "must not be empty"));
        }
        let lk = st.resolve_alias(raw_alias, &sc)?;
        let metas = if lk.matches.is_empty() {
            HashMap::new()
        } else {
            self.inner.meta_map(lk.matches.iter().map(|(s, _)| *s))?
        };
        let mut matches: Vec<_> = lk
            .matches
            .into_iter()
            .filter_map(|(slot, raw)| {
                let v = st.get_page_meta(metas.get(&slot)?.page_id, &sc).ok()?;
                Some(AliasMatch {
                    page_id: v.page_id,
                    source: v.source_id.as_str().into(),
                    slug: v.slug.as_str().into(),
                    title: v.title.as_str().into(),
                    raw_alias: raw.as_str().into(),
                })
            })
            .collect();
        matches.sort_by_key(|a| (a.source.clone(), a.slug.clone()));
        let collision = lk.has_collision || matches.len() > 1;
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
        let st = &self.inner.st;
        st.health()?;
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
        let wtag = format!(
            "[withdrawn:{}]",
            &format!("{:x}", Sha256::digest(fp.as_bytes()))[..16]
        );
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
        let _g = self.inner.lock();
        let sc = self.scope();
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
                None if st
                    .get_page_meta_by_slug(src, slug, &local_scope(true))
                    .is_ok() =>
                {
                    return Err(Error::permission_denied("access denied"));
                }
                None if !PolicyKey::public_world(src.clone())
                    .to_chunk_policy_meta(slug.clone(), false)
                    .allows_fact(&sc) =>
                {
                    return Err(Error::not_found(None));
                }
                _ => {}
            }
        }
        if let Some((h, _)) = self.inner.replay_put(&idem, src, slug)? {
            return Ok(mk_rcpt(h.request_id, h.page_id, false, h.epoch));
        }
        let mut next_n = 1_u32;
        if let Some(d) = &cur {
            for row in parse_facts_fence(&d.body, slug) {
                next_n = next_n.max(row.row_num.saturating_add(1));
                let rfp = normalize_claim_fingerprint(&row.claim);
                if row.forgotten && (rfp == fp || row.claim == wtag) {
                    return Err(KernelError::FactWithdrawn {
                        message: "claim previously withdrawn".into(),
                    }
                    .into());
                }
                if row.active && rfp == fp {
                    return Ok(mk_rcpt(
                        idem.orig.unwrap_or_else(|| "noop".into()),
                        d.meta.page_id,
                        true,
                        st.health()?.epoch,
                    ));
                }
            }
        }
        let row = format!(
            "| {next_n} | {fact} | {kind} | high | shared | notable |  |  | {} | origin={}; fp={fp} |",
            sanitize_fact_cell(prov),
            sanitize_fact_cell(origin)
        );
        let put = if let Some(d) = cur {
            let pol = self.inner.ro(|rx| BrainInner::policy_in_rx(rx, &d.meta))?;
            let ls = st
                .links_from(d.meta.page_id, &local_scope(false))?
                .into_iter()
                .map(to_lin)
                .collect();
            doc_to_put(d.meta, pol, append_fact(&d.body, &row), d.aliases, ls)
        } else {
            let t = slug
                .as_str()
                .rsplit('/')
                .next()
                .unwrap_or(slug.as_str())
                .replace('-', " ");
            let mut p = PutPageRequest::new(
                src.clone(),
                slug.clone(),
                t.clone(),
                format!("# {t}\n\n## Facts\n\n{F_BEGIN}\n{F_HDR}\n{row}\n{F_END}\n"),
            );
            p.page_type = "entity".into();
            p
        };
        let r = self
            .inner
            .put_locked(&sc, self.trust.is_remote(), put, idem)?;
        Ok(mk_rcpt(r.request_id, r.page_id, false, r.epoch))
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
        let tgt = claim.trim();
        if tgt.is_empty() {
            return Err(Error::invalid_argument("claim", "must not be empty"));
        }
        let idem = self.idem_req(rid, || {
            sha_hex(&["forget", src.as_str(), slug.as_str(), tgt, reason])
        })?;
        let (r, withdrawn_count) =
            self.update_doc_locked(src, slug, idem, true, |body, _, _| {
                let (nb, n) = strike_facts(body, tgt, reason);
                *body = nb;
                Ok(n)
            })?;
        Ok(ForgetReceipt {
            request_id: r.request_id,
            entity_slug: slug.as_str().into(),
            withdrawn_count,
            epoch: r.epoch,
            erasure_note: ERASURE_NOTE.into(),
        })
    }

    /// `write_request`.
    pub fn write_request(&self, req_id: &str) -> Res<WriteRequestReceipt> {
        self.inner.st.health()?;
        let idem = self.idem_req(Some(RequestId::new(req_id)?), String::new)?;
        let rec = self
            .inner
            .st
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
            .update_doc_locked(src, slug, idem, false, |_, aliases, _| {
                if !aliases.iter().any(|a| normalize_alias(a) == norm) {
                    aliases.push(alias.into());
                }
                Ok(0)
            })?
            .0)
    }
    /// `commit_batch`.
    pub fn commit_batch(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        self.inner.st.health()?;
        let _g = self.inner.lock();
        let res = self.inner.idx.commit(batch);
        let _ = self.inner.refresh_watermarks();
        Ok(res?)
    }
    /// `export_dir`.
    pub fn export_dir(&self, dest: &Path, src: Option<&Ns>) -> Res<ExportReport> {
        let (st, sc) = (&self.inner.st, self.scope());
        st.health()?;
        fs::create_dir_all(dest)?;
        let rows = st.scan_page_meta(&sc, src, None)?;
        let (policies, alias_map) = self.inner.ro(|rx| {
            let pm = rows
                .iter()
                .map(|r| Ok((r.dense_slot, BrainInner::policy_in_rx(rx, r)?)))
                .collect::<Res<HashMap<_, _>>>()?;
            Ok((pm, BrainInner::alias_map_in_rx(rx, None)?))
        })?;
        let (mut seen, mut pages, mut bytes) = (HashSet::new(), 0_u64, 0_u64);
        for row in rows {
            let pol = policies
                .get(&row.dense_slot)
                .ok_or_else(|| Error::corrupt("missing policy"))?;
            if !pol.folder_rule_ids.is_empty()
                || pol.derived_from_other_member_memory
                || !pol.is_safe_chunk
                || !pol.derived_origin_labelled_for.is_empty()
            {
                return Err(Error::capability_unsupported(
                    "folder_acl_export",
                    "non-frontmatter ACL rules cannot be exported losslessly to Markdown",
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
            if !seen.insert(rel.clone()) {
                return Err(Error::invalid_argument(
                    "slug",
                    format!("export collision '{}'", rel.display()),
                ));
            }
            let (_, body, _) = st.read_full_body(row.page_id, &sc)?;
            let full = dest.join(rel);
            if let Some(p) = full.parent() {
                fs::create_dir_all(p)?;
            }
            let md = render_md(
                &row,
                &body,
                alias_map.get(&row.dense_slot).map_or(&[], Vec::as_slice),
                pol,
            )?;
            write_0600(&full, md.as_bytes(), false)?;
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
fn glob_match(pat: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pat.chars().collect(), text.chars().collect());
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
    let (mut f, mut in_f, mut out, mut ins) = (None, false, Vec::new(), false);
    for line in body.lines() {
        let tr = line.trim();
        if !step_fence(tr, &mut f) && f.is_none() {
            if tr.ends_with("gbrain:facts:begin -->") {
                in_f = true;
            } else if in_f && tr.ends_with("gbrain:facts:end -->") && !ins {
                out.push(row.to_owned());
                (ins, in_f) = (true, false);
            }
        }
        out.push(line.to_owned());
    }
    if ins {
        format!("{}\n", out.join("\n"))
    } else {
        format!(
            "{}\n\n## Facts\n\n{F_BEGIN}\n{F_HDR}\n{row}\n{F_END}\n",
            body.trim_end()
        )
    }
}
fn strike_facts(body: &str, target: &str, reason: &str) -> (String, u32) {
    let (tfp, ttoks) = (
        normalize_claim_fingerprint(target),
        tokenize_text(target).into_iter().collect::<HashSet<_>>(),
    );
    let why = if reason.trim().is_empty() {
        "user_requested".into()
    } else {
        sanitize_fact_cell(reason)
    };
    let (mut f, mut in_f, mut count, mut out) = (None, false, 0_u32, Vec::new());
    for line in body.lines() {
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
                let hit = c.len() >= 10
                    && c[0].parse::<u32>().is_ok()
                    && !c[1].starts_with("~~")
                    && (c[1].contains(target)
                        || (!tfp.is_empty() && normalize_claim_fingerprint(&c[1]).contains(&tfp))
                        || (!ttoks.is_empty()
                            && ttoks.is_subset(&tokenize_text(&c[1]).into_iter().collect())));
                if hit {
                    count += 1;
                    let h = format!(
                        "{:x}",
                        Sha256::digest(normalize_claim_fingerprint(&c[1]).as_bytes())
                    );
                    (c[1], c[9]) = (
                        format!("~~[withdrawn:{}]~~", &h[..16]),
                        format!("forgotten: {why}"),
                    );
                    out.push(format!("| {} |", c.join(" | ")));
                    continue;
                }
            }
        }
        out.push(line.into());
    }
    (
        format!(
            "{}{}",
            out.join("\n"),
            if body.ends_with('\n') { "\n" } else { "" }
        ),
        count,
    )
}
fn unlink_wikilinks(body: &str, fsrc: &Ns, tsrc: &Ns, tslug: &Sl) -> String {
    let (mut out, mut rest) = (String::with_capacity(body.len()), body);
    while let Some(s) = rest.find("[[") {
        out.push_str(&rest[..s]);
        let after = &rest[s + 2..];
        let Some(e) = after.find("]]") else {
            out.push_str("[[");
            rest = after;
            break;
        };
        let inner = &after[..e];
        let (rt, label) = inner.split_once('|').unwrap_or((inner, inner));
        let (ls, lsl) = rt
            .split('#')
            .next()
            .unwrap_or(rt)
            .trim()
            .split_once(':')
            .unwrap_or((fsrc.as_str(), rt.split('#').next().unwrap_or(rt).trim()));
        if ls == tsrc.as_str() && lsl.eq_ignore_ascii_case(tslug.as_str()) {
            out.push_str(label.trim());
        } else {
            let _ = write!(out, "[[{inner}]]");
        }
        rest = &after[e + 2..];
    }
    out.push_str(rest);
    out
}
fn ystr(s: &str) -> Res<String> {
    serde_json::to_string(s).map_err(|e| Error::io("yaml quote", e.to_string()))
}
fn render_md(m: &PageMetaRow, body: &str, aliases: &[String], pol: &PolicyKey) -> Res<String> {
    let mut fm = String::from("---\n");
    for (k, v) in [
        ("slug", m.slug.as_str()),
        ("source", m.source_id.as_str()),
        ("type", m.page_type.as_str()),
        ("title", m.title.as_str()),
    ] {
        let _ = writeln!(fm, "{k}: {}", ystr(v)?);
    }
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
    let stripped = body
        .strip_prefix("---\n")
        .or_else(|| body.strip_prefix("---\r\n"))
        .and_then(|r| {
            let mut off = 0;
            for line in r.split_inclusive('\n') {
                off += line.len();
                if matches!(line.trim(), "---" | "...") {
                    return Some(r[off..].trim_start_matches(['\r', '\n']));
                }
            }
            None
        })
        .unwrap_or(body);
    let _ = writeln!(fm, "---\n\n{}", stripped.trim_end_matches('\n'));
    Ok(fm)
}
