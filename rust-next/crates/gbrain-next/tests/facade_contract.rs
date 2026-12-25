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

    // The user is asked about the page by its name, whatever the name looks like.
    let named = local
        .delete_page(
            &src("notes"),
            &slug("sk-learn-cheatsheet"),
            DeleteMode::Purge {
                confirm_purge: false,
            },
            None,
        )
        .unwrap_err();
    assert!(
        named.to_string().contains("'sk-learn-cheatsheet'"),
        "{named}"
    );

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
    let ts = TimestampUs::new(1_700_000_000 * 1_000_000).unwrap();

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

#[test]
fn frontmatter_acl_preserved_and_remote_cannot_overwrite_hidden_pages() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    // Frontmatter is_private: true must be preserved (not overwritten by public default)
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("fm-secret"),
            "FM Secret",
            "---\nprivate: true\n---\n# Secret\n\nConfidential fm_secret_tok99.",
        ))
        .unwrap();

    let anon = brain.remote_anonymous();
    assert_eq!(
        anon.get_page(&src("notes"), &slug("fm-secret"))
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert_eq!(
        anon.search(&SearchRequest::new("fm_secret_tok99", 5))
            .unwrap()
            .hits
            .len(),
        0
    );

    // Remote caller attempting to overwrite hidden slug gets permission_denied and leaves body intact
    let err = anon
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("fm-secret"),
            "Hijacked",
            "# Hijacked\n\nPublic overwrite attempt.",
        ))
        .unwrap_err();
    assert_eq!(err.code(), "permission_denied");
    assert!(
        local
            .get_page(&src("notes"), &slug("fm-secret"))
            .unwrap()
            .body
            .contains("fm_secret_tok99")
    );

    // Remote caller attempting remember on hidden slug is also refused
    let rerr = anon
        .remember(
            (&src("notes"), &slug("fm-secret")),
            "Injected claim",
            "fact",
            "user_said",
            "mcp",
            None,
        )
        .unwrap_err();
    assert_eq!(rerr.code(), "permission_denied");

    // Remote caller attempting to supply policy_key or member_owner_id is refused
    let mut bad = PutPageRequest::new(src("notes"), slug("pub-try"), "Pub", "# Pub");
    bad.member_owner_id = Some("member:mallory".into());
    assert_eq!(anon.put_page(bad).unwrap_err().code(), "permission_denied");
}

#[test]
fn idempotency_conflict_and_caller_isolation() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let rid = RequestId::new("shared-req-1").unwrap();

    let mut req1 = PutPageRequest::new(src("notes"), slug("idem-a"), "A", "# A\nFirst body.");
    req1.request_id = Some(rid.clone());
    let first = local.put_page(req1.clone()).unwrap();
    assert!(!first.idempotent_replay);

    // Exact replay returns original page_id and epoch
    let rep = local.put_page(req1).unwrap();
    assert!(rep.idempotent_replay);
    assert_eq!(rep.page_id, first.page_id);
    assert_eq!(rep.epoch, first.epoch);

    // Conflicting payload with same request_id MUST return invalid_params (conflict), never fake replay
    let mut conflict_req =
        PutPageRequest::new(src("notes"), slug("idem-a"), "A", "# A\nDifferent body.");
    conflict_req.request_id = Some(rid.clone());
    let cerr = local.put_page(conflict_req).unwrap_err();
    assert_eq!(cerr.code(), "invalid_params");
    assert_eq!(cerr.reason(), Some("conflict"));

    // Local cannot use reserved rmt: prefix
    let mut bad_pfx = PutPageRequest::new(src("notes"), slug("idem-b"), "B", "# B");
    bad_pfx.request_id = Some(RequestId::new("rmt:forged").unwrap());
    assert_eq!(
        local.put_page(bad_pfx).unwrap_err().code(),
        "invalid_params"
    );

    // Caller isolation: remote Alice's request_id is invisible to remote Bob and omits payload_sha256
    let alice = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    let bob = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    let mut areq = PutPageRequest::new(src("notes"), slug("alice-pub"), "Alice", "# Alice");
    areq.request_id = Some(RequestId::new("caller-req-1").unwrap());
    alice.put_page(areq).unwrap();

    let awr = alice.write_request("caller-req-1").unwrap();
    assert_eq!(awr.status, "committed");
    assert!(awr.payload_sha256.is_none());
    assert_eq!(
        bob.write_request("caller-req-1").unwrap().status,
        "not_found"
    );
}

#[test]
fn concurrent_rmw_and_commit_batch_watermarks() {
    use gbrain_next_domain::{ChunkId, PageId};
    use gbrain_next_storage::{ChunkWriteInput, PageWriteInput, SectionSpan, WriteBatch, WriteOp};

    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("hub"),
            "Hub",
            "# Hub\n\nCentral page.",
        ))
        .unwrap();

    // 4 concurrent threads adding distinct aliases and links must not lose updates
    let mut handles = Vec::new();
    for i in 0..4 {
        let b = brain.clone();
        handles.push(std::thread::spawn(move || {
            let l = b.local();
            l.add_alias(&src("notes"), &slug("hub"), &format!("Hub Alias {i}"), None)
                .unwrap();
            l.add_link(
                &src("notes"),
                &slug("hub"),
                None,
                &slug(&format!("target-{i}")),
                "references",
                None,
            )
            .unwrap();
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
    let doc = local.get_page(&src("notes"), &slug("hub")).unwrap();
    assert_eq!(doc.aliases.len(), 4);
    assert_eq!(doc.links.len(), 4);

    // commit_batch with high page_id/chunk_id must advance watermarks so next put_page never collides
    let body = "# High\n\nHigh id page.".to_owned();
    let up = PageWriteInput {
        page_id: PageId::new(500).unwrap(),
        source_id: src("notes"),
        slug: slug("high-id"),
        title: SafeText::new("High").unwrap(),
        member_owner_id: None,
        page_type: SafeText::new("note").unwrap(),
        policy: PolicyKey::public_world(src("notes")),
        effective_date_us: TimestampUs::new(1_700_000_000 * 1_000_000).unwrap(),
        sections: vec![SectionSpan {
            section_id: 0,
            byte_start: 0,
            byte_end: body.len() as u32,
        }],
        chunks: vec![ChunkWriteInput {
            chunk_id: ChunkId::new(900).unwrap(),
            section_id: 0,
            byte_start: 0,
            byte_end: body.len() as u32,
            doc_len: 4,
        }],
        body,
        links: Vec::new(),
        aliases: Vec::new(),
    };
    local
        .commit_batch(&WriteBatch {
            request_id: RequestId::new("raw-high-1").unwrap(),
            ops: vec![WriteOp::UpsertPage(Box::new(up))],
        })
        .unwrap();

    let next_put = local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("after-batch"),
            "After",
            "# After\n\nNo id collision.",
        ))
        .unwrap();
    assert!(next_put.page_id.get() > 500);
}

#[test]
fn edit_drops_removed_wikilinks_and_remove_link_mentions_unlinks_body() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("src-doc"),
            "Src",
            "# Src\n\nMentions [[beta-doc]] and [[gamma-doc]].",
        ))
        .unwrap();
    local
        .add_link(
            &src("notes"),
            &slug("src-doc"),
            None,
            &slug("explicit-doc"),
            "references",
            None,
        )
        .unwrap();
    assert_eq!(
        local
            .links_from(&src("notes"), &slug("src-doc"))
            .unwrap()
            .len(),
        3
    );

    // Editing body to remove [[gamma-doc]] must drop gamma-doc link while keeping explicit-doc
    local
        .edit_page(
            &src("notes"),
            &slug("src-doc"),
            Some("and [[gamma-doc]]"),
            "only",
            None,
        )
        .unwrap();
    let links = local.links_from(&src("notes"), &slug("src-doc")).unwrap();
    assert_eq!(links.len(), 2);
    assert!(!links.iter().any(|l| l.to_slug.as_str() == "gamma-doc"));
    assert!(links.iter().any(|l| l.to_slug.as_str() == "explicit-doc"));

    // remove_link(..., "mentions") must unlink [[beta-doc]] in body so it does not resurrect
    local
        .remove_link(
            &src("notes"),
            &slug("src-doc"),
            None,
            &slug("beta-doc"),
            "mentions",
            None,
        )
        .unwrap();
    let links_after = local.links_from(&src("notes"), &slug("src-doc")).unwrap();
    assert_eq!(links_after.len(), 1);
    assert_eq!(links_after[0].to_slug.as_str(), "explicit-doc");
    assert!(
        !local
            .get_page(&src("notes"), &slug("src-doc"))
            .unwrap()
            .body
            .contains("[[beta-doc]]")
    );
}

#[test]
fn forget_redacts_claim_from_recall_sanitizes_cells_and_soft_delete_can_purge() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Secret unicorn_tok_7731 | pipe\nnewline ~~strike~~",
            "fact",
            "user_said",
            "chat | 1",
            None,
        )
        .unwrap();
    assert_ne!(
        local
            .search(&SearchRequest::new("unicorn_tok_7731", 5))
            .unwrap()
            .hits
            .len(),
        0
    );

    // Forget must redact claim text so BM25 recall no longer returns forgotten token
    let fgt = local
        .forget(
            &src("people"),
            &slug("alice-example"),
            "unicorn_tok_7731",
            "retracted",
            None,
        )
        .unwrap();
    assert_eq!(fgt.withdrawn_count, 1);
    assert_eq!(
        local
            .search(&SearchRequest::new("unicorn_tok_7731", 5))
            .unwrap()
            .hits
            .len(),
        0
    );
    // Re-remembering same sanitized claim must still fail with fact_withdrawn
    assert_eq!(
        local
            .remember(
                (&src("people"), &slug("alice-example")),
                "Secret unicorn_tok_7731 | pipe\nnewline ~~strike~~",
                "fact",
                "user_said",
                "chat | 1",
                None,
            )
            .unwrap_err()
            .code(),
        "fact_withdrawn"
    );

    // Soft-deleted page MUST still be purgeable with confirm_purge: true
    local
        .delete_page(
            &src("people"),
            &slug("alice-example"),
            DeleteMode::Soft,
            None,
        )
        .unwrap();
    let purged = local
        .delete_page(
            &src("people"),
            &slug("alice-example"),
            DeleteMode::Purge {
                confirm_purge: true,
            },
            None,
        )
        .unwrap();
    assert!(purged.purged);
}

#[test]
fn export_preserves_acl_dotted_slugs_strips_frontmatter_and_rejects_folder_rules() {
    use gbrain_next_domain::QualifiedRuleId;

    let dir = tempdir().unwrap();
    let exp_dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    let mut p1 = PutPageRequest::new(
        src("notes"),
        slug("v1.2"),
        "Release 1.2",
        "---\nslug: old\n---\n# Release 1.2\n\nBody 1.2.",
    );
    let mut pol = PolicyKey::public_world(src("notes"));
    pol.is_private = true;
    pol.page_readers = PageReaders::AllowList(vec![
        Principal::parse_strict("member:alice-example").unwrap(),
    ]);
    p1.policy_key = Some(pol);
    local.put_page(p1).unwrap();

    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("v1.3"),
            "Release 1.3",
            "# Release 1.3\n\nBody 1.3.",
        ))
        .unwrap();

    let rep = local.export_dir(exp_dir.path(), None).unwrap();
    assert_eq!(rep.pages_exported, 2);
    let md12 = fs::read_to_string(exp_dir.path().join("notes/v1.2.md")).unwrap();
    let md13 = fs::read_to_string(exp_dir.path().join("notes/v1.3.md")).unwrap();
    assert!(md12.contains("private: true"));
    assert!(md12.contains("member:alice-example"));
    assert_eq!(
        md12.matches("---\n").count(),
        2,
        "must not duplicate frontmatter: {md12}"
    );
    assert!(md13.contains("Body 1.3."));
    // Re-importing exported Markdown into a fresh brain must preserve private: true + readable_by
    let reimp_dir = tempdir().unwrap();
    let reimp_brain = Brain::open(reimp_dir.path(), OpenOptions::default()).unwrap();
    reimp_brain
        .import_dir(
            &exp_dir.path().join("notes"),
            &IngestOptions::new(src("notes"), SafeText::new("reimp-1").unwrap()),
        )
        .unwrap();
    assert_eq!(
        reimp_brain
            .remote_anonymous()
            .get_page(&src("notes"), &slug("v1.2"))
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert!(
        reimp_brain
            .remote_anonymous()
            .get_page(&src("notes"), &slug("v1.3"))
            .is_ok()
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(exp_dir.path().join("notes/v1.2.md"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Pages with folder_rule_ids must be refused explicitly rather than silently dropping folder ACLs
    let mut fpage = PutPageRequest::new(src("notes"), slug("folder-acl"), "Folder", "# Folder");
    let mut fpol = PolicyKey::public_world(src("notes"));
    fpol.folder_rule_ids
        .push(QualifiedRuleId::new("notes:rule-1").unwrap());
    fpage.policy_key = Some(fpol);
    local.put_page(fpage).unwrap();

    let exp_dir2 = tempdir().unwrap();
    let err = local.export_dir(exp_dir2.path(), None).unwrap_err();
    assert_eq!(err.code(), "engine_capability_missing");
    assert_eq!(err.reason(), Some("folder_acl_export"));
    assert!(
        !exp_dir2.path().join("notes/v1.2.md").exists(),
        "failed export preflight must write zero partial files"
    );
}

#[test]
fn pass2_remote_frontmatter_acl_mutation_and_member_page_squatting_blocked() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("shared"),
            "Shared",
            "# Shared\n\nOpen doc.",
        ))
        .unwrap();

    let bob_wire = WireCallerAccess {
        identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
        ..WireCallerAccess::default()
    };
    let alice_wire = WireCallerAccess {
        identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
        ..WireCallerAccess::default()
    };
    let bob = brain.remote_from_wire(bob_wire).unwrap();
    let alice = brain.remote_from_wire(alice_wire).unwrap();
    let anon = brain.remote_anonymous();

    for hijack in [
        "---\nreadable_by: [\"member:bob-example\"]\n---\n# Hijacked",
        "---\nprivate: true\n---\n# Locked",
        "---\nowner_only: true\n---\n# OwnerOnly",
    ] {
        let err = bob
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("shared"),
                "Shared",
                hijack,
            ))
            .unwrap_err();
        assert_eq!(err.code(), "permission_denied");
        let e2 = bob
            .edit_page(&src("notes"), &slug("shared"), None, hijack, None)
            .unwrap_err();
        assert_eq!(e2.code(), "permission_denied");
    }
    assert!(alice.get_page(&src("notes"), &slug("shared")).is_ok());

    let mem_slug = slug("memory/members/alice-example");
    assert_eq!(
        bob.put_page(PutPageRequest::new(
            src("team"),
            mem_slug.clone(),
            "Squat",
            "# Squat",
        ))
        .unwrap_err()
        .code(),
        "permission_denied"
    );
    assert_eq!(
        anon.put_page(PutPageRequest::new(
            src("team"),
            mem_slug.clone(),
            "Squat",
            "# Squat",
        ))
        .unwrap_err()
        .code(),
        "permission_denied"
    );
    assert_eq!(
        bob.remember(
            (&src("team"), &mem_slug),
            "Planted fact",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap_err()
        .code(),
        "permission_denied"
    );

    alice
        .put_page(PutPageRequest::new(
            src("team"),
            mem_slug.clone(),
            "Alice Memory",
            "# Alice Memory",
        ))
        .unwrap();
    assert!(alice.get_page(&src("team"), &mem_slug).is_ok());
    assert_eq!(
        bob.get_page(&src("team"), &mem_slug).unwrap_err().code(),
        "not_found"
    );

    let labelled = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
            labelled_only: true,
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_eq!(
        labelled
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("unlabelled-create"),
                "Blocked",
                "# Blocked",
            ))
            .unwrap_err()
            .code(),
        "permission_denied"
    );
}

#[test]
fn pass2_idempotency_survives_sidecar_loss_barrier_mode_and_remote_auto_ids() {
    let dir = tempdir().unwrap();
    {
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let mut req = PutPageRequest::new(
            src("notes"),
            slug("idem-crash"),
            "Crash Title",
            "# Crash Body",
        );
        req.request_id = Some(RequestId::new("crash-r1").unwrap());
        let r1 = brain.local().put_page(req).unwrap();
        assert!(!r1.idempotent_replay);
    }
    let _ = fs::remove_file(dir.path().join(".gbrain-idem.jsonl"));

    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let mut same = PutPageRequest::new(
        src("notes"),
        slug("idem-crash"),
        "Crash Title",
        "# Crash Body",
    );
    same.request_id = Some(RequestId::new("crash-r1").unwrap());
    let r2 = brain.local().put_page(same).unwrap();
    assert!(r2.idempotent_replay);

    let mut diff = PutPageRequest::new(
        src("notes"),
        slug("idem-crash"),
        "Different Title",
        "# Different Body",
    );
    diff.request_id = Some(RequestId::new("crash-r1").unwrap());
    assert_eq!(
        brain.local().put_page(diff).unwrap_err().code(),
        "invalid_params"
    );

    let rmt = brain.remote_anonymous();
    let r_put = rmt
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("rmt-auto"),
            "Auto",
            "# Auto",
        ))
        .unwrap();
    assert_eq!(
        rmt.write_request(&r_put.request_id).unwrap().status,
        "committed"
    );
    assert_eq!(
        brain
            .local()
            .write_request(&r_put.request_id)
            .unwrap()
            .status,
        "not_found"
    );
    let r_del = rmt
        .delete_page(&src("notes"), &slug("rmt-auto"), DeleteMode::Soft, None)
        .unwrap();
    assert_eq!(
        rmt.write_request(&r_del.request_id).unwrap().status,
        "committed"
    );

    let bdir = tempdir().unwrap();
    let barrier_store = Brain::open(
        bdir.path(),
        OpenOptions::default().with_durability(gbrain_next_storage::DurabilityMode::Barrier),
    )
    .unwrap();
    let mut breq = PutPageRequest::new(src("notes"), slug("b1"), "B1", "# B1");
    breq.request_id = Some(RequestId::new("bar-1").unwrap());
    let br1 = barrier_store.local().put_page(breq.clone()).unwrap();
    let br2 = barrier_store.local().put_page(breq).unwrap();
    assert!(!br1.durable);
    assert!(br2.idempotent_replay);
}

#[test]
fn pass2_export_preflight_rejects_non_member_slug_member_owner_id() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("aaa-public"),
            "Public",
            "# Public",
        ))
        .unwrap();
    let mut owned = PutPageRequest::new(
        src("notes"),
        slug("zzz-owned"),
        "Owned",
        "# Owned outside memory/members",
    );
    owned.member_owner_id = Some("alice-example".into());
    local.put_page(owned).unwrap();

    let dest = tempdir().unwrap();
    let err = local.export_dir(dest.path(), None).unwrap_err();
    assert_eq!(err.code(), "engine_capability_missing");
    assert_eq!(err.reason(), Some("member_owner_acl_export"));
    assert!(!dest.path().join("notes/aaa-public.md").exists());
}

#[test]
fn pass2_remove_link_wiki_link_code_fences_and_put_preserves_explicit_and_hidden_links() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("beta-doc"),
            "Beta",
            "# Beta",
        ))
        .unwrap();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("gamma-doc"),
            "Gamma",
            "# Gamma",
        ))
        .unwrap();
    let mut secret_req =
        PutPageRequest::new(src("notes"), slug("secret-target"), "Secret", "# Secret");
    let mut spol = PolicyKey::public_world(src("notes"));
    spol.is_private = true;
    secret_req.policy_key = Some(spol);
    local.put_page(secret_req).unwrap();

    let body = "See [[Beta Doc]], [[gamma-doc.md]], and `[[beta-doc]]`.\n```\n[[Beta Doc]]\n```\n";
    local
        .put_page(PutPageRequest::new(src("notes"), slug("hub"), "Hub", body))
        .unwrap();
    let ls = local.links_from(&src("notes"), &slug("hub")).unwrap();
    assert!(
        ls.iter()
            .any(|l| l.to_slug.as_str() == "beta-doc" && l.link_type.as_str() == "wiki_link")
    );

    local
        .remove_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("beta-doc"),
            "wiki_link",
            None,
        )
        .unwrap();
    let doc = local.get_page(&src("notes"), &slug("hub")).unwrap();
    assert!(!doc.links.iter().any(|l| l.to_slug.as_str() == "beta-doc"));
    assert!(doc.links.iter().any(|l| l.to_slug.as_str() == "gamma-doc"));
    assert!(doc.body.contains("`[[beta-doc]]`"));
    assert!(doc.body.contains("```\n[[Beta Doc]]\n```"));

    local
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("gamma-doc"),
            "depends_on",
            None,
        )
        .unwrap();
    local
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("secret-target"),
            "references",
            None,
        )
        .unwrap();
    brain
        .remote_anonymous()
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("hub"),
            "Hub",
            "# Hub updated remotely",
        ))
        .unwrap();
    let after = local.links_from(&src("notes"), &slug("hub")).unwrap();
    assert!(
        after
            .iter()
            .any(|l| l.to_slug.as_str() == "gamma-doc" && l.link_type.as_str() == "depends_on")
    );
    assert!(
        after
            .iter()
            .any(|l| l.to_slug.as_str() == "secret-target" && l.link_type.as_str() == "references")
    );
}

#[test]
fn pass2_soft_deleted_local_remember_gbra575_fact_gate_and_options_zero_cap() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Alice leads platform engineering",
            "fact",
            "user_said",
            "meeting",
            None,
        )
        .unwrap();
    local
        .delete_page(
            &src("people"),
            &slug("alice-example"),
            DeleteMode::Soft,
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("people"), &slug("alice-example")),
            "Alice prefers Rust",
            "preference",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    let doc = local
        .get_page(&src("people"), &slug("alice-example"))
        .unwrap();
    assert!(doc.body.contains("Alice prefers Rust"));

    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("dup"),
            "Dup",
            "foo bar foo",
        ))
        .unwrap();
    assert_eq!(
        local
            .edit_page(&src("notes"), &slug("dup"), Some("foo"), "baz", None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );
    assert_eq!(
        local
            .edit_page(&src("notes"), &slug("dup"), Some("absent"), "baz", None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );

    let mut priv_ent = PutPageRequest::new(
        src("people"),
        slug("secret-entity"),
        "Secret Entity",
        "# Secret Entity\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | Fact | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Secret likes tea | preference | high | shared | notable |  |  | chat | origin=user_said |\n<!--- gbrain:facts:end -->\n",
    );
    let mut ppol = PolicyKey::public_world(src("people"));
    ppol.is_private = true;
    priv_ent.policy_key = Some(ppol);
    local.put_page(priv_ent).unwrap();

    let read_only_priv = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
            private_readable_sources: vec![src("people")],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert!(
        read_only_priv
            .get_page(&src("people"), &slug("secret-entity"))
            .is_ok()
    );
    assert_eq!(
        read_only_priv
            .remember(
                (&src("people"), &slug("secret-entity")),
                "New fact",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert_eq!(
        read_only_priv
            .forget(
                &src("people"),
                &slug("secret-entity"),
                "Secret likes tea",
                "test",
                None,
            )
            .unwrap_err()
            .code(),
        "not_found"
    );

    let with_fact_grant = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
            private_readable_sources: vec![src("people")],
            private_fact_sources: vec![src("people")],
            ..WireCallerAccess::default()
        })
        .unwrap();
    with_fact_grant
        .remember(
            (&src("people"), &slug("secret-entity")),
            "Secret likes coffee",
            "preference",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    let fg = with_fact_grant
        .forget(
            &src("people"),
            &slug("secret-entity"),
            "Secret likes tea",
            "test",
            None,
        )
        .unwrap();
    assert_eq!(fg.withdrawn_count, 1);

    let mdir = tempdir().unwrap();
    {
        let mb = Brain::open(mdir.path(), OpenOptions::default().with_auto_compact(0, 0)).unwrap();
        mb.local()
            .put_page(PutPageRequest::new(src("notes"), slug("m1"), "M1", "# M1"))
            .unwrap();
    }
    let ro = Brain::open(
        mdir.path(),
        OpenOptions::read_only().with_auto_compact(0, 0),
    )
    .unwrap();
    assert!(ro.local().get_page(&src("notes"), &slug("m1")).is_ok());
}

#[test]
fn pass3_remote_delete_and_put_sidecar_miss_fail_closed_without_oracles() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let mut priv_live = PutPageRequest::new(src("notes"), slug("priv-live"), "PL", "# Secret Live");
    priv_live.mark_private = true;
    local.put_page(priv_live).unwrap();
    let mut priv_del = PutPageRequest::new(src("notes"), slug("priv-del"), "PD", "# Secret Del");
    priv_del.mark_private = true;
    local.put_page(priv_del).unwrap();
    local
        .delete_page(&src("notes"), &slug("priv-del"), DeleteMode::Soft, None)
        .unwrap();

    let remote = brain.remote_anonymous();
    let mut pub_a = PutPageRequest::new(src("notes"), slug("pub-a"), "Pub A", "# Pub A");
    pub_a.request_id = Some(RequestId::new("r1").unwrap());
    remote.put_page(pub_a).unwrap();
    // Intervening commit advances epoch beyond r1's committed_epoch.
    remote
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("pub-b"),
            "Pub B",
            "# Pub B",
        ))
        .unwrap();
    drop(remote);
    drop(local);
    drop(brain);

    let _ = fs::remove_file(dir.path().join(".gbrain-idem.jsonl"));
    let reopened = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let rmt = reopened.remote_anonymous();

    // All three delete targets must return identical fail-closed conflict (no 3-way private oracle or fabricated PageId(1)).
    for target in ["priv-live", "priv-del", "no-such-slug"] {
        let err = rmt
            .delete_page(
                &src("notes"),
                &slug(target),
                DeleteMode::Soft,
                Some(RequestId::new("r1").unwrap()),
            )
            .unwrap_err();
        assert_eq!(err.code(), "invalid_params");
        assert_eq!(err.reason(), Some("conflict"));
    }

    // Conflicting put_page, edit_page, and remember after sidecar loss + intervening commit must fail closed (never replay or poison sidecar).
    let mut diff_put = PutPageRequest::new(src("notes"), slug("pub-b"), "Diff", "# Diff");
    diff_put.request_id = Some(RequestId::new("r1").unwrap());
    assert_eq!(
        rmt.put_page(diff_put).unwrap_err().reason(),
        Some("conflict")
    );
    assert_eq!(
        rmt.edit_page(
            &src("notes"),
            &slug("pub-a"),
            None,
            "# Mutated",
            Some(RequestId::new("r1").unwrap()),
        )
        .unwrap_err()
        .reason(),
        Some("conflict")
    );
    assert_eq!(
        rmt.remember(
            (&src("notes"), &slug("pub-a")),
            "Conflicting fact",
            "fact",
            "user_said",
            "chat",
            Some(RequestId::new("r1").unwrap()),
        )
        .unwrap_err()
        .reason(),
        Some("conflict")
    );
}

#[test]
fn pass3_hidden_link_receipt_oracle_dangling_wikilink_and_non_body_policy_preservation() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let mut secret = PutPageRequest::new(src("notes"), slug("secret-deal"), "Secret", "# Secret");
    secret.mark_private = true;
    local.put_page(secret).unwrap();
    let mut soft_target = PutPageRequest::new(src("notes"), slug("soft-target"), "Soft", "# Soft");
    soft_target.mark_private = false;
    local.put_page(soft_target).unwrap();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("hub"),
            "Hub",
            "# Hub

See [[dangling-typo]].",
        ))
        .unwrap();
    local
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("secret-deal"),
            "mentions",
            None,
        )
        .unwrap();
    local
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("soft-target"),
            "references",
            None,
        )
        .unwrap();
    local
        .delete_page(&src("notes"), &slug("soft-target"), DeleteMode::Soft, None)
        .unwrap();

    // Remote add_link / put_page link_count must only reflect remote-visible links (no dedup differential oracle).
    let remote = brain.remote_anonymous();
    let r_hit = remote
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("secret-deal"),
            "mentions",
            None,
        )
        .unwrap();
    let r_miss = remote
        .add_link(
            &src("notes"),
            &slug("hub"),
            None,
            &slug("no-such-page"),
            "mentions",
            None,
        )
        .unwrap();
    assert_eq!(r_hit.link_count, 0);
    assert_eq!(r_miss.link_count, 0);

    // Dangling [[dangling-typo]] wiki-link must be dropped on remote put_page without accumulating phantom links.
    let updated = remote
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("hub"),
            "Hub",
            "# Hub clean body",
        ))
        .unwrap();
    assert_eq!(updated.link_count, 0);
    let local_links = local.get_page(&src("notes"), &slug("hub")).unwrap().links;
    assert!(
        !local_links
            .iter()
            .any(|l| l.to_slug.as_str() == "dangling-typo"),
        "dangling wiki-link must not accumulate"
    );
    // Hidden private link and explicit link to soft-deleted page must both survive non-body update_doc_locked.
    local
        .add_alias(&src("notes"), &slug("hub"), "Hub Alias", None)
        .unwrap();
    assert!(
        local
            .get_page(&src("notes"), &slug("hub"))
            .unwrap()
            .links
            .iter()
            .any(|l| l.to_slug.as_str() == "secret-deal")
    );
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("soft-target"),
            "Soft",
            "# Restored",
        ))
        .unwrap();
    assert!(
        local
            .get_page(&src("notes"), &slug("hub"))
            .unwrap()
            .links
            .iter()
            .any(|l| l.to_slug.as_str() == "soft-target" && l.link_type.as_str() == "references")
    );

    // Non-body mutations (add_alias, add_link, remember, forget) must preserve authoritative policy on ignore_body_frontmatter pages.
    let mut json_pub = PutPageRequest::new(
        src("notes"),
        slug("public-hr"),
        "Public HR",
        "---\nprivate: true\n---\n# Public HR",
    );
    json_pub.ignore_body_frontmatter = true;
    local.put_page(json_pub).unwrap();
    local
        .add_alias(&src("notes"), &slug("public-hr"), "HR Pub", None)
        .unwrap();
    remote
        .add_link(
            &src("notes"),
            &slug("public-hr"),
            None,
            &slug("hub"),
            "related",
            None,
        )
        .unwrap();
    remote
        .remember(
            (&src("notes"), &slug("public-hr")),
            "Public policy active",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    assert!(
        !local
            .page_policy(&src("notes"), &slug("public-hr"))
            .unwrap()
            .is_private
    );
}

