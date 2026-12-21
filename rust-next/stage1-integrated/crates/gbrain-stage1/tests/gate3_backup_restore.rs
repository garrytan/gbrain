#![forbid(unsafe_code)]

use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};
use gbrain_meta_graph::{AclPolicyRule, EMB_NULL};
use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, inspect_backup_manifest,
    restore_store_encrypted,
};
use gbrain_stage1::engine::{
    EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode, QueryRequest,
};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "gbrain_gate3_bk_{tag}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let p = entry.path();
        let d = dst.join(entry.file_name());
        if p.is_dir() {
            copy_dir_recursive(&p, &d);
        } else {
            std::fs::copy(&p, &d).unwrap();
        }
    }
}

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> bool {
    if !root.exists() {
        return false;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in std::fs::read_dir(&d).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else if let Ok(raw) = std::fs::read(&p)
                && raw.windows(needle.len()).any(|w| w == needle)
            {
                return true;
            }
        }
    }
    false
}

/// Seeds a rich realistic GBrain store containing:
/// - Public pages + edits/revisions
/// - Private ACL pages (granted to alice, revoked from bob, demoted from public -> private)
/// - Typed CSR links (WikiLink + Supersedes)
/// - Structured facts + withdrawn fact (must NEVER resurrect)
/// - Soft-deleted page (must stay deleted)
/// - Hard-purged page (ZERO bytes on disk before and after restore)
fn seed_rich_store(db_dir: &Path) -> (u32, u32, u32, u32, u64) {
    let eng = IntegratedEngine::open_or_create(db_dir, EngineOpenConfig::default()).unwrap();

    // Private policy acl_ref=10 (alice only; bob granted then revoked!)
    let mut allowed = BTreeSet::new();
    allowed.insert("alice".to_string());
    eng.update_policy(
        10,
        AclPolicyRule {
            acl_ref: 10,
            is_public_world: false,
            allowed_principals: allowed,
        },
        Vec::new(),
    )
    .unwrap();
    eng.grant_principal("alice", 10).unwrap();
    eng.grant_principal("bob", 10).unwrap();
    eng.revoke_grant("bob", Some("10".into())).unwrap();

    // Demoted policy acl_ref=11 (starts public, later demoted to private!)
    eng.update_policy(
        11,
        AclPolicyRule {
            acl_ref: 11,
            is_public_world: true,
            allowed_principals: BTreeSet::new(),
        },
        Vec::new(),
    )
    .unwrap();

    let (pub_slot, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "notes/public-anchor".into(),
            title: "Public Anchor".into(),
            page_type: "note".into(),
            body: "zirconium catalyst public baseline v1".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "zirconium catalyst public baseline v1".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("seed-pub-1".into()),
        })
        .unwrap();

    // Edit public page to revision 2
    eng.put_page(PutPageInput {
        dense_slot: Some(pub_slot),
        page_id: None,
        source_id: "default".into(),
        slug: "notes/public-anchor".into(),
        title: "Public Anchor v2".into(),
        page_type: "note".into(),
        body: "zirconium catalyst updated revision two".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        chunks: vec![(
            0,
            0,
            EMB_NULL,
            "zirconium catalyst updated revision two".into(),
            None,
        )],
        edge_deltas: Vec::new(),
        request_id: Some("seed-pub-2".into()),
    })
    .unwrap();

    // Private page for alice only
    let (priv_slot, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "private".into(),
            slug: "private/alice-vault".into(),
            title: "Alice Vault".into(),
            page_type: "note".into(),
            body: "obsidian cipher private alice ledger".into(),
            acl_ref: 10,
            is_public_world: false,
            member_owner_id: Some("alice".into()),
            chunks: vec![(
                0,
                0,
                EMB_NULL,
                "obsidian cipher private alice ledger".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: Some("seed-priv-1".into()),
        })
        .unwrap();

    // Demoted page (initially public under acl_ref=11, then demoted to private!)
    let (demote_slot, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "notes/demoted-doc".into(),
            title: "Demoted Doc".into(),
            page_type: "note".into(),
            body: "titanium embargo demoted private payload".into(),
            acl_ref: 11,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                0,
                0,
                EMB_NULL,
                "titanium embargo demoted private payload".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: Some("seed-demote-1".into()),
        })
        .unwrap();
    let mut p11 = BTreeSet::new();
    p11.insert("alice".to_string());
    eng.update_policy(
        11,
        AclPolicyRule {
            acl_ref: 11,
            is_public_world: false,
            allowed_principals: p11,
        },
        Vec::new(),
    )
    .unwrap();

    // Typed links (WikiLink + Supersedes)
    eng.mutate_edges_packed(
        vec![
            PackedEdgeDelta {
                src_slot: priv_slot,
                dst_slot: pub_slot,
                kind: LinkKind::WikiLink,
                op: EdgeDeltaOp::Add,
            },
            PackedEdgeDelta {
                src_slot: demote_slot,
                dst_slot: pub_slot,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            },
        ],
        Some("seed-edges".into()),
    )
    .unwrap();

    // Soft-deleted page
    let (soft_del_slot, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "notes/soft-deleted".into(),
            title: "Soft Deleted".into(),
            page_type: "note".into(),
            body: "phantom soft deleted marker".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "phantom soft deleted marker".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("seed-softdel".into()),
        })
        .unwrap();
    eng.delete_page(soft_del_slot, Some("del-soft".into())).unwrap();

    // Hard-purged page
    let (purge_slot, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "notes/hard-purged".into(),
            title: "Hard Purged".into(),
            page_type: "note".into(),
            body: "ERASED_PURGE_CANARY_991188 must vanish".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                0,
                0,
                EMB_NULL,
                "ERASED_PURGE_CANARY_991188 must vanish".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: Some("seed-purge".into()),
        })
        .unwrap();
    eng.purge_page(purge_slot, Some("do-purge".into())).unwrap();

    // Active fact + Withdrawn fact via WAL-durable assert_fact (positive + negative control)
    eng.assert_fact(
        7000,
        "default",
        Some("notes/public-anchor".into()),
        None,
        "Active renewal contract runs through Q4.",
        Some("assert-fact-7000".into()),
    )
    .unwrap();
    eng.assert_fact(
        7001,
        "default",
        Some("notes/public-anchor".into()),
        None,
        "Legacy vendor contract expires in Q1.",
        Some("assert-fact-7001".into()),
    )
    .unwrap();
    eng.retract_fact(
        "default",
        Some("notes/public-anchor".into()),
        "Legacy vendor contract expires in Q1.",
        false,
        Some("withdraw-fact-1".into()),
    )
    .unwrap();

    let durable_lsn = eng.snapshot().durable_lsn.get();
    (pub_slot, priv_slot, demote_slot, soft_del_slot, durable_lsn)
}

