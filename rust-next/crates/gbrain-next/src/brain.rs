//! Embedded `Brain` facade with compile-time `LocalHandle` and `RemoteHandle` trust boundaries.

use std::collections::HashSet;
use std::fmt::{self, Write as _};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use gbrain_next_domain::{
    ABI_VERSION, AbiInfo, AccessScope, BackendKind, CallerAccess, ChunkId, DoctorCheck,
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, HandleTrustCeiling, KernelError, LocalAuthority,
    NativeCounters, PageId, PageSlug, PolicyCaps, RemoteExecutionGuard, RequestId,
    SCHEMA_FORMAT_VERSION, SafeText, SourceNamespace, TimestampUs, WireCallerAccess,
    compare_timestamp_tie_bytes, normalize_alias, normalize_claim_fingerprint,
    wire_schema_fingerprint,
};
use gbrain_next_index::{
    CompactionReceipt, DEFAULT_TARGET_CHUNK_WORDS, IngestOptions, IngestReport, LexicalIndex,
    SearchRequest, SearchResponse, ingest_markdown_dir, parse_document, parse_facts_fence,
    tokenize_text,
};
use gbrain_next_storage::{
    ALIASES, CHUNKS, ChunkWriteInput, CommitReceipt, DurabilityMode, IntegritySummary, LinkRow,
    LinkWriteInput, OpenMode, PAGE_META, POLICY_SETS, PageMetaRow, PageWriteInput, PolicyKey,
    STORE_FILE_NAME, Storage, StorageError, WriteBatch, WriteOp, now_utc_us,
};
use redb::{Builder, ConcurrencyMode, ReadTransaction, ReadableDatabase, ReadableTable};

use crate::error::Error;
use crate::options::OpenOptions;
use crate::types::{
    AliasMatch, BacklinkEntry, BrainDoctorReport, DeleteMode, DeleteReceipt, ExportReport,
    ForgetReceipt, PageDocument, PageSlice, PutPageReceipt, PutPageRequest, RememberReceipt,
    ResolvedAlias, WriteRequestReceipt,
};

type Res<T> = Result<T, Error>;
const F_BEGIN: &str = "<!--- gbrain:facts:begin -->";
const F_END: &str = "<!--- gbrain:facts:end -->";
const F_HDR: &str = "| # | Fact | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|";
const FACT_KINDS: &[&str] = &["event", "preference", "commitment", "belief", "fact"];

mod sealed {
    pub trait Sealed {}
}

/// Sealed trait defining compile-time trust boundary behavior for [`ScopedBrain`].
pub trait TrustBoundary: sealed::Sealed + Clone + Send + Sync {
    /// Builds the fail-closed [`AccessScope`] enforced inside storage and index.
    fn access_scope(&self) -> AccessScope;
    /// True iff untrusted/remote (enables remote path redaction and safe-chunk filtering).
    fn is_remote(&self) -> bool;
}

/// Compile-time witness for trusted local operations (private field prevents forging).
#[derive(Clone)]
pub struct LocalTrust {
    authority: LocalAuthority,
}
impl sealed::Sealed for LocalTrust {}
impl TrustBoundary for LocalTrust {
    fn access_scope(&self) -> AccessScope {
        let c = PolicyCaps::all_supported();
        AccessScope::trusted_local(&self.authority, false, false, None, c)
    }
    fn is_remote(&self) -> bool {
        false
    }
}

/// Compile-time witness for untrusted remote operations (private fields prevent widening).
#[derive(Clone)]
pub struct RemoteTrust {
    _guard: RemoteExecutionGuard,
    caller: CallerAccess,
}
impl sealed::Sealed for RemoteTrust {}
impl TrustBoundary for RemoteTrust {
    fn access_scope(&self) -> AccessScope {
        AccessScope::remote(self.caller.clone(), None, PolicyCaps::all_supported())
    }
    fn is_remote(&self) -> bool {
        true
    }
}

/// Trusted local handle exposing full local ops plus `add_alias`, `commit_batch`, `export_dir`.
pub type LocalHandle = ScopedBrain<LocalTrust>;
/// Untrusted remote handle pinned to a caller's ACL and lacking local-only filesystem methods.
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

fn with_ro<R>(dir: &Path, f: impl FnOnce(&ReadTransaction) -> Res<R>) -> Res<R> {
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
        .open(dir.join(STORE_FILE_NAME))
        .map_err(|e| Error::io("store ro", e.to_string()))?;
    let mut b = Builder::new();
    b.set_concurrency_mode(ConcurrencyMode::SingleWriter);
    let db = b
        .open_read_only_with_backend(redb::backends::FileBackend::new(file))
        .map_err(|e| Error::io("redb ro", e.to_string()))?;
    f(&db.begin_read()?)
}