#[test]
fn pass3_remember_no_oracle_group_member_self_page_and_import_folder_rulebook() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let mut priv_exec = PutPageRequest::new(
        src("people"),
        slug("secret-exec"),
        "Secret Exec",
        "# Secret Exec",
    );
    priv_exec.mark_private = true;
    local.put_page(priv_exec).unwrap();

    // labelled_only remote caller must get identical fail-closed not_found on private vs absent page (zero 2-way oracle).
    let labelled_alice = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![
                Principal::parse_strict("member:alice-example").unwrap(),
                Principal::parse_strict("group:eng").unwrap(),
            ],
            labelled_only: true,
            ..WireCallerAccess::default()
        })
        .unwrap();
    let e_hidden = labelled_alice
        .remember(
            (&src("people"), &slug("secret-exec")),
            "Probe",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap_err();
    let e_absent = labelled_alice
        .remember(
            (&src("people"), &slug("no-such-exec")),
            "Probe",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap_err();
    assert_eq!(e_hidden.code(), "not_found");
    assert_eq!(e_absent.code(), "not_found");

    // Group-affiliated single member ([member:alice-example, group:eng]) can create own memory/members/<id> via remember AND put_page.
    let mem_rem = slug("memory/members/alice-example");
    let mem_put = slug("memory/members/alice-example/notes");
    labelled_alice
        .remember(
            (&src("team"), &mem_rem),
            "Alice prefers dark mode",
            "preference",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    labelled_alice
        .put_page(PutPageRequest::new(
            src("team"),
            mem_put.clone(),
            "Alice Notes",
            "# Alice Notes",
        ))
        .unwrap();
    assert!(labelled_alice.get_page(&src("team"), &mem_rem).is_ok());
    assert!(labelled_alice.get_page(&src("team"), &mem_put).is_ok());
    assert_eq!(
        brain
            .remote_anonymous()
            .get_page(&src("team"), &mem_rem)
            .unwrap_err()
            .code(),
        "not_found"
    );

    // Brain::import_dir must refuse directories containing .gbrain/access* folder rulebooks before committing any pages.
    let md_dir = tempdir().unwrap();
    fs::create_dir_all(md_dir.path().join("restricted/.gbrain")).unwrap();
    fs::write(
        md_dir.path().join("restricted/.gbrain/access.yml"),
        "default: deny\n",
    )
    .unwrap();
    fs::write(
        md_dir.path().join("restricted/secret.md"),
        "# Restricted Secret\n",
    )
    .unwrap();
    let before = local.list_pages(None, None, false, 100).unwrap().len();
    let err = brain
        .import_dir(
            md_dir.path(),
            &IngestOptions::new(src("notes"), SafeText::new("run-import-guard").unwrap()),
        )
        .unwrap_err();
    assert_eq!(err.code(), "engine_capability_missing");
    assert_eq!(err.reason(), Some("folder_acl_migration"));
    assert_eq!(
        local.list_pages(None, None, false, 100).unwrap().len(),
        before
    );
}

#[test]
fn pass3_atomic_export_poison_doctor_async_rebuild_and_negative_guards() {
    use std::sync::Arc;

    // 1. Atomic export_dir snapshot: concurrent upgrade from public -> private never pairs public frontmatter with # Secret body.
    let dir = tempdir().unwrap();
    let brain = Arc::new(Brain::open(dir.path(), OpenOptions::default()).unwrap());
    brain
        .local()
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("doc"),
            "Doc",
            "# Public",
        ))
        .unwrap();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let bw = Arc::clone(&brain);
    let sw = Arc::clone(&stop);
    let writer = std::thread::spawn(move || {
        let mut flag = true;
        while !sw.load(std::sync::atomic::Ordering::Acquire) {
            let mut req = PutPageRequest::new(
                src("notes"),
                slug("doc"),
                "Doc",
                if flag { "# Secret" } else { "# Public" },
            );
            req.mark_private = flag;
            let _ = bw.local().put_page(req);
            flag = !flag;
        }
    });
    let ro = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    for i in 0..16 {
        let out = tempdir().unwrap();
        ro.export_dir(out.path(), None).unwrap();
        let md = fs::read_to_string(out.path().join("notes/doc.md")).unwrap();
        if md.contains("# Secret") {
            assert!(
                md.contains("private: true"),
                "iteration {i}: confidential body exported without private: true! md={md}"
            );
        }
    }
    stop.store(true, std::sync::atomic::Ordering::Release);
    writer.join().unwrap();
    drop(ro);
    drop(brain);

    // 2. ReadOnly doctor detects on-disk poison.marker and unclean .dirty.marker.
    fs::write(
        dir.path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
        b"poison",
    )
    .unwrap();
    let rep_p = Brain::open(dir.path(), OpenOptions::read_only())
        .unwrap()
        .doctor()
        .unwrap();
    assert!(!rep_p.ok);
    assert!(rep_p.poisoned);
    assert!(
        rep_p
            .checks
            .iter()
            .any(|c| c.name == "poison_state" && !c.ok)
    );
    let _ = fs::remove_file(
        dir.path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
    );
    fs::write(
        dir.path().join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME),
        b"dirty",
    )
    .unwrap();
    let rep_d = Brain::open(dir.path(), OpenOptions::read_only())
        .unwrap()
        .doctor()
        .unwrap();
    assert!(!rep_d.ok);
    assert!(
        rep_d
            .checks
            .iter()
            .any(|c| c.name == "crash_marker" && !c.ok)
    );
    let _ = fs::remove_file(dir.path().join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME));

    // 3. ReturnRebuildingAndRebuildAsync genuinely hits Rebuilding when CURRENT is corrupt and recovers via async rebuild.
    fs::write(dir.path().join("CURRENT"), b"{corrupt-manifest").unwrap();
    let async_opts = OpenOptions {
        corrupt_recovery: gbrain_next_index::CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
        ..OpenOptions::default()
    };
    let ab = Brain::open(dir.path(), async_opts).unwrap();
    let al = ab.local();
    let mut rebuilt = false;
    for _ in 0..80 {
        match al.search(&SearchRequest::new("Doc", 5)) {
            Ok(resp) if resp.hits.iter().any(|h| h.slug.as_str() == "doc") => {
                rebuilt = true;
                break;
            }
            Ok(_) => std::thread::sleep(std::time::Duration::from_millis(25)),
            Err(e) if e.code() == "rust_index_rebuilding" => {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => panic!("unexpected async rebuild error: {e}"),
        }
    }
    assert!(rebuilt, "async rebuild did not recover search for doc");

    // 4. ERROR_REGISTRY contains member_owner_acl_export and negative-path guard clauses reject invalid inputs.
    assert!(
        lookup_error_code("engine_capability_missing")
            .unwrap()
            .reasons
            .contains(&"member_owner_acl_export")
    );
    for bad_spec in [
        "doc#line=0-2",
        "doc#line=5-2",
        "doc#line=abc",
        "doc#badfrag",
    ] {
        assert_eq!(
            al.get_page_slice(&src("notes"), bad_spec, None, None)
                .unwrap_err()
                .code(),
            "invalid_params",
            "spec={bad_spec}"
        );
    }
    assert_eq!(
        al.get_page_slice(&src("notes"), "doc", Some((0, 1)), None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );
    assert_eq!(
        al.put_page(PutPageRequest::new(src("notes"), slug("e"), "   ", "# x"))
            .unwrap_err()
            .code(),
        "invalid_params"
    );
    assert_eq!(
        al.add_link(&src("notes"), &slug("doc"), None, &slug("doc"), "  ", None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );
    assert_eq!(
        al.find_pages("   ", None, None, 5).unwrap_err().code(),
        "invalid_params"
    );
    assert_eq!(
        al.add_alias(&src("notes"), &slug("doc"), "   ", None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );
    assert_eq!(
        al.resolve_alias("   ").unwrap_err().code(),
        "invalid_params"
    );
    assert_eq!(
        al.remember(
            (&src("notes"), &slug("doc")),
            "   ",
            "fact",
            "user_said",
            "chat",
            None
        )
        .unwrap_err()
        .code(),
        "invalid_params"
    );
    assert_eq!(
        al.remember(
            (&src("notes"), &slug("doc")),
            "Valid",
            "bogus_kind",
            "user_said",
            "chat",
            None
        )
        .unwrap_err()
        .code(),
        "invalid_params"
    );
    assert_eq!(
        al.forget(&src("notes"), &slug("doc"), "   ", "reason", None)
            .unwrap_err()
            .code(),
        "invalid_params"
    );
}

#[test]
fn pass4_zero_write_oracle_local_member_clamp_unmerged_verify_and_update_replay() {
    use std::sync::Arc;

    // 1. Zero-write private-page existence oracles eliminated in put_page & remember.
    let dir = tempdir().unwrap();
    let brain = Arc::new(Brain::open(dir.path(), OpenOptions::default()).unwrap());
    let local = brain.local();
    let mut priv_req = PutPageRequest::new(src("notes"), slug("secret"), "S", "# S");
    priv_req.mark_private = true;
    local.put_page(priv_req).unwrap();
    let rmt = brain.remote_anonymous();
    let mut committed = PutPageRequest::new(src("notes"), slug("pub"), "Pub", "# Pub");
    committed.request_id = Some(RequestId::new("rmt-r1").unwrap());
    rmt.put_page(committed).unwrap();

    for (label, mk_req) in [
        (
            "fm_acl",
            Box::new(|s: PageSlug| {
                PutPageRequest::new(src("notes"), s, "P", "---\nprivate: true\n---\n# P")
            }) as Box<dyn Fn(PageSlug) -> PutPageRequest>,
        ),
        (
            "nul_title",
            Box::new(|s: PageSlug| PutPageRequest::new(src("notes"), s, "Bad\0T", "# P")),
        ),
        (
            "dup_rid",
            Box::new(|s: PageSlug| {
                let mut r = PutPageRequest::new(src("notes"), s, "P", "# P");
                r.request_id = Some(RequestId::new("rmt-r1").unwrap());
                r
            }),
        ),
    ] {
        let e_hit = rmt.put_page(mk_req(slug("secret"))).unwrap_err();
        let e_miss = rmt.put_page(mk_req(slug("absent"))).unwrap_err();
        assert_eq!(
            e_hit.to_envelope(true).message,
            e_miss.to_envelope(true).message,
            "oracle mismatch for {label}"
        );
        assert_eq!(e_hit.code(), e_miss.code(), "code mismatch for {label}");
    }
    let er_hit = rmt
        .remember(
            (&src("notes"), &slug("secret")),
            "Fact",
            "fact",
            "user_said",
            "chat",
            Some(RequestId::new("rmt-r1").unwrap()),
        )
        .unwrap_err();
    let er_miss = rmt
        .remember(
            (&src("notes"), &slug("absent")),
            "Fact",
            "fact",
            "user_said",
            "chat",
            Some(RequestId::new("rmt-r1").unwrap()),
        )
        .unwrap_err();
    assert_eq!(er_hit.code(), "invalid_params");
    assert_eq!(er_hit.reason(), Some("conflict"));
    assert_eq!(er_miss.reason(), Some("conflict"));

    // 2. Local put_page with ignore_body_frontmatter=true on memory/members/<id> still clamps readers.
    let mut mem_req = PutPageRequest::new(
        src("team"),
        slug("memory/members/alice-example"),
        "Alice",
        "# Secret Alice",
    );
    mem_req.ignore_body_frontmatter = true;
    local.put_page(mem_req).unwrap();
    assert_eq!(
        rmt.get_page(&src("team"), &slug("memory/members/alice-example"))
            .unwrap_err()
            .code(),
        "not_found"
    );
    let alice = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert!(
        alice
            .get_page(&src("team"), &slug("memory/members/alice-example"))
            .is_ok()
    );

    // 3. update_doc_locked idempotency replay survives soft-delete and returns conflict on mismatch.
    local
        .put_page(PutPageRequest::new(
            src("people"),
            slug("ephemeral"),
            "Eph",
            "# Eph",
        ))
        .unwrap();
    local
        .remember(
            (&src("people"), &slug("ephemeral")),
            "Claim to forget",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    let f1 = local
        .forget(
            &src("people"),
            &slug("ephemeral"),
            "Claim to forget",
            "done",
            Some(RequestId::new("fg-1").unwrap()),
        )
        .unwrap();
    assert_eq!(f1.withdrawn_count, 1);
    local
        .delete_page(&src("people"), &slug("ephemeral"), DeleteMode::Soft, None)
        .unwrap();
    let f2 = local
        .forget(
            &src("people"),
            &slug("ephemeral"),
            "Claim to forget",
            "done",
            Some(RequestId::new("fg-1").unwrap()),
        )
        .unwrap();
    assert_eq!(f2.withdrawn_count, 1);
    assert_eq!(f2.epoch, f1.epoch);
    assert_eq!(
        local
            .forget(
                &src("people"),
                &slug("ephemeral"),
                "Different claim",
                "done",
                Some(RequestId::new("fg-1").unwrap()),
            )
            .unwrap_err()
            .reason(),
        Some("conflict")
    );

    // 4. Concurrent writes to unrelated pages do not livelock get_page on unmodified page.
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let bw = Arc::clone(&brain);
    let sw = Arc::clone(&stop);
    let writer = std::thread::spawn(move || {
        let mut n = 0_u64;
        while !sw.load(std::sync::atomic::Ordering::Acquire) {
            n += 1;
            let _ = bw.local().put_page(PutPageRequest::new(
                src("notes"),
                slug(&format!("churn-{}", n % 4)),
                "Churn",
                format!("# Churn {n}"),
            ));
        }
    });
    for _ in 0..32 {
        assert_eq!(
            local
                .get_page(&src("notes"), &slug("pub"))
                .unwrap()
                .meta
                .title
                .as_str(),
            "Pub"
        );
    }
    stop.store(true, std::sync::atomic::Ordering::Release);
    writer.join().unwrap();

    // 5. export_dir rejects non-empty destination directory in preflight without writing.
    let non_empty = tempdir().unwrap();
    fs::write(non_empty.path().join("existing.txt"), "keep").unwrap();
    assert_eq!(
        brain.export_dir(non_empty.path(), None).unwrap_err().code(),
        "invalid_params"
    );
    assert!(!non_empty.path().join("notes").exists());

    // 6. has_folder_access_rulebook detects .gbrain/access.approved too.
    let app_dir = tempdir().unwrap();
    fs::create_dir_all(app_dir.path().join(".gbrain")).unwrap();
    fs::write(app_dir.path().join(".gbrain/access.approved"), "v1\n").unwrap();
    fs::write(app_dir.path().join("note.md"), "# Note\n").unwrap();
    assert_eq!(
        brain
            .import_dir(
                app_dir.path(),
                &IngestOptions::new(src("notes"), SafeText::new("r-app").unwrap()),
            )
            .unwrap_err()
            .reason(),
        Some("folder_acl_migration")
    );

    // 7. Same-epoch sidecar loss rejects conflicting put_page dropping mark_private/aliases without poisoning sidecar.
    let sdir = tempdir().unwrap();
    {
        let sb = Brain::open(sdir.path(), OpenOptions::default()).unwrap();
        let mut r = PutPageRequest::new(src("notes"), slug("doc"), "Doc", "# Doc");
        r.mark_private = true;
        r.aliases = vec!["Secret".into()];
        r.request_id = Some(RequestId::new("same-ep-1").unwrap());
        sb.local().put_page(r).unwrap();
    }
    let _ = fs::remove_file(sdir.path().join(".gbrain-idem.jsonl"));
    let reopened = Brain::open(sdir.path(), OpenOptions::default()).unwrap();
    let mut diff = PutPageRequest::new(src("notes"), slug("doc"), "Doc", "# Doc");
    diff.request_id = Some(RequestId::new("same-ep-1").unwrap());
    assert_eq!(
        reopened.local().put_page(diff).unwrap_err().reason(),
        Some("conflict")
    );
    let mut exact = PutPageRequest::new(src("notes"), slug("doc"), "Doc", "# Doc");
    exact.mark_private = true;
    exact.aliases = vec!["Secret".into()];
    exact.request_id = Some(RequestId::new("same-ep-1").unwrap());
    assert!(reopened.local().put_page(exact).unwrap().idempotent_replay);
}

#[test]
fn pass5_zero_oracle_ro_guards_poison_enforcement_degraded_index_and_export_prefix() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let rmt = brain.remote_anonymous();

    // Seed public, hidden private, soft-deleted, linked, and shared-alias pages.
    let mut priv_req = PutPageRequest::new(src("notes"), slug("secret"), "Secret", "# Secret");
    priv_req.mark_private = true;
    priv_req.aliases = vec!["shared-alias".into()];
    local.put_page(priv_req).unwrap();

    let mut pub_req = PutPageRequest::new(
        src("notes"),
        slug("pub"),
        "Public",
        "# Public
See [[target]]",
    );
    pub_req.aliases = vec!["shared-alias".into()];
    pub_req.request_id = Some(RequestId::new("p5-pub-1").unwrap());
    local.put_page(pub_req).unwrap();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("target"),
            "Target",
            "# Target",
        ))
        .unwrap();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("softdel"),
            "Gone",
            "# Gone",
        ))
        .unwrap();
    local
        .delete_page(
            &src("notes"),
            &slug("softdel"),
            DeleteMode::Soft,
            Some(RequestId::new("p5-del-1").unwrap()),
        )
        .unwrap();
    local
        .remember(
            (&src("notes"), &slug("pub")),
            "Existing claim",
            "fact",
            "user_said",
            "chat",
            Some(RequestId::new("p5-rem-1").unwrap()),
        )
        .unwrap();

    // 1. Oversized (> 256 KiB) title/page_type/alias remote put_page returns identical batch_limit_exceeded on hidden private, soft-deleted, and absent slugs (zero oracle).
    let oversized = "x".repeat(262_145);
    for (label, mk_req) in [
        (
            "oversized_title",
            Box::new(|s: PageSlug, big: &str| {
                PutPageRequest::new(src("notes"), s, big.to_owned(), "# B")
            }) as Box<dyn Fn(PageSlug, &str) -> PutPageRequest>,
        ),
        (
            "oversized_page_type",
            Box::new(|s: PageSlug, big: &str| {
                let mut r = PutPageRequest::new(src("notes"), s, "T", "# B");
                r.page_type = big.to_owned();
                r
            }),
        ),
        (
            "oversized_alias",
            Box::new(|s: PageSlug, big: &str| {
                let mut r = PutPageRequest::new(src("notes"), s, "T", "# B");
                r.aliases = vec![big.to_owned()];
                r
            }),
        ),
    ] {
        let e_priv = rmt
            .put_page(mk_req(slug("secret"), &oversized))
            .unwrap_err();
        let e_soft = rmt
            .put_page(mk_req(slug("softdel"), &oversized))
            .unwrap_err();
        let e_miss = rmt
            .put_page(mk_req(slug("absent"), &oversized))
            .unwrap_err();
        assert_eq!(e_priv.reason(), Some("batch_limit_exceeded"), "{label}");
        assert_eq!(e_soft.reason(), Some("batch_limit_exceeded"), "{label}");
        assert_eq!(e_miss.reason(), Some("batch_limit_exceeded"), "{label}");
        assert_eq!(
            e_priv.to_envelope(true).message,
            e_miss.to_envelope(true).message,
            "{label}"
        );
    }
    // Normal-sized remote put_page and remember on hidden private/soft-deleted slugs still return permission_denied.
    for hidden in ["secret", "softdel"] {
        assert_eq!(
            rmt.put_page(PutPageRequest::new(src("notes"), slug(hidden), "T", "# B"))
                .unwrap_err()
                .code(),
            "permission_denied"
        );
        assert_eq!(
            rmt.remember(
                (&src("notes"), &slug(hidden)),
                "New fact",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap_err()
            .code(),
            "permission_denied"
        );
    }

    // 2. resolve_alias computes collision strictly from final visible matches (2 local -> collision=true; 1 remote -> collision=false).
    let local_al = local.resolve_alias("shared-alias").unwrap();
    assert_eq!(local_al.matches.len(), 2);
    assert!(local_al.collision);
    let rmt_al = rmt.resolve_alias("shared-alias").unwrap();
    assert_eq!(rmt_al.matches.len(), 1);
    assert!(!rmt_al.collision);

    // 3. ReadOnly Brain rejects ALL mutations BEFORE replay/already_present shortcuts with read_only_tx (and zero remote slug oracle).
    let ro_brain = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    let ro_loc = ro_brain.local();
    let ro_rmt = ro_brain.remote_anonymous();
    let mut replay_put = PutPageRequest::new(
        src("notes"),
        slug("pub"),
        "Public",
        "# Public
See [[target]]",
    );
    replay_put.aliases = vec!["shared-alias".into()];
    replay_put.request_id = Some(RequestId::new("p5-pub-1").unwrap());
    assert_eq!(
        ro_loc.put_page(replay_put).unwrap_err().reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_loc
            .edit_page(&src("notes"), &slug("pub"), None, "# New", None)
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_loc
            .delete_page(
                &src("notes"),
                &slug("softdel"),
                DeleteMode::Soft,
                Some(RequestId::new("p5-del-1").unwrap()),
            )
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    // Purge consent & remote refusal still run ahead of ReadOnly.
    assert_eq!(
        ro_loc
            .delete_page(
                &src("notes"),
                &slug("pub"),
                DeleteMode::Purge {
                    confirm_purge: false
                },
                None
            )
            .unwrap_err()
            .code(),
        "confirmation_required"
    );
    assert_eq!(
        ro_rmt
            .delete_page(
                &src("notes"),
                &slug("pub"),
                DeleteMode::Purge {
                    confirm_purge: true
                },
                None
            )
            .unwrap_err()
            .code(),
        "permission_denied"
    );
    assert_eq!(
        ro_loc
            .remember(
                (&src("notes"), &slug("pub")),
                "Existing claim",
                "fact",
                "user_said",
                "chat",
                Some(RequestId::new("p5-rem-1").unwrap()),
            )
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_loc
            .remember(
                (&src("notes"), &slug("pub")),
                "Existing claim",
                "fact",
                "user_said",
                "chat",
                None
            )
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_brain.compact().unwrap_err().reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_rmt
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("secret"),
                "T",
                "# B"
            ))
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_rmt
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("absent"),
                "T",
                "# B"
            ))
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    assert_eq!(
        ro_rmt
            .remember(
                (&src("notes"), &slug("secret")),
                "F",
                "fact",
                "user_said",
                "chat",
                None
            )
            .unwrap_err()
            .reason(),
        Some("read_only_tx")
    );
    drop(ro_brain);

    // 4. export_dir preflight detects file-vs-directory prefix collisions ("a" -> notes/a.md vs "a.md/b" -> notes/a.md/b.md) in both orders before creating dest.
    for order in [["a", "a.md/b"], ["a.md/b", "a"]] {
        let pdir = tempdir().unwrap();
        let pb = Brain::open(pdir.path(), OpenOptions::default()).unwrap();
        for sl in order {
            pb.local()
                .put_page(PutPageRequest::new(src("notes"), slug(sl), sl, "# Body"))
                .unwrap();
        }
        let dest_root = tempdir().unwrap();
        let dest = dest_root.path().join("exported");
        assert_eq!(
            pb.export_dir(&dest, None).unwrap_err().code(),
            "invalid_params"
        );
        assert!(
            !dest.exists(),
            "preflight must not create dest on prefix collision"
        );
    }

    // 5. allow_degraded_index permits doctor, export_dir, and storage reads when BM25 CURRENT is corrupt while search fails with rust_next_index_corrupt.
    drop(brain);
    fs::write(dir.path().join("CURRENT"), b"{corrupt-json").unwrap();
    assert_eq!(
        Brain::open(dir.path(), OpenOptions::read_only())
            .unwrap_err()
            .code(),
        "rust_next_index_corrupt"
    );
    let deg = Brain::open(
        dir.path(),
        OpenOptions::read_only().with_degraded_index(true),
    )
    .unwrap();
    let drep = deg.doctor().unwrap();
    assert!(!drep.ok);
    assert!(!drep.poisoned);
    assert!(
        drep.checks
            .iter()
            .any(|c| c.name == "lexical_index" && !c.ok)
    );
    assert_eq!(
        deg.local()
            .get_page(&src("notes"), &slug("pub"))
            .unwrap()
            .meta
            .title
            .as_str(),
        "Public"
    );
    let exp_dir = tempdir().unwrap();
    let exp_sub = exp_dir.path().join("backup");
    assert!(deg.export_dir(&exp_sub, None).unwrap().pages_exported >= 2);
    assert_eq!(
        deg.local()
            .search(&SearchRequest::new("Public", 5))
            .unwrap_err()
            .code(),
        "rust_next_index_corrupt"
    );
    drop(deg);

    // 6. ro_poisoned enforces rust_next_kernel_poisoned across ALL public methods, alerts concurrent ReadOnly handles immediately,
    // doctor() returns Ok(poisoned=true), and RoPoisonPreDropGuard writes poison.marker BEFORE Storage::drop releases .gbrain-owner.lock.
    let pdir = tempdir().unwrap();
    let pbrain = Brain::open(pdir.path(), OpenOptions::default()).unwrap();
    let ploc = pbrain.local();
    ploc.put_page(PutPageRequest::new(
        src("notes"),
        slug("p1"),
        "P1",
        "# P1
See [[p2]]",
    ))
    .unwrap();
    ploc.put_page(PutPageRequest::new(src("notes"), slug("p2"), "P2", "# P2"))
        .unwrap();
    let concurrent_ro = Brain::open(pdir.path(), OpenOptions::read_only()).unwrap();
    // Truncate store.redb in place so ro_db.begin_read() fails and latches ro_poisoned.
    fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(pdir.path().join("store.redb"))
        .unwrap();
    assert_eq!(
        ploc.page_policy(&src("notes"), &slug("p1"))
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    assert!(pbrain.is_poisoned());
    assert_eq!(
        concurrent_ro
            .local()
            .list_pages(None, None, false, 10)
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    drop(concurrent_ro);
    // Simulate marker write failure during disk fault by deleting poison.marker before testing doctor & pre-drop retry under lock.
    let _ = fs::remove_file(
        pdir.path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
    );

    let doc_p = pbrain.doctor().unwrap();
    assert!(!doc_p.ok);
    assert!(doc_p.poisoned);

    assert_eq!(
        pbrain.compact().unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        pbrain.verify_integrity().unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.list_pages(None, None, false, 10).unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.timeline(None, None, 10).unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.find_pages("p1", None, None, 10).unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.get_page_slice(&src("notes"), "p1", None, None)
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.search(&SearchRequest::new("P1", 5))
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.links_from(&src("notes"), &slug("p1"))
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.backlinks_to(&src("notes"), &slug("p2"))
            .unwrap_err()
            .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.resolve_alias("p1").unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.delete_page(
            &src("notes"),
            &slug("p1"),
            DeleteMode::Purge {
                confirm_purge: true
            },
            None
        )
        .unwrap_err()
        .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.remember(
            (&src("notes"), &slug("p1")),
            "Fact",
            "fact",
            "user_said",
            "chat",
            None
        )
        .unwrap_err()
        .code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.write_request("req-1").unwrap_err().code(),
        "rust_next_kernel_poisoned"
    );
    assert_eq!(
        ploc.commit_batch(&gbrain_next_storage::WriteBatch {
            request_id: RequestId::new("b-1").unwrap(),
            ops: vec![],
        })
        .unwrap_err()
        .code(),
        "rust_next_kernel_poisoned"
    );
    drop(ploc);
    drop(pbrain);
    assert!(
        pdir.path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME)
            .exists()
            || pdir
                .path()
                .join(gbrain_next_storage::DIRTY_MARKER_FILE_NAME)
                .exists()
    );
}

