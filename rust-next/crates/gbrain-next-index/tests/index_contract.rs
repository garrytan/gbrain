//! Comprehensive M2a-2 contract & BM25 parity/multilingual Conditions 2–3 verification suite.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use gbrain_next_domain::{
    AccessScope, CallerAccess, ChunkId, ErrorClass, FolderCoverage, HandleTrustCeiling,
    LocalAuthority, MemberId, PageId, PageReaders, PageSlug, PolicyCaps, Principal,
    QualifiedRuleId, RequestId, SafeText, SourceNamespace, TimestampUs, WireCallerAccess,
};
use gbrain_next_index::{
    Bm25Segment, CompactionMode, CorruptRecoveryPolicy, DEGRADED_INDEX_REBUILDING, FieldKind,
    IndexError, IndexOptions, IngestOptions, LexicalIndex, MatchMode, SearchRequest, bigram_dice,
    current_manifest_path, ingest_markdown_dir, is_cjk_dominant, normalize_nfc, parse_facts_fence,
    tokenize_text,
};
use gbrain_next_storage::{
    BATCH_RECEIPTS, ChunkWriteInput, EXTRACTION_LEDGER, LINKS, OpenOptions as StoreOpen,
    PageWriteInput, PolicyKey, SOURCE_MANIFEST, SectionSpan, Storage, WriteBatch, WriteOp,
};
use redb::{Builder, ConcurrencyMode, ReadableDatabase, ReadableTableMetadata};

fn temp_dir(name: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "gbrain-idx-test-{name}-{}-{nanos}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn ns(s: &str) -> SourceNamespace {
    SourceNamespace::new(s).expect("valid source")
}
fn slug(s: &str) -> PageSlug {
    PageSlug::new(s).expect("valid slug")
}
fn txt(s: &str) -> SafeText {
    SafeText::new(s).expect("valid safe text")
}
fn req_id(s: &str) -> RequestId {
    RequestId::new(s).expect("valid request id")
}
fn ts(us: i64) -> TimestampUs {
    TimestampUs::new(us).expect("valid ts")
}
fn pid(n: u64) -> PageId {
    PageId::new(n).expect("valid page id")
}
fn cid(n: u64) -> ChunkId {
    ChunkId::new(n).expect("valid chunk id")
}
fn local_scope() -> AccessScope {
    let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    AccessScope::trusted_local(&auth, false, false, None, PolicyCaps::default())
}
fn remote_scope(wire: WireCallerAccess) -> AccessScope {
    AccessScope::remote(
        CallerAccess::from_wire(wire).unwrap(),
        None,
        PolicyCaps::default(),
    )
}
fn pub_policy(source: &str) -> PolicyKey {
    PolicyKey::public_world(ns(source))
}
fn priv_policy(source: &str) -> PolicyKey {
    let mut p = PolicyKey::public_world(ns(source));
    p.is_private = true;
    p
}

static NEXT_CHUNK_ID: AtomicU64 = AtomicU64::new(1);

#[allow(clippy::too_many_arguments, reason = "compact test fixture builder")]
fn make_page_op(
    id: u64,
    source: &str,
    sl: &str,
    title: &str,
    body: &str,
    policy: PolicyKey,
    aliases: Vec<&str>,
    member_owner: Option<&str>,
) -> WriteOp {
    let chunk_id = cid(NEXT_CHUNK_ID.fetch_add(1, Ordering::Relaxed));
    let chunks = vec![ChunkWriteInput {
        chunk_id,
        section_id: 0,
        byte_start: 0,
        byte_end: body.len() as u32,
        doc_len: tokenize_text(body).len() as u32,
    }];
    WriteOp::UpsertPage(Box::new(PageWriteInput {
        page_id: pid(id),
        source_id: ns(source),
        slug: slug(sl),
        title: txt(title),
        page_type: txt("note"),
        body: body.to_owned(),
        sections: vec![SectionSpan {
            section_id: 0,
            byte_start: 0,
            byte_end: body.len() as u32,
        }],
        chunks,
        policy,
        member_owner_id: member_owner.map(|m| MemberId::new(m).expect("member id")),
        aliases: aliases.into_iter().map(txt).collect(),
        links: Vec::new(),
        effective_date_us: ts(1_700_000_000_000_000 + id.cast_signed()),
    }))
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "concise test helper taking owned ops vec"
)]
fn commit_ops(index: &LexicalIndex, key: &str, ops: Vec<WriteOp>) {
    for (ci, chunk) in ops.chunks(64).enumerate() {
        let k = if ci == 0 {
            key.to_owned()
        } else {
            format!("{key}-p{ci}")
        };
        let batch = WriteBatch {
            request_id: req_id(&k),
            ops: chunk.to_vec(),
        };
        index.commit(&batch).expect("commit batch");
    }
}

fn open_pair(dir: &Path, opts: IndexOptions) -> (Arc<Storage>, LexicalIndex) {
    let storage = Arc::new(Storage::open(dir, StoreOpen::default()).expect("open storage"));
    let index = LexicalIndex::open(dir, storage.clone(), opts).expect("open index");
    (storage, index)
}