fn watermarks(dir: &Path, st: &Storage) -> Res<(u64, u64)> {
    let mp = st
        .snapshot_page_state()?
        .1
        .keys()
        .copied()
        .max()
        .unwrap_or(0);
    let mc = with_ro(dir, |rx| {
        Ok(rx.open_table(CHUNKS)?.last()?.map_or(0, |(k, _)| k.value()))
    })?;
    Ok((mp.saturating_add(1), mc.saturating_add(1)))
}
fn local_auth() -> LocalAuthority {
    LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).expect("LocalFull")
}
fn now_ts() -> TimestampUs {
    TimestampUs::new(now_utc_us().max(1)).expect("utc ts")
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
        let (np, nc) = watermarks(&dir, &st)?;
        let inner = BrainInner {
            dir,
            st,
            idx,
            opts,
            next_p: AtomicU64::new(np.max(1)),
            next_c: AtomicU64::new(nc.max(1)),
            req_seq: AtomicU64::new(1),
            wlock: Mutex::new(()),
        };
        Ok(Self {
            inner: Arc::new(inner),
        })
    }
    /// Returns a trusted local handle.
    pub fn local(&self) -> LocalHandle {
        ScopedBrain {
            inner: Arc::clone(&self.inner),
            trust: LocalTrust {
                authority: local_auth(),
            },
        }
    }
    /// Returns an untrusted remote handle pinned to `caller`'s fail-closed ACL.
    pub fn remote(&self, caller: CallerAccess) -> RemoteHandle {
        ScopedBrain {
            inner: Arc::clone(&self.inner),
            trust: RemoteTrust {
                _guard: RemoteExecutionGuard::new(),
                caller,
            },
        }
    }
    /// Constructs a remote handle from a validated wire caller payload.
    pub fn remote_from_wire(&self, wire: WireCallerAccess) -> Res<RemoteHandle> {
        Ok(self.remote(CallerAccess::from_wire(wire)?))
    }
    /// Returns an anonymous remote handle (sees only public-world rows).
    pub fn remote_anonymous(&self) -> RemoteHandle {
        self.remote(CallerAccess::fail_closed_remote())
    }
    /// Brain directory path.
    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }
    /// True iff full-sync durable (`false` in `Barrier` mode).
    pub fn is_durable(&self) -> bool {
        self.inner.st.is_durable()
    }
    /// True iff poisoned after a commit/fsync fault (never calls `process::exit`).
    pub fn is_poisoned(&self) -> bool {
        self.inner.st.is_poisoned()
    }
    /// Runs watermarked compaction and reclaims trailing `store.redb` space.
    pub fn compact(&self) -> Res<CompactionReceipt> {
        self.inner.healthy()?;
        let r = self.inner.idx.compact()?;
        let _ = self.inner.st.compact()?;
        Ok(r)
    }
    /// Imports Markdown/code files from `source_dir`.
    pub fn import_dir(&self, source_dir: &Path, opts: &IngestOptions) -> Res<IngestReport> {
        self.inner.healthy()?;
        let _g = self.inner.lock();
        let rep = ingest_markdown_dir(&self.inner.idx, source_dir, opts)?;
        let _ = self.inner.idx.sync_from_storage()?;
        let (np, nc) = watermarks(&self.inner.dir, &self.inner.st)?;
        self.inner.next_p.fetch_max(np, Ordering::Relaxed);
        self.inner.next_c.fetch_max(nc, Ordering::Relaxed);
        Ok(rep)
    }
    /// Exports live visible pages to `dest_dir` as Markdown files (local-only).
    pub fn export_dir(&self, dest_dir: &Path, src: Option<&SourceNamespace>) -> Res<ExportReport> {
        self.local().export_dir(dest_dir, src)
    }
    /// Runs local diagnostics across storage and lexical index.
    pub fn doctor(&self) -> Res<BrainDoctorReport> {
        self.inner.doctor_inner(false)
    }
    /// Runs full storage integrity check.
    pub fn verify_integrity(&self) -> Res<IntegritySummary> {
        self.inner.healthy()?;
        Ok(self.inner.st.verify_integrity()?)
    }
}

impl BrainInner {
    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.wlock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn healthy(&self) -> Res<()> {
        self.st.health()?;
        Ok(())
    }
    fn req_id(&self, pfx: &str) -> Res<RequestId> {
        let seq = self.req_seq.fetch_add(1, Ordering::Relaxed);
        Ok(RequestId::new(format!("{pfx}-{}-{seq}", now_utc_us()))?)
    }
    fn policy_for(&self, r: &PageMetaRow) -> Res<PolicyKey> {
        with_ro(&self.dir, |rx| {
            match rx.open_table(POLICY_SETS)?.get(r.acl_ref.0)? {
                Some(g) => Ok(PolicyKey::decode(g.value())?),
                None => Ok(PolicyKey::public_world(r.source_id.clone())),
            }
        })
    }
    fn meta_for(&self, slot: u32) -> Res<Option<PageMetaRow>> {
        with_ro(&self.dir, |rx| {
            Ok(rx
                .open_table(PAGE_META)?
                .get(slot)?
                .map(|g| PageMetaRow::decode(g.value()))
                .transpose()?)
        })
    }
    fn aliases_for(&self, slot: u32) -> Res<Vec<String>> {
        with_ro(&self.dir, |rx| {
            let mut out = Vec::new();
            for row in rx.open_table(ALIASES)?.iter()? {
                let (k, v) = row?;
                let b = k.value();
                if b.len() >= 5 && b[b.len() - 5] == 0 && b[b.len() - 4..] == slot.to_be_bytes() {
                    out.push(String::from_utf8_lossy(v.value()).into_owned());
                }
            }
            out.sort();
            out.dedup();
            Ok(out)
        })
    }