#[test]
fn pass6_degraded_index_propagates_store_corrupt_and_rw_ignores_flag() {
    let dir = tempdir().unwrap();
    {
        let b = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        b.local()
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("p1"),
                "Alpha",
                "# Alpha",
            ))
            .unwrap();
    }

    // 1. ReadWrite with with_degraded_index(true) MUST NOT silently open degraded when CURRENT is corrupt; it rebuilds synchronously.
    fs::write(dir.path().join("CURRENT"), b"{corrupt").unwrap();
    {
        let rw = Brain::open(dir.path(), OpenOptions::default().with_degraded_index(true)).unwrap();
        let doc = rw.doctor().unwrap();
        assert!(
            doc.ok,
            "ReadWrite must rebuild corrupt index, not stay degraded"
        );
        assert!(
            rw.local()
                .search(&SearchRequest::new("Alpha", 5))
                .unwrap()
                .hits
                .iter()
                .any(|h| h.slug.as_str() == "p1")
        );
    }

    // 2. ReadOnly with with_degraded_index(true) MUST propagate StorageError::StoreCorrupt (e.g. corrupt INDEX_LOG row) rather than swallowing it as lexical_index degraded.
    {
        let db = redb::Database::open(dir.path().join("store.redb")).unwrap();
        let tx = db.begin_write().unwrap();
        {
            let mut tbl = tx.open_table(gbrain_next_storage::INDEX_LOG).unwrap();
            tbl.insert(999_u64, &b"\xff\xff\xff\xff"[..]).unwrap();
        }
        tx.commit().unwrap();
    }
    let err = Brain::open(
        dir.path(),
        OpenOptions::read_only().with_degraded_index(true),
    )
    .unwrap_err();
    assert_eq!(err.code(), "rust_next_store_corrupt");
}

#[test]
fn pass7_forget_ambiguity_noop_crlf_lossless_export_and_guards() {
    // 1. forget refuses ambiguous matches (writing nothing), skips no-op writes without epoch bump, and preserves CRLF.
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let crlf_body = "# Alice\r\n\r\n## Facts\r\n\r\n<!-- gbrain:facts:begin -->\r\n| # | Claim | Kind | Confidence | Visibility | Importance | Valid From | Valid To | Source | Notes |\r\n| 1 | Alice prefers Rust | preference | high | shared | notable |  |  | chat | origin=user_said |\r\n| 2 | Alice drinks green tea | preference | high | shared | notable |  |  | chat | origin=user_said |\r\n| 3 | Alice works at Acme | fact | high | shared | notable |  |  | chat | origin=user_said |\r\n<!-- gbrain:facts:end -->\r\n";
    local
        .put_page(PutPageRequest::new(
            src("people"),
            slug("alice-example"),
            "Alice",
            crlf_body,
        ))
        .unwrap();
    let ep_before = brain.doctor().unwrap().epoch;

    // Whole-token ambiguous query refuses without writing; raw partial-word substring "a" matches nothing.
    let err = local
        .forget(
            &src("people"),
            &slug("alice-example"),
            "Alice",
            "test",
            None,
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_params");
    assert!(err.to_string().contains("matches multiple"));
    let partial_noop = local
        .forget(&src("people"), &slug("alice-example"), "a", "test", None)
        .unwrap();
    assert_eq!(partial_noop.withdrawn_count, 0);
    assert_eq!(brain.doctor().unwrap().epoch, ep_before);

    let noop = local
        .forget(
            &src("people"),
            &slug("alice-example"),
            "nonexistent claim",
            "test",
            None,
        )
        .unwrap();
    assert_eq!(noop.withdrawn_count, 0);
    assert_eq!(brain.doctor().unwrap().epoch, ep_before);
    assert!(
        local
            .get_page(&src("people"), &slug("alice-example"))
            .unwrap()
            .body
            .contains("\r\n")
    );

    let hit = local
        .forget(
            &src("people"),
            &slug("alice-example"),
            "drinks green tea",
            "changed",
            None,
        )
        .unwrap();
    assert_eq!(hit.withdrawn_count, 1);
    let after = local
        .get_page(&src("people"), &slug("alice-example"))
        .unwrap();
    assert!(after.body.contains("\r\n"));
    assert!(after.body.contains("Alice prefers Rust"));
    assert!(after.body.contains("Alice works at Acme"));
    assert!(!after.body.contains("drinks green tea"));

    // 2. export_dir preserves custom frontmatter, effective_date_us, explicit typed links, creates 0700 dirs, and catches NFC/NFD collisions.
    let mut custom = PutPageRequest::new(
        src("notes"),
        slug("meta-doc"),
        "Meta Doc",
        "---\ntags: [alpha, beta]\ndate: 2024-05-01\ncustom_key: keep-me\n---\n# Meta Doc\nBody.",
    );
    custom.updated_at_us =
        Some(gbrain_next_domain::TimestampUs::new(1_714_521_600_000_000).unwrap());
    local.put_page(custom).unwrap();
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("cited-doc"),
            "Cited Doc",
            "# Cited Doc",
        ))
        .unwrap();
    local
        .add_link(
            &src("notes"),
            &slug("meta-doc"),
            None,
            &slug("cited-doc"),
            "cites",
            None,
        )
        .unwrap();
    let meta_ts = local
        .get_page(&src("notes"), &slug("meta-doc"))
        .unwrap()
        .meta
        .effective_date_us
        .get();
    let exp_root = tempdir().unwrap();
    let exp_dir = exp_root.path().join("out");
    local.export_dir(&exp_dir, Some(&src("notes"))).unwrap();
    let exported = fs::read_to_string(exp_dir.join("notes/meta-doc.md")).unwrap();
    assert!(exported.contains(&format!("effective_date_us: {meta_ts}")));
    assert!(exported.contains("tags: [alpha, beta]"));
    assert!(exported.contains("date: 2024-05-01"));
    assert!(exported.contains("custom_key: keep-me"));
    assert!(exported.contains("gbrain_links:"));
    assert!(exported.contains("cites"));
    assert_eq!(exported.matches("---\n").count(), 2);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let dmode = fs::metadata(exp_dir.join("notes"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dmode, 0o700);
    }

    // NFC vs NFD slug collision caught before creating dest.
    let cdir = tempdir().unwrap();
    let cb = Brain::open(cdir.path(), OpenOptions::default()).unwrap();
    cb.local()
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("caf\u{00e9}"),
            "NFC",
            "# NFC",
        ))
        .unwrap();
    cb.local()
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("cafe\u{0301}"),
            "NFD",
            "# NFD",
        ))
        .unwrap();
    let col_root = tempdir().unwrap();
    let col_dest = col_root.path().join("col");
    assert_eq!(
        cb.export_dir(&col_dest, None).unwrap_err().code(),
        "invalid_params"
    );
    assert!(!col_dest.exists());

    // 3. is_sole_member_caller refuses remote caller when audience is Some([member:alice-example]).
    let shared_aud = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
            audience: Some(vec![gbrain_next_domain::AudienceEntry::Principal(
                Principal::parse_strict("member:alice-example").unwrap(),
            )]),
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_eq!(
        shared_aud
            .put_page(PutPageRequest::new(
                src("team"),
                slug("memory/members/alice-example"),
                "Alice",
                "# Alice",
            ))
            .unwrap_err()
            .code(),
        "permission_denied"
    );

    // 4. has_folder_access_rulebook detects symlinked .gbrain dir and broken symlink access.yml.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let real_rules = tempdir().unwrap();
        fs::write(real_rules.path().join("access.yml"), "rules: []\n").unwrap();
        let sym_tree = tempdir().unwrap();
        symlink(real_rules.path(), sym_tree.path().join(".gbrain")).unwrap();
        assert!(gbrain_next::has_folder_access_rulebook(sym_tree.path()).unwrap());

        let broken_tree = tempdir().unwrap();
        fs::create_dir_all(broken_tree.path().join(".gbrain")).unwrap();
        symlink(
            "/nonexistent/rulebook.yml",
            broken_tree.path().join(".gbrain/access.yml"),
        )
        .unwrap();
        assert!(gbrain_next::has_folder_access_rulebook(broken_tree.path()).unwrap());
    }
}

#[test]
fn pass8_export_yaml_member_id_frontmatter_and_forget_hardening() {
    use gbrain_next_domain::PageReaders;
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    // 1. Valid MemberIds containing '--' or trailing '-' must keep AllowList([member:...]), NOT Nobody (p8/red-team#1).
    for mid in ["alice--example", "bob-"] {
        let mslug = slug(&format!("memory/members/{mid}"));
        local
            .put_page(PutPageRequest::new(
                src("team"),
                mslug.clone(),
                "Member Note",
                "# Private note",
            ))
            .unwrap();
        let pol = local.page_policy(&src("team"), &mslug).unwrap();
        assert_eq!(
            pol.page_readers,
            PageReaders::AllowList(vec![
                Principal::parse_strict(format!("member:{mid}")).unwrap()
            ]),
            "member slug {mid} must not fail closed to Nobody"
        );
    }

    // 2. render_md must strip 0-indented block sequences & '#' comments under managed keys while preserving custom sequences & comments (p8/specialist-batched#1)
    // and split_frontmatter must parse BOM + leading blanks + %YAML + ---yaml (p8/red-team#6).
    let fm_body = "﻿
%YAML 1.2
---yaml
readable_by:
# comment under managed key
- member:mallory-example
custom_tags:
# custom comment
- keep-alpha
...

# Clean Body
";
    let (raw_fm, rest) = gbrain_next::split_frontmatter(fm_body);
    assert!(raw_fm.is_some());
    assert!(rest.starts_with("# Clean Body"));
    let d2 = tempdir().unwrap();
    let b2 = Brain::open(d2.path(), OpenOptions::default()).unwrap();
    let l2 = b2.local();
    l2.put_page(PutPageRequest::new(
        src("notes"),
        slug("fm-seq"),
        "FM Seq",
        fm_body,
    ))
    .unwrap();
    let exp2 = tempdir().unwrap();
    let dest2 = exp2.path().join("out");
    l2.export_dir(&dest2, None).unwrap();
    let exported = fs::read_to_string(dest2.join("notes/fm-seq.md")).unwrap();
    assert!(!exported.contains("mallory-example"), "exported={exported}");
    assert!(!exported.contains("comment under managed key"));
    assert!(exported.contains("custom_tags:"));
    assert!(exported.contains("- keep-alpha"));
    assert!(exported.contains("# custom comment"));

    // 3. export_dir preflight refuses unrepresentable YAML chars (U+2028 / U+0008) before creating dest (p8/red-team#2).
    let d3 = tempdir().unwrap();
    let b3 = Brain::open(d3.path(), OpenOptions::default()).unwrap();
    let l3 = b3.local();
    l3.put_page(PutPageRequest::new(
        src("notes"),
        slug("bad-yaml"),
        "Title Sep",
        "# Body",
    ))
    .unwrap();
    let exp3 = tempdir().unwrap();
    let dest3 = exp3.path().join("out");
    assert_eq!(
        l3.export_dir(&dest3, None).unwrap_err().code(),
        "engine_capability_missing"
    );
    assert!(!dest3.exists());

    // 4. export_dir preflight refuses AllowList.len() > 256 (p8/red-team#3).
    let d4 = tempdir().unwrap();
    let b4 = Brain::open(d4.path(), OpenOptions::default()).unwrap();
    let l4 = b4.local();
    let mut big_pol = PolicyKey::public_world(src("notes"));
    big_pol.page_readers = PageReaders::AllowList(
        (0..257)
            .map(|i| Principal::parse_strict(format!("member:u-{i}")).unwrap())
            .collect(),
    );
    let mut req4 = PutPageRequest::new(src("notes"), slug("big-acl"), "Big ACL", "# Body");
    req4.policy_key = Some(big_pol);
    l4.put_page(req4).unwrap();
    let exp4 = tempdir().unwrap();
    let dest4 = exp4.path().join("out");
    assert_eq!(
        l4.export_dir(&dest4, None).unwrap_err().code(),
        "engine_capability_missing"
    );
    assert!(!dest4.exists());

    // 5. forget matches pipe/newline claims via sanitize_fact_cell (p8/red-team#7) and 0-match forget does not advance epoch (p8/specialist-batched#5).
    l2.put_page(PutPageRequest::new(
        src("notes"),
        slug("entity-a"),
        "Entity A",
        "# Entity A",
    ))
    .unwrap();
    l2.remember(
        (&src("notes"), &slug("entity-a")),
        "prefers A | B
options",
        "preference",
        "user_said",
        "chat",
        None,
    )
    .unwrap();
    let ep_before = l2.doctor().unwrap().epoch;
    let miss = l2
        .forget(
            &src("notes"),
            &slug("entity-a"),
            "nonexistent claim",
            "test",
            None,
        )
        .unwrap();
    assert_eq!(miss.withdrawn_count, 0);
    assert_eq!(l2.doctor().unwrap().epoch, ep_before);
    let hit = l2
        .forget(
            &src("notes"),
            &slug("entity-a"),
            "prefers A | B
options",
            "test",
            None,
        )
        .unwrap();
    assert_eq!(hit.withdrawn_count, 1);

    // 6. has_folder_access_rulebook propagates PermissionDenied on unreadable symlinked .gbrain (p8/specialist-batched#2).
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt as _, symlink};
        let target = tempdir().unwrap();
        let locked = target.path().join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(
            locked.join("access.yml"),
            "rules: []
",
        )
        .unwrap();
        let sym_root = tempdir().unwrap();
        symlink(&locked, sym_root.path().join(".gbrain")).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let res = gbrain_next::has_folder_access_rulebook(sym_root.path());
        let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o700));
        // Under non-root, symlink_metadata inside a 000 directory fails with PermissionDenied;
        // under root, access.yml is readable and returns Ok(true). Either way it MUST NOT return Ok(false).
        assert!(
            !matches!(res, Ok(false)),
            "unreadable symlinked .gbrain must never fail open to Ok(false): {res:?}"
        );
    }
}

#[test]
fn pass9_dot_slug_guard_custom_fm_roundtrip_and_eloop_rulebook() {
    use gbrain_next_storage::{PageWriteInput, WriteBatch, WriteOp};
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let remote = brain.remote_anonymous();

    // 1. Dot-prefixed slug segments (.gbrain/access/poison, .hidden/note) rejected at put_page for both local and remote (p9/red-team#2).
    for bad in [".gbrain/access/poison", ".hidden/note", "sub/.secret"] {
        assert_eq!(
            remote
                .put_page(PutPageRequest::new(src("notes"), slug(bad), "Bad", "# Bad"))
                .unwrap_err()
                .code(),
            "invalid_params"
        );
        assert_eq!(
            local
                .put_page(PutPageRequest::new(src("notes"), slug(bad), "Bad", "# Bad"))
                .unwrap_err()
                .code(),
            "invalid_params"
        );
    }

    // Even if a dot-prefixed slug is injected via raw commit_batch, export_dir preflight refuses it before creating dest.
    let d_dot = tempdir().unwrap();
    let b_dot = Brain::open(d_dot.path(), OpenOptions::default()).unwrap();
    let l_dot = b_dot.local();
    l_dot
        .commit_batch(&WriteBatch {
            request_id: gbrain_next_domain::RequestId::new("raw-dot-slug").unwrap(),
            ops: vec![WriteOp::UpsertPage(Box::new(PageWriteInput {
                page_id: gbrain_next_domain::PageId::new(1).unwrap(),
                source_id: src("notes"),
                slug: slug(".gbrain/access/poison"),
                page_type: gbrain_next_domain::SafeText::new("note").unwrap(),
                title: gbrain_next_domain::SafeText::new("Poison").unwrap(),
                member_owner_id: None,
                policy: PolicyKey::public_world(src("notes")),
                effective_date_us: gbrain_next_domain::TimestampUs::new(1_700_000_000_000_000)
                    .unwrap(),
                body: "# Raw".into(),
                sections: vec![],
                chunks: vec![],
                links: vec![],
                aliases: vec![],
            }))],
        })
        .unwrap();
    let exp_dot = tempdir().unwrap();
    let dest_dot = exp_dot.path().join("out");
    assert_eq!(
        l_dot.export_dir(&dest_dot, None).unwrap_err().code(),
        "engine_capability_missing"
    );
    assert!(!dest_dot.exists());

    // 2. Custom frontmatter containing U+2028 or un-roundtrippable tab indentation is refused in export_dir preflight (p9/specialist-batched#2, #4).
    for bad_fm in [
        "---\ncustom_key: \"bad\u{2028}sep\"\n---\n# Body\n",
        "---\ncustom_key:\n\t- tab-indented\n---\n# Body\n",
    ] {
        let db = tempdir().unwrap();
        let br = Brain::open(db.path(), OpenOptions::default()).unwrap();
        let lo = br.local();
        let mut req = PutPageRequest::new(src("notes"), slug("bad-fm"), "Bad FM", bad_fm);
        req.ignore_body_frontmatter = true;
        lo.put_page(req).unwrap();
        let ex = tempdir().unwrap();
        let de = ex.path().join("out");
        assert_eq!(
            lo.export_dir(&de, None).unwrap_err().code(),
            "engine_capability_missing"
        );
        assert!(!de.exists());
    }

    // 3. Preserved 0-indented custom YAML sequence is indented by 2 spaces so export_dir passes round-trip parse_document preflight with original PolicyKey (p9/specialist-batched#2).
    let d_seq = tempdir().unwrap();
    let b_seq = Brain::open(d_seq.path(), OpenOptions::default()).unwrap();
    let l_seq = b_seq.local();
    let mut seq_req = PutPageRequest::new(
        src("notes"),
        slug("seq-rt"),
        "Seq RT",
        "---\n- orphan-before-key\ncustom_tags:\n- keep-alpha\n- keep-beta\n---\n# Public Body\n",
    );
    seq_req.ignore_body_frontmatter = true;
    l_seq.put_page(seq_req).unwrap();
    let ex_seq = tempdir().unwrap();
    let out_seq = ex_seq.path().join("out");
    l_seq.export_dir(&out_seq, None).unwrap();
    let md_seq = fs::read_to_string(out_seq.join("notes/seq-rt.md")).unwrap();
    assert!(!md_seq.contains("orphan-before-key"));
    assert!(md_seq.contains("  - keep-alpha"), "md_seq={md_seq}");

    // 4. Deterministic ELOOP symlink-loop checks for has_folder_access_rulebook regardless of UID (p9/specialist-batched#4, #5).
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let loop_root = tempdir().unwrap();
        let gbrain_sym = loop_root.path().join(".gbrain");
        symlink(&gbrain_sym, &gbrain_sym).unwrap();
        assert!(gbrain_next::has_folder_access_rulebook(loop_root.path()).is_err());

        let top_loop = tempdir().unwrap();
        let self_dir = top_loop.path().join("self");
        symlink(&self_dir, &self_dir).unwrap();
        assert!(gbrain_next::has_folder_access_rulebook(&self_dir).is_err());
    }
}

#[test]
fn pass10_derived_page_type_acl_private_nobody_custom_fm_and_merge_key() {
    use gbrain_next_domain::PageReaders;
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let remote = brain.remote_anonymous();

    // 1. Untrusted remote MCP caller cannot bypass ACL or brick export_dir via derived page_type (p10/red-team#1).
    for pt in ["question", "atom", "concept", "event"] {
        let mut r = PutPageRequest::new(src("notes"), slug(&format!("rmt-{pt}")), "T", "# Body");
        r.page_type = pt.into();
        assert_eq!(
            remote.put_page(r).unwrap_err().code(),
            "permission_denied",
            "remote put_page with page_type={pt} must be refused"
        );
    }

    // Local put_page with derived page_type enforces exact ingest.rs ACL and round-trips export_dir cleanly.
    let mut loc_ev = PutPageRequest::new(src("notes"), slug("loc-event"), "Event", "# Event");
    loc_ev.page_type = "event".into();
    local.put_page(loc_ev).unwrap();
    let ev_pol = local
        .page_policy(&src("notes"), &slug("loc-event"))
        .unwrap();
    assert!(
        ev_pol.is_private
            && ev_pol.is_derived
            && ev_pol.derived_origin_restricted
            && !ev_pol.owner_only
    );
    assert!(remote.get_page(&src("notes"), &slug("loc-event")).is_err());

    let mut loc_q = PutPageRequest::new(src("notes"), slug("loc-q"), "Question", "# Q");
    loc_q.page_type = "question".into();
    local.put_page(loc_q).unwrap();
    let q_pol = local.page_policy(&src("notes"), &slug("loc-q")).unwrap();
    assert!(
        q_pol.is_private && q_pol.is_derived && q_pol.derived_origin_restricted && q_pol.owner_only
    );

    // 2. Unquoted YAML merge key (<<: *anchor) after a custom key is stripped cleanly so export_dir succeeds (p10/red-team#3).
    let mut mk_req = PutPageRequest::new(
        src("notes"),
        slug("merge-key"),
        "Merge Key",
        "---\ncustom_tag: keep\n<<: *anchor\n  nested: drop\n---\n# Merge Key\n",
    );
    mk_req.ignore_body_frontmatter = true;
    local.put_page(mk_req).unwrap();

    let exp = tempdir().unwrap();
    let dest = exp.path().join("out");
    local.export_dir(&dest, None).unwrap();
    let exported = fs::read_to_string(dest.join("notes/merge-key.md")).unwrap();
    assert!(exported.contains("custom_tag: keep"));
    assert!(!exported.contains("<<:"));

    // 3. Malformed tab-indented custom frontmatter is refused in export_dir preflight even on is_private=true, PageReaders::Nobody pages (p10/specialist-batched#4).
    let d_nb = tempdir().unwrap();
    let b_nb = Brain::open(d_nb.path(), OpenOptions::default()).unwrap();
    let l_nb = b_nb.local();
    let mut nb_pol = PolicyKey::public_world(src("notes"));
    nb_pol.is_private = true;
    nb_pol.page_readers = PageReaders::Nobody;
    let mut nb_req = PutPageRequest::new(
        src("notes"),
        slug("private-tab"),
        "Private Tab",
        "---\ncustom:\n\t- tab\n---\n# Private\n",
    );
    nb_req.policy_key = Some(nb_pol);
    nb_req.ignore_body_frontmatter = true;
    l_nb.put_page(nb_req).unwrap();
    let exp_nb = tempdir().unwrap();
    let dest_nb = exp_nb.path().join("out");
    assert_eq!(
        l_nb.export_dir(&dest_nb, None).unwrap_err().code(),
        "engine_capability_missing"
    );
    assert!(!dest_nb.exists());
}

#[test]
fn pass11_poison_external_ro_latches_in_memory_without_mutating_disk_or_writer() {
    use gbrain_next_storage::{
        OpenMode, OpenOptions as StorageOpenOptions, POISON_MARKER_FILE_NAME, Storage, StorageError,
    };
    let dir = tempdir().unwrap();
    let rw = Storage::open(dir.path(), StorageOpenOptions::default()).unwrap();
    let ro_opts = StorageOpenOptions {
        mode: OpenMode::ReadOnly,
        ..StorageOpenOptions::default()
    };
    let ro = Storage::open(dir.path(), ro_opts).unwrap();

    let err = ro.poison_external("ro_read_io", "simulated ro pread EIO");
    assert!(matches!(err, StorageError::KernelPoisoned { .. }));
    assert!(ro.is_poisoned());
    assert!(matches!(
        ro.health(),
        Err(StorageError::KernelPoisoned { .. })
    ));
    assert!(!dir.path().join(POISON_MARKER_FILE_NAME).exists());
    assert!(!rw.is_poisoned());
    assert!(rw.health().is_ok());
}

#[test]
fn pass12_import_dir_safe_int_overflow_does_not_poison() {
    use gbrain_next_storage::POISON_MARKER_FILE_NAME;
    let dir = tempdir().unwrap();
    let src_dir = tempdir().unwrap();
    fs::write(
        src_dir.path().join("a.md"),
        "# Hello

Body text.
",
    )
    .unwrap();

    let rw = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let mut bad_page = IngestOptions::new(src("notes"), SafeText::new("run-bad-p").unwrap());
    bad_page.starting_page_id = 9_007_199_254_740_992; // MAX_SAFE_INT + 1
    let err_p = rw.import_dir(src_dir.path(), &bad_page).unwrap_err();
    assert_eq!(err_p.code(), "invalid_params");
    assert!(!rw.is_poisoned());
    assert!(!dir.path().join(POISON_MARKER_FILE_NAME).exists());

    let mut bad_chunk = IngestOptions::new(src("notes"), SafeText::new("run-bad-c").unwrap());
    bad_chunk.starting_chunk_id = 9_007_199_254_740_992;
    let err_c = rw.import_dir(src_dir.path(), &bad_chunk).unwrap_err();
    assert_eq!(err_c.code(), "invalid_params");
    assert!(!rw.is_poisoned());
    assert!(!dir.path().join(POISON_MARKER_FILE_NAME).exists());

    // Brain remains completely healthy after invalid IngestOptions.
    let rec = rw
        .local()
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("healthy-after-bad-ingest"),
            "Healthy",
            "# Healthy

Still works.",
        ))
        .unwrap();
    assert!(rec.epoch > 0);
}

