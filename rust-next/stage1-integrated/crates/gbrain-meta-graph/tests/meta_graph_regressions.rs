#![forbid(unsafe_code)]

use gbrain_contract::{
    CascadePolicy, ConsistentSnapshot, ContractError, DependentFamily, LinkDeleteSelector,
    LinkIdentity, LinkKind, LinkSourceFilter, LinkTypeFilter, Lsn, TableClass, WalAclPolicyOverride,
    WalOp, WalTailMask, WalWithdrawalEntry,
};
use gbrain_meta_graph::{
    AclPolicyRule, DemandMetaStore, DemandRoaringIndex, FLAG_PUBLIC_WORLD, FactStore,
    MetaBuildEntry, PAGE_DEPENDENT_TABLES, PackedCsrGraph, Policy5AclCache, RoaringBuildInput,
    SYSTEM_TABLES, active_slug_hash_path, descriptor_for_family, fact_fingerprint_v1,
    fact_fingerprint_v2, merge_blocking_tables, page_dependent_tables_by_class,
    total_page_fk_columns,
};
use roaring::RoaringBitmap;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

fn unique_tmp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "gbrain-mg-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn empty_snap() -> ConsistentSnapshot {
    ConsistentSnapshot {
        checkpoint_lsn: Lsn::ZERO,
        durable_lsn: Lsn(1),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: WalTailMask::default(),
    }
}

fn sample_put_op(dense_slot: u32, acl_ref: u32, is_public_world: bool) -> WalOp {
    WalOp::PutPage {
        page_id: u64::from(dense_slot) + 1,
        dense_slot,
        source_id: "default".into(),
        slug: format!("pages/slot-{dense_slot}"),
        title: format!("Page {dense_slot}"),
        page_type: "note".into(),
        body: format!("body for slot {dense_slot}"),
        acl_ref,
        is_public_world,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_000,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    }
}

