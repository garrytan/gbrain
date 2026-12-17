//! Integration tests for the public `gbrain-next` embeddable facade crate.

use std::fs;
use std::path::PathBuf;

use gbrain_next::{
    Brain, DeleteMode, ERROR_REGISTRY, Error, OpenOptions, PutPageRequest, lookup_error_code,
};
use gbrain_next_domain::{
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageReaders, PageSlug, Principal, RequestId, SafeText,
    SourceNamespace, TimestampUs, WireCallerAccess,
};
use gbrain_next_index::{IngestOptions, SearchRequest, parse_facts_fence};
use gbrain_next_storage::PolicyKey;
struct TempDir(PathBuf);
impl TempDir {
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn tempdir() -> std::io::Result<TempDir> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let p = std::env::temp_dir().join(format!(
        "gbrain-next-facade-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&p)?;
    Ok(TempDir(p))
}

fn src(s: &str) -> SourceNamespace {
    SourceNamespace::new(s).expect("valid source")
}
fn slug(s: &str) -> PageSlug {
    PageSlug::new(s).expect("valid slug")
}

#[test]
fn error_size_and_shared_ts_registry_compat() {
    assert_eq!(std::mem::size_of::<Error>(), 8);
    let ts_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../src/core/error-registry.ts");
    let ts_src = fs::read_to_string(&ts_path).expect("read src/core/error-registry.ts");
    let mut shared_count = 0usize;
    let mut rust_only_count = 0usize;
    for entry in ERROR_REGISTRY {
        assert!(
            !entry.summary.is_empty(),
            "empty summary for {}",
            entry.code
        );
        assert!(
            !entry.suggestion.is_empty(),
            "empty suggestion for {}",
            entry.code
        );
        assert_eq!(lookup_error_code(entry.code), Some(entry));
        if entry.shared_with_ts {
            shared_count += 1;
            let needle = format!("code: '{}'", entry.code);
            let alt = format!("'{}':", entry.code);
            let bare = format!("{}:", entry.code);
            assert!(
                ts_src.contains(&needle) || ts_src.contains(&alt) || ts_src.contains(&bare),
                "shared code '{}' missing from src/core/error-registry.ts",
                entry.code
            );
        } else {
            rust_only_count += 1;
            assert!(
                entry.code.starts_with("rust_"),
                "non-shared code must have rust_ prefix: {}",
                entry.code
            );
        }
    }
    assert!(shared_count >= 10);
    assert!(rust_only_count >= 6);
}

#[test]
fn local_and_remote_trust_boundaries_and_purge_consent() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("public-doc"),
            "Public Doc",
            "# Public\n\nPublic quarterly roadmap alpha.",
        ))
        .unwrap();

    let mut priv_req = PutPageRequest::new(
        src("notes"),
        slug("private-doc"),
        "Private Doc",
        "# Private\n\nSecret compensation beta.",
    );
    let mut priv_pol = PolicyKey::public_world(src("notes"));
    priv_pol.is_private = true;
    priv_req.policy_key = Some(priv_pol);
    local.put_page(priv_req).unwrap();

    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let mut mem_req = PutPageRequest::new(
        src("notes"),
        slug("alice-doc"),
        "Alice Doc",
        "# Alice\n\nMember confidential gamma.",
    );
    let mut mem_pol = PolicyKey::public_world(src("notes"));
    mem_pol.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    mem_req.policy_key = Some(mem_pol);
    local.put_page(mem_req).unwrap();

    assert_eq!(local.list_pages(None, None, false, 100).unwrap().len(), 3);

    let anon = brain.remote_anonymous();
    assert_eq!(anon.list_pages(None, None, false, 100).unwrap().len(), 1);
    assert_eq!(
        anon.get_page(&src("notes"), &slug("private-doc"))
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert_eq!(
        anon.get_page(&src("notes"), &slug("alice-doc"))
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert_eq!(
        anon.search(&SearchRequest::new("compensation beta", 10))
            .unwrap()
            .hits
            .len(),
        0
    );

    let alice_remote = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![alice],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_eq!(
        alice_remote
            .list_pages(None, None, false, 100)
            .unwrap()
            .len(),
        2
    );
    assert!(
        alice_remote
            .get_page(&src("notes"), &slug("alice-doc"))
            .is_ok()
    );
    assert_eq!(
        alice_remote
            .get_page(&src("notes"), &slug("private-doc"))
            .unwrap_err()
            .code(),
        "not_found"
    );

    // Remote purge is refused with permission_denied
    let rerr = alice_remote
        .delete_page(
            &src("notes"),
            &slug("public-doc"),
            DeleteMode::Purge {
                confirm_purge: true,
            },
            None,
        )
        .unwrap_err();
    assert_eq!(rerr.code(), "permission_denied");

    // Local purge without confirm_purge fails with exit 3 confirmation_required and does NOT delete
    let cerr = local
        .delete_page(
            &src("notes"),
            &slug("public-doc"),
            DeleteMode::Purge {
                confirm_purge: false,
            },
            None,
        )
        .unwrap_err();
    assert_eq!(cerr.code(), "confirmation_required");
    assert_eq!(cerr.exit_code(), 3);
    assert_eq!(cerr.reason(), Some("purge_confirmation_required"));
    assert_eq!(cerr.fix().next, "ask_user");
    assert!(local.get_page(&src("notes"), &slug("public-doc")).is_ok());

    // Local purge with confirm_purge succeeds
    let del = local
        .delete_page(
            &src("notes"),
            &slug("public-doc"),
            DeleteMode::Purge {
                confirm_purge: true,
            },
            None,
        )
        .unwrap();
    assert!(del.purged);
    assert_eq!(
        local
            .get_page(&src("notes"), &slug("public-doc"))
            .unwrap_err()
            .code(),
        "not_found"
    );
}

#[test]
fn crud_slice_links_timeline_w32_and_alias_w186() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let ts = TimestampUs::new(1_700_000_000_000_000).unwrap();

    let mut p1 = PutPageRequest::new(
        src("notes"),
        slug("alpha-note"),
        "Alpha Note",
        "# Alpha\nLine two\nLine three\n\n## Details\nLinks to [[beta-note]].",
    );
    p1.updated_at_us = Some(ts);
    p1.aliases = vec!["Caf\u{00e9} Alpha".into()];
    local.put_page(p1).unwrap();

    let mut p2 = PutPageRequest::new(
        src("notes"),
        slug("beta-note"),
        "Beta Note",
        "# Beta\nSecond page at identical timestamp.",
    );
    p2.updated_at_us = Some(ts);
    p2.aliases = vec!["Cafe\u{0301} Alpha".into()]; // NFD collides with NFC Café Alpha (W186)
    local.put_page(p2).unwrap();

    // W32 equal timestamp deterministic byte tie-break (alpha-note < beta-note)
    let tl_eq = local.timeline(Some(&src("notes")), None, 10).unwrap();
    assert_eq!(tl_eq.len(), 2);
    assert_eq!(tl_eq[0].slug.as_str(), "alpha-note");
    assert_eq!(tl_eq[1].slug.as_str(), "beta-note");

    // Edit page unique & non-unique
    local
        .edit_page(
            &src("notes"),
            &slug("alpha-note"),
            Some("Line two"),
            "Line TWO edited",
            None,
        )
        .unwrap();
    let slice = local
        .get_page_slice(&src("notes"), "alpha-note#line=2-3", None, None)
        .unwrap();
    assert_eq!(slice.content, "Line TWO edited\nLine three");
    assert!(slice.truncated);
    let sec_slice = local
        .get_page_slice(&src("notes"), "alpha-note", None, Some(1))
        .unwrap();
    assert!(sec_slice.content.contains("## Details"));

    // Links & backlinks + explicit add_link / remove_link
    assert_eq!(
        local
            .links_from(&src("notes"), &slug("alpha-note"))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        local
            .backlinks_to(&src("notes"), &slug("beta-note"))
            .unwrap()
            .len(),
        1
    );
    local
        .add_link(
            &src("notes"),
            &slug("beta-note"),
            None,
            &slug("alpha-note"),
            "references",
            None,
        )
        .unwrap();
    assert_eq!(
        local
            .backlinks_to(&src("notes"), &slug("alpha-note"))
            .unwrap()
            .len(),
        1
    );
    local
        .remove_link(
            &src("notes"),
            &slug("beta-note"),
            None,
            &slug("alpha-note"),
            "references",
            None,
        )
        .unwrap();
    assert_eq!(
        local
            .backlinks_to(&src("notes"), &slug("alpha-note"))
            .unwrap()
            .len(),
        0
    );

    // After beta-note mutation at a newer timestamp, timeline returns newest first
    let tl = local.timeline(Some(&src("notes")), None, 10).unwrap();
    assert_eq!(tl.len(), 2);
    assert_eq!(tl[0].slug.as_str(), "beta-note");

    // W186 Unicode alias normalization & explicit collision flagging
    let res = local.resolve_alias("  CAFE\u{0301}  alpha ").unwrap();
    assert!(res.collision);
    assert_eq!(res.matches.len(), 2);

    // Find pages (glob & exact)
    let found = local.find_pages("alpha-*", None, None, 10).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].slug.as_str(), "alpha-note");
}