#[test]
fn t01_condition2_incremental_compaction_restart_exact_parity() {
    let dir_live = temp_dir("cond2-live");
    let dir_clean = temp_dir("cond2-clean");
    let opts = IndexOptions {
        compaction_mode: CompactionMode::Manual,
        ..IndexOptions::default()
    };

    let (st1, idx) = open_pair(&dir_live, opts);
    commit_ops(
        &idx,
        "b1",
        vec![
            make_page_op(
                1,
                "notes",
                "p1",
                "Alpha Engine",
                "rust storage engine durability fsync redb wal",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "notes",
                "p2",
                "Beta Ghost",
                "ephemeral ghostword will be edited away soon",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                3,
                "notes",
                "p3",
                "Gamma Delete",
                "softdeleted phantom token disappears completely",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                4,
                "notes",
                "p4",
                "Delta Purge",
                "purged specter token never returns after purge",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                5,
                "notes",
                "p5",
                "Epsilon Search",
                "block max wand bm25 lexical index postings",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                6,
                "notes",
                "p6",
                "Zeta Memory",
                "streaming kway merge bounded pss memory rust",
                pub_policy("notes"),
                vec![],
                None,
            ),
        ],
    );
    let c1 = idx.compact().expect("first compact");
    assert_eq!(c1.cutoff_epoch, 1);

    commit_ops(
        &idx,
        "b2",
        vec![
            make_page_op(
                2,
                "notes",
                "p2",
                "Beta Revised",
                "revisedwand streaming bm25 postings index rust",
                pub_policy("notes"),
                vec![],
                None,
            ),
            WriteOp::SoftDeletePage {
                page_id: pid(3),
                deleted_at_us: ts(1_700_000_100_000_000),
            },
            WriteOp::PurgePage { page_id: pid(4) },
            make_page_op(
                7,
                "notes",
                "p7",
                "Eta Parity",
                "rust bm25 exact score parity durability",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                8,
                "notes",
                "p8",
                "Theta Cache",
                "lazy crc32c verification postings block wand",
                pub_policy("notes"),
                vec![],
                None,
            ),
        ],
    );

    let (_st_clean, clean_idx) = open_pair(&dir_clean, opts);
    commit_ops(
        &clean_idx,
        "clean-all",
        vec![
            make_page_op(
                1,
                "notes",
                "p1",
                "Alpha Engine",
                "rust storage engine durability fsync redb wal",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "notes",
                "p2",
                "Beta Revised",
                "revisedwand streaming bm25 postings index rust",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                5,
                "notes",
                "p5",
                "Epsilon Search",
                "block max wand bm25 lexical index postings",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                6,
                "notes",
                "p6",
                "Zeta Memory",
                "streaming kway merge bounded pss memory rust",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                7,
                "notes",
                "p7",
                "Eta Parity",
                "rust bm25 exact score parity durability",
                pub_policy("notes"),
                vec![],
                None,
            ),
            make_page_op(
                8,
                "notes",
                "p8",
                "Theta Cache",
                "lazy crc32c verification postings block wand",
                pub_policy("notes"),
                vec![],
                None,
            ),
        ],
    );
    clean_idx.compact().expect("clean compact");

    let queries = [
        ("rust bm25 postings", MatchMode::Or),
        ("wand block", MatchMode::Or),
        ("rust durability", MatchMode::And),
        ("revisedwand", MatchMode::Or),
        ("streaming memory", MatchMode::Or),
    ];
    let ghosts = ["ghostword", "phantom", "specter"];
    let scope = local_scope();

    let assert_exact_parity = |candidate: &LexicalIndex, label: &str| {
        for (q, mm) in &queries {
            let mut req = SearchRequest::bm25(*q, 10);
            req.match_mode = *mm;
            let got = candidate.search(&req, &scope).expect("candidate search");
            let exp = clean_idx.search(&req, &scope).expect("clean search");
            assert!(
                !exp.hits.is_empty(),
                "{label}: empty positive control for {q}"
            );
            assert_eq!(
                got.hits.len(),
                exp.hits.len(),
                "{label}: hit len mismatch for {q}"
            );
            for (i, (g, e)) in got.hits.iter().zip(exp.hits.iter()).enumerate() {
                assert_eq!(
                    g.page_id, e.page_id,
                    "{label}: rank {i} page_id mismatch for {q}"
                );
                assert!(
                    (g.score - e.score).abs() < 1e-12,
                    "{label}: rank {i} score drift for {q}: got={} exp={}",
                    g.score,
                    e.score
                );
            }
        }
        for gq in ghosts {
            let res = candidate
                .search(&SearchRequest::bm25(gq, 10), &scope)
                .expect("ghost search");
            assert!(
                res.hits.is_empty(),
                "{label}: ghost hit leaked for {gq}: {:?}",
                res.hits
            );
        }
    };

    assert_exact_parity(&idx, "base+micro+tombstones");

    drop(idx);
    drop(st1);
    let (st2, idx_reopened) = open_pair(&dir_live, opts);
    assert_exact_parity(&idx_reopened, "cold-reopen-before-compact2");

    idx_reopened.compact().expect("second compact");
    assert_exact_parity(&idx_reopened, "post-compact2");
    drop(idx_reopened);
    drop(st2);
    let (_st3, idx_final) = open_pair(&dir_live, opts);
    assert_exact_parity(&idx_final, "post-compact2-reopen");

    let _ = fs::remove_dir_all(&dir_live);
    let _ = fs::remove_dir_all(&dir_clean);
}