#[test]
fn acl_bare_member_normalization_non_numeric_revoke_and_tail_override() {
    let dir = unique_tmp_dir("acl-norm");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(1);
    input.live_pages.insert(2);
    input.live_pages.insert(3);
    input.public_pages.insert(1);
    input.public_pages.insert(3);
    input.by_acl.entry(0).or_default().insert(1);
    input.by_acl.entry(10).or_default().insert(2);
    input.by_acl.entry(20).or_default().insert(3);
    let roaring = DemandRoaringIndex::build(&dir, &input).unwrap();

    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 10,
        is_public_world: false,
        allowed_principals: BTreeSet::new(),
    });
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 20,
        is_public_world: true,
        allowed_principals: BTreeSet::new(),
    });
    acl.grant_principal("alice-example", 10);

    // 1. Bare and member:-prefixed queries both see slot 2 (and warm cache).
    let snap0 = empty_snap();
    let bm_bare = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap0)
        .unwrap();
    let bm_pref = acl
        .allowed_pages(Some("member:alice-example"), &roaring, &snap0)
        .unwrap();
    assert!(bm_bare.contains(1) && bm_bare.contains(2) && bm_bare.contains(3));
    assert_eq!(bm_bare, bm_pref);

    // 2. WAL tail acl_policy_overrides demoting acl_ref=20 must mask slot 3 immediately.
    let mut snap_demote = empty_snap();
    snap_demote.wal_tail_mask.acl_policy_overrides.insert(
        20,
        WalAclPolicyOverride {
            is_public_world: false,
            policy_json: "{}".into(),
            lsn: Lsn(2),
        },
    );
    let bm_demoted = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap_demote)
        .unwrap();
    assert!(!bm_demoted.contains(3), "acl_policy_overrides demotion must mask slot 3");
    assert!(bm_demoted.contains(2));

    // 3. Non-numeric revoked_rule_id in WalOp::RevokeGrant must fail closed to global revoke
    //    across BOTH bare and member: aliases and survive persist + reopen!
    acl.apply_wal_op(&WalOp::RevokeGrant {
        principal_id: "member:alice-example".into(),
        revoked_rule_id: Some("non-numeric-rule-uuid".into()),
        new_caller_grant_epoch: 1,
        revoked_at_us: 1_700_000_000_000_010,
    });
    assert!(acl.is_principal_revoked("alice-example", &snap0));
    assert!(acl.is_principal_revoked("member:alice-example", &snap0));
    let bm_revoked_bare = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap0)
        .unwrap();
    let bm_revoked_pref = acl
        .allowed_pages(Some("member:alice-example"), &roaring, &snap0)
        .unwrap();
    assert!(!bm_revoked_bare.contains(2), "revoked bare principal must lose non-public slot 2");
    assert!(!bm_revoked_pref.contains(2), "revoked member: principal must lose non-public slot 2");
    assert!(
        acl.allowed_non_public_pages("alice-example", &roaring, &snap0)
            .unwrap()
            .is_empty()
    );

    acl.persist(0, 1).unwrap();
    let acl2 = Policy5AclCache::open_or_empty(&dir).unwrap();
    assert!(acl2.is_principal_revoked("alice-example", &snap0));
    assert!(
        !acl2
            .allowed_pages(Some("alice-example"), &roaring, &snap0)
            .unwrap()
            .contains(2)
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn roaring_public_pages_arc_caching_and_type_source_removal_deltas() {
    let dir = unique_tmp_dir("roaring-deltas");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(1);
    input.live_pages.insert(2);
    input.public_pages.insert(1);
    input.by_type.entry(10).or_default().insert(1);
    input.by_source.entry(100).or_default().insert(1);
    let idx = DemandRoaringIndex::build(&dir, &input).unwrap();

    // 1. public_pages_arc caches Arc across reads at the same dirty_gen and invalidates on write.
    let p1 = idx.public_pages_arc().unwrap();
    let p2 = idx.public_pages_arc().unwrap();
    assert!(Arc::ptr_eq(&p1, &p2));
    assert!(p1.contains(1) && !p1.contains(2));

    // Update slot 1 in place from type 10 -> type 20 and source 100 -> source 200, plus make slot 2 public.
    idx.apply_wal_op(&sample_put_op(1, 0, true), Some(20), Some(200))
        .unwrap();
    idx.apply_wal_op(&sample_put_op(2, 0, true), Some(10), Some(100))
        .unwrap();

    let p3 = idx.public_pages_arc().unwrap();
    assert!(!Arc::ptr_eq(&p1, &p3));
    assert!(p3.contains(1) && p3.contains(2));

    // Old disk type=10 and source=100 must no longer contain slot 1!
    assert!(!idx.by_type(10).unwrap().contains(1));
    assert!(idx.by_type(20).unwrap().contains(1));
    assert!(idx.by_type(10).unwrap().contains(2));
    assert!(!idx.by_source(100).unwrap().contains(1));
    assert!(idx.by_source(200).unwrap().contains(1));

    // Deleting slot 2 removes it from by_type and by_source too.
    idx.apply_wal_op(
        &WalOp::DeletePage {
            page_id: 3,
            dense_slot: 2,
            deleted_at_us: 1_700_000_000_000_050,
            request_id: None,
        },
        None,
        None,
    )
    .unwrap();
    assert!(!idx.by_type(10).unwrap().contains(2));
    assert!(!idx.by_source(100).unwrap().contains(2));

    // Persist + reopen must preserve type/source removal deltas (GBRDEL02).
    idx.persist_acl_and_live_updates().unwrap();
    let idx2 = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    assert!(!idx2.by_type(10).unwrap().contains(1));
    assert!(idx2.by_type(20).unwrap().contains(1));
    assert!(!idx2.by_source(100).unwrap().contains(1));
    assert!(idx2.by_source(200).unwrap().contains(1));
    assert!(!idx2.by_type(10).unwrap().contains(2));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_generation_atomic_swap_and_versioned_slug_hash() {
    let dir = unique_tmp_dir("meta-gen-atomic");
    let entries: Vec<MetaBuildEntry> = (0..16_u32)
        .map(|slot| MetaBuildEntry {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            revision: 1,
            effective_date_us: 1_700_000_000_000_000,
            deleted_at_us: 0,
            acl_ref: 0,
            first_chunk_id: 0,
            type_id: 0,
            source_id: 0,
            chunk_count: 0,
            flags: FLAG_PUBLIC_WORLD,
            slug: format!("notes/item-{slot:02}"),
            title: format!("Item {slot:02}"),
            body: format!("Unique body payload for item {slot:02}"),
        })
        .collect();
    let mut type_names = HashMap::new();
    type_names.insert("note".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);

    let store = Arc::new(
        DemandMetaStore::build_from_entries(&dir, &entries, &type_names, &source_names).unwrap(),
    );

    assert!(
        dir.join("slug_hash.gen0.bin").exists(),
        "initial build_from_entries must materialize slug_hash.gen0.bin"
    );

    // Concurrent readers continuously lookup surviving slugs + read bodies while purges swap generations.
    let done = Arc::new(AtomicBool::new(false));
    let reader_store = Arc::clone(&store);
    let reader_done = Arc::clone(&done);
    let reader = std::thread::spawn(move || {
        let snap = empty_snap();
        while !reader_done.load(Ordering::Acquire) {
            for s in 8..16_u32 {
                let slug = format!("notes/item-{s:02}");
                let found = reader_store
                    .lookup_slug(&slug)
                    .expect("lookup_slug must never error during atomic generation swap");
                assert_eq!(found, Some(s));
                let pv = reader_store
                    .get_page_by_slot(s, &snap)
                    .expect("get_page_by_slot must never corrupt LZ4 during swap")
                    .expect("surviving slot must remain readable");
                assert_eq!(pv.slug, slug);
                assert!(pv.body.contains(&format!("item {s:02}")));
            }
        }
    });

    for victim in 0..8_u32 {
        store.physical_purge_slot(victim).unwrap();
    }
    done.store(true, Ordering::Release);
    reader.join().unwrap();

    // Verify versioned slug_hash.gen8.bin is referenced by meta_gen.json and legacy slug_hash.bin is removed.
    let active_sh = active_slug_hash_path(&dir).unwrap();
    assert!(
        active_sh
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n == "slug_hash.gen8.bin"),
        "expected versioned slug_hash.gen8.bin, got {}",
        active_sh.display()
    );
    assert!(active_sh.exists());
    assert!(!dir.join("slug_hash.bin").exists());
    for old_gen in 0..8_u64 {
        assert!(
            !dir.join(format!("slug_hash.gen{old_gen}.bin")).exists(),
            "superseded slug_hash.gen{old_gen}.bin must be removed after swap"
        );
    }

    // Reopen cleanly from meta_gen.json and verify purged vs surviving pages.
    drop(store);
    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    let snap = empty_snap();
    for victim in 0..8_u32 {
        assert_eq!(
            reopened
                .lookup_slug(&format!("notes/item-{victim:02}"))
                .unwrap(),
            None
        );
        assert!(reopened.get_page_by_slot(victim, &snap).unwrap().is_none());
    }
    for survivor in 8..16_u32 {
        assert_eq!(
            reopened
                .lookup_slug(&format!("notes/item-{survivor:02}"))
                .unwrap(),
            Some(survivor)
        );
        let pv = reopened.get_page_by_slot(survivor, &snap).unwrap().unwrap();
        assert_eq!(pv.body, format!("Unique body payload for item {survivor:02}"));
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn facts_purge_supports_v1_and_legacy_prefix_tombstones() {
    let dir = unique_tmp_dir("facts-purge-v1");
    let store = FactStore::open_or_empty(&dir).unwrap();
    let claim = "Beta Corp ships modular storage engines.";
    store.insert_fact(
        1,
        "default",
        Some("beta-corp".into()),
        Some("companies/beta-corp".into()),
        Some(5),
        claim,
        1024,
        1,
    );
    let fp1 = fact_fingerprint_v1(claim);
    let fp2 = fact_fingerprint_v2(claim);
    let p16 = format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        fp1[0], fp1[1], fp1[2], fp1[3], fp1[4], fp1[5], fp1[6], fp1[7]
    );

    // 1. WAL tail PurgeFact carrying legacy_prefix_16hex suppresses the fact immediately.
    let mut snap = empty_snap();
    snap.wal_tail_mask.fact_tombstones.push(WalWithdrawalEntry {
        source_id: "default".into(),
        subject: Some("beta-corp".into()),
        fingerprint_v2: [0_u8; 32],
        fingerprint_v1: None,
        legacy_prefix_16hex: Some(p16.clone()),
        is_purge: true,
        lsn: Lsn(2),
    });
    let mut allow = RoaringBitmap::new();
    allow.insert(5);
    assert!(store.lexical_search("modular", &snap, Some(&allow)).is_empty());

    // 2. Applying PurgeFact with mismatched v2 but matching fingerprint_v1 physically purges the record.
    store.apply_wal_op(&WalOp::PurgeFact {
        source_id: "default".into(),
        subject: Some("beta-corp".into()),
        fingerprint_v2: [0xEE; 32],
        fingerprint_v1: Some(fp1),
        legacy_prefix_16hex: None,
        purged_at_us: 1_700_000_000_100,
        request_id: None,
    });
    assert_ne!(fp2, [0xEE; 32]);
    assert!(store.lexical_search("modular", &empty_snap(), Some(&allow)).is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn csr_2d_link_identity_provenance_refcounting_and_persistence() {
    let dir = unique_tmp_dir("csr-2d-links");
    let graph = PackedCsrGraph::open_or_empty(&dir).unwrap();
    let snap = empty_snap();

    let l_manual = LinkIdentity::new(1, 2, "relates_to", "manual").unwrap();
    let l_auto = LinkIdentity::new(1, 2, "relates_to", "auto").unwrap();
    let l_untyped_auto = LinkIdentity::new(1, 2, "", "auto").unwrap();
    let l_typed_other = LinkIdentity::new(1, 2, "works_at", "auto").unwrap();

    assert!(graph.add_link(l_manual.clone()));
    assert!(!graph.add_link(l_manual.clone()), "duplicate LinkIdentity must be idempotent");
    assert!(graph.add_link(l_auto.clone()));
    assert!(graph.add_link(l_untyped_auto.clone()));
    assert!(graph.add_link(l_typed_other.clone()));

    assert_eq!(graph.provenance_refcount(1, 2, LinkKind::RelatesTo), 2);
    assert_eq!(graph.provenance_refcount(1, 2, LinkKind::Other), 2);

    // 1. Raw boundary rejects whitespace link_type, empty provenance, and unconfirmed bulk deletion.
    assert!(matches!(
        graph.remove_links_raw(1, 2, Some("   "), Some("auto"), false),
        Err(ContractError::InvalidArgument(_))
    ));
    assert!(matches!(
        graph.remove_links_raw(1, 2, Some("relates_to"), Some(""), false),
        Err(ContractError::InvalidArgument(_))
    ));
    assert!(matches!(
        graph.remove_links_raw(1, 2, None, None, false),
        Err(ContractError::InvalidArgument(_))
    ));

    // 2. Removing untyped "" from provenance "auto" removes ONLY the untyped link, leaving typed links
    //    intact and decrementing LinkKind::Other refcount 2 -> 1 (CSR edge remains alive for "works_at").
    let sel_untyped_auto = LinkDeleteSelector::untyped_with_provenance("auto").unwrap();
    assert_eq!(graph.remove_links(1, 2, &sel_untyped_auto), 1);
    assert_eq!(graph.provenance_refcount(1, 2, LinkKind::RelatesTo), 2);
    assert_eq!(graph.provenance_refcount(1, 2, LinkKind::Other), 1);
    assert_eq!(
        graph
            .outlinks(1, Some(LinkKind::Other), &snap)
            .unwrap()
            .len(),
        1
    );

    // 3. Removing ("relates_to", "auto") decrements refcount 2 -> 1 and KEEPS the CSR RelatesTo edge alive!
    let sel_rel_auto = LinkDeleteSelector::exact("relates_to", "auto").unwrap();
    assert_eq!(graph.remove_links(1, 2, &sel_rel_auto), 1);
    assert_eq!(graph.provenance_refcount(1, 2, LinkKind::RelatesTo), 1);
    let rel_edges = graph.outlinks(1, Some(LinkKind::RelatesTo), &snap).unwrap();
    assert_eq!(rel_edges.len(), 1);
    assert_eq!(rel_edges[0].neighbor, 2);

    // 4. Persist + reopen must preserve exact LinkIdentity entries and CSR provenance refcounts.
    graph.persist_deltas().unwrap();
    drop(graph);
    let graph2 = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert_eq!(graph2.provenance_refcount(1, 2, LinkKind::RelatesTo), 1);
    assert_eq!(graph2.provenance_refcount(1, 2, LinkKind::Other), 1);
    assert_eq!(
        graph2
            .links_between(1, 2, &LinkDeleteSelector::all_between_pair())
            .len(),
        2
    );

    // 5. Removing the final provenance ("relates_to", "manual") drops refcount 1 -> 0 and removes the CSR edge.
    let removed = graph2
        .remove_links_raw(1, 2, Some("relates_to"), Some("manual"), false)
        .unwrap();
    assert_eq!(removed, 1);
    assert_eq!(graph2.provenance_refcount(1, 2, LinkKind::RelatesTo), 0);
    assert!(
        graph2
            .outlinks(1, Some(LinkKind::RelatesTo), &snap)
            .unwrap()
            .is_empty()
    );
    // Sibling ("works_at", "auto") remains untouched.
    let remaining = graph2.links_between(
        1,
        2,
        &LinkDeleteSelector {
            link_type: LinkTypeFilter::AllTypes,
            provenance: LinkSourceFilter::AnySource,
        },
    );
    assert_eq!(remaining, vec![l_typed_other]);

    // 6. mark_slot_purged removes all provenance rows touching the purged slot.
    graph2.mark_slot_purged(2);
    assert!(
        graph2
            .links_between(1, 2, &LinkDeleteSelector::all_between_pair())
            .is_empty()
    );
    assert_eq!(graph2.provenance_refcount(1, 2, LinkKind::Other), 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn schema_registry_bijection_matches_pg16_page_fk_surface() {
    // 1. Exhaustive 1-to-1 bijection between DependentFamily::ALL and PAGE_DEPENDENT_TABLES.
    assert_eq!(DependentFamily::ALL.len(), 31);
    assert_eq!(PAGE_DEPENDENT_TABLES.len(), DependentFamily::ALL.len());

    let mut seen_families = HashSet::new();
    let mut seen_names = HashSet::new();
    for desc in PAGE_DEPENDENT_TABLES {
        assert!(
            seen_families.insert(desc.family),
            "duplicate family in PAGE_DEPENDENT_TABLES: {:?}",
            desc.family
        );
        assert!(
            seen_names.insert(desc.table_name),
            "duplicate table name in PAGE_DEPENDENT_TABLES: {}",
            desc.table_name
        );
        assert_eq!(descriptor_for_family(desc.family), desc);
    }
    for &fam in DependentFamily::ALL {
        assert!(
            seen_families.contains(&fam),
            "DependentFamily::{fam:?} missing from PAGE_DEPENDENT_TABLES"
        );
    }

    // 2. Exact PG16 schema v358 counts: 30 FK-bearing tables across 39 FK columns (+ facts = 31 families).
    let fk_bearing_tables = PAGE_DEPENDENT_TABLES
        .iter()
        .filter(|d| !d.fk_columns.is_empty())
        .count();
    assert_eq!(fk_bearing_tables, 30);
    assert_eq!(total_page_fk_columns(), 39);

    let durable = page_dependent_tables_by_class(TableClass::DurablePrimary);
    let derived = page_dependent_tables_by_class(TableClass::DerivedCache);
    assert_eq!(durable.len(), 18); // 17 FK tables (26 FKs) + facts
    assert_eq!(derived.len(), 13); // 13 FK tables (13 FKs)
    let durable_fks: usize = durable.iter().map(|d| d.fk_columns.len()).sum();
    let derived_fks: usize = derived.iter().map(|d| d.fk_columns.len()).sum();
    assert_eq!(durable_fks, 26);
    assert_eq!(derived_fks, 13);

    // 3. page_label_guards blocks merges; all derived tables are RebuildableIndex.
    let blockers = merge_blocking_tables();
    assert_eq!(blockers.len(), 1);
    assert_eq!(blockers[0].table_name, "page_label_guards");
    assert_eq!(blockers[0].policy, CascadePolicy::BlockMergeIfPresent);
    assert!(
        derived
            .iter()
            .all(|d| d.policy == CascadePolicy::RebuildableIndex)
    );

    // 4. System tables are non-empty and disjoint from page-dependent tables.
    assert!(!SYSTEM_TABLES.is_empty());
    for sys in SYSTEM_TABLES {
        assert!(!seen_names.contains(sys.table_name));
    }
}

#[test]
fn csr_compact_contraction_preserves_concurrent_link_mutations() {
    let dir = unique_tmp_dir("csr-concurrent-compact");
    let csr = Arc::new(PackedCsrGraph::build(&dir, 64, &[(1, 2, LinkKind::Mention)]).unwrap());
    let snap = empty_snap();

    let stop = Arc::new(AtomicBool::new(false));
    let mut expected_dsts = Vec::new();
    let writer_csr = Arc::clone(&csr);
    let writer_stop = Arc::clone(&stop);
    let writer = std::thread::spawn(move || {
        let mut added = Vec::new();
        for step in 0..80_u32 {
            let dst = 10 + (step % 40);
            let prov = format!("writer-{step}");
            let id = LinkIdentity::new(3, dst, "mention", prov).unwrap();
            assert!(writer_csr.add_link(id));
            added.push(dst);
            if step % 10 == 0 {
                std::thread::yield_now();
            }
        }
        writer_stop.store(true, Ordering::Release);
        added
    });

    while !stop.load(Ordering::Acquire) {
        csr.compact_contraction(64).unwrap();
        std::thread::yield_now();
    }
    expected_dsts.extend(writer.join().unwrap());
    expected_dsts.sort_unstable();
    expected_dsts.dedup();

    // Every concurrently added link must survive compaction both live and after reopen.
    let live_out: HashSet<u32> = csr
        .outlinks(3, Some(LinkKind::Mention), &snap)
        .unwrap()
        .into_iter()
        .map(|e| e.neighbor)
        .collect();
    for dst in &expected_dsts {
        assert!(
            live_out.contains(dst),
            "concurrently added edge 3->{dst} lost during compact_contraction"
        );
    }

    csr.persist_deltas().unwrap();
    let reopened = PackedCsrGraph::open_or_empty(&dir).unwrap();
    let reopened_out: HashSet<u32> = reopened
        .outlinks(3, Some(LinkKind::Mention), &snap)
        .unwrap()
        .into_iter()
        .map(|e| e.neighbor)
        .collect();
    for dst in &expected_dsts {
        assert!(
            reopened_out.contains(dst),
            "concurrently added edge 3->{dst} missing after reopen"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn renamed_page_old_disk_slug_does_not_resolve_before_or_after_checkpoint_and_reopen() {
    let dir = unique_tmp_dir("meta-rename-slug");
    let entries = vec![MetaBuildEntry {
        dense_slot: 1,
        page_id: 10,
        revision: 1,
        effective_date_us: 1_700_000_000_000_000,
        deleted_at_us: 0,
        acl_ref: 0,
        first_chunk_id: 0,
        type_id: 0,
        source_id: 0,
        chunk_count: 0,
        flags: FLAG_PUBLIC_WORLD,
        slug: "notes/old".into(),
        title: "Old Title".into(),
        body: "original body".into(),
    }];
    let mut type_names = HashMap::new();
    type_names.insert("note".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);
    let store =
        DemandMetaStore::build_from_entries(&dir, &entries, &type_names, &source_names).unwrap();
    assert_eq!(store.lookup_slug_in_source("default", "notes/old").unwrap(), Some(1));
    assert_eq!(store.lookup_slug("notes/old").unwrap(), Some(1));

    // Rename dense_slot 1 from notes/old -> notes/new.
    let rename_op = WalOp::PutPage {
        page_id: 10,
        dense_slot: 1,
        source_id: "default".into(),
        slug: "notes/new".into(),
        title: "New Title".into(),
        page_type: "note".into(),
        body: "renamed body".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_001,
        revision: 2,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    };
    store.apply_wal_op(&rename_op);

    // Immediately after overlay rename, old disk slug must NOT resolve.
    assert_eq!(store.lookup_slug_in_source("default", "notes/old").unwrap(), None);
    assert_eq!(store.lookup_slug("notes/old").unwrap(), None);
    assert_eq!(store.lookup_slug_in_source("default", "notes/new").unwrap(), Some(1));
    assert_eq!(store.lookup_slug("notes/new").unwrap(), Some(1));

    // Persist via checkpoint_flush (in-place fixed_meta update without slug_hash rebuild) and reopen.
    let fs = gbrain_wal::OsDurableFs::new(&dir).unwrap();
    store.checkpoint_flush(&fs).unwrap();
    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    assert_eq!(
        reopened.lookup_slug_in_source("default", "notes/old").unwrap(),
        None,
        "stale disk hash entry for notes/old must not resolve after checkpoint_flush + reopen"
    );
    assert_eq!(
        reopened.lookup_slug("notes/old").unwrap(),
        None,
        "lookup_slug must not return renamed slot for stale disk hash entry"
    );
    assert_eq!(reopened.lookup_slug_in_source("default", "notes/new").unwrap(), Some(1));
    assert_eq!(reopened.lookup_slug("notes/new").unwrap(), Some(1));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn acl_tail_policy_json_regrants_cache_isolation_and_roaring_invariants() {
    let dir = unique_tmp_dir("acl-tail-policy-json");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(1);
    input.live_pages.insert(2);
    input.live_pages.insert(3);
    input.quarantined_pages.insert(3);
    input.by_acl.entry(20).or_default().insert(1);
    input.by_acl.entry(30).or_default().insert(2);
    input.by_acl.entry(0).or_default().insert(3);
    input.by_acl.entry(40).or_default().insert(4);
    input.page_chunk_ranges = vec![
        gbrain_meta_graph::PageChunkRange::default(),
        gbrain_meta_graph::PageChunkRange { first_chunk_id: 100, chunk_count: 2, flags: 0 },
        gbrain_meta_graph::PageChunkRange { first_chunk_id: 200, chunk_count: 1, flags: 0 },
        gbrain_meta_graph::PageChunkRange { first_chunk_id: 300, chunk_count: 1, flags: 0 },
        gbrain_meta_graph::PageChunkRange { first_chunk_id: 400, chunk_count: 1, flags: 0 },
    ];
    let roaring = DemandRoaringIndex::build(&dir, &input).unwrap();

    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    let mut initial_principals = BTreeSet::new();
    initial_principals.insert("alice-example".to_string());
    initial_principals.insert("bob-example".to_string());
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 20,
        is_public_world: false,
        allowed_principals: initial_principals.clone(),
    });
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 30,
        is_public_world: false,
        allowed_principals: initial_principals,
    });

    // 1. WAL-tail UpdatePolicy removes alice-example from acl_ref=20 via policy_json before apply_wal_op.
    let mut only_bob = BTreeSet::new();
    only_bob.insert("bob-example".to_string());
    let updated_json = serde_json::to_string(&AclPolicyRule {
        acl_ref: 20,
        is_public_world: false,
        allowed_principals: only_bob,
    })
    .unwrap();
    let mut snap_policy_tighten = empty_snap();
    snap_policy_tighten.policy_epoch = 1;
    snap_policy_tighten.wal_tail_mask.acl_policy_overrides.insert(
        20,
        WalAclPolicyOverride {
            policy_json: updated_json,
            is_public_world: false,
            lsn: Lsn(5),
        },
    );
    assert!(
        !acl.allowed_pages(Some("alice-example"), &roaring, &snap_policy_tighten)
            .unwrap()
            .contains(1)
    );
    assert!(
        !acl.allowed_non_public_pages("alice-example", &roaring, &snap_policy_tighten)
            .unwrap()
            .contains(1)
    );
    assert!(
        acl.allowed_pages(Some("bob-example"), &roaring, &snap_policy_tighten)
            .unwrap()
            .contains(1)
    );

    // 2. Blanket revoke followed by single-rule regrant in the same WAL tail grants ONLY acl_ref=20.
    let mut snap_regrant = empty_snap();
    snap_regrant.caller_grant_epoch = 6;
    snap_regrant
        .wal_tail_mask
        .revoked_principals
        .insert("alice-example".to_string(), 5);
    snap_regrant
        .wal_tail_mask
        .revoked_principals
        .insert("member:alice-example".to_string(), 5);
    snap_regrant
        .wal_tail_mask
        .regranted_rule_grants
        .insert(("alice-example".to_string(), 20), 6);
    snap_regrant
        .wal_tail_mask
        .regranted_rule_grants
        .insert(("member:alice-example".to_string(), 20), 6);
    let allowed_rg = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap_regrant)
        .unwrap();
    assert!(allowed_rg.contains(1), "regranted acl_ref=20 must be readable");
    assert!(!allowed_rg.contains(2), "un-regranted acl_ref=30 must stay denied");
    let non_pub_rg = acl
        .allowed_non_public_pages("alice-example", &roaring, &snap_regrant)
        .unwrap();
    assert!(non_pub_rg.contains(1));
    assert!(!non_pub_rg.contains(2));

    // 3. Snapshot with deleted_or_purged_slots must NOT poison Policy5AclCache for an older snapshot.
    let mut snap_with_del = empty_snap();
    snap_with_del.wal_tail_mask.deleted_or_purged_slots.insert(1);
    let after_del = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap_with_del)
        .unwrap();
    assert!(!after_del.contains(1));
    let older_snap = empty_snap();
    let older_allowed = acl
        .allowed_pages(Some("alice-example"), &roaring, &older_snap)
        .unwrap();
    assert!(
        older_allowed.contains(1),
        "older snapshot must still see slot 1 (no cache poisoning from deleted_or_purged_slots)"
    );

    // 4. Un-quarantining disk slot 3 via PutPage makes it live again, and empty chunks clears overlay range.
    assert!(!roaring.live_pages(&older_snap).unwrap().contains(3));
    roaring.apply_wal_op(
        &WalOp::PutPage {
            page_id: 3,
            dense_slot: 3,
            source_id: "default".into(),
            slug: "slot-3".into(),
            title: "Slot 3".into(),
            page_type: "note".into(),
            body: "unquarantined".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 1,
            revision: 2,
            chunks: vec![],
            edge_deltas: vec![],
            request_id: None,
            payload_sha256: None,
        },
        Some(1),
        Some(1),
    )
    .unwrap();
    assert!(
        roaring.live_pages(&older_snap).unwrap().contains(3),
        "non-quarantined PutPage must override disk KIND_QUARANTINED_PAGES"
    );
    let mut bm3 = RoaringBitmap::new();
    bm3.insert(3);
    assert!(
        roaring.expand_pages_to_chunks(&bm3).unwrap().is_empty(),
        "empty-chunk PutPage must clear stale chunk range for slot 3"
    );

    // 5. UpdatePolicy promoting acl_ref=40 to public must NOT promote dead disk slot 4 into public_pages.
    roaring.apply_wal_op(
        &WalOp::UpdatePolicy {
            acl_ref: 40,
            policy_json: "{}".into(),
            is_public_world: true,
            affected_slots: vec![],
            new_policy_epoch: 2,
        },
        None,
        None,
    )
    .unwrap();
    assert!(
        !roaring.public_pages().unwrap().contains(4),
        "deleted disk slot 4 must not be promoted into public_pages"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn scoped_claim_withdrawal_fails_closed_without_allowed_origin_slot() {
    let dir = unique_tmp_dir("facts-scoped-fail-closed");
    let store = FactStore::open_or_empty(&dir).unwrap();
    let claim = "confidential milestone note";
    store.apply_wal_op(&WalOp::WithdrawFact {
        source_id: "default".into(),
        subject: Some("memory/members/other-example".into()),
        fingerprint_v2: fact_fingerprint_v2(claim),
        fingerprint_v1: fact_fingerprint_v1(claim),
        legacy_prefix_16hex: None,
        withdrawn_at_us: 100,
        request_id: None,
    });
    let snap = empty_snap();
    let empty_allow = RoaringBitmap::new();
    let mut slot7_allow = RoaringBitmap::new();
    slot7_allow.insert(7);

    // Scoped caller without a verified allowed origin_dense_slot MUST NOT observe tombstones.
    assert!(!store.is_claim_withdrawn_scoped(
        "default",
        Some("memory/members/other-example"),
        None,
        claim,
        &snap,
        Some(&empty_allow),
    ));
    assert!(!store.is_claim_withdrawn_scoped(
        "default",
        None,
        None,
        claim,
        &snap,
        Some(&empty_allow),
    ));
    assert!(!store.is_claim_withdrawn_scoped(
        "default",
        Some("memory/members/other-example"),
        Some(8),
        claim,
        &snap,
        Some(&slot7_allow),
    ));
    // Verified allowed origin_dense_slot and unscoped admin checks still work.
    assert!(store.is_claim_withdrawn_scoped(
        "default",
        Some("memory/members/other-example"),
        Some(7),
        claim,
        &snap,
        Some(&slot7_allow),
    ));
    assert!(store.is_claim_withdrawn(
        "default",
        Some("memory/members/other-example"),
        claim,
        &snap,
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_store_acl_override_fresh_purge_multisource_and_corrupt_compaction() {
    // A. Purging an uncheckpointed page on a fresh store must reopen cleanly.
    let fresh_dir = unique_tmp_dir("meta-fresh-purge");
    let fresh = DemandMetaStore::open_or_empty(&fresh_dir).unwrap();
    fresh.apply_wal_op(&WalOp::PutPage {
        page_id: 1,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "fresh/ephemeral".into(),
        title: "Ephemeral".into(),
        page_type: "note".into(),
        body: "to be purged before first checkpoint".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    fresh.physical_purge_slot(0).unwrap();
    let fresh_reopened = DemandMetaStore::open_or_empty(&fresh_dir).unwrap();
    let fm0 = fresh_reopened.read_fixed_meta(0).unwrap().unwrap();
    assert!(!fm0.is_live());
    assert!(fresh_reopened.get_page_by_slot(0, &empty_snap()).unwrap().is_none());
    let _ = std::fs::remove_dir_all(&fresh_dir);

    // B. Multi-source purge preserves default slug, get_page_by_slot honors acl_policy_overrides,
    //    and apply_wal_op(PurgePage) immediately masks disk slots before physical_purge_slot.
    let dir = unique_tmp_dir("meta-acl-multisource");
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 10,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "shared-slug".into(),
        title: "Default Page".into(),
        page_type: "note".into(),
        body: "default body".into(),
        acl_ref: 42,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 11,
        dense_slot: 1,
        source_id: "slack".into(),
        slug: "shared-slug".into(),
        title: "Slack Page".into(),
        page_type: "note".into(),
        body: "slack body".into(),
        acl_ref: 42,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });

    // Overlay path honors acl_policy_overrides.
    let mut snap_demote = empty_snap();
    snap_demote.wal_tail_mask.acl_policy_overrides.insert(
        42,
        WalAclPolicyOverride {
            policy_json: "{}".into(),
            is_public_world: false,
            lsn: Lsn(3),
        },
    );
    assert!(
        !store
            .get_page_by_slot(0, &snap_demote)
            .unwrap()
            .unwrap()
            .is_public_world
    );

    let fs = gbrain_wal::OsDurableFs::new(&dir).unwrap();
    store.checkpoint_flush(&fs).unwrap();

    // Disk path honors acl_policy_overrides too.
    assert!(
        !store
            .get_page_by_slot(0, &snap_demote)
            .unwrap()
            .unwrap()
            .is_public_world
    );

    // Purging non-default slot 1 must NOT delete default source's "shared-slug" mapping.
    store.apply_wal_op(&WalOp::PurgePage {
        page_id: 11,
        dense_slot: 1,
        purged_at_us: 100,
        request_id: None,
    });
    // Immediately after apply_wal_op(PurgePage), slot 1 is hidden even before physical_purge_slot.
    assert!(store.get_page_by_slot(1, &empty_snap()).unwrap().is_none());
    assert_eq!(store.lookup_slug_in_source("default", "shared-slug").unwrap(), Some(0));
    store.physical_purge_slot(1).unwrap();
    assert_eq!(store.lookup_slug_in_source("default", "shared-slug").unwrap(), Some(0));
    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    assert_eq!(reopened.lookup_slug_in_source("default", "shared-slug").unwrap(), Some(0));
    assert_eq!(reopened.lookup_slug_in_source("slack", "shared-slug").unwrap(), None);

    // C. Corrupt/truncated slug_pool on a surviving page causes physical_purge_slot to fail closed.
    let gen_json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("meta_gen.json")).unwrap()).unwrap();
    let slug_file = gen_json["slug_pool"].as_str().unwrap();
    std::fs::write(dir.join(slug_file), b"").unwrap();
    let err = reopened.physical_purge_slot(1).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn csr_tail_readd_supersedes_cycle_generation_deltas_and_fail_closed_rebuild() {
    let dir = unique_tmp_dir("csr-tail-readd");
    let g = PackedCsrGraph::build(&dir, 4, &[(0, 1, LinkKind::Supersedes)]).unwrap();
    // Remove (0 -> 1) in checkpointed delta, then re-add (0 -> 1) in WAL tail.
    g.apply_deltas(&[gbrain_contract::PackedEdgeDelta {
        src_slot: 0,
        dst_slot: 1,
        kind: LinkKind::Supersedes,
        op: gbrain_contract::EdgeDeltaOp::Remove,
    }]);
    g.persist_deltas().unwrap();

    let mut snap = empty_snap();
    snap.wal_tail_mask
        .edge_deltas
        .push(gbrain_contract::PackedEdgeDelta {
            src_slot: 0,
            dst_slot: 1,
            kind: LinkKind::Supersedes,
            op: gbrain_contract::EdgeDeltaOp::Add,
        });
    assert_eq!(g.outlinks(0, Some(LinkKind::Supersedes), &snap).unwrap().len(), 1);
    assert_eq!(g.backlinks(1, Some(LinkKind::Supersedes), &snap).unwrap().len(), 1);
    assert!(
        !g.check_supersedes_acyclic(1, 0, &snap).unwrap(),
        "re-added WAL-tail Supersedes edge must still block closing cycle 1 -> 0"
    );

    // Duplicate disk + delta edge must deduplicate on read and on compact_contraction.
    g.apply_deltas(&[
        gbrain_contract::PackedEdgeDelta {
            src_slot: 0,
            dst_slot: 1,
            kind: LinkKind::Supersedes,
            op: gbrain_contract::EdgeDeltaOp::Add,
        },
        gbrain_contract::PackedEdgeDelta {
            src_slot: 1,
            dst_slot: 2,
            kind: LinkKind::Mention,
            op: gbrain_contract::EdgeDeltaOp::Add,
        },
    ]);
    let live = g.compact_contraction(4).unwrap();
    assert_eq!(live, 2, "compaction must deduplicate disk+delta edges");

    // A stale legacy csr_deltas.bin left from a crash before unlink must NOT apply to gen >= 1.
    let mut stale_buf = Vec::new();
    stale_buf.extend_from_slice(&0_u32.to_le_bytes()); // n_add
    stale_buf.extend_from_slice(&1_u32.to_le_bytes()); // n_rem = 1
    stale_buf.extend_from_slice(&0_u32.to_le_bytes()); // n_purged
    stale_buf.extend_from_slice(&0_u32.to_le_bytes());
    stale_buf.extend_from_slice(&1_u32.to_le_bytes());
    stale_buf.push(LinkKind::Supersedes as u8);
    std::fs::write(dir.join("csr_deltas.bin"), &stale_buf).unwrap();
    let reopened = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert_eq!(
        reopened
            .outlinks(0, Some(LinkKind::Supersedes), &empty_snap())
            .unwrap()
            .len(),
        1,
        "stale legacy csr_deltas.bin must not suppress compacted gen edges"
    );

    // rebuild_from_authoritative must fail closed when csr_meta is corrupt without deleting prior gen.
    let gen_before: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("csr_gen.json")).unwrap()).unwrap();
    let meta_name = gen_before["csr_meta"].as_str().unwrap().to_string();
    std::fs::write(dir.join(&meta_name), b"BADMAGIC").unwrap();
    let err = PackedCsrGraph::rebuild_from_authoritative(&dir, 0, &HashSet::new()).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    let gen_after: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("csr_gen.json")).unwrap()).unwrap();
    assert_eq!(gen_before, gen_after, "failed rebuild must not overwrite csr_gen.json");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unallocated_gap_slots_never_leak_and_default_source_does_not_hijack_id_zero() {
    let dir = unique_tmp_dir("gap-slots-and-source-zero");
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();
    // Intern non-default source "alpha" first so it gets numeric source_id == 0,
    // and place it at dense_slot 5 leaving slots 0..4 as unallocated all-zero gaps.
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 500,
        dense_slot: 5,
        source_id: "alpha".into(),
        slug: "shared-slug".into(),
        title: "Alpha Page".into(),
        page_type: "note".into(),
        body: "alpha body".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 100,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    let sim = gbrain_wal::fs::SimDiskFs::new();
    store.checkpoint_flush(&sim).unwrap();
    DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir, |_, _, _, _, _| {}).unwrap();
    drop(store);

    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    let snap = empty_snap();
    for gap_slot in 0..5 {
        assert!(
            reopened.get_page_by_slot(gap_slot, &snap).unwrap().is_none(),
            "unallocated all-zero gap slot {gap_slot} must not read as live"
        );
        assert!(
            reopened.slug_and_source_for_slot(gap_slot).unwrap().is_none(),
            "unallocated gap slot {gap_slot} must not expose slot 0 slug"
        );
    }
    assert_eq!(
        reopened
            .lookup_slug_in_source("alpha", "shared-slug")
            .unwrap(),
        Some(5)
    );
    assert_eq!(
        reopened
            .lookup_slug_in_source("default", "shared-slug")
            .unwrap(),
        None,
        "unregistered default source must not match source_id 0 owned by alpha"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn checkpoint_flush_persists_purged_slots_and_bounded_lz4_rejects_bomb() {
    let dir = unique_tmp_dir("checkpoint-purge-and-lz4-bound");
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let body_payload = "purge-checkpoint-body-text";
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 1,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "purged-slug".into(),
        title: "Purged".into(),
        page_type: "note".into(),
        body: body_payload.into(),
        acl_ref: 0,
        is_public_world: false,
        member_owner_id: None,
        effective_date_us: 100,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 2,
        dense_slot: 1,
        source_id: "default".into(),
        slug: "survivor-slug".into(),
        title: "Survivor".into(),
        page_type: "note".into(),
        body: "survivor content".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 101,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.checkpoint_flush(&sim).unwrap();

    // Apply PurgePage via WAL and checkpoint_flush (without calling physical_purge_slot directly).
    store.apply_wal_op(&WalOp::PurgePage {
        page_id: 1,
        dense_slot: 0,
        purged_at_us: 200,
        request_id: None,
    });
    store.checkpoint_flush(&sim).unwrap();
    drop(store);

    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    assert!(reopened.get_page_by_slot(0, &empty_snap()).unwrap().is_none());
    assert!(reopened.lookup_slug("purged-slug").unwrap().is_none());
    assert!(reopened.get_page_by_slot(1, &empty_snap()).unwrap().is_some());

    // Verify bounded LZ4 decompression rejects an oversized 2 GiB uncompressed size header.
    let gen_ptr: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("meta_gen.json")).unwrap()).unwrap();
    let bodies_name = gen_ptr["bodies"].as_str().unwrap();
    let bodies_path = dir.join(bodies_name);
    let mut bbytes = std::fs::read(&bodies_path).unwrap();
    assert!(bbytes.len() >= 4);
    bbytes[0..4].copy_from_slice(&(2_u32 * 1024 * 1024 * 1024).to_le_bytes());
    std::fs::write(&bodies_path, &bbytes).unwrap();

    let err_get = reopened
        .get_page_by_slot(1, &empty_snap())
        .expect_err("oversized LZ4 size header must fail with InvalidData");
    assert_eq!(err_get.kind(), std::io::ErrorKind::InvalidData);
    let err_reb = DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir, |_, _, _, _, _| {})
        .expect_err("rebuild must reject oversized LZ4 size header");
    assert_eq!(err_reb.kind(), std::io::ErrorKind::InvalidData);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn roaring_build_clears_stale_deltas_acl_non_zero_public_isolation_and_caller_grants() {
    let dir = unique_tmp_dir("roaring-acl-hardening");
    let roaring0 = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    roaring0
        .apply_wal_op(&sample_put_op(5, 0, true), Some(1), Some(1))
        .unwrap();
    roaring0.persist_acl_and_live_updates().unwrap();
    assert!(dir.join("roaring_deltas.bin").exists());

    // Rebuilding with empty input must remove stale roaring_deltas.bin so slot 5 cannot resurrect.
    let rebuilt = DemandRoaringIndex::build(&dir, &RoaringBuildInput::default()).unwrap();
    assert!(!dir.join("roaring_deltas.bin").exists());
    assert!(!rebuilt.live_pages(&empty_snap()).unwrap().contains(5));
    assert!(!rebuilt.public_pages().unwrap().contains(5));

    // Private page (is_public_world=false) under non-zero public acl_ref=7 must NOT leak to
    // ungranted callers after checkpoint clears wal_tail_mask, while granted callers still see it.
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(6);
    input.live_pages.insert(7);
    input.live_pages.insert(9);
    input.public_pages.insert(7); // slot 7 is public; slot 6 is private under acl_ref=7
    input.by_acl.entry(7).or_default().insert(6);
    input.by_acl.entry(7).or_default().insert(7);
    input.by_acl.entry(42).or_default().insert(9);
    let roaring = DemandRoaringIndex::build(&dir, &input).unwrap();

    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 7,
        is_public_world: true,
        allowed_principals: BTreeSet::new(),
    });
    acl.grant_principal("alice-example", 7);
    // Grant acl_ref=42 WITHOUT any explicit AclPolicyRule in st.policies.
    acl.grant_principal("alice-example", 42);
    acl.persist(1, 1).unwrap();

    let snap = empty_snap();
    let bob_allowed = acl.allowed_pages(Some("bob-example"), &roaring, &snap).unwrap();
    assert!(bob_allowed.contains(7));
    assert!(
        !bob_allowed.contains(6),
        "private page under non-zero public acl_ref must not leak to ungranted caller"
    );
    assert!(!bob_allowed.contains(9));

    let alice_allowed = acl
        .allowed_pages(Some("alice-example"), &roaring, &snap)
        .unwrap();
    assert!(alice_allowed.contains(6) && alice_allowed.contains(7));
    assert!(
        alice_allowed.contains(9),
        "persisted caller_grants without an explicit AclPolicyRule must survive checkpoint"
    );

    // A rule refresh is persistent, but cannot assign an unallocated slot to that rule.
    roaring
        .apply_wal_op(
            &WalOp::UpdatePolicy {
                acl_ref: 55,
                policy_json: "{}".into(),
                is_public_world: true,
                affected_slots: vec![99],
                new_policy_epoch: 2,
            },
            None,
            None,
        )
        .unwrap();
    assert!(roaring.is_deltas_dirty());
    roaring.persist_acl_and_live_updates().unwrap();
    let roaring_reopened = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    assert!(!roaring_reopened.by_acl(55).unwrap().contains(99));
    acl.grant_principal("reader-example", 55);
    let check = |index: &DemandRoaringIndex| {
        assert!(!index.by_acl(55).unwrap().contains(99));
        assert!(index.by_acl(42).unwrap().contains(99));
        for (principal, expected) in [("alice-example", true), ("reader-example", false), ("bob-example", false)] {
            assert_eq!(acl.allowed_pages(Some(principal), index, &snap).unwrap().contains(99), expected);
        }
    };
    roaring_reopened.apply_wal_op(&sample_put_op(99, 42, false), Some(1), Some(1)).unwrap();
    check(&roaring_reopened);
    roaring_reopened.persist_acl_and_live_updates().unwrap();
    check(&DemandRoaringIndex::open_or_empty(&dir).unwrap());
    input.live_pages.insert(99);
    input.by_acl.entry(42).or_default().insert(99);
    check(&DemandRoaringIndex::build(&dir, &input).unwrap());

    // Symlinked acl_state.bin must fail closed in both open_or_empty and load_policy_public_map.
    let sym_dir = unique_tmp_dir("acl-symlink-fail-closed");
    let target = sym_dir.join("real.json");
    std::fs::write(&target, b"{}").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, sym_dir.join("acl_state.bin")).unwrap();
    #[cfg(unix)]
    {
        let err1 = Policy5AclCache::open_or_empty(&sym_dir).err().expect("refuse symlink");
        assert_eq!(err1.kind(), std::io::ErrorKind::PermissionDenied);
        let err2 = Policy5AclCache::load_policy_public_map(&sym_dir)
            .expect_err("refuse symlink");
        assert_eq!(err2.kind(), std::io::ErrorKind::PermissionDenied);
    }
    let _ = std::fs::remove_dir_all(&sym_dir);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn csr_atomic_deltas_and_links_persist_compact_and_rebuild_without_resurrection() {
    let dir = unique_tmp_dir("csr-atomic-deltas-links");
    let csr = PackedCsrGraph::open_or_empty(&dir).unwrap();
    let l1 = LinkIdentity::new(0, 1, "wikilink", "auto").unwrap();
    let l2 = LinkIdentity::new(0, 1, "wikilink", "manual").unwrap();
    let l3 = LinkIdentity::new(2, 3, "relates_to", "manual").unwrap();
    assert!(csr.add_link(l1));
    assert!(csr.add_link(l2));
    assert!(csr.add_link(l3));
    csr.persist_deltas().unwrap();
    assert!(dir.join("csr_deltas.bin").exists());
    assert!(
        !dir.join("csr_links.json").exists(),
        "deltas and 2D links must commit atomically inside one generation-bound file"
    );
    drop(csr);

    let csr2 = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert_eq!(csr2.provenance_refcount(0, 1, LinkKind::WikiLink), 2);
    assert_eq!(csr2.provenance_refcount(2, 3, LinkKind::RelatesTo), 1);

    // Purge slot 0 and compact: purged 2D links must not resurrect across reopen,
    // and surviving 2D links (2 -> 3) must remain intact.
    csr2.mark_slot_purged(0);
    csr2.compact_contraction(4).unwrap();
    drop(csr2);

    let csr3 = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert!(csr3.links_between(0, 1, &LinkDeleteSelector::all_between_pair()).is_empty());
    assert_eq!(csr3.provenance_refcount(0, 1, LinkKind::WikiLink), 0);
    assert_eq!(csr3.provenance_refcount(2, 3, LinkKind::RelatesTo), 1);
    assert!(!dir.join("csr_deltas.bin").exists());
    assert!(dir.join("csr_deltas_g1.bin").exists());

    // Fresh add_link(0 -> 1) after purge compaction must transition 0 -> 1 cleanly.
    assert!(csr3.add_link(LinkIdentity::new(0, 1, "wikilink", "auto").unwrap()));
    assert_eq!(
        csr3.outlinks(0, Some(LinkKind::WikiLink), &empty_snap())
            .unwrap()
            .len(),
        1
    );
    csr3.persist_deltas().unwrap();
    drop(csr3);

    // rebuild_from_authoritative must prune extra_purged from 2D links while preserving survivors.
    let mut extra = HashSet::new();
    extra.insert(0);
    PackedCsrGraph::rebuild_from_authoritative(&dir, 4, &extra).unwrap();
    let csr4 = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert!(csr4.links_between(0, 1, &LinkDeleteSelector::all_between_pair()).is_empty());
    assert_eq!(csr4.provenance_refcount(2, 3, LinkKind::RelatesTo), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fact_store_tracks_soft_delete_and_member_isolation_keys_on_source_slug() {
    let dir = unique_tmp_dir("facts-soft-delete-and-member");
    let store = FactStore::open_or_empty(&dir).unwrap();
    store.insert_fact(
        1,
        "default",
        Some("acme-example".into()),
        Some("companies/acme-example".into()),
        Some(5),
        "Acme launched product X",
        1024,
        1,
    );
    store.apply_wal_op(&WalOp::DeletePage {
        page_id: 5,
        dense_slot: 5,
        deleted_at_us: 100,
        request_id: None,
    });
    store.persist().unwrap();
    drop(store);

    let reopened = FactStore::open_or_empty(&dir).unwrap();
    // Even after checkpoint clears wal_tail_mask, unscoped lexical_search(..., None) suppresses slot 5.
    assert!(reopened.lexical_search("launched", &empty_snap(), None).is_empty());
    // Re-putting the same page on slot 5 lifts the soft-delete suppression.
    reopened.apply_wal_op(&custom_put_op(
        5,
        5,
        "companies/acme-example",
        "restored body",
        2,
    ));
    assert_eq!(reopened.lexical_search("launched", &empty_snap(), None).len(), 1);

    // Member isolation keys strictly on source_markdown_slug starting with "memory/members/".
    let regular_page_fact = gbrain_meta_graph::FactRecord {
        fact_id: 2,
        source_id: "default".into(),
        entity_slug: Some("memory/members/alice-example".into()),
        source_markdown_slug: Some("notes/public-meeting".into()),
        origin_dense_slot: Some(6),
        origin_page_id: None,
        claim_text: "mention".into(),
        fingerprint_v2: [0; 32],
        fingerprint_v1: [0; 32],
        vector_state: gbrain_meta_graph::FactVectorState::Missing,
        vector_space_id: 0,
        is_v2_structured: false,
    };
    assert!(
        FactStore::subject_covers_fact("*", &regular_page_fact),
        "non-member source_markdown_slug must be covered by wildcard withdrawal"
    );
    let member_page_fact = gbrain_meta_graph::FactRecord {
        source_markdown_slug: Some("memory/members/alice-example".into()),
        entity_slug: Some("acme-example".into()),
        ..regular_page_fact
    };
    assert!(!FactStore::subject_covers_fact("*", &member_page_fact));
    assert!(FactStore::subject_covers_fact(
        "memory/members/alice-example",
        &member_page_fact
    ));
    let _ = std::fs::remove_dir_all(&dir);
}
#[test]
fn acl_grant_principal_scrubs_dormant_update_policy_grants_after_revocation() {
    let dir = unique_tmp_dir("acl-grant-scrub-dormant");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(1);
    input.live_pages.insert(2);
    input.by_acl.entry(20).or_default().insert(1);
    input.by_acl.entry(30).or_default().insert(2);
    let roaring = DemandRoaringIndex::build(&dir, &input).unwrap();

    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    let mut both = BTreeSet::new();
    both.insert("alice-example".to_string());
    both.insert("bob-example".to_string());
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 20,
        is_public_world: false,
        allowed_principals: BTreeSet::new(),
    });
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 30,
        is_public_world: false,
        allowed_principals: both.clone(),
    });

    // 1. Globally revoke alice-example.
    acl.apply_wal_op(&WalOp::RevokeGrant {
        principal_id: "alice-example".into(),
        revoked_rule_id: None,
        new_caller_grant_epoch: 1,
        revoked_at_us: 1_700_000_000_000_001,
    });
    assert!(acl.is_principal_revoked("alice-example", &empty_snap()));

    // 2. While alice-example is globally revoked, an UpdatePolicy for acl_ref=30 arrives
    //    whose policy_json still mentions alice-example alongside bob-example.
    let policy30_json = serde_json::to_string(&AclPolicyRule {
        acl_ref: 30,
        is_public_world: false,
        allowed_principals: both.clone(),
    })
    .unwrap();
    acl.apply_wal_op(&WalOp::UpdatePolicy {
        acl_ref: 30,
        policy_json: policy30_json.clone(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 1,
    });

    // 3. Re-grant ONLY acl_ref=20 via mixed member: alias.
    acl.apply_wal_op(&WalOp::GrantPrincipal {
        principal_id: "member:alice-example".into(),
        acl_ref: 20,
        new_caller_grant_epoch: 2,
        granted_at_us: 1_700_000_000_000_002,
    });

    // Pre-checkpoint snapshot where acl_policy_overrides[30] is still in wal_tail_mask
    // (after an earlier checkpoint already cleared revoked_principals from the tail).
    let mut snap_tail = empty_snap();
    snap_tail.policy_epoch = 1;
    snap_tail.caller_grant_epoch = 2;
    snap_tail.wal_tail_mask.acl_policy_overrides.insert(
        30,
        WalAclPolicyOverride {
            policy_json: policy30_json.clone(),
            is_public_world: false,
            lsn: Lsn(10),
        },
    );
    snap_tail
        .wal_tail_mask
        .regranted_rule_grants
        .insert(("member:alice-example".into(), 20), 2);

    for caller in ["alice-example", "member:alice-example"] {
        let tail_allowed = acl.allowed_pages(Some(caller), &roaring, &snap_tail).unwrap();
        assert!(tail_allowed.contains(1), "{caller} must see explicitly granted slot 1");
        assert!(
            !tail_allowed.contains(2),
            "{caller} must NOT resurrect dormant acl_ref=30 grant in pre-checkpoint tail"
        );
        let post_ckpt = acl.allowed_pages(Some(caller), &roaring, &empty_snap()).unwrap();
        assert!(post_ckpt.contains(1));
        assert!(
            !post_ckpt.contains(2),
            "{caller} must NOT resurrect dormant acl_ref=30 grant after checkpoint"
        );
        let non_pub = acl
            .allowed_non_public_pages(caller, &roaring, &empty_snap())
            .unwrap();
        assert!(non_pub.contains(1) && !non_pub.contains(2));
    }

    // Persist and reopen: dormant grant must stay scrubbed while bob-example keeps acl_ref=30.
    acl.persist(1, 2).unwrap();
    let reopened = Policy5AclCache::open_or_empty(&dir).unwrap();
    let alice_reopened = reopened
        .allowed_pages(Some("alice-example"), &roaring, &empty_snap())
        .unwrap();
    assert!(alice_reopened.contains(1));
    assert!(
        !alice_reopened.contains(2),
        "dormant acl_ref=30 grant must stay scrubbed across persist and reopen"
    );
    let bob_reopened = reopened
        .allowed_pages(Some("bob-example"), &roaring, &empty_snap())
        .unwrap();
    assert!(bob_reopened.contains(2), "unrelated bob-example keeps acl_ref=30");

    // Control: a fresh UpdatePolicy(30) AFTER alice-example is un-revoked legitimately grants slot 2.
    reopened.apply_wal_op(&WalOp::UpdatePolicy {
        acl_ref: 30,
        policy_json: policy30_json,
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 2,
    });
    assert!(
        reopened
            .allowed_pages(Some("alice-example"), &roaring, &empty_snap())
            .unwrap()
            .contains(2)
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn roaring_and_meta_clamp_acl_ref_demotions_fail_closed() {
    let dir = unique_tmp_dir("acl-ref-demotion-clamp");
    let roaring = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let meta = DemandMetaStore::open_or_empty(&dir).unwrap();
    let sim = gbrain_wal::fs::SimDiskFs::new();

    // 1. Pre-existing disk slot 12 under acl_ref=55 starts public and is checkpointed.
    let put12 = sample_put_op(12, 55, true);
    roaring.apply_wal_op(&put12, Some(1), Some(1)).unwrap();
    meta.apply_wal_op(&put12);
    roaring.persist_acl_and_live_updates().unwrap();
    meta.checkpoint_flush(&sim).unwrap();
    assert!(roaring.public_pages().unwrap().contains(12));
    assert!(meta.get_page_by_slot(12, &empty_snap()).unwrap().unwrap().is_public_world);

    // 2. Demote acl_ref=42 and acl_ref=55 via UpdatePolicy with empty affected_slots.
    let demote42 = WalOp::UpdatePolicy {
        acl_ref: 42,
        policy_json: "{}".into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 1,
    };
    let demote55 = WalOp::UpdatePolicy {
        acl_ref: 55,
        policy_json: "{}".into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 2,
    };
    for op in [&demote42, &demote55] {
        roaring.apply_wal_op(op, None, None).unwrap();
        meta.apply_wal_op(op);
    }

    // Racing PutPage carrying stale is_public_world=true under demoted acl_ref=42 MUST be clamped!
    let racing_put10 = sample_put_op(10, 42, true);
    roaring.apply_wal_op(&racing_put10, Some(1), Some(1)).unwrap();
    meta.apply_wal_op(&racing_put10);

    assert!(
        !roaring.public_pages().unwrap().contains(10),
        "DemandRoaringIndex must clamp PutPage under demoted acl_ref=42"
    );
    assert!(
        !meta.read_fixed_meta(10).unwrap().unwrap().is_public_world(),
        "DemandMetaStore must clamp FixedPageMeta under demoted acl_ref=42"
    );
    assert!(
        !meta.get_page_by_slot(10, &empty_snap()).unwrap().unwrap().is_public_world,
        "DemandMetaStore::get_page_by_slot must clamp slot 10 under demoted acl_ref=42"
    );
    assert!(
        !meta.get_page_by_slot(12, &empty_snap()).unwrap().unwrap().is_public_world,
        "DemandMetaStore must demote already-checkpointed disk slot 12 under acl_ref=55"
    );

    // 3. Blanket acl_ref=0 demotion must clamp both PutPage and per-slot UpdatePolicy promotions.
    let demote0 = WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: "{}".into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 3,
    };
    roaring.apply_wal_op(&demote0, None, None).unwrap();
    meta.apply_wal_op(&demote0);

    let put11 = sample_put_op(11, 0, true);
    let promote11 = WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: "{}".into(),
        is_public_world: true,
        affected_slots: vec![11],
        new_policy_epoch: 4,
    };
    for op in [&put11, &promote11] {
        roaring.apply_wal_op(op, Some(1), Some(1)).unwrap();
        meta.apply_wal_op(op);
    }
    assert!(
        !roaring.public_pages().unwrap().contains(11),
        "blanket acl_ref=0 demotion must clamp PutPage and per-slot UpdatePolicy in roaring"
    );
    assert!(
        !meta.get_page_by_slot(11, &empty_snap()).unwrap().unwrap().is_public_world,
        "blanket acl_ref=0 demotion must clamp PutPage and per-slot UpdatePolicy in meta"
    );

    // 4. Persist + checkpoint + reopen must keep all clamped demotions intact.
    roaring.persist_acl_and_live_updates().unwrap();
    meta.checkpoint_flush(&sim).unwrap();
    drop(roaring);
    drop(meta);

    let roaring2 = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let meta2 = DemandMetaStore::open_or_empty(&dir).unwrap();
    assert!(!roaring2.public_pages().unwrap().contains(10));
    assert!(!roaring2.public_pages().unwrap().contains(11));
    assert!(!roaring2.public_pages().unwrap().contains(12));
    assert!(!meta2.get_page_by_slot(10, &empty_snap()).unwrap().unwrap().is_public_world);
    assert!(!meta2.get_page_by_slot(11, &empty_snap()).unwrap().unwrap().is_public_world);
    assert!(!meta2.get_page_by_slot(12, &empty_snap()).unwrap().unwrap().is_public_world);

    // Post-reopen PutPage under still-demoted acl_ref=42 remains clamped.
    let put13 = sample_put_op(13, 42, true);
    roaring2.apply_wal_op(&put13, Some(1), Some(1)).unwrap();
    meta2.apply_wal_op(&put13);
    assert!(!roaring2.public_pages().unwrap().contains(13));
    assert!(!meta2.get_page_by_slot(13, &empty_snap()).unwrap().unwrap().is_public_world);

    // Snapshot-time WAL tail acl_policy_overrides demotion clamps public_pages_for_snapshot
    // BEFORE apply_wal_op runs on roaring2!
    let put14 = sample_put_op(14, 77, true);
    roaring2.apply_wal_op(&put14, Some(1), Some(1)).unwrap();
    assert!(roaring2.public_pages().unwrap().contains(14));
    let mut snap_tail_demote = empty_snap();
    snap_tail_demote.wal_tail_mask.acl_policy_overrides.insert(
        77,
        WalAclPolicyOverride {
            policy_json: "{}".into(),
            is_public_world: false,
            lsn: Lsn(50),
        },
    );
    assert!(
        !roaring2
            .public_pages_for_snapshot(&snap_tail_demote)
            .unwrap()
            .contains(14),
        "public_pages_for_snapshot must clamp tail acl_policy_overrides demotion for acl_ref=77"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn csr_compact_and_build_unlink_stale_orphan_next_gen_deltas() {
    let dir = unique_tmp_dir("csr-orphan-deltas");
    let csr = PackedCsrGraph::build(&dir, 4, &[(0, 1, LinkKind::WikiLink)]).unwrap();

    // Craft a valid v2 delta file in a scratch dir so we have exact encoded bytes to plant
    // as an orphaned next-generation delta file (csr_deltas_g2.bin) left by a prior crash.
    let scratch = unique_tmp_dir("csr-orphan-payload");
    let donor = PackedCsrGraph::open_or_empty(&scratch).unwrap();
    assert!(donor.add_link(LinkIdentity::new(2, 3, "relates_to", "manual").unwrap()));
    donor.persist_deltas().unwrap();
    let orphan_bytes = std::fs::read(scratch.join("csr_deltas.bin")).unwrap();
    let _ = std::fs::remove_dir_all(&scratch);

    // Generation 1 is active; plant stale orphan csr_deltas_g2.bin.
    std::fs::write(dir.join("csr_deltas_g2.bin"), &orphan_bytes).unwrap();
    assert!(dir.join("csr_deltas_g2.bin").exists());

    // Compact with empty deltas/links (next generation = 2): must unlink stale csr_deltas_g2.bin!
    csr.compact_contraction(4).unwrap();
    assert!(
        !dir.join("csr_deltas_g2.bin").exists(),
        "compact_contraction must unlink stale orphan csr_deltas_g2.bin when next deltas are empty"
    );
    drop(csr);
    let reopened = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert!(
        reopened.outlinks(2, None, &empty_snap()).unwrap().is_empty(),
        "stale orphan edge 2->3 must NOT resurrect after compact_contraction + reopen"
    );
    assert!(
        reopened
            .links_between(2, 3, &LinkDeleteSelector::all_between_pair())
            .is_empty()
    );
    drop(reopened);

    // Same orphan hazard on build() advancing generation 2 -> 3.
    std::fs::write(dir.join("csr_deltas_g3.bin"), &orphan_bytes).unwrap();
    let rebuilt = PackedCsrGraph::build(&dir, 4, &[(0, 1, LinkKind::WikiLink)]).unwrap();
    assert!(
        !dir.join("csr_deltas_g3.bin").exists(),
        "build must unlink stale orphan csr_deltas_g3.bin when initial deltas are empty"
    );
    assert!(rebuilt.outlinks(2, None, &empty_snap()).unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn csr_reused_slot_post_purge_edges_survive_while_pre_purge_edges_stay_gone() {
    let dir = unique_tmp_dir("csr-reused-slot-post-purge");
    let csr = PackedCsrGraph::build(
        &dir,
        10,
        &[
            (0, 5, LinkKind::WikiLink),
            (8, 0, LinkKind::Mention),
            (1, 2, LinkKind::RelatesTo),
        ],
    )
    .unwrap();
    let snap = empty_snap();

    // 1. Purge slot 0; pre-purge disk edges 0->5 and 8->0 must disappear immediately.
    csr.mark_slot_purged(0);
    assert!(csr.outlinks(0, None, &snap).unwrap().is_empty());
    assert!(csr.backlinks(5, None, &snap).unwrap().is_empty());
    assert!(csr.outlinks(8, None, &snap).unwrap().is_empty());
    assert!(csr.backlinks(0, None, &snap).unwrap().is_empty());

    // 2. Reuse slot 0 BEFORE compaction and add post-purge edges 0->7 and 9->0.
    assert!(csr.add_link(LinkIdentity::new(0, 7, "relates_to", "manual").unwrap()));
    assert!(csr.add_link(LinkIdentity::new(9, 0, "wikilink", "auto").unwrap()));

    let assert_post_purge_view = |g: &PackedCsrGraph, stage: &str| {
        let out0 = g.outlinks(0, None, &snap).unwrap();
        assert_eq!(out0.len(), 1, "{stage}: outlinks(0) should have only post-purge 0->7");
        assert_eq!(out0[0].neighbor, 7, "{stage}: pre-purge 0->5 must stay gone");
        assert!(g.backlinks(5, None, &snap).unwrap().is_empty(), "{stage}: pre-purge 0->5 leaked");
        let rev7 = g.backlinks(7, None, &snap).unwrap();
        assert_eq!(rev7.len(), 1, "{stage}: backlinks(7) must contain reused slot 0");
        assert_eq!(rev7[0].neighbor, 0);

        let rev0 = g.backlinks(0, None, &snap).unwrap();
        assert_eq!(rev0.len(), 1, "{stage}: backlinks(0) should have only post-purge 9->0");
        assert_eq!(rev0[0].neighbor, 9, "{stage}: pre-purge 8->0 must stay gone");
        assert!(g.outlinks(8, None, &snap).unwrap().is_empty(), "{stage}: pre-purge 8->0 leaked");
        let out9 = g.outlinks(9, None, &snap).unwrap();
        assert_eq!(out9.len(), 1, "{stage}: outlinks(9) must contain reused slot 0");
        assert_eq!(out9[0].neighbor, 0);
    };

    assert_post_purge_view(&csr, "live-overlay");

    // WAL-tail edge on reused slot 0 (not deleted_or_purged in snap) must also survive.
    let mut tail_snap = empty_snap();
    tail_snap
        .wal_tail_mask
        .edge_deltas
        .push(gbrain_contract::PackedEdgeDelta {
            src_slot: 0,
            dst_slot: 6,
            kind: LinkKind::Supersedes,
            op: gbrain_contract::EdgeDeltaOp::Add,
        });
    assert_eq!(
        csr.outlinks(0, Some(LinkKind::Supersedes), &tail_snap).unwrap().len(),
        1
    );
    assert_eq!(
        csr.backlinks(6, Some(LinkKind::Supersedes), &tail_snap).unwrap().len(),
        1
    );
    assert!(
        !csr.check_supersedes_acyclic(6, 0, &tail_snap).unwrap(),
        "WAL-tail Supersedes edge on reused slot 0 must enforce cycle check"
    );

    // 3. Persist + reopen before compaction must preserve post-purge edges and hide pre-purge ones.
    csr.persist_deltas().unwrap();
    drop(csr);
    let reopened = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert_post_purge_view(&reopened, "reopened-pre-compact");

    // 4. rebuild_from_authoritative with empty extra_purged keeps post-purge edges and drops pre-purge.
    let rebuild_dir = unique_tmp_dir("csr-reused-slot-rebuild");
    for entry in std::fs::read_dir(&dir).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), rebuild_dir.join(entry.file_name())).unwrap();
    }
    PackedCsrGraph::rebuild_from_authoritative(&rebuild_dir, 10, &HashSet::new()).unwrap();
    let rebuilt = PackedCsrGraph::open_or_empty(&rebuild_dir).unwrap();
    assert_post_purge_view(&rebuilt, "rebuilt");
    assert_eq!(rebuilt.provenance_refcount(0, 7, LinkKind::RelatesTo), 1);
    assert_eq!(rebuilt.provenance_refcount(9, 0, LinkKind::WikiLink), 1);
    let _ = std::fs::remove_dir_all(&rebuild_dir);

    // 5. compact_contraction + reopen preserves post-purge edges and permanently drops pre-purge.
    reopened.compact_contraction(10).unwrap();
    drop(reopened);
    let compacted = PackedCsrGraph::open_or_empty(&dir).unwrap();
    assert_post_purge_view(&compacted, "compacted-reopened");
    assert_eq!(compacted.provenance_refcount(0, 7, LinkKind::RelatesTo), 1);
    assert_eq!(compacted.provenance_refcount(9, 0, LinkKind::WikiLink), 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_checkpoint_flush_holds_generation_lock_and_preserves_concurrent_reused_slot() {
    let dir = unique_tmp_dir("meta-ckpt-purge-lock");
    let store = Arc::new(DemandMetaStore::open_or_empty(&dir).unwrap());
    let sim = Arc::new(gbrain_wal::fs::SimDiskFs::new());

    // Seed disk slots 0..32 so physical purge rewrites real generation files on disk.
    for slot in 0..32_u32 {
        store.apply_wal_op(&WalOp::PutPage {
            page_id: u64::from(slot) + 1,
            dense_slot: slot,
            source_id: "default".into(),
            slug: format!("notes/seed-{slot:02}"),
            title: format!("Seed {slot:02}"),
            page_type: "note".into(),
            body: format!("seed-canary-body-{slot:02} {}", "x".repeat(512)),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 100 + i64::from(slot),
            revision: 1,
            chunks: vec![gbrain_contract::WalChunkPayload {
                chunk_id: u64::from(slot) + 1,
                section_id: 0,
                emb_state: 0,
                text: format!("seed-chunk-{slot:02}"),
            }],
            edge_deltas: vec![],
            request_id: None,
            payload_sha256: None,
        });
    }
    store.checkpoint_flush(&*sim).unwrap();

    // Repeatedly race checkpoint_flush (carrying PurgePage on slot 0) against a concurrent
    // PutPage reusing slot 0 with fresh text + chunk, triggered right as the flush phase
    // publishes its updated slug_deltas.bin before physical_purge_slot completes.
    // The reused page and its authoritative chunks must NEVER be wiped!
    for round in 0..10_u64 {
        let reused_slug = format!("notes/reused-round-{round}");
        let reused_chunk = format!("reused-chunk-canary-{round}");
        let probe_slot = 32 + round as u32;
        let probe_slug = format!("notes/probe-round-{round}");
        store.apply_wal_op(&WalOp::PurgePage {
            page_id: 1,
            dense_slot: 0,
            purged_at_us: 1000 + round as i64,
            request_id: None,
        });
        store.apply_wal_op(&WalOp::PutPage {
            page_id: 2000 + round,
            dense_slot: probe_slot,
            source_id: "default".into(),
            slug: probe_slug.clone(),
            title: format!("Probe {round}"),
            page_type: "note".into(),
            body: format!("probe-body-{round}"),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 2000 + round as i64,
            revision: 1,
            chunks: vec![],
            edge_deltas: vec![],
            request_id: None,
            payload_sha256: None,
        });

        let done_ckpt = Arc::new(AtomicBool::new(false));
        let s1 = Arc::clone(&store);
        let fs1 = Arc::clone(&sim);
        let dc1 = Arc::clone(&done_ckpt);
        let t_ckpt = std::thread::spawn(move || {
            s1.checkpoint_flush(&*fs1).unwrap();
            dc1.store(true, Ordering::Release);
        });

        let s2 = Arc::clone(&store);
        let dc2 = Arc::clone(&done_ckpt);
        let dir2 = dir.clone();
        let slug_clone = reused_slug.clone();
        let chunk_clone = reused_chunk.clone();
        let t_reuse = std::thread::spawn(move || {
            // Wait until checkpoint_flush enters physical_purge_slot (writing the next gen's
            // slug_pool.gen{N}.bin) — firing PutPage(0) right inside the purge compaction window!
            let expected_gen = round + 1;
            let next_slug_gen = dir2.join(format!("slug_pool.gen{expected_gen}.bin"));
            while !dc2.load(Ordering::Acquire) && !next_slug_gen.exists() {
                std::hint::spin_loop();
            }
            s2.apply_wal_op(&WalOp::PutPage {
                page_id: 10_000 + round,
                dense_slot: 0,
                source_id: "default".into(),
                slug: slug_clone,
                title: format!("Reused {round}"),
                page_type: "note".into(),
                body: format!("reused-body-canary-{round}"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                effective_date_us: 3000 + round as i64,
                revision: 10 + round,
                chunks: vec![gbrain_contract::WalChunkPayload {
                    chunk_id: 50_000 + round,
                    section_id: 0,
                    emb_state: 0,
                    text: chunk_clone,
                }],
                edge_deltas: vec![],
                request_id: None,
                payload_sha256: None,
            });
        });

        t_ckpt.join().unwrap();
        t_reuse.join().unwrap();

        // Flush any remaining overlay from t_reuse and verify slot 0 was NOT lost!
        store.checkpoint_flush(&*sim).unwrap();
        let pv = store
            .get_page_by_slot(0, &empty_snap())
            .unwrap()
            .unwrap_or_else(|| panic!("round {round}: concurrent reused slot 0 was wiped!"));
        assert_eq!(pv.slug, reused_slug, "round {round}: reused slot 0 slug corrupted");
        assert!(pv.body.contains(&format!("reused-body-canary-{round}")));

        let chunks = DemandMetaStore::load_authoritative_chunks(&dir).unwrap();
        let slot0_chunks = chunks
            .get(&0)
            .unwrap_or_else(|| panic!("round {round}: reused slot 0 chunks were wiped from chunks_auth.json!"));
        assert!(
            slot0_chunks.iter().any(|c| c.3 == reused_chunk),
            "round {round}: missing reused chunk {reused_chunk} in {slot0_chunks:?}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_build_from_iter_removes_stale_slug_deltas_and_chunks_auth() {
    let dir = unique_tmp_dir("meta-build-sidecar-hygiene");
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();
    let sim = gbrain_wal::fs::SimDiskFs::new();
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 1,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "stale/ghost-page".into(),
        title: "Stale".into(),
        page_type: "note".into(),
        body: "stale body canary".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 100,
        revision: 1,
        chunks: vec![gbrain_contract::WalChunkPayload {
            chunk_id: 1,
            section_id: 0,
            emb_state: 0,
            text: "stale chunk canary text".into(),
        }],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.checkpoint_flush(&sim).unwrap();
    assert!(dir.join("slug_deltas.bin").exists());
    assert!(dir.join("chunks_auth.json").exists());
    drop(store);

    // Full rebuild via build_from_entries -> build_from_iter with fresh page at slot 0.
    let mut type_names = HashMap::new();
    type_names.insert("note".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);
    let fresh = vec![MetaBuildEntry {
        dense_slot: 0,
        page_id: 2,
        revision: 1,
        effective_date_us: 200,
        deleted_at_us: 0,
        acl_ref: 0,
        first_chunk_id: 0,
        type_id: 0,
        source_id: 0,
        chunk_count: 0,
        flags: FLAG_PUBLIC_WORLD,
        slug: "fresh/rebuilt-page".into(),
        title: "Fresh".into(),
        body: "fresh rebuilt body".into(),
    }];
    let rebuilt = DemandMetaStore::build_from_entries(&dir, &fresh, &type_names, &source_names).unwrap();

    assert!(
        !dir.join("slug_deltas.bin").exists(),
        "build_from_iter must remove stale slug_deltas.bin"
    );
    assert!(
        !dir.join("chunks_auth.json").exists(),
        "build_from_iter must remove stale chunks_auth.json"
    );
    assert_eq!(
        rebuilt.lookup_slug("stale/ghost-page").unwrap(),
        None,
        "stale slug_deltas must not override fresh slug_hash lookup"
    );
    assert_eq!(rebuilt.lookup_slug("fresh/rebuilt-page").unwrap(), Some(0));
    assert!(
        DemandMetaStore::load_authoritative_chunks(&dir)
            .unwrap()
            .is_empty(),
        "stale chunks_auth must not resurrect purged chunk text"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fact_store_and_sidecar_opens_fail_closed_on_symlinks_and_io_errors() {
    // 1. Non-NotFound I/O error (root path is a regular file -> ENOTDIR) must fail closed, never return empty.
    let root_parent = unique_tmp_dir("facts-enotdir");
    let not_a_dir = root_parent.join("regular-file");
    std::fs::write(&not_a_dir, b"not a directory").unwrap();
    assert!(
        FactStore::open_or_empty(&not_a_dir).is_err(),
        "FactStore::open_or_empty must propagate ENOTDIR instead of falling back to empty"
    );
    assert!(
        DemandRoaringIndex::open_or_empty(&not_a_dir).is_err(),
        "DemandRoaringIndex::open_or_empty must propagate ENOTDIR instead of falling back to empty"
    );
    let _ = std::fs::remove_dir_all(&root_parent);

    // 2. Valid symlink, dangling symlink, and directory at facts_store.json must fail closed.
    #[cfg(unix)]
    {
        let dir_valid = unique_tmp_dir("facts-sym-valid");
        let target = dir_valid.join("real_facts.json");
        std::fs::write(
            &target,
            br#"{"facts":[],"withdrawals_v2":[],"withdrawals_v1":[],"legacy_prefixes":[],"purges":[]}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(&target, dir_valid.join("facts_store.json")).unwrap();
        let err = FactStore::open_or_empty(&dir_valid)
            .err()
            .expect("valid symlink facts_store.json must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        let _ = std::fs::remove_dir_all(&dir_valid);

        let dir_dangling = unique_tmp_dir("facts-sym-dangling");
        std::os::unix::fs::symlink(
            dir_dangling.join("missing_target.json"),
            dir_dangling.join("facts_store.json"),
        )
        .unwrap();
        let err = FactStore::open_or_empty(&dir_dangling)
            .err()
            .expect("dangling symlink facts_store.json must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        let _ = std::fs::remove_dir_all(&dir_dangling);

        let dir_subdir = unique_tmp_dir("facts-dir-node");
        std::fs::create_dir(dir_subdir.join("facts_store.json")).unwrap();
        let err = FactStore::open_or_empty(&dir_subdir)
            .err()
            .expect("directory at facts_store.json must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        let _ = std::fs::remove_dir_all(&dir_subdir);

        // Sibling fail-closed symlink checks in roaring_idx and meta sidecars.
        let dir_roar = unique_tmp_dir("roaring-sym-dangling");
        std::os::unix::fs::symlink(
            dir_roar.join("missing.bin"),
            dir_roar.join("roaring_idx.bin"),
        )
        .unwrap();
        let err = DemandRoaringIndex::open_or_empty(&dir_roar)
            .err()
            .expect("dangling symlink roaring_idx.bin must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        let _ = std::fs::remove_dir_all(&dir_roar);

        let dir_meta_sym = unique_tmp_dir("meta-sym-sidecars");
        std::os::unix::fs::symlink(
            dir_meta_sym.join("missing_chunks.json"),
            dir_meta_sym.join("chunks_auth.json"),
        )
        .unwrap();
        let err = DemandMetaStore::open_or_empty(&dir_meta_sym)
            .err()
            .expect("dangling symlink chunks_auth.json must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        let _ = std::fs::remove_dir_all(&dir_meta_sym);
    }
}

fn dir_contains_bytes(dir: &std::path::Path, needle: &[u8]) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for ent in entries.flatten() {
        let p = ent.path();
        if p.is_file()
            && let Ok(bytes) = std::fs::read(&p)
            && bytes.windows(needle.len()).any(|w| w == needle)
        {
            return true;
        }
    }
    false
}

fn custom_put_op(page_id: u64, dense_slot: u32, slug: &str, body: &str, revision: u64) -> WalOp {
    WalOp::PutPage {
        page_id,
        dense_slot,
        source_id: "default".into(),
        slug: slug.into(),
        title: format!("Title {page_id}"),
        page_type: "note".into(),
        body: body.into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_000,
        revision,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    }
}

#[test]
fn meta_slot_reuse_after_purge_physically_removes_purged_disk_extents() {
    let dir = unique_tmp_dir("meta-slot-reuse-purge-scrub");
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();

    // 1. Checkpoint an initial page on slot 0.
    store.apply_wal_op(&custom_put_op(
        1,
        0,
        "notes/purged-alpha-slug",
        "purged-alpha-unique-body-918273645",
        1,
    ));
    store.checkpoint_flush(&sim).unwrap();
    assert!(
        dir_contains_bytes(&dir, b"notes/purged-alpha-slug"),
        "positive control: initial slug must exist on disk after checkpoint"
    );
    assert!(
        dir_contains_bytes(&dir, b"purged-alpha-unique-body-918273645"),
        "positive control: initial body must exist on disk after checkpoint"
    );

    // 2. Purge slot 0, then reuse slot 0 with a replacement page BEFORE the next checkpoint.
    store.apply_wal_op(&WalOp::PurgePage {
        page_id: 1,
        dense_slot: 0,
        purged_at_us: 10,
        request_id: None,
    });
    store.apply_wal_op(&custom_put_op(
        2,
        0,
        "notes/fresh-replacement-slug",
        "fresh-replacement-body-4455667788",
        2,
    ));
    store.checkpoint_flush(&sim).unwrap();

    // 3. Replacement page must be readable both live and across reopen, while zero bytes of the
    //    purged page remain in any file on disk.
    let snap = empty_snap();
    let live = store
        .get_page_by_slot(0, &snap)
        .unwrap()
        .expect("replacement page must be readable live");
    assert_eq!(live.slug, "notes/fresh-replacement-slug");
    assert_eq!(live.body, "fresh-replacement-body-4455667788");

    assert!(
        !dir_contains_bytes(&dir, b"notes/purged-alpha-slug"),
        "purged page slug must not remain in any active disk file after slot reuse checkpoint"
    );
    assert!(
        !dir_contains_bytes(&dir, b"purged-alpha-unique-body-918273645"),
        "purged page body must not remain in any active disk file after slot reuse checkpoint"
    );

    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    let after_reopen = reopened
        .get_page_by_slot(0, &snap)
        .unwrap()
        .expect("replacement page must survive reopen");
    assert_eq!(after_reopen.slug, "notes/fresh-replacement-slug");
    assert_eq!(after_reopen.body, "fresh-replacement-body-4455667788");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_concurrent_put_page_never_feeds_overlay_offsets_into_disk_decoder() {
    let dir = unique_tmp_dir("meta-concurrent-overlay-disk-race");
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store = Arc::new(DemandMetaStore::open_or_empty(&dir).unwrap());

    // Seed slot 0 and slot 1 with tiny bodies on disk.
    store.apply_wal_op(&custom_put_op(1, 0, "notes/slot-zero-sentinel", "zero-0", 1));
    store.apply_wal_op(&custom_put_op(2, 1, "notes/slot-one-v0", "one-0", 1));
    store.checkpoint_flush(&sim).unwrap();

    // Repeatedly write slot 1 with an uncompressed body much larger than the on-disk bodies file
    // (or a distinct slug) and flush it, while concurrent readers hammer get_page_by_slot and
    // slug_and_source_for_slot on slot 1. If an overlay FixedPageMeta (slug_offset=0,
    // body_offset=0, uncompressed body_len) ever enters the disk decoder, readers either error
    // with corrupt body span or return slot 0's slug.
    let stop = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for _ in 0..4 {
        let st = Arc::clone(&store);
        let done = Arc::clone(&stop);
        readers.push(std::thread::spawn(move || {
            let snap = empty_snap();
            while !done.load(Ordering::Relaxed) {
                let pv = st
                    .get_page_by_slot(1, &snap)
                    .expect("concurrent get_page_by_slot must never fail with corrupt span")
                    .expect("slot 1 must remain present");
                assert!(
                    pv.slug.starts_with("notes/slot-one-v"),
                    "slot 1 read returned wrong slug: {}",
                    pv.slug
                );
                assert!(
                    pv.body.starts_with("one-"),
                    "slot 1 read returned corrupted body: {:?}",
                    &pv.body[..pv.body.len().min(32)]
                );
                if let Some((_src, slug)) = st
                    .slug_and_source_for_slot(1)
                    .expect("concurrent slug_and_source_for_slot must never fail")
                {
                    assert!(
                        slug.starts_with("notes/slot-one-v"),
                        "slug_and_source_for_slot returned wrong slug: {slug}"
                    );
                }
            }
        }));
    }

    let large_pad = "x".repeat(4096);
    for iter in 1..=500_u64 {
        let slug = format!("notes/slot-one-v{iter}");
        let body = if iter % 2 == 1 {
            format!("one-{iter}-{large_pad}")
        } else {
            format!("one-{iter}")
        };
        store.apply_wal_op(&custom_put_op(2, 1, &slug, &body, iter + 1));
        if iter % 2 == 0 {
            store.checkpoint_flush(&sim).unwrap();
        }
    }
    stop.store(true, Ordering::Relaxed);
    for h in readers {
        h.join().unwrap();
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn acl_cache_binds_roaring_instance_and_dirty_gen_across_demotion() {
    let dir = unique_tmp_dir("acl-cache-roaring-gen");
    let roaring = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 9,
        is_public_world: false,
        allowed_principals: BTreeSet::from(["alice".to_string()]),
    });

    // Seed public slot 5 in both stores.
    let seed_put = sample_put_op(5, 0, true);
    roaring.apply_wal_op(&seed_put, Some(0), Some(0)).unwrap();
    acl.apply_wal_op(&seed_put);
    let snap = empty_snap();
    assert!(acl.allowed_pages(Some("bob"), &roaring, &snap).unwrap().contains(5));

    // Apply privatizing PutPage(slot=5, acl_ref=9, is_public_world=false) to ACL FIRST,
    // read while roaring is still pre-update (simulating concurrent lock ordering window),
    // then apply the same PutPage to roaring.
    let demote_put = sample_put_op(5, 9, false);
    acl.apply_wal_op(&demote_put);
    let _stale_window_read = acl.allowed_pages(Some("bob"), &roaring, &snap).unwrap();
    roaring.apply_wal_op(&demote_put, Some(0), Some(0)).unwrap();

    // Subsequent allowed_pages MUST NOT reuse the stale cached bitmap from before roaring updated!
    assert!(
        !acl.allowed_pages(Some("bob"), &roaring, &snap).unwrap().contains(5),
        "acl cache must invalidate on roaring dirty_gen change so privatized slot never leaks"
    );
    assert!(acl.allowed_pages(Some("alice"), &roaring, &snap).unwrap().contains(5));

    // Also verify a distinct rebuilt DemandRoaringIndex instance never reuses a prior instance's cache.
    let dir2 = unique_tmp_dir("acl-cache-roaring-instance-2");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(9);
    input.public_pages.insert(9);
    input.by_acl.entry(0).or_default().insert(9);
    let roaring2 = DemandRoaringIndex::build(&dir2, &input).unwrap();
    let bm2 = acl.allowed_pages(Some("bob"), &roaring2, &snap).unwrap();
    assert!(bm2.contains(9));
    assert!(!bm2.contains(5));

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}

#[test]
fn meta_rebuild_and_compaction_fail_closed_on_corrupt_companions_and_oversized_body_len() {
    // A. Truncated slug_pool causes rebuild_slug_hash_and_scan_authoritative to fail closed and keep slug_deltas.bin.
    let dir_a = unique_tmp_dir("meta-rebuild-fail-closed-slug");
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store_a = DemandMetaStore::open_or_empty(&dir_a).unwrap();
    store_a.apply_wal_op(&custom_put_op(1, 0, "notes/live-page", "real body", 1));
    store_a.checkpoint_flush(&sim).unwrap();
    assert!(dir_a.join("slug_deltas.bin").exists());
    let (_mp, sp, _bp) = gbrain_meta_graph::meta::active_meta_paths(&dir_a).unwrap();
    std::fs::write(&sp, b"").unwrap();
    let err = DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir_a, |_, _, _, _, _| {})
        .expect_err("truncated slug_pool must fail closed on rebuild");
    assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    assert!(
        dir_a.join("slug_deltas.bin").exists(),
        "failed rebuild must not delete slug_deltas.bin"
    );
    let _ = std::fs::remove_dir_all(&dir_a);

    // B. Missing bodies file for a live slot with body_len > 0 fails closed on rebuild.
    let dir_b = unique_tmp_dir("meta-rebuild-fail-closed-bodies");
    let store_b = DemandMetaStore::open_or_empty(&dir_b).unwrap();
    store_b.apply_wal_op(&custom_put_op(1, 0, "notes/live-body", "body payload", 1));
    store_b.checkpoint_flush(&sim).unwrap();
    let (_mp_b, _sp_b, bp_b) = gbrain_meta_graph::meta::active_meta_paths(&dir_b).unwrap();
    std::fs::remove_file(&bp_b).unwrap();
    let err_b =
        DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir_b, |_, _, _, _, _| {})
            .expect_err("missing bodies file must fail closed on rebuild");
    assert_eq!(err_b.kind(), std::io::ErrorKind::InvalidData);
    let _ = std::fs::remove_dir_all(&dir_b);

    // C. Corrupt 2 GiB body_len in meta_fixed fails closed with InvalidData in physical_purge_slot without OOM.
    let dir_c = unique_tmp_dir("meta-purge-oversized-body-len");
    let store_c = DemandMetaStore::open_or_empty(&dir_c).unwrap();
    store_c.apply_wal_op(&custom_put_op(1, 0, "notes/slot-zero", "zero body", 1));
    store_c.apply_wal_op(&custom_put_op(2, 1, "notes/slot-one", "one body", 1));
    store_c.checkpoint_flush(&sim).unwrap();
    drop(store_c);
    let (mp_c, _sp_c, bp_c) = gbrain_meta_graph::meta::active_meta_paths(&dir_c).unwrap();
    let before_bodies_len = std::fs::metadata(&bp_c).unwrap().len();
    let mut raw_meta = std::fs::read(&mp_c).unwrap();
    // body_len sits at byte offset 40..44 within each 64-byte FixedPageMeta record.
    raw_meta[40..44].copy_from_slice(&(0x8000_0000_u32).to_le_bytes());
    std::fs::write(&mp_c, &raw_meta).unwrap();
    let reopened_c = DemandMetaStore::open_or_empty(&dir_c).unwrap();
    let err_c = reopened_c
        .physical_purge_slot(0)
        .expect_err("corrupt 2 GiB body_len must return InvalidData instead of OOM");
    assert_eq!(err_c.kind(), std::io::ErrorKind::InvalidData);
    assert_eq!(
        std::fs::metadata(&bp_c).unwrap().len(),
        before_bodies_len,
        "failed purge must not extend bodies file past EOF"
    );
    let _ = std::fs::remove_dir_all(&dir_c);

    // D. Corrupt 2 GiB body_len on SURVIVING slot 1 while purging slot 0 hits compact_active_generation_locked.
    let dir_d = unique_tmp_dir("meta-compact-surviving-oversized-body-len");
    let store_d = DemandMetaStore::open_or_empty(&dir_d).unwrap();
    store_d.apply_wal_op(&custom_put_op(1, 0, "notes/slot-zero", "zero body", 1));
    store_d.apply_wal_op(&custom_put_op(2, 1, "notes/slot-one", "one body", 1));
    store_d.checkpoint_flush(&sim).unwrap();
    drop(store_d);
    let (mp_d, _sp_d, _bp_d) = gbrain_meta_graph::meta::active_meta_paths(&dir_d).unwrap();
    let mut raw_meta_d = std::fs::read(&mp_d).unwrap();
    // Corrupt surviving slot 1's body_len (record offset 64 + field offset 40..44).
    raw_meta_d[64 + 40..64 + 44].copy_from_slice(&(0x8000_0000_u32).to_le_bytes());
    std::fs::write(&mp_d, &raw_meta_d).unwrap();
    let reopened_d = DemandMetaStore::open_or_empty(&dir_d).unwrap();
    let err_d = reopened_d
        .physical_purge_slot(0)
        .expect_err("corrupt surviving slot body_len must fail closed in compact_active_generation_locked");
    assert_eq!(err_d.kind(), std::io::ErrorKind::InvalidData);
    let _ = std::fs::remove_dir_all(&dir_d);

    // E. Unaligned trailing byte in meta_fixed fails closed in rebuild, count_page_states_at, and compaction.
    let dir_e = unique_tmp_dir("meta-unaligned-fixed");
    let store_e = DemandMetaStore::open_or_empty(&dir_e).unwrap();
    store_e.apply_wal_op(&custom_put_op(1, 0, "notes/aligned", "aligned body", 1));
    store_e.checkpoint_flush(&sim).unwrap();
    drop(store_e);
    let (mp_e, _sp_e, _bp_e) = gbrain_meta_graph::meta::active_meta_paths(&dir_e).unwrap();
    let mut unaligned = std::fs::read(&mp_e).unwrap();
    unaligned.push(0xAB);
    std::fs::write(&mp_e, &unaligned).unwrap();
    assert_eq!(
        DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir_e, |_, _, _, _, _| {})
            .expect_err("unaligned meta_fixed must fail rebuild")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        DemandMetaStore::count_page_states_at(&dir_e)
            .expect_err("unaligned meta_fixed must fail count_page_states_at")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    let _ = std::fs::remove_dir_all(&dir_e);
}

#[test]
fn roaring_load_deltas_rejects_gbrdel03_section_boundary_truncation() {
    let dir = unique_tmp_dir("roaring-gbrdel03-trunc");
    let idx = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    idx.apply_wal_op(
        &WalOp::UpdatePolicy {
            acl_ref: 42,
            policy_json: "{}".into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 1,
        },
        None,
        None,
    )
    .unwrap();
    idx.persist_acl_and_live_updates().unwrap();
    drop(idx);

    let deltas_path = dir.join("roaring_deltas.bin");
    let full = std::fs::read(&deltas_path).unwrap();
    assert_eq!(&full[0..8], b"GBRDEL03");
    // Exact trailing v3 section for 1 acl_policy_public entry is 4 (count) + 5 (u32 + u8) = 9 bytes.
    assert!(full.len() > 9);
    std::fs::write(&deltas_path, &full[..full.len() - 9]).unwrap();
    let err = DemandRoaringIndex::open_or_empty(&dir)
        .err()
        .expect("GBRDEL03 truncated right before acl_policy_public must fail closed");
    assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_gap_slot_delete_and_policy_update_never_leak_or_destroy_slot_zero_slug() {
    let dir = unique_tmp_dir("meta-gap-slot-isolation");
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();

    // Seed private slot 0 and public slot 2 so slot 1 is an all-zero unallocated gap.
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 1,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "memory/members/alice-example".into(),
        title: "Alice".into(),
        page_type: "member".into(),
        body: "private member notes".into(),
        acl_ref: 7,
        is_public_world: false,
        member_owner_id: Some("alice-example".into()),
        effective_date_us: 1,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.apply_wal_op(&custom_put_op(3, 2, "notes/public-two", "slot two", 1));
    store.checkpoint_flush(&sim).unwrap();

    // UpdatePolicy targeting unallocated gap slot 1 must NEVER materialize a live phantom page.
    store.apply_wal_op(&WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: "{}".into(),
        is_public_world: true,
        affected_slots: vec![1],
        new_policy_epoch: 1,
    });
    assert!(
        store.get_page_by_slot(1, &empty_snap()).unwrap().is_none(),
        "gap slot 1 must remain None after UpdatePolicy"
    );
    store.checkpoint_flush(&sim).unwrap();
    assert!(
        store.get_page_by_slot(1, &empty_snap()).unwrap().is_none(),
        "gap slot 1 must remain None after checkpoint_flush"
    );

    // DeletePage + checkpoint_flush + physical_purge_slot on gap slot 1 must NEVER touch slot 0's slug.
    store.apply_wal_op(&WalOp::DeletePage {
        page_id: 99,
        dense_slot: 1,
        deleted_at_us: 50,
        request_id: None,
    });
    store.checkpoint_flush(&sim).unwrap();
    store.physical_purge_slot(1).unwrap();

    let s0 = store
        .get_page_by_slot(0, &empty_snap())
        .unwrap()
        .expect("slot 0 must survive gap purge");
    assert_eq!(s0.slug, "memory/members/alice-example");
    assert_eq!(
        store
            .lookup_slug_in_source("default", "memory/members/alice-example")
            .unwrap(),
        Some(0)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn acl_per_slot_acl0_update_policy_preserves_policy0_denials_and_persists_epoch() {
    let dir = unique_tmp_dir("acl-per-slot-acl0-policy");
    let roaring = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();

    // Seed private slot 10 under acl_ref=0 and grant alice, plus grant+revoke bob on acl_ref=0.
    roaring
        .apply_wal_op(&sample_put_op(10, 0, false), Some(0), Some(0))
        .unwrap();
    acl.grant_principal("alice", 0);
    acl.grant_principal("bob", 0);
    acl.revoke_principal("bob", None);
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 0,
        is_public_world: true,
        allowed_principals: BTreeSet::from(["reader-example".into()]),
    });
    assert!(acl.allowed_pages(Some("reader-example"), &roaring, &empty_snap()).unwrap().contains(10));
    acl.persist(1, 1).unwrap();

    // Apply a per-slot acl_ref=0 UpdatePolicy with empty policy_json and non-empty affected_slots.
    acl.apply_wal_op(&WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: "{}".into(),
        is_public_world: true,
        affected_slots: vec![11],
        new_policy_epoch: 5,
    });

    let snap = ConsistentSnapshot {
        checkpoint_lsn: Lsn::ZERO,
        durable_lsn: Lsn(5),
        policy_epoch: 5,
        caller_grant_epoch: 1,
        wal_tail_mask: WalTailMask::default(),
    };
    assert!(
        acl.allowed_pages(Some("alice"), &roaring, &snap)
            .unwrap()
            .contains(10),
        "alice's policy-0 grant must not be wiped by a per-slot acl_ref=0 UpdatePolicy"
    );
    assert!(acl.allowed_pages(Some("reader-example"), &roaring, &snap).unwrap().contains(10));
    assert!(
        !acl.allowed_pages(Some("bob"), &roaring, &snap)
            .unwrap()
            .contains(10),
        "bob must remain denied after a per-slot acl_ref=0 UpdatePolicy"
    );

    // Persisting after epoch advance must update acl_state.bin even when policy map did not change.
    acl.persist(5, 1).unwrap();
    drop(acl);
    let reopened = Policy5AclCache::open_or_empty(&dir).unwrap();
    assert_eq!(reopened.epochs(), (5, 1));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[cfg(unix)]
fn meta_write_paths_refuse_symlinks_and_enforce_0600_0700_modes() {
    use std::os::unix::fs::PermissionsExt;

    // A. Symlink planted at meta_fixed.bin before checkpoint_flush fails closed without touching target.
    let dir_sym = unique_tmp_dir("meta-rw-symlink-refuse");
    let outside_dir = unique_tmp_dir("meta-rw-symlink-outside");
    let outside_file = outside_dir.join("target.bin");
    std::fs::write(&outside_file, b"untouched-sentinel").unwrap();
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store = DemandMetaStore::open_or_empty(&dir_sym).unwrap();
    store.apply_wal_op(&custom_put_op(1, 0, "notes/one", "body", 1));
    std::os::unix::fs::symlink(&outside_file, dir_sym.join("meta_fixed.bin")).unwrap();
    let err = store
        .checkpoint_flush(&sim)
        .expect_err("checkpoint_flush must refuse symlinked meta_fixed.bin");
    assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
    assert_eq!(std::fs::read(&outside_file).unwrap(), b"untouched-sentinel");
    let _ = std::fs::remove_dir_all(&dir_sym);
    let _ = std::fs::remove_dir_all(&outside_dir);

    // B. Store root enforces 0o700 and persisted data files enforce 0o600 on Unix.
    let parent = unique_tmp_dir("meta-perm-parent");
    let store_dir = parent.join("fresh-store");
    let meta = DemandMetaStore::open_or_empty(&store_dir).unwrap();
    meta.apply_wal_op(&custom_put_op(1, 0, "notes/private", "body", 1));
    meta.checkpoint_flush(&sim).unwrap();

    let facts = FactStore::open_or_empty(&store_dir).unwrap();
    facts.insert_fact(
        1,
        "default",
        Some("alice".into()),
        Some("notes/private".into()),
        Some(0),
        "private fact",
        1024,
        1,
    );
    facts.persist().unwrap();

    let acl = Policy5AclCache::open_or_empty(&store_dir).unwrap();
    acl.grant_principal("alice", 1);
    acl.persist(1, 1).unwrap();

    let root_mode = std::fs::metadata(&store_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(root_mode, 0o700, "store root must have mode 0o700");
    let (mp, sp, bp) = gbrain_meta_graph::meta::active_meta_paths(&store_dir).unwrap();
    for fpath in [
        mp,
        sp,
        bp,
        store_dir.join("facts_store.json"),
        store_dir.join("acl_state.bin"),
    ] {
        let mode = std::fs::metadata(&fpath).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode,
            0o600,
            "data file {} must have mode 0o600, got {:o}",
            fpath.display(),
            mode
        );
    }
    let _ = std::fs::remove_dir_all(&parent);
}

#[test]
fn fact_store_reused_soft_deleted_slot_evicts_prior_private_page_facts() {
    let dir = unique_tmp_dir("facts-reused-slot-evict");
    let roaring = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    let facts = FactStore::open_or_empty(&dir).unwrap();

    // 1. Seed private member page on slot 5 with a confidential fact.
    let priv_put = WalOp::PutPage {
        page_id: 1,
        dense_slot: 5,
        source_id: "default".into(),
        slug: "memory/members/alice-example".into(),
        title: "Alice Private".into(),
        page_type: "member".into(),
        body: "private body".into(),
        acl_ref: 9,
        is_public_world: false,
        member_owner_id: Some("alice-example".into()),
        effective_date_us: 1,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    };
    roaring.apply_wal_op(&priv_put, Some(0), Some(0)).unwrap();
    acl.apply_wal_op(&priv_put);
    facts.insert_fact(
        1,
        "default",
        Some("alice-example".into()),
        Some("memory/members/alice-example".into()),
        Some(5),
        "Alice confidential salary note",
        1024,
        1,
    );

    // 2. Soft-delete slot 5, then reuse slot 5 with a DIFFERENT public page.
    let del = WalOp::DeletePage {
        page_id: 1,
        dense_slot: 5,
        deleted_at_us: 10,
        request_id: None,
    };
    roaring.apply_wal_op(&del, None, None).unwrap();
    acl.apply_wal_op(&del);
    facts.apply_wal_op(&del);

    let pub_reuse = custom_put_op(2, 5, "docs/public-guide", "public content", 2);
    roaring.apply_wal_op(&pub_reuse, Some(0), Some(0)).unwrap();
    acl.apply_wal_op(&pub_reuse);
    facts.apply_wal_op(&pub_reuse);

    let snap = empty_snap();
    let allowed = acl.allowed_pages(Some("ungranted"), &roaring, &snap).unwrap();
    assert!(allowed.contains(5), "ungranted caller can see new public slot 5");
    assert!(
        facts
            .lexical_search("confidential", &snap, Some(&allowed))
            .is_empty(),
        "prior private page facts must be evicted when slot 5 is reused by a different page"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn roaring_generation_rebuild_ignores_stale_legacy_deltas_after_pointer_swap() {
    let dir = unique_tmp_dir("roaring-gen-rebuild-crash-safe");
    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 9,
        is_public_world: false,
        allowed_principals: BTreeSet::from(["alice".to_string()]),
    });

    // 1. Seed gen 1 with slot 7 public and persist deltas.
    let idx1 = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    idx1.apply_wal_op(&sample_put_op(7, 0, true), Some(0), Some(0))
        .unwrap();
    idx1.persist_acl_and_live_updates().unwrap();
    let legacy_deltas_bytes = std::fs::read(dir.join("roaring_deltas.bin")).unwrap();
    drop(idx1);

    // 2. Rebuild generation with slot 7 now private (acl_ref=9, NOT in public_pages).
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(7);
    input.by_acl.entry(9).or_default().insert(7);
    let _idx2 = DemandRoaringIndex::build(&dir, &input).unwrap();
    assert!(dir.join("roaring_gen.json").exists());

    // 3. Simulate a crash right after roaring_gen.json swap before old roaring_deltas.bin was unlinked.
    std::fs::write(dir.join("roaring_deltas.bin"), &legacy_deltas_bytes).unwrap();

    let reopened = DemandRoaringIndex::open_or_empty(&dir).unwrap();
    let snap = empty_snap();
    assert!(
        !reopened.public_pages_arc().unwrap().contains(7),
        "generation-bound roaring_gen.json must ignore stale legacy roaring_deltas.bin"
    );
    assert!(
        !acl.allowed_pages(Some("ungranted"), &reopened, &snap)
            .unwrap()
            .contains(7),
        "ungranted caller must not see newly privatized slot 7 from stale legacy deltas"
    );
    assert!(
        acl.allowed_pages(Some("alice"), &reopened, &snap)
            .unwrap()
            .contains(7)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fact_store_put_page_preserves_slugless_live_facts_and_evicts_same_slug_new_page_id() {
    let dir = unique_tmp_dir("facts-slugless-and-same-slug-reuse");
    let facts = FactStore::open_or_empty(&dir).unwrap();
    let snap = empty_snap();

    // 1. Live PutPage on slot 5 preserves a slugless fact bound to the same active page_id.
    facts.apply_wal_op(&WalOp::PutPage {
        page_id: 101,
        dense_slot: 5,
        source_id: "default".into(),
        slug: "notes/shared-slot".into(),
        title: "First".into(),
        page_type: "note".into(),
        body: "body v1".into(),
        acl_ref: 9,
        is_public_world: false,
        member_owner_id: None,
        effective_date_us: 100,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    facts.insert_fact(
        1,
        "default",
        Some("alice-example".into()),
        None,
        Some(5),
        "live slugless canary phrase",
        1024,
        1,
    );
    facts.insert_fact(
        2,
        "default",
        Some("alice-example".into()),
        Some("notes/shared-slot".into()),
        Some(5),
        "private same-slug canary phrase",
        1024,
        1,
    );

    // Same page_id live update must keep BOTH slugless and matching-slug facts.
    facts.apply_wal_op(&WalOp::PutPage {
        page_id: 101,
        dense_slot: 5,
        source_id: "default".into(),
        slug: "notes/shared-slot".into(),
        title: "First rev 2".into(),
        page_type: "note".into(),
        body: "body v2".into(),
        acl_ref: 9,
        is_public_world: false,
        member_owner_id: None,
        effective_date_us: 150,
        revision: 2,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    let mut allowed = RoaringBitmap::new();
    allowed.insert(5);
    assert_eq!(
        facts
            .lexical_search("live slugless canary phrase", &snap, Some(&allowed))
            .len(),
        1,
        "live PutPage on same page_id must preserve slugless facts"
    );

    // 2. Soft-delete page_id=101 on slot 5, then reuse the exact same (source_id, slug, slot)
    //    for a new public page_id=202; prior private page facts MUST be evicted.
    facts.apply_wal_op(&WalOp::DeletePage {
        page_id: 101,
        dense_slot: 5,
        deleted_at_us: 200,
        request_id: None,
    });
    facts.apply_wal_op(&WalOp::PutPage {
        page_id: 202,
        dense_slot: 5,
        source_id: "default".into(),
        slug: "notes/shared-slot".into(),
        title: "Public Replacement".into(),
        page_type: "note".into(),
        body: "public replacement".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 300,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    assert!(
        facts
            .lexical_search("private same-slug canary phrase", &snap, Some(&allowed))
            .is_empty(),
        "new public page reusing same (source_id, slug, slot) must evict prior soft-deleted page facts"
    );
    assert!(
        facts
            .lexical_search("live slugless canary phrase", &snap, Some(&allowed))
            .is_empty(),
        "new public page reusing slot must evict prior slugless page facts"
    );

    // 3. Even without DeletePage, a live PutPage with a NEW page_id=303 on slot 5 must evict page 202's facts.
    facts.insert_fact(
        3,
        "default",
        Some("acme-example".into()),
        Some("notes/shared-slot".into()),
        Some(5),
        "page 202 bound fact",
        1024,
        1,
    );
    facts.apply_wal_op(&WalOp::PutPage {
        page_id: 303,
        dense_slot: 5,
        source_id: "default".into(),
        slug: "notes/shared-slot".into(),
        title: "Third Page".into(),
        page_type: "note".into(),
        body: "third body".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 400,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    assert!(
        facts
            .lexical_search("page 202 bound fact", &snap, Some(&allowed))
            .is_empty(),
        "live slot overwrite by a different page_id must evict prior page facts"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_build_from_iter_versions_sidecars_and_ignores_stale_legacy_files_after_swap() {
    let dir = unique_tmp_dir("meta-versioned-sidecars");
    let sim = gbrain_wal::fs::SimDiskFs::new();

    // Seed legacy unversioned store with stale acl policy (acl_ref=9 public), slug_deltas, chunks_auth, and dicts.
    let store = DemandMetaStore::open_or_empty(&dir).unwrap();
    store.apply_wal_op(&WalOp::UpdatePolicy {
        acl_ref: 9,
        policy_json: "{}".into(),
        is_public_world: true,
        affected_slots: vec![],
        new_policy_epoch: 1,
    });
    store.apply_wal_op(&WalOp::PutPage {
        page_id: 1,
        dense_slot: 0,
        source_id: "default".into(),
        slug: "legacy/old-slug".into(),
        title: "Legacy".into(),
        page_type: "legacy_type".into(),
        body: "legacy body".into(),
        acl_ref: 9,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 100,
        revision: 1,
        chunks: vec![gbrain_contract::WalChunkPayload {
            chunk_id: 1,
            section_id: 0,
            emb_state: 0,
            text: "legacy chunk canary".into(),
        }],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    });
    store.checkpoint_flush(&sim).unwrap();
    let legacy_dicts = std::fs::read(dir.join("meta_dicts.json")).unwrap();
    let legacy_slugs = std::fs::read(dir.join("slug_deltas.bin")).unwrap();
    let legacy_chunks = std::fs::read(dir.join("chunks_auth.json")).unwrap();
    let legacy_acl = std::fs::read(dir.join("meta_acl_policies.json")).unwrap();
    drop(store);

    // Also persist authoritative acl_state.bin marking acl_ref=9 private.
    let acl = Policy5AclCache::open_or_empty(&dir).unwrap();
    acl.upsert_policy(AclPolicyRule {
        acl_ref: 9,
        is_public_world: false,
        allowed_principals: ["alice-example".to_string()].into_iter().collect(),
    });
    acl.persist(2, 0).unwrap();

    // Rebuild generation 0 with fresh private page on slot 0 and fresh dicts.
    let mut type_names = HashMap::new();
    type_names.insert("fresh_type".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);
    let fresh = vec![MetaBuildEntry {
        dense_slot: 0,
        page_id: 2,
        revision: 1,
        effective_date_us: 200,
        deleted_at_us: 0,
        acl_ref: 9,
        first_chunk_id: 0,
        type_id: 0,
        source_id: 0,
        chunk_count: 0,
        flags: 0,
        slug: "fresh/private-page".into(),
        title: "Fresh".into(),
        body: "fresh private body".into(),
    }];
    let _rebuilt =
        DemandMetaStore::build_from_entries(&dir, &fresh, &type_names, &source_names).unwrap();

    // Simulate a crash right after meta_gen.json swap before legacy sidecars were unlinked.
    std::fs::write(dir.join("meta_dicts.json"), &legacy_dicts).unwrap();
    std::fs::write(dir.join("slug_deltas.bin"), &legacy_slugs).unwrap();
    std::fs::write(dir.join("chunks_auth.json"), &legacy_chunks).unwrap();
    std::fs::write(dir.join("meta_acl_policies.json"), &legacy_acl).unwrap();

    let reopened = DemandMetaStore::open_or_empty(&dir).unwrap();
    let snap = empty_snap();
    assert_eq!(reopened.lookup_slug("legacy/old-slug").unwrap(), None);
    assert_eq!(reopened.lookup_slug("fresh/private-page").unwrap(), Some(0));
    let pv = reopened.get_page_by_slot(0, &snap).unwrap().unwrap();
    assert!(
        !pv.is_public_world,
        "stale legacy meta_acl_policies.json must not shadow acl_state.bin"
    );
    assert!(
        DemandMetaStore::load_authoritative_chunks(&dir)
            .unwrap()
            .is_empty(),
        "stale legacy chunks_auth.json must be ignored by versioned meta_gen.json"
    );
    assert_eq!(reopened.intern_type("fresh_type"), 0);
    assert_ne!(reopened.intern_type("legacy_type"), 0);

    // Missing required meta_dicts.gen0.json must fail closed on open_or_empty.
    drop(reopened);
    std::fs::remove_file(dir.join("meta_dicts.gen0.json")).unwrap();
    assert_eq!(
        DemandMetaStore::open_or_empty(&dir)
            .err()
            .expect("missing versioned meta_dicts must fail closed")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[cfg(unix)]
fn meta_open_or_empty_preserves_readonly_dir_mode_and_refuses_symlink_root() {
    use std::os::unix::fs::PermissionsExt;

    let parent = unique_tmp_dir("meta-readonly-dir-and-symlink");
    let ro_dir = parent.join("ro-store");
    let sim = gbrain_wal::fs::SimDiskFs::new();
    let store = DemandMetaStore::open_or_empty(&ro_dir).unwrap();
    store.apply_wal_op(&custom_put_op(1, 0, "notes/ro", "ro body", 1));
    store.checkpoint_flush(&sim).unwrap();
    drop(store);

    // Make store root read+execute only (0o500); open_or_empty must succeed without mutating mode.
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    let reopened = DemandMetaStore::open_or_empty(&ro_dir).unwrap();
    assert_eq!(reopened.lookup_slug("notes/ro").unwrap(), Some(0));
    let after_mode = std::fs::metadata(&ro_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        after_mode, 0o500,
        "open_or_empty must not mutate existing 0o500 directory permissions"
    );
    drop(reopened);

    // Symlinked store root must fail closed with PermissionDenied without modifying target mode.
    let target_dir = parent.join("outside-target");
    std::fs::create_dir(&target_dir).unwrap();
    std::fs::set_permissions(&target_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let sym_root = parent.join("symlink-root");
    std::os::unix::fs::symlink(&target_dir, &sym_root).unwrap();
    let err = DemandMetaStore::open_or_empty(&sym_root)
        .err()
        .expect("symlinked store root must be rejected");
    assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
    assert_eq!(
        std::fs::metadata(&target_dir).unwrap().permissions().mode() & 0o777,
        0o755,
        "symlink target directory permissions must remain untouched"
    );

    // Restore write permission so cleanup succeeds.
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let _ = std::fs::remove_dir_all(&parent);
}

#[test]
fn meta_rebuild_count_and_compaction_fail_closed_when_meta_gen_target_missing() {
    let dir = unique_tmp_dir("meta-missing-gen-target");
    let mut type_names = HashMap::new();
    type_names.insert("note".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);
    let entries = vec![MetaBuildEntry {
        dense_slot: 0,
        page_id: 1,
        revision: 1,
        effective_date_us: 100,
        deleted_at_us: 0,
        acl_ref: 0,
        first_chunk_id: 0,
        type_id: 0,
        source_id: 0,
        chunk_count: 0,
        flags: FLAG_PUBLIC_WORLD,
        slug: "notes/gen-target".into(),
        title: "Gen".into(),
        body: "gen body".into(),
    }];
    let store = DemandMetaStore::build_from_entries(&dir, &entries, &type_names, &source_names).unwrap();
    let (mp, _sp, _bp) = gbrain_meta_graph::meta::active_meta_paths(&dir).unwrap();
    std::fs::remove_file(&mp).unwrap();

    assert_eq!(
        DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(&dir, |_, _, _, _, _| {})
            .expect_err("missing meta_gen target must fail rebuild")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        DemandMetaStore::count_page_states_at(&dir)
            .expect_err("missing meta_gen target must fail count_page_states_at")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    // Purging an existing disk slot calls physical_purge_slot_locked -> fails closed on missing meta_fixed.
    assert!(
        store.physical_purge_slot(0).is_err(),
        "physical_purge_slot must fail closed when active meta_fixed is missing"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn write_atomic_and_build_survive_preexisting_tmp_files_without_deleting_unowned() {
    let dir = unique_tmp_dir("meta-preexisting-tmp");
    let pid = std::process::id();
    // Simulate orphaned PID-1 temp files from a prior crash (both legacy sequential and arbitrary).
    let orphan_meta = dir.join(format!("meta_gen.json.tmp.{pid}.1"));
    let orphan_slug = dir.join(format!("slug_pool.gen0.bin.tmp.{pid}.1"));
    for seq in 0..400 {
        for name in ["slug_pool.gen0.bin", "meta_gen.json", "bodies.gen0.bin"] {
            std::fs::write(dir.join(format!("{name}.tmp.{pid}.{seq}")), b"unowned").unwrap();
        }
    }
    std::fs::write(&orphan_meta, b"preexisting-orphan-meta").unwrap();
    std::fs::write(&orphan_slug, b"preexisting-orphan-slug").unwrap();

    let mut type_names = HashMap::new();
    type_names.insert("note".to_string(), 0);
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0);
    let entries = vec![MetaBuildEntry {
        dense_slot: 0,
        page_id: 1,
        revision: 1,
        effective_date_us: 100,
        deleted_at_us: 0,
        acl_ref: 0,
        first_chunk_id: 0,
        type_id: 0,
        source_id: 0,
        chunk_count: 0,
        flags: FLAG_PUBLIC_WORLD,
        slug: "notes/orphan-safe".into(),
        title: "Safe".into(),
        body: "safe body".into(),
    }];
    let built =
        DemandMetaStore::build_from_entries(&dir, &entries, &type_names, &source_names).unwrap();
    assert_eq!(built.lookup_slug("notes/orphan-safe").unwrap(), Some(0));
    assert_eq!(
        std::fs::read(&orphan_meta).unwrap(),
        b"preexisting-orphan-meta",
        "unowned pre-existing tmp file must never be deleted"
    );
    assert_eq!(
        std::fs::read(&orphan_slug).unwrap(),
        b"preexisting-orphan-slug",
        "unowned pre-existing slug tmp file must never be deleted"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn roaring_disk_bytes_gen_pointer_validation_tags_fail_closed_and_acl_version() {
    let dir = unique_tmp_dir("roaring-gen-tags-disk-bytes");
    let mut input = RoaringBuildInput::default();
    input.live_pages.insert(0);
    input.live_pages.insert(1);
    input.public_pages.insert(0);
    input.public_pages.insert(1);
    input.by_tag.entry(77).or_default().insert(0);
    input.by_tag.entry(77).or_default().insert(1);
    let idx = DemandRoaringIndex::build(&dir, &input).unwrap();
    assert!(
        idx.disk_bytes() > 0,
        "disk_bytes() must report active versioned roaring_idx_gN.bin size"
    );

    // Versioned tags round-trip + purge_slot_from_authoritative_tags.
    let tags_before = DemandRoaringIndex::load_authoritative_tags(&dir).unwrap();
    assert!(tags_before.get(&77).unwrap().contains(0));
    assert!(tags_before.get(&77).unwrap().contains(1));
    DemandRoaringIndex::purge_slot_from_authoritative_tags(&dir, 0).unwrap();
    let tags_after = DemandRoaringIndex::load_authoritative_tags(&dir).unwrap();
    assert!(!tags_after.get(&77).unwrap().contains(0));
    assert!(tags_after.get(&77).unwrap().contains(1));

    // Missing generation-pinned tags_auth fails closed across open_or_empty, load, and purge.
    drop(idx);
    std::fs::remove_file(dir.join("page_tags_auth_g1.json")).unwrap();
    assert_eq!(
        DemandRoaringIndex::open_or_empty(&dir)
            .err()
            .expect("missing pinned tags_auth must fail open_or_empty")
            .kind(),
        std::io::ErrorKind::NotFound
    );
    assert_eq!(
        DemandRoaringIndex::load_authoritative_tags(&dir)
            .expect_err("missing pinned tags_auth must fail load_authoritative_tags")
            .kind(),
        std::io::ErrorKind::NotFound
    );
    assert_eq!(
        DemandRoaringIndex::purge_slot_from_authoritative_tags(&dir, 1)
            .expect_err("missing pinned tags_auth must fail purge_slot_from_authoritative_tags")
            .kind(),
        std::io::ErrorKind::NotFound
    );

    // Path-traversal in roaring_gen.json fails closed with InvalidData.
    std::fs::write(
        dir.join("roaring_gen.json"),
        r#"{"generation":1,"roaring_idx":"../escape.bin","page_chunks":"page_chunks_g1.bin","tags_auth":null,"roaring_deltas":"roaring_deltas_g1.bin"}"#,
    )
    .unwrap();
    assert_eq!(
        DemandRoaringIndex::open_or_empty(&dir)
            .err()
            .expect("traversal filename in roaring_gen.json must fail closed")
            .kind(),
        std::io::ErrorKind::InvalidData
    );

    // Missing roaring_idx_g1.bin fails closed with NotFound.
    std::fs::write(
        dir.join("roaring_gen.json"),
        r#"{"generation":1,"roaring_idx":"roaring_idx_g1.bin","page_chunks":"page_chunks_g1.bin","tags_auth":null,"roaring_deltas":"roaring_deltas_g1.bin"}"#,
    )
    .unwrap();
    std::fs::remove_file(dir.join("roaring_idx_g1.bin")).unwrap();
    assert_eq!(
        DemandRoaringIndex::open_or_empty(&dir)
            .err()
            .expect("missing roaring_idx_g1.bin must fail closed")
            .kind(),
        std::io::ErrorKind::NotFound
    );

    // Unsupported AclStateDisk version fails closed in both open_or_empty and load_policy_public_map.
    let acl_dir = unique_tmp_dir("acl-unsupported-version");
    std::fs::write(
        acl_dir.join("acl_state.bin"),
        r#"{"version":99,"policy_epoch":1,"caller_grant_epoch":1,"policies":{},"caller_grants":{},"revoked_principals":[],"revoked_policy_denials":[]}"#,
    )
    .unwrap();
    assert_eq!(
        Policy5AclCache::open_or_empty(&acl_dir)
            .err()
            .expect("unsupported acl_state.bin version must fail open_or_empty")
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        Policy5AclCache::load_policy_public_map(&acl_dir)
            .expect_err("unsupported acl_state.bin version must fail load_policy_public_map")
            .kind(),
        std::io::ErrorKind::InvalidData
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&acl_dir);
}

#[test]
fn csr_read_disk_range_rejects_inverted_offsets() {
    let dir = unique_tmp_dir("csr-inverted-offsets");
    let _graph = PackedCsrGraph::build(&dir, 2, &[(0, 1, LinkKind::Mention)]).unwrap();
    // Corrupt active out_offsets file from csr_gen.json so node 0 has start=2, end=1 (inverted).
    let gen_json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("csr_gen.json")).unwrap()).unwrap();
    let off_name = gen_json["fwd_off"].as_str().unwrap();
    let off_path = dir.join(off_name);
    let mut off_bytes = std::fs::read(&off_path).unwrap();
    off_bytes[0..4].copy_from_slice(&2_u32.to_le_bytes());
    off_bytes[4..8].copy_from_slice(&1_u32.to_le_bytes());
    std::fs::write(&off_path, &off_bytes).unwrap();

    let reopened = PackedCsrGraph::open_or_empty(&dir).unwrap();
    let err = reopened
        .outlinks(0, None, &empty_snap())
        .expect_err("inverted CSR offset range (end < start) must fail closed");
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    let _ = std::fs::remove_dir_all(&dir);
}
