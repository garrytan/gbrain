//! Integration contract suite for `gbrain-next-storage`.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;

use gbrain_next_domain::{
    AccessScope, CallerAccess, ChunkId, ErrorClass, FolderCoverage, HandleTrustCeiling,
    IncompleteReason, KernelError, LocalAuthority, MemberId, PageId, PageReaders, PageSlug,
    PolicyCaps, Principal, RemotePolicy, RequestId, SafeText, SideEffects, SourceNamespace,
    TimestampUs, WireCallerAccess,
};
use gbrain_next_storage::{
    BatchReceipt, BatchReceiptStatus, ChunkWriteInput, Decoder, DurabilityMode,
    ExtractionLedgerRow, ExtractionStatus, LinkWriteInput, MAX_BATCH_OPS, META_KEY_FORMAT,
    META_SCHEMA, OpenMode, OpenOptions, PageWriteInput, PoisonRecord, PolicyKey, STORE_FILE_NAME,
    SectionSpan, SourceManifestRow, Storage, StorageError, StorageHooks, StoreFormatMeta,
    StoreUnreadableReason, WriteBatch, WriteOp, hydrate_body_section,
};

fn src(s: &str) -> SourceNamespace {
    SourceNamespace::new(s).unwrap()
}
fn slug(s: &str) -> PageSlug {
    PageSlug::new(s).unwrap()
}
fn txt(s: &str) -> SafeText {
    SafeText::new(s).unwrap()
}
fn pid(n: u64) -> PageId {
    PageId::new(n).unwrap()
}
fn cid(n: u64) -> ChunkId {
    ChunkId::new(n).unwrap()
}
fn req(s: &str) -> RequestId {
    RequestId::new(s).unwrap()
}
fn ts(n: i64) -> TimestampUs {
    TimestampUs::new(n).unwrap()
}
fn local_scope() -> AccessScope {
    let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    AccessScope::trusted_local(&auth, false, false, None, PolicyCaps::default())
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "gbrain-next-storage-{name}-{}-{}",
        std::process::id(),
        gbrain_next_storage::now_utc_us()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn page_input(id: u64, source: &str, sl: &str, body: &str, policy: PolicyKey) -> PageWriteInput {
    PageWriteInput {
        page_id: pid(id),
        source_id: src(source),
        slug: slug(sl),
        title: txt(&format!("Title {id}")),
        member_owner_id: None,
        page_type: txt("note"),
        policy,
        effective_date_us: ts(1_700_000_000_000_000 + id.cast_signed()),
        body: body.to_owned(),
        sections: Vec::new(),
        chunks: Vec::new(),
        links: Vec::new(),
        aliases: Vec::new(),
    }
}

fn remote_scope(wire: WireCallerAccess) -> AccessScope {
    AccessScope::remote(
        CallerAccess::from_wire(wire).unwrap(),
        None,
        PolicyCaps::default(),
    )
}

#[test]
fn t01_split_page_meta_cold_open_zero_decompression_and_h4_single_section() {
    let dir = temp_dir("split-h4");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");

    // Build 20 pages, including an H4 >= 26 KiB multi-section page with buried needle in section 6.
    let mut sections = Vec::new();
    let mut body = String::new();
    for sec in 0_u16..8 {
        let start = body.len() as u32;
        if sec == 6 {
            body.push_str(
                "## Buried Section 6
needle-h4-token-9911-exact ",
            );
            body.push_str(&"padding-text-".repeat(300));
        } else {
            let _ = writeln!(body, "## Section {sec}");
            body.push_str(&"filler-paragraph-content ".repeat(160));
        }
        sections.push(SectionSpan {
            section_id: sec,
            byte_start: start,
            byte_end: body.len() as u32,
        });
    }
    assert!(
        body.len() >= 26_000,
        "H4 body must be >= 26 KiB, got {}",
        body.len()
    );
    let needle_off = body.find("needle-h4-token-9911-exact").unwrap() as u32;
    let mut batch = WriteBatch::new(req("req-h4-seed"));
    for i in 1_u64..=20 {
        let mut p = page_input(
            i,
            "notes",
            &format!("doc/{i:02}"),
            &body,
            PolicyKey::public_world(s.clone()),
        );
        p.sections = sections.clone();
        if i == 7 {
            p.chunks = vec![ChunkWriteInput {
                chunk_id: cid(7001),
                section_id: 6,
                byte_start: needle_off,
                byte_end: needle_off + "needle-h4-token-9911-exact".len() as u32,
                doc_len: 4,
            }];
        }
        batch = batch.push(WriteOp::UpsertPage(Box::new(p)));
    }
    let receipt = st.commit(&batch).unwrap();
    assert_eq!(receipt.epoch, 1);
    assert!(receipt.durable);
    st.close().unwrap();

    // Cold reopen: PAGE_META scan MUST perform ZERO PAGE_BODIES reads or decompressions.
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let rows = st.scan_page_meta(&local_scope(), Some(&s), None).unwrap();
    assert_eq!(rows.len(), 20);
    let stats = st.io_stats();
    assert_eq!(stats.page_meta_scans, 1);
    assert_eq!(
        stats.body_reads, 0,
        "PAGE_META scan must never read PAGE_BODIES"
    );
    assert_eq!(
        stats.body_sections_decompressed, 0,
        "PAGE_META scan must decompress 0 sections"
    );

    // H4 single-section hydration: ONLY section 6 is decompressed out of 8 sections.
    let (span, text) = st.hydrate_section(pid(7), 6, &local_scope()).unwrap();
    assert_eq!(span.section_id, 6);
    assert!(text.contains("needle-h4-token-9911-exact"));
    let stats = st.io_stats();
    assert_eq!(stats.body_reads, 1);
    assert_eq!(
        stats.body_sections_decompressed, 1,
        "H4 must decompress only 1 section"
    );

    // Chunk hydration slices exact bytes from section 6 with 1 section decode.
    st.reset_io_stats();
    let (meta, chunk, slice) = st.hydrate_chunk(cid(7001), &local_scope()).unwrap();
    assert_eq!(meta.page_id, pid(7));
    assert_eq!(chunk.section_id, 6);
    assert_eq!(slice, "needle-h4-token-9911-exact");
    assert_eq!(st.io_stats().body_sections_decompressed, 1);

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t02_policy_sets_dedup_and_full_19_field_caller_access_and_gbra575() {
    let dir = temp_dir("acl-policy");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("work");
    let p_public = PolicyKey::public_world(s.clone());
    let mut p_private = PolicyKey::public_world(s.clone());
    p_private.is_private = true;
    let mut p_alice = PolicyKey::public_world(s.clone());
    p_alice.page_readers = PageReaders::AllowList(vec![Principal::new("member:alice").unwrap()]);

    let mut batch = WriteBatch::new(req("req-acl-1"));
    for i in 1_u64..=30 {
        batch = batch.push(WriteOp::UpsertPage(Box::new(page_input(
            i,
            "work",
            &format!("pub/p-{i:02}"),
            "public body",
            p_public.clone(),
        ))));
    }
    let mut priv_page = page_input(40, "work", "secret/plan", "private body", p_private.clone());
    priv_page.links = vec![LinkWriteInput {
        link_type: txt("references"),
        to_source: s.clone(),
        to_slug: slug("pub/p-01"),
        created_at_us: ts(100),
    }];
    batch = batch.push(WriteOp::UpsertPage(Box::new(priv_page)));

    let alice_member = page_input(
        41,
        "work",
        "memory/members/alice",
        "alice profile",
        p_alice.clone(),
    );
    batch = batch.push(WriteOp::UpsertPage(Box::new(alice_member)));

    let mut alice_owned = page_input(
        42,
        "work",
        "notes/alice-diary",
        "alice private note",
        p_alice.clone(),
    );
    alice_owned.member_owner_id = Some(MemberId::new("alice").unwrap());
    batch = batch.push(WriteOp::UpsertPage(Box::new(alice_owned)));

    let shared_restricted = page_input(
        43,
        "work",
        "notes/team-restricted",
        "team restricted body",
        p_alice.clone(),
    );
    batch = batch.push(WriteOp::UpsertPage(Box::new(shared_restricted)));
    st.commit(&batch).unwrap();

    // O(unique policies): 34 pages share only 3 deduplicated POLICY_SETS entries!
    assert_eq!(st.health().unwrap().policy_count, 3);

    // Verified remote owner Bob with owner_reads_restricted=true + folder_coverage excluding "pub/".
    let bob_wire = WireCallerAccess {
        identity: vec![Principal::new("member:bob").unwrap()],
        owner: true,
        lineage: true,
        owner_reads_restricted: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("bob").unwrap()),
            owner_reads_restricted: true,
            ..RemotePolicy::default()
        }),
        folder_coverage: vec![FolderCoverage {
            source_id: txt("work"),
            prefix: txt("pub/"),
        }],
        ..WireCallerAccess::default()
    };
    let bob = remote_scope(bob_wire);

    let bob_pages = st.scan_page_meta(&bob, Some(&s), None).unwrap();
    let bob_ids: BTreeSet<u64> = bob_pages.iter().map(|r| r.page_id.get()).collect();
    assert!(
        bob_ids.contains(&43),
        "verified owner bob with owner_reads_restricted MUST read non-member restricted page 43"
    );
    assert!(
        !bob_ids.contains(&1),
        "folder_coverage pub/ must exclude page 1"
    );
    assert!(
        !bob_ids.contains(&41),
        "memory/members/alice prefix inference blocks owner bob"
    );
    assert!(
        !bob_ids.contains(&42),
        "explicit member_owner_id guard blocks owner_reads_restricted on alice-owned page 42"
    );
    assert_eq!(
        st.get_page_meta(pid(41), &local_scope())
            .unwrap()
            .member_owner_id
            .as_ref()
            .map(MemberId::as_str),
        Some("alice")
    );

    // GBRA-575: non-owner Carol with private_readable_sources=["work"] but NOT private_fact_sources!
    let carol_wire = WireCallerAccess {
        identity: vec![Principal::new("member:carol").unwrap()],
        private_readable_sources: vec![s.clone()],
        ..WireCallerAccess::default()
    };
    let carol = remote_scope(carol_wire);
    assert!(st.get_page_meta(pid(40), &carol).is_ok());
    assert!(!st.allows_fact_for_page(pid(40), &carol).unwrap());

    // Hidden pages return opaque NotFound identical to nonexistent pages (no existence oracle).
    assert_eq!(st.get_page_meta(pid(42), &bob), Err(StorageError::NotFound));
    assert_eq!(
        st.get_page_meta(pid(999_999), &bob),
        Err(StorageError::NotFound)
    );

    // Unprivileged remote caller sees ZERO backlinks from private page 40 to pub/p-01.
    let guest_wire = WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        ..WireCallerAccess::default()
    };
    let guest = remote_scope(guest_wire);
    assert_eq!(
        st.backlinks_to(&s, &slug("pub/p-01"), &guest)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        st.backlinks_to(&s, &slug("pub/p-01"), &local_scope())
            .unwrap()
            .len(),
        1
    );

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t03_w32_byte_order_slugs_and_w186_unicode_alias_collisions() {
    let dir = temp_dir("w32-w186");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("kb");
    let slugs = ["b/item", "a_item", "a-item", "a/é", "a/z", "ab/item"];
    let mut batch = WriteBatch::new(req("req-w32"));
    for (idx, sl) in slugs.iter().enumerate() {
        let mut p = page_input(
            (idx + 1) as u64,
            "kb",
            sl,
            "body",
            PolicyKey::public_world(s.clone()),
        );
        if idx == 0 {
            p.aliases = vec![txt("Café  Alpha"), txt("Unique-Handle")];
        }
        if idx == 1 {
            let nfd = format!("cafe{} alpha", '\u{0301}');
            p.aliases = vec![txt(&nfd)];
        }
        batch = batch.push(WriteOp::UpsertPage(Box::new(p)));
    }
    st.commit(&batch).unwrap();

    // W32: deterministic UTF-8 byte order regardless of ICU/en_US locale!
    let got: Vec<String> = st
        .scan_page_meta(&local_scope(), Some(&s), None)
        .unwrap()
        .into_iter()
        .map(|r| r.slug.as_str().to_owned())
        .collect();
    let mut expected: Vec<String> = slugs.iter().map(|s| (*s).to_owned()).collect();
    expected.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    assert_eq!(got, expected);

    // W186: Unicode alias normalization flags collisions explicitly.
    let coll = st.resolve_alias("  CAFÉ alpha ", &local_scope()).unwrap();
    assert!(
        coll.has_collision,
        "W186 must flag multi-page normalized alias collision"
    );
    assert_eq!(coll.matches.len(), 2);

    let uniq = st.resolve_alias("unique-handle", &local_scope()).unwrap();
    assert!(!uniq.has_collision);
    assert_eq!(uniq.matches.len(), 1);

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t04_w34_interrupted_multibatch_and_axis2_two_axis_completeness() {
    let dir = temp_dir("w34-axes");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("crm");

    // W34: 101-mention source split into 3 batches; batch 1 FAILS while batch 0 & 2 commit.
    let mk_rec = |idx, status| {
        WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-101"),
            batch_index: idx,
            expected_batches: 3,
            item_count: if idx == 2 { 1 } else { 50 },
            status,
            recorded_at_us: ts(1000 + i64::from(idx)),
        })
    };
    let b1 = WriteBatch::new(req("req-w34-1"))
        .push(mk_rec(0, BatchReceiptStatus::Committed))
        .push(mk_rec(1, BatchReceiptStatus::Failed))
        .push(mk_rec(2, BatchReceiptStatus::Committed))
        .push(WriteOp::UpdateSourceManifest(SourceManifestRow {
            source_id: s.clone(),
            expected_docs: 2,
            updated_at_us: ts(1000),
        }))
        .push(WriteOp::RecordExtractionStatus(ExtractionLedgerRow {
            source_id: s.clone(),
            doc_id: txt("d1"),
            status: ExtractionStatus::Extracted,
            updated_at_us: ts(1001),
            detail: None,
        }))
        .push(WriteOp::RecordExtractionStatus(ExtractionLedgerRow {
            source_id: s.clone(),
            doc_id: txt("d2"),
            status: ExtractionStatus::Extracted,
            updated_at_us: ts(1002),
            detail: None,
        }));
    st.commit(&b1).unwrap();

    let axes = st.compute_completeness(std::slice::from_ref(&s)).unwrap();
    assert!(
        !axes.structured_index_complete,
        "W34: failed batch MUST keep Axis 1 incomplete"
    );
    assert!(
        axes.originating_corpus_complete,
        "Axis 2 is complete independently"
    );
    assert!(
        axes.incomplete_reasons
            .contains(&IncompleteReason::InterruptedPagination)
    );

    // Recover batch 1 -> Axis 1 becomes complete; mark doc d2 Failed -> Axis 2 becomes incomplete!
    let b2 = WriteBatch::new(req("req-w34-2"))
        .push(mk_rec(1, BatchReceiptStatus::Committed))
        .push(WriteOp::RecordExtractionStatus(ExtractionLedgerRow {
            source_id: s.clone(),
            doc_id: txt("d2"),
            status: ExtractionStatus::Failed,
            updated_at_us: ts(2000),
            detail: Some(txt("parse error")),
        }));
    st.commit(&b2).unwrap();

    let axes = st.compute_completeness(std::slice::from_ref(&s)).unwrap();
    assert!(axes.structured_index_complete);
    assert!(!axes.originating_corpus_complete);
    assert!(
        axes.incomplete_reasons
            .contains(&IncompleteReason::IncompleteCorpusExtraction)
    );

    // Fix doc d2 -> both axes complete!
    let b3 = WriteBatch::new(req("req-w34-3")).push(WriteOp::RecordExtractionStatus(
        ExtractionLedgerRow {
            source_id: s.clone(),
            doc_id: txt("d2"),
            status: ExtractionStatus::Extracted,
            updated_at_us: ts(3000),
            detail: None,
        },
    ));
    st.commit(&b3).unwrap();
    assert!(
        st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .is_complete()
    );

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t05_write_overlay_caps_atomic_idempotency_and_index_log() {
    let dir = temp_dir("overlay-idem");
    let opts = OpenOptions {
        max_idempotency_keys: 3,
        ..OpenOptions::default()
    };
    let st = Storage::open(&dir, opts).unwrap();
    let s = src("notes");

    // Empty batch & > MAX_BATCH_OPS rejected fail-closed.
    assert!(matches!(
        st.commit(&WriteBatch::new(req("empty"))),
        Err(StorageError::InvalidArgument { .. })
    ));
    let mut too_many = WriteBatch::new(req("over-64"));
    for i in 1..=(MAX_BATCH_OPS as u64 + 1) {
        too_many = too_many.push(WriteOp::UpsertPage(Box::new(page_input(
            i,
            "notes",
            &format!("p/{i}"),
            "x",
            PolicyKey::public_world(s.clone()),
        ))));
    }
    assert!(matches!(
        st.commit(&too_many),
        Err(StorageError::BatchLimitExceeded { .. })
    ));

    // Atomic same-tx idempotency replay vs payload conflict!
    let b1 = WriteBatch::new(req("k-1")).push(WriteOp::UpsertPage(Box::new(page_input(
        1,
        "notes",
        "p/1",
        "hello",
        PolicyKey::public_world(s.clone()),
    ))));
    let r1 = st.commit(&b1).unwrap();
    assert!(!r1.replayed && r1.epoch == 1);
    let r1_replay = st.commit(&b1).unwrap();
    assert!(r1_replay.replayed && r1_replay.epoch == 1);

    let b1_diff = WriteBatch::new(req("k-1")).push(WriteOp::UpsertPage(Box::new(page_input(
        1,
        "notes",
        "p/1",
        "DIFFERENT",
        PolicyKey::public_world(s.clone()),
    ))));
    assert!(matches!(
        st.commit(&b1_diff),
        Err(StorageError::Conflict { .. })
    ));

    // Bounded FIFO retention (cap = 3) + INDEX_LOG monotonic progression + prune.
    for i in 2_u64..=5 {
        let b = WriteBatch::new(req(&format!("k-{i}"))).push(WriteOp::UpsertPage(Box::new(
            page_input(
                i,
                "notes",
                &format!("p/{i}"),
                "body",
                PolicyKey::public_world(s.clone()),
            ),
        )));
        st.commit(&b).unwrap();
    }
    assert_eq!(st.health().unwrap().idempotency_count, 3);
    assert!(st.get_idempotency_record("k-1").unwrap().is_none());
    assert!(st.get_idempotency_record("k-5").unwrap().is_some());

    let log = st.read_index_log_since(0).unwrap();
    assert_eq!(log.len(), 5);
    assert_eq!(st.prune_index_log_up_to(3).unwrap(), 3);
    assert_eq!(st.read_index_log_since(0).unwrap().len(), 2);

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t06_format_v1_fence_flock_lock_and_readonly_snapshot() {
    let dir = temp_dir("fence-lock");
    let writer = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");
    writer
        .commit(
            &WriteBatch::new(req("r1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "notes",
                "p/1",
                "v1",
                PolicyKey::public_world(s.clone()),
            )))),
        )
        .unwrap();

    // Second ReadWrite fails immediately with rust_store_locked!
    let lock_err = Storage::open(&dir, OpenOptions::default()).unwrap_err();
    assert_eq!(lock_err.code(), "rust_store_locked");
    assert!(lock_err.error_mapping().retryable);

    // Concurrent ReadOnly succeeds and refuses writes with sqlstate 25006.
    let ro = Storage::open(
        &dir,
        OpenOptions {
            mode: OpenMode::ReadOnly,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    assert_eq!(
        ro.get_page_meta(pid(1), &local_scope())
            .unwrap()
            .slug
            .as_str(),
        "p/1"
    );
    let ro_err = ro
        .commit(&WriteBatch::new(req("r2")).push(WriteOp::PurgePage { page_id: pid(1) }))
        .unwrap_err();
    assert_eq!(ro_err.error_mapping().sqlstate.as_deref(), Some("25006"));
    ro.close().unwrap();
    writer.close().unwrap();

    // Tamper META_SCHEMA["format"] to v99 -> Storage::open fails closed!
    {
        let db = redb::Database::open(dir.join(STORE_FILE_NAME)).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut m = tx.open_table(META_SCHEMA).unwrap();
            let v99 = StoreFormatMeta {
                format_version: 99,
                created_at_us: 1,
            }
            .encode();
            m.insert(META_KEY_FORMAT, v99.as_slice()).unwrap();
        }
        tx.commit().unwrap();
    }
    let err = Storage::open(&dir, OpenOptions::default()).unwrap_err();
    assert!(matches!(
        err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::UnsupportedFormatVersion,
            ..
        }
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[derive(Debug)]
struct EnotsupHooks {
    inner: gbrain_next_storage::OsStorageHooks,
    reject_probe: AtomicBool,
}
impl StorageHooks for EnotsupHooks {
    fn probe_full_sync(&self) -> io::Result<()> {
        if self.reject_probe.load(Ordering::Relaxed) {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "simulated ENOTSUP",
            ))
        } else {
            self.inner.probe_full_sync()
        }
    }
    fn evict_page_cache(&self) -> io::Result<()> {
        self.inner.evict_page_cache()
    }
    fn has_poison_marker(&self) -> io::Result<bool> {
        self.inner.has_poison_marker()
    }
    fn write_poison_artifacts(&self, r: &PoisonRecord) -> io::Result<Option<PathBuf>> {
        self.inner.write_poison_artifacts(r)
    }
    fn clear_poison_marker(&self) -> io::Result<()> {
        self.inner.clear_poison_marker()
    }
    fn has_dirty_marker(&self) -> io::Result<bool> {
        self.inner.has_dirty_marker()
    }
    fn set_dirty_marker(&self) -> io::Result<()> {
        self.inner.set_dirty_marker()
    }
    fn clear_dirty_marker(&self) -> io::Result<()> {
        self.inner.clear_dirty_marker()
    }
    fn is_writer_lock_held(&self) -> bool {
        self.inner.is_writer_lock_held()
    }
    fn poison_marker_fingerprint(&self) -> io::Result<Option<String>> {
        self.inner.poison_marker_fingerprint()
    }
    fn dirty_marker_fingerprint(&self) -> io::Result<Option<String>> {
        self.inner.dirty_marker_fingerprint()
    }
    fn recovery_generation(&self) -> io::Result<u64> {
        self.inner.recovery_generation()
    }
    fn bump_recovery_generation(&self) -> io::Result<u64> {
        self.inner.bump_recovery_generation()
    }
}