#[test]
fn pass12_lexical_index_ro_db_io_fault_poisons_rw_and_ro_public_boundaries() {
    use gbrain_next_storage::{DIRTY_MARKER_FILE_NAME, POISON_MARKER_FILE_NAME, STORE_FILE_NAME};

    let seed_brain = |dir: &std::path::Path| {
        let opts = OpenOptions {
            redb_read_cache_bytes: 0,
            ..OpenOptions::default()
        };
        let rw = Brain::open(dir, opts).unwrap();
        let body = format!(
            "# Quantum Ledger

{}",
            "quantum lattice token ".repeat(220)
        );
        for i in 0..4 {
            rw.local()
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(&format!("doc-{i}")),
                    format!("Doc {i}"),
                    body.clone(),
                ))
                .unwrap();
        }
        rw
    };

    // 1. ReadOnly Brain::search hitting real store.redb read I/O fault latches RO in memory only.
    {
        let dir = tempdir().unwrap();
        let rw = seed_brain(dir.path());
        let ro_opts = OpenOptions {
            redb_read_cache_bytes: 0,
            ..OpenOptions::read_only()
        };
        let ro = Brain::open(dir.path(), ro_opts).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = ro
            .local()
            .search(&SearchRequest::new("quantum", 10))
            .unwrap_err();
        assert_eq!(err.code(), "rust_next_kernel_poisoned");
        assert!(ro.is_poisoned());
        assert!(!dir.path().join(POISON_MARKER_FILE_NAME).exists());
        assert!(!rw.is_poisoned());
        drop(ro);
        drop(rw);
    }

    // 2. ReadWrite Brain::search hitting real store.redb read I/O fault poisons RW, writes poison.marker,
    // evicts concurrent RO, and preserves .dirty.marker on Drop.
    {
        let dir = tempdir().unwrap();
        let rw = seed_brain(dir.path());
        let ro = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = rw
            .local()
            .search(&SearchRequest::new("quantum", 10))
            .unwrap_err();
        assert_eq!(err.code(), "rust_next_kernel_poisoned");
        assert!(rw.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
        assert_eq!(
            ro.local()
                .get_page(&src("notes"), &slug("doc-0"))
                .unwrap_err()
                .code(),
            "rust_next_kernel_poisoned"
        );
        drop(ro);
        drop(rw);
        assert!(dir.path().join(DIRTY_MARKER_FILE_NAME).exists());
    }

    // 3. ReadWrite Brain::compact hitting real store.redb read I/O fault poisons RW and writes poison.marker.
    {
        let dir = tempdir().unwrap();
        let rw = seed_brain(dir.path());
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = rw.compact().unwrap_err();
        assert_eq!(err.code(), "rust_next_kernel_poisoned");
        assert!(rw.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
    }

    // 4. ReadWrite Brain::import_dir hitting real store.redb read I/O fault during inspect_ingest_state poisons RW.
    {
        let dir = tempdir().unwrap();
        let src_dir = tempdir().unwrap();
        fs::write(
            src_dir.path().join("x.md"),
            "# X

Hello.
",
        )
        .unwrap();
        let rw = seed_brain(dir.path());
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = rw
            .import_dir(
                src_dir.path(),
                &IngestOptions::new(src("notes"), SafeText::new("run-eio").unwrap()),
            )
            .unwrap_err();
        assert_eq!(err.code(), "rust_next_kernel_poisoned");
        assert!(rw.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
    }

    // 5. Direct LexicalIndex::compact_with_hook hitting real store.redb read I/O fault on the
    // second ro_db read (after before_publish) must poison Storage inside LexicalIndex itself.
    {
        use gbrain_next_index::{IndexError, IndexOptions, LexicalIndex};
        use gbrain_next_storage::{OpenOptions as StorageOpenOptions, Storage, StorageError};
        let dir = tempdir().unwrap();
        let rw = seed_brain(dir.path());
        drop(rw);
        let st = std::sync::Arc::new(
            Storage::open(
                dir.path(),
                StorageOpenOptions {
                    cache_size_bytes: 0,
                    ..StorageOpenOptions::default()
                },
            )
            .unwrap(),
        );
        let iopts = IndexOptions {
            redb_read_cache_bytes: 0,
            ..IndexOptions::default()
        };
        let idx = LexicalIndex::open(dir.path(), std::sync::Arc::clone(&st), iopts).unwrap();
        let store_path = dir.path().join(STORE_FILE_NAME);
        let err = idx
            .compact_with_hook(move |_| {
                let _ = fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&store_path);
            })
            .unwrap_err();
        assert!(
            matches!(
                err,
                IndexError::Storage(StorageError::KernelPoisoned { .. })
            ),
            "expected KernelPoisoned from LexicalIndex::compact_with_hook, got {err:?}"
        );
        assert!(st.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
    }

    // 6. Direct LexicalIndex::sync_from_storage hitting real store.redb read I/O fault must poison Storage.
    {
        use gbrain_next_index::{IndexError, IndexOptions, LexicalIndex};
        use gbrain_next_storage::{OpenOptions as StorageOpenOptions, Storage, StorageError};
        let dir = tempdir().unwrap();
        let rw = seed_brain(dir.path());
        drop(rw);
        let st = std::sync::Arc::new(
            Storage::open(
                dir.path(),
                StorageOpenOptions {
                    cache_size_bytes: 0,
                    ..StorageOpenOptions::default()
                },
            )
            .unwrap(),
        );
        let iopts = IndexOptions {
            redb_read_cache_bytes: 0,
            ..IndexOptions::default()
        };
        let idx = LexicalIndex::open(dir.path(), std::sync::Arc::clone(&st), iopts).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = idx.sync_from_storage().unwrap_err();
        assert!(
            matches!(
                err,
                IndexError::Storage(StorageError::KernelPoisoned { .. })
            ),
            "expected KernelPoisoned from LexicalIndex::sync_from_storage, got {err:?}"
        );
        assert!(st.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
    }
}

#[test]
fn step11_soft_deleted_put_drops_stale_metadata_and_ro_open_faults_poison_or_corrupt() {
    use gbrain_next_index::{IndexError, IndexOptions, LexicalIndex};
    use gbrain_next_storage::{
        DIRTY_MARKER_FILE_NAME, OpenOptions as StorageOpenOptions, POISON_MARKER_FILE_NAME,
        STORE_FILE_NAME, Storage, StorageError,
    };

    // 1. Local put_page onto a soft-deleted slug must NOT inherit deleted aliases or explicit typed links (outside-voice#5).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let mut first = PutPageRequest::new(src("notes"), slug("recycle"), "Old", "# Old");
        first.aliases = vec!["Stale Alias".into()];
        local.put_page(first).unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("recycle"),
                None,
                &slug("other"),
                "cites",
                None,
            )
            .unwrap();
        local
            .delete_page(&src("notes"), &slug("recycle"), DeleteMode::Soft, None)
            .unwrap();

        let fresh = PutPageRequest::new(src("notes"), slug("recycle"), "Fresh", "# Fresh");
        local.put_page(fresh).unwrap();
        let doc = local.get_page(&src("notes"), &slug("recycle")).unwrap();
        assert!(
            doc.aliases.is_empty(),
            "soft-deleted page aliases must not survive fresh local put_page: {:?}",
            doc.aliases
        );
        assert!(
            doc.links.is_empty(),
            "soft-deleted page explicit links must not survive fresh local put_page: {:?}",
            doc.links
        );
    }

    // 2. LexicalIndex::open hitting a missing/unopenable store.redb must poison Storage and preserve .dirty.marker (adversarial-native#1).
    {
        let dir = tempdir().unwrap();
        let st =
            std::sync::Arc::new(Storage::open(dir.path(), StorageOpenOptions::default()).unwrap());
        // Unlink store.redb after Storage::open so open_readonly_nofollow hits ENOENT I/O failure.
        fs::remove_file(dir.path().join(STORE_FILE_NAME)).unwrap();
        let err = LexicalIndex::open(
            dir.path(),
            std::sync::Arc::clone(&st),
            IndexOptions::default(),
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                IndexError::Storage(StorageError::KernelPoisoned { .. })
            ),
            "expected KernelPoisoned when open_readonly_nofollow fails on store.redb, got {err:?}"
        );
        assert!(st.is_poisoned());
        assert!(dir.path().join(POISON_MARKER_FILE_NAME).exists());
        drop(st);
        assert!(
            dir.path().join(DIRTY_MARKER_FILE_NAME).exists(),
            ".dirty.marker must remain on disk after poisoned Storage drops"
        );
    }

    // 3. LexicalIndex::open hitting a 0-byte store.redb returns StoreCorrupt (rust_next_store_corrupt), not database_error (adversarial-native#1/#6).
    {
        let dir = tempdir().unwrap();
        let st =
            std::sync::Arc::new(Storage::open(dir.path(), StorageOpenOptions::default()).unwrap());
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let err = LexicalIndex::open(
            dir.path(),
            std::sync::Arc::clone(&st),
            IndexOptions::default(),
        )
        .unwrap_err();
        assert!(
            matches!(err, IndexError::Storage(StorageError::StoreCorrupt { .. })),
            "expected StoreCorrupt for 0-byte store.redb, got {err:?}"
        );
    }
}

#[test]
fn pass15_soft_deleted_put_drops_stale_acl_owner_and_remember_recreates_preserving_tombstones() {
    // 1. Local put_page onto a soft-deleted slug drops stale ACL (readable_by/is_private) and stale member_owner_id (p15/specialist-batched#1).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let mut old = PutPageRequest::new(
            src("notes"),
            slug("acl-recycle"),
            "Old",
            "---\nprivate: true\nreadable_by: [member:alice-example]\n---\n# Old",
        );
        old.member_owner_id = Some("alice-example".into());
        local.put_page(old).unwrap();
        local
            .delete_page(&src("notes"), &slug("acl-recycle"), DeleteMode::Soft, None)
            .unwrap();

        let fresh = PutPageRequest::new(
            src("notes"),
            slug("acl-recycle"),
            "Fresh",
            "---\nreadable_by: [member:bob-example]\n---\n# Fresh",
        );
        local.put_page(fresh).unwrap();
        let doc = local.get_page(&src("notes"), &slug("acl-recycle")).unwrap();
        assert!(
            doc.meta.member_owner_id.is_none(),
            "stale member_owner_id must not survive soft-delete recreation"
        );
        let pol = local
            .page_policy(&src("notes"), &slug("acl-recycle"))
            .unwrap();
        assert!(
            !pol.is_private,
            "stale is_private must not survive recreation"
        );
        assert_eq!(
            pol.page_readers,
            PageReaders::AllowList(vec![Principal::parse_strict("member:bob-example").unwrap()])
        );
        let exp = tempdir().unwrap();
        brain.export_dir(exp.path(), None).unwrap();
    }

    // 2. Local remember onto a soft-deleted entity recreates the page cleanly (no stale prose/facts/aliases/links, no no-op on deleted active fact) while preserving withdrawn tombstones (p15/adversarial-native#1).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let mut seed = PutPageRequest::new(
            src("people"),
            slug("alice-example"),
            "Alice",
            "# Alice\n\nDeleted secret prose.",
        );
        seed.aliases = vec!["StaleNick".into()];
        local.put_page(seed).unwrap();
        local
            .add_link(
                &src("people"),
                &slug("alice-example"),
                None,
                &slug("old-target"),
                "cites",
                None,
            )
            .unwrap();
        local
            .remember(
                (&src("people"), &slug("alice-example")),
                "Alice uses redb",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap();
        local
            .remember(
                (&src("people"), &slug("alice-example")),
                "Alice withdrew secret claim",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap();
        local
            .forget(
                &src("people"),
                &slug("alice-example"),
                "Alice withdrew secret claim",
                "retracted",
                None,
            )
            .unwrap();
        local
            .delete_page(
                &src("people"),
                &slug("alice-example"),
                DeleteMode::Soft,
                None,
            )
            .unwrap();

        // Re-remembering a previously-active fact on a soft-deleted entity MUST NOT no-op; it must recreate the live page cleanly.
        let rec = local
            .remember(
                (&src("people"), &slug("alice-example")),
                "Alice uses redb",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap();
        assert!(
            !rec.already_present,
            "re-remembering onto soft-deleted page must write, not no-op"
        );
        let doc = local
            .get_page(&src("people"), &slug("alice-example"))
            .unwrap();
        assert!(doc.body.contains("Alice uses redb"));
        assert!(!doc.body.contains("Deleted secret prose"));
        assert!(
            doc.aliases.is_empty(),
            "stale aliases must not survive remember over soft-deleted slug: {:?}",
            doc.aliases
        );
        assert!(
            doc.links.is_empty(),
            "stale links must not survive remember over soft-deleted slug: {:?}",
            doc.links
        );
        // Withdrawn tombstone MUST still block re-remembering even after soft-delete + remember!
        let err = local
            .remember(
                (&src("people"), &slug("alice-example")),
                "Alice withdrew secret claim",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap_err();
        assert_eq!(err.code(), "fact_withdrawn");
    }
}

#[test]
fn pass16_remember_private_tombstone_no_leak_sidecar_replay_derived_and_wikilink_unlink_parity() {
    // 1. LocalHandle::remember over soft-deleted private entity page MUST NOT leak withdrawn provenance/reason/raw claim to recreated public page (p16/specialist-batched#1, p16/adversarial-native#1, p16/outside-voice#6).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let mut seed = PutPageRequest::new(src("people"), slug("alice-priv"), "Alice", "# Alice");
        seed.mark_private = true;
        local.put_page(seed).unwrap();
        local
            .remember(
                (&src("people"), &slug("alice-priv")),
                "Alice secret claim",
                "fact",
                "user_said",
                "confidential-hr-memo",
                None,
            )
            .unwrap();
        local
            .forget(
                &src("people"),
                &slug("alice-priv"),
                "Alice secret claim",
                "HIPAA patient retraction",
                None,
            )
            .unwrap();
        local
            .delete_page(&src("people"), &slug("alice-priv"), DeleteMode::Soft, None)
            .unwrap();

        local
            .remember(
                (&src("people"), &slug("alice-priv")),
                "Alice speaks Rust",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let pub_doc = brain
            .remote_anonymous()
            .get_page(&src("people"), &slug("alice-priv"))
            .unwrap();
        assert!(!pub_doc.body.contains("confidential-hr-memo"));
        assert!(!pub_doc.body.contains("HIPAA patient retraction"));
        assert!(!pub_doc.body.contains("Alice secret claim"));
        assert!(pub_doc.body.contains("forgotten: redacted"));
        assert_eq!(
            local
                .remember(
                    (&src("people"), &slug("alice-priv")),
                    "Alice secret claim",
                    "fact",
                    "user_said",
                    "cli",
                    None,
                )
                .unwrap_err()
                .code(),
            "fact_withdrawn"
        );
    }

    // 2. Same-epoch sidecar-loss replay succeeds when ignore_body_frontmatter=true and page_type is derived (p16/specialist-batched#3, p16/adversarial-native#3).
    {
        let dir = tempdir().unwrap();
        let mut req = PutPageRequest::new(src("notes"), slug("q-idem"), "Q", "# Q");
        req.page_type = "question".into();
        req.ignore_body_frontmatter = true;
        req.request_id = Some(RequestId::new("q-idem-1").unwrap());
        {
            let b = Brain::open(dir.path(), OpenOptions::default()).unwrap();
            let r1 = b.local().put_page(req.clone()).unwrap();
            assert!(!r1.idempotent_replay);
        }
        let _ = fs::remove_file(dir.path().join(".gbrain-idem.jsonl"));
        let b2 = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let r2 = b2.local().put_page(req).unwrap();
        assert!(r2.idempotent_replay);
    }

    // 3. remove_link("wiki_link") matches extract_wiki_links normalization for punctuation, diacritics, repeated spaces, and backslashes (p16/adversarial-native#4).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("links-norm"),
                "Links",
                "# Links\n\nSee [[Acme, Inc.]], [[Caf\u{00e9}]], [[Foo  Bar]], and [[dir\\page]].",
            ))
            .unwrap();
        for target in ["acme-inc", "cafe", "foo-bar", "dir/page"] {
            local
                .remove_link(
                    &src("notes"),
                    &slug("links-norm"),
                    None,
                    &slug(target),
                    "wiki_link",
                    None,
                )
                .unwrap();
        }
        let doc = local.get_page(&src("notes"), &slug("links-norm")).unwrap();
        assert!(
            doc.links.is_empty(),
            "all normalized wikilinks must be removed: {:?}",
            doc.links
        );
        assert!(!doc.body.contains("[["));
    }

    // 4. LocalHandle::remember on an all-hyphen slug falls back to non-empty raw segment title (p16/adversarial-native#7).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let r = brain
            .local()
            .remember(
                (&src("people"), &slug("---")),
                "Hyphen entity fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        assert_eq!(r.entity_slug, "---");
    }
}

#[test]
fn pass17_legacy_and_uppercase_withdrawn_tombstones_renumber_and_nested_wikilink_unlink() {
    // 1. Soft-deleted private page with active private rows + raw legacy unhashed withdrawn row
    //    + uppercase-hex tombstone: recreate via remember renumbers sequentially from 1,
    //    lowercases uppercase hex, hides private counts/metadata, and fences both claims.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let upper_fp = gbrain_next_domain::normalize_claim_fingerprint("Alice upper secret");
        let upper_hex = format!(
            "{:X}",
            <sha2::Sha256 as sha2::Digest>::digest(upper_fp.as_bytes())
        )[..16]
            .to_owned();
        let body = format!(
            "# Alice

## Facts

<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Private active one | fact | high | private | notable |  |  | hr | ctx |
| 2 | Private active two | fact | high | private | notable |  |  | hr | ctx |
| 3 | ~~Alice raw secret~~ | fact | high | private | notable | 2025-01-01 | 2025-02-01 | hr-memo | forgotten: manual |
| 4 | ~~[withdrawn:{upper_hex}]~~ | fact | high | private | notable |  |  |  | forgotten: manual |
<!-- gbrain:facts:end -->
"
        );
        let mut req = PutPageRequest::new(src("people"), slug("alice-p17"), "Alice", body);
        req.mark_private = true;
        local.put_page(req).unwrap();
        local
            .delete_page(&src("people"), &slug("alice-p17"), DeleteMode::Soft, None)
            .unwrap();
        local
            .remember(
                (&src("people"), &slug("alice-p17")),
                "Alice public fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let doc = brain
            .remote_anonymous()
            .get_page(&src("people"), &slug("alice-p17"))
            .unwrap();
        assert!(!doc.body.contains("Alice raw secret"));
        assert!(!doc.body.contains("Private active"));
        assert!(!doc.body.contains("hr-memo"));
        assert!(!doc.body.contains("2025-01-01"));
        assert!(
            doc.body.contains(&format!(
                "| 2 | ~~[withdrawn:{}]~~",
                upper_hex.to_ascii_lowercase()
            )),
            "expected lowercased sequential row 2 tombstone:
{}",
            doc.body
        );
        assert!(
            doc.body.contains("| 3 | Alice public fact |"),
            "expected sequential row 3 without private row-count leak:
{}",
            doc.body
        );
        for withdrawn in ["Alice raw secret", "Alice upper secret"] {
            let err = local
                .remember(
                    (&src("people"), &slug("alice-p17")),
                    withdrawn,
                    "fact",
                    "user_said",
                    "cli",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), "fact_withdrawn", "failed fence for {withdrawn}");
        }
    }

    // 2. Nested '[[' in a wikilink label cannot leave a live link behind after remove_link.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("nested-link"),
                "Nested",
                "# Nested

See [[target|click [[target]]]] and [[target|[[other]]]].",
            ))
            .unwrap();
        local
            .remove_link(
                &src("notes"),
                &slug("nested-link"),
                Some(&src("notes")),
                &slug("target"),
                "wiki_link",
                None,
            )
            .unwrap();
        let doc = local.get_page(&src("notes"), &slug("nested-link")).unwrap();
        assert!(
            doc.links.is_empty(),
            "nested wikilink label must not create a residual link: {:?}\nbody: {}",
            doc.links,
            doc.body
        );
    }
}

#[test]
fn pass18_remove_link_blocks_bracket_splice_frontmatter_fences_and_uppercase_withdrawn_prefix() {
    // 1. Boundary bracket splicing cannot forge links or corrupt adjacent cross-source links.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("splice"),
                "Splice",
                "[[target|note[]][target]] [[target|[[[]][target]] [[target|a[]][[target|[target]]]] [[target|a[]][[people:other|keep]]",
            ))
            .unwrap();
        local
            .remove_link(
                &src("notes"),
                &slug("splice"),
                Some(&src("notes")),
                &slug("target"),
                "wiki_link",
                None,
            )
            .unwrap();
        let doc = local.get_page(&src("notes"), &slug("splice")).unwrap();
        assert_eq!(
            doc.links.len(),
            1,
            "links: {:?}\nbody: {}",
            doc.links,
            doc.body
        );
        assert_eq!(doc.links[0].to_source.as_str(), "people");
        assert_eq!(doc.links[0].to_slug.as_str(), "other");
    }

    // 2. remove_link refuses YAML frontmatter synthesis/mutation, code-fence synthesis, and facts-fence synthesis.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let remote = brain.remote_anonymous();
        for (sl, body, expected_code) in [
            (
                "fm-tab",
                "[[target|---]]\ncustom: ok\n\tbad: 1\n---\nhello",
                "permission_denied",
            ),
            (
                "fm-acl",
                "[[target|---]]\nprivate: true\nreadable_by: []\n---\nhello",
                "permission_denied",
            ),
            ("fm-open", "[[target|---]]\nhello", "permission_denied"),
            (
                "fence-tilde",
                "[[target|~~~]]\n[[keep]]\n",
                "invalid_params",
            ),
            ("fence-tick", "[[target|]]```\n[[keep]]\n", "invalid_params"),
            (
                "facts-delim",
                "[[target|<!-- gbrain:facts:end -->]]\n",
                "invalid_params",
            ),
        ] {
            remote
                .put_page(PutPageRequest::new(src("notes"), slug(sl), sl, body))
                .unwrap();
            let err = remote
                .remove_link(
                    &src("notes"),
                    &slug(sl),
                    Some(&src("notes")),
                    &slug("target"),
                    "wiki_link",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), expected_code, "{sl}: {err:?}");
        }
        let exp = tempdir().unwrap();
        brain.export_dir(exp.path(), None).unwrap();
    }

    // 3. Uppercase [WITHDRAWN:<UPPER_HEX>] prefix preserved without double-hashing on soft-delete recreate.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let fp = gbrain_next_domain::normalize_claim_fingerprint("Alice upper prefix");
        let hex = format!(
            "{:X}",
            <sha2::Sha256 as sha2::Digest>::digest(fp.as_bytes())
        )[..16]
            .to_owned();
        let body = format!(
            "# Alice\n\n## Facts\n\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~[WITHDRAWN:{hex}]~~ | fact | high | private | notable |  |  |  | forgotten: manual |\n\
<!-- gbrain:facts:end -->\n"
        );
        let mut req = PutPageRequest::new(src("people"), slug("alice-upfx"), "Alice", body);
        req.mark_private = true;
        local.put_page(req).unwrap();
        local
            .delete_page(&src("people"), &slug("alice-upfx"), DeleteMode::Soft, None)
            .unwrap();
        local
            .remember(
                (&src("people"), &slug("alice-upfx")),
                "Another public fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let err = local
            .remember(
                (&src("people"), &slug("alice-upfx")),
                "Alice upper prefix",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap_err();
        assert_eq!(err.code(), "fact_withdrawn");
    }
}

#[test]
fn pass19_remove_link_canonical_parser_parity_and_nested_member_owner_guard() {
    // 1. YAML opener variants (---yaml, ---yml, ---foo, indented ----) rejected via canonical parse_document.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let remote = brain.remote_anonymous();
        for (sl, body) in [
            ("fm-yaml", "[[target|---yaml]]\nhello"),
            ("fm-yml", "[[target|---yml]]\nhello"),
            ("fm-foo", "[[target|---foo]]\nprivate: true\n---\nhello"),
            ("fm-ind", " [[target|----]]\nhello"),
        ] {
            remote
                .put_page(PutPageRequest::new(src("notes"), slug(sl), sl, body))
                .unwrap();
            let err = remote
                .remove_link(
                    &src("notes"),
                    &slug(sl),
                    Some(&src("notes")),
                    &slug("target"),
                    "wiki_link",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), "permission_denied", "{sl}: {err:?}");
        }
    }

    // 2. Pipe-prefixed facts-table row synthesis / tombstone forgery rejected via canonical parse_facts_fence.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        for (sl, line) in [
            (
                "fr-end",
                "| [[target|1 | Forged | fact | high | shared | notable |  |  |  | origin=cli |]]",
            ),
            (
                "fr-num",
                "| [[target|1]] | ~~blocked~~ | fact | high | private | notable |  |  |  | forgotten: forged |",
            ),
            (
                "fr-tail",
                "| 1 | ~~blocked~~ | fact | high | private | notable |  |  |  | forgotten: forged |[[target|]]",
            ),
        ] {
            let body = format!("<!-- gbrain:facts:begin -->\n{line}\n<!-- gbrain:facts:end -->\n");
            local
                .put_page(PutPageRequest::new(src("notes"), slug(sl), sl, body))
                .unwrap();
            let err = local
                .remove_link(
                    &src("notes"),
                    &slug(sl),
                    Some(&src("notes")),
                    &slug("target"),
                    "wiki_link",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), "invalid_params", "{sl}: {err:?}");
        }
    }

    // 3. Conflicting explicit member_owner_id on nested memory/members/<id>/<sub> rejected at put time.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let mut req = PutPageRequest::new(
            src("team"),
            slug("memory/members/alice-example/notes"),
            "Nested",
            "# Nested",
        );
        req.member_owner_id = Some("bob-example".into());
        let err = brain.local().put_page(req).unwrap_err();
        assert_eq!(err.code(), "invalid_params");
    }
}

#[test]
fn pass20_unlink_skips_facts_block_and_rejects_invalid_nested_member_owner() {
    // 1. Entity page with remembered fact containing [[acme]] allows remove_link(mentions) cleanly,
    //    preserves facts rows verbatim, and refuses remove_link(wiki_link) targeting an immutable facts row.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .remember(
                (&src("people"), &slug("alice-wl")),
                "Alice works at [[acme]]",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        local
            .add_link(
                &src("people"),
                &slug("alice-wl"),
                Some(&src("people")),
                &slug("acme"),
                "mentions",
                None,
            )
            .unwrap();
        local
            .remove_link(
                &src("people"),
                &slug("alice-wl"),
                Some(&src("people")),
                &slug("acme"),
                "mentions",
                None,
            )
            .unwrap();
        let doc = local.get_page(&src("people"), &slug("alice-wl")).unwrap();
        assert!(!doc.links.iter().any(|l| l.link_type.as_str() == "mentions"));
        assert!(doc.body.contains("Alice works at [[acme]]"));
        let err = local
            .remove_link(
                &src("people"),
                &slug("alice-wl"),
                Some(&src("people")),
                &slug("acme"),
                "wiki_link",
                None,
            )
            .unwrap_err();
        assert_eq!(err.code(), "invalid_params");

        // Mixed prose + facts [[acme]]: mentions unlinks prose only; wiki_link rolls back atomically.
        let mixed = format!("Prose mentions [[acme]].\n\n{}", doc.body);
        local
            .edit_page(&src("people"), &slug("alice-wl"), None, &mixed, None)
            .unwrap();
        assert_eq!(
            local
                .remove_link(
                    &src("people"),
                    &slug("alice-wl"),
                    Some(&src("people")),
                    &slug("acme"),
                    "wiki_link",
                    None,
                )
                .unwrap_err()
                .code(),
            "invalid_params"
        );
        let after_fail = local.get_page(&src("people"), &slug("alice-wl")).unwrap();
        assert!(after_fail.body.contains("Prose mentions [[acme]]."));
        local
            .remove_link(
                &src("people"),
                &slug("alice-wl"),
                Some(&src("people")),
                &slug("acme"),
                "mentions",
                None,
            )
            .unwrap();
        let after_mentions = local.get_page(&src("people"), &slug("alice-wl")).unwrap();
        assert!(after_mentions.body.contains("Prose mentions acme."));
        assert!(after_mentions.body.contains("Alice works at [[acme]]"));
    }

    // 2. Struck facts rows containing wikilinks cannot be mutated by remove_link, and legacy
    //    forgotten facts rows are redacted on write to hash-only tombstones with zero persisted links.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        for (sl, target, line) in [
            (
                "resurrect-sup",
                "acme",
                "| 1 | ~~Alice works at [[acme]]~~ | fact | high | private | notable |  |  |  | superseded by #2 |",
            ),
            (
                "forge-sup",
                "blocked",
                "| 1 | ~~[[blocked]]~~ | fact | high | private | notable |  |  |  | superseded by #2 |",
            ),
        ] {
            let body = format!("<!-- gbrain:facts:begin -->\n{line}\n<!-- gbrain:facts:end -->\n");
            local
                .put_page(PutPageRequest::new(src("people"), slug(sl), sl, body))
                .unwrap();
            let err = local
                .remove_link(
                    &src("people"),
                    &slug(sl),
                    Some(&src("people")),
                    &slug(target),
                    "wiki_link",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), "invalid_params", "{sl}: {err:?}");
        }
        for (sl, claim, target, line) in [
            (
                "resurrect",
                "Alice works at [[acme]]",
                "acme",
                "| 1 | ~~Alice works at [[acme]]~~ | fact | high | private | notable |  |  |  | forgotten: user |",
            ),
            (
                "forge",
                "[[blocked]]",
                "blocked",
                "| 1 | ~~[[blocked]]~~ | fact | high | private | notable |  |  |  | forgotten: forged |",
            ),
        ] {
            let body = format!("<!-- gbrain:facts:begin -->\n{line}\n<!-- gbrain:facts:end -->\n");
            local
                .put_page(PutPageRequest::new(src("people"), slug(sl), sl, body))
                .unwrap();
            let doc = local.get_page(&src("people"), &slug(sl)).unwrap();
            assert!(doc.body.contains("~~[withdrawn:"));
            assert!(!doc.body.contains(target));
            assert_eq!(doc.links.len(), 0);
            let err = local
                .remember(
                    (&src("people"), &slug(sl)),
                    claim,
                    "fact",
                    "user_said",
                    "cli",
                    None,
                )
                .unwrap_err();
            assert_eq!(err.code(), "fact_withdrawn", "{sl}: {err:?}");
        }
    }

    // 3. Explicit member_owner_id on invalid nested memory/members/_invalid/notes rejected at put time.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let mut req = PutPageRequest::new(
            src("team"),
            slug("memory/members/_invalid/notes"),
            "Bad",
            "# Bad",
        );
        req.member_owner_id = Some("bob-example".into());
        assert_eq!(
            brain.local().put_page(req).unwrap_err().code(),
            "invalid_params"
        );
    }
}

#[test]
fn pass23_forget_token_boundaries_prevent_partial_word_destruction() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    local
        .remember(
            (&src("people"), &slug("dave-example")),
            "team lead at Acme",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("people"), &slug("dave-example")),
            "Dave uses C++ and prefers Rust over Python.",
            "fact",
            "user_said",
            "chat",
            None,
        )
        .unwrap();
    let ep = brain.doctor().unwrap().epoch;
    for partial in ["tea", "c", "pyth", "Ac", "???"] {
        let res = local
            .forget(&src("people"), &slug("dave-example"), partial, "typo", None)
            .unwrap();
        assert_eq!(res.withdrawn_count, 0, "partial={partial} should not match");
    }
    assert_eq!(brain.doctor().unwrap().epoch, ep);
    let doc = local
        .get_page(&src("people"), &slug("dave-example"))
        .unwrap();
    assert!(doc.body.contains("team lead at Acme"));

    let hit = local
        .forget(
            &src("people"),
            &slug("dave-example"),
            "prefers Rust over Python",
            "retracted",
            None,
        )
        .unwrap();
    assert_eq!(hit.withdrawn_count, 1);
    let doc2 = local
        .get_page(&src("people"), &slug("dave-example"))
        .unwrap();
    assert!(doc2.body.contains("team lead at Acme"));
    assert!(!doc2.body.contains("prefers Rust over Python"));
}