#[test]
fn remember_forget_and_fact_withdrawn_roundtrip() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    let r1 = local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Alice prefers Rust over Python for storage engines",
            "preference",
            "user_said",
            "cli-test",
            None,
        )
        .unwrap();
    assert!(!r1.already_present);

    // Idempotent duplicate remember
    let r2 = local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Alice prefers Rust over Python for storage engines",
            "preference",
            "user_said",
            "cli-test",
            None,
        )
        .unwrap();
    assert!(r2.already_present);

    let doc = local
        .get_page(&src("people"), &slug("alice-example"))
        .unwrap();
    let parsed = parse_facts_fence(&doc.body, &slug("alice-example"));
    assert_eq!(parsed.len(), 1);
    assert!(parsed[0].active);

    // Forget withdraws the claim and never promises physical erasure
    let fg = local
        .forget(
            &src("people"),
            &slug("alice-example"),
            "prefers Rust over Python",
            "outdated",
            None,
        )
        .unwrap();
    assert_eq!(fg.withdrawn_count, 1);
    assert!(fg.erasure_note.contains("not physically erased"));

    // Re-remembering exact withdrawn claim is refused with fact_withdrawn
    let err = local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Alice prefers Rust over Python for storage engines",
            "preference",
            "user_said",
            "cli-test",
            None,
        )
        .unwrap_err();
    assert_eq!(err.code(), "fact_withdrawn");
}