#[test]
fn t07_open_durability_probe_enotsup_and_barrier_stamps_durable_false() {
    let dir = temp_dir("durability-probe");
    let hooks = Arc::new(EnotsupHooks {
        inner: gbrain_next_storage::OsStorageHooks::new(dir.clone()),
        reject_probe: AtomicBool::new(true),
    });

    // FullSync fails closed on ENOTSUP with exit_code=3 Consent (never silent downgrade!).
    let err = Storage::open_fs_with_hooks(&dir, OpenOptions::default(), hooks.clone()).unwrap_err();
    assert!(matches!(
        err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::DurabilityUnsupported,
            ..
        }
    ));
    let m = err.error_mapping();
    assert_eq!(m.class, ErrorClass::Consent);
    assert_eq!(m.exit_code, 3);

    // Explicit opt-in Barrier opens cleanly and ALWAYS stamps durable=false.
    let barrier_opts = OpenOptions {
        durability: DurabilityMode::Barrier,
        ..OpenOptions::default()
    };
    let st = Storage::open_fs_with_hooks(&dir, barrier_opts, hooks).unwrap();
    let rec = st
        .commit(
            &WriteBatch::new(req("b1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "notes",
                "p/1",
                "barrier body",
                PolicyKey::public_world(src("notes")),
            )))),
        )
        .unwrap();
    assert!(!rec.durable);
    assert_eq!(rec.durability_mode, DurabilityMode::Barrier);
    assert!(!st.health().unwrap().durable);
    st.close().unwrap();

    // Even on FullSync-capable FS, Barrier mode STILL stamps durable=false!
    let st2 = Storage::open(&dir, barrier_opts).unwrap();
    assert!(!st2.is_durable());
    assert!(!st2.health().unwrap().durable);
    st2.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t08_corrupt_varint_oom_guards_and_error_redaction() {
    // Malicious overlong/overflowing varints & giant length prefixes rejected with zero OOM/panic.
    assert!(matches!(
        Decoder::new(&[0xff; 16]).read_var_u64(),
        Err(StorageError::StoreCorrupt { .. })
    ));
    assert!(matches!(
        Decoder::new(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]).read_var_u64(),
        Err(StorageError::StoreCorrupt { .. })
    ));
    // Claim length 2^60 with only 2 trailing bytes:
    assert!(matches!(
        Decoder::new(&[
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x10, 0x41, 0x42
        ])
        .read_bytes_slice(1024 * 1024),
        Err(StorageError::StoreCorrupt { .. })
    ));
    // Corrupt PAGE_BODIES claiming 1 GiB raw size:
    assert!(matches!(
        hydrate_body_section(&[1, 0x80, 0x80, 0x80, 0x80, 0x04, 1], 0),
        Err(StorageError::StoreCorrupt { .. })
    ));

    // Secret + URL + [AGENT] marker redaction on StorageError:
    let synthetic = format!(
        "[AGENT] failed {}://{}:{}@db.example/prod {}-{}-{}",
        "postgres", "alice", "hunter99", "sk", "ant", "api03-1234567890abcdef"
    );
    let err = StorageError::io(synthetic);
    let rendered = err.to_string();
    assert!(!rendered.contains("hunter99"));
    assert!(!rendered.contains("1234567890abcdef"));
    assert!(!rendered.contains("[AGENT]"));
}

#[test]
fn t09_concurrent_readers_writer_linearizability_and_cow_budget() {
    let dir = temp_dir("concurrency-cow");
    let writer = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");
    let body = "steady-state corpus body line ".repeat(64);
    let mut seed = WriteBatch::new(req("seed-0"));
    for i in 1_u64..=32 {
        seed = seed.push(WriteOp::UpsertPage(Box::new(page_input(
            i,
            "notes",
            &format!("p/{i:02}"),
            &body,
            PolicyKey::public_world(s.clone()),
        ))));
    }
    writer.commit(&seed).unwrap();

    let start = Arc::new(Barrier::new(9));
    let done = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for _ in 0..8 {
        let (d, bar, fin) = (dir.clone(), start.clone(), done.clone());
        readers.push(thread::spawn(move || {
            let ro = Storage::open(
                &d,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
            )
            .unwrap();
            let scope = local_scope();
            bar.wait();
            let mut last_epoch = 0_u64;
            let mut reads = 0_u64;
            while !fin.load(Ordering::Acquire) || reads < 5 {
                let (ep, snap) = ro.snapshot_page_state().unwrap();
                assert!(ep >= last_epoch, "non-monotonic epoch {ep} < {last_epoch}");
                assert!(snap.len() >= 32);
                let _ = ro.scan_page_meta(&scope, None, None).unwrap();
                last_epoch = ep;
                reads += 1;
            }
            ro.close().unwrap();
        }));
    }

    start.wait();
    for round in 1_u64..=30 {
        let mut b = WriteBatch::new(req(&format!("w-{round}")));
        let target = ((round - 1) % 32) + 1;
        b = b.push(WriteOp::UpsertPage(Box::new(page_input(
            target,
            "notes",
            &format!("p/{target:02}"),
            &format!("{body} round-{round}"),
            PolicyKey::public_world(s.clone()),
        ))));
        writer.commit(&b).unwrap();
    }
    done.store(true, Ordering::Release);
    for h in readers {
        h.join().expect("reader thread panicked");
    }

    // CoW budget check after overwrites + compact(): store.redb stays compact and structurally valid.
    let _ = writer.compact().unwrap();
    let summary = writer.verify_integrity().unwrap();
    assert_eq!(summary.epoch, 31);
    assert_eq!(summary.page_count, 32);
    let file_bytes = std::fs::metadata(dir.join(STORE_FILE_NAME)).unwrap().len();
    assert!(
        file_bytes < 4 * 1024 * 1024,
        "store.redb grew unexpectedly large: {file_bytes}B"
    );

    writer.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t10_review_fixes_purge_nul_alias_limits_and_error_alignment() {
    let dir = temp_dir("review-fixes");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");

    let mut priv_pol = PolicyKey::public_world(s.clone());
    priv_pol.is_private = true;
    let mut p = page_input(10, "notes", "secret/doc", "hello full body", priv_pol);
    p.chunks = vec![ChunkWriteInput {
        chunk_id: cid(101),
        section_id: 0,
        byte_start: 0,
        byte_end: 5,
        doc_len: 1,
    }];
    p.links = vec![LinkWriteInput {
        link_type: txt("cites"),
        to_source: s.clone(),
        to_slug: slug("target/doc"),
        created_at_us: ts(42),
    }];
    p.aliases = vec![txt("PrivateAlias")];
    st.commit(&WriteBatch::new(req("p10-add")).push(WriteOp::UpsertPage(Box::new(p))))
        .unwrap();

    // Direct coverage of get_page_meta_by_slug, read_full_body, and links_from!
    let meta = st
        .get_page_meta_by_slug(&s, &slug("secret/doc"), &local_scope())
        .unwrap();
    assert_eq!(meta.page_id, pid(10));
    assert_eq!(
        st.read_full_body(pid(10), &local_scope()).unwrap().1,
        "hello full body"
    );
    assert_eq!(st.links_from(pid(10), &local_scope()).unwrap().len(), 1);

    // NUL byte in resolve_alias rejected fail-closed (zero StoreCorrupt / existence oracle).
    let guest = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        ..WireCallerAccess::default()
    });
    assert!(matches!(
        st.resolve_alias("privatealias\0", &guest),
        Err(StorageError::InvalidArgument { .. })
    ));

    // Oversized PolicyKey (>256 KiB) and oversized title (>256 KiB) rejected BEFORE commit!
    let mut huge_pol = PolicyKey::public_world(s.clone());
    huge_pol.page_readers = PageReaders::AllowList(
        (0..20_000)
            .map(|i| Principal::new(format!("member:u{i:06}")).unwrap())
            .collect(),
    );
    let huge_pol_page = page_input(11, "notes", "p/huge-pol", "x", huge_pol);
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("huge-pol")).push(WriteOp::UpsertPage(Box::new(huge_pol_page)))
        ),
        Err(StorageError::BatchLimitExceeded { .. })
    ));
    let mut huge_title_page = page_input(
        12,
        "notes",
        "p/huge-title",
        "x",
        PolicyKey::public_world(s.clone()),
    );
    huge_title_page.title = txt(&"t".repeat(300_000));
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("huge-title"))
                .push(WriteOp::UpsertPage(Box::new(huge_title_page)))
        ),
        Err(StorageError::BatchLimitExceeded { .. })
    ));

    // Negative validation: policy.source_id mismatch, duplicate slug conflict, bad BatchReceipt.
    let mismatch = page_input(
        13,
        "notes",
        "p/mis",
        "x",
        PolicyKey::public_world(src("other")),
    );
    assert!(matches!(
        st.commit(&WriteBatch::new(req("mis")).push(WriteOp::UpsertPage(Box::new(mismatch)))),
        Err(StorageError::InvalidArgument { .. })
    ));
    let dup_slug = page_input(
        14,
        "notes",
        "secret/doc",
        "x",
        PolicyKey::public_world(s.clone()),
    );
    assert!(matches!(
        st.commit(&WriteBatch::new(req("dup")).push(WriteOp::UpsertPage(Box::new(dup_slug)))),
        Err(StorageError::Conflict { .. })
    ));
    let bad_rcpt = BatchReceipt {
        source_id: s.clone(),
        run_id: txt("r0"),
        batch_index: 2,
        expected_batches: 2,
        item_count: 1,
        status: BatchReceiptStatus::Committed,
        recorded_at_us: ts(1),
    };
    assert!(matches!(
        st.commit(&WriteBatch::new(req("bad-rcpt")).push(WriteOp::RecordBatchReceipt(bad_rcpt))),
        Err(StorageError::InvalidArgument { .. })
    ));

    // WriteOp::PurgePage removes all dependent rows + indexes cleanly!
    st.commit(&WriteBatch::new(req("purge-10")).push(WriteOp::PurgePage { page_id: pid(10) }))
        .unwrap();
    assert_eq!(
        st.get_page_meta(pid(10), &local_scope()),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.hydrate_chunk(cid(101), &local_scope()),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.backlinks_to(&s, &slug("target/doc"), &local_scope())
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        st.resolve_alias("PrivateAlias", &local_scope())
            .unwrap()
            .matches
            .len(),
        0
    );
    assert_eq!(
        st.commit(
            &WriteBatch::new(req("purge-miss")).push(WriteOp::PurgePage { page_id: pid(10) })
        ),
        Err(StorageError::NotFound)
    );
    st.verify_integrity().unwrap();

    // Canonical error mapping alignment with gbrain-next-domain!
    let io_map = StorageError::IoFailure {
        message: "x".into(),
    }
    .error_mapping();
    assert_eq!(io_map.class, ErrorClass::Server);
    assert!(!io_map.retryable);
    assert_eq!(io_map.side_effects, SideEffects::Unknown);
    assert_eq!(StorageError::NotFound.error_mapping().exit_code, 1);
    assert_eq!(
        StorageError::UnauthorizedScope {
            message: "x".into()
        }
        .error_mapping()
        .class,
        ErrorClass::HostOnly
    );
    assert!(matches!(
        StorageError::from(KernelError::KernelPoisoned {
            correlation_id: "c1".into()
        }),
        StorageError::KernelPoisoned { .. }
    ));

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[derive(Debug)]
struct DirtyEioHooks(gbrain_next_storage::OsStorageHooks);
impl StorageHooks for DirtyEioHooks {
    fn probe_full_sync(&self) -> std::io::Result<()> {
        self.0.probe_full_sync()
    }
    fn evict_page_cache(&self) -> std::io::Result<()> {
        self.0.evict_page_cache()
    }
    fn has_poison_marker(&self) -> std::io::Result<bool> {
        self.0.has_poison_marker()
    }
    fn write_poison_artifacts(
        &self,
        r: &gbrain_next_storage::PoisonRecord,
    ) -> std::io::Result<Option<PathBuf>> {
        self.0.write_poison_artifacts(r)
    }
    fn clear_poison_marker(&self) -> std::io::Result<()> {
        self.0.clear_poison_marker()
    }
    fn has_dirty_marker(&self) -> std::io::Result<bool> {
        self.0.has_dirty_marker()
    }
    fn set_dirty_marker(&self) -> std::io::Result<()> {
        Err(std::io::Error::from_raw_os_error(5))
    }
    fn clear_dirty_marker(&self) -> std::io::Result<()> {
        self.0.clear_dirty_marker()
    }
    fn is_writer_lock_held(&self) -> bool {
        self.0.is_writer_lock_held()
    }
    fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
        self.0.poison_marker_fingerprint()
    }
    fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
        self.0.dirty_marker_fingerprint()
    }
    fn recovery_generation(&self) -> std::io::Result<u64> {
        self.0.recovery_generation()
    }
    fn bump_recovery_generation(&self) -> std::io::Result<u64> {
        self.0.bump_recovery_generation()
    }
}