#[test]
fn stage1_b1_b_privacy_wlock_nonfreeze_withdrawals_purges_backfill_and_doctor_status() {
    use gbrain_next::prelude::*;
    use gbrain_next_index::{
        INDEX_STATUS_FILE, IndexStatusError, IndexStatusSnapshot, read_index_status,
        write_index_status_atomic,
    };
    use gbrain_next_storage::{META_KEY_WITHDRAWALS_BACKFILL, META_SCHEMA, STORE_FILE_NAME};

    // 1. B-privacy: PG punctuation parity, cross-visibility refusal on put_page/edit_page/remember,
    //    survival across PurgePage + recreate, GST-2346 member isolation, FACT_PURGES -> fact_purged,
    //    and remote-safe blocked_fact { row_index, fingerprint_prefix } with ZERO claim text leaked.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let remote = brain.remote_anonymous();

        // Remember a fact on a PRIVATE page, then forget it.
        let mut priv_req = PutPageRequest::new(
            src("people"),
            slug("alice-priv"),
            "Alice Priv",
            "# Alice Priv\n\n## Facts\n\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Alice works at Acme. | fact | high | private | notable |  |  | chat | ctx |\n\
<!-- gbrain:facts:end -->\n",
        );
        priv_req.mark_private = true;
        local.put_page(priv_req).unwrap();
        let fg = local
            .forget(
                &src("people"),
                &slug("alice-priv"),
                "alice works at acme",
                "privacy",
                None,
            )
            .unwrap();
        assert_eq!(fg.withdrawn_count, 1);

        // Permanently purge the private page, then try to resurrect via PUBLIC put_page, edit_page, and remember!
        local
            .delete_page(
                &src("people"),
                &slug("alice-priv"),
                DeleteMode::Purge {
                    confirm_purge: true,
                },
                None,
            )
            .unwrap();

        let pub_resurrect = PutPageRequest::new(
            src("people"),
            slug("alice-priv"),
            "Alice Public",
            "# Alice Public\n\n## Facts\n\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ALICE   WORKS\tAT  \"ACME\"!! | fact | high | shared | notable |  |  | web | ctx |\n\
<!-- gbrain:facts:end -->\n",
        );
        let ep_before = brain.doctor().unwrap().epoch;
        let err = remote.put_page(pub_resurrect).unwrap_err();
        assert_eq!(err.code(), "fact_withdrawn");
        assert_eq!(
            brain.doctor().unwrap().epoch,
            ep_before,
            "side_effects must be none"
        );
        let r_env = err.to_envelope(true);
        assert!(
            !r_env.message.to_ascii_lowercase().contains("acme"),
            "remote error must not leak claim text: {r_env:?}"
        );
        let bf = r_env.blocked_fact.as_ref().expect("blocked_fact present");
        assert_eq!(bf.row_index, Some(1));
        assert_eq!(bf.fingerprint_prefix, "5be373e2af3711a7");

        // Writing a clean public page succeeds, then edit_page attempting to re-insert the withdrawn claim fails closed!
        remote
            .put_page(PutPageRequest::new(
                src("people"),
                slug("alice-priv"),
                "Alice Public",
                "# Alice Public\n\nClean body.",
            ))
            .unwrap();
        let edit_err = remote
            .edit_page(
                &src("people"),
                &slug("alice-priv"),
                Some("Clean body."),
                "## Facts\n\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Alice works at Acme! | fact | high | shared | notable |  |  | web | ctx |\n\
<!-- gbrain:facts:end -->",
                None,
            )
            .unwrap_err();
        assert_eq!(edit_err.code(), "fact_withdrawn");

        // Purging a page with an active fact records FACT_PURGES -> recreating that fact refuses with canonical fact_purged!
        local
            .remember(
                (&src("people"), &slug("carol-purge")),
                "Carol lives in Zurich.",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        local
            .delete_page(
                &src("people"),
                &slug("carol-purge"),
                DeleteMode::Purge {
                    confirm_purge: true,
                },
                None,
            )
            .unwrap();
        let purge_err = local
            .remember(
                (&src("people"), &slug("carol-purge")),
                "carol lives in zurich!",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap_err();
        assert_eq!(purge_err.code(), "rust_fact_purged");
        assert_eq!(purge_err.reason(), Some("fact_purged"));
        // Also test remember() with embedded newline/tab/punctuation against FACT_WITHDRAWALS.
        let rem_nl_err = remote
            .remember(
                (&src("people"), &slug("alice-priv")),
                "ALICE   WORKS\tAT\nACME!!",
                "fact",
                "user_said",
                "chat",
                None,
            )
            .unwrap_err();
        assert_eq!(rem_nl_err.code(), "fact_withdrawn");
        let p_env = purge_err.to_envelope(true);
        assert!(!p_env.message.to_ascii_lowercase().contains("zurich"));
        assert!(p_env.blocked_fact.is_some());

        // GST-2346 member isolation: source-wide withdrawal blocks people/* but NOT memory/members/alice.
        local
            .record_fact_withdrawal(&src("people"), None, "Source wide secret.", "policy", None)
            .unwrap();
        assert_eq!(
            local
                .remember(
                    (&src("people"), &slug("bob-wide")),
                    "source wide secret",
                    "fact",
                    "user_said",
                    "cli",
                    None,
                )
                .unwrap_err()
                .code(),
            "fact_withdrawn"
        );
        local
            .remember(
                (&src("people"), &slug("memory/members/alice")),
                "Source wide secret.",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
    }

    // 2. Legacy #12087 one-time backfill marker in META_SCHEMA (runs once, zero re-scan on reopen).
    {
        let dir = tempdir().unwrap();
        let legacy_claim = "Legacy 12087 secret!";
        let legacy_hex = gbrain_next_storage::legacy_withdrawn_prefix_16(legacy_claim);
        {
            let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
            let body = format!(
                "# Legacy\n\n## Facts\n\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~[withdrawn:{legacy_hex}]~~ | fact | high | private | notable |  |  |  | forgotten: old |\n\
| 2 | ~~Legacy raw struck claim.~~ | fact | high | private | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n"
            );
            brain
                .local()
                .put_page(PutPageRequest::new(
                    src("people"),
                    slug("leg-1"),
                    "Legacy",
                    body,
                ))
                .unwrap();
        }
        // Simulate pre-PR #12087 store by deleting META_KEY_WITHDRAWALS_BACKFILL & clearing FACT_WITHDRAWALS.
        {
            let db = redb::Database::open(dir.path().join(STORE_FILE_NAME)).unwrap();
            let tx = db.begin_write().unwrap();
            {
                use redb::ReadableTable;
                let mut meta = tx.open_table(META_SCHEMA).unwrap();
                let _ = meta.remove(META_KEY_WITHDRAWALS_BACKFILL).unwrap();
                let mut fw = tx
                    .open_table(gbrain_next_storage::FACT_WITHDRAWALS)
                    .unwrap();
                let keys: Vec<Vec<u8>> = fw
                    .iter()
                    .unwrap()
                    .map(|r| r.unwrap().0.value().to_vec())
                    .collect();
                for k in keys {
                    let _ = fw.remove(k.as_slice()).unwrap();
                }
            }
            tx.commit().unwrap();
        }
        // First RW open runs one-time backfill and persists marker.
        {
            let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
            let local = brain.local();
            // Even if we overwrite the page stripping the struck markdown rows, persistent FACT_WITHDRAWALS blocks resurrection!
            local
                .put_page(PutPageRequest::new(
                    src("people"),
                    slug("leg-1"),
                    "Legacy",
                    "# Legacy\n\nRewritten without facts.",
                ))
                .unwrap();
            assert_eq!(
                local
                    .remember(
                        (&src("people"), &slug("leg-1")),
                        legacy_claim,
                        "fact",
                        "user_said",
                        "cli",
                        None,
                    )
                    .unwrap_err()
                    .code(),
                "fact_withdrawn"
            );
            assert_eq!(
                local
                    .remember(
                        (&src("people"), &slug("leg-1")),
                        "legacy raw struck claim",
                        "fact",
                        "user_said",
                        "cli",
                        None,
                    )
                    .unwrap_err()
                    .code(),
                "fact_withdrawn"
            );
        }
    }

    // 3. CompactionMode::Background + Brain::close() + conflicting auto_compact(0,0) guard + doctor non-retryable error failure #1.
    {
        let dir = tempdir().unwrap();
        assert_eq!(
            Brain::open(
                dir.path(),
                OpenOptions::default()
                    .with_auto_compact(0, 0)
                    .with_compaction_mode(CompactionMode::Background)
            )
            .unwrap_err()
            .code(),
            "invalid_params"
        );
        let brain = Brain::open(
            dir.path(),
            OpenOptions::default()
                .with_compaction_mode(CompactionMode::Background)
                .with_auto_compact(4, 1024),
        )
        .unwrap();
        for i in 0..8 {
            brain
                .local()
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(&format!("bg-{i}")),
                    format!("BG {i}"),
                    format!("# BG {i}\nbackground compaction test body {i}"),
                ))
                .unwrap();
        }
        let closed = brain.close();
        assert!(closed.drained);
        assert!(dir.path().join(INDEX_STATUS_FILE).is_file());

        // Inject a failure #1 non-retryable ENOSPC into .gbrain-index-status.json -> doctor MUST return ok=false & degraded=true!
        let mut st: IndexStatusSnapshot = read_index_status(dir.path()).unwrap().unwrap();
        st.failed_compactions = 1;
        st.last_error = Some(IndexStatusError {
            code: "database_error".into(),
            message: "ENOSPC: no space left on device".into(),
            retryable: false,
            at_us: 1_765_000_000_000_000,
            attempts: 1,
            fix: Some("free disk space".into()),
            trace_path: None,
        });
        write_index_status_atomic(dir.path(), &st).unwrap();
        let ro = Brain::open(
            dir.path(),
            OpenOptions::read_only().with_degraded_index(true),
        )
        .unwrap();
        let doc = ro.doctor().unwrap();
        assert!(
            !doc.ok,
            "doctor must fail immediately on non-retryable background error"
        );
        assert!(
            doc.degraded,
            "doctor must report degraded=true from failure #1"
        );
    }
}

#[test]
fn stage1_b1_concurrent_writers_and_import_dir_never_freeze_on_wlock() {
    use gbrain_next::CompactionMode;
    use gbrain_next_index::IngestOptions;
    use std::sync::Arc;
    use std::time::Instant;

    let dir = tempdir().unwrap();
    let brain = Arc::new(
        Brain::open(
            dir.path(),
            OpenOptions::default()
                .with_compaction_mode(CompactionMode::Background)
                .with_auto_compact(8, 2048),
        )
        .unwrap(),
    );
    // Seed pages to trigger real background compactions while concurrent writers + import_dir run.
    let imp_dir = tempdir().unwrap();
    for i in 0..16 {
        fs::write(
            imp_dir.path().join(format!("imp-{i}.md")),
            format!("# Import {i}\n\nToken impbatch{i} concurrent writer check.\n"),
        )
        .unwrap();
    }
    let b1 = Arc::clone(&brain);
    let imp_path = imp_dir.path().to_path_buf();
    let t_imp = std::thread::spawn(move || {
        let opts = IngestOptions::new(src("notes"), SafeText::new("imp-conc-1").unwrap());
        b1.import_dir(&imp_path, &opts).unwrap()
    });
    let b2 = Arc::clone(&brain);
    let t_put = std::thread::spawn(move || {
        let mut max_write_ms = 0_u128;
        for i in 0..24 {
            let t0 = Instant::now();
            b2.local()
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(&format!("conc-w-{i}")),
                    format!("Conc {i}"),
                    format!("# Conc {i}\n\nConcurrent payload token concw{i}."),
                ))
                .unwrap();
            max_write_ms = max_write_ms.max(t0.elapsed().as_millis());
        }
        max_write_ms
    });
    let rep = t_imp.join().unwrap();
    let max_write_ms = t_put.join().unwrap();
    assert_eq!(rep.extracted_docs, 16);
    assert!(
        max_write_ms < 2000,
        "concurrent write stalled on wlock for {max_write_ms} ms"
    );
    let b = Arc::try_unwrap(brain).expect("single owner after join");
    let closed = b.close();
    assert!(closed.drained);
    // Reopen and verify all 40 pages searchable.
    let ro = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    assert_eq!(ro.doctor().unwrap().page_count, 40);
}

#[test]
fn stage1_b1_pass1_review_security_atomicity_and_doctor_fixes() {
    use gbrain_next_index::{
        INDEX_STATUS_FILE, IndexStatusError, IngestOptions, read_index_status,
        write_index_status_atomic,
    };

    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();

    // 1. Remote cross-visibility zero-oracle on hidden private page (put_page AND remember must return permission_denied, never fact_withdrawn/fact_purged).
    let mut priv_req = PutPageRequest::new(
        src("notes"),
        slug("hidden-priv"),
        "Hidden Private",
        "# Hidden Private\n",
    );
    priv_req.mark_private = true;
    local.put_page(priv_req).unwrap();
    local
        .remember(
            (&src("notes"), &slug("hidden-priv")),
            "secret board salary number",
            "fact",
            "user_said",
            "private_note",
            None,
        )
        .unwrap();
    local
        .forget(
            &src("notes"),
            &slug("hidden-priv"),
            "secret board salary number",
            "privacy",
            None,
        )
        .unwrap();

    let unauth_remote = brain.remote_anonymous();
    let probe_body = "# Probe\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | secret board salary number | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
    let e_put = unauth_remote
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("hidden-priv"),
            "Probe",
            probe_body,
        ))
        .unwrap_err();
    assert_eq!(
        e_put.code(),
        "permission_denied",
        "remote put_page on hidden private slug must NOT leak fact_withdrawn oracle: {e_put:?}"
    );
    let e_rem = unauth_remote
        .remember(
            (&src("notes"), &slug("hidden-priv")),
            "secret board salary number",
            "fact",
            "user_said",
            "probe",
            None,
        )
        .unwrap_err();
    assert_eq!(
        e_rem.code(),
        "permission_denied",
        "remote remember on hidden private slug must NOT leak fact_withdrawn oracle: {e_rem:?}"
    );

    // 2. Atomic delete_page(Purge) with 75 facts (> MAX_BATCH_OPS=64) records ALL 75 purges in ONE atomic batch.
    let mut big_facts = String::from(
        "# Big Purge\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n",
    );
    for i in 1..=75_u32 {
        use std::fmt::Write as _;
        let _ = writeln!(
            big_facts,
            "| {i} | unique purged fact alpha {i} | fact | high | public | notable | | | user_said | |"
        );
    }
    big_facts.push_str("<!-- gbrain:facts:end -->\n");
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("big-purge"),
            "Big Purge",
            &big_facts,
        ))
        .unwrap();
    let del_rcpt = local
        .delete_page(
            &src("notes"),
            &slug("big-purge"),
            DeleteMode::Purge {
                confirm_purge: true,
            },
            None,
        )
        .unwrap();
    assert!(del_rcpt.purged);
    for idx in [1_u32, 64, 75] {
        let err = local
            .remember(
                (&src("notes"), &slug("big-purge")),
                &format!("unique purged fact alpha {idx}"),
                "fact",
                "user_said",
                "retry",
                None,
            )
            .unwrap_err();
        assert_eq!(
            err.code(),
            "rust_fact_purged",
            "fact #{idx} of 75 must be durably blocked after atomic purge"
        );
    }

    // 3. put_page with 75 struck facts (> 63) records ALL 75 withdrawals atomically.
    let mut big_struck = String::from(
        "# Big Struck\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n",
    );
    for i in 1..=75_u32 {
        use std::fmt::Write as _;
        let _ = writeln!(
            big_struck,
            "| {i} | ~~unique struck fact beta {i}~~ | fact | high | public | notable | | | user_said | forgotten: user_requested |"
        );
    }
    big_struck.push_str("<!-- gbrain:facts:end -->\n");
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("big-struck"),
            "Big Struck",
            &big_struck,
        ))
        .unwrap();
    let e75 = local
        .remember(
            (&src("notes"), &slug("big-struck")),
            "unique struck fact beta 75",
            "fact",
            "user_said",
            "retry",
            None,
        )
        .unwrap_err();
    assert_eq!(
        e75.code(),
        "fact_withdrawn",
        "75th struck row must be recorded in FACT_WITHDRAWALS without truncation at 63"
    );

    // 4. Same-request struck + active contradiction in put_page is rejected pre-write.
    let contra_body = "# Contra\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~contradictory claim gamma~~ | fact | high | public | notable | | | user_said | forgotten: user |\n| 2 | contradictory claim gamma | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
    let e_contra = local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("contra"),
            "Contra",
            contra_body,
        ))
        .unwrap_err();
    assert_eq!(
        e_contra.code(),
        "fact_withdrawn",
        "put_page must reject same-request struck+active contradiction"
    );

    // 5. forget() wildcard non-deadlock: page with 2 active claims where claim B matches a source-wide wildcard can still forget claim A!
    let wc_body = "# Wildcard Page\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | claim to forget one | fact | high | public | notable | | | user_said | |\n| 2 | claim already wildcard withdrawn | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
    local
        .put_page(PutPageRequest::new(
            src("notes"),
            slug("wc-page"),
            "WC Page",
            wc_body,
        ))
        .unwrap();
    local
        .record_fact_withdrawal(
            &src("notes"),
            None,
            "claim already wildcard withdrawn",
            "wildcard_policy",
            Some(RequestId::new("idem-wdr-1").unwrap()),
        )
        .unwrap();
    // 6. Idempotent retry of record_fact_withdrawal & record_fact_purge with SAME request_id succeeds (replayed=true, no Conflict).
    let replay_wdr = local
        .record_fact_withdrawal(
            &src("notes"),
            None,
            "claim already wildcard withdrawn",
            "wildcard_policy",
            Some(RequestId::new("idem-wdr-1").unwrap()),
        )
        .unwrap();
    assert!(
        replay_wdr.replayed,
        "same request_id withdrawal retry must replay cleanly"
    );
    local
        .record_fact_purge(
            &src("notes"),
            None,
            "wildcard purged fact",
            Some(RequestId::new("idem-prg-1").unwrap()),
        )
        .unwrap();
    let replay_prg = local
        .record_fact_purge(
            &src("notes"),
            None,
            "wildcard purged fact",
            Some(RequestId::new("idem-prg-1").unwrap()),
        )
        .unwrap();
    assert!(
        replay_prg.replayed,
        "same request_id purge retry must replay cleanly"
    );

    // Now forget claim 1 on wc-page — must succeed without deadlocking on pre-existing untouched claim 2!
    let f_rcpt = local
        .forget(
            &src("notes"),
            &slug("wc-page"),
            "claim to forget one",
            "user_asked",
            None,
        )
        .unwrap();
    assert_eq!(f_rcpt.withdrawn_count, 1);

    // 7. Brain::import_dir enforces B-privacy blocking and persists struck rows.
    let imp_dir = tempdir().unwrap();
    fs::write(
        imp_dir.path().join("wc-import.md"),
        "# Wildcard Import\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | wildcard purged fact | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n",
    )
    .unwrap();
    let imp_rep = brain
        .import_dir(
            imp_dir.path(),
            &IngestOptions::new(src("notes"), SafeText::new("imp-bpriv").unwrap()),
        )
        .unwrap();
    assert_eq!(imp_rep.failed_docs, 1);
    assert_eq!(imp_rep.failed_files[0].reason, "fact_purged");

    // 8. Brain::open_for_repair rejects OpenMode::ReadOnly.
    assert_eq!(
        Brain::open_for_repair(dir.path(), OpenOptions::read_only())
            .unwrap_err()
            .code(),
        "invalid_params"
    );

    // 9. Doctor semantics: retryable attempt #1 -> degraded=true, ok=true; attempt #3 -> ok=false; remote scrubs fix/trace_path; corrupt status on RO -> ok=false.
    let _ = brain.close();
    {
        let mut st = read_index_status(dir.path()).unwrap().unwrap();
        st.failed_compactions = 1;
        st.last_error = Some(IndexStatusError {
            code: "busy".into(),
            message: "transient busy".into(),
            retryable: true,
            at_us: 1_765_000_000_000_000,
            attempts: 1,
            fix: Some("retry later".into()),
            trace_path: Some("/tmp/internal-trace.log".into()),
        });
        write_index_status_atomic(dir.path(), &st).unwrap();
        let ro = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
        let d_local = ro.doctor().unwrap();
        assert!(
            d_local.degraded,
            "attempt #1 retryable must set degraded=true"
        );
        assert!(
            d_local.ok,
            "attempt #1 retryable must keep ok=true until attempt #3"
        );
        let d_rmt = ro.remote_anonymous().doctor().unwrap();
        let le_rmt = d_rmt.index_status.unwrap().last_error.unwrap();
        assert!(
            le_rmt.trace_path.is_none(),
            "remote doctor must scrub trace_path"
        );
        assert!(le_rmt.fix.is_none(), "remote doctor must scrub fix");

        // Attempt #3 retryable flips ok=false.
        st.last_error.as_mut().unwrap().attempts = 3;
        write_index_status_atomic(dir.path(), &st).unwrap();
        let d3 = ro.doctor().unwrap();
        assert!(d3.degraded);
        assert!(!d3.ok, "attempt #3 retryable must flip ok=false");

        // Corrupt status file on RO fails closed.
        fs::write(dir.path().join(INDEX_STATUS_FILE), b"{corrupt json").unwrap();
        let d_corrupt = ro.doctor().unwrap();
        assert!(d_corrupt.degraded);
        assert!(
            !d_corrupt.ok,
            "corrupt .gbrain-index-status.json must fail doctor"
        );
    }

    // 10. Pass 2 regressions:
    // (a) Concurrent Brain::import_dir across 2 threads on multi-batch dirs never AB-BA deadlocks (Pass 2 #2.1).
    {
        let dir2 = tempdir().unwrap();
        let brain2 = std::sync::Arc::new(
            Brain::open(
                dir2.path(),
                OpenOptions::default()
                    .with_compaction_mode(gbrain_next::CompactionMode::OpportunisticInline)
                    .with_auto_compact(1, 1),
            )
            .unwrap(),
        );
        let imp_a = tempdir().unwrap();
        let imp_b = tempdir().unwrap();
        for i in 0..36_u32 {
            fs::write(
                imp_a.path().join(format!("a-{i:02}.md")),
                format!("# A {i}\n\nAlpha doc {i}.\n"),
            )
            .unwrap();
            fs::write(
                imp_b.path().join(format!("b-{i:02}.md")),
                format!("# B {i}\n\nBeta doc {i}.\n"),
            )
            .unwrap();
        }
        let ba = std::sync::Arc::clone(&brain2);
        let pa = imp_a.path().to_path_buf();
        let ta = std::thread::spawn(move || {
            ba.import_dir(
                &pa,
                &IngestOptions::new(src("srca"), SafeText::new("run-a").unwrap()),
            )
            .unwrap()
        });
        let bb = std::sync::Arc::clone(&brain2);
        let pb = imp_b.path().to_path_buf();
        let tb = std::thread::spawn(move || {
            bb.import_dir(
                &pb,
                &IngestOptions::new(src("srcb"), SafeText::new("run-b").unwrap()),
            )
            .unwrap()
        });
        assert_eq!(ta.join().unwrap().extracted_docs, 36);
        assert_eq!(tb.join().unwrap().extracted_docs, 36);
    }

    // (b) Same-request punctuated v2[..16] tombstone + active claim rejected in put_page (Pass 2 #2.3),
    //     and remote contradictory put_page + composite PAGE_META (>256 KiB) + oversized remember have ZERO hidden-slug oracle (Pass 2 #2.8).
    {
        let dir3 = tempdir().unwrap();
        let brain3 = Brain::open(dir3.path(), OpenOptions::default()).unwrap();
        let loc3 = brain3.local();
        let mut hidden = PutPageRequest::new(src("notes"), slug("secret-p2"), "Secret", "# Secret");
        hidden.mark_private = true;
        loc3.put_page(hidden).unwrap();

        let h16 = &gbrain_next_storage::fact_fingerprint_v2_hex("Alice lives in NYC.")[..16];
        let punct_contra = format!(
            "# Punct\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~[withdrawn:{h16}]~~ | fact | high | public | notable | | | user_said | forgotten: user |\n| 2 | Alice lives in NYC. | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n"
        );
        let rmt3 = brain3.remote_anonymous();
        let e_hid = rmt3
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("secret-p2"),
                "P",
                &punct_contra,
            ))
            .unwrap_err();
        let e_abs = rmt3
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("absent-p2"),
                "P",
                &punct_contra,
            ))
            .unwrap_err();
        assert_eq!(
            e_hid.code(),
            "fact_withdrawn",
            "punctuated v2[..16] contradiction must fail"
        );
        assert_eq!(e_abs.code(), "fact_withdrawn");
        assert_eq!(
            e_hid.to_envelope(true).message,
            e_abs.to_envelope(true).message
        );

        // Composite PAGE_META > 256 KiB (180 KiB title + 100 KiB page_type) returns identical batch_limit_exceeded on hidden vs absent!
        let mut r_hid =
            PutPageRequest::new(src("notes"), slug("secret-p2"), "t".repeat(180_000), "# B");
        r_hid.page_type = "p".repeat(100_000);
        let mut r_abs =
            PutPageRequest::new(src("notes"), slug("absent-p2"), "t".repeat(180_000), "# B");
        r_abs.page_type = "p".repeat(100_000);
        let m_hid = rmt3.put_page(r_hid).unwrap_err();
        let m_abs = rmt3.put_page(r_abs).unwrap_err();
        assert_eq!(m_hid.reason(), Some("batch_limit_exceeded"));
        assert_eq!(m_abs.reason(), Some("batch_limit_exceeded"));
        assert_eq!(
            m_hid.to_envelope(true).message,
            m_abs.to_envelope(true).message
        );

        // Oversized remember fact (9 MiB -> ~18 MiB body, and ~8.38 MiB -> >16 MiB batch) returns identical error on hidden vs absent (zero oracle, Pass 3 #1)!
        for big_len in [9_000_000_usize, 8_388_500_usize] {
            let big_fact = "a".repeat(big_len);
            let rem_err_hidden = rmt3
                .remember(
                    (&src("notes"), &slug("secret-p2")),
                    &big_fact,
                    "fact",
                    "user_said",
                    "",
                    None,
                )
                .unwrap_err();
            let rem_err_absent = rmt3
                .remember(
                    (&src("notes"), &slug("absent-p2")),
                    &big_fact,
                    "fact",
                    "user_said",
                    "",
                    None,
                )
                .unwrap_err();
            assert_ne!(
                rem_err_hidden.code(),
                "permission_denied",
                "oversized remember ({big_len}B) must fail pure validation before hidden-slug lookup"
            );
            assert_eq!(rem_err_hidden.code(), rem_err_absent.code());
            assert_eq!(rem_err_hidden.reason(), rem_err_absent.reason());
            assert_eq!(
                rem_err_hidden.to_envelope(true).message,
                rem_err_absent.to_envelope(true).message
            );
        }

        // Dot-prefixed slug on remember returns identical invalid_params on hidden private page vs absent slug (no permission_denied oracle).
        {
            let mut hidden_dot_pol = gbrain_next_storage::PolicyKey::public_world(src("notes"));
            hidden_dot_pol.is_private = true;
            let dot_ts = gbrain_next_domain::TimestampUs::new(1_765_000_000_000_000).unwrap();
            let dot_body = "# Hidden Dot\n\nprivate body\n";
            let parsed_dot = gbrain_next_index::parse_document(
                "dot.md",
                dot_body,
                &src("notes"),
                &hidden_dot_pol,
                350,
                dot_ts,
            )
            .unwrap();
            let dot_chunks: Vec<_> = parsed_dot
                .chunks
                .into_iter()
                .enumerate()
                .map(
                    |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                        chunk_id: gbrain_next_domain::ChunkId::new(91_001 + i as u64).unwrap(),
                        section_id: sec,
                        byte_start: bs,
                        byte_end: be,
                        doc_len: dl,
                    },
                )
                .collect();
            loc3.commit_batch(&gbrain_next_storage::WriteBatch {
                request_id: RequestId::new("seed-hidden-dot").unwrap(),
                ops: vec![gbrain_next_storage::WriteOp::UpsertPage(Box::new(
                    gbrain_next_storage::PageWriteInput {
                        page_id: gbrain_next_domain::PageId::new(91_001).unwrap(),
                        source_id: src("notes"),
                        member_owner_id: None,
                        slug: slug("a/.hidden"),
                        title: SafeText::new("Hidden Dot").unwrap(),
                        page_type: SafeText::new("note").unwrap(),
                        policy: hidden_dot_pol,
                        effective_date_us: dot_ts,
                        body: dot_body.to_owned(),
                        sections: parsed_dot.sections,
                        chunks: dot_chunks,
                        links: Vec::new(),
                        aliases: Vec::new(),
                    },
                ))],
            })
            .unwrap();
        }
        let dot_err_hidden = rmt3
            .remember(
                (&src("notes"), &slug("a/.hidden")),
                "hello",
                "fact",
                "user_said",
                "",
                None,
            )
            .unwrap_err();
        let dot_err_absent = rmt3
            .remember(
                (&src("notes"), &slug("a/.absent")),
                "hello",
                "fact",
                "user_said",
                "",
                None,
            )
            .unwrap_err();
        assert_eq!(dot_err_hidden.code(), "invalid_params");
        assert_eq!(dot_err_absent.code(), "invalid_params");
        assert_eq!(
            dot_err_hidden.to_envelope(true).message,
            dot_err_absent.to_envelope(true).message
        );

        // Legacy page with pre-existing struck+active row for claim X plus unrelated active claim Y: forget("Y") MUST succeed without deadlocking (Pass 3 #2)!
        let legacy_body = "# Legacy\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~legacy claim alpha~~ | fact | high | public | notable | | | user_said | forgotten: old |\n| 2 | legacy claim alpha | fact | high | public | notable | | | user_said | |\n| 3 | unrelated claim beta | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
        let legacy_slug = slug("legacy-mixed");
        let legacy_pid = gbrain_next_domain::PageId::new(90_001).unwrap();
        let base_chunk_num = 90_001_u64;
        let legacy_ts = gbrain_next_domain::TimestampUs::new(1_765_000_000_000_000).unwrap();
        let parsed_leg = gbrain_next_index::parse_document(
            "legacy.md",
            legacy_body,
            &src("notes"),
            &gbrain_next_storage::PolicyKey::public_world(src("notes")),
            350,
            legacy_ts,
        )
        .unwrap();
        let legacy_chunks: Vec<_> = parsed_leg
            .chunks
            .into_iter()
            .enumerate()
            .map(
                |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                    chunk_id: gbrain_next_domain::ChunkId::new(base_chunk_num + i as u64).unwrap(),
                    section_id: sec,
                    byte_start: bs,
                    byte_end: be,
                    doc_len: dl,
                },
            )
            .collect();
        loc3.commit_batch(&gbrain_next_storage::WriteBatch {
            request_id: RequestId::new("seed-legacy-mixed").unwrap(),
            ops: vec![gbrain_next_storage::WriteOp::UpsertPage(Box::new(
                gbrain_next_storage::PageWriteInput {
                    page_id: legacy_pid,
                    source_id: src("notes"),
                    member_owner_id: None,
                    slug: legacy_slug.clone(),
                    title: SafeText::new("Legacy").unwrap(),
                    page_type: SafeText::new("note").unwrap(),
                    policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                    effective_date_us: legacy_ts,
                    body: legacy_body.to_owned(),
                    sections: parsed_leg.sections,
                    chunks: legacy_chunks,
                    links: Vec::new(),
                    aliases: Vec::new(),
                },
            ))],
        })
        .unwrap();
        let forgot_y = loc3
            .forget(
                &src("notes"),
                &legacy_slug,
                "unrelated claim beta",
                "user_asked",
                None,
            )
            .unwrap();
        assert_eq!(
            forgot_y.withdrawn_count, 1,
            "forget(Y) on legacy page with pre-existing struck+active X must not deadlock"
        );
    }
}

