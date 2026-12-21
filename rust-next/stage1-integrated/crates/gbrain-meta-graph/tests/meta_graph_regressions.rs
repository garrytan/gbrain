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

    // UpdatePolicy on a non-live affected_slot must still mark roaring deltas dirty so slot_acl_override persists.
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
    assert!(roaring_reopened.by_acl(55).unwrap().contains(99));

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
    // Re-putting slot 5 lifts the soft-delete suppression.
    reopened.apply_wal_op(&sample_put_op(5, 0, true));
    assert_eq!(reopened.lexical_search("launched", &empty_snap(), None).len(), 1);

    // Member isolation keys strictly on source_markdown_slug starting with "memory/members/".
    let regular_page_fact = gbrain_meta_graph::FactRecord {
        fact_id: 2,
        source_id: "default".into(),
        entity_slug: Some("memory/members/alice-example".into()),
        source_markdown_slug: Some("notes/public-meeting".into()),
        origin_dense_slot: Some(6),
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