#[test]
fn t11_pass2_review_regressions() {
    let dir = temp_dir("pass2-regressions");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");

    let mut priv_pol = PolicyKey::public_world(s.clone());
    priv_pol.is_private = true;
    let mut p = page_input(20, "notes", "pub/doc", "secret body", priv_pol);
    p.links = vec![LinkWriteInput {
        link_type: txt("cites"),
        to_source: s.clone(),
        to_slug: slug("other/doc"),
        created_at_us: ts(10),
    }];
    st.commit(&WriteBatch::new(req("p20-add")).push(WriteOp::UpsertPage(Box::new(p))))
        .unwrap();

    // 1. authorize_slot denies unauthorized remote guest AND folder_coverage on single-page reads!
    let guest = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.get_page_meta(pid(20), &guest),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.get_page_meta_by_slug(&s, &slug("pub/doc"), &guest),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.read_full_body(pid(20), &guest),
        Err(StorageError::NotFound)
    );
    assert_eq!(st.links_from(pid(20), &guest), Err(StorageError::NotFound));

    let cov_caller = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:alice").unwrap()],
        owner: true,
        owner_reads_restricted: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice").unwrap()),
            owner_reads_restricted: true,
            ..RemotePolicy::default()
        }),
        folder_coverage: vec![FolderCoverage {
            source_id: txt("notes"),
            prefix: txt("pub/"),
        }],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.get_page_meta(pid(20), &cov_caller),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.get_page_meta_by_slug(&s, &slug("pub/doc"), &cov_caller),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.read_full_body(pid(20), &cov_caller),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.links_from(pid(20), &cov_caller),
        Err(StorageError::NotFound)
    );

    // 2. Padded raw alias and duplicate raw aliases respect MAX_DECODE_STRING_BYTES / MAX_BATCH_BYTES!
    let mut padded = page_input(
        21,
        "notes",
        "p/pad",
        "ok",
        PolicyKey::public_world(s.clone()),
    );
    padded.aliases = vec![txt(&format!("a{}", " ".repeat(300_000)))];
    assert!(matches!(
        st.commit(&WriteBatch::new(req("pad-alias")).push(WriteOp::UpsertPage(Box::new(padded)))),
        Err(StorageError::BatchLimitExceeded { .. })
    ));
    let mut dup_aliases = page_input(
        22,
        "notes",
        "p/dup-a",
        "ok",
        PolicyKey::public_world(s.clone()),
    );
    dup_aliases.aliases = vec![txt("a"); 2_200_000];
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("dup-alias")).push(WriteOp::UpsertPage(Box::new(dup_aliases)))
        ),
        Err(StorageError::BatchLimitExceeded { .. })
    ));

    // 3. compact() during concurrent ReadOnly handle never poisons the ReadWrite handle!
    let ro = Storage::open(
        &dir,
        OpenOptions {
            mode: OpenMode::ReadOnly,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    let _ = ro.health().unwrap();
    assert!(st.compact().is_ok());
    assert!(!st.is_poisoned());
    assert!(
        !dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)
            .exists()
    );
    st.commit(
        &WriteBatch::new(req("after-compact")).push(WriteOp::UpsertPage(Box::new(page_input(
            23,
            "notes",
            "p/after",
            "still writable",
            PolicyKey::public_world(s.clone()),
        )))),
    )
    .unwrap();
    ro.close().unwrap();
    st.close().unwrap();

    // 4. Stale .store.redb.init is cleaned up on next ReadWrite open!
    let staging = dir.join(".store.redb.init");
    std::fs::write(&staging, b"stale staging").unwrap();
    let st2 = Storage::open(&dir, OpenOptions::default()).unwrap();
    assert!(!staging.exists());
    assert_eq!(
        st2.get_page_meta(pid(23), &local_scope()).unwrap().page_id,
        pid(23)
    );
    st2.close().unwrap();

    // 5. Missing store.redb with poison.marker refuses to reinitialize or clear poison.marker!
    let dir_poison = temp_dir("missing-with-poison");
    let pm = dir_poison.join(gbrain_next_storage::POISON_MARKER_FILE_NAME);
    std::fs::write(&pm, b"gnx-io-prior\n").unwrap();
    let err = Storage::open(&dir_poison, OpenOptions::default()).unwrap_err();
    assert!(matches!(
        err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::IntegrityFailed,
            ..
        }
    ));
    assert!(!dir_poison.join(STORE_FILE_NAME).exists());
    assert!(pm.exists());
    let _ = std::fs::remove_dir_all(&dir_poison);

    // 6. Barrier open with create_if_missing=false does NOT mutate a 0-byte store.redb!
    let dir_zero = temp_dir("zero-byte-barrier");
    let zpath = dir_zero.join(STORE_FILE_NAME);
    std::fs::write(&zpath, b"").unwrap();
    let zerr = Storage::open(
        &dir_zero,
        OpenOptions {
            durability: DurabilityMode::Barrier,
            create_if_missing: false,
            ..OpenOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(zerr, StorageError::StoreCorrupt { .. }));
    assert_eq!(std::fs::metadata(&zpath).unwrap().len(), 0);
    let _ = std::fs::remove_dir_all(&dir_zero);

    // 7. to_kernel_error / From<KernelError> preserves DurabilityUnsupported & sanitizes KernelPoisoned!
    let dur_err = StorageError::StoreUnreadable {
        reason: StoreUnreadableReason::DurabilityUnsupported,
        message: "probe failed".into(),
        remediation: Some("opt in explicitly with DurabilityMode::Barrier (durable=false)".into()),
    };
    let ke = dur_err.to_kernel_error();
    assert!(ke.to_string().contains("DurabilityMode::Barrier"));
    assert!(matches!(
        StorageError::from(ke),
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::DurabilityUnsupported,
            ..
        }
    ));
    let synthetic_tok = format!("[AGENT] {}1234567890abcdef", "sk-ant-api03-");
    let kp = StorageError::from(KernelError::KernelPoisoned {
        correlation_id: synthetic_tok,
    });
    assert!(!kp.to_string().contains("[AGENT]"));
    assert!(!kp.to_string().contains("1234567890abcdef"));

    // 8. Replacing a single batch receipt with smaller expected_batches MUST fail Conflict (W34)!
    let st3 = Storage::open(&dir, OpenOptions::default()).unwrap();
    st3.commit(
        &WriteBatch::new(req("w34-r1-b0")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("w34-r1"),
            batch_index: 0,
            expected_batches: 3,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(100),
        })),
    )
    .unwrap();
    assert!(
        !st3.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete
    );
    let shrink_err = st3
        .commit(
            &WriteBatch::new(req("w34-r1-b0-shrink")).push(WriteOp::RecordBatchReceipt(
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("w34-r1"),
                    batch_index: 0,
                    expected_batches: 1,
                    item_count: 10,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(101),
                },
            )),
        )
        .unwrap_err();
    assert!(matches!(shrink_err, StorageError::Conflict { .. }));
    assert!(
        !st3.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete
    );
    st3.close().unwrap();

    // 9. atomic_write_0600 and open_fs_with_hooks propagate non-unsupported sync/marker EIO!
    let dir_eio = temp_dir("dirty-marker-eio");
    let eio_res = Storage::open_fs_with_hooks(
        &dir_eio,
        OpenOptions::default(),
        std::sync::Arc::new(DirtyEioHooks(gbrain_next_storage::OsStorageHooks::new(
            dir_eio.clone(),
        ))),
    );
    assert!(matches!(eio_res, Err(StorageError::IoFailure { .. })));
    let _ = std::fs::remove_dir_all(&dir_eio);

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn t12_unix_store_permissions_0700_dir_and_0600_files() {
    use std::os::unix::fs::PermissionsExt;
    let root = temp_dir("unix-perms-root");
    for (label, durability) in [
        ("fullsync", DurabilityMode::FullSync),
        ("barrier", DurabilityMode::Barrier),
    ] {
        let dir = root.join(format!("fresh-{label}"));
        assert!(!dir.exists());
        let opts = OpenOptions {
            durability,
            ..OpenOptions::default()
        };
        let st = Storage::open(&dir, opts).unwrap();
        let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            dir_mode, 0o700,
            "{label}: newly created store dir must be 0700"
        );
        let store_path = dir.join(STORE_FILE_NAME);
        let store_mode = std::fs::metadata(&store_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(store_mode, 0o600, "{label}: store.redb must be 0600");
        assert!(
            !dir.join(".store.redb.init").exists(),
            "{label}: no residual .store.redb.init"
        );
        let lock_mode = std::fs::metadata(dir.join(gbrain_next_storage::OWNER_LOCK_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(lock_mode, 0o600, "{label}: owner lock must be 0600");
        let dirty_mode = std::fs::metadata(dir.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dirty_mode, 0o600, "{label}: dirty marker must be 0600");
        st.commit(
            &WriteBatch::new(req("perm-1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "notes",
                "p/1",
                "secret",
                PolicyKey::public_world(src("notes")),
            )))),
        )
        .unwrap();
        st.close().unwrap();

        // Reopening an existing store with overly broad 0644 permissions tightens it back to 0600.
        std::fs::set_permissions(&store_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let st2 = Storage::open(&dir, opts).unwrap();
        let tightened = std::fs::metadata(&store_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            tightened, 0o600,
            "{label}: reopened store.redb must be tightened to 0600"
        );
        st2.close().unwrap();
    }

    // create_if_missing=false on nonexistent path must not create the directory.
    let missing_dir = root.join("never-created");
    let miss_err = Storage::open(
        &missing_dir,
        OpenOptions {
            create_if_missing: false,
            ..OpenOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        miss_err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::StoreMissing,
            ..
        }
    ));
    assert!(!missing_dir.exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn t13_idempotency_non_positive_and_extreme_retention() {
    let s = src("notes");
    for (idx, min_ret_us) in [0_i64, -1_i64, i64::MIN, i64::MAX].into_iter().enumerate() {
        let dir = temp_dir(&format!("idem-ret-{idx}"));
        let st = Storage::open(
            &dir,
            OpenOptions {
                max_idempotency_keys: 3,
                idempotency_min_retention_us: min_ret_us,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        let b1 = WriteBatch::new(req("k-ret-1")).push(WriteOp::UpsertPage(Box::new(page_input(
            1,
            "notes",
            "p/1",
            "original-body",
            PolicyKey::public_world(s.clone()),
        ))));
        let r1 = st.commit(&b1).unwrap();
        assert!(!r1.replayed && r1.epoch == 1);
        assert!(
            st.get_idempotency_record("k-ret-1").unwrap().is_some(),
            "min_ret_us={min_ret_us}: just-committed request_id must not self-evict"
        );
        let r1_replay = st.commit(&b1).unwrap();
        assert!(
            r1_replay.replayed && r1_replay.epoch == 1 && r1_replay.op_count == 1,
            "min_ret_us={min_ret_us}: immediate replay must return cached receipt"
        );
        let b1_conflict =
            WriteBatch::new(req("k-ret-1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "notes",
                "p/1",
                "mutated-body",
                PolicyKey::public_world(s.clone()),
            ))));
        assert!(
            matches!(st.commit(&b1_conflict), Err(StorageError::Conflict { .. })),
            "min_ret_us={min_ret_us}: reused request_id with different payload must conflict"
        );
        // Second commit under cap must keep k-ret-1 retained too.
        let b2 = WriteBatch::new(req("k-ret-2")).push(WriteOp::UpsertPage(Box::new(page_input(
            2,
            "notes",
            "p/2",
            "second",
            PolicyKey::public_world(s.clone()),
        ))));
        let r2 = st.commit(&b2).unwrap();
        assert!(!r2.replayed && r2.epoch == 2);
        assert!(st.commit(&b1).unwrap().replayed);
        // Exceeding max_idempotency_keys=3 still enforces FIFO cap while preserving newest key.
        for i in 3_u64..=5 {
            let bi = WriteBatch::new(req(&format!("k-ret-{i}"))).push(WriteOp::UpsertPage(
                Box::new(page_input(
                    i,
                    "notes",
                    &format!("p/{i}"),
                    "fill",
                    PolicyKey::public_world(s.clone()),
                )),
            ));
            st.commit(&bi).unwrap();
        }
        assert_eq!(st.health().unwrap().idempotency_count, 3);
        assert!(st.get_idempotency_record("k-ret-1").unwrap().is_none());
        assert!(st.get_idempotency_record("k-ret-5").unwrap().is_some());
        st.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Even with max_idempotency_keys=1 and min_ret_us=0, current tx must remain replayable.
    let dir1 = temp_dir("idem-cap-1");
    let st1 = Storage::open(
        &dir1,
        OpenOptions {
            max_idempotency_keys: 1,
            idempotency_min_retention_us: 0,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    let b = WriteBatch::new(req("solo-1")).push(WriteOp::UpsertPage(Box::new(page_input(
        1,
        "notes",
        "p/1",
        "solo",
        PolicyKey::public_world(s),
    ))));
    assert!(!st1.commit(&b).unwrap().replayed);
    assert!(st1.commit(&b).unwrap().replayed);
    st1.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir1);

    // Positive min_ret_us still expires strictly older keys while retaining the current tx.
    let dir_ttl = temp_dir("idem-pos-ttl");
    let st_ttl = Storage::open(
        &dir_ttl,
        OpenOptions {
            max_idempotency_keys: 16,
            idempotency_min_retention_us: 1,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    let bt1 = WriteBatch::new(req("ttl-1")).push(WriteOp::UpsertPage(Box::new(page_input(
        1,
        "notes",
        "p/ttl1",
        "v1",
        PolicyKey::public_world(src("notes")),
    ))));
    st_ttl.commit(&bt1).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(2));
    let bt2 = WriteBatch::new(req("ttl-2")).push(WriteOp::UpsertPage(Box::new(page_input(
        2,
        "notes",
        "p/ttl2",
        "v2",
        PolicyKey::public_world(src("notes")),
    ))));
    st_ttl.commit(&bt2).unwrap();
    assert!(st_ttl.get_idempotency_record("ttl-1").unwrap().is_none());
    assert!(st_ttl.get_idempotency_record("ttl-2").unwrap().is_some());
    assert!(st_ttl.commit(&bt2).unwrap().replayed);
    st_ttl.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir_ttl);
}

#[test]
fn t14_negative_acl_and_malformed_folder_coverage_hydration_and_aliases() {
    let dir = temp_dir("acl-hydrate-alias");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");
    let body = "sec0-text|sec1-secret-payload";
    let sections = vec![
        SectionSpan {
            section_id: 0,
            byte_start: 0,
            byte_end: 10,
        },
        SectionSpan {
            section_id: 1,
            byte_start: 10,
            byte_end: body.len() as u32,
        },
    ];

    let mut pub_p = page_input(
        101,
        "notes",
        "pub/shared",
        body,
        PolicyKey::public_world(s.clone()),
    );
    pub_p.sections = sections.clone();
    pub_p.chunks = vec![ChunkWriteInput {
        chunk_id: cid(9101),
        section_id: 1,
        byte_start: 10,
        byte_end: body.len() as u32,
        doc_len: 3,
    }];
    pub_p.aliases = vec![txt("Café Alpha")];

    let mut priv_pol = PolicyKey::public_world(s.clone());
    priv_pol.is_private = true;
    let mut priv_p = page_input(102, "notes", "secret/shared", body, priv_pol);
    priv_p.sections = sections;
    priv_p.chunks = vec![ChunkWriteInput {
        chunk_id: cid(9102),
        section_id: 1,
        byte_start: 10,
        byte_end: body.len() as u32,
        doc_len: 3,
    }];
    let nfd_alias = format!("cafe{}  ALPHA", '́');
    priv_p.aliases = vec![txt(&nfd_alias)];
    priv_p.links = vec![LinkWriteInput {
        link_type: txt("cites"),
        to_source: s.clone(),
        to_slug: slug("pub/shared"),
        created_at_us: ts(50),
    }];

    st.commit(
        &WriteBatch::new(req("acl-seed"))
            .push(WriteOp::UpsertPage(Box::new(pub_p)))
            .push(WriteOp::UpsertPage(Box::new(priv_p))),
    )
    .unwrap();

    // Positive control: local scope sees both pages and the alias collision.
    assert!(st.hydrate_section(pid(102), 1, &local_scope()).is_ok());
    assert!(st.hydrate_chunk(cid(9102), &local_scope()).is_ok());
    let local_alias = st.resolve_alias("Café Alpha", &local_scope()).unwrap();
    assert_eq!(local_alias.matches.len(), 2);
    assert!(local_alias.has_collision);

    // Remote guest: denied private hydrate_section/hydrate_chunk, and private alias NEVER leaks has_collision!
    let guest = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.hydrate_section(pid(102), 1, &guest),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.hydrate_chunk(cid(9102), &guest),
        Err(StorageError::NotFound)
    );
    let guest_alias = st.resolve_alias("Café Alpha", &guest).unwrap();
    assert_eq!(guest_alias.matches.len(), 1);
    assert!(
        !guest_alias.has_collision,
        "private alias must never leak has_collision"
    );

    // Valid folder_coverage covering pub/ denies hydrate_section, hydrate_chunk, and resolve_alias.
    let cov_pub = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        folder_coverage: vec![FolderCoverage {
            source_id: txt("notes"),
            prefix: txt("pub/"),
        }],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.hydrate_section(pid(101), 1, &cov_pub),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.hydrate_chunk(cid(9101), &cov_pub),
        Err(StorageError::NotFound)
    );
    let cov_alias = st.resolve_alias("Café Alpha", &cov_pub).unwrap();
    assert!(cov_alias.matches.is_empty() && !cov_alias.has_collision);

    // Malformed folder_coverage (invalid source_id OR invalid prefix) fails closed (deny_all)!
    for bad_cov in [
        FolderCoverage {
            source_id: txt("BAD/SOURCE"),
            prefix: txt("pub/"),
        },
        FolderCoverage {
            source_id: txt("notes"),
            prefix: txt("../escape"),
        },
    ] {
        let bad_scope = remote_scope(WireCallerAccess {
            identity: vec![Principal::new("member:guest").unwrap()],
            folder_coverage: vec![bad_cov],
            ..WireCallerAccess::default()
        });
        assert_eq!(
            st.hydrate_section(pid(101), 1, &bad_scope),
            Err(StorageError::NotFound)
        );
        assert_eq!(
            st.hydrate_chunk(cid(9101), &bad_scope),
            Err(StorageError::NotFound)
        );
        let bad_alias = st.resolve_alias("Café Alpha", &bad_scope).unwrap();
        assert!(bad_alias.matches.is_empty() && !bad_alias.has_collision);
        assert_eq!(st.scan_page_meta(&bad_scope, None, None).unwrap().len(), 0);
        assert_eq!(
            st.backlinks_to(&s, &slug("pub/shared"), &bad_scope)
                .unwrap()
                .len(),
            0
        );
    }

    // Oversized overlay precheck integration (Info #2).
    let huge = "x".repeat(gbrain_next_storage::MAX_DECODE_STRING_BYTES + 1);
    let mut bad_type = page_input(
        103,
        "notes",
        "pub/bigtype",
        "ok",
        PolicyKey::public_world(s.clone()),
    );
    bad_type.page_type = txt(&huge);
    assert!(matches!(
        st.commit(&WriteBatch::new(req("big-type")).push(WriteOp::UpsertPage(Box::new(bad_type)))),
        Err(StorageError::BatchLimitExceeded { .. })
    ));

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t14_pass1_security_links_backlinks_and_error_boundary() {
    let dir = temp_dir("p1-sec-links");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s_pub = src("public");
    let s_priv = src("secret");

    let mut p_pub = page_input(
        1,
        "public",
        "pub/index",
        "hello",
        PolicyKey::public_world(s_pub.clone()),
    );
    let mut priv_pol = PolicyKey::public_world(s_pub.clone());
    priv_pol.is_private = true;
    let p_priv = page_input(2, "public", "pub/private", "secret", priv_pol);
    let p_del = page_input(
        3,
        "public",
        "pub/deleted",
        "gone",
        PolicyKey::public_world(s_pub.clone()),
    );
    let p_other = page_input(
        4,
        "secret",
        "sec/doc",
        "other-src",
        PolicyKey::public_world(s_priv.clone()),
    );
    let p_cov = page_input(
        5,
        "public",
        "covered/doc",
        "cov",
        PolicyKey::public_world(s_pub.clone()),
    );
    let p_ok = page_input(
        6,
        "public",
        "pub/ok",
        "ok",
        PolicyKey::public_world(s_pub.clone()),
    );

    p_pub.links = vec![
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/private"),
            created_at_us: ts(1),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/deleted"),
            created_at_us: ts(2),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_priv.clone(),
            to_slug: slug("sec/doc"),
            created_at_us: ts(3),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("covered/doc"),
            created_at_us: ts(4),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_priv.clone(),
            to_slug: slug("sec/dangling"),
            created_at_us: ts(5),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/ok"),
            created_at_us: ts(6),
        },
    ];
    st.commit(
        &WriteBatch::new(req("seed-links"))
            .push(WriteOp::UpsertPage(Box::new(p_pub)))
            .push(WriteOp::UpsertPage(Box::new(p_priv)))
            .push(WriteOp::UpsertPage(Box::new(p_del)))
            .push(WriteOp::UpsertPage(Box::new(p_other)))
            .push(WriteOp::UpsertPage(Box::new(p_cov)))
            .push(WriteOp::UpsertPage(Box::new(p_ok)))
            .push(WriteOp::SoftDeletePage {
                page_id: pid(3),
                deleted_at_us: ts(99),
            }),
    )
    .unwrap();

    let guest_caller = gbrain_next_domain::CallerAccess::from_wire(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        folder_coverage: vec![FolderCoverage {
            source_id: txt("public"),
            prefix: txt("covered/"),
        }],
        ..WireCallerAccess::default()
    })
    .unwrap();
    let guest_scope = AccessScope::remote(
        guest_caller,
        Some(gbrain_next_domain::NonEmptyVec::new(vec![s_pub.clone()]).unwrap()),
        PolicyCaps::all_supported(),
    );

    // specialist-batched#1: links_from MUST only expose authorized target endpoints!
    let links = st.links_from(pid(1), &guest_scope).unwrap();
    assert_eq!(
        links.len(),
        1,
        "guest must only see authorized pub/ok link, got: {links:?}"
    );
    assert_eq!(links[0].to_slug.as_str(), "pub/ok");

    // specialist-batched#1: backlinks_to MUST authorize the queried target endpoint!
    for (tsrc, tslug) in [
        (&s_pub, "pub/private"),
        (&s_pub, "pub/deleted"),
        (&s_priv, "sec/doc"),
        (&s_pub, "covered/doc"),
        (&s_priv, "sec/dangling"),
    ] {
        assert_eq!(
            st.backlinks_to(tsrc, &slug(tslug), &guest_scope)
                .unwrap()
                .len(),
            0
        );
    }
    assert_eq!(
        st.backlinks_to(&s_pub, &slug("pub/ok"), &guest_scope)
            .unwrap()
            .len(),
        1
    );

    // Positive control: local_scope with include_deleted sees all 6 links & backlinks.
    let local_auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    let local_all =
        AccessScope::trusted_local(&local_auth, false, true, None, PolicyCaps::all_supported());
    assert_eq!(st.links_from(pid(1), &local_all).unwrap().len(), 6);
    assert_eq!(
        st.backlinks_to(&s_pub, &slug("pub/private"), &local_all)
            .unwrap()
            .len(),
        1
    );

    // red-team#3: StorageError::to_kernel_error() MUST preserve ErrorClass, exit_code, SideEffects, retryable!
    let all_errs = vec![
        StorageError::invalid_argument("f", "bad"),
        StorageError::BatchLimitExceeded {
            message: "too big".into(),
        },
        StorageError::Conflict {
            message: "dup".into(),
        },
        StorageError::ReadOnly {
            message: "ro".into(),
        },
        StorageError::NotFound,
        StorageError::StoreLocked {
            message: "locked".into(),
        },
        StorageError::io("disk err"),
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::DurabilityUnsupported,
            message: "enotsup".into(),
            remediation: Some("opt in".into()),
        },
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::StoreMissing,
            message: "missing".into(),
            remediation: None,
        },
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::IntegrityFailed,
            message: "bad".into(),
            remediation: None,
        },
        StorageError::UnauthorizedScope {
            message: "denied".into(),
        },
        StorageError::corrupt("corrupt"),
        StorageError::KernelPoisoned {
            correlation_id: "c1".into(),
            trace_path: None,
            message: "poisoned".into(),
        },
    ];
    for se in &all_errs {
        let sm = se.error_mapping();
        let km = se.to_kernel_error().error_mapping();
        assert_eq!(km.class, sm.class, "class mismatch for {se:?}");
        assert_eq!(km.exit_code, sm.exit_code, "exit_code mismatch for {se:?}");
        assert_eq!(
            km.side_effects, sm.side_effects,
            "side_effects mismatch for {se:?}"
        );
        assert_eq!(km.retryable, sm.retryable, "retryable mismatch for {se:?}");
    }
    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t15_pass1_durability_poison_w34_and_open_hygiene() {
    // 1. red-team#1: ENOTTY recognized as durability unsupported.
    let enotty = io::Error::from_raw_os_error(rustix::io::Errno::NOTTY.raw_os_error());
    assert!(gbrain_next_storage::is_durability_unsupported(&enotty));

    // 2. red-team#2: OsStorageHooks writes poison.marker even if JSON artifact path is blocked!
    let dir_p = temp_dir("p1-poison-order");
    let hooks = gbrain_next_storage::OsStorageHooks::new(dir_p.clone());
    let rec = PoisonRecord {
        correlation_id: "cid-order-1".into(),
        timestamp_us: 1,
        reason: "commit_error".into(),
        detail: "eio".into(),
    };
    std::fs::create_dir(dir_p.join("poison-cid-order-1.json")).unwrap();
    let jp = hooks
        .write_poison_artifacts(&rec)
        .expect("marker must succeed even if json fails");
    assert!(jp.is_none());
    assert!(hooks.has_poison_marker().unwrap());
    let _ = std::fs::remove_dir_all(&dir_p);

    // 3. red-team#8: create_if_missing=false in existing empty dir creates NO .gbrain-owner.lock / .durability-probe!
    let dir_empty = temp_dir("p1-empty-nomut");
    let err = Storage::open(
        &dir_empty,
        OpenOptions {
            create_if_missing: false,
            ..OpenOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::StoreMissing,
            ..
        }
    ));
    assert!(
        !dir_empty
            .join(gbrain_next_storage::OWNER_LOCK_FILE_NAME)
            .exists()
    );
    assert!(!dir_empty.join(".durability-probe").exists());
    let _ = std::fs::remove_dir_all(&dir_empty);

    // 4. red-team#8: O_NOFOLLOW refuses symlinked .gbrain-owner.lock!
    #[cfg(unix)]
    {
        let dir_sym = temp_dir("p1-symlink");
        let victim = dir_sym.join("victim.txt");
        std::fs::write(&victim, b"untouched").unwrap();
        std::os::unix::fs::symlink(
            &victim,
            dir_sym.join(gbrain_next_storage::OWNER_LOCK_FILE_NAME),
        )
        .unwrap();
        assert!(Storage::open(&dir_sym, OpenOptions::default()).is_err());
        assert_eq!(std::fs::read(&victim).unwrap(), b"untouched");
        let _ = std::fs::remove_dir_all(&dir_sym);
    }

    // 5. Capy 01MA03EJ6JSS9VN92DAT6M8SEK + red-team#4: older run MUST NOT overwrite newer incomplete run!
    let dir_w34 = temp_dir("p1-w34-overlap");
    let st = Storage::open(&dir_w34, OpenOptions::default()).unwrap();
    let s = src("crm");
    st.commit(
        &WriteBatch::new(req("rA-b0")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-A"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(100),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("rB-b0-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-B"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(200),
        })),
    )
    .unwrap();
    // Late final batch of older run-A arrives with higher wall-clock ts(300)!
    st.commit(
        &WriteBatch::new(req("rA-b1-late")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-A"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(300),
        })),
    )
    .unwrap();
    let comp = st.compute_completeness(std::slice::from_ref(&s)).unwrap();
    assert!(
        !comp.structured_index_complete,
        "older run-A must NOT overwrite newer failed run-B"
    );
    // Delayed first receipt of older run-C (ts=50 < 200) must also NOT overwrite run-B!
    st.commit(
        &WriteBatch::new(req("rC-b0-old")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-C"),
            batch_index: 0,
            expected_batches: 1,
            item_count: 5,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(50),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete
    );
    // Recover run-B -> now complete!
    st.commit(
        &WriteBatch::new(req("rB-recover"))
            .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-B"),
                batch_index: 0,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(400),
            }))
            .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-B"),
                batch_index: 1,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(401),
            })),
    )
    .unwrap();
    assert!(
        st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete
    );

    // 6. red-team#7: page right near 256 KiB metadata cap with effective_date_us=0 must not corrupt on SoftDeletePage(MIN_SAFE_I64)!
    let mut near_cap = page_input(
        90,
        "crm",
        "p/near-cap",
        "body",
        PolicyKey::public_world(s.clone()),
    );
    near_cap.effective_date_us = ts(0);
    let mut lo = 250_000_usize;
    let mut hi = gbrain_next_storage::MAX_DECODE_STRING_BYTES;
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        let mut cand = near_cap.clone();
        cand.title = txt(&"a".repeat(mid));
        let ok = st
            .commit(
                &WriteBatch::new(req(&format!("probe-{mid}")))
                    .push(WriteOp::UpsertPage(Box::new(cand))),
            )
            .is_ok();
        if ok {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    st.commit(
        &WriteBatch::new(req("soft-del-min-safe")).push(WriteOp::SoftDeletePage {
            page_id: pid(90),
            deleted_at_us: TimestampUs::new(gbrain_next_domain::MIN_SAFE_I64).unwrap(),
        }),
    )
    .unwrap();
    st.verify_integrity()
        .expect("SoftDeletePage with MIN_SAFE_I64 must never corrupt PAGE_META");

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir_w34);

    // 7. Capy 01MA03EJ6JSS9VN92DAT6M8SEJ: recursive nested store dir created with 0700 on every newly created component!
    let base_nested = temp_dir("p1-nested-base");
    let nested = base_nested.join("lvl1").join("lvl2");
    let st_nested = Storage::open(&nested, OpenOptions::default()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        for d in [base_nested.join("lvl1"), nested.clone()] {
            assert_eq!(
                std::fs::metadata(&d).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
    }
    st_nested.close().unwrap();
    let _ = std::fs::remove_dir_all(&base_nested);
}

#[test]
fn t16_pass1_specialist_testing_guards_and_boundaries() {
    let dir = temp_dir("p1-testing-guards");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("notes");

    // 1. specialist-batched#2: allows_fact_for_page positive controls, missing page, and member-owner guards!
    let mut priv_pol = PolicyKey::public_world(s.clone());
    priv_pol.is_private = true;
    let p_priv = page_input(1, "notes", "priv/fact-page", "secret", priv_pol);

    let mut alice_pol = PolicyKey::public_world(s.clone());
    alice_pol.page_readers = PageReaders::AllowList(vec![Principal::new("member:alice").unwrap()]);
    let mut p_alice = page_input(
        2,
        "notes",
        "memory/members/alice",
        "alice diary",
        alice_pol.clone(),
    );
    p_alice.member_owner_id = Some(MemberId::new("alice").unwrap());

    // p2/specialist-batched#4: non-memory/members/ page owned by alice + unowned restricted control
    let mut p_alice_note = page_input(
        10,
        "notes",
        "notes/alice-diary",
        "alice private note",
        alice_pol.clone(),
    );
    p_alice_note.member_owner_id = Some(MemberId::new("alice").unwrap());
    let p_unowned_restricted = page_input(
        11,
        "notes",
        "notes/unowned-restricted",
        "shared restricted note",
        alice_pol,
    );

    let mut p_pub = page_input(
        3,
        "notes",
        "pub/alpha",
        "alpha body",
        PolicyKey::public_world(s.clone()),
    );
    p_pub.chunks = vec![ChunkWriteInput {
        chunk_id: cid(501),
        doc_len: 1,
        section_id: 0,
        byte_start: 0,
        byte_end: 5,
    }];
    let p_pub_beta = page_input(
        4,
        "notes",
        "pub/beta",
        "beta body",
        PolicyKey::public_world(s.clone()),
    );
    let p_other = page_input(
        5,
        "notes",
        "other/gamma",
        "gamma body",
        PolicyKey::public_world(s.clone()),
    );

    st.commit(
        &WriteBatch::new(req("seed-t16"))
            .push(WriteOp::UpsertPage(Box::new(p_priv)))
            .push(WriteOp::UpsertPage(Box::new(p_alice)))
            .push(WriteOp::UpsertPage(Box::new(p_alice_note)))
            .push(WriteOp::UpsertPage(Box::new(p_unowned_restricted)))
            .push(WriteOp::UpsertPage(Box::new(p_pub)))
            .push(WriteOp::UpsertPage(Box::new(p_pub_beta)))
            .push(WriteOp::UpsertPage(Box::new(p_other))),
    )
    .unwrap();

    // Positive controls for allows_fact_for_page
    assert!(st.allows_fact_for_page(pid(1), &local_scope()).unwrap());
    let owner_scope = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:owner").unwrap()],
        owner: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("owner").unwrap()),
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    });
    assert!(st.allows_fact_for_page(pid(1), &owner_scope).unwrap());
    let priv_fact_scope = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:bob").unwrap()],
        private_fact_sources: vec![s.clone()],
        ..WireCallerAccess::default()
    });
    assert!(st.allows_fact_for_page(pid(1), &priv_fact_scope).unwrap());
    // Missing page -> Ok(false)
    assert!(!st.allows_fact_for_page(pid(9999), &local_scope()).unwrap());
    // owner_reads_restricted + lineage MUST read unowned restricted pages (positive control)
    // yet MUST NOT bypass member_owner_id on non-memory/members/ pages owned by another member!
    let bob_owner_restricted = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:bob").unwrap()],
        owner: true,
        lineage: true,
        owner_reads_restricted: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("bob").unwrap()),
            owner_reads_restricted: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    });
    assert!(
        st.allows_fact_for_page(pid(11), &bob_owner_restricted)
            .unwrap(),
        "positive control: owner_reads_restricted + lineage must allow unowned restricted page"
    );
    assert!(
        !st.allows_fact_for_page(pid(10), &bob_owner_restricted)
            .unwrap(),
        "enforce_member_owner_guard must deny non-memory/members/ page owned by alice"
    );
    assert!(
        !st.allows_fact_for_page(pid(2), &bob_owner_restricted)
            .unwrap()
    );
    // labelled_only without lineage on another member's member_owner_id page -> Ok(false), while alice -> Ok(true)!
    let bob_labelled = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:bob").unwrap()],
        labelled_only: true,
        lineage: false,
        ..WireCallerAccess::default()
    });
    assert!(!st.allows_fact_for_page(pid(2), &bob_labelled).unwrap());
    let alice_labelled = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:alice").unwrap()],
        labelled_only: true,
        lineage: false,
        ..WireCallerAccess::default()
    });
    assert!(st.allows_fact_for_page(pid(2), &alice_labelled).unwrap());

    // 2. specialist-batched#3: negative guard clauses & boundary paths!
    // Cross-page chunk_id conflict
    let mut conflict_chunk = page_input(
        6,
        "notes",
        "pub/conflict",
        "hello",
        PolicyKey::public_world(s.clone()),
    );
    conflict_chunk.chunks = vec![ChunkWriteInput {
        chunk_id: cid(501),
        doc_len: 1,
        section_id: 0,
        byte_start: 0,
        byte_end: 5,
    }];
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("cross-chunk"))
                .push(WriteOp::UpsertPage(Box::new(conflict_chunk)))
        ),
        Err(StorageError::Conflict { .. })
    ));

    // Slug rename on upsert removes old slug cleanly
    let renamed = page_input(
        4,
        "notes",
        "pub/beta-renamed",
        "beta body 2",
        PolicyKey::public_world(s.clone()),
    );
    st.commit(&WriteBatch::new(req("rename-4")).push(WriteOp::UpsertPage(Box::new(renamed))))
        .unwrap();
    assert_eq!(
        st.get_page_meta_by_slug(&s, &slug("pub/beta"), &local_scope()),
        Err(StorageError::NotFound)
    );
    assert_eq!(
        st.get_page_meta_by_slug(&s, &slug("pub/beta-renamed"), &local_scope())
            .unwrap()
            .page_id,
        pid(4)
    );

    // SoftDeletePage on missing page_id -> NotFound
    assert_eq!(
        st.commit(
            &WriteBatch::new(req("del-miss")).push(WriteOp::SoftDeletePage {
                page_id: pid(8888),
                deleted_at_us: ts(50),
            })
        ),
        Err(StorageError::NotFound)
    );

    // member_owner_id mismatch with memory/members/<slug> -> InvalidArgument
    let mut bad_member = page_input(
        7,
        "notes",
        "memory/members/alice",
        "bad",
        PolicyKey::public_world(s.clone()),
    );
    bad_member.member_owner_id = Some(MemberId::new("bob").unwrap());
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("bad-member")).push(WriteOp::UpsertPage(Box::new(bad_member)))
        ),
        Err(StorageError::InvalidArgument { .. })
    ));

    // Invalid chunk span (byte_start >= byte_end) and empty-normalizing alias -> InvalidArgument
    let mut bad_span = page_input(
        8,
        "notes",
        "pub/badspan",
        "hello",
        PolicyKey::public_world(s.clone()),
    );
    bad_span.chunks = vec![ChunkWriteInput {
        chunk_id: cid(508),
        doc_len: 1,
        section_id: 0,
        byte_start: 4,
        byte_end: 2,
    }];
    assert!(matches!(
        st.commit(&WriteBatch::new(req("bad-span")).push(WriteOp::UpsertPage(Box::new(bad_span)))),
        Err(StorageError::InvalidArgument { .. })
    ));
    let mut bad_alias = page_input(
        9,
        "notes",
        "pub/badalias",
        "hello",
        PolicyKey::public_world(s.clone()),
    );
    bad_alias.aliases = vec![txt("\u{0301}")];
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("bad-alias")).push(WriteOp::UpsertPage(Box::new(bad_alias)))
        ),
        Err(StorageError::InvalidArgument { .. })
    ));

    // compute_completeness empty sources -> InvalidArgument; unindexed source -> incomplete!
    assert!(matches!(
        st.compute_completeness(&[]),
        Err(StorageError::InvalidArgument { .. })
    ));
    let unindexed = st.compute_completeness(&[src("never-seen")]).unwrap();
    assert!(!unindexed.structured_index_complete && !unindexed.originating_corpus_complete);

    // scan_page_meta with slug_prefix (with and without source)
    let pub_only = st
        .scan_page_meta(&local_scope(), Some(&s), Some("pub/"))
        .unwrap();
    assert_eq!(pub_only.len(), 2);
    let other_only = st
        .scan_page_meta(&local_scope(), None, Some("other/"))
        .unwrap();
    assert_eq!(other_only.len(), 1);

    // exact-slug and empty-prefix (whole-source) folder_coverage
    let exact_cov = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        folder_coverage: vec![FolderCoverage {
            source_id: txt("notes"),
            prefix: txt("pub/alpha"),
        }],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.get_page_meta(pid(3), &exact_cov),
        Err(StorageError::NotFound)
    );
    assert!(st.get_page_meta(pid(4), &exact_cov).is_ok());

    let whole_src_cov = remote_scope(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        folder_coverage: vec![FolderCoverage {
            source_id: txt("notes"),
            prefix: txt(""),
        }],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        st.scan_page_meta(&whole_src_cov, None, None).unwrap().len(),
        0
    );

    st.verify_integrity().unwrap();
    st.close().unwrap();

    // MissingFormatMeta: raw redb store without META_SCHEMA["format"] is refused fail-closed!
    let dir_mf = temp_dir("p1-missing-fmt");
    {
        let raw_db = redb::Database::create(dir_mf.join(STORE_FILE_NAME)).unwrap();
        let tx = raw_db.begin_write().unwrap();
        {
            let _ = tx.open_table(META_SCHEMA).unwrap();
        }
        tx.commit().unwrap();
        raw_db.close().unwrap();
    }
    let mf_err = Storage::open(&dir_mf, OpenOptions::default()).unwrap_err();
    assert!(matches!(
        mf_err,
        StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::MissingFormatMeta,
            ..
        }
    ));

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir_mf);
}