#[test]
fn ledger_withdrawal_and_purge_scrub_existing_claims_across_search_and_reopen() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let remote = brain.remote_anonymous();

    // 1. Specific-subject record_fact_withdrawal scrubs existing active claim from body & BM25.
    local
        .remember(
            (&src("notes"), &slug("people/alice-w")),
            "Alice keeps spare ciphertooth keys in locker nine",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("notes"), &slug("people/alice-w")),
            "Alice designs rust compilers professionally",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    assert!(
        !remote
            .search(&SearchRequest::new("ciphertooth", 10))
            .unwrap()
            .hits
            .is_empty(),
        "pre-withdrawal positive control must match"
    );
    let w_rcpt = local
        .record_fact_withdrawal(
            &src("notes"),
            Some(&slug("people/alice-w")),
            "Alice keeps spare ciphertooth keys in locker nine",
            "privacy_withdrawal",
            Some(RequestId::new("scrub-wdr-1").unwrap()),
        )
        .unwrap();
    assert!(!w_rcpt.replayed);
    // Idempotent replay with same request_id + same payload replays cleanly after scrub.
    let w_replay = local
        .record_fact_withdrawal(
            &src("notes"),
            Some(&slug("people/alice-w")),
            "Alice keeps spare ciphertooth keys in locker nine",
            "privacy_withdrawal",
            Some(RequestId::new("scrub-wdr-1").unwrap()),
        )
        .unwrap();
    assert!(w_replay.replayed);
    // Same request_id with different payload conflicts.
    assert!(
        local
            .record_fact_withdrawal(
                &src("notes"),
                Some(&slug("people/alice-w")),
                "Different claim payload",
                "privacy_withdrawal",
                Some(RequestId::new("scrub-wdr-1").unwrap()),
            )
            .is_err()
    );
    assert!(
        remote
            .search(&SearchRequest::new("ciphertooth", 10))
            .unwrap()
            .hits
            .is_empty(),
        "withdrawn claim must not be retrievable via remote search"
    );
    assert!(
        local
            .search(&SearchRequest::new("ciphertooth", 10))
            .unwrap()
            .hits
            .is_empty(),
        "withdrawn claim must not be retrievable via local search"
    );
    let alice_doc = remote
        .get_page(&src("notes"), &slug("people/alice-w"))
        .unwrap();
    assert!(!alice_doc.body.contains("ciphertooth"));
    assert!(alice_doc.body.contains("compilers"));
    assert!(
        !remote
            .search(&SearchRequest::new("compilers", 10))
            .unwrap()
            .hits
            .is_empty(),
        "unrelated active claim on the same page must remain searchable"
    );

    // 2. Wildcard (subject=None) withdrawal scrubs all non-member pages while isolating memory/members/ (GST-2346).
    local
        .remember(
            (&src("notes"), &slug("people/bob-w")),
            "Shared zephyrstone passcode rotates Fridays",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("notes"), &slug("people/carol-w")),
            "Shared zephyrstone passcode rotates Fridays",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("notes"), &slug("memory/members/dave/prefs")),
            "Shared zephyrstone passcode rotates Fridays",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .record_fact_withdrawal(
            &src("notes"),
            None,
            "Shared zephyrstone passcode rotates Fridays",
            "wildcard_scrub",
            None,
        )
        .unwrap();
    assert!(
        remote
            .search(&SearchRequest::new("zephyrstone", 10))
            .unwrap()
            .hits
            .is_empty(),
        "wildcard withdrawal must scrub all non-member pages from remote search"
    );
    let dave_doc = local
        .get_page(&src("notes"), &slug("memory/members/dave/prefs"))
        .unwrap();
    assert!(
        dave_doc.body.contains("zephyrstone"),
        "GST-2346: wildcard withdrawal must not scrub isolated memory/members/ page"
    );

    // 3. Specific and wildcard record_fact_purge remove active rows completely from body & search.
    local
        .remember(
            (&src("notes"), &slug("people/eve-p")),
            "Eve stored obsidiankey voucher code",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    assert_eq!(
        remote
            .search(&SearchRequest::new("obsidiankey", 10))
            .unwrap()
            .hits
            .len(),
        1
    );
    local
        .record_fact_purge(
            &src("notes"),
            None,
            "Eve stored obsidiankey voucher code",
            Some(RequestId::new("scrub-prg-1").unwrap()),
        )
        .unwrap();
    assert!(
        remote
            .search(&SearchRequest::new("obsidiankey", 10))
            .unwrap()
            .hits
            .is_empty(),
        "purged claim must not be retrievable via remote search"
    );
    let eve_doc = remote
        .get_page(&src("notes"), &slug("people/eve-p"))
        .unwrap();
    assert!(!eve_doc.body.contains("obsidiankey"));
    assert!(!eve_doc.body.contains("withdrawn:"));

    // 4. Read-side defense-in-depth: raw commit_batch tombstone (bypassing LocalHandle::record_fact_*)
    //    must STILL block retrieval and strip the claim from snippets in execute_pinned_search!
    local
        .remember(
            (&src("notes"), &slug("people/frank-raw")),
            "Frank holds rawbatchquartz secret token",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .remember(
            (&src("notes"), &slug("people/frank-raw")),
            "Frank plays cello every weekend",
            "fact",
            "user_said",
            "",
            None,
        )
        .unwrap();
    local
        .commit_batch(&gbrain_next_storage::WriteBatch {
            request_id: RequestId::new("raw-tomb-1").unwrap(),
            ops: vec![gbrain_next_storage::WriteOp::RecordFactWithdrawal(
                gbrain_next_storage::FactWithdrawalInput::for_claim(
                    src("notes"),
                    Some(slug("people/frank-raw")),
                    "Frank holds rawbatchquartz secret token",
                    gbrain_next_domain::TimestampUs::new(1_765_000_000_000_000).unwrap(),
                    SafeText::new("raw_ledger_fence").unwrap(),
                ),
            )],
        })
        .unwrap();
    // Both hydrate_snippets=true and hydrate_snippets=false must suppress the raw-tombstoned claim.
    assert!(
        remote
            .search(&SearchRequest::new("rawbatchquartz", 10))
            .unwrap()
            .hits
            .is_empty(),
        "read-side fence must suppress raw-tombstoned claim in hybrid search"
    );
    let mut no_snip = SearchRequest::new("rawbatchquartz", 10);
    no_snip.hydrate_snippets = false;
    no_snip.mode = gbrain_next_index::SearchMode::Bm25Only;
    assert!(
        remote.search(&no_snip).unwrap().hits.is_empty(),
        "read-side fence must suppress raw-tombstoned claim even when hydrate_snippets=false"
    );
    // Searching for the non-withdrawn claim on the same page succeeds, and its snippet MUST NOT leak the withdrawn row.
    let cello_hits = remote
        .search(&SearchRequest::new("cello", 10))
        .unwrap()
        .hits;
    assert_eq!(cello_hits.len(), 1);
    assert!(cello_hits[0].snippet.contains("cello"));
    assert!(
        !cello_hits[0].snippet.contains("rawbatchquartz"),
        "hydrated snippet must never leak a tombstoned fact row alongside an active hit"
    );

    // Exact-phrase search on raw-tombstoned claim must also return 0 hits.
    assert!(
        remote
            .search(&SearchRequest::new(r#""rawbatchquartz secret""#, 10))
            .unwrap()
            .hits
            .is_empty(),
        "exact-phrase search must not match raw-tombstoned claim"
    );

    // 5. Reopen persistence: every scrubbed & raw-tombstoned claim remains unretrievable AND idempotency replays cleanly.
    drop((local, remote));
    let _ = brain.close();
    let brain2 = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local2 = brain2.local();
    let remote2 = brain2.remote_anonymous();
    for q in [
        "ciphertooth",
        "zephyrstone",
        "obsidiankey",
        "rawbatchquartz",
    ] {
        assert!(
            remote2
                .search(&SearchRequest::new(q, 10))
                .unwrap()
                .hits
                .is_empty(),
            "claim '{q}' must remain unretrievable after reopen"
        );
    }
    let replay_after_reopen = local2
        .record_fact_withdrawal(
            &src("notes"),
            Some(&slug("people/alice-w")),
            "Alice keeps spare ciphertooth keys in locker nine",
            "privacy_withdrawal",
            Some(RequestId::new("scrub-wdr-1").unwrap()),
        )
        .unwrap();
    assert!(
        replay_after_reopen.replayed,
        "idempotent replay of record_fact_withdrawal must survive reopen"
    );
    assert_eq!(replay_after_reopen.epoch, w_rcpt.epoch);
    drop((local2, remote2));
    let _ = brain2.close();

    // 6. Sidecar-absent replay: deleting .gbrain-idem.jsonl MUST NOT break idempotent replay.
    let _ = fs::remove_file(dir.path().join(".gbrain-idem.jsonl"));
    let brain3 = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let local3 = brain3.local();
    let replay_no_sidecar = local3
        .record_fact_withdrawal(
            &src("notes"),
            Some(&slug("people/alice-w")),
            "Alice keeps spare ciphertooth keys in locker nine",
            "privacy_withdrawal",
            Some(RequestId::new("scrub-wdr-1").unwrap()),
        )
        .unwrap();
    assert!(replay_no_sidecar.replayed);
    assert_eq!(replay_no_sidecar.epoch, w_rcpt.epoch);
    drop(local3);
    let _ = brain3.close();
}

#[test]
fn pass5_b_privacy_hardening_overflow_fences_resurrection_read_scrub_and_deferred_open() {
    // A. Wildcard overflow (>63 pages) + replay epoch parity + raw get_page/get_page_slice/export_dir read fence + BM25 score oracle + MatchMode::And + title-only snippet + raw RecordFactPurge.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let remote = brain.remote_anonymous();

        // 70 pages with shared claim (> MAX_BATCH_OPS = 64) to exercise multi-batch scrub + replay epoch parity.
        for i in 0..70 {
            local
                .remember(
                    (&src("notes"), &slug(&format!("ovf/p-{i:02}"))),
                    "Shared overflowonyx credential rotates weekly",
                    "fact",
                    "user_said",
                    "",
                    None,
                )
                .unwrap();
        }
        let ovf_r1 = local
            .record_fact_withdrawal(
                &src("notes"),
                None,
                "Shared overflowonyx credential rotates weekly",
                "overflow_policy",
                Some(RequestId::new("ovf-wdr-1").unwrap()),
            )
            .unwrap();
        assert!(!ovf_r1.replayed);
        assert!(
            remote
                .search(&SearchRequest::new("overflowonyx", 10))
                .unwrap()
                .hits
                .is_empty(),
            "all 70 overflow pages must be scrubbed from search"
        );
        let ovf_r2 = local
            .record_fact_withdrawal(
                &src("notes"),
                None,
                "Shared overflowonyx credential rotates weekly",
                "overflow_policy",
                Some(RequestId::new("ovf-wdr-1").unwrap()),
            )
            .unwrap();
        assert!(ovf_r2.replayed);
        assert_eq!(ovf_r2.epoch, ovf_r1.epoch);

        // B. Active ~~-prefixed claim & legacy plaintext struck row: withdraw, forget, purge, and write-path resurrection prevention.
        let tilde_body = "# Tilde\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~tildequartz secret | fact | high | public | notable | | | user_said | |\n| 2 | ~~tildeforget secret | fact | high | public | notable | | | user_said | |\n| 3 | ~~legacyquartz secret~~ | fact | high | public | notable | | | user_said | superseded by #4 |\n| 4 | active keep fact | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("people/tilde"),
                "Tilde",
                tilde_body,
            ))
            .unwrap();
        // forget() must successfully withdraw active ~~-prefixed claim (#2).
        let fg_tilde = local
            .forget(
                &src("notes"),
                &slug("people/tilde"),
                "tildeforget secret",
                "user",
                None,
            )
            .unwrap();
        assert_eq!(fg_tilde.withdrawn_count, 1);
        // record_fact_withdrawal scrubs ~~-prefixed active claim (#1), record_fact_purge removes legacy struck row (#3).
        local
            .record_fact_withdrawal(
                &src("notes"),
                Some(&slug("people/tilde")),
                "tildequartz secret",
                "policy",
                None,
            )
            .unwrap();
        local
            .record_fact_purge(
                &src("notes"),
                Some(&slug("people/tilde")),
                "legacyquartz secret",
                None,
            )
            .unwrap();
        for tok in ["tildequartz", "tildeforget", "legacyquartz"] {
            assert!(
                remote
                    .search(&SearchRequest::new(tok, 10))
                    .unwrap()
                    .hits
                    .is_empty(),
                "token '{tok}' must not be retrievable"
            );
        }
        // Write-path resurrection via ~~<withdrawn or purged>~~ MUST fail closed in put_page & import_dir.
        let res_body = "# Res\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~legacyquartz secret~~ | fact | high | public | notable | | | user_said | superseded by #2 |\n<!-- gbrain:facts:end -->\n";
        let res_err = local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("people/tilde"),
                "Tilde",
                res_body,
            ))
            .unwrap_err();
        assert_eq!(res_err.code(), "rust_fact_purged");
        let res_w_body = "# ResW\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~tildequartz secret~~ | fact | high | public | notable | | | user_said | superseded by #2 |\n<!-- gbrain:facts:end -->\n";
        let res_w_err = local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("people/tilde"),
                "Tilde",
                res_w_body,
            ))
            .unwrap_err();
        assert_eq!(res_w_err.code(), "fact_withdrawn");

        // C. delete_page(Purge) MUST tombstone superseded plaintext rows too.
        let sup_body = "# Sup\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~supersededonyx secret~~ | fact | high | public | notable | | | user_said | superseded by #2 |\n| 2 | replacement fact | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("people/sup-del"),
                "Sup",
                sup_body,
            ))
            .unwrap();
        local
            .delete_page(
                &src("notes"),
                &slug("people/sup-del"),
                DeleteMode::Purge {
                    confirm_purge: true,
                },
                None,
            )
            .unwrap();
        let re_sup = local
            .remember(
                (&src("notes"), &slug("people/sup-del")),
                "supersededonyx secret",
                "fact",
                "user_said",
                "",
                None,
            )
            .unwrap_err();
        assert_eq!(re_sup.code(), "rust_fact_purged");

        // D. Read-side fences on raw commit_batch tombstone: chunk-spanning code fence, mismatched fence,
        //    get_page, get_page_slice, export_dir, title-only snippet, MatchMode::And, BM25 score oracle, raw RecordFactPurge.
        let filler = "word ".repeat(420);
        let fence_body = format!(
            "# SoloFenceTitle\n\n```rust\n{filler}\n```\n\n````md\ncode\n```\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | fencebreakquartz hidden claim | fact | high | public | notable | | | user_said | |\n| 2 | rawpurgequartz hidden claim | fact | high | public | notable | | | user_said | |\n| 3 | activeanchor visible claim | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->\n"
        );
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("people/fence-raw"),
                "SoloFenceTitle",
                fence_body,
            ))
            .unwrap();
        local
            .commit_batch(&gbrain_next_storage::WriteBatch {
                request_id: RequestId::new("raw-fence-tomb").unwrap(),
                ops: vec![
                    gbrain_next_storage::WriteOp::RecordFactWithdrawal(
                        gbrain_next_storage::FactWithdrawalInput::for_claim(
                            src("notes"),
                            Some(slug("people/fence-raw")),
                            "fencebreakquartz hidden claim",
                            gbrain_next_domain::TimestampUs::new(1_765_000_000_000_000).unwrap(),
                            SafeText::new("raw").unwrap(),
                        ),
                    ),
                    gbrain_next_storage::WriteOp::RecordFactPurge(
                        gbrain_next_storage::FactPurgeInput::for_claim(
                            src("notes"),
                            Some(slug("people/fence-raw")),
                            "rawpurgequartz hidden claim",
                            gbrain_next_domain::TimestampUs::new(1_765_000_000_000_000).unwrap(),
                        ),
                    ),
                ],
            })
            .unwrap();
        assert_eq!(
            remote
                .search(&SearchRequest::new("fencebreakquartz", 10))
                .unwrap()
                .hits
                .len(),
            0
        );
        assert_eq!(
            remote
                .search(&SearchRequest::new("rawpurgequartz", 10))
                .unwrap()
                .hits
                .len(),
            0
        );
        // MatchMode::And across tombstoned + active row returns 0 hits.
        let mut and_req = SearchRequest::new("fencebreakquartz activeanchor", 10);
        and_req.match_mode = gbrain_next_index::MatchMode::And;
        assert_eq!(remote.search(&and_req).unwrap().hits.len(), 0);
        // BM25 score oracle check: querying "activeanchor fencebreakquartz" vs "activeanchor nonexistentxyz" produces identical body_bm25.
        let mut bm_guess = SearchRequest::new("activeanchor fencebreakquartz", 10);
        bm_guess.mode = gbrain_next_index::SearchMode::Bm25Only;
        let mut bm_miss = SearchRequest::new("activeanchor nonexistentxyz", 10);
        bm_miss.mode = gbrain_next_index::SearchMode::Bm25Only;
        let h_guess = remote.search(&bm_guess).unwrap().hits;
        let h_miss = remote.search(&bm_miss).unwrap().hits;
        assert_eq!(h_guess.len(), 1);
        assert_eq!(h_miss.len(), 1);
        assert!(
            (h_guess[0].score - h_miss[0].score).abs() < 1e-9,
            "BM25 score must not leak tombstoned term presence: {} vs {}",
            h_guess[0].score,
            h_miss[0].score
        );
        // Title-only hybrid hit snippet must scrub tombstoned rows too.
        let title_hits = remote
            .search(&SearchRequest::new("SoloFenceTitle", 10))
            .unwrap()
            .hits;
        assert_eq!(title_hits.len(), 1);
        assert!(!title_hits[0].snippet.contains("fencebreakquartz"));
        assert!(!title_hits[0].snippet.contains("rawpurgequartz"));
        // get_page, get_page_slice, and export_dir must all enforce the read-side fence.
        let gp = remote
            .get_page(&src("notes"), &slug("people/fence-raw"))
            .unwrap();
        assert!(!gp.body.contains("fencebreakquartz"));
        assert!(!gp.body.contains("rawpurgequartz"));
        assert!(gp.body.contains("activeanchor"));
        let sl = remote
            .get_page_slice(&src("notes"), "people/fence-raw", None, None)
            .unwrap();
        assert!(!sl.content.contains("fencebreakquartz"));
        assert!(!sl.content.contains("rawpurgequartz"));
        let exp_dir = tempdir().unwrap();
        local
            .export_dir(exp_dir.path(), Some(&src("notes")))
            .unwrap();
        let exp_text =
            fs::read_to_string(exp_dir.path().join("notes/people/fence-raw.md")).unwrap();
        assert!(!exp_text.contains("fencebreakquartz"));
        assert!(!exp_text.contains("rawpurgequartz"));
        assert!(exp_text.contains("activeanchor"));
        drop((local, remote));
        let _ = brain.close();
    }

    // E. Red-Team #2: over-threshold deferred uncompacted store (cur_base.is_none() with complete INDEX_LOG)
    //    must keep ReadOnly search & doctor healthy and honor CompactionMode::Defer/Manual on reopen.
    {
        let dir = tempdir().unwrap();
        let defer_opts = OpenOptions {
            compaction_mode: Some(gbrain_next_index::CompactionMode::Defer),
            auto_compact_chunk_threshold: 2,
            ..Default::default()
        };
        {
            let b = Brain::open(dir.path(), defer_opts.clone()).unwrap();
            let loc = b.local();
            for i in 0..5 {
                loc.put_page(PutPageRequest::new(
                    src("notes"),
                    slug(&format!("defer-{i}")),
                    format!("Defer {i}"),
                    format!("# Defer {i}\n\ndeferredsearchabletoken{i} body"),
                ))
                .unwrap();
            }
            assert_eq!(
                b.index_stats().base_epoch,
                0,
                "Defer mode must not compact during writes"
            );
            drop(loc);
            let _ = b.close();
        }
        // ReadOnly search & doctor on the over-threshold uncompacted store MUST succeed (not fail cold build / degraded).
        {
            let mut ro_opts = OpenOptions::read_only();
            ro_opts.auto_compact_chunk_threshold = 2;
            let ro = Brain::open(dir.path(), ro_opts).unwrap();
            let doc = ro.doctor().unwrap();
            assert!(
                doc.ok && !doc.degraded,
                "healthy deferred store must not be flagged degraded: {doc:?}"
            );
            let hits = ro
                .remote_anonymous()
                .search(&SearchRequest::new("deferredsearchabletoken3", 10))
                .unwrap()
                .hits;
            assert_eq!(hits.len(), 1);
        }
        // Reopening RW with Defer mode must NOT trigger synchronous compaction during open().
        {
            let rw_defer = Brain::open(dir.path(), defer_opts).unwrap();
            assert_eq!(
                rw_defer.index_stats().base_epoch,
                0,
                "RW open in Defer mode must not compact synchronously"
            );
            let _ = rw_defer.close();
        }
    }
}

#[test]
fn pass6_bm25_limit_hybrid_multichunk_legacy_healing_export_links_and_slice() {
    use gbrain_next_index::SearchMode;
    use gbrain_next_storage::{FactWithdrawalInput, WriteBatch, WriteOp, fact_fingerprint_v2_hex};

    // 1. Bm25Only MUST honor req.limit even when a global private fact tombstone exists (zero cross-tenant oracle).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        for i in 0..5 {
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(&format!("pub-{i}")),
                    format!("Pub {i}"),
                    format!(
                        "# Pub {i}

commonbm25token alpha {i}"
                    ),
                ))
                .unwrap();
        }
        let mut priv_req = PutPageRequest::new(
            src("notes"),
            slug("secret-priv"),
            "Secret Priv",
            "# Secret Priv

Private note.",
        );
        priv_req.mark_private = true;
        local.put_page(priv_req).unwrap();
        local
            .remember(
                (&src("notes"), &slug("secret-priv")),
                "private withdrawn fact for oracle check",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        local
            .forget(
                &src("notes"),
                &slug("secret-priv"),
                "private withdrawn fact for oracle check",
                "user",
                None,
            )
            .unwrap();
        let mut bm25_req = SearchRequest::new("commonbm25token", 1);
        bm25_req.mode = SearchMode::Bm25Only;
        let res = brain.remote_anonymous().search(&bm25_req).unwrap();
        assert_eq!(
            res.hits.len(),
            1,
            "Bm25Only with limit=1 must return exactly 1 hit even when global tombstones exist"
        );
    }

    // 2. Multi-page & multi-chunk KeylessHybrid + Bm25Only post-scrub re-ranking & best-chunk selection (zero oracle).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let pad_a = "filler ".repeat(400);
        let page_a = format!(
            "# Page A

## Section One

anchorp6 anchorp6 anchorp6 anchorp6 anchorp6

{pad_a}

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | secretp6 secretp6 secretp6 secretp6 secretp6 secretp6 | fact | high | public | notable | | | user_said | |
| 2 | anchorp6 active keep | fact | high | public | notable | | | user_said | |
<!-- gbrain:facts:end -->
"
        );
        let page_b = "# Page B

anchorp6 anchorp6 anchorp6
";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("page-a"),
                "Page A",
                page_a,
            ))
            .unwrap();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("page-b"),
                "Page B",
                page_b,
            ))
            .unwrap();
        let ts = TimestampUs::new(1_765_000_000_000_000).unwrap();
        // Raw tombstone leaves PAGE_BODIES unscrubbed to exercise read-side scrub + multi-chunk replacement + RRF re-rank.
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("raw-tmb-mc").unwrap(),
                ops: vec![WriteOp::RecordFactWithdrawals(vec![
                    FactWithdrawalInput::for_claim(
                        src("notes"),
                        Some(slug("page-a")),
                        "secretp6 secretp6 secretp6 secretp6 secretp6 secretp6",
                        ts,
                        SafeText::new("raw").unwrap(),
                    ),
                ])],
            })
            .unwrap();

        let rmt = brain.remote_anonymous();
        // KeylessHybrid: querying "anchorp6 secretp6" vs "anchorp6 nonexistentp6xyz" must yield identical top chunk, snippet, bm25, and RRF score.
        let hyb_secret = rmt
            .search(&SearchRequest::new("anchorp6 secretp6", 10))
            .unwrap();
        let hyb_none = rmt
            .search(&SearchRequest::new("anchorp6 nonexistentp6xyz", 10))
            .unwrap();
        assert_eq!(hyb_secret.hits.len(), 2);
        assert_eq!(hyb_none.hits.len(), 2);
        for (a, b) in hyb_secret.hits.iter().zip(hyb_none.hits.iter()) {
            assert_eq!(a.slug, b.slug);
            assert_eq!(
                a.chunk_id, b.chunk_id,
                "multi-chunk best post-scrub chunk must match"
            );
            assert_eq!(a.section_id, b.section_id);
            assert_eq!(a.snippet, b.snippet);
            assert_eq!(a.signals.body_bm25, b.signals.body_bm25);
            assert!((a.score - b.score).abs() < 1e-12);
        }
        // Bm25Only with limit=1 must also match identically and honor limit=1.
        let mut bm_req_secret = SearchRequest::new("anchorp6 secretp6", 1);
        bm_req_secret.mode = SearchMode::Bm25Only;
        let mut bm_req_none = SearchRequest::new("anchorp6 nonexistentp6xyz", 1);
        bm_req_none.mode = SearchMode::Bm25Only;
        let out_secret = rmt.search(&bm_req_secret).unwrap();
        let out_none = rmt.search(&bm_req_none).unwrap();
        assert_eq!(out_secret.hits.len(), 1);
        assert_eq!(out_none.hits.len(), 1);
        assert_eq!(out_secret.hits[0].slug, out_none.hits[0].slug);
        assert_eq!(out_secret.hits[0].chunk_id, out_none.hits[0].chunk_id);
        assert_eq!(
            out_secret.hits[0].signals.body_bm25,
            out_none.hits[0].signals.body_bm25
        );
    }

    // 3. Backfilled legacy forgotten: page & raw-tombstoned page MUST NOT deadlock remember, edit_page(Some), add_alias, add_link, or unrelated remove_link; full-body edit_page(None) re-injecting blocked claim MUST fail closed.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let body = "# Legacy Heal

Intro prose linking [[keep-link]] and [[drop-prose-link]].

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~Legacy raw forgotten claim with [[secret-link]]~~ | fact | high | public | notable | | | user_said | forgotten: old |
| 2 | Active surviving fact | fact | high | public | notable | | | user_said | |
<!-- gbrain:facts:end -->
";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("heal-me"),
                "Legacy Heal",
                body,
            ))
            .unwrap();
        // All 5 mutators succeed and heal the pre-existing legacy forgotten row to hash-only tag!
        local
            .remember(
                (&src("notes"), &slug("heal-me")),
                "Brand new unrelated fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        local
            .edit_page(
                &src("notes"),
                &slug("heal-me"),
                Some("Intro prose"),
                "Updated intro prose",
                None,
            )
            .unwrap();
        local
            .add_alias(&src("notes"), &slug("heal-me"), "Heal Alias", None)
            .unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("heal-me"),
                Some(&src("notes")),
                &slug("extra-rel"),
                "mentions",
                None,
            )
            .unwrap();
        local
            .remove_link(
                &src("notes"),
                &slug("heal-me"),
                Some(&src("notes")),
                &slug("drop-prose-link"),
                "wiki_link",
                None,
            )
            .unwrap();
        let doc = local.get_page(&src("notes"), &slug("heal-me")).unwrap();
        assert!(!doc.body.contains("Legacy raw forgotten claim"));
        assert!(doc.body.contains("Brand new unrelated fact"));
        assert!(doc.body.contains("Updated intro prose"));
        assert!(
            !doc.links
                .iter()
                .any(|l| l.to_slug.as_str() == "secret-link"),
            "healing must also strip wiki_link from healed forgotten row"
        );
        // Full-body edit_page(None, ...) trying to re-inject the withdrawn claim MUST still fail closed!
        let err = local
            .edit_page(
                &src("notes"),
                &slug("heal-me"),
                None,
                "# Overwrite

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Legacy raw forgotten claim with [[secret-link]] | fact | high | public | notable | | | user_said | |
<!-- gbrain:facts:end -->
",
                None,
            )
            .unwrap_err();
        assert_eq!(err.code(), "fact_withdrawn");
    }

    // 4. export_dir & get_page MUST NOT leak wiki_links from scrubbed raw-tombstoned fact rows; get_page_slice(Some(section_id)) scrubs; explicit wiki_link preserved on record_fact_withdrawal; interrupted-scrub replay resumes!
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let body = "# Links Privacy