#[test]
fn idempotency_import_export_compact_doctor_and_concurrent_ro() {
    let dir = tempdir().unwrap();
    let src_dir = tempdir().unwrap();
    let exp_dir = tempdir().unwrap();
    fs::write(
        src_dir.path().join("guide.md"),
        "# Guide\n\nRust embedded BM25 guide.",
    )
    .unwrap();

    let brain = Brain::open(dir.path(), OpenOptions::default().with_auto_compact(1, 1)).unwrap();
    let local = brain.local();

    let rid = RequestId::new("req-idem-001").unwrap();
    let mut put = PutPageRequest::new(
        src("notes"),
        slug("idem-doc"),
        "Idem Doc",
        "# Idem\nBody text.",
    );
    put.request_id = Some(rid.clone());
    let first = local.put_page(put.clone()).unwrap();
    assert!(!first.idempotent_replay);
    assert!(first.auto_compacted);

    let second = local.put_page(put).unwrap();
    assert!(second.idempotent_replay);
    assert_eq!(second.epoch, first.epoch);

    let wr = local.write_request(rid.as_str()).unwrap();
    assert_eq!(wr.status, "committed");
    assert_eq!(wr.epoch, Some(first.epoch));
    assert!(wr.payload_sha256.is_some());
    assert_eq!(
        local.write_request("req-missing").unwrap().status,
        "not_found"
    );

    let ing = brain
        .import_dir(
            src_dir.path(),
            &IngestOptions::new(src("docs"), SafeText::new("run-1").unwrap()),
        )
        .unwrap();
    assert_eq!(ing.extracted_docs, 1);

    let exp = brain.export_dir(exp_dir.path(), None).unwrap();
    assert_eq!(exp.pages_exported, 2);
    assert!(exp_dir.path().join("notes/idem-doc.md").is_file());

    let c = brain.compact().unwrap();
    assert!(c.latest_epoch >= first.epoch);

    let vi = brain.verify_integrity().unwrap();
    assert!(vi.page_count >= 2);

    let doc_rep = brain.doctor().unwrap();
    assert!(doc_rep.ok);
    assert!(doc_rep.durable);
    assert_eq!(
        doc_rep.abi.schema_fingerprint_fnv1a,
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );

    // Concurrent Send+Sync readers + separate ReadOnly Brain handle
    let b_clone = brain.clone();
    let ro = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    let t = std::thread::spawn(move || {
        let hits = b_clone
            .remote_anonymous()
            .search(&SearchRequest::new("embedded BM25", 5))
            .unwrap();
        assert_ne!(hits.hits.len(), 0);
    });
    let ro_hits = ro
        .local()
        .search(&SearchRequest::new("embedded BM25", 5))
        .unwrap();
    assert_ne!(ro_hits.hits.len(), 0);
    t.join().unwrap();
}

#[test]
fn remote_envelope_scrubs_paths_and_poison_never_exits() {
    let poison_err = Error::poisoned(
        "corr-99",
        Some("/home/alice/.gbrain-next/poison-99.json".into()),
        "fsync failed on /home/alice/.gbrain-next/store.redb (poison-99.json)",
    );
    assert_eq!(poison_err.code(), "rust_next_kernel_poisoned");
    assert_eq!(poison_err.exit_code(), 1);
    assert!(poison_err.trace_path().is_some());

    let local_env = poison_err.to_envelope(false);
    assert!(local_env.trace_path.is_some());
    assert!(local_env.context.is_some());

    let remote_env = poison_err.to_envelope(true);
    assert!(remote_env.trace_path.is_none());
    assert!(remote_env.context.is_none());
    assert!(remote_env.fix.command.is_none());
    assert!(!remote_env.message.contains("/home/alice"));
    assert!(!remote_env.message.contains("poison-99.json"));
    assert_eq!(remote_env.correlation_id.as_deref(), Some("corr-99"));
}