#[test]
fn t02_condition3_multilingual_cjk_korean_nfc() {
    let dir = temp_dir("cond3-cjk");
    let (_st, idx) = open_pair(&dir, IndexOptions::default());

    let nfd = "Cafe\u{0301} Re\u{0301}sume\u{0301}";
    let nfc = "Caf\u{00e9} R\u{00e9}sum\u{00e9}";
    assert_eq!(normalize_nfc(nfd), nfc);
    assert_eq!(tokenize_text(nfd), tokenize_text(nfc));
    assert!(is_cjk_dominant("人工智能搜索引擎"));
    assert!(!is_cjk_dominant("rust bm25 search engine"));
    assert!(bigram_dice("人工智能搜索引擎", "人工智能搜索引擎") >= 0.99);
    assert!(bigram_dice("人工智能搜索引擎", "完全不同的内容") < 0.75);

    commit_ops(
        &idx,
        "multi",
        vec![
            make_page_op(
                1,
                "intl",
                "zh",
                "中文搜索",
                "人工智能搜索引擎采用纯Rust实现高性能检索",
                pub_policy("intl"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "intl",
                "ja",
                "日本語",
                "機械学習パイプラインと高速全文検索エンジン",
                pub_policy("intl"),
                vec![],
                None,
            ),
            make_page_op(
                3,
                "intl",
                "ko",
                "한국어",
                "서울에서 데이터베이스 검색 엔진 회의를 진행했습니다",
                pub_policy("intl"),
                vec![],
                None,
            ),
            make_page_op(
                4,
                "intl",
                "fr",
                "french",
                "Caf\u{00e9} architecture note about r\u{00e9}sum\u{00e9} parsing",
                pub_policy("intl"),
                vec![],
                None,
            ),
        ],
    );
    idx.compact().expect("compact intl");
    let scope = local_scope();

    assert_eq!(
        idx.search(&SearchRequest::bm25("人工智能", 5), &scope)
            .unwrap()
            .hits[0]
            .page_id,
        pid(1)
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("検索アルゴリズム", 5), &scope)
            .unwrap()
            .hits[0]
            .page_id,
        pid(2)
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("데이터베이스", 5), &scope)
            .unwrap()
            .hits[0]
            .page_id,
        pid(3)
    );
    let fr = idx
        .search(
            &SearchRequest::bm25("Cafe\u{0301} re\u{0301}sume\u{0301}", 5),
            &scope,
        )
        .unwrap();
    assert_eq!(fr.hits[0].page_id, pid(4));
    assert!(is_cjk_dominant("人工智能和机器学习算法研究报告"));
    assert!(!is_cjk_dominant("Rust storage architecture guide"));
    assert!(bigram_dice("人工智能", "人工智能算法") > 0.5);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t03_acl_fail_closed_matrix_and_remote_public_world_idf() {
    let dir = temp_dir("acl-matrix");
    let (_st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    let princ_alice = Principal::parse_strict("member:alice").unwrap();
    let princ_bob = Principal::parse_strict("member:bob").unwrap();
    let princ_carol = Principal::parse_strict("member:carol").unwrap();
    let rule_pub = QualifiedRuleId::new("eng:public-docs").unwrap();
    let rule_sec = QualifiedRuleId::new("eng:secret-deals").unwrap();

    let pol_pub = PolicyKey::public_world(ns("eng"));
    let pol_priv = priv_policy("eng");
    let mut pol_readers = PolicyKey::public_world(ns("eng"));
    pol_readers.page_readers = PageReaders::AllowList(vec![princ_alice.clone()]);
    pol_readers.folder_rule_ids = vec![rule_pub.clone()];
    let mut pol_folder_sec = PolicyKey::public_world(ns("eng"));
    pol_folder_sec.folder_rule_ids = vec![rule_sec.clone()];
    let mut pol_exception = PolicyKey::public_world(ns("eng"));
    pol_exception.owner_only = true;

    commit_ops(
        &idx,
        "acl-seed",
        vec![
            make_page_op(
                1,
                "eng",
                "public-doc",
                "Public launch memo",
                "quantumflux telemetry baseline shared with everyone",
                pol_pub,
                vec![],
                None,
            ),
            make_page_op(
                2,
                "eng",
                "private-doc",
                "Private board memo",
                "quantumflux confidential term sheet privatezero",
                pol_priv,
                vec![],
                Some("alice"),
            ),
            make_page_op(
                3,
                "eng",
                "explicit-doc",
                "Alice explicit doc",
                "quantumflux explicitreader token for alice",
                pol_readers,
                vec![],
                Some("alice"),
            ),
            make_page_op(
                4,
                "eng",
                "folder-sec-doc",
                "Secret folder doc",
                "quantumflux secretfolder clause",
                pol_folder_sec,
                vec![],
                None,
            ),
            make_page_op(
                5,
                "eng",
                "exception-doc",
                "ACL exception doc",
                "quantumflux aclexception override note",
                pol_exception,
                vec![],
                None,
            ),
        ],
    );
    idx.compact().expect("compact acl");

    let local = local_scope();
    let local_res = idx
        .search(&SearchRequest::bm25("quantumflux", 10), &local)
        .unwrap();
    assert_eq!(local_res.hits.len(), 5);
    assert!(!local_res.meta.used_public_world_idf);

    let bob_wire = WireCallerAccess {
        identity: vec![princ_bob],
        satisfied_rule_ids: vec![rule_pub.clone()],
        ..WireCallerAccess::default()
    };
    let bob_scope = remote_scope(bob_wire);
    let bob_res = idx
        .search(&SearchRequest::bm25("quantumflux", 10), &bob_scope)
        .unwrap();
    let bob_ids: BTreeSet<u64> = bob_res.hits.iter().map(|h| h.page_id.get()).collect();
    assert_eq!(bob_ids, BTreeSet::from([1]));
    assert!(bob_res.meta.used_public_world_idf);

    assert_eq!(
        idx.search(&SearchRequest::bm25("privatezero", 10), &bob_scope)
            .unwrap()
            .hits
            .len(),
        0
    );
    let bob_score_before = bob_res.hits[0].score;
    let mut priv_ops = Vec::new();
    for i in 10..30_u64 {
        priv_ops.push(make_page_op(
            i,
            "eng",
            &format!("priv-noise-{i}"),
            "Private noise",
            "quantumflux private noise corpus inflation",
            priv_policy("eng"),
            vec![],
            None,
        ));
    }
    commit_ops(&idx, "acl-priv-noise", priv_ops);
    idx.compact().expect("compact after priv noise");
    let bob_after = idx
        .search(&SearchRequest::bm25("quantumflux", 10), &bob_scope)
        .unwrap();
    assert_eq!(bob_after.hits.len(), 1);
    assert!(
        (bob_after.hits[0].score - bob_score_before).abs() < 1e-12,
        "remote IDF leaked private corpus frequency: before={bob_score_before}, after={}",
        bob_after.hits[0].score
    );

    let alice_wire = WireCallerAccess {
        identity: vec![princ_alice],
        satisfied_rule_ids: vec![rule_pub],
        private_readable_sources: vec![ns("eng")],
        ..WireCallerAccess::default()
    };
    let alice_res = idx
        .search(
            &SearchRequest::bm25("quantumflux", 40),
            &remote_scope(alice_wire),
        )
        .unwrap();
    let alice_ids: BTreeSet<u64> = alice_res.hits.iter().map(|h| h.page_id.get()).collect();
    assert!(alice_ids.contains(&1));
    assert!(alice_ids.contains(&2));
    assert!(alice_ids.contains(&3));
    assert!(!alice_ids.contains(&4), "disallowed folder rule leaked");

    let partial_wire = WireCallerAccess {
        identity: vec![princ_carol],
        satisfied_rule_ids: vec![rule_sec],
        folder_coverage: vec![FolderCoverage {
            source_id: txt("eng"),
            prefix: txt("folder-sec-doc"),
        }],
        ..WireCallerAccess::default()
    };
    let partial_res = idx
        .search(
            &SearchRequest::bm25("secretfolder", 10),
            &remote_scope(partial_wire),
        )
        .unwrap();
    assert!(
        partial_res.hits.is_empty(),
        "incomplete folder coverage must fail closed"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t04_mvcc_concurrent_writers_compaction_and_seqlock_pinning() {
    let dir = temp_dir("mvcc-concurrent");
    let (_st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Background,
            compact_chunk_threshold: 8,
            ..IndexOptions::default()
        },
    );
    let idx = Arc::new(idx);

    commit_ops(
        &idx,
        "mvcc-seed",
        vec![make_page_op(
            1,
            "core",
            "anchor",
            "Anchor page",
            "anchorbeacon steady signal always readable",
            pub_policy("core"),
            vec![],
            None,
        )],
    );
    idx.compact().expect("seed compact");

    let stop = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for tid in 0..4_u32 {
        let idx_r = Arc::clone(&idx);
        let stop_r = Arc::clone(&stop);
        readers.push(thread::spawn(move || {
            let scope = local_scope();
            let mut last_epoch = 0_u64;
            let mut count = 0_u64;
            while !stop_r.load(Ordering::Relaxed) || count < 40 {
                let res = idx_r
                    .search(&SearchRequest::bm25("anchorbeacon", 5), &scope)
                    .expect("concurrent search must never tear");
                assert!(
                    !res.hits.is_empty() && res.hits[0].page_id == pid(1),
                    "reader {tid} lost anchor page"
                );
                assert!(
                    res.meta.epoch >= last_epoch,
                    "epoch regressed: {} < {last_epoch}",
                    res.meta.epoch
                );
                last_epoch = res.meta.epoch;
                count += 1;
            }
            count
        }));
    }

    for batch in 0..16_u64 {
        let base_id = 10 + batch * 4;
        let ops: Vec<WriteOp> = (0..4)
            .map(|k| {
                let id = base_id + k;
                make_page_op(
                    id,
                    "core",
                    &format!("live-{id}"),
                    &format!("Live doc {id}"),
                    &format!("anchorbeacon wave{batch} doc{id} concurrent durability"),
                    pub_policy("core"),
                    vec![],
                    None,
                )
            })
            .collect();
        commit_ops(&idx, &format!("mvcc-w{batch}"), ops);
        if batch % 5 == 0 {
            let _ = idx.compact();
        }
    }
    stop.store(true, Ordering::Relaxed);
    let total_reads: u64 = readers.into_iter().map(|h| h.join().unwrap()).sum();
    assert!(total_reads >= 160);

    let scope = local_scope();
    let newest = idx
        .search(&SearchRequest::bm25("wave15 doc73", 5), &scope)
        .unwrap();
    assert_eq!(newest.hits[0].page_id, pid(73));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t05_h4_long_document_section_matching_and_lz4_section_hydration() {
    let dir = temp_dir("h4-longdoc");
    let (_st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    let mut body = String::new();
    let mut sections = Vec::new();
    let mut chunks = Vec::new();
    for s in 0..24_u16 {
        let sec_start = body.len() as u32;
        if s == 19 {
            body.push_str("## Section 19 Critical Remediation\n");
            body.push_str("The needle_h4_section19 clause lives deep inside section nineteen with exact provenance.\n");
        } else {
            let _ = writeln!(body, "## Section {s} General Notes");
            for _ in 0..12 {
                body.push_str(
                    "Standard operational commentary covering recurring service metrics and deployment hygiene. ",
                );
            }
            body.push('\n');
        }
        let sec_end = body.len() as u32;
        let slice = &body[sec_start as usize..sec_end as usize];
        sections.push(SectionSpan {
            section_id: s,
            byte_start: sec_start,
            byte_end: sec_end,
        });
        chunks.push(ChunkWriteInput {
            chunk_id: cid(NEXT_CHUNK_ID.fetch_add(1, Ordering::Relaxed)),
            section_id: s,
            byte_start: sec_start,
            byte_end: sec_end,
            doc_len: tokenize_text(slice).len() as u32,
        });
    }

    let op = WriteOp::UpsertPage(Box::new(PageWriteInput {
        page_id: pid(1),
        source_id: ns("docs"),
        slug: slug("long-runbook"),
        title: txt("Long Production Runbook"),
        page_type: txt("runbook"),
        body,
        sections,
        chunks,
        policy: pub_policy("docs"),
        member_owner_id: None,
        aliases: Vec::new(),
        links: Vec::new(),
        effective_date_us: ts(1_700_000_000_000_000),
    }));
    commit_ops(&idx, "h4-seed", vec![op]);
    idx.compact().expect("compact h4");

    let res = idx
        .search(
            &SearchRequest::bm25("needle_h4_section19", 5),
            &local_scope(),
        )
        .unwrap();
    assert_eq!(res.hits.len(), 1);
    assert_eq!(res.hits[0].section_id, Some(19));
    assert!(res.hits[0].snippet.contains("needle_h4_section19"));
    assert!(
        res.meta.sections_decompressed <= 2,
        "expected targeted per-section lz4 hydration, got {} sections",
        res.meta.sections_decompressed
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t06_w32_timestamp_tie_ordering_and_w186_unicode_alias_collisions() {
    let dir = temp_dir("w32-w186");
    let (_st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    let shared_body = "exacttiebreakerterm identical length body";
    commit_ops(
        &idx,
        "w32-seed",
        vec![
            make_page_op(
                10,
                "wiki",
                "zeta-unicode-cafe",
                "Caf\u{00e9} A",
                shared_body,
                pub_policy("wiki"),
                vec!["Cafe\u{0301} Alias", "Shared Nick"],
                None,
            ),
            make_page_op(
                2,
                "wiki",
                "alpha-unicode-cafe",
                "Caf\u{00e9} B",
                shared_body,
                pub_policy("wiki"),
                vec!["Shared Nick"],
                None,
            ),
            make_page_op(
                5,
                "wiki",
                "mid-unicode-cafe",
                "Caf\u{00e9} C",
                shared_body,
                pub_policy("wiki"),
                vec![],
                None,
            ),
        ],
    );
    idx.compact().expect("compact w32");

    let scope = local_scope();
    let tie = idx
        .search(&SearchRequest::bm25("exacttiebreakerterm", 10), &scope)
        .unwrap();
    let ids: Vec<u64> = tie.hits.iter().map(|h| h.page_id.get()).collect();
    assert_eq!(
        ids,
        vec![10, 2, 5],
        "tie-break must be strictly deterministic by (score DESC, chunk_id ASC, slot ASC)"
    );
    let tie_repeat = idx
        .search(&SearchRequest::bm25("exacttiebreakerterm", 10), &scope)
        .unwrap();
    let ids_repeat: Vec<u64> = tie_repeat.hits.iter().map(|h| h.page_id.get()).collect();
    assert_eq!(ids, ids_repeat);

    let nfd_alias = idx
        .search(&SearchRequest::new("Cafe\u{0301} Alias", 5), &scope)
        .unwrap();
    assert_eq!(nfd_alias.hits[0].page_id, pid(10));
    assert!(nfd_alias.hits[0].signals.alias_matched);
    assert!(!nfd_alias.meta.alias_collision);

    let collision = idx
        .search(&SearchRequest::new("Shared Nick", 5), &scope)
        .unwrap();
    assert!(
        collision.meta.alias_collision,
        "colliding alias across 2 authorized pages must set alias_collision"
    );
    assert_eq!(collision.meta.alias_match_count, 2);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t07_w34_interrupted_multi_batch_coverage_101_mentions() {
    let dir = temp_dir("w34-101");
    let src_dir = temp_dir("w34-101-src");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    for i in 1..=101_u32 {
        fs::write(
            src_dir.join(format!("mention-{i:03}.md")),
            format!("# Mention {i}\n\nRecorded auditmarker_w34 item {i:03} for full coverage.\n"),
        )
        .unwrap();
    }
    fs::write(src_dir.join("broken-utf8.md"), [0xff_u8, 0xfe, 0x00, 0x80]).unwrap();

    let opts = IngestOptions::new(ns("audit"), txt("run-w34-1"));
    let report = ingest_markdown_dir(&idx, &src_dir, &opts).expect("ingest 101 + 1 bad");
    assert_eq!(report.expected_docs, 102);
    assert_eq!(report.extracted_docs, 101);
    assert_eq!(report.failed_docs, 1);

    let ro_db = Builder::new()
        .set_concurrency_mode(ConcurrencyMode::SingleWriter)
        .open_read_only(dir.join("store.redb"))
        .unwrap();
    let rx = ro_db.begin_read().unwrap();
    let manifest_cnt = rx.open_table(SOURCE_MANIFEST).unwrap().len().unwrap();
    let ledger_cnt = rx.open_table(EXTRACTION_LEDGER).unwrap().len().unwrap();
    let receipt_cnt = rx.open_table(BATCH_RECEIPTS).unwrap().len().unwrap();
    assert_eq!(manifest_cnt, 1);
    assert_eq!(ledger_cnt, 102);
    assert!(
        receipt_cnt >= 2,
        "101 docs must span multiple committed batches"
    );
    drop(rx);
    drop(ro_db);
    let comp = st.compute_completeness(&[ns("audit")]).unwrap();
    assert!(comp.structured_index_complete);
    assert!(!comp.originating_corpus_complete);
    assert!(
        !comp.incomplete_reasons.is_empty(),
        "expected incomplete reasons"
    );

    let res = idx
        .search(&SearchRequest::bm25("auditmarker_w34", 200), &local_scope())
        .unwrap();
    assert_eq!(
        res.hits.len(),
        101,
        "all 101 valid mentions must be retrievable"
    );

    fs::write(
        src_dir.join("broken-utf8.md"),
        "# Fixed 102\n\nRecorded auditmarker_w34 item 102 repaired.\n",
    )
    .unwrap();
    let mut opts2 = IngestOptions::new(ns("audit"), txt("run-w34-2"));
    opts2.starting_page_id = report.next_page_id;
    opts2.starting_chunk_id = report.next_chunk_id;
    let report2 = ingest_markdown_dir(&idx, &src_dir, &opts2).expect("re-ingest repaired");
    assert_eq!(report2.expected_docs, 102);
    assert_eq!(report2.extracted_docs, 102);
    assert_eq!(report2.failed_docs, 0);
    let comp2 = st.compute_completeness(&[ns("audit")]).unwrap();
    assert!(comp2.structured_index_complete);
    assert!(comp2.originating_corpus_complete);
    assert_eq!(comp2.incomplete_reasons.len(), 0);
    let res2 = idx
        .search(&SearchRequest::bm25("auditmarker_w34", 200), &local_scope())
        .unwrap();
    assert_eq!(res2.hits.len(), 102);

    drop(idx);
    drop(st);
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&src_dir);
}

#[test]
fn t08_keyless_hybrid_rrf_match_mode_and_filters() {
    let dir = temp_dir("hybrid-modes");
    let (_st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    commit_ops(
        &idx,
        "hybrid-seed",
        vec![
            make_page_op(
                1,
                "alpha",
                "title-hit",
                "Compaction Ledger Design",
                "General background text about durable writes and checkpoints.",
                pub_policy("alpha"),
                vec!["ledger-spec"],
                None,
            ),
            make_page_op(
                2,
                "alpha",
                "phrase-hit",
                "Operations Guide",
                "This runbook specifies the exact phrase \"zero downtime compaction\" during snapshots.",
                pub_policy("alpha"),
                vec![],
                None,
            ),
            make_page_op(
                3,
                "beta",
                "other-source",
                "Compaction Ledger Design",
                "zero downtime compaction in beta namespace",
                pub_policy("beta"),
                vec![],
                None,
            ),
        ],
    );
    idx.compact().expect("compact hybrid");
    let scope = local_scope();

    let mut req = SearchRequest::new("\"zero downtime compaction\"", 5);
    req.source_filter = Some(ns("alpha"));
    let phrase_res = idx.search(&req, &scope).unwrap();
    assert_eq!(phrase_res.hits.len(), 1);
    assert_eq!(phrase_res.hits[0].page_id, pid(2));
    assert!(phrase_res.hits[0].signals.exact_phrase_matched);

    let mut and_req = SearchRequest::bm25("checkpoints snapshots", 5);
    and_req.match_mode = MatchMode::And;
    assert_eq!(idx.search(&and_req, &scope).unwrap().hits.len(), 0);

    let mut and_hit = SearchRequest::bm25("durable checkpoints", 5);
    and_hit.match_mode = MatchMode::And;
    assert_eq!(
        idx.search(&and_hit, &scope).unwrap().hits[0].page_id,
        pid(1)
    );

    let title_res = idx
        .search(&SearchRequest::new("Compaction Ledger", 5), &scope)
        .unwrap();
    assert!(
        title_res
            .hits
            .iter()
            .any(|h| h.page_id == pid(1) && h.signals.title_bm25.is_some())
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t09_markdown_code_ingestion_facts_fence_and_wikilinks() {
    let dir = temp_dir("ingest-md");
    let src_dir = temp_dir("ingest-md-src");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    let md_doc = "\
---\n\
title: \"Architecture Note\"\n\
type: \"spec\"\n\
aliases:\n\
  - \"Arch Spec\"\n\
  - \"Storage Spec\"\n\
---\n\
# Architecture Note\n\n\
References [[storage-engine]] and [[compaction-design|Compaction]].\n\n\
## Facts\n\
<!--- gbrain:facts:begin -->\n\
| # | Fact | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n\
|---|---|---|---|---|---|---|---|---|---|\n\
| 1 | Primary store uses redb MVCC | technical | high | public | high | 2026-12-01 | | design-doc | active fact |\n\
| 2 | ~~Old store used sqlite~~ | technical | medium | public | low | 2026-01-01 | 2026-11-30 | legacy | superseded by #1 |\n\
| 3 | ~~Transient draft note~~ | note | low | private | low | | | scratch | forgotten: user asked |\n\
<!--- gbrain:facts:end -->\n";
    fs::write(src_dir.join("arch.md"), md_doc).unwrap();
    fs::write(
        src_dir.join("worker.rs"),
        "pub fn compact_segments() -> usize { 42 }\n// rust_code_marker_t09\n",
    )
    .unwrap();

    let parsed_facts = parse_facts_fence(md_doc, &slug("arch"));
    assert_eq!(parsed_facts.len(), 3);
    assert!(parsed_facts[0].active);
    assert!(!parsed_facts[1].active);
    assert_eq!(parsed_facts[1].superseded_by, Some(1));
    assert!(parsed_facts[2].forgotten);

    let report = ingest_markdown_dir(
        &idx,
        &src_dir,
        &IngestOptions::new(ns("kb"), txt("run-md-1")),
    )
    .expect("ingest md+rs");
    assert_eq!(report.expected_docs, 2);
    assert_eq!(report.extracted_docs, 2);
    assert_eq!(report.failed_docs, 0);
    assert_eq!(report.total_links, 2);
    assert_eq!(report.prose_facts.len(), 3);

    let ro_db = Builder::new()
        .set_concurrency_mode(ConcurrencyMode::SingleWriter)
        .open_read_only(dir.join("store.redb"))
        .unwrap();
    let rx = ro_db.begin_read().unwrap();
    assert_eq!(rx.open_table(LINKS).unwrap().len().unwrap(), 2);
    drop(rx);
    drop(ro_db);

    let scope = local_scope();
    assert_eq!(
        idx.search(&SearchRequest::bm25("rust_code_marker_t09", 5), &scope)
            .unwrap()
            .hits
            .len(),
        1
    );
    let alias_res = idx
        .search(&SearchRequest::new("Storage Spec", 5), &scope)
        .unwrap();
    assert_eq!(alias_res.hits.len(), 1);
    assert!(alias_res.hits[0].signals.alias_matched);

    drop(idx);
    drop(st);
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&src_dir);
}

#[test]
fn t10_corrupt_segment_lazy_crc32c_and_recovery_policies() {
    let dir = temp_dir("corrupt-recovery");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    commit_ops(
        &idx,
        "corrupt-seed",
        vec![
            make_page_op(
                1,
                "ops",
                "resilient-doc",
                "Resilient Doc",
                "resilient block checksum verification alpha",
                pub_policy("ops"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "ops",
                "bravo-doc",
                "Bravo Doc",
                "bravo isolated postings block untouched",
                pub_policy("ops"),
                vec![],
                None,
            ),
        ],
    );
    idx.compact().expect("compact corrupt seed");

    let seg_path = dir.join(
        idx.snapshot()
            .base_manifest
            .as_ref()
            .unwrap()
            .segment_file
            .clone(),
    );
    let seg_ro = Bm25Segment::open(&seg_path, None).unwrap();
    let tm = seg_ro
        .lookup_term(FieldKind::Body, "resilient")
        .unwrap()
        .unwrap();
    let corrupt_off = seg_ro.read_block_dir(FieldKind::Body, &tm).unwrap()[0].abs_off;
    drop(seg_ro);
    drop(idx);
    drop(st);

    {
        let mut f = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&seg_path)
            .unwrap();
        f.seek(SeekFrom::Start(corrupt_off)).unwrap();
        let mut b = [0_u8; 1];
        std::io::Read::read_exact(&mut f, &mut b).unwrap();
        b[0] ^= 0xff;
        f.seek(SeekFrom::Start(corrupt_off)).unwrap();
        f.write_all(&b).unwrap();
        f.sync_all().unwrap();
    }

    let (st2, idx2) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            corrupt_recovery: CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
            ..IndexOptions::default()
        },
    );
    let scope = local_scope();
    assert_eq!(
        idx2.search(&SearchRequest::bm25("bravo", 5), &scope)
            .unwrap()
            .hits[0]
            .page_id,
        pid(2)
    );
    let err = idx2
        .search(&SearchRequest::bm25("resilient", 5), &scope)
        .unwrap_err();
    let env = err.to_envelope();
    assert_eq!(env.code, "rust_index_rebuilding");
    assert!(env.retryable);
    assert_eq!(
        env.degraded_notice.as_deref(),
        Some(DEGRADED_INDEX_REBUILDING)
    );
    idx2.wait_for_rebuild();
    assert_eq!(idx2.stats().rebuilds_completed, 1);
    let healed = idx2
        .search(&SearchRequest::bm25("resilient", 5), &scope)
        .expect("healed search");
    assert_eq!(healed.hits[0].page_id, pid(1));
    assert!(idx2.verify_integrity().is_ok());

    let active_seg = dir.join(
        idx2.snapshot()
            .base_manifest
            .as_ref()
            .unwrap()
            .segment_file
            .clone(),
    );
    let seg_ro2 = Bm25Segment::open(&active_seg, None).unwrap();
    let tm2 = seg_ro2
        .lookup_term(FieldKind::Body, "resilient")
        .unwrap()
        .unwrap();
    let off2 = seg_ro2.read_block_dir(FieldKind::Body, &tm2).unwrap()[0].abs_off;
    drop(seg_ro2);
    {
        let mut f = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&active_seg)
            .unwrap();
        f.seek(SeekFrom::Start(off2)).unwrap();
        f.write_all(&[0xaa]).unwrap();
        f.sync_all().unwrap();
    }
    idx2.evict_segment_page_cache().unwrap();
    idx2.set_inject_rebuild_failure(true);
    let err1 = idx2
        .search(&SearchRequest::bm25("resilient", 5), &scope)
        .unwrap_err();
    assert_eq!(err1.to_envelope().code, "rust_index_rebuilding");
    idx2.wait_for_rebuild();
    let fatal = idx2
        .search(&SearchRequest::bm25("resilient", 5), &scope)
        .unwrap_err();
    assert!(matches!(fatal, IndexError::Corrupt { .. }));
    let fenv = fatal.to_envelope();
    assert_eq!(fenv.code, "rust_index_corrupt");
    assert!(!fenv.retryable);
    assert_eq!(fenv.class, ErrorClass::HostOnly);

    drop(idx2);
    drop(st2);
    fs::write(current_manifest_path(&dir), b"{not valid json").unwrap();
    let (st3, idx3) = open_pair(
        &dir,
        IndexOptions {
            corrupt_recovery: CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen,
            ..IndexOptions::default()
        },
    );
    assert_eq!(idx3.stats().rebuilds_completed, 1);
    assert_eq!(
        idx3.search(&SearchRequest::bm25("resilient", 5), &scope)
            .unwrap()
            .hits[0]
            .page_id,
        pid(1)
    );
    drop(idx3);
    drop(st3);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t11_pruned_index_log_rebuild_and_opportunistic_auto_compaction() {
    let dir = temp_dir("pruned-and-auto");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::OpportunisticInline,
            compact_chunk_threshold: 5,
            ..IndexOptions::default()
        },
    );

    let ops: Vec<WriteOp> = (1..=8_u64)
        .map(|i| {
            make_page_op(
                i,
                "auto",
                &format!("auto-{i}"),
                &format!("Auto page {i}"),
                &format!("autocompact_t11 payload item_{i} durable"),
                pub_policy("auto"),
                vec![],
                None,
            )
        })
        .collect();
    commit_ops(&idx, "auto-batch", ops);
    assert!(
        idx.stats().compactions_completed >= 1,
        "opportunistic inline compaction should trigger past threshold"
    );
    assert!(idx.snapshot().base_manifest.is_some());

    let cur_path = current_manifest_path(&dir);
    let _ = st.prune_index_log_up_to(u64::MAX).unwrap();
    drop(idx);
    drop(st);
    fs::remove_file(&cur_path).unwrap();

    let t0 = Instant::now();
    let (st2, idx2) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    assert!(t0.elapsed() < Duration::from_secs(10));
    let res = idx2
        .search(&SearchRequest::bm25("autocompact_t11", 20), &local_scope())
        .unwrap();
    assert_eq!(res.hits.len(), 8);
    assert!(idx2.verify_integrity().is_ok());

    drop(idx2);
    drop(st2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t12_capy_r1_yaml_privacy_remote_private_term_and_partial_log_recovery() {
    // 1. Quoted & commented YAML privacy metadata MUST fail closed (never publish as public_world)
    let dir_p = temp_dir("capy-r1-privacy");
    let src_p = temp_dir("capy-r1-privacy-src");
    let (_stp, idxp) = open_pair(
        &dir_p,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    fs::write(
        src_p.join("quoted-vis.md"),
        "---\ntitle: \"Secret Quoted\"\nvisibility: \"private\"\n---\n# Secret\nquotedvissecreta\n",
    )
    .unwrap();
    fs::write(
        src_p.join("comment-vis.md"),
        "---\nvisibility: private # confidential\n---\n# Commented\ncommentvissecretb\n",
    )
    .unwrap();
    fs::write(
        src_p.join("quoted-bool.md"),
        "---\nprivate: \"true\" # restricted\n---\n# Bool\nquotedboolsecretc\n",
    )
    .unwrap();
    fs::write(
        src_p.join("unknown-vis.md"),
        "---\nvisibility: team-only\n---\n# Unknown\nunknownvissecretd\n",
    )
    .unwrap();
    fs::write(
        src_p.join("explicit-public.md"),
        "---\nvisibility: \"public\" # safe\n---\n# Public\nexplicitpubtokene\n",
    )
    .unwrap();
    ingest_markdown_dir(
        &idxp,
        &src_p,
        &IngestOptions::new(ns("sec"), txt("r1-priv")),
    )
    .expect("ingest privacy docs");
    idxp.compact().expect("compact privacy");

    let unauth_bob = remote_scope(WireCallerAccess {
        identity: vec![Principal::parse_strict("member:bob").unwrap()],
        ..WireCallerAccess::default()
    });
    for secret_tok in [
        "quotedvissecreta",
        "commentvissecretb",
        "quotedboolsecretc",
        "unknownvissecretd",
    ] {
        assert_eq!(
            idxp.search(&SearchRequest::bm25(secret_tok, 5), &unauth_bob)
                .unwrap()
                .hits
                .len(),
            0,
            "private doc leaked to unauthenticated remote caller for {secret_tok}"
        );
    }
    assert_eq!(
        idxp.search(&SearchRequest::bm25("explicitpubtokene", 5), &unauth_bob)
            .unwrap()
            .hits
            .len(),
        1
    );

    // 2. Authorized remote caller MUST find private-only terms (df_public == 0) in OR and AND modes,
    //    with score strictly invariant to adding other private docs containing the same term.
    let auth_alice = remote_scope(WireCallerAccess {
        identity: vec![Principal::parse_strict("member:alice").unwrap()],
        private_readable_sources: vec![ns("sec")],
        ..WireCallerAccess::default()
    });
    let or_hit = idxp
        .search(&SearchRequest::bm25("quotedvissecreta", 5), &auth_alice)
        .unwrap();
    assert_eq!(
        or_hit.hits.len(),
        1,
        "authorized remote caller must retrieve private-only term in OR mode"
    );
    let mut and_req = SearchRequest::bm25("quotedvissecreta secret", 5);
    and_req.match_mode = MatchMode::And;
    let and_hit = idxp.search(&and_req, &auth_alice).unwrap();
    assert_eq!(
        and_hit.hits.len(),
        1,
        "authorized remote caller must retrieve private-only term in AND mode"
    );
    let score_before = or_hit.hits[0].score;
    assert!(
        score_before > 0.0,
        "remote private-only term must carry strictly positive invariant BM25 IDF"
    );
    commit_ops(
        &idxp,
        "r1-priv-idf-noise",
        (50..60_u64)
            .map(|i| {
                make_page_op(
                    i,
                    "sec",
                    &format!("priv-extra-{i}"),
                    "Extra Private",
                    "quotedvissecreta unrelated private padding",
                    priv_policy("sec"),
                    vec![],
                    None,
                )
            })
            .collect(),
    );
    idxp.compact().expect("compact extra priv");
    let after_hit = idxp
        .search(&SearchRequest::bm25("quotedvissecreta", 20), &auth_alice)
        .unwrap();
    let orig_after = after_hit
        .hits
        .iter()
        .find(|h| h.slug.as_str() == "quoted-vis")
        .expect("orig private doc still ranked");
    assert!(
        (orig_after.score - score_before).abs() < 1e-12,
        "remote private-only term IDF must remain invariant to private corpus size"
    );

    // 3. Missing CURRENT with non-empty post-compaction INDEX_LOG tail MUST rebuild older untouched pages
    let dir_m = temp_dir("capy-r1-partial-log");
    let (st_log, idx_log) = open_pair(
        &dir_m,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_log,
        "r1-batch1",
        vec![make_page_op(
            1,
            "ops",
            "older-page",
            "Older Page",
            "olderprunedpagealpha durable content",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    idx_log
        .compact()
        .expect("compact prunes epoch 1 from INDEX_LOG");
    commit_ops(
        &idx_log,
        "r1-batch2",
        vec![make_page_op(
            2,
            "ops",
            "newer-page",
            "Newer Page",
            "newertailpagebeta uncompacted content",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let cur = current_manifest_path(&dir_m);
    drop(idx_log);
    drop(st_log);
    fs::remove_file(&cur).expect("delete CURRENT while epoch-2 tail remains in INDEX_LOG");

    let (stm2, idxm2) = open_pair(
        &dir_m,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let older = idxm2
        .search(
            &SearchRequest::bm25("olderprunedpagealpha", 5),
            &local_scope(),
        )
        .unwrap();
    assert_eq!(
        older.hits.len(),
        1,
        "older page from pruned epoch must survive missing CURRENT with nonempty log tail"
    );
    let newer = idxm2
        .search(&SearchRequest::bm25("newertailpagebeta", 5), &local_scope())
        .unwrap();
    assert_eq!(newer.hits.len(), 1);
    assert!(idxm2.verify_integrity().is_ok());

    drop(idxm2);
    drop(stm2);
    let _ = fs::remove_dir_all(&dir_p);
    let _ = fs::remove_dir_all(&src_p);
    let _ = fs::remove_dir_all(&dir_m);
}