Prose mentions [[public-peer]].

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Met secretly with [[secret-partner]] | fact | high | public | notable | | | user_said | |
| 2 | Public active fact | fact | high | public | notable | | | user_said | |
<!-- gbrain:facts:end -->
";
        for peer in ["public-peer", "secret-partner", "explicit-wiki-peer"] {
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(peer),
                    peer,
                    format!("# {peer}"),
                ))
                .unwrap();
        }
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("link-leak"),
                "Links Privacy",
                body,
            ))
            .unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("link-leak"),
                Some(&src("notes")),
                &slug("explicit-wiki-peer"),
                "wiki_link",
                None,
            )
            .unwrap();
        let ts = TimestampUs::new(1_765_000_000_000_000).unwrap();
        let raw_rid = RequestId::new("interrupted-tmb-rid").unwrap();
        // Simulate interrupted scrub: single-op tombstone anchored under raw_rid, page still unscrubbed in PAGE_BODIES.
        local
            .commit_batch(&WriteBatch {
                request_id: raw_rid.clone(),
                ops: vec![WriteOp::RecordFactWithdrawal(
                    FactWithdrawalInput::for_claim(
                        src("notes"),
                        Some(slug("link-leak")),
                        "Met secretly with [[secret-partner]]",
                        ts,
                        SafeText::new("audit").unwrap(),
                    ),
                )],
            })
            .unwrap();
        // Before scrub resume: read fences on get_page, get_page_slice(Some(sid)), and export_dir MUST hide both plaintext AND secret-partner wiki_link!
        let rdoc = brain
            .remote_anonymous()
            .get_page(&src("notes"), &slug("link-leak"))
            .unwrap();
        assert!(!rdoc.body.contains("secret-partner"));
        assert!(
            !rdoc
                .links
                .iter()
                .any(|l| l.to_slug.as_str() == "secret-partner"),
            "get_page().links leaked scrubbed fact wiki_link: {:?}",
            rdoc.links
        );
        assert!(
            rdoc.links
                .iter()
                .any(|l| l.to_slug.as_str() == "explicit-wiki-peer"),
            "explicit wiki_link must remain intact"
        );
        for sid in 0..4_u16 {
            if let Ok(slc) =
                brain
                    .remote_anonymous()
                    .get_page_slice(&src("notes"), "link-leak", None, Some(sid))
            {
                assert!(
                    !slc.content.contains("secret-partner"),
                    "get_page_slice(section_id={sid}) leaked tombstoned claim"
                );
            }
        }
        let exp_dir = tempdir().unwrap();
        local
            .export_dir(exp_dir.path(), Some(&src("notes")))
            .unwrap();
        let exported = fs::read_to_string(exp_dir.path().join("notes/link-leak.md")).unwrap();
        assert!(
            !exported.contains("secret-partner"),
            "export_dir leaked scrubbed fact wiki_link in gbrain_links frontmatter:
{exported}"
        );
        assert!(exported.contains("explicit-wiki-peer"));

        // Replaying record_fact_withdrawal with the SAME raw_rid MUST resume scrubbing remaining live pages and preserve explicit-wiki-peer!
        let rec = local
            .record_fact_withdrawal(
                &src("notes"),
                Some(&slug("link-leak")),
                "Met secretly with [[secret-partner]]",
                "audit",
                Some(raw_rid),
            )
            .unwrap();
        assert!(rec.replayed);
        let after_doc = local.get_page(&src("notes"), &slug("link-leak")).unwrap();
        assert!(after_doc.body.contains("[withdrawn:"));
        assert!(!after_doc.body.contains("secret-partner"));
        assert!(
            !after_doc
                .links
                .iter()
                .any(|l| l.to_slug.as_str() == "secret-partner")
        );
        assert!(
            after_doc
                .links
                .iter()
                .any(|l| l.to_slug.as_str() == "explicit-wiki-peer")
        );
    }

    // 5. import_dir MUST block struck-plaintext resurrection (superseded withdrawn, forgotten purged, same-file withdrawn-tag + superseded plaintext).
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .record_fact_withdrawal(
                &src("imp"),
                Some(&slug("w-sup")),
                "withdrawn superseded secret",
                "user",
                None,
            )
            .unwrap();
        local
            .record_fact_purge(
                &src("imp"),
                Some(&slug("p-forg")),
                "purged forgotten secret",
                None,
            )
            .unwrap();

        let md_dir = tempdir().unwrap();
        fs::write(
            md_dir.path().join("w-sup.md"),
            "# WSup

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~withdrawn superseded secret~~ | fact | high | public | notable | | | user_said | superseded by #2 |
<!-- gbrain:facts:end -->
",
        )
        .unwrap();
        fs::write(
            md_dir.path().join("p-forg.md"),
            "# PForg

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~purged forgotten secret~~ | fact | high | public | notable | | | user_said | forgotten: old |
<!-- gbrain:facts:end -->
",
        )
        .unwrap();
        let h16 = &fact_fingerprint_v2_hex("same file superseded clash")[..16];
        fs::write(
            md_dir.path().join("same-clash.md"),
            format!(
                "# SameClash

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~[withdrawn:{h16}]~~ | fact | high | public | notable | | | user_said | forgotten: user |
| 2 | ~~same file superseded clash~~ | fact | high | public | notable | | | user_said | superseded by #3 |
<!-- gbrain:facts:end -->
"
            ),
        )
        .unwrap();

        let rep = brain
            .import_dir(
                md_dir.path(),
                &IngestOptions::new(src("imp"), SafeText::new("imp-p6").unwrap()),
            )
            .unwrap();
        assert_eq!(rep.extracted_docs, 0);
        assert_eq!(rep.failed_docs, 3);
        let by_path: std::collections::HashMap<_, _> = rep
            .failed_files
            .iter()
            .map(|f| (f.path.as_str(), f.reason.as_str()))
            .collect();
        assert_eq!(by_path.get("w-sup.md"), Some(&"fact_withdrawn"));
        assert_eq!(by_path.get("p-forg.md"), Some(&"fact_purged"));
        assert_eq!(by_path.get("same-clash.md"), Some(&"fact_withdrawn"));
    }
}

#[test]
fn pass7_pre_f_healing_links_backlinks_forget_put_redaction_and_soft_delete_purge() {
    use gbrain_next_storage::{
        FactPurgeInput, FactWithdrawalInput, PAGE_BODIES, STORE_FILE_NAME, WriteBatch, WriteOp,
        decode_full_body, fact_fingerprint_v2_hex,
    };
    use redb::{Builder, ConcurrencyMode, ReadableDatabase, ReadableTable};

    let ts = TimestampUs::new(1_765_000_000_000_000).unwrap();

    let seed_unhealed = |local: &gbrain_next::LocalHandle, name: &str| {
        for peer in ["peer-p7", "prose-drop-p7", "keep-p7"] {
            let _ = local.put_page(PutPageRequest::new(
                src("notes"),
                slug(peer),
                peer,
                format!("# {peer}"),
            ));
        }
        let body = "# Unhealed\n\nIntro prose linking [[peer-p7]] and [[prose-drop-p7]] and [[keep-p7]].\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Secret merger AcmeCorp [[peer-p7]] | fact | high | public | notable | | | user_said | |\n\
| 2 | Raw withdrawn beta [[secret-w-p7]] | fact | high | public | notable | | | user_said | |\n\
| 3 | Public AcmeCorp note | fact | high | public | notable | | | user_said | |\n\
<!-- gbrain:facts:end -->\n";
        local
            .put_page(PutPageRequest::new(src("notes"), slug(name), name, body))
            .unwrap();
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new(format!("raw-tmb-{name}")).unwrap(),
                ops: vec![
                    WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                        src("notes"),
                        Some(slug(name)),
                        "Secret merger AcmeCorp [[peer-p7]]",
                        ts,
                    )),
                    WriteOp::RecordFactWithdrawal(FactWithdrawalInput::for_claim(
                        src("notes"),
                        Some(slug(name)),
                        "Raw withdrawn beta [[secret-w-p7]]",
                        ts,
                        SafeText::new("raw").unwrap(),
                    )),
                ],
            })
            .unwrap();
    };

    // 1. Each mutator independently heals a fresh unhealed page containing raw Purged + Withdrawn rows.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();

        seed_unhealed(&local, "m-edit");
        let probe_err = rmt
            .edit_page(
                &src("notes"),
                &slug("m-edit"),
                Some("merger"),
                "merger_",
                None,
            )
            .unwrap_err();
        assert_eq!(probe_err.code(), "invalid_params");
        let reinject_err = local
            .edit_page(
                &src("notes"),
                &slug("m-edit"),
                Some("<!-- gbrain:facts:end -->"),
                "| 9 | Secret merger AcmeCorp [[peer-p7]] | fact | high | public | notable | | | user_said | |\n<!-- gbrain:facts:end -->",
                None,
            )
            .unwrap_err();
        assert_eq!(reinject_err.code(), "rust_fact_purged");
        local
            .edit_page(
                &src("notes"),
                &slug("m-edit"),
                Some("Intro prose"),
                "Edited intro",
                None,
            )
            .unwrap();
        let d = local.get_page(&src("notes"), &slug("m-edit")).unwrap();
        assert!(!d.body.contains("Secret merger"));
        assert!(!d.body.contains("Raw withdrawn beta"));
        assert!(d.body.contains("~~[withdrawn:"));
        assert!(d.body.contains("Public AcmeCorp note"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "secret-w-p7"));

        seed_unhealed(&local, "m-alias");
        local
            .add_alias(&src("notes"), &slug("m-alias"), "Fresh Alias", None)
            .unwrap();
        let d = local.get_page(&src("notes"), &slug("m-alias")).unwrap();
        assert!(!d.body.contains("Secret merger"));
        assert!(d.body.contains("~~[withdrawn:"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "secret-w-p7"));

        seed_unhealed(&local, "m-addlink");
        local
            .add_link(
                &src("notes"),
                &slug("m-addlink"),
                Some(&src("notes")),
                &slug("keep-p7"),
                "mentions",
                None,
            )
            .unwrap();
        let d = local.get_page(&src("notes"), &slug("m-addlink")).unwrap();
        assert!(!d.body.contains("Secret merger"));
        assert!(d.body.contains("~~[withdrawn:"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "secret-w-p7"));

        seed_unhealed(&local, "m-remlink");
        local
            .remove_link(
                &src("notes"),
                &slug("m-remlink"),
                Some(&src("notes")),
                &slug("peer-p7"),
                "wiki_link",
                None,
            )
            .unwrap();
        let d = local.get_page(&src("notes"), &slug("m-remlink")).unwrap();
        assert!(!d.body.contains("[[peer-p7]]"));
        assert!(!d.body.contains("Secret merger"));
        assert!(d.body.contains("~~[withdrawn:"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "peer-p7"));

        seed_unhealed(&local, "m-rem");
        local
            .remember(
                (&src("notes"), &slug("m-rem")),
                "Unrelated remembered fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let d = local.get_page(&src("notes"), &slug("m-rem")).unwrap();
        assert!(!d.body.contains("Secret merger"));
        assert!(d.body.contains("~~[withdrawn:"));
        assert!(d.body.contains("Unrelated remembered fact"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "secret-w-p7"));

        seed_unhealed(&local, "m-forget");
        seed_unhealed(&local, "m-forget-ctrl");
        let ep_before = brain.doctor().unwrap().epoch;
        let probe_f = rmt
            .forget(&src("notes"), &slug("m-forget"), "merger", "probe", None)
            .unwrap();
        assert_eq!(probe_f.withdrawn_count, 0);
        assert_eq!(probe_f.epoch, ep_before + 1);
        let ep_after_probe = brain.doctor().unwrap().epoch;
        // Identical unhealed control queried with an unrelated string produces the exact same heal commit (zero query oracle).
        let ctrl_f = rmt
            .forget(
                &src("notes"),
                &slug("m-forget-ctrl"),
                "unrelated_nonmatch_token",
                "probe",
                None,
            )
            .unwrap();
        assert_eq!(ctrl_f.withdrawn_count, 0);
        assert_eq!(ctrl_f.epoch, ep_after_probe + 1);
        // Once healed, re-probing does not bump epoch.
        let ep_healed = brain.doctor().unwrap().epoch;
        let probe_f2 = rmt
            .forget(&src("notes"), &slug("m-forget"), "merger", "probe", None)
            .unwrap();
        assert_eq!(probe_f2.withdrawn_count, 0);
        assert_eq!(brain.doctor().unwrap().epoch, ep_healed);
        let real_f = rmt
            .forget(&src("notes"), &slug("m-forget"), "AcmeCorp", "user", None)
            .unwrap();
        assert_eq!(real_f.withdrawn_count, 1);
        let d = local.get_page(&src("notes"), &slug("m-forget")).unwrap();
        assert!(!d.body.contains("Secret merger"));
        assert!(!d.body.contains("Public AcmeCorp note"));
        assert!(!d.links.iter().any(|l| l.to_slug.as_str() == "secret-w-p7"));
    }

    // 2. links_from and backlinks_to hide scrubbed tombstoned fact wiki_links while preserving explicit wiki_links.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        for peer in ["secret-partner-p7", "explicit-peer-p7"] {
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(peer),
                    peer,
                    format!("# {peer}"),
                ))
                .unwrap();
        }
        let body = "# Link Fence\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Met secretly with [[secret-partner-p7]] | fact | high | public | notable | | | user_said | |\n\
<!-- gbrain:facts:end -->\n";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("src-link"),
                "Link Fence",
                body,
            ))
            .unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("src-link"),
                Some(&src("notes")),
                &slug("explicit-peer-p7"),
                "wiki_link",
                None,
            )
            .unwrap();
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("raw-tmb-links").unwrap(),
                ops: vec![WriteOp::RecordFactWithdrawal(
                    FactWithdrawalInput::for_claim(
                        src("notes"),
                        Some(slug("src-link")),
                        "Met secretly with [[secret-partner-p7]]",
                        ts,
                        SafeText::new("raw").unwrap(),
                    ),
                )],
            })
            .unwrap();
        let rmt = brain.remote_anonymous();
        let lf = rmt.links_from(&src("notes"), &slug("src-link")).unwrap();
        assert!(!lf.iter().any(|l| l.to_slug.as_str() == "secret-partner-p7"));
        assert!(lf.iter().any(|l| l.to_slug.as_str() == "explicit-peer-p7"));
        let bl_secret = rmt
            .backlinks_to(&src("notes"), &slug("secret-partner-p7"))
            .unwrap();
        assert_eq!(bl_secret.len(), 0);
        let bl_exp = rmt
            .backlinks_to(&src("notes"), &slug("explicit-peer-p7"))
            .unwrap();
        assert_eq!(bl_exp.len(), 1);
    }

    // 3. put_page & edit_page(None) redact legacy forgotten rows before persisting to PAGE_BODIES / LINKS.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("secret-peer-put"),
                "Secret Peer",
                "# Secret Peer",
            ))
            .unwrap();
        let legacy_claim = "Secret legacy [[secret-peer-put]]";
        let legacy_h16 = &fact_fingerprint_v2_hex(legacy_claim)[..16];
        let body = format!(
            "# Put Redact\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~{legacy_claim}~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n"
        );
        let mut req = PutPageRequest::new(src("notes"), slug("put-redacted"), "Put Redact", &body);
        req.request_id = Some(RequestId::new("put-red-r1").unwrap());
        local.put_page(req).unwrap();
        let mut replay_req =
            PutPageRequest::new(src("notes"), slug("put-redacted"), "Put Redact", &body);
        replay_req.request_id = Some(RequestId::new("put-red-r1").unwrap());
        assert!(local.put_page(replay_req).unwrap().idempotent_replay);
        assert_eq!(
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug("put-redacted"),
                    "Put Redact",
                    &body,
                ))
                .unwrap_err()
                .code(),
            "fact_withdrawn"
        );
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("edit-none-red"),
                "Edit None",
                "# Edit None",
            ))
            .unwrap();
        let body2 = "# Edit None\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~Remote edit legacy [[secret-peer-put]]~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
        rmt.edit_page(&src("notes"), &slug("edit-none-red"), None, body2, None)
            .unwrap();
        assert_eq!(
            local
                .links_from(&src("notes"), &slug("put-redacted"))
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            local
                .links_from(&src("notes"), &slug("edit-none-red"))
                .unwrap()
                .len(),
            0
        );
        drop((rmt, local, brain));
        let ro = Builder::new()
            .set_concurrency_mode(ConcurrencyMode::SingleWriter)
            .open_read_only(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let rx = ro.begin_read().unwrap();
        let pb = rx.open_table(PAGE_BODIES).unwrap();
        let mut saw_tag = false;
        for item in pb.iter().unwrap() {
            let (_, val) = item.unwrap();
            let (raw_b, _, _) = decode_full_body(val.value()).unwrap();
            assert!(!raw_b.contains("Secret legacy"));
            assert!(!raw_b.contains("Remote edit legacy"));
            if raw_b.contains(&format!("~~[withdrawn:{legacy_h16}]~~")) {
                saw_tag = true;
            }
        }
        assert!(saw_tag);
    }

    // 4. remember() recreating a soft-deleted page omits purged legacy rows.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let raw_body = "# SoftDel\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~Purged soft deleted claim~~ | fact | high | private | notable |  |  |  | forgotten: old |\n\
| 2 | ~~Kept withdrawn claim~~ | fact | high | private | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
        let parsed = gbrain_next_index::parse_document(
            "soft.md",
            raw_body,
            &src("notes"),
            &gbrain_next_storage::PolicyKey::public_world(src("notes")),
            350,
            ts,
        )
        .unwrap();
        let chunks: Vec<_> = parsed
            .chunks
            .into_iter()
            .enumerate()
            .map(
                |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                    chunk_id: gbrain_next_domain::ChunkId::new(77_000 + i as u64).unwrap(),
                    section_id: sec,
                    byte_start: bs,
                    byte_end: be,
                    doc_len: dl,
                },
            )
            .collect();
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("seed-sd-purge").unwrap(),
                ops: vec![
                    WriteOp::UpsertPage(Box::new(gbrain_next_storage::PageWriteInput {
                        page_id: gbrain_next_domain::PageId::new(77_000).unwrap(),
                        source_id: src("notes"),
                        member_owner_id: None,
                        slug: slug("sd-purge"),
                        title: SafeText::new("SoftDel").unwrap(),
                        page_type: SafeText::new("note").unwrap(),
                        policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                        effective_date_us: ts,
                        body: raw_body.to_owned(),
                        sections: parsed.sections,
                        chunks,
                        links: Vec::new(),
                        aliases: Vec::new(),
                    })),
                    WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                        src("notes"),
                        Some(slug("sd-purge")),
                        "Purged soft deleted claim",
                        ts,
                    )),
                ],
            })
            .unwrap();
        local
            .delete_page(&src("notes"), &slug("sd-purge"), DeleteMode::Soft, None)
            .unwrap();
        local
            .remember(
                (&src("notes"), &slug("sd-purge")),
                "Fresh recreated fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let doc = local.get_page(&src("notes"), &slug("sd-purge")).unwrap();
        let purged_h16 = &fact_fingerprint_v2_hex("Purged soft deleted claim")[..16];
        let kept_h16 = &fact_fingerprint_v2_hex("Kept withdrawn claim")[..16];
        assert!(!doc.body.contains(purged_h16));
        assert!(doc.body.contains(kept_h16));
        assert!(doc.body.contains("Fresh recreated fact"));
    }
}

#[test]
fn pass8_hidden_explicit_link_concurrent_links_backlinks_forget_inpage_heal_and_put_negative() {
    use gbrain_next_storage::{
        FactPurgeInput, FactWithdrawalInput, PAGE_BODIES, STORE_FILE_NAME, WriteBatch, WriteOp,
        decode_full_body, fact_fingerprint_v2_hex,
    };
    use redb::{Builder, ConcurrencyMode, ReadableDatabase, ReadableTable};
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    let ts = TimestampUs::new(1_765_500_000_000_000).unwrap();

    // 1. Remote edit_page with a dummy legacy forgotten: row naming [[priv-target]] CANNOT delete a hidden private explicit wiki_link;
    //    local edit_page also preserves pre-existing explicit wiki_links matching a redacted row.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();
        let mut priv_req = PutPageRequest::new(
            src("notes"),
            slug("priv-target"),
            "Private Target",
            "# Private Target",
        );
        priv_req.mark_private = true;
        local.put_page(priv_req).unwrap();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("shared-doc"),
                "Shared Doc",
                "# Shared Doc\n\nPublic prose.",
            ))
            .unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("shared-doc"),
                Some(&src("notes")),
                &slug("priv-target"),
                "wiki_link",
                None,
            )
            .unwrap();
        let dummy = "# Shared Doc\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~spoof [[priv-target]]~~ | fact | high | public | notable |  |  |  | forgotten: spoof |\n\
<!-- gbrain:facts:end -->\n";
        rmt.edit_page(&src("notes"), &slug("shared-doc"), None, dummy, None)
            .unwrap();
        let after_rmt = local
            .links_from(&src("notes"), &slug("shared-doc"))
            .unwrap();
        assert!(
            after_rmt
                .iter()
                .any(|l| l.to_slug.as_str() == "priv-target" && l.link_type.as_str() == "wiki_link")
        );
        let dummy2 = "# Shared Doc\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~local-edit [[priv-target]]~~ | fact | high | public | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
        local
            .edit_page(&src("notes"), &slug("shared-doc"), None, dummy2, None)
            .unwrap();
        let after_loc = local
            .links_from(&src("notes"), &slug("shared-doc"))
            .unwrap();
        assert!(
            after_loc
                .iter()
                .any(|l| l.to_slug.as_str() == "priv-target" && l.link_type.as_str() == "wiki_link")
        );
    }

    // 2. Concurrent links_from and backlinks_to NEVER leak tombstoned fact wiki_links across concurrent heal or purge.
    {
        let dir = tempdir().unwrap();
        let brain = Arc::new(Brain::open(dir.path(), OpenOptions::default()).unwrap());
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("secret-partner-c"),
                "Secret Partner",
                "# Secret Partner",
            ))
            .unwrap();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("explicit-peer-c"),
                "Explicit Peer",
                "# Explicit Peer",
            ))
            .unwrap();
        for round in 0..8_u32 {
            let pslug = slug(&format!("race-src-{round}"));
            let body = "# Race Src\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Secret race claim [[secret-partner-c]] | fact | high | public | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n";
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    pslug.clone(),
                    "Race",
                    body,
                ))
                .unwrap();
            local
                .add_link(
                    &src("notes"),
                    &pslug,
                    Some(&src("notes")),
                    &slug("explicit-peer-c"),
                    "wiki_link",
                    None,
                )
                .unwrap();
            local
                .commit_batch(&WriteBatch {
                    request_id: RequestId::new(format!("race-tmb-{round}")).unwrap(),
                    ops: vec![WriteOp::RecordFactWithdrawal(
                        FactWithdrawalInput::for_claim(
                            src("notes"),
                            Some(pslug.clone()),
                            "Secret race claim [[secret-partner-c]]",
                            ts,
                            SafeText::new("raw").unwrap(),
                        ),
                    )],
                })
                .unwrap();
            let start = Arc::new(std::sync::Barrier::new(2));
            let stop = Arc::new(AtomicBool::new(false));
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let b_rd = Arc::clone(&brain);
            let start_rd = Arc::clone(&start);
            let st_rd = Arc::clone(&stop);
            let reads_rd = Arc::clone(&reads);
            let pslug_rd = pslug.clone();
            let reader = std::thread::spawn(move || {
                let rmt = b_rd.remote_anonymous();
                start_rd.wait();
                while !st_rd.load(Ordering::Acquire) {
                    reads_rd.fetch_add(1, Ordering::Relaxed);
                    match rmt.links_from(&src("notes"), &pslug_rd) {
                        Ok(ls) => assert!(
                            !ls.iter().any(|l| l.to_slug.as_str() == "secret-partner-c"),
                            "links_from leaked tombstoned wiki_link"
                        ),
                        Err(e) if matches!(e.code(), "not_found" | "owner_unavailable") => {}
                        Err(e) => panic!("unexpected links_from error: {e:?}"),
                    }
                    let bl = rmt
                        .backlinks_to(&src("notes"), &slug("secret-partner-c"))
                        .unwrap();
                    assert!(
                        !bl.iter().any(|e| e.from.slug == pslug_rd),
                        "backlinks_to leaked tombstoned wiki_link"
                    );
                }
            });
            start.wait();
            if round % 2 == 0 {
                local
                    .add_alias(&src("notes"), &pslug, &format!("RaceAlias{round}"), None)
                    .unwrap();
            } else {
                local
                    .delete_page(
                        &src("notes"),
                        &pslug,
                        DeleteMode::Purge {
                            confirm_purge: true,
                        },
                        None,
                    )
                    .unwrap();
            }
            while reads.load(Ordering::Relaxed) == 0 {
                std::thread::yield_now();
            }
            stop.store(true, Ordering::Release);
            reader.join().unwrap();
            assert!(reads.load(Ordering::Relaxed) > 0);
        }
    }

    // 3. Unledgered in-page ~~[withdrawn:<h16>]~~ / ~~[withdrawn:<h64>]~~ + active contradiction (has_ledger == false):
    //    - remember() rejects with fact_withdrawn even when active row precedes withdrawn row (and even without forgotten: prefix).
    //    - forget() persists the pre-closure heal to PAGE_BODIES, LINKS, BM25, and FACT_WITHDRAWALS.
    //    - add_alias() heals in-page contradiction without ledger tombstones.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("inpage-peer"),
                "Inpage Peer",
                "# Inpage Peer",
            ))
            .unwrap();
        let seed_raw_inpage = |page_slug: &str, pid_n: u64, claim: &str, tag: &str, ctx: &str| {
            let raw_body = format!(
                "# InPage\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | {claim} | fact | high | public | notable |  |  | user_said |  |\n\
| 2 | ~~[withdrawn:{tag}]~~ | fact | high | private | notable |  |  |  | {ctx} |\n\
<!-- gbrain:facts:end -->\n"
            );
            let parsed = gbrain_next_index::parse_document(
                "inpage.md",
                &raw_body,
                &src("notes"),
                &gbrain_next_storage::PolicyKey::public_world(src("notes")),
                350,
                ts,
            )
            .unwrap();
            let chunks: Vec<_> = parsed
                .chunks
                .into_iter()
                .enumerate()
                .map(
                    |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                        chunk_id: gbrain_next_domain::ChunkId::new(pid_n * 10 + i as u64).unwrap(),
                        section_id: sec,
                        byte_start: bs,
                        byte_end: be,
                        doc_len: dl,
                    },
                )
                .collect();
            local
                .commit_batch(&WriteBatch {
                    request_id: RequestId::new(format!("seed-inpage-{page_slug}")).unwrap(),
                    ops: vec![WriteOp::UpsertPage(Box::new(
                        gbrain_next_storage::PageWriteInput {
                            page_id: gbrain_next_domain::PageId::new(pid_n).unwrap(),
                            source_id: src("notes"),
                            member_owner_id: None,
                            slug: slug(page_slug),
                            title: SafeText::new("InPage").unwrap(),
                            page_type: SafeText::new("note").unwrap(),
                            policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                            effective_date_us: ts,
                            body: raw_body,
                            sections: parsed.sections,
                            chunks,
                            links: parsed.links,
                            aliases: Vec::new(),
                        },
                    ))],
                })
                .unwrap();
        };

        let c1 = "Unledgered secret [[inpage-peer]]";
        let h16 = fact_fingerprint_v2_hex(c1)[..16].to_owned();
        seed_raw_inpage("ip-forget", 88_001, c1, &h16, "");
        // Active row 1 precedes withdrawn row 2 (without forgotten: ctx): remember MUST reject fact_withdrawn, NOT return already_present!
        let rem_err = local
            .remember(
                (&src("notes"), &slug("ip-forget")),
                c1,
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap_err();
        assert_eq!(rem_err.code(), "fact_withdrawn");
        // Calling forget persists the pre-closure heal atomically, records FACT_WITHDRAWALS, and scrubs LINKS/BM25.
        local
            .forget(&src("notes"), &slug("ip-forget"), c1, "privacy", None)
            .unwrap();
        let d1 = local.get_page(&src("notes"), &slug("ip-forget")).unwrap();
        assert!(!d1.body.contains("Unledgered secret"));
        assert_eq!(
            local
                .links_from(&src("notes"), &slug("ip-forget"))
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            local
                .backlinks_to(&src("notes"), &slug("inpage-peer"))
                .unwrap()
                .len(),
            0
        );
        let sr = rmt
            .search(&SearchRequest::new("Unledgered secret", 10))
            .unwrap();
        assert_eq!(sr.hits.len(), 0);

        // 64-hex tag + has_ledger == false healed by add_alias too (fresh brain so has_ledger == false!).
        let dir2 = tempdir().unwrap();
        let brain2 = Brain::open(dir2.path(), OpenOptions::default()).unwrap();
        let local2 = brain2.local();
        let c2 = "Full hex64 unledgered claim";
        let h64 = fact_fingerprint_v2_hex(c2);
        let raw_body2 = format!(
            "# InPage2\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | {c2} | fact | high | public | notable |  |  | user_said |  |\n\
| 2 | ~~[withdrawn:{h64}]~~ | fact | high | private | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n"
        );
        let parsed2 = gbrain_next_index::parse_document(
            "ip2.md",
            &raw_body2,
            &src("notes"),
            &gbrain_next_storage::PolicyKey::public_world(src("notes")),
            350,
            ts,
        )
        .unwrap();
        let chunks2: Vec<_> = parsed2
            .chunks
            .into_iter()
            .enumerate()
            .map(
                |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                    chunk_id: gbrain_next_domain::ChunkId::new(88_100 + i as u64).unwrap(),
                    section_id: sec,
                    byte_start: bs,
                    byte_end: be,
                    doc_len: dl,
                },
            )
            .collect();
        local2
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("seed-ip2").unwrap(),
                ops: vec![WriteOp::UpsertPage(Box::new(
                    gbrain_next_storage::PageWriteInput {
                        page_id: gbrain_next_domain::PageId::new(88_100).unwrap(),
                        source_id: src("notes"),
                        member_owner_id: None,
                        slug: slug("ip-alias"),
                        title: SafeText::new("InPage2").unwrap(),
                        page_type: SafeText::new("note").unwrap(),
                        policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                        effective_date_us: ts,
                        body: raw_body2,
                        sections: parsed2.sections,
                        chunks: chunks2,
                        links: Vec::new(),
                        aliases: Vec::new(),
                    },
                ))],
            })
            .unwrap();
        local2
            .add_alias(&src("notes"), &slug("ip-alias"), "AliasHealed", None)
            .unwrap();
        let d2 = local2.get_page(&src("notes"), &slug("ip-alias")).unwrap();
        assert!(!d2.body.contains("Full hex64 unledgered claim"));
        assert!(d2.body.contains(&format!("~~[withdrawn:{}]~~", &h64[..16])));
        drop((local2, brain2));
        let ro2 = Builder::new()
            .set_concurrency_mode(ConcurrencyMode::SingleWriter)
            .open_read_only(dir2.path().join(STORE_FILE_NAME))
            .unwrap();
        let rx2 = ro2.begin_read().unwrap();
        let pb2 = rx2.open_table(PAGE_BODIES).unwrap();
        for item in pb2.iter().unwrap() {
            let (_, val) = item.unwrap();
            let (raw_b, _, _) = decode_full_body(val.value()).unwrap();
            assert!(!raw_b.contains("Full hex64 unledgered claim"));
        }
    }

    // 4. put_page legacy forgotten: negative paths + sidecar-deleted replay_put after reopen.
    {
        let dir = tempdir().unwrap();
        let rid_replay = RequestId::new("put-leg-nosidecar").unwrap();
        let body_z = "# Replay Z\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~Sidecar replay legacy Z~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
        {
            let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
            let local = brain.local();
            // (a) FACT_PURGES blocks legacy forgotten: row with rust_fact_purged.
            local
                .commit_batch(&WriteBatch {
                    request_id: RequestId::new("purge-leg-x").unwrap(),
                    ops: vec![WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                        src("notes"),
                        Some(slug("leg-purged")),
                        "Already purged X",
                        ts,
                    ))],
                })
                .unwrap();
            let body_x = "# Purged X\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~Already purged X~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
            let err_p = local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug("leg-purged"),
                    "PX",
                    body_x,
                ))
                .unwrap_err();
            assert_eq!(err_p.code(), "rust_fact_purged");

            // (b) Same-request legacy forgotten: + active contradiction rejected with fact_withdrawn.
            let body_y = "# Contra Y\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~Same req Y~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