    fn put_inner(&self, scope: &AccessScope, req: PutPageRequest) -> Res<PutPageReceipt> {
        self.healthy()?;
        if req.title.trim().is_empty() {
            return Err(Error::invalid_argument("title", "must not be empty"));
        }
        let _g = self.lock();
        let cur = match self.st.get_page_meta_by_slug(&req.source, &req.slug, scope) {
            Ok(m) => Some(m),
            Err(StorageError::NotFound) => None,
            Err(e) => return Err(e.into()),
        };
        let (rid, pid, epoch, replay, durable, cc, lc, ac) = if let Some(ref id) = req.request_id
            && let Some(rec) = self.st.get_idempotency_record(id.as_str())?
            && let Some(ref m) = cur
            && self
                .st
                .read_full_body(m.page_id, scope)
                .is_ok_and(|(_, b, _)| m.title.as_str() == req.title && b == req.body)
        {
            let lc = self.st.links_from(m.page_id, scope)?.len() as u32;
            (
                id.clone(),
                m.page_id,
                rec.committed_epoch,
                true,
                self.st.health()?.durable,
                m.chunk_count,
                lc,
                false,
            )
        } else {
            let pid = match &cur {
                Some(m) => m.page_id,
                None => PageId::new(self.next_p.fetch_add(1, Ordering::Relaxed))?,
            };
            let ts = req.updated_at_us.unwrap_or_else(now_ts);
            let policy = match req.policy_key {
                Some(p) => p,
                None => match &cur {
                    Some(m) => self.policy_for(m)?,
                    None => PolicyKey::public_world(req.source.clone()),
                },
            };
            let rel = format!("{}.md", req.slug.as_str());
            let parsed = parse_document(
                &rel,
                &req.body,
                &req.source,
                &policy,
                DEFAULT_TARGET_CHUNK_WORDS,
                ts,
            )?;
            let mut chunks = Vec::with_capacity(parsed.chunks.len());
            for (section_id, byte_start, byte_end, doc_len) in parsed.chunks {
                let chunk_id = ChunkId::new(self.next_c.fetch_add(1, Ordering::Relaxed))?;
                chunks.push(ChunkWriteInput {
                    chunk_id,
                    section_id,
                    byte_start,
                    byte_end,
                    doc_len,
                });
            }
            let (mut links, mut seen_l) = (parsed.links, HashSet::new());
            links.extend(req.extra_links);
            links.retain(|l| {
                seen_l.insert((
                    l.to_source.as_str().to_owned(),
                    l.to_slug.as_str().to_owned(),
                    l.link_type.as_str().to_owned(),
                ))
            });
            let raw_a = if !req.aliases.is_empty() {
                req.aliases
            } else if let Some(m) = &cur {
                self.aliases_for(m.dense_slot)?
            } else {
                Vec::new()
            };
            let (mut seen_a, mut aliases) = (HashSet::new(), Vec::with_capacity(raw_a.len()));
            for a in raw_a {
                let n = normalize_alias(&a);
                if !n.is_empty() && seen_a.insert(n) {
                    aliases.push(SafeText::new(a)?);
                }
            }
            let rid = match req.request_id {
                Some(id) => id,
                None => self.req_id("put")?,
            };
            let (cc, lc) = (chunks.len() as u32, links.len() as u32);
            let ptype = if req.page_type.trim().is_empty() {
                "note".into()
            } else {
                req.page_type
            };
            let up = PageWriteInput {
                page_id: pid,
                source_id: req.source.clone(),
                slug: req.slug.clone(),
                title: SafeText::new(req.title)?,
                member_owner_id: cur.as_ref().and_then(|m| m.member_owner_id.clone()),
                page_type: SafeText::new(ptype)?,
                policy,
                effective_date_us: ts,
                body: req.body,
                sections: parsed.sections,
                chunks,
                links,
                aliases,
            };
            let r = self.st.commit(&WriteBatch {
                request_id: rid.clone(),
                ops: vec![WriteOp::UpsertPage(Box::new(up))],
            })?;
            let _ = self.idx.sync_from_storage()?;
            let ist = self.idx.stats();
            let (ct, bt) = (
                self.opts.auto_compact_chunk_threshold,
                self.opts.auto_compact_bytes_threshold,
            );
            let ac = self.opts.mode == OpenMode::ReadWrite
                && ((ct > 0 && ist.pending_index_log_chunks >= ct)
                    || (bt > 0 && ist.pending_index_log_bytes >= bt));
            if ac {
                let _ = self.idx.compact()?;
            }
            (rid, pid, r.epoch, r.replayed, r.durable, cc, lc, ac)
        };
        Ok(PutPageReceipt {
            request_id: rid.as_str().into(),
            page_id: pid,
            source: req.source.as_str().into(),
            slug: req.slug.as_str().into(),
            epoch,
            idempotent_replay: replay,
            durable,
            chunk_count: cc,
            link_count: lc,
            auto_compacted: ac,
        })
    }