fn verify_restored_semantics(
    target_dir: &Path,
    pub_slot: u32,
    _priv_slot: u32,
    _demote_slot: u32,
    _soft_del_slot: u32,
    min_lsn: u64,
) {
    let eng = IntegratedEngine::open_or_create(target_dir, EngineOpenConfig::default()).unwrap();
    assert!(
        eng.snapshot().durable_lsn.get() >= min_lsn,
        "restored durable_lsn {} < expected {}",
        eng.snapshot().durable_lsn.get(),
        min_lsn
    );

    // 1. Public page v2 readable & searchable
    let p = eng
        .get_page("notes/public-anchor", Some("__world__"))
        .unwrap()
        .expect("public anchor must survive restore");
    assert!(p.body.contains("updated revision two"));

    let pub_q = eng
        .query(&QueryRequest {
            text: Some("zirconium catalyst updated".into()),
            mode: QueryMode::Lexical,
            top_k: 5,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();
    assert!(
        pub_q.hits.iter().any(|h| h.dense_slot == pub_slot),
        "public anchor must match lexical search after restore"
    );

    // 2. Private page visible to alice, INVISIBLE to __world__ and revoked bob
    assert!(
        eng.get_page("private/alice-vault", Some("alice"))
            .unwrap()
            .is_some()
    );
    assert!(
        eng.get_page("private/alice-vault", Some("__world__"))
            .unwrap()
            .is_none()
    );
    assert!(
        eng.get_page("private/alice-vault", Some("bob"))
            .unwrap()
            .is_none()
    );
    for unauth in ["__world__", "bob"] {
        let q = eng
            .query(&QueryRequest {
                text: Some("obsidian cipher private".into()),
                mode: QueryMode::Lexical,
                top_k: 10,
                caller_id: Some(unauth.into()),
                public_world_idf: unauth == "__world__",
                ..Default::default()
            })
            .unwrap();
        assert!(
            q.hits.is_empty(),
            "ACL LEAK after restore: {unauth} saw private page"
        );
    }

    // 3. Demoted page invisible to __world__ & bob, visible to alice
    assert!(
        eng.get_page("notes/demoted-doc", Some("__world__"))
            .unwrap()
            .is_none()
    );
    assert!(
        eng.get_page("notes/demoted-doc", Some("alice"))
            .unwrap()
            .is_some()
    );
    let dem_q = eng
        .query(&QueryRequest {
            text: Some("titanium embargo demoted".into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();
    assert!(dem_q.hits.is_empty(), "demoted doc must stay invisible to __world__");

    // 4. Soft-deleted page stays deleted
    assert!(eng.get_page("notes/soft-deleted", None).unwrap().is_none());
    let sd_q = eng
        .query(&QueryRequest {
            text: Some("phantom soft deleted".into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            ..Default::default()
        })
        .unwrap();
    assert!(sd_q.hits.is_empty(), "soft-deleted page must not resurrect");

    // 5. Hard-purged page has ZERO bytes anywhere in restored directory
    assert!(eng.get_page("notes/hard-purged", None).unwrap().is_none());
    assert!(
        !dir_contains_bytes(target_dir, b"ERASED_PURGE_CANARY_991188"),
        "hard-purged bytes MUST NOT exist anywhere after restore"
    );

    // 6. Typed backlinks survive (and respect caller ACLs)
    let all_bl = eng.backlinks(pub_slot, None, None).unwrap();
    assert_eq!(all_bl.len(), 2, "both typed edges must survive restore");
    let sup_bl = eng
        .backlinks(pub_slot, Some(LinkKind::Supersedes), Some("alice"))
        .unwrap();
    assert_eq!(sup_bl.len(), 1, "Supersedes edge must survive for alice");
    let world_bl = eng.backlinks(pub_slot, None, Some("__world__")).unwrap();
    assert!(
        world_bl.is_empty(),
        "private/demoted backlinks must remain hidden from __world__"
    );

    // 7. Active fact survives AND withdrawn fact MUST stay withdrawn (non-resurrection!)
    let snap = eng.snapshot();
    let active_hits = eng.facts.lexical_search("renewal contract Q4", &snap, None);
    assert_eq!(
        active_hits.len(),
        1,
        "active fact MUST survive restore"
    );
    let withdrawn_hits = eng.facts.lexical_search("Legacy vendor contract", &snap, None);
    assert!(
        withdrawn_hits.is_empty(),
        "withdrawn fact MUST remain withdrawn after restore (0 resurrection)"
    );
}

#[test]
fn encrypted_backup_full_restore_and_rebuild_indexes_rpo_zero() {
    let work = temp_dir("full_and_rebuild");
    let src_db = work.join("src_db");
    let backup_dir = work.join("backup");
    let restored_full = work.join("restored_full");
    let restored_rebuild = work.join("restored_rebuild");

    let (pub_slot, priv_slot, demote_slot, soft_del_slot, durable_lsn) = seed_rich_store(&src_db);
    let key = BackupKey::generate_random().unwrap();

    let bk_rec = backup_store_encrypted(&src_db, &backup_dir, &key, &BackupOptions::default()).unwrap();
    assert!(bk_rec.backup_durable_lsn >= durable_lsn);
    assert!(bk_rec.authoritative_segments > 0);
    assert!(bk_rec.derived_segments > 0);

    // Confirm backup ciphertext leaks ZERO plaintext strings!
    assert!(
        !dir_contains_bytes(&backup_dir, b"obsidian cipher private alice ledger"),
        "encrypted backup MUST NOT contain plaintext"
    );
    assert!(
        !dir_contains_bytes(&backup_dir, b"ERASED_PURGE_CANARY_991188"),
        "encrypted backup MUST NOT contain purged plaintext"
    );

    // Inspect manifest
    let mf = inspect_backup_manifest(&backup_dir, &key).unwrap();
    assert_eq!(mf.backup_durable_lsn, bk_rec.backup_durable_lsn);
    assert!(mf.purged_pages >= 1);
    assert!(mf.deleted_pages >= 1);

    // Full clean-host atomic restore
    let res_full = restore_store_encrypted(
        &backup_dir,
        &restored_full,
        &key,
        &RestoreOptions {
            rebuild_indexes: false,
            verify_after_restore: true,
        },
    )
    .unwrap();
    assert!(res_full.rpo_zero_verified);
    assert!(res_full.fsync_ledger.all_pre_rename_fsyncs_completed);
    assert!(res_full.fsync_ledger.staging_dir_fsynced);
    assert!(res_full.fsync_ledger.parent_dir_fsynced);
    assert!(res_full.fsync_ledger.files_fsynced >= res_full.files_restored);
    verify_restored_semantics(
        &restored_full,
        pub_slot,
        priv_slot,
        demote_slot,
        soft_del_slot,
        durable_lsn,
    );

    // Authoritative-only disposable index rebuild (--rebuild-indexes)
    let res_reb = restore_store_encrypted(
        &backup_dir,
        &restored_rebuild,
        &key,
        &RestoreOptions {
            rebuild_indexes: true,
            verify_after_restore: true,
        },
    )
    .unwrap();
    assert!(res_reb.rpo_zero_verified);
    assert!(res_reb.derived_segments_skipped > 0);
    assert!(res_reb.derived_bm25_chunks_rebuilt > 0);
    assert!(res_reb.derived_csr_edges_rebuilt >= 2);
    assert!(res_reb.fsync_ledger.all_pre_rename_fsyncs_completed);
    assert!(res_reb.fsync_ledger.parent_dir_fsynced);
    verify_restored_semantics(
        &restored_rebuild,
        pub_slot,
        priv_slot,
        demote_slot,
        soft_del_slot,
        durable_lsn,
    );

    let _ = std::fs::remove_dir_all(&work);
}

/// Proves ALL 4 adversarial fail-closed negative restore invariants:
/// 1. Interrupted SIGKILL mid-restore -> 0 partial live target + clean retry cleans staging
/// 2. Incomplete archive (missing/truncated header, manifest, segment) -> fail-closed
/// 3. Corrupted archive (1-byte bitflip in header, checksum, manifest ct/tag, seg ct/tag) -> fail-closed
/// 4. Wrong key -> fail-closed with ZERO plaintext/staging written
#[test]
fn encrypted_restore_all_four_adversarial_fail_closed_tests() {
    let work = temp_dir("adversarial");
    let src_db = work.join("src_db");
    let backup_dir = work.join("backup_good");
    let (pub_slot, priv_slot, demote_slot, soft_del_slot, durable_lsn) = seed_rich_store(&src_db);

    let key = BackupKey::generate_random().unwrap();
    let wrong_key = BackupKey::generate_random().unwrap();
    let bk_rec = backup_store_encrypted(&src_db, &backup_dir, &key, &BackupOptions::default()).unwrap();
    assert!(bk_rec.segment_count >= 4);

    let key_file = work.join("key.bin");
    std::fs::write(&key_file, key.as_bytes()).unwrap();

    // --- Adversarial #4: WRONG KEY (zero staging created, zero plaintext exposure) ---
    let wrong_target = work.join("target_wrong_key");
    let err = restore_store_encrypted(&backup_dir, &wrong_target, &wrong_key, &RestoreOptions::default());
    assert!(err.is_err(), "wrong key MUST fail closed");
    assert!(!wrong_target.exists(), "wrong key MUST NOT create target");
    let leftover_wrong: Vec<_> = std::fs::read_dir(&work)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains("target_wrong_key"))
        .collect();
    assert!(
        leftover_wrong.is_empty(),
        "wrong key MUST leave zero staging files or plaintext exposure"
    );

    // --- Adversarial #2: INCOMPLETE ARCHIVE (missing/truncated header, manifest, segment) ---
    type MutateFn = fn(&Path);
    let incomplete_cases: &[(&str, MutateFn)] = &[
        ("missing_header", |d| {
            std::fs::remove_file(d.join("backup.header")).unwrap();
        }),
        ("truncated_header", |d| {
            let p = d.join("backup.header");
            let mut b = std::fs::read(&p).unwrap();
            b.truncate(40);
            std::fs::write(&p, b).unwrap();
        }),
        ("missing_manifest", |d| {
            std::fs::remove_file(d.join("manifest.enc")).unwrap();
        }),
        ("truncated_manifest", |d| {
            let p = d.join("manifest.enc");
            let mut b = std::fs::read(&p).unwrap();
            b.truncate(b.len() / 2);
            std::fs::write(&p, b).unwrap();
        }),
        ("missing_segment", |d| {
            std::fs::remove_file(d.join("seg_000000.enc")).unwrap();
        }),
        ("truncated_segment", |d| {
            let p = d.join("seg_000000.enc");
            let mut b = std::fs::read(&p).unwrap();
            b.truncate(b.len().saturating_sub(5));
            std::fs::write(&p, b).unwrap();
        }),
    ];
    for (name, mutate) in incomplete_cases {
        let bad_bk = work.join(format!("bk_{name}"));
        copy_dir_recursive(&backup_dir, &bad_bk);
        mutate(&bad_bk);
        let tgt = work.join(format!("tgt_{name}"));
        let res = restore_store_encrypted(&bad_bk, &tgt, &key, &RestoreOptions::default());
        assert!(res.is_err(), "incomplete case {name} MUST fail closed");
        assert!(!tgt.exists(), "incomplete case {name} MUST leave zero live target");
    }

    // --- Adversarial #3: CORRUPTED ARCHIVE (1-byte bitflip in header, checksum, manifest ct/tag, seg ct/tag) ---
    let flip_byte = |path: PathBuf, idx: usize| {
        let mut b = std::fs::read(&path).unwrap();
        let pos = idx.min(b.len().saturating_sub(1));
        b[pos] ^= 0x01;
        std::fs::write(&path, b).unwrap();
    };
    let corrupt_specs: Vec<(&str, &str, usize)> = vec![
        ("flip_header_magic", "backup.header", 0),
        ("flip_header_salt", "backup.header", 24),
        ("flip_header_manifest_sha", "backup.header", 80),
        ("flip_manifest_ct", "manifest.enc", 4),
        ("flip_manifest_tag", "manifest.enc", usize::MAX),
        ("flip_seg_ct", "seg_000000.enc", 6),
        ("flip_seg_tag", "seg_000000.enc", usize::MAX),
    ];
    for (name, fname, offset) in corrupt_specs {
        let bad_bk = work.join(format!("bk_{name}"));
        copy_dir_recursive(&backup_dir, &bad_bk);
        flip_byte(bad_bk.join(fname), offset);
        let tgt = work.join(format!("tgt_{name}"));
        let res = restore_store_encrypted(&bad_bk, &tgt, &key, &RestoreOptions::default());
        assert!(res.is_err(), "corrupted case {name} MUST fail closed");
        assert!(!tgt.exists(), "corrupted case {name} MUST leave zero live target");
        let staged: Vec<_> = std::fs::read_dir(&work)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(&format!("tgt_{name}.restore-staging.")))
            .collect();
        assert!(staged.is_empty(), "corrupted case {name} MUST clean up staging dir");
    }

    // --- Adversarial #1: INTERRUPTED SIGKILL MID-RESTORE (real OS SIGKILL on child process!) ---
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_gbrain-stage1"));
    let sigkill_target = work.join("tgt_sigkill");
    let mut child = Command::new(&bin)
        .args([
            "restore",
            "--backup",
            backup_dir.to_str().unwrap(),
            "--target",
            sigkill_target.to_str().unwrap(),
            "--key-file",
            key_file.to_str().unwrap(),
        ])
        .env("GBRAIN_RESTORE_FAILPOINT", "mid_restore")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn gbrain-stage1 restore child");

    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut hit_failpoint = false;
    while reader.read_line(&mut line).unwrap() > 0 {
        if line.contains("RESTORE_FAILPOINT_READY:mid_restore") {
            hit_failpoint = true;
            break;
        }
        line.clear();
    }
    assert!(hit_failpoint, "child restore must reach mid_restore failpoint");
    child.kill().expect("deliver OS SIGKILL to mid-restore child");
    let status = child.wait().unwrap();
    assert!(!status.success(), "SIGKILL child must exit non-zero");

    // Verify ZERO partial/corrupt live target exists after SIGKILL
    assert!(
        !sigkill_target.exists(),
        "SIGKILL mid-restore MUST leave ZERO partial live target"
    );
    let orphan_before: usize = std::fs::read_dir(&work)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("tgt_sigkill.restore-staging."))
        .count();
    assert_eq!(orphan_before, 1, "expected 1 isolated staging dir after SIGKILL");

    // Clean retry MUST clean up orphan staging dir and restore 100% cleanly!
    let retry_rec = restore_store_encrypted(
        &backup_dir,
        &sigkill_target,
        &key,
        &RestoreOptions::default(),
    )
    .expect("clean retry after SIGKILL must succeed");
    assert_eq!(retry_rec.stale_staging_cleaned, 1);
    assert!(retry_rec.rpo_zero_verified);
    let orphan_after: usize = std::fs::read_dir(&work)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("tgt_sigkill.restore-staging."))
        .count();
    assert_eq!(orphan_after, 0, "retry must leave ZERO orphan staging dirs");
    verify_restored_semantics(
        &sigkill_target,
        pub_slot,
        priv_slot,
        demote_slot,
        soft_del_slot,
        durable_lsn,
    );

    let _ = std::fs::remove_dir_all(&work);
}

/// Verifies COND-04 syscall-level proof via strace on Linux:
/// EVERY restored file AND EVERY created subdirectory AND staging dir receives explicit fsync(2)
/// BEFORE atomic rename/renameat/renameat2 into target, followed by explicit fsync(2) on parent dir!
#[cfg(target_os = "linux")]
#[test]
fn encrypted_restore_strace_proves_every_file_and_dir_fsynced_before_rename() {
    let strace_ok = Command::new("strace")
        .arg("--version")
        .status()
        .is_ok_and(|s| s.success());
    assert!(
        strace_ok,
        "strace must be installed on Linux so COND-04 fsync-before-rename proof cannot silently skip"
    );
    let work = temp_dir("strace_fsync");
    let src_db = work.join("src_db");
    let backup_dir = work.join("backup");
    let target_dir = work.join("target_restored");
    let key_file = work.join("key.bin");
    let trace_file = work.join("restore_strace.log");

    seed_rich_store(&src_db);
    let key = BackupKey::generate_random().unwrap();
    std::fs::write(&key_file, key.as_bytes()).unwrap();
    backup_store_encrypted(&src_db, &backup_dir, &key, &BackupOptions::default()).unwrap();

    let bin = PathBuf::from(env!("CARGO_BIN_EXE_gbrain-stage1"));
    let out = Command::new("strace")
        .args([
            "-f",
            "-y",
            "-e",
            "trace=fsync,fdatasync,rename,renameat,renameat2",
            "-o",
            trace_file.to_str().unwrap(),
            bin.to_str().unwrap(),
            "restore",
            "--backup",
            backup_dir.to_str().unwrap(),
            "--target",
            target_dir.to_str().unwrap(),
            "--key-file",
            key_file.to_str().unwrap(),
            "--no-verify",
        ])
        .output()
        .expect("run strace on gbrain-stage1 restore");
    assert!(
        out.status.success(),
        "strace restore failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let trace = std::fs::read_to_string(&trace_file).unwrap();
    let lines: Vec<&str> = trace.lines().collect();

    let rename_idx = lines
        .iter()
        .position(|l| {
            (l.contains("rename(") || l.contains("renameat(") || l.contains("renameat2("))
                && l.contains("target_restored.restore-staging.")
                && l.contains("target_restored")
        })
        .expect("strace MUST record atomic rename from staging dir to target_restored");

    let mut pre_rename_fsync_paths = Vec::new();
    for line in &lines[..rename_idx] {
        if line.contains("fsync(")
            && let Some(start) = line.find('<')
            && let Some(end) = line[start + 1..].find('>')
        {
            pre_rename_fsync_paths.push(line[start + 1..start + 1 + end].to_string());
        }
    }

    let mut expected_rel_files = Vec::new();
    let mut expected_rel_dirs = Vec::new();
    fn collect_rel(base: &Path, cur: &Path, files: &mut Vec<String>, dirs: &mut Vec<String>) {
        for entry in std::fs::read_dir(cur).unwrap() {
            let p = entry.unwrap().path();
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().into_owned();
            if p.is_dir() {
                dirs.push(rel);
                collect_rel(base, &p, files, dirs);
            } else {
                files.push(rel);
            }
        }
    }
    collect_rel(&target_dir, &target_dir, &mut expected_rel_files, &mut expected_rel_dirs);
    assert!(!expected_rel_files.is_empty());

    for rel in &expected_rel_files {
        let suffix = format!("/{rel}");
        assert!(
            pre_rename_fsync_paths
                .iter()
                .any(|p| p.contains("target_restored.restore-staging.") && p.ends_with(&suffix)),
            "COND-04 violation: restored file {rel} was NOT fsync()ed before atomic rename! trace paths={pre_rename_fsync_paths:?}"
        );
    }
    for rel in &expected_rel_dirs {
        let suffix = format!("/{rel}");
        assert!(
            pre_rename_fsync_paths
                .iter()
                .any(|p| p.contains("target_restored.restore-staging.") && p.ends_with(&suffix)),
            "COND-04 violation: restored subdir {rel} was NOT fsync()ed before atomic rename!"
        );
    }
    assert!(
        pre_rename_fsync_paths.iter().any(|p| {
            p.split('/')
                .next_back()
                .is_some_and(|n| n.starts_with("target_restored.restore-staging."))
        }),
        "COND-04 violation: staging root dir was NOT fsync()ed before rename!"
    );

    let work_str = work.to_str().unwrap();
    let parent_fsync_after = lines[rename_idx + 1..]
        .iter()
        .any(|l| l.contains("fsync(") && l.contains(&format!("<{work_str}>")));
    assert!(
        parent_fsync_after,
        "COND-04 violation: target parent dir {work_str} was NOT fsync()ed AFTER atomic rename!"
    );

    let _ = std::fs::remove_dir_all(&work);
}

/// Permanent Bucket C regression caught live by the #286140 independent expected-state model:
/// purging an uncheckpointed slot k < max_slot (or re-purging an already-purged slot) previously
/// read an all-zero FixedPageMeta with slug_offset=0 and zeroed slug_pool.bin[0], silently wiping
/// slot 0's slug so --rebuild-indexes dropped slot 0 from slug_hash.bin!
#[test]
fn purge_uncheckpointed_middle_slot_and_double_purge_preserves_slot0_across_rebuild_restore() {
    let work = temp_dir("gate3_286140_slot0_purge_reg");
    let db = work.join("db");
    let bk = work.join("bk");
    let tgt = work.join("restored_rebuild");
    let key = BackupKey::generate_random().unwrap();

    let eng = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default()).unwrap();
    let (s0, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "alpha-slot0".into(),
            title: "Alpha Slot Zero".into(),
            page_type: "note".into(),
            body: "authoritative slot0 body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "authoritative slot0 body".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    let (s1, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "beta-slot1".into(),
            title: "Beta".into(),
            page_type: "note".into(),
            body: "beta body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "beta body".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    let (s2, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "purge-slot2".into(),
            title: "Purge Target".into(),
            page_type: "note".into(),
            body: "PURGE_SLOT2_CANARY_XYZ".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "PURGE_SLOT2_CANARY_XYZ".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    let (s3, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "gamma-slot3".into(),
            title: "Gamma".into(),
            page_type: "note".into(),
            body: "gamma body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "gamma body".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    assert_eq!((s0, s1, s2, s3), (0, 1, 2, 3));

    eng.purge_page(s2, None).unwrap();
    eng.purge_page(s2, None).unwrap();

    let p0_before = eng.get_page("alpha-slot0", None).unwrap().expect("slot 0 must remain readable");
    assert_eq!(p0_before.slug, "alpha-slot0");

    drop(eng);
    backup_store_encrypted(&db, &bk, &key, &BackupOptions::default()).unwrap();

    let receipt = restore_store_encrypted(
        &bk,
        &tgt,
        &key,
        &RestoreOptions {
            rebuild_indexes: true,
            verify_after_restore: true,
        },
    )
    .unwrap();
    assert!(receipt.rpo_zero_verified);

    let reopened = IntegratedEngine::open_or_create(&tgt, EngineOpenConfig::default()).unwrap();
    let p0 = reopened
        .get_page("alpha-slot0", Some("world"))
        .unwrap()
        .expect("slot 0 MUST survive uncheckpointed middle-slot purge + --rebuild-indexes restore");
    assert_eq!(p0.slug, "alpha-slot0");
    assert_eq!(p0.body, "authoritative slot0 body");
    assert!(reopened.get_page("purge-slot2", None).unwrap().is_none());
    let _ = std::fs::remove_dir_all(&work);
}