#[test]
fn t17_pass2_crit1_dangling_link_remote_fail_closed() {
    let dir = temp_dir("p2-crit1-dangling");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s_pub = src("public");

    let mut p_src = page_input(
        1,
        "public",
        "pub/index",
        "index",
        PolicyKey::public_world(s_pub.clone()),
    );
    let mut priv_pol = PolicyKey::public_world(s_pub.clone());
    priv_pol.is_private = true;
    let p_priv_purge = page_input(2, "public", "pub/secret-purged", "s1", priv_pol.clone());
    let p_priv_rename = page_input(3, "public", "pub/secret-old", "s2", priv_pol.clone());
    let p_ok = page_input(
        4,
        "public",
        "pub/ok",
        "ok",
        PolicyKey::public_world(s_pub.clone()),
    );
    p_src.links = vec![
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/secret-purged"),
            created_at_us: ts(1),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/secret-old"),
            created_at_us: ts(2),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/never-existed"),
            created_at_us: ts(3),
        },
        LinkWriteInput {
            link_type: txt("ref"),
            to_source: s_pub.clone(),
            to_slug: slug("pub/ok"),
            created_at_us: ts(4),
        },
    ];
    st.commit(
        &WriteBatch::new(req("seed-p2-c1"))
            .push(WriteOp::UpsertPage(Box::new(p_src)))
            .push(WriteOp::UpsertPage(Box::new(p_priv_purge)))
            .push(WriteOp::UpsertPage(Box::new(p_priv_rename)))
            .push(WriteOp::UpsertPage(Box::new(p_ok))),
    )
    .unwrap();

    // Purge private page 2 and rename private page 3 -> both remove their SLUG_INDEX entries!
    let p_priv_renamed = page_input(3, "public", "pub/secret-new", "s2", priv_pol);
    st.commit(
        &WriteBatch::new(req("purge-and-rename"))
            .push(WriteOp::PurgePage { page_id: pid(2) })
            .push(WriteOp::UpsertPage(Box::new(p_priv_renamed))),
    )
    .unwrap();

    let guest_caller = gbrain_next_domain::CallerAccess::from_wire(WireCallerAccess {
        identity: vec![Principal::new("member:guest").unwrap()],
        ..WireCallerAccess::default()
    })
    .unwrap();
    let guest_scope = AccessScope::remote(
        guest_caller,
        Some(gbrain_next_domain::NonEmptyVec::new(vec![s_pub.clone()]).unwrap()),
        PolicyCaps::all_supported(),
    );

    // Remote caller must ONLY see existing authorized target pub/ok — never purged/renamed/dangling targets!
    let links = st.links_from(pid(1), &guest_scope).unwrap();
    assert_eq!(
        links.len(),
        1,
        "remote links_from must fail closed on missing SLUG_INDEX targets, got: {links:?}"
    );
    assert_eq!(links[0].to_slug.as_str(), "pub/ok");
    for hidden in ["pub/secret-purged", "pub/secret-old", "pub/never-existed"] {
        assert_eq!(
            st.backlinks_to(&s_pub, &slug(hidden), &guest_scope)
                .unwrap()
                .len(),
            0,
            "remote backlinks_to must fail closed for dangling target {hidden}"
        );
    }

    // Positive control: TrustedLocal still sees all 4 outgoing links and backlinks.
    assert_eq!(st.links_from(pid(1), &local_scope()).unwrap().len(), 4);
    assert_eq!(
        st.backlinks_to(&s_pub, &slug("pub/secret-purged"), &local_scope())
            .unwrap()
            .len(),
        1
    );

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[cfg(unix)]
fn t18_pass2_crit2_readonly_and_lock_symlink_confinement() {
    let dir_target = temp_dir("p2-crit2-target");
    let st_target = Storage::open(&dir_target, OpenOptions::default()).unwrap();

    // 1. Symlinked store.redb MUST be rejected on OpenMode::ReadOnly!
    let dir_sym = temp_dir("p2-crit2-sym-ro");
    std::os::unix::fs::symlink(
        dir_target.join(STORE_FILE_NAME),
        dir_sym.join(STORE_FILE_NAME),
    )
    .unwrap();
    let ro_err = Storage::open(
        &dir_sym,
        OpenOptions {
            mode: OpenMode::ReadOnly,
            ..OpenOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(ro_err, StorageError::IoFailure { .. }),
        "ReadOnly must refuse symlinked store.redb via O_NOFOLLOW, got: {ro_err:?}"
    );

    // 2. Symlinked .gbrain-owner.lock and .gbrain-writer-live.lock pointing to held locks MUST NOT spoof is_writer_lock_held()!
    let dir_lock_sym = temp_dir("p2-crit2-sym-lock");
    std::os::unix::fs::symlink(
        dir_target.join(gbrain_next_storage::OWNER_LOCK_FILE_NAME),
        dir_lock_sym.join(gbrain_next_storage::OWNER_LOCK_FILE_NAME),
    )
    .unwrap();
    std::os::unix::fs::symlink(
        dir_target.join(gbrain_next_storage::WRITER_LIVE_LOCK_FILE_NAME),
        dir_lock_sym.join(gbrain_next_storage::WRITER_LIVE_LOCK_FILE_NAME),
    )
    .unwrap();
    let target_hooks = gbrain_next_storage::OsStorageHooks::new(dir_target.clone());
    assert!(
        target_hooks.is_writer_lock_held(),
        "positive control: real dir_target lock must report held"
    );
    let spoof_hooks = gbrain_next_storage::OsStorageHooks::new(dir_lock_sym.clone());
    assert!(
        !spoof_hooks.is_writer_lock_held(),
        "symlinked .gbrain-owner.lock must NOT spoof is_writer_lock_held()"
    );

    st_target.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir_target);
    let _ = std::fs::remove_dir_all(&dir_sym);
    let _ = std::fs::remove_dir_all(&dir_lock_sym);
}