    fn get_inner(
        &self,
        scope: &AccessScope,
        src: &SourceNamespace,
        slug: &PageSlug,
    ) -> Res<PageDocument> {
        self.healthy()?;
        let meta = self.st.get_page_meta_by_slug(src, slug, scope)?;
        let (_, body, _) = self.st.read_full_body(meta.page_id, scope)?;
        let links = self.st.links_from(meta.page_id, scope)?;
        let aliases = self.aliases_for(meta.dense_slot)?;
        Ok(PageDocument {
            meta,
            body,
            links,
            aliases,
        })
    }

    fn doctor_inner(&self, remote: bool) -> Res<BrainDoctorReport> {
        let h = self.st.health()?;
        let is = self.idx.stats();
        let fp = wire_schema_fingerprint();
        let fp_ok = fp == EXPECTED_SCHEMA_FINGERPRINT_FNV1A;
        let dur_ok = h.durable && h.durability_mode == DurabilityMode::FullSync;
        let ck = |n: &str, ok, d: &str| DoctorCheck {
            name: n.into(),
            ok,
            detail: d.into(),
        };
        let idx_d = format!(
            "epoch={} base={} micro={}",
            is.epoch, is.base_epoch, is.micro_segments
        );
        let checks = vec![
            ck("schema_fingerprint", fp_ok, fp),
            ck(
                "durability",
                dur_ok,
                if dur_ok {
                    "full_sync durable=true"
                } else {
                    "barrier durable=false"
                },
            ),
            ck(
                "poison_state",
                !h.poisoned,
                if h.poisoned {
                    "poisoned; reopen required"
                } else {
                    "healthy"
                },
            ),
            ck("lexical_index", true, &idx_d),
        ];
        let tc = if remote {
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

impl<T: TrustBoundary> ScopedBrain<T> {
    fn scope(&self) -> AccessScope {
        self.trust.access_scope()
    }

    fn update_doc(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        rid: Option<RequestId>,
        f: impl FnOnce(&mut String, &mut Vec<String>, &mut Vec<LinkWriteInput>) -> Res<()>,
    ) -> Res<PutPageReceipt> {
        let sc = self.scope();
        let doc = self.inner.get_inner(&sc, src, slug)?;
        let (mut body, mut aliases, mut links) =
            (doc.body, doc.aliases, Vec::with_capacity(doc.links.len()));
        for l in doc.links {
            links.push(LinkWriteInput {
                link_type: l.link_type,
                to_source: l.to_source,
                to_slug: l.to_slug,
                created_at_us: l.created_at_us,
            });
        }
        f(&mut body, &mut aliases, &mut links)?;
        let pol = self.inner.policy_for(&doc.meta)?;
        let put = PutPageRequest {
            source: doc.meta.source_id,
            slug: doc.meta.slug,
            page_type: doc.meta.page_type.as_str().into(),
            title: doc.meta.title.as_str().into(),
            body,
            policy_key: Some(pol),
            aliases,
            extra_links: links,
            request_id: rid,
            updated_at_us: None,
        };
        self.inner.put_inner(&sc, put)
    }

    fn scan_ordered(
        &self,
        src: Option<&SourceNamespace>,
        inc_del: bool,
        since: Option<TimestampUs>,
        pt: Option<&str>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.inner.healthy()?;
        let sc = if inc_del && !self.trust.is_remote() {
            AccessScope::trusted_local(
                &local_auth(),
                false,
                true,
                None,
                PolicyCaps::all_supported(),
            )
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

    /// Upserts a page within the caller's trust boundary.
    pub fn put_page(&self, req: PutPageRequest) -> Res<PutPageReceipt> {
        self.inner.put_inner(&self.scope(), req)
    }

    /// Replaces a unique substring in a page body or overwrites when `old` is `None`.
    pub fn edit_page(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        old: Option<&str>,
        new_text: &str,
        rid: Option<RequestId>,
    ) -> Res<PutPageReceipt> {
        self.update_doc(src, slug, rid, |body, _, _| {
            *body = match old {
                Some(o) if body.matches(o).count() == 1 => body.replacen(o, new_text, 1),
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
                None => new_text.into(),
            };
            Ok(())
        })
    }

    /// Soft-deletes or purges a visible page (remote purge refused; local purge requires `confirm_purge`).
    pub fn delete_page(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        mode: DeleteMode,
        rid: Option<RequestId>,
    ) -> Res<DeleteReceipt> {
        self.inner.healthy()?;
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
        let _g = self.inner.lock();
        let (id, page_id, epoch, replayed, durable) = if let Some(ref id) = rid
            && let Some(rec) = self.inner.st.get_idempotency_record(id.as_str())?
        {
            (
                id.clone(),
                PageId::new(1)?,
                rec.committed_epoch,
                true,
                self.inner.st.health()?.durable,
            )
        } else {
            let pid = self
                .inner
                .st
                .get_page_meta_by_slug(src, slug, &self.scope())?
                .page_id;
            let id = match rid {
                Some(id) => id,
                None => self.inner.req_id("del")?,
            };
            let op = if purged {
                WriteOp::PurgePage { page_id: pid }
            } else {
                WriteOp::SoftDeletePage {
                    page_id: pid,
                    deleted_at_us: now_ts(),
                }
            };
            let r = self.inner.st.commit(&WriteBatch {
                request_id: id.clone(),
                ops: vec![op],
            })?;
            let _ = self.inner.idx.sync_from_storage()?;
            (id, pid, r.epoch, r.replayed, r.durable)
        };
        Ok(DeleteReceipt {
            request_id: id.as_str().into(),
            page_id,
            source: src.as_str().into(),
            slug: slug.as_str().into(),
            purged,
            epoch,
            idempotent_replay: replayed,
            durable,
        })
    }

    /// Reads a full page document if visible to this handle.
    pub fn get_page(&self, src: &SourceNamespace, slug: &PageSlug) -> Res<PageDocument> {
        self.inner.get_inner(&self.scope(), src, slug)
    }

    /// Reads a bounded slice by `slug#line=A-B`, explicit line range, or `section_id`.
    pub fn get_page_slice(
        &self,
        src: &SourceNamespace,
        spec: &str,
        lr: Option<(usize, usize)>,
        section_id: Option<u16>,
    ) -> Res<PageSlice> {
        let (raw, frag) = parse_line_frag(spec)?;
        let sc = self.scope();
        let meta = self
            .inner
            .st
            .get_page_meta_by_slug(src, &PageSlug::new(raw)?, &sc)?;
        if let Some(sid) = section_id {
            let (span, content) = self.inner.st.hydrate_section(meta.page_id, sid, &sc)?;
            let trunc = span.byte_end - span.byte_start < meta.body_len;
            return Ok(PageSlice {
                total_lines: content.lines().count(),
                truncated: trunc,
                meta,
                line_range: None,
                section_id: Some(sid),
                content,
            });
        }
        let (_, body, _) = self.inner.st.read_full_body(meta.page_id, &sc)?;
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

    /// Executes keyless BM25 lexical search with fail-closed ACL and remote static IDF.
    pub fn search(&self, req: &SearchRequest) -> Res<SearchResponse> {
        self.inner.healthy()?;
        Ok(self.inner.idx.search(req, &self.scope())?)
    }

    /// Lists visible pages with deterministic ordering (`W32`).
    pub fn list_pages(
        &self,
        src: Option<&SourceNamespace>,
        page_type: Option<&str>,
        include_deleted: bool,
        limit: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.scan_ordered(
            src,
            include_deleted,
            None,
            page_type,
            if limit == 0 { 100 } else { limit },
        )
    }

    /// Returns visible pages ordered newest-first with deterministic `W32` byte tie-breaking.
    pub fn timeline(
        &self,
        src: Option<&SourceNamespace>,
        since: Option<TimestampUs>,
        lim: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.scan_ordered(src, false, since, None, if lim == 0 { 50 } else { lim })
    }

    /// Finds visible pages matching an exact name, prefix, substring, or glob pattern.
    pub fn find_pages(
        &self,
        pattern: &str,
        src: Option<&SourceNamespace>,
        page_type: Option<&str>,
        limit: usize,
    ) -> Res<Vec<PageMetaRow>> {
        self.inner.healthy()?;
        let pat = pattern.trim().to_lowercase();
        if pat.is_empty() {
            return Err(Error::invalid_argument("pattern", "must not be empty"));
        }
        let glob = pat.contains('*') || pat.contains('?');
        let mut sc = Vec::new();
        for r in self.inner.st.scan_page_meta(&self.scope(), src, None)? {
            if page_type.is_some_and(|p| r.page_type.as_str() != p) {
                continue;
            }
            let (sl, tl) = (
                r.slug.as_str().to_lowercase(),
                r.title.as_str().to_lowercase(),
            );
            let rk = match () {
                () if glob => (glob_match(&pat, &sl) || glob_match(&pat, &tl)).then_some(1_u8),
                () if sl == pat || tl == pat => Some(0),
                () if sl.starts_with(&pat) || tl.starts_with(&pat) => Some(1),
                () if sl.contains(&pat) || tl.contains(&pat) => Some(2),
                () => None,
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
        sc.truncate(if limit == 0 { 50 } else { limit });
        Ok(sc.into_iter().map(|(_, r)| r).collect())
    }

    /// Lists visible outbound links from a page.
    pub fn links_from(&self, src: &SourceNamespace, slug: &PageSlug) -> Res<Vec<LinkRow>> {
        self.inner.healthy()?;
        let sc = self.scope();
        let meta = self.inner.st.get_page_meta_by_slug(src, slug, &sc)?;
        Ok(self.inner.st.links_from(meta.page_id, &sc)?)
    }

    /// Lists visible inbound backlinks to a target page.
    pub fn backlinks_to(&self, src: &SourceNamespace, slug: &PageSlug) -> Res<Vec<BacklinkEntry>> {
        self.inner.healthy()?;
        let (sc, mut out) = (self.scope(), Vec::new());
        for link in self.inner.st.backlinks_to(src, slug, &sc)? {
            if let Some(m) = self.inner.meta_for(link.from_slot)?
                && let Ok(from) = self.inner.st.get_page_meta(m.page_id, &sc)
            {
                out.push(BacklinkEntry { from, link });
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

    /// Adds a typed outbound link edge to a visible source page.
    pub fn add_link(
        &self,
        from_src: &SourceNamespace,
        from_slug: &PageSlug,
        to_src: Option<&SourceNamespace>,
        to_slug: &PageSlug,
        kind: &str,
        rid: Option<RequestId>,
    ) -> Res<PutPageReceipt> {
        self.mutate_link((from_src, from_slug), (to_src, to_slug), kind, rid, true)
    }

    /// Removes a typed outbound link edge from a visible source page.
    pub fn remove_link(
        &self,
        from_src: &SourceNamespace,
        from_slug: &PageSlug,
        to_src: Option<&SourceNamespace>,
        to_slug: &PageSlug,
        kind: &str,
        rid: Option<RequestId>,
    ) -> Res<PutPageReceipt> {
        self.mutate_link((from_src, from_slug), (to_src, to_slug), kind, rid, false)
    }

    fn mutate_link(
        &self,
        (from_src, from_slug): (&SourceNamespace, &PageSlug),
        (to_src, to_slug): (Option<&SourceNamespace>, &PageSlug),
        kind: &str,
        rid: Option<RequestId>,
        add: bool,
    ) -> Res<PutPageReceipt> {
        let k = kind.trim().to_owned();
        if k.is_empty() {
            return Err(Error::invalid_argument("kind", "must not be empty"));
        }
        let tgt_src = to_src.unwrap_or(from_src).clone();
        self.update_doc(from_src, from_slug, rid, |_, _, links| {
            if add {
                links.push(LinkWriteInput {
                    link_type: SafeText::new(k)?,
                    to_source: tgt_src,
                    to_slug: to_slug.clone(),
                    created_at_us: now_ts(),
                });
            } else {
                links.retain(|l| {
                    !(l.to_source == tgt_src && l.to_slug == *to_slug && l.link_type.as_str() == k)
                });
            }
            Ok(())
        })
    }

    /// Resolves a Unicode alias with explicit `W186` collision flagging.
    pub fn resolve_alias(&self, raw_alias: &str) -> Res<ResolvedAlias> {
        self.inner.healthy()?;
        if normalize_alias(raw_alias).is_empty() {
            return Err(Error::invalid_argument("alias", "must not be empty"));
        }
        let sc = self.scope();
        let lk = self.inner.st.resolve_alias(raw_alias, &sc)?;
        let mut matches = Vec::with_capacity(lk.matches.len());
        for (slot, raw) in lk.matches {
            if let Some(m) = self.inner.meta_for(slot)?
                && let Ok(v) = self.inner.st.get_page_meta(m.page_id, &sc)
            {
                matches.push(AliasMatch {
                    page_id: v.page_id,
                    source: v.source_id.as_str().into(),
                    slug: v.slug.as_str().into(),
                    title: v.title.as_str().into(),
                    raw_alias: raw.as_str().into(),
                });
            }
        }
        matches.sort_by_key(|a| (a.source.clone(), a.slug.clone()));
        Ok(ResolvedAlias {
            raw_alias: raw_alias.into(),
            normalized_alias: lk.normalized,
            collision: lk.has_collision || matches.len() > 1,
            matches,
        })
    }

    /// Appends a provenance-tagged fact to an entity page.
    pub fn remember(
        &self,
        (src, slug): (&SourceNamespace, &PageSlug),
        fact: &str,
        kind: &str,
        content_origin: &str,
        provenance: &str,
        rid: Option<RequestId>,
    ) -> Res<RememberReceipt> {
        let fact = fact.trim().replace('|', "/");
        let kind = kind.trim().to_lowercase();
        if fact.is_empty() {
            return Err(Error::invalid_argument("fact", "must not be empty"));
        }
        if !FACT_KINDS.contains(&kind.as_str()) {
            return Err(Error::invalid_argument(
                "kind",
                "must be event|preference|commitment|belief|fact",
            ));
        }
        let (fp, sc) = (normalize_claim_fingerprint(&fact), self.scope());
        let cur = match self.inner.get_inner(&sc, src, slug) {
            Ok(d) => Some(d),
            Err(e) if e.code() == "not_found" => None,
            Err(e) => return Err(e),
        };
        let mut next_n = 1_u32;
        if let Some(d) = &cur {
            for row in parse_facts_fence(&d.body, slug) {
                next_n = next_n.max(row.row_num.saturating_add(1));
                if normalize_claim_fingerprint(&row.claim) == fp {
                    if row.forgotten {
                        return Err(KernelError::FactWithdrawn {
                            message: "claim previously withdrawn".into(),
                        }
                        .into());
                    }
                    if row.active {
                        return Ok(RememberReceipt {
                            request_id: rid.map_or_else(|| "noop".into(), |r| r.as_str().into()),
                            page_id: d.meta.page_id,
                            entity_slug: slug.as_str().into(),
                            claim_fingerprint: fp,
                            kind,
                            already_present: true,
                            epoch: self.inner.st.health()?.epoch,
                        });
                    }
                }
            }
        }
        let row = format!(
            "| {next_n} | {fact} | {kind} | high | shared | notable |  |  | {} | origin={}; fp={fp} |",
            provenance.trim().replace('|', "/"),
            content_origin.trim().replace('|', "/")
        );
        let r = if cur.is_some() {
            self.update_doc(src, slug, rid, |b, _, _| {
                *b = append_fact(b, &row);
                Ok(())
            })?
        } else {
            let title = slug
                .as_str()
                .rsplit('/')
                .next()
                .unwrap_or(slug.as_str())
                .replace('-', " ");
            let body = format!("# {title}\n\n## Facts\n\n{F_BEGIN}\n{F_HDR}\n{row}\n{F_END}\n");
            let mut p = PutPageRequest::new(src.clone(), slug.clone(), title, body);
            p.page_type = "entity".into();
            p.request_id = rid;
            self.inner.put_inner(&sc, p)?
        };
        Ok(RememberReceipt {
            request_id: r.request_id,
            page_id: r.page_id,
            entity_slug: slug.as_str().into(),
            claim_fingerprint: fp,
            kind,
            already_present: false,
            epoch: r.epoch,
        })
    }

    /// Withdraws active facts matching `claim` from an entity page.
    pub fn forget(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        claim: &str,
        reason: &str,
        rid: Option<RequestId>,
    ) -> Res<ForgetReceipt> {
        let tgt = claim.trim();
        if tgt.is_empty() {
            return Err(Error::invalid_argument("claim", "must not be empty"));
        }
        let mut withdrawn_count = 0;
        let r = self.update_doc(src, slug, rid, |b, _, _| {
            let (nb, n) = strike_facts(b, tgt, reason);
            *b = nb;
            withdrawn_count = n;
            Ok(())
        })?;
        Ok(ForgetReceipt {
            request_id: r.request_id, entity_slug: slug.as_str().into(), withdrawn_count, epoch: r.epoch,
            erasure_note: "Withdrawn from active memory; history, source files, and backups are not physically erased.".into(),
        })
    }

    /// Inspects durable idempotency state for `request_id`.
    pub fn write_request(&self, req_id: &str) -> Res<WriteRequestReceipt> {
        self.inner.healthy()?;
        if req_id.trim().is_empty() {
            return Err(Error::invalid_argument("request_id", "must not be empty"));
        }
        let rec = self.inner.st.get_idempotency_record(req_id)?;
        Ok(WriteRequestReceipt {
            request_id: req_id.into(),
            status: if rec.is_some() {
                "committed"
            } else {
                "not_found"
            }
            .into(),
            epoch: rec.as_ref().map(|r| r.committed_epoch),
            payload_sha256: rec.as_ref().map(|r| {
                r.request_sha256
                    .iter()
                    .fold(String::with_capacity(64), |mut s, b| {
                        let _ = write!(s, "{b:02x}");
                        s
                    })
            }),
            committed_at_us: rec.and_then(|r| TimestampUs::new(r.created_at_us.max(1)).ok()),
        })
    }

    /// Runs scoped diagnostics (scrubbed when `RemoteHandle`).
    pub fn doctor(&self) -> Res<BrainDoctorReport> {
        self.inner.doctor_inner(self.trust.is_remote())
    }
}

impl LocalHandle {
    /// Adds a Unicode-normalized alias to an existing page (local-only).
    pub fn add_alias(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        alias: &str,
        rid: Option<RequestId>,
    ) -> Res<PutPageReceipt> {
        let norm = normalize_alias(alias);
        if norm.is_empty() {
            return Err(Error::invalid_argument("alias", "must not be empty"));
        }
        self.update_doc(src, slug, rid, |_, aliases, _| {
            if !aliases.iter().any(|a| normalize_alias(a) == norm) {
                aliases.push(alias.into());
            }
            Ok(())
        })
    }
    /// Commits a raw `WriteBatch` directly (local-only).
    pub fn commit_batch(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        self.inner.healthy()?;
        let _g = self.inner.lock();
        let r = self.inner.st.commit(batch)?;
        let _ = self.inner.idx.sync_from_storage()?;
        Ok(r)
    }
    /// Exports live pages as Markdown files with path-traversal protection (local-only).
    pub fn export_dir(&self, dest: &Path, src: Option<&SourceNamespace>) -> Res<ExportReport> {
        self.inner.healthy()?;
        fs::create_dir_all(dest)?;
        let (sc, mut pages, mut bytes) = (self.scope(), 0, 0);
        for row in self.inner.st.scan_page_meta(&sc, src, None)? {
            let doc = self.inner.get_inner(&sc, &row.source_id, &row.slug)?;
            let full = dest.join(safe_export_rel(
                doc.meta.source_id.as_str(),
                doc.meta.slug.as_str(),
            )?);
            if let Some(p) = full.parent() {
                fs::create_dir_all(p)?;
            }
            let md = render_md(&doc);
            fs::write(&full, md.as_bytes())?;
            pages += 1;
            bytes += md.len() as u64;
        }
        Ok(ExportReport {
            pages_exported: pages,
            bytes_written: bytes,
        })
    }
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
    fn gm(p: &[u8], t: &[u8]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some(b'*'), _) => gm(&p[1..], t) || (!t.is_empty() && gm(p, &t[1..])),
            (Some(b'?'), Some(_)) => gm(&p[1..], &t[1..]),
            (Some(a), Some(b)) if a == b => gm(&p[1..], &t[1..]),
            _ => false,
        }
    }
    gm(pat.as_bytes(), text.as_bytes())
}
fn append_fact(body: &str, row: &str) -> String {
    if let (Some(b), Some(e)) = (body.find(F_BEGIN), body.find(F_END))
        && b < e
    {
        let nl = if body[..e].ends_with('\n') { "" } else { "\n" };
        return format!("{}{nl}{row}\n{}", &body[..e], &body[e..]);
    }
    format!(
        "{}\n\n## Facts\n\n{F_BEGIN}\n{F_HDR}\n{row}\n{F_END}\n",
        body.trim_end()
    )
}
fn strike_facts(body: &str, target: &str, reason: &str) -> (String, u32) {
    let tfp = normalize_claim_fingerprint(target);
    let ttoks: HashSet<_> = tokenize_text(target).into_iter().collect();
    let why = if reason.trim().is_empty() {
        "user_requested"
    } else {
        reason.trim()
    }
    .replace('|', "/");
    let (mut in_f, mut count, mut out) = (false, 0_u32, Vec::new());
    for line in body.lines() {
        let tr = line.trim();
        in_f = (in_f || tr.ends_with("gbrain:facts:begin -->"))
            && !tr.ends_with("gbrain:facts:end -->");
        if in_f && let Some(inner) = tr.strip_prefix('|').and_then(|s| s.strip_suffix('|')) {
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
                c[1] = format!("~~{}~~", c[1]);
                c[9] = format!("forgotten: {why}");
                out.push(format!("| {} |", c.join(" | ")));
                continue;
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
fn safe_export_rel(source: &str, slug: &str) -> Res<PathBuf> {
    let mut rel = PathBuf::from(source);
    for comp in Path::new(slug).components() {
        let Component::Normal(seg) = comp else {
            return Err(Error::invalid_argument("slug", "unsafe export path"));
        };
        rel.push(seg);
    }
    rel.set_extension("md");
    Ok(rel)
}
fn render_md(d: &PageDocument) -> String {
    let m = &d.meta;
    let al = if d.aliases.is_empty() {
        String::new()
    } else {
        format!("aliases: {:?}\n", d.aliases)
    };
    format!(
        "---\nslug: {}\nsource: {}\ntype: {}\ntitle: {:?}\n{al}---\n\n{}\n",
        m.slug.as_str(),
        m.source_id.as_str(),
        m.page_type.as_str(),
        m.title.as_str(),
        d.body.trim_end_matches('\n')
    )
}