| 2 | Same req Y | fact | high | public | notable |  |  |  |  |\n\
<!-- gbrain:facts:end -->\n";
            let err_c = local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug("leg-contra"),
                    "CY",
                    body_y,
                ))
                .unwrap_err();
            assert_eq!(err_c.code(), "fact_withdrawn");

            // (c) Commit put_page with legacy forgotten: row + explicit rid.
            let mut req_z = PutPageRequest::new(src("notes"), slug("leg-replay"), "RZ", body_z);
            req_z.request_id = Some(rid_replay.clone());
            let rcpt1 = local.put_page(req_z).unwrap();
            assert!(!rcpt1.idempotent_replay);
        }
        // Delete idempotency sidecar file, reopen Brain, and verify replay_put succeeds cleanly!
        let sidecar = dir.path().join("facade-idem.jsonl");
        let _ = std::fs::remove_file(&sidecar);
        let brain2 = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local2 = brain2.local();
        let mut req_z2 = PutPageRequest::new(src("notes"), slug("leg-replay"), "RZ", body_z);
        req_z2.request_id = Some(rid_replay);
        let rcpt2 = local2.put_page(req_z2).unwrap();
        assert!(rcpt2.idempotent_replay);
    }
}

#[test]
fn pass9_remote_put_hidden_tombstoned_link_remember_inpage_and_extra_links_strip() {
    use gbrain_next_storage::{
        FactPurgeInput, FactWithdrawalInput, LinkWriteInput, PAGE_BODIES, STORE_FILE_NAME,
        WriteBatch, WriteOp, decode_full_body, fact_fingerprint_v2_hex,
    };
    use redb::{Builder, ConcurrencyMode, ReadableDatabase, ReadableTable};

    let ts = TimestampUs::new(1_765_600_000_000_000).unwrap();

    // 1. Remote put_page on a live public page with an unhealed tombstoned/purged fact referencing a private
    //    or soft-deleted target MUST NOT resurrect wiki_link -> secret-peer, while preserving explicit non-body hidden wiki_link.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();
        let mut secret_req = PutPageRequest::new(
            src("notes"),
            slug("secret-peer-p9"),
            "Secret Peer",
            "# Secret Peer",
        );
        secret_req.mark_private = true;
        local.put_page(secret_req).unwrap();
        let mut exp_priv = PutPageRequest::new(
            src("notes"),
            slug("explicit-priv-p9"),
            "Explicit Priv",
            "# Explicit Priv",
        );
        exp_priv.mark_private = true;
        local.put_page(exp_priv).unwrap();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("soft-peer-p9"),
                "Soft Peer",
                "# Soft Peer",
            ))
            .unwrap();

        let pub_body = "# Pub P9\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Withdrawn secret [[secret-peer-p9]] | fact | high | public | notable |  |  | user_said |  |\n\
| 2 | Purged soft secret [[soft-peer-p9]] | fact | high | public | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n";
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("pub-p9"),
                "Pub P9",
                pub_body,
            ))
            .unwrap();
        local
            .add_link(
                &src("notes"),
                &slug("pub-p9"),
                Some(&src("notes")),
                &slug("explicit-priv-p9"),
                "wiki_link",
                None,
            )
            .unwrap();
        local
            .delete_page(&src("notes"), &slug("soft-peer-p9"), DeleteMode::Soft, None)
            .unwrap();
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("p9-raw-tmb").unwrap(),
                ops: vec![
                    WriteOp::RecordFactWithdrawal(FactWithdrawalInput::for_claim(
                        src("notes"),
                        Some(slug("pub-p9")),
                        "Withdrawn secret [[secret-peer-p9]]",
                        ts,
                        SafeText::new("raw").unwrap(),
                    )),
                    WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                        src("notes"),
                        Some(slug("pub-p9")),
                        "Purged soft secret [[soft-peer-p9]]",
                        ts,
                    )),
                ],
            })
            .unwrap();

        assert_eq!(
            local
                .backlinks_to(&src("notes"), &slug("secret-peer-p9"))
                .unwrap()
                .len(),
            0
        );
        rmt.put_page(PutPageRequest::new(
            src("notes"),
            slug("pub-p9"),
            "Pub P9",
            "# Pub P9\n\nClean replacement body.",
        ))
        .unwrap();
        // Restore soft-peer-p9 so LocalTrust::access_scope() (include_deleted=false) cannot mask a resurrected edge.
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("soft-peer-p9"),
                "Soft Peer",
                "# Soft Peer",
            ))
            .unwrap();
        let after = local.links_from(&src("notes"), &slug("pub-p9")).unwrap();
        assert!(!after.iter().any(|l| l.to_slug.as_str() == "secret-peer-p9"));
        assert!(!after.iter().any(|l| l.to_slug.as_str() == "soft-peer-p9"));
        assert!(
            after
                .iter()
                .any(|l| l.to_slug.as_str() == "explicit-priv-p9")
        );
        assert_eq!(
            local
                .backlinks_to(&src("notes"), &slug("secret-peer-p9"))
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            local
                .backlinks_to(&src("notes"), &slug("soft-peer-p9"))
                .unwrap()
                .len(),
            0
        );
        let doc = local.get_page(&src("notes"), &slug("pub-p9")).unwrap();
        assert!(
            !doc.links
                .iter()
                .any(|l| l.to_slug.as_str() == "secret-peer-p9")
        );
        assert!(
            doc.links
                .iter()
                .any(|l| l.to_slug.as_str() == "explicit-priv-p9")
        );
    }

    // 2. remember() heals unledgered in-page contradiction (has_ledger == false) when adding an unrelated fact,
    //    AND preserves tag-only ~~[withdrawn:<hex>]~~ without forgotten: prefix on soft-deleted page recreation.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("rem-peer-p9"),
                "Rem Peer",
                "# Rem Peer",
            ))
            .unwrap();
        let c1 = "Remembered unledgered [[rem-peer-p9]]";
        let h16 = fact_fingerprint_v2_hex(c1)[..16].to_owned();
        let raw_live = format!(
            "# RemLive\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | {c1} | fact | high | public | notable |  |  | user_said |  |\n\
| 2 | ~~[withdrawn:{h16}]~~ | fact | high | private | notable |  |  |  |  |\n\
<!-- gbrain:facts:end -->\n"
        );
        let p_live = gbrain_next_index::parse_document(
            "remlive.md",
            &raw_live,
            &src("notes"),
            &gbrain_next_storage::PolicyKey::public_world(src("notes")),
            350,
            ts,
        )
        .unwrap();
        let chunks_live: Vec<_> = p_live
            .chunks
            .into_iter()
            .enumerate()
            .map(
                |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                    chunk_id: gbrain_next_domain::ChunkId::new(91_000 + i as u64).unwrap(),
                    section_id: sec,
                    byte_start: bs,
                    byte_end: be,
                    doc_len: dl,
                },
            )
            .collect();
        local
            .commit_batch(&WriteBatch {
                request_id: RequestId::new("p9-seed-remlive").unwrap(),
                ops: vec![WriteOp::UpsertPage(Box::new(
                    gbrain_next_storage::PageWriteInput {
                        page_id: gbrain_next_domain::PageId::new(91_000).unwrap(),
                        source_id: src("notes"),
                        member_owner_id: None,
                        slug: slug("rem-live-p9"),
                        title: SafeText::new("RemLive").unwrap(),
                        page_type: SafeText::new("note").unwrap(),
                        policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                        effective_date_us: ts,
                        body: raw_live,
                        sections: p_live.sections,
                        chunks: chunks_live,
                        links: p_live.links,
                        aliases: Vec::new(),
                    },
                ))],
            })
            .unwrap();
        local
            .remember(
                (&src("notes"), &slug("rem-live-p9")),
                "Unrelated fresh fact P9",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        assert_eq!(
            local
                .links_from(&src("notes"), &slug("rem-live-p9"))
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            local
                .remember(
                    (&src("notes"), &slug("rem-live-p9")),
                    c1,
                    "fact",
                    "user_said",
                    "cli",
                    None
                )
                .unwrap_err()
                .code(),
            "fact_withdrawn"
        );
        // Soft-deleted page with tag-only ~~[withdrawn:<h16>]~~ (empty context cell) recreated via remember() keeps the tombstone.
        let c2 = "Soft deleted tag only claim";
        let h16_2 = fact_fingerprint_v2_hex(c2)[..16].to_owned();
        let raw_sd = format!(
            "# RemSD\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~[withdrawn:{h16_2}]~~ | fact | high | private | notable |  |  |  |  |\n\
<!-- gbrain:facts:end -->\n"
        );
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("rem-sd-p9"),
                "RemSD",
                &raw_sd,
            ))
            .unwrap();
        local
            .delete_page(&src("notes"), &slug("rem-sd-p9"), DeleteMode::Soft, None)
            .unwrap();
        local
            .remember(
                (&src("notes"), &slug("rem-sd-p9")),
                "Recreated fresh fact",
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        let sd_doc = local.get_page(&src("notes"), &slug("rem-sd-p9")).unwrap();
        assert!(sd_doc.body.contains(&format!("~~[withdrawn:{h16_2}]~~")));
        assert_eq!(
            local
                .remember(
                    (&src("notes"), &slug("rem-sd-p9")),
                    c2,
                    "fact",
                    "user_said",
                    "cli",
                    None
                )
                .unwrap_err()
                .code(),
            "fact_withdrawn"
        );
        drop((local, brain));
        let ro = Builder::new()
            .set_concurrency_mode(ConcurrencyMode::SingleWriter)
            .open_read_only(dir.path().join(STORE_FILE_NAME))
            .unwrap();
        let rx = ro.begin_read().unwrap();
        let pb = rx.open_table(PAGE_BODIES).unwrap();
        for item in pb.iter().unwrap() {
            let (_, val) = item.unwrap();
            let (raw_b, _, _) = decode_full_body(val.value()).unwrap();
            assert!(!raw_b.contains("Remembered unledgered"));
        }
    }

    // 3. Direct put_page with caller-supplied req.extra_links strips wiki_link from redacted legacy forgotten row while preserving unrelated links.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        for p in ["strip-peer-p9", "keep-peer-p9"] {
            local
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug(p),
                    p,
                    format!("# {p}"),
                ))
                .unwrap();
        }
        let body = "# ExtraStrip\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~legacy secret [[strip-peer-p9]]~~ | fact | high | shared | notable |  |  |  | forgotten: old |\n\
<!-- gbrain:facts:end -->\n";
        let mut req = PutPageRequest::new(src("notes"), slug("extra-strip-p9"), "ExtraStrip", body);
        req.extra_links = vec![
            LinkWriteInput {
                to_source: src("notes"),
                to_slug: slug("strip-peer-p9"),
                link_type: SafeText::new("wiki_link").unwrap(),
                created_at_us: ts,
            },
            LinkWriteInput {
                to_source: src("notes"),
                to_slug: slug("keep-peer-p9"),
                link_type: SafeText::new("wiki_link").unwrap(),
                created_at_us: ts,
            },
        ];
        local.put_page(req).unwrap();
        let ls = local
            .links_from(&src("notes"), &slug("extra-strip-p9"))
            .unwrap();
        assert!(!ls.iter().any(|l| l.to_slug.as_str() == "strip-peer-p9"));
        assert!(ls.iter().any(|l| l.to_slug.as_str() == "keep-peer-p9"));
    }

    // 4. backlinks_to rejects concurrent in-place slug rename (preserving page_id/acl_ref/member_owner_id) across tombstones.
    {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        let dir = tempdir().unwrap();
        let brain = Arc::new(Brain::open(dir.path(), OpenOptions::default()).unwrap());
        let local = brain.local();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("rename-target-p10"),
                "Rename Target",
                "# Rename Target",
            ))
            .unwrap();
        for round in 0..8_u64 {
            let old_s = slug(&format!("old-rn-{round}"));
            let new_s = slug(&format!("new-rn-{round}"));
            let pid = gbrain_next_domain::PageId::new(92_000 + round).unwrap();
            let old_body = "# Old\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Withdrawn rename claim [[rename-target-p10]] | fact | high | public | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n";
            let p_old = gbrain_next_index::parse_document(
                "old.md",
                old_body,
                &src("notes"),
                &gbrain_next_storage::PolicyKey::public_world(src("notes")),
                350,
                ts,
            )
            .unwrap();
            let chunks_old: Vec<_> = p_old
                .chunks
                .into_iter()
                .enumerate()
                .map(
                    |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                        chunk_id: gbrain_next_domain::ChunkId::new(
                            (92_000 + round) * 10 + i as u64,
                        )
                        .unwrap(),
                        section_id: sec,
                        byte_start: bs,
                        byte_end: be,
                        doc_len: dl,
                    },
                )
                .collect();
            local
                .commit_batch(&WriteBatch {
                    request_id: RequestId::new(format!("p10-rn-seed-{round}")).unwrap(),
                    ops: vec![
                        WriteOp::UpsertPage(Box::new(gbrain_next_storage::PageWriteInput {
                            page_id: pid,
                            source_id: src("notes"),
                            member_owner_id: None,
                            slug: old_s.clone(),
                            title: SafeText::new("Old").unwrap(),
                            page_type: SafeText::new("note").unwrap(),
                            policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                            effective_date_us: ts,
                            body: old_body.to_owned(),
                            sections: p_old.sections,
                            chunks: chunks_old,
                            links: p_old.links,
                            aliases: Vec::new(),
                        })),
                        WriteOp::RecordFactWithdrawal(FactWithdrawalInput::for_claim(
                            src("notes"),
                            Some(old_s.clone()),
                            "Withdrawn rename claim [[rename-target-p10]]",
                            ts,
                            SafeText::new("raw").unwrap(),
                        )),
                    ],
                })
                .unwrap();

            let start = Arc::new(std::sync::Barrier::new(2));
            let stop = Arc::new(AtomicBool::new(false));
            let reads = Arc::new(AtomicUsize::new(0));
            let b_rd = Arc::clone(&brain);
            let start_rd = Arc::clone(&start);
            let stop_rd = Arc::clone(&stop);
            let reads_rd = Arc::clone(&reads);
            let old_rd = old_s.clone();
            let reader = std::thread::spawn(move || {
                let rmt = b_rd.remote_anonymous();
                start_rd.wait();
                while !stop_rd.load(Ordering::Acquire) {
                    reads_rd.fetch_add(1, Ordering::Relaxed);
                    let bl = rmt
                        .backlinks_to(&src("notes"), &slug("rename-target-p10"))
                        .unwrap();
                    assert!(
                        !bl.iter().any(|e| e.from.slug == old_rd),
                        "backlinks_to leaked old-slug across concurrent in-place rename"
                    );
                }
            });
            start.wait();
            let new_body = "# New\n\nBenign [[rename-target-p10]].\n";
            let p_new = gbrain_next_index::parse_document(
                "new.md",
                new_body,
                &src("notes"),
                &gbrain_next_storage::PolicyKey::public_world(src("notes")),
                350,
                ts,
            )
            .unwrap();
            let chunks_new: Vec<_> = p_new
                .chunks
                .into_iter()
                .enumerate()
                .map(
                    |(i, (sec, bs, be, dl))| gbrain_next_storage::ChunkWriteInput {
                        chunk_id: gbrain_next_domain::ChunkId::new(
                            (93_000 + round) * 10 + i as u64,
                        )
                        .unwrap(),
                        section_id: sec,
                        byte_start: bs,
                        byte_end: be,
                        doc_len: dl,
                    },
                )
                .collect();
            local
                .commit_batch(&WriteBatch {
                    request_id: RequestId::new(format!("p10-rn-move-{round}")).unwrap(),
                    ops: vec![WriteOp::UpsertPage(Box::new(
                        gbrain_next_storage::PageWriteInput {
                            page_id: pid,
                            source_id: src("notes"),
                            member_owner_id: None,
                            slug: new_s,
                            title: SafeText::new("New").unwrap(),
                            page_type: SafeText::new("note").unwrap(),
                            policy: gbrain_next_storage::PolicyKey::public_world(src("notes")),
                            effective_date_us: ts,
                            body: new_body.to_owned(),
                            sections: p_new.sections,
                            chunks: chunks_new,
                            links: p_new.links,
                            aliases: Vec::new(),
                        },
                    ))],
                })
                .unwrap();
            while reads.load(Ordering::Relaxed) == 0 {
                std::thread::yield_now();
            }
            stop.store(true, Ordering::Release);
            reader.join().unwrap();
            assert!(reads.load(Ordering::Relaxed) > 0);
        }
    }

    // 5. Disjoint scope tags prevent PageSlug("*") from forging source-wide wildcard FACT_WITHDRAWALS / FACT_PURGES,
    //    and backfill_legacy_withdrawals_once ignores active non-struck literal [withdrawn:<hex>] claims.
    {
        use gbrain_next_storage::{
            META_KEY_WITHDRAWALS_BACKFILL, META_SCHEMA, make_fact_ledger_key,
        };
        assert_ne!(
            make_fact_ledger_key("notes", None, "v2:abcd"),
            make_fact_ledger_key("notes", Some("*"), "v2:abcd")
        );

        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local = brain.local();
        let rmt = brain.remote_anonymous();
        let victim_claim = "Private victim fact [[victim-peer]]";
        let mut priv_req = PutPageRequest::new(
            src("notes"),
            slug("victim-priv"),
            "Victim Priv",
            format!(
                "# Victim Priv\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | {victim_claim} | fact | high | private | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n"
            ),
        );
        priv_req.mark_private = true;
        local.put_page(priv_req).unwrap();

        // Anonymous remote caller writes slug="*" with legacy forgotten row AND remembers+forgets on slug="*".
        let spoof_body = format!(
            "# Star\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | ~~{victim_claim}~~ | fact | high | public | notable |  |  |  | forgotten: spoof |\n\
<!-- gbrain:facts:end -->\n"
        );
        rmt.put_page(PutPageRequest::new(
            src("notes"),
            slug("*"),
            "Star",
            spoof_body,
        ))
        .unwrap();
        // Victim's private page MUST remain completely unaffected (readable, searchable, editable, non-scrubbed)!
        let vdoc = local.get_page(&src("notes"), &slug("victim-priv")).unwrap();
        assert!(vdoc.body.contains(victim_claim));
        local
            .add_alias(&src("notes"), &slug("victim-priv"), "VictimAlias", None)
            .unwrap();
        let vdoc2 = local.get_page(&src("notes"), &slug("victim-priv")).unwrap();
        assert!(vdoc2.body.contains(victim_claim));
        // Local purge of slug="*" with an active claim matching victim_claim MUST NOT forge a wildcard FACT_PURGES entry.
        let other_claim = "Another victim claim";
        local
            .remember(
                (&src("notes"), &slug("victim-priv")),
                other_claim,
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("*"),
                "Star2",
                format!(
                    "# Star2\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | {other_claim} | fact | high | public | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n"
                ),
            ))
            .unwrap();
        local
            .delete_page(
                &src("notes"),
                &slug("*"),
                DeleteMode::Purge {
                    confirm_purge: true,
                },
                None,
            )
            .unwrap();
        let vdoc3 = local.get_page(&src("notes"), &slug("victim-priv")).unwrap();
        assert!(vdoc3.body.contains(other_claim));
        // Still blocked on slug="*" itself!
        assert_eq!(
            local
                .remember(
                    (&src("notes"), &slug("*")),
                    other_claim,
                    "fact",
                    "user_said",
                    "cli",
                    None
                )
                .unwrap_err()
                .code(),
            "rust_fact_purged"
        );

        // Active non-struck row whose literal claim looks like [withdrawn:<16hex>] must NOT be backfilled as withdrawn.
        let lit_claim = "Literal active claim";
        let lit_h16 = fact_fingerprint_v2_hex(lit_claim)[..16].to_owned();
        local
            .put_page(PutPageRequest::new(
                src("notes"),
                slug("active-literal-tag"),
                "Active Literal Tag",
                format!(
                    "# Active\n\n## Facts\n<!-- gbrain:facts:begin -->\n\
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | [withdrawn:{lit_h16}] | fact | high | public | notable |  |  | user_said |  |\n\
<!-- gbrain:facts:end -->\n"
                ),
            ))
            .unwrap();
        drop((rmt, local, brain));
        // Clear backfill marker and reopen so backfill_legacy_withdrawals_once runs.
        {
            let db = Builder::new()
                .set_concurrency_mode(ConcurrencyMode::SingleWriter)
                .open(dir.path().join(STORE_FILE_NAME))
                .unwrap();
            let wx = db.begin_write().unwrap();
            {
                let mut m = wx.open_table(META_SCHEMA).unwrap();
                let _ = m.remove(META_KEY_WITHDRAWALS_BACKFILL).unwrap();
            }
            wx.commit().unwrap();
        }
        let brain_re = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let local_re = brain_re.local();
        // Because row 1 was ACTIVE (not struck ~~...~~), lit_claim must NOT be blocked by FACT_WITHDRAWALS!
        local_re
            .remember(
                (&src("notes"), &slug("active-literal-tag")),
                lit_claim,
                "fact",
                "user_said",
                "cli",
                None,
            )
            .unwrap();
    }

    // 6. Brain::open_for_repair forces Manual compaction on over-threshold post-base deferred deltas (no double-compact or bg race),
    //    and backfill_legacy_withdrawals_once fails closed on corrupt or missing PAGE_BODIES without persisting META_KEY_WITHDRAWALS_BACKFILL.
    {
        use gbrain_next_storage::{META_KEY_WITHDRAWALS_BACKFILL, META_SCHEMA};
        let dir = tempdir().unwrap();
        {
            let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
            brain
                .local()
                .put_page(PutPageRequest::new(
                    src("notes"),
                    slug("r-base"),
                    "Base",
                    "# Base",
                ))
                .unwrap();
            brain.compact().unwrap();
        }
        {
            let opts = OpenOptions {
                compaction_mode: Some(gbrain_next_index::CompactionMode::Defer),
                ..OpenOptions::default()
            };
            let brain = Brain::open(dir.path(), opts).unwrap();
            for i in 1..=4_u32 {
                brain
                    .local()
                    .put_page(PutPageRequest::new(
                        src("notes"),
                        slug(&format!("r-def-{i}")),
                        format!("Def {i}"),
                        format!("# Def {i}"),
                    ))
                    .unwrap();
            }
        }
        let repair_opts = OpenOptions {
            auto_compact_chunk_threshold: 2,
            compaction_mode: Some(gbrain_next_index::CompactionMode::Background),
            ..OpenOptions::default()
        };
        let rbrain = Brain::open_for_repair(dir.path(), repair_opts).unwrap();
        assert_eq!(rbrain.index_stats().compactions_completed, 0);
        assert!(rbrain.index_stats().pending_index_log_chunks >= 2);
        rbrain.compact().unwrap();
        assert_eq!(rbrain.index_stats().compactions_completed, 1);
        drop(rbrain);

        // Corrupt or missing PAGE_BODIES blob -> backfill fails closed and leaves META_KEY_WITHDRAWALS_BACKFILL unset.
        for missing_body in [false, true] {
            let bdir = tempdir().unwrap();
            let slot = {
                let brain = Brain::open(bdir.path(), OpenOptions::default()).unwrap();
                brain
                    .local()
                    .put_page(PutPageRequest::new(
                        src("notes"),
                        slug("bf-doc"),
                        "BF",
                        "# BF",
                    ))
                    .unwrap();
                brain
                    .local()
                    .get_page(&src("notes"), &slug("bf-doc"))
                    .unwrap()
                    .meta
                    .dense_slot
            };
            {
                let db = Builder::new()
                    .set_concurrency_mode(ConcurrencyMode::SingleWriter)
                    .open(bdir.path().join(STORE_FILE_NAME))
                    .unwrap();
                let wx = db.begin_write().unwrap();
                {
                    let mut m = wx.open_table(META_SCHEMA).unwrap();
                    let _ = m.remove(META_KEY_WITHDRAWALS_BACKFILL).unwrap();
                    let mut pb = wx.open_table(PAGE_BODIES).unwrap();
                    if missing_body {
                        let _ = pb.remove(slot).unwrap();
                    } else {
                        pb.insert(slot, b"corrupt-not-valid-body-blob".as_slice())
                            .unwrap();
                    }
                }
                wx.commit().unwrap();
            }
            assert!(
                Brain::open(bdir.path(), OpenOptions::default()).is_err(),
                "backfill must fail closed when missing_body={missing_body}"
            );
            let ro = Builder::new()
                .set_concurrency_mode(ConcurrencyMode::SingleWriter)
                .open_read_only(bdir.path().join(STORE_FILE_NAME))
                .unwrap();
            let rx = ro.begin_read().unwrap();
            let m = rx.open_table(META_SCHEMA).unwrap();
            assert!(
                m.get(META_KEY_WITHDRAWALS_BACKFILL).unwrap().is_none(),
                "backfill marker must stay unset after corrupt/missing body failure"
            );
        }
    }
}