#[test]
fn t19_pass2_crit3_w34_retry_and_clock_skew_no_lockout() {
    let dir = temp_dir("p2-crit3-w34");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let s = src("crm");

    // Scenario A: run-1 fails batch 0 at t=100, retries batch 0 Committed at t=500.
    // run-2 started at t=200 (after run-1 began at 100, before retry at 500) with batch 0 Failed.
    st.commit(
        &WriteBatch::new(req("r1-b0-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-1"),
            batch_index: 0,
            expected_batches: 1,
            item_count: 10,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(100),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("r1-b0-retry")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-1"),
            batch_index: 0,
            expected_batches: 1,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(500),
        })),
    )
    .unwrap();
    assert!(
        st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete
    );
    st.commit(
        &WriteBatch::new(req("r2-b0-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-2"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(200),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "run-1 retry at t=500 must NOT advance run-1 start ts or lock out run-2 (t=200)"
    );
    st.commit(
        &WriteBatch::new(req("r2-b1-ok")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-2"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(600),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "run-2 batch 0 is still failed"
    );
    st.commit(
        &WriteBatch::new(req("r2-b0-ok")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-2"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(700),
        })),
    )
    .unwrap();
    assert!(
        st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "run-2 should now be complete after batch 0 retry"
    );

    // Scenario B (p6/red-team#2 + p6/specialist-batched#7): stale older-started run-stale
    // (b0 at t=195 < run-2 watermark 200) MUST NOT displace complete run-2 or regress watermark
    // even if a late batch arrives Failed at t=800 and later retries Committed; a genuinely newer
    // run-3 starting at t=250 (>= 200) DOES promote and report incomplete on Failed batch 1!
    st.commit(
        &WriteBatch::new(req("rs-b0-old")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-stale"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(195),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("rs-b1-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-stale"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(800),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("rs-b1-retry")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-stale"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(810),
        })),
    )
    .unwrap();
    assert!(
        st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "stale run-stale (first_ts=195 < 200) must NOT displace complete run-2 or regress watermark"
    );
    st.commit(
        &WriteBatch::new(req("r3-b0-new")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-3"),
            batch_index: 0,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(250),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("r3-b1-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-3"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(800),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "newer run-3 (first_ts=250 >= 200) must supersede run-2 and report incomplete"
    );
    // Late straggler from superseded run-2 at t=900 must NOT overwrite run-3!
    st.commit(
        &WriteBatch::new(req("r2-late-900")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-2"),
            batch_index: 1,
            expected_batches: 2,
            item_count: 10,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(900),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "superseded run-2 must never clobber newer active run-3"
    );
    // Stale old run-0 (batch 0 at t=50) retried later at t=950 must NOT clobber active run-3!
    st.commit(
        &WriteBatch::new(req("r0-b0-old")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-0"),
            batch_index: 0,
            expected_batches: 1,
            item_count: 5,
            status: BatchReceiptStatus::Failed,
            recorded_at_us: ts(50),
        })),
    )
    .unwrap();
    st.commit(
        &WriteBatch::new(req("r0-b0-retry")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: s.clone(),
            run_id: txt("run-0"),
            batch_index: 0,
            expected_batches: 1,
            item_count: 5,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts(950),
        })),
    )
    .unwrap();
    assert!(
        !st.compute_completeness(std::slice::from_ref(&s))
            .unwrap()
            .structured_index_complete,
        "retrying an older non-active run must never clobber newer active run-3"
    );

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t20_pass2_crit5_os_hooks_and_negative_guards() {
    // 1. p2/red-team#3: OsStorageHooks MUST propagate stat/open/remove errors (ENOTDIR) instead of swallowing via Path::exists()!
    let dir_root = temp_dir("p2-crit5-hooks");
    let not_a_dir = dir_root.join("regular-file");
    std::fs::write(&not_a_dir, b"x").unwrap();
    let bad_hooks = gbrain_next_storage::OsStorageHooks::new(not_a_dir.clone());
    assert!(
        bad_hooks.has_poison_marker().is_err(),
        "has_poison_marker must propagate ENOTDIR, not return Ok(false)"
    );
    assert!(
        bad_hooks.has_dirty_marker().is_err(),
        "has_dirty_marker must propagate ENOTDIR, not return Ok(false)"
    );
    assert!(
        bad_hooks.clear_poison_marker().is_err(),
        "clear_poison_marker must propagate ENOTDIR"
    );
    assert!(
        bad_hooks.clear_dirty_marker().is_err(),
        "clear_dirty_marker must propagate ENOTDIR"
    );
    #[cfg(target_os = "linux")]
    assert!(
        bad_hooks.evict_page_cache().is_err(),
        "evict_page_cache must propagate ENOTDIR"
    );

    // Dangling symlink at poison.marker MUST be treated as present (fail-closed), not Ok(false)!
    #[cfg(unix)]
    {
        let dir_dangling = temp_dir("p2-crit5-dangling-marker");
        std::os::unix::fs::symlink(
            dir_dangling.join("does-not-exist"),
            dir_dangling.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
        )
        .unwrap();
        let h = gbrain_next_storage::OsStorageHooks::new(dir_dangling.clone());
        assert!(
            h.has_poison_marker().unwrap(),
            "dangling symlink poison.marker must fail closed as present"
        );
        let _ = std::fs::remove_dir_all(&dir_dangling);
    }

    // 2. p2/red-team#5: sync_dir rejects regular file (O_DIRECTORY on Unix) and atomic_write_0600 cleans up .tmp-* on error!
    #[cfg(unix)]
    assert!(
        gbrain_next_storage::sync_dir(&not_a_dir).is_err(),
        "sync_dir must reject non-directory path with O_DIRECTORY"
    );
    let dir_aw = temp_dir("p2-red5-atomic-cleanup");
    let blocking_dir = dir_aw.join("target-is-dir");
    std::fs::create_dir(&blocking_dir).unwrap();
    assert!(
        gbrain_next_storage::atomic_write_0600(&dir_aw, &blocking_dir, b"payload").is_err(),
        "rename over directory must fail"
    );
    let leftovers: Vec<_> = std::fs::read_dir(&dir_aw)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().starts_with(".tmp-"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "atomic_write_0600 must remove temp file on rename failure, found: {leftovers:?}"
    );
    let _ = std::fs::remove_dir_all(&dir_aw);

    // 3. p2/specialist-batched#5: missing store.redb + poison/dirty marker with create_if_missing=false -> IntegrityFailed with NO lock/probe created!
    for marker in [
        gbrain_next_storage::POISON_MARKER_FILE_NAME,
        gbrain_next_storage::DIRTY_MARKER_FILE_NAME,
    ] {
        let dir_m = temp_dir("p2-sb5-marker-miss");
        std::fs::write(
            dir_m.join(marker),
            b"1
",
        )
        .unwrap();
        let err = Storage::open(
            &dir_m,
            OpenOptions {
                create_if_missing: false,
                ..OpenOptions::default()
            },
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                StorageError::StoreUnreadable {
                    reason: StoreUnreadableReason::IntegrityFailed,
                    ..
                }
            ),
            "missing store + {marker} must return IntegrityFailed, got: {err:?}"
        );
        assert!(
            !dir_m
                .join(gbrain_next_storage::OWNER_LOCK_FILE_NAME)
                .exists()
        );
        assert!(!dir_m.join(".durability-probe").exists());
        let _ = std::fs::remove_dir_all(&dir_m);
    }

    // 4. p2/specialist-batched#5: SoftDeletePage on a pre-patch near-cap PAGE_META row -> BatchLimitExceeded!
    let dir_sd = temp_dir("p2-sb5-softdel-cap");
    {
        let st = Storage::open(&dir_sd, OpenOptions::default()).unwrap();
        let p = page_input(
            1,
            "notes",
            "pub/cap",
            "body",
            PolicyKey::public_world(src("notes")),
        );
        st.commit(&WriteBatch::new(req("seed-cap")).push(WriteOp::UpsertPage(Box::new(p))))
            .unwrap();
        st.close().unwrap();
    }
    {
        // Rewrite PAGE_META[0] raw row so its title fits right at MAX_DECODE_STRING_BYTES (without deleted_at_us)
        use redb::ReadableTable as _;
        let db = redb::Database::open(dir_sd.join(STORE_FILE_NAME)).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut pm = tx.open_table(gbrain_next_storage::PAGE_META).unwrap();
            let raw = pm.get(0_u32).unwrap().unwrap().value().to_vec();
            let mut row = gbrain_next_storage::PageMetaRow::decode(&raw).unwrap();
            let overhead = row.encode().len() - row.title.as_str().len();
            let pad = gbrain_next_storage::MAX_DECODE_STRING_BYTES - overhead;
            row.title = txt(&"x".repeat(pad));
            let enc = row.encode();
            assert_eq!(enc.len(), gbrain_next_storage::MAX_DECODE_STRING_BYTES);
            pm.insert(0_u32, enc.as_slice()).unwrap();
        }
        tx.commit().unwrap();
        db.close().unwrap();
    }
    let st = Storage::open(&dir_sd, OpenOptions::default()).unwrap();
    let sd_err = st
        .commit(
            &WriteBatch::new(req("sd-over-cap")).push(WriteOp::SoftDeletePage {
                page_id: pid(1),
                deleted_at_us: ts(123_456),
            }),
        )
        .unwrap_err();
    assert!(
        matches!(sd_err, StorageError::BatchLimitExceeded { .. }),
        "SoftDeletePage pushing PAGE_META over cap must return BatchLimitExceeded, got: {sd_err:?}"
    );
    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir_sd);
    let _ = std::fs::remove_dir_all(&dir_root);
}

#[test]
fn t21_pass3_v1_backfill_pid1_tmp_and_negative_guards() {
    // 1. p3/specialist-batched#1: pre-upgrade v1 store lacking w34_run:* in META_SCHEMA must lazily backfill!
    let dir_v1 = temp_dir("p3-v1-backfill");
    let s = src("crm");
    {
        let st = Storage::open(&dir_v1, OpenOptions::default()).unwrap();
        st.commit(
            &WriteBatch::new(req("v1-r1"))
                .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-1"),
                    batch_index: 0,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(100),
                }))
                .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-1"),
                    batch_index: 1,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Failed,
                    recorded_at_us: ts(110),
                })),
        )
        .unwrap();
        st.close().unwrap();
    }
    // Delete all w34_run:* entries from META_SCHEMA to simulate a pre-upgrade v1 store.
    {
        use redb::ReadableTable as _;
        let db = redb::Database::open(dir_v1.join(STORE_FILE_NAME)).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut meta = tx.open_table(META_SCHEMA).unwrap();
            let keys: Vec<String> = meta
                .iter()
                .unwrap()
                .filter_map(|item| {
                    let (k, _) = item.ok()?;
                    let ks = k.value().to_owned();
                    ks.starts_with("w34_run:").then_some(ks)
                })
                .collect();
            assert_eq!(keys.len(), 1);
            for k in keys {
                let _ = meta.remove(k.as_str()).unwrap();
            }
        }
        tx.commit().unwrap();
        db.close().unwrap();
    }
    {
        let st = Storage::open(&dir_v1, OpenOptions::default()).unwrap();
        // Stale older run-0 (t=50 < run-1 start 100) must NOT overwrite pre-upgrade failed run-1!
        st.commit(
            &WriteBatch::new(req("v1-stale")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-0"),
                batch_index: 0,
                expected_batches: 1,
                item_count: 5,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(50),
            })),
        )
        .unwrap();
        assert!(
            !st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete,
            "stale run-0 must NOT overwrite pre-upgrade failed run-1"
        );
        // Submitting batch 0 with mismatched expected_batches=1 must return Conflict!
        assert!(matches!(
            st.commit(
                &WriteBatch::new(req("v1-shrink")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: s.clone(),
                        run_id: txt("run-1"),
                        batch_index: 1,
                        expected_batches: 3,
                        item_count: 10,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(120),
                    }
                ))
            ),
            Err(StorageError::Conflict { .. })
        ));
        // Retrying failed batch 1 Committed must complete run-1 (2/2, not wedged at 1/2)!
        st.commit(
            &WriteBatch::new(req("v1-retry-b1")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-1"),
                batch_index: 1,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(130),
            })),
        )
        .unwrap();
        assert!(
            st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete,
            "pre-upgrade v1 run-1 must reach 2/2 complete after retrying batch 1"
        );
        // p3/specialist-batched#3: cross-batch expected_batches Conflict on a different batch_index!
        st.commit(
            &WriteBatch::new(req("cb-b0")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-cb"),
                batch_index: 0,
                expected_batches: 3,
                item_count: 1,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(200),
            })),
        )
        .unwrap();
        assert!(matches!(
            st.commit(
                &WriteBatch::new(req("cb-b1-mismatch")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: s.clone(),
                        run_id: txt("run-cb"),
                        batch_index: 1,
                        expected_batches: 2,
                        item_count: 1,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(201),
                    }
                ))
            ),
            Err(StorageError::Conflict { .. })
        ));
        st.close().unwrap();
    }
    let _ = std::fs::remove_dir_all(&dir_v1);

    // 2. p3/red-team#2: atomic_write_0600 survives orphaned .tmp-<pid>-<seq>-<name> files across PID-1 restarts!
    let dir_tmp = temp_dir("p3-pid1-tmp");
    let cid = gbrain_next_storage::next_correlation_id();
    let last_seq: u64 = cid.rsplit('-').next().unwrap().parse().unwrap();
    let pid_val = std::process::id();
    for offset in 1..=8 {
        let orphan = dir_tmp.join(format!(
            ".tmp-{pid_val}-{}-{}",
            last_seq + offset,
            gbrain_next_storage::DIRTY_MARKER_FILE_NAME
        ));
        std::fs::write(&orphan, b"stale").unwrap();
    }
    gbrain_next_storage::atomic_write_0600(
        &dir_tmp,
        &dir_tmp.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME),
        b"pid=1\n",
    )
    .expect("atomic_write_0600 must survive orphaned .tmp-<pid>-<seq> files");
    assert_eq!(
        std::fs::read(dir_tmp.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME)).unwrap(),
        b"pid=1\n"
    );
    let _ = std::fs::remove_dir_all(&dir_tmp);

    // 3. p3/specialist-batched#3: non-regular files (dir at store.redb / lock) and 0-byte ReadOnly -> StoreCorrupt!
    let dir_nonreg = temp_dir("p3-nonreg");
    std::fs::create_dir(dir_nonreg.join(STORE_FILE_NAME)).unwrap();
    std::fs::create_dir(dir_nonreg.join(gbrain_next_storage::OWNER_LOCK_FILE_NAME)).unwrap();
    std::fs::create_dir(dir_nonreg.join(gbrain_next_storage::WRITER_LIVE_LOCK_FILE_NAME)).unwrap();
    let hooks_nr = gbrain_next_storage::OsStorageHooks::new(dir_nonreg.clone());
    assert!(!hooks_nr.is_writer_lock_held());
    assert!(hooks_nr.evict_page_cache().is_err());
    assert!(matches!(
        Storage::open(
            &dir_nonreg,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            }
        ),
        Err(StorageError::IoFailure { .. })
    ));
    assert!(matches!(
        Storage::open(&dir_nonreg, OpenOptions::default()),
        Err(StorageError::IoFailure { .. })
    ));
    let _ = std::fs::remove_dir_all(&dir_nonreg);

    let dir_zero = temp_dir("p3-zero-ro");
    std::fs::write(dir_zero.join(STORE_FILE_NAME), b"").unwrap();
    assert!(matches!(
        Storage::open(
            &dir_zero,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            }
        ),
        Err(StorageError::StoreCorrupt { .. })
    ));
    let _ = std::fs::remove_dir_all(&dir_zero);
}

#[test]
fn t22_pass4_pre_upgrade_same_ts_and_backfill_corruption() {
    let dir = temp_dir("p4-same-ts-backfill");
    let s = src("crm");
    // 1. Failing-first proof for p4/specialist-batched#1:
    // Seed run-old (b0 Committed t=100, expected=2) then run-1 (b0 Committed t=100, b1 Failed t=110, expected=2).
    // Strip w34_run:* from META_SCHEMA; reopen and commit run-old b1 Committed at t=120.
    // Superseded pre-upgrade run-old MUST NOT clobber active failed run-1!
    {
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        st.commit(
            &WriteBatch::new(req("p4-seed"))
                .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-old"),
                    batch_index: 0,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(100),
                }))
                .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-1"),
                    batch_index: 0,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(100),
                }))
                .push(WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-1"),
                    batch_index: 1,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Failed,
                    recorded_at_us: ts(110),
                })),
        )
        .unwrap();
        st.close().unwrap();
    }
    let strip_w34_meta = |d: &std::path::Path| {
        use redb::ReadableTable as _;
        let db = redb::Database::open(d.join(STORE_FILE_NAME)).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut meta = tx.open_table(META_SCHEMA).unwrap();
            let keys: Vec<String> = meta
                .iter()
                .unwrap()
                .filter_map(|item| {
                    let (k, _) = item.ok()?;
                    let ks = k.value().to_owned();
                    ks.starts_with("w34_run:").then_some(ks)
                })
                .collect();
            for k in keys {
                let _ = meta.remove(k.as_str()).unwrap();
            }
        }
        tx.commit().unwrap();
        db.close().unwrap();
    };
    strip_w34_meta(&dir);
    {
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        st.commit(
            &WriteBatch::new(req("p4-run-old-b1")).push(WriteOp::RecordBatchReceipt(
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-old"),
                    batch_index: 1,
                    expected_batches: 2,
                    item_count: 10,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(120),
                },
            )),
        )
        .unwrap();
        assert!(
            !st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete,
            "same-ts superseded pre-upgrade run-old must NOT overwrite active failed run-1"
        );
        st.close().unwrap();
    }

    // 2. p4/specialist-batched#3: direct incoming backfill + unrecorded-batch Conflict!
    strip_w34_meta(&dir);
    {
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        assert!(matches!(
            st.commit(
                &WriteBatch::new(req("p4-in-conflict")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: s.clone(),
                        run_id: txt("run-1"),
                        batch_index: 2,
                        expected_batches: 3,
                        item_count: 1,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(130),
                    }
                ))
            ),
            Err(StorageError::Conflict { .. })
        ));
        st.close().unwrap();
    }

    // 3. p4/specialist-batched#3 + p4/red-team#1: corrupt BATCH_RECEIPTS rows (expected_batches=0 or mismatched) -> StoreCorrupt!
    let dir_corrupt = temp_dir("p4-w34-corrupt");
    {
        let st = Storage::open(&dir_corrupt, OpenOptions::default()).unwrap();
        st.commit(
            &WriteBatch::new(req("c-seed")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-bad"),
                batch_index: 0,
                expected_batches: 2,
                item_count: 1,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(100),
            })),
        )
        .unwrap();
        st.close().unwrap();
    }
    strip_w34_meta(&dir_corrupt);
    {
        // Inject a corrupt BATCH_RECEIPTS row with expected_batches=0 on batch 0 alongside valid batch 1!
        let db = redb::Database::open(dir_corrupt.join(STORE_FILE_NAME)).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut br = tx.open_table(gbrain_next_storage::BATCH_RECEIPTS).unwrap();
            let bad = BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-bad"),
                batch_index: 0,
                expected_batches: 0,
                item_count: 1,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(100),
            };
            let mut k = b"crm\0run-bad\0".to_vec();
            k.extend_from_slice(&0_u32.to_be_bytes());
            br.insert(k.as_slice(), bad.encode().as_slice()).unwrap();
        }
        tx.commit().unwrap();
        db.close().unwrap();
    }
    {
        let st = Storage::open(&dir_corrupt, OpenOptions::default()).unwrap();
        let err = st
            .commit(
                &WriteBatch::new(req("c-trigger")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: s.clone(),
                        run_id: txt("run-bad"),
                        batch_index: 1,
                        expected_batches: 2,
                        item_count: 1,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(101),
                    },
                )),
            )
            .unwrap_err();
        assert!(
            matches!(err, StorageError::StoreCorrupt { .. }),
            "expected_batches=0 row in BATCH_RECEIPTS must trigger StoreCorrupt, got: {err:?}"
        );
        // p6/specialist-batched#8: retrying the exact corrupt batch_index=0 row also returns StoreCorrupt (not Conflict)!
        let retry_err = st
            .commit(
                &WriteBatch::new(req("c-retry-b0")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: s.clone(),
                        run_id: txt("run-bad"),
                        batch_index: 0,
                        expected_batches: 2,
                        item_count: 1,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(102),
                    },
                )),
            )
            .unwrap_err();
        assert!(
            matches!(retry_err, StorageError::StoreCorrupt { .. }),
            "retry targeting corrupt prev_batch row must return StoreCorrupt, got: {retry_err:?}"
        );
        st.close().unwrap();
    }

    // 3. p5/specialist-batched#2: out-of-range batch_index (>= expected_batches > 0),
    //    multi-row expected_batches=0 + valid row, and mismatched non-zero expected_batches!
    let corrupt_cases: [(&str, Vec<BatchReceipt>); 3] = [
        (
            "run-oob",
            vec![BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-oob"),
                batch_index: 2,
                expected_batches: 2,
                item_count: 1,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(100),
            }],
        ),
        (
            "run-zero-plus-valid",
            vec![
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-zero-plus-valid"),
                    batch_index: 0,
                    expected_batches: 0,
                    item_count: 1,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(100),
                },
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-zero-plus-valid"),
                    batch_index: 1,
                    expected_batches: 2,
                    item_count: 1,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(101),
                },
            ],
        ),
        (
            "run-mismatch-nonzero",
            vec![
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-mismatch-nonzero"),
                    batch_index: 0,
                    expected_batches: 2,
                    item_count: 1,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(100),
                },
                BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt("run-mismatch-nonzero"),
                    batch_index: 1,
                    expected_batches: 3,
                    item_count: 1,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(101),
                },
            ],
        ),
    ];
    for (run_name, rows) in corrupt_cases {
        let dir_case = temp_dir(&format!("p5-corrupt-{run_name}"));
        let st_init = Storage::open(&dir_case, OpenOptions::default()).unwrap();
        st_init.close().unwrap();
        {
            let db = redb::Database::open(dir_case.join(STORE_FILE_NAME)).unwrap();
            let tx = db.begin_write().unwrap();
            {
                let mut br = tx.open_table(gbrain_next_storage::BATCH_RECEIPTS).unwrap();
                for row in &rows {
                    let mut k = format!("crm\0{run_name}\0").into_bytes();
                    k.extend_from_slice(&row.batch_index.to_be_bytes());
                    br.insert(k.as_slice(), row.encode().as_slice()).unwrap();
                }
            }
            tx.commit().unwrap();
            db.close().unwrap();
        }
        let st = Storage::open(&dir_case, OpenOptions::default()).unwrap();
        let err = st
            .commit(&WriteBatch::new(req(&format!("trig-{run_name}"))).push(
                WriteOp::RecordBatchReceipt(BatchReceipt {
                    source_id: s.clone(),
                    run_id: txt(run_name),
                    batch_index: 3,
                    expected_batches: 4,
                    item_count: 1,
                    status: BatchReceiptStatus::Committed,
                    recorded_at_us: ts(105),
                }),
            ))
            .unwrap_err();
        assert!(
            matches!(err, StorageError::StoreCorrupt { .. }),
            "case {run_name} must trigger StoreCorrupt during W34 backfill, got: {err:?}"
        );
        st.close().unwrap();
        let _ = std::fs::remove_dir_all(&dir_case);
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir_corrupt);
}

#[test]
fn t23_step11_w34_stale_run_and_readonly_poison_barrier() {
    let dir = temp_dir("step11-w34-ro");
    let s = src("crm");

    // 1. adversarial-native#1: newer active failed run-2 (t=2000) MUST NOT be hijacked by delayed
    //    older run-1 arriving with batch 0 at t=1000 and batch 1 at t=2500!
    {
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        st.commit(
            &WriteBatch::new(req("r2-b0-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-2"),
                batch_index: 0,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Failed,
                recorded_at_us: ts(2000),
            })),
        )
        .unwrap();
        st.commit(
            &WriteBatch::new(req("r1-b0-stale")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-1"),
                batch_index: 0,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(1000),
            })),
        )
        .unwrap();
        st.commit(
            &WriteBatch::new(req("r1-b1-late")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-1"),
                batch_index: 1,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(2500),
            })),
        )
        .unwrap();
        assert!(
            !st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete,
            "stale run-1 (first_ts=1000) delivering b1 at t=2500 must NOT hijack active failed run-2 (t=2000)"
        );

        // Out-of-order single-run arrival lowers first_recorded_at_us via min():
        // run-3 b1 at t=5000, then b0 at t=3000 -> run-3.first_ts becomes 3000,
        // so newer run-4 starting at t=4000 (Failed) supersedes run-3!
        st.commit(
            &WriteBatch::new(req("r3-b1")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-3"),
                batch_index: 1,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(5000),
            })),
        )
        .unwrap();
        st.commit(
            &WriteBatch::new(req("r3-b0")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-3"),
                batch_index: 0,
                expected_batches: 2,
                item_count: 10,
                status: BatchReceiptStatus::Committed,
                recorded_at_us: ts(3000),
            })),
        )
        .unwrap();
        assert!(
            st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete
        );
        st.commit(
            &WriteBatch::new(req("r4-b0-fail")).push(WriteOp::RecordBatchReceipt(BatchReceipt {
                source_id: s.clone(),
                run_id: txt("run-4"),
                batch_index: 0,
                expected_batches: 1,
                item_count: 10,
                status: BatchReceiptStatus::Failed,
                recorded_at_us: ts(4000),
            })),
        )
        .unwrap();
        assert!(
            !st.compute_completeness(std::slice::from_ref(&s))
                .unwrap()
                .structured_index_complete,
            "run-4 (t=4000) must supersede run-3 whose lowered first_recorded_at_us is 3000"
        );
        st.close().unwrap();
    }

    // 2. adversarial-native#2 + #6: ReadOnly handle must NOT over-claim durable=true, and MUST fail
    //    closed when poison.marker appears or live writer terminates uncleanly after ReadOnly open!
    let dir_ro = temp_dir("step11-ro-poison");
    {
        let rw = Storage::open(&dir_ro, OpenOptions::default()).unwrap();
        rw.commit(
            &WriteBatch::new(req("p1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "crm",
                "p1",
                "ro-visible",
                PolicyKey::public_world(src("crm")),
            )))),
        )
        .unwrap();
        let ro = Storage::open(
            &dir_ro,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        // adversarial-native#6 / outside-voice#9: ReadOnly does not probe full-sync -> durable=false
        assert!(
            !ro.is_durable(),
            "ReadOnly handle must not claim durable=true without probing"
        );
        assert!(
            !ro.health().unwrap().durable,
            "ReadOnly health().durable must be false"
        );
        assert!(ro.get_page_meta(pid(1), &local_scope()).is_ok());

        // Scenario B1: writer hits fsync EIO and writes poison.marker -> already-open ReadOnly MUST fail closed!
        std::fs::write(
            dir_ro.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
            b"gnx-io-sim-1\n",
        )
        .unwrap();
        let err = ro.get_page_meta(pid(1), &local_scope()).unwrap_err();
        assert!(
            matches!(err, StorageError::KernelPoisoned { .. }),
            "already-open ReadOnly must fail closed with KernelPoisoned when poison.marker appears, got: {err:?}"
        );
        ro.close().unwrap();

        // Scenario B3: a fresh ReadOnly opened AFTER poison.marker (runs d33 + integrity check) works,
        // until a NEW poison.marker replaces it!
        let ro_after = Storage::open(
            &dir_ro,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        assert!(ro_after.health().unwrap().recovery_barrier_ran);
        assert!(ro_after.get_page_meta(pid(1), &local_scope()).is_ok());
        std::fs::write(
            dir_ro.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
            b"gnx-io-sim-2\n",
        )
        .unwrap();
        let err2 = ro_after.get_page_meta(pid(1), &local_scope()).unwrap_err();
        assert!(
            matches!(err2, StorageError::KernelPoisoned { .. }),
            "ReadOnly must fail closed when a newer poison.marker appears, got: {err2:?}"
        );
        ro_after.close().unwrap();
        std::fs::remove_file(dir_ro.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)).unwrap();

        // Scenario B2: clean close of rw does NOT break ro, whereas unclean writer death (dirty marker
        // left without owner lock) DOES fail closed!
        let ro_clean = Storage::open(
            &dir_ro,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        assert!(ro_clean.get_page_meta(pid(1), &local_scope()).is_ok());
        rw.close().unwrap();
        assert!(
            ro_clean.get_page_meta(pid(1), &local_scope()).is_ok(),
            "clean writer close must NOT break already-open ReadOnly handle"
        );
        // Simulate a crashed / persist-failed writer leaving .dirty.marker without holding owner lock:
        std::fs::write(
            dir_ro.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME),
            b"pid=99999 seq=42\n",
        )
        .unwrap();
        let err3 = ro_clean.get_page_meta(pid(1), &local_scope()).unwrap_err();
        assert!(
            matches!(err3, StorageError::KernelPoisoned { .. }),
            "ReadOnly must fail closed on unclean writer death (.dirty.marker without lock), got: {err3:?}"
        );
        ro_clean.close().unwrap();
    }

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir_ro);
}

#[test]
fn t24_pass6_ro_latch_recovery_gen_marker_security_and_lock_isolation() {
    let dir = temp_dir("p6-ro-latch");

    // 1. p6/red-team#1: ReadOnly poison latches self.poisoned permanently and never un-poisons after recovery!
    {
        let rw = Storage::open(&dir, OpenOptions::default()).unwrap();
        rw.commit(
            &WriteBatch::new(req("p1")).push(WriteOp::UpsertPage(Box::new(page_input(
                1,
                "crm",
                "p1",
                "body-1",
                PolicyKey::public_world(src("crm")),
            )))),
        )
        .unwrap();
        let ro_latch = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        let ro_idle = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();

        std::fs::write(
            dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
            b"gnx-io-latch-1\n",
        )
        .unwrap();
        assert!(matches!(
            ro_latch.get_page_meta(pid(1), &local_scope()),
            Err(StorageError::KernelPoisoned { .. })
        ));
        assert!(
            ro_latch.is_poisoned(),
            "ReadOnly poison detection must latch is_poisoned() == true"
        );

        // p6/specialist-batched#10: ReadOnly opened while poisoned writer still holds lock works even after rw closes!
        let ro_post_poison = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        assert!(ro_post_poison.get_page_meta(pid(1), &local_scope()).is_ok());
        drop(rw);
        assert!(
            ro_post_poison.get_page_meta(pid(1), &local_scope()).is_ok(),
            "closing already-poisoned writer must NOT invalidate post-poison verified ReadOnly"
        );

        // Recovery writer opens (bumps .recovery.gen and clears poison.marker) and closes cleanly!
        let rw_rec = Storage::open(&dir, OpenOptions::default()).unwrap();
        rw_rec.close().unwrap();

        // ro_latch MUST stay permanently poisoned!
        assert!(ro_latch.is_poisoned());
        assert!(matches!(
            ro_latch.get_page_meta(pid(1), &local_scope()),
            Err(StorageError::KernelPoisoned { .. })
        ));
        // ro_idle MUST catch the recovery cycle via .recovery.gen!
        assert!(matches!(
            ro_idle.get_page_meta(pid(1), &local_scope()),
            Err(StorageError::KernelPoisoned { .. })
        ));
        assert!(ro_idle.is_poisoned());
        // ro_post_poison MUST ALSO latch poisoned after the recovery writer ran!
        assert!(matches!(
            ro_post_poison.get_page_meta(pid(1), &local_scope()),
            Err(StorageError::KernelPoisoned { .. })
        ));

        ro_latch.close().unwrap();
        ro_idle.close().unwrap();
        ro_post_poison.close().unwrap();
    }

    // 2. p6/specialist-batched#4: identical poison.marker content recreated after marker cleared is still caught!
    {
        std::fs::write(
            dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
            b"gnx-io-1-1\n",
        )
        .unwrap();
        let ro = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        assert!(ro.get_page_meta(pid(1), &local_scope()).is_ok());
        std::fs::remove_file(dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)).unwrap();
        assert!(ro.get_page_meta(pid(1), &local_scope()).is_ok());
        std::fs::write(
            dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
            b"gnx-io-1-1\n",
        )
        .unwrap();
        assert!(matches!(
            ro.get_page_meta(pid(1), &local_scope()),
            Err(StorageError::KernelPoisoned { .. })
        ));
        ro.close().unwrap();
        std::fs::remove_file(dir.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)).unwrap();
    }

    // 3. p6/red-team#3: concurrent ReadOnly reads while .dirty.marker exists MUST NOT cause StoreLocked on ReadWrite::open!
    {
        std::fs::write(
            dir.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME),
            b"pid=99999 ts=1 seq=1\n",
        )
        .unwrap();
        let ro = Arc::new(
            Storage::open(
                &dir,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
            )
            .unwrap(),
        );
        let stop = Arc::new(AtomicBool::new(false));
        let ro_t = Arc::clone(&ro);
        let stop_t = Arc::clone(&stop);
        let reader = thread::spawn(move || {
            while !stop_t.load(Ordering::Relaxed) {
                let _ = ro_t.get_page_meta(pid(1), &local_scope());
            }
        });
        for _ in 0..8 {
            let rw = Storage::open(&dir, OpenOptions::default()).expect(
                "ReadOnly liveness probes must NEVER cause spurious StoreLocked on ReadWrite::open",
            );
            rw.close().unwrap();
            std::fs::write(
                dir.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME),
                b"pid=99999 ts=2 seq=2\n",
            )
            .unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        reader.join().unwrap();
        let _ = std::fs::remove_file(dir.join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME));
    }

    // 4. p6/specialist-batched#9: symlinked & directory poison.marker fail closed on ReadOnly!
    #[cfg(unix)]
    {
        let dir_sec = temp_dir("p6-marker-sec");
        let rw = Storage::open(&dir_sec, OpenOptions::default()).unwrap();
        rw.close().unwrap();
        std::fs::create_dir(dir_sec.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)).unwrap();
        assert!(matches!(
            Storage::open(
                &dir_sec,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
            ),
            Err(StorageError::IoFailure { .. })
        ));
        std::fs::remove_dir(dir_sec.join(gbrain_next_storage::POISON_MARKER_FILE_NAME)).unwrap();
        std::os::unix::fs::symlink(
            dir_sec.join(STORE_FILE_NAME),
            dir_sec.join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
        )
        .unwrap();
        assert!(matches!(
            Storage::open(
                &dir_sec,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
            ),
            Err(StorageError::IoFailure { .. })
        ));
        let _ = std::fs::remove_dir_all(&dir_sec);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t25_p7_recovery_gen_and_live_lock_negative_guards() {
    use gbrain_next_storage::{
        OsStorageHooks, RECOVERY_GEN_FILE_NAME, StorageHooks, WRITER_LIVE_LOCK_FILE_NAME,
    };

    let dir = temp_dir("p7-recovery-gen-live-lock");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();

    // 1. Unix 0600 permissions on .gbrain-writer-live.lock and .recovery.gen after recovery bump.
    let hooks = OsStorageHooks::new(dir.clone());
    assert_eq!(hooks.recovery_generation().unwrap(), 0);
    assert_eq!(hooks.bump_recovery_generation().unwrap(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let live_mode = std::fs::metadata(dir.join(WRITER_LIVE_LOCK_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            live_mode, 0o600,
            ".gbrain-writer-live.lock must be 0600, got {live_mode:o}"
        );
        let gen_mode = std::fs::metadata(dir.join(RECOVERY_GEN_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            gen_mode, 0o600,
            ".recovery.gen must be 0600, got {gen_mode:o}"
        );
    }
    st.close().unwrap();

    // 2. Non-numeric .recovery.gen -> InvalidData; u64::MAX -> overflow InvalidData.
    std::fs::write(dir.join(RECOVERY_GEN_FILE_NAME), b"bad\n").unwrap();
    assert_eq!(
        hooks.recovery_generation().unwrap_err().kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        hooks.bump_recovery_generation().unwrap_err().kind(),
        std::io::ErrorKind::InvalidData
    );
    std::fs::write(dir.join(RECOVERY_GEN_FILE_NAME), format!("{}\n", u64::MAX)).unwrap();
    assert_eq!(hooks.recovery_generation().unwrap(), u64::MAX);
    assert_eq!(
        hooks.bump_recovery_generation().unwrap_err().kind(),
        std::io::ErrorKind::InvalidData
    );
    std::fs::remove_file(dir.join(RECOVERY_GEN_FILE_NAME)).unwrap();

    // 3. Directory at .recovery.gen -> error on read & bump.
    std::fs::create_dir(dir.join(RECOVERY_GEN_FILE_NAME)).unwrap();
    assert!(hooks.recovery_generation().is_err());
    assert!(hooks.bump_recovery_generation().is_err());
    std::fs::remove_dir(dir.join(RECOVERY_GEN_FILE_NAME)).unwrap();

    // 4. Symlinked .recovery.gen and symlinked .gbrain-writer-live.lock refused fail-closed.
    #[cfg(unix)]
    {
        let decoy = dir.join("decoy.txt");
        std::fs::write(&decoy, b"0\n").unwrap();
        std::os::unix::fs::symlink(&decoy, dir.join(RECOVERY_GEN_FILE_NAME)).unwrap();
        assert!(hooks.recovery_generation().is_err());
        assert!(hooks.bump_recovery_generation().is_err());
        std::fs::remove_file(dir.join(RECOVERY_GEN_FILE_NAME)).unwrap();

        std::fs::remove_file(dir.join(WRITER_LIVE_LOCK_FILE_NAME)).unwrap();
        std::os::unix::fs::symlink(&decoy, dir.join(WRITER_LIVE_LOCK_FILE_NAME)).unwrap();
        assert!(
            matches!(
                Storage::open(&dir, OpenOptions::default()),
                Err(StorageError::IoFailure { .. })
            ),
            "ReadWrite open MUST fail closed when .gbrain-writer-live.lock is a symlink"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t26_stage1_b_privacy_pg_golden_hashes_withdrawals_purges_and_backfill() {
    use gbrain_next_storage::{
        FactBlockKind, FactPurgeInput, FactWithdrawalInput, META_KEY_FORMAT,
        META_KEY_WITHDRAWALS_BACKFILL, STORE_FORMAT_VERSION, fact_fingerprint_v1_hex,
        fact_fingerprint_v2_hex, legacy_withdrawn_prefix_16,
    };

    // 1. All 24 PostgreSQL golden vectors match v2 (gbrain_fact_fingerprint) & v1 (gbrain_fact_fingerprint_v1) byte-for-byte.
    let golden: [(&str, &str, &str); 24] = [
        (
            "Alice works at Acme.",
            "5be373e2af3711a78fe9e1edfe8308e2632872351c5b76449545b96b34983244",
            "8574c41b1063b50e50bf46a9825e1c05cdc105817472aeaa0942141af552a9cd",
        ),
        (
            "alice works at acme",
            "5be373e2af3711a78fe9e1edfe8308e2632872351c5b76449545b96b34983244",
            "5be373e2af3711a78fe9e1edfe8308e2632872351c5b76449545b96b34983244",
        ),
        (
            "ALICE   WORKS\tAT\nACME!!",
            "5be373e2af3711a78fe9e1edfe8308e2632872351c5b76449545b96b34983244",
            "abc7ef3e9edae5753e201ac2e9ee2f2fea579e2ab7bfb264a2351517a2177b19",
        ),
        (
            "  leading and trailing  ",
            "2f5342d289b88dceed4f7407da698a273299607167eb5cab5d0fdecbcceb988f",
            "2f5342d289b88dceed4f7407da698a273299607167eb5cab5d0fdecbcceb988f",
        ),
        (
            "Uses C++ and C#, not C.",
            "23203ddf56b08c28850a56597ab4e6953cfbef08148de9975d2e1d2c2efc8757",
            "d648cb1b9efa90ad8582b3042c404d47a9c2e4ffcf5f6ceaab93413e110e3e1c",
        ),
        (
            "Prefers F# over F.",
            "974435f8cc320c9a43c2dc5dfabd21cdb48c183b0efa80b201c96aff8f48b8fe",
            "bfde901403e9d756c698c36e2635d6f0b94c691f907f0dce677cd11c561505f3",
        ),
        (
            "Ships .NET 8 and Node.js 22",
            "9afd4c6a07f052411c99ea455fe67b45b1e2b4bb581ea0b7da5a39677fe48592",
            "9afd4c6a07f052411c99ea455fe67b45b1e2b4bb581ea0b7da5a39677fe48592",
        ),
        (
            "Version 3.5 shipped...",
            "d2d866ca4642acd4a96a7350d7f4f53a8fcc2a76431fb3713b530df1f2ab970e",
            "6b164c3028268994f4ed85d8823427f43259bd58e90209b81a2ba840f777d53a",
        ),
        (
            "Ends with dots...",
            "40365db533bc9fcea1e902b91ab9f1279d7bba0642f331f3f2cd562696c436c7",
            "acec85c3c0e230e1281df73d012e5e5e041b1396ae9721969a3aa73f277d18ac",
        ),
        (
            "Wait\u{2014}what? \u{201c}Quoted\u{201d} \u{2018}single\u{2019} \u{00ab}guillemets\u{00bb} \u{2039}one\u{203a}",
            "990f023795497691dee6d63996886231a88793235c1ae3ef75d52eab4ed344bf",
            "4ba761096cbf73927a742f8f2fc67a25e677dfa016652ff43240d3fa50eafa30",
        ),
        (
            "Tabs\tand\u{00a0}nbsp\u{2003}em space",
            "e770628f0317a0a7f467f913421e31cf76ddc918c00e3be7d9d1a751e03bc5e2",
            "e770628f0317a0a7f467f913421e31cf76ddc918c00e3be7d9d1a751e03bc5e2",
        ),
        (
            "Ellipsis\u{2026} and bullet \u{2022} and middot \u{00b7}",
            "50135e65b2ed9e39d6d8a03271af0676157e6ee5b3d1a3ee98b3f3570369cba3",
            "a18b1bff0268559fd211d8f40a8c799892d670f30d1c6adc327738c742cd8af0",
        ),
        (
            "\u{00a1}Hola! \u{00bf}Qu\u{00e9} tal?",
            "5b89c4b5de30d2978de26003351e471fe564dfb80eae74d8836fe9c833588e7f",
            "f02edd94e83208d1e3f2233c11c679ea5e8b9b6b94d44b85f39fa9290f53bceb",
        ),
        (
            "\u{00dc}n\u{00ef}c\u{00f6}d\u{00e9} Stra\u{00df}e \u{00c6}\u{00d8}\u{00c5}",
            "aea2836d25e1212e5eac00a19170efcf0e48e57f5954c12cbf9196ba1a3d1262",
            "aea2836d25e1212e5eac00a19170efcf0e48e57f5954c12cbf9196ba1a3d1262",
        ),
        (
            "Mixed CASE \u{0130}stanbul",
            "a5768d42b3cc5adcae915e3a28cf4a9b14fbde3a403ee65058d61ce81b40553f",
            "a5768d42b3cc5adcae915e3a28cf4a9b14fbde3a403ee65058d61ce81b40553f",
        ),
        (
            "a.b.c. d",
            "256bd65773afcc75192a83ec308437afbf7a9eb9acc5b635136ccf45b47d1543",
            "0f704e4edf108337328f234f9a8eab79759ca88f95f767fa1e5a7e0c3cf0e8c4",
        ),
        (
            "trailing dot.",
            "80387064f838f994e83a7dd383e33b28e212482c34a12b7a5d2490a3e44ef84e",
            "fc884b2532eb233db7afad9c0a4ae05a9f67fe24f8af1ad10cfb5691823c2dff",
        ),
        (
            "x",
            "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
            "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
        ),
        (
            "Under_score and back\\slash",
            "aacd14cd1344514f73f66dd654ae574112496a7a1f43861a87d27fa837e263d5",
            "aed15d3a47a1416efae8a0cab6a082110374a4f36986f85b1112424e402006ca",
        ),
        (
            "Apostrophe's and \"double\" quotes",
            "ef5570ee0426b8beb53a7a9d1f2ca1229e5434eaa88f7a52de8c061fdee2e85f",
            "08fbc45a1cf8305f6c34d4c546a5bda4bcdcc84f52e2a9778faacba565d052e1",
        ),
        (
            "line one\r\nline two",
            "e490ed577595f61675761642aa202c2f1f59ef292f58c24fe0b431b05eeb86ec",
            "e490ed577595f61675761642aa202c2f1f59ef292f58c24fe0b431b05eeb86ec",
        ),
        (
            "multi   spaces    inside",
            "415e44a8350a382a846ed8ddf009d6f149a6a8dcd0a6c2f82d1161d7981713d9",
            "415e44a8350a382a846ed8ddf009d6f149a6a8dcd0a6c2f82d1161d7981713d9",
        ),
        (
            "emoji \u{1f389} party",
            "9fd4866107fe36e30163a7c87d0a53c6724dc5bc25eaf8e98450fedf048c2b47",
            "9fd4866107fe36e30163a7c87d0a53c6724dc5bc25eaf8e98450fedf048c2b47",
        ),
        (
            "",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ),
    ];
    for (claim, exp_v2, exp_v1) in golden {
        assert_eq!(
            fact_fingerprint_v2_hex(claim),
            exp_v2,
            "v2 hash for {claim:?}"
        );
        assert_eq!(
            fact_fingerprint_v1_hex(claim),
            exp_v1,
            "v1 hash for {claim:?}"
        );
    }

    // 2. Persistent FACT_WITHDRAWALS, FACT_PURGES, GST-2346 member isolation, legacy 16-hex backfill, zero format bump.
    let dir = temp_dir("stage1-b-privacy");
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    assert_eq!(STORE_FORMAT_VERSION, 1);
    assert!(st.has_withdrawals_backfill_marker().unwrap());
    let _ = (META_KEY_FORMAT, META_KEY_WITHDRAWALS_BACKFILL);

    let people = SourceNamespace::new("people").unwrap();
    let alice = PageSlug::new("people/alice-example").unwrap();
    let bob = PageSlug::new("people/bob-example").unwrap();
    let mem_alice = PageSlug::new("memory/members/alice-example").unwrap();
    let mem_bob = PageSlug::new("memory/members/bob-example").unwrap();

    // Source-wide withdrawal (subject = None => "*") blocks people/alice & people/bob, NEVER memory/members/alice (GST-2346).
    let batch = WriteBatch::new(RequestId::new("b-priv-1").unwrap())
        .push(WriteOp::RecordFactWithdrawal(
            FactWithdrawalInput::for_claim(
                people.clone(),
                None,
                "Global secret claim.",
                ts(100),
                SafeText::new("user_requested").unwrap(),
            ),
        ))
        .push(WriteOp::RecordFactWithdrawal(
            FactWithdrawalInput::for_claim(
                people.clone(),
                Some(mem_alice.clone()),
                "Alice private member claim.",
                ts(101),
                SafeText::new("user_requested").unwrap(),
            ),
        ))
        .push(WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
            people.clone(),
            Some(alice.clone()),
            "Purged claim!",
            ts(102),
        )))
        .push(WriteOp::RecordFactWithdrawal(
            FactWithdrawalInput::for_legacy_prefix(
                people.clone(),
                Some(bob.clone()),
                &legacy_withdrawn_prefix_16("Legacy #12087 claim."),
                ts(103),
                SafeText::new("backfill").unwrap(),
            ),
        ));
    st.commit(&batch).unwrap();

    // Source-wide matches normal pages across punctuation variants, NOT member pages.
    let hit_a = st
        .check_fact_blocked(&people, &alice, "global secret claim!!")
        .unwrap()
        .unwrap();
    assert_eq!(hit_a.kind, FactBlockKind::Withdrawn);
    assert_eq!(hit_a.fingerprint_prefix.len(), 16);
    assert!(
        st.check_fact_blocked(&people, &bob, "GLOBAL SECRET CLAIM")
            .unwrap()
            .is_some()
    );
    assert!(
        st.check_fact_blocked(&people, &mem_alice, "Global secret claim.")
            .unwrap()
            .is_none()
    );

    // Member-page withdrawal matches ONLY its own member page, NOT bob's member page or general pages.
    assert!(
        st.check_fact_blocked(&people, &mem_alice, "alice private member claim")
            .unwrap()
            .is_some()
    );
    assert!(
        st.check_fact_blocked(&people, &mem_bob, "Alice private member claim.")
            .unwrap()
            .is_none()
    );
    assert!(
        st.check_fact_blocked(&people, &alice, "Alice private member claim.")
            .unwrap()
            .is_none()
    );

    // FACT_PURGES returns Purged.
    let hit_p = st
        .check_fact_blocked(&people, &alice, "purged claim")
        .unwrap()
        .unwrap();
    assert_eq!(hit_p.kind, FactBlockKind::Purged);

    // Legacy 16-hex truncated struck prefix matches.
    let hit_l = st
        .check_fact_blocked(&people, &bob, "Legacy #12087 claim.")
        .unwrap()
        .unwrap();
    assert_eq!(hit_l.kind, FactBlockKind::Withdrawn);

    // Second call to record_withdrawals_backfill is an idempotent no-op returning 0.
    assert!(st.has_withdrawals_backfill_marker().unwrap());
    assert_eq!(st.record_withdrawals_backfill(&[]).unwrap(), 0);

    // Negative validate_fact_hashes checks & oversized FactWithdrawalRow cap.
    for bad in [
        FactWithdrawalInput {
            source_id: people.clone(),
            subject: Some(alice.clone()),
            fp_v2: None,
            fp_v1: None,
            legacy_prefix_16: None,
            withdrawn_at_us: ts(200),
            reason: SafeText::new("r").unwrap(),
        },
        FactWithdrawalInput {
            source_id: people.clone(),
            subject: Some(alice.clone()),
            fp_v2: Some("abc".into()),
            fp_v1: None,
            legacy_prefix_16: None,
            withdrawn_at_us: ts(200),
            reason: SafeText::new("r").unwrap(),
        },
        FactWithdrawalInput {
            source_id: people.clone(),
            subject: Some(alice.clone()),
            fp_v2: None,
            fp_v1: Some("z".repeat(64)),
            legacy_prefix_16: None,
            withdrawn_at_us: ts(200),
            reason: SafeText::new("r").unwrap(),
        },
        FactWithdrawalInput {
            source_id: people.clone(),
            subject: Some(alice.clone()),
            fp_v2: None,
            fp_v1: None,
            legacy_prefix_16: Some("0123456789abcde".into()),
            withdrawn_at_us: ts(200),
            reason: SafeText::new("r").unwrap(),
        },
        FactWithdrawalInput::for_claim(
            people.clone(),
            Some(alice.clone()),
            "oversized reason",
            ts(200),
            SafeText::new("x".repeat(262_144)).unwrap(),
        ),
    ] {
        let err = st
            .commit(&WriteBatch::new(req("bad-fw")).push(WriteOp::RecordFactWithdrawal(bad)))
            .unwrap_err();
        assert!(
            matches!(
                err,
                StorageError::InvalidArgument { .. } | StorageError::BatchLimitExceeded { .. }
            ),
            "{err:?}"
        );
    }

    // Idempotent retry across different timestamps replays cleanly without Conflict.
    let w1 = st
        .commit(
            &WriteBatch::new(req("idem-fw")).push(WriteOp::RecordFactWithdrawal(
                FactWithdrawalInput::for_claim(
                    people.clone(),
                    Some(alice.clone()),
                    "idempotent retry claim",
                    ts(300),
                    SafeText::new("r").unwrap(),
                ),
            )),
        )
        .unwrap();
    assert!(!w1.replayed);
    let w2 = st
        .commit(
            &WriteBatch::new(req("idem-fw")).push(WriteOp::RecordFactWithdrawal(
                FactWithdrawalInput::for_claim(
                    people.clone(),
                    Some(alice.clone()),
                    "idempotent retry claim",
                    ts(999),
                    SafeText::new("r").unwrap(),
                ),
            )),
        )
        .unwrap();
    assert!(w2.replayed);

    // Bulk >64 withdrawals/purges commit atomically in ONE WriteOp!
    let bulk_w: Vec<FactWithdrawalInput> = (0..80)
        .map(|i| {
            FactWithdrawalInput::for_claim(
                people.clone(),
                Some(alice.clone()),
                &format!("bulk withdrawn claim {i}"),
                ts(400),
                SafeText::new("bulk").unwrap(),
            )
        })
        .collect();
    let bulk_p: Vec<FactPurgeInput> = (0..80)
        .map(|i| {
            FactPurgeInput::for_claim(
                people.clone(),
                Some(alice.clone()),
                &format!("bulk purged claim {i}"),
                ts(401),
            )
        })
        .collect();
    st.commit(
        &WriteBatch::new(req("bulk-80"))
            .push(WriteOp::RecordFactWithdrawals(bulk_w))
            .push(WriteOp::RecordFactPurges(bulk_p)),
    )
    .unwrap();
    assert_eq!(
        st.check_fact_blocked(&people, &alice, "bulk withdrawn claim 79")
            .unwrap()
            .unwrap()
            .kind,
        FactBlockKind::Withdrawn
    );
    assert_eq!(
        st.check_fact_blocked(&people, &alice, "bulk purged claim 79")
            .unwrap()
            .unwrap()
            .kind,
        FactBlockKind::Purged
    );

    // Idempotency request_sha256 must separate wildcard subject=None (0x01) from page-scoped subject=Some("*") (0x02 "*").
    let star_slug = PageSlug::new("*").unwrap();
    st.commit(
        &WriteBatch::new(req("star-idem-w")).push(WriteOp::RecordFactWithdrawal(
            FactWithdrawalInput::for_claim(
                people.clone(),
                None,
                "Wildcard vs star withdrawal",
                ts(410),
                SafeText::new("test").unwrap(),
            ),
        )),
    )
    .unwrap();
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("star-idem-w")).push(WriteOp::RecordFactWithdrawal(
                FactWithdrawalInput::for_claim(
                    people.clone(),
                    Some(star_slug.clone()),
                    "Wildcard vs star withdrawal",
                    ts(410),
                    SafeText::new("test").unwrap(),
                ),
            ))
        ),
        Err(StorageError::Conflict { .. })
    ));
    st.commit(
        &WriteBatch::new(req("star-idem-p")).push(WriteOp::RecordFactPurge(
            FactPurgeInput::for_claim(people.clone(), None, "Wildcard vs star purge", ts(411)),
        )),
    )
    .unwrap();
    assert!(matches!(
        st.commit(
            &WriteBatch::new(req("star-idem-p")).push(WriteOp::RecordFactPurge(
                FactPurgeInput::for_claim(
                    people.clone(),
                    Some(star_slug),
                    "Wildcard vs star purge",
                    ts(411),
                ),
            ))
        ),
        Err(StorageError::Conflict { .. })
    ));

    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
