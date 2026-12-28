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

    // An alias counts only as the whole query, in any capitals, and not as a part of a longer one.
    for whole in ["shared nick", "SHARED NICK"] {
        let res = idx.search(&SearchRequest::new(whole, 5), &scope).unwrap();
        assert_eq!(res.meta.alias_match_count, 2, "{whole}");
    }
    for longer in [
        "Shared Nick, exacttiebreakerterm",
        "exacttiebreakerterm; shared nick",
        "exacttiebreakerterm\nShared Nick",
        "exacttiebreakerterm Shared Nick",
    ] {
        let res = idx.search(&SearchRequest::new(longer, 5), &scope).unwrap();
        assert_eq!(res.hits.len(), 3, "{longer}");
        assert_eq!(res.meta.alias_match_count, 0, "{longer}");
        assert!(res.hits.iter().all(|h| !h.signals.alias_matched));
    }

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

#[test]
fn t13_ship_r1_security_recovery_ingest_and_wand_fixes() {
    let dir = temp_dir("t13-sec");
    let src1 = temp_dir("t13-src1");
    let src2 = temp_dir("t13-src2");
    fs::write(
        src1.join("bom.md"),
        "\u{feff}---\nvisibility: private\n---\nsecretbomleaktoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("unclosed.md"),
        "---\nvisibility: private\nsecretunclosedleaktoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("readable.md"),
        "---\nreadable_by:\n  - member:alice\n---\nsecretreadablebytoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("readable_bad.md"),
        "---\nreadable_by: []\n---\nsecretbadreadabletoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("access_alias.md"),
        "---\naccess: private\n---\nsecretaccessaliastoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("conf_alias.md"),
        "---\nconfidentiality: confidential\n---\nsecretconfaliastoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("quoted_key.md"),
        "---\n\"visibility\": private\n---\nsecretquotedkeytoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("monotonic.md"),
        "---\nvisibility: private\nprivate: false\n---\nsecretmonotonictoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("nested.md"),
        "---\nvisibility: private\nrepo:\n  private: false\n---\nsecretnestedkeytoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("multiline_vis.md"),
        "---\nvisibility:\n  private\n---\nsecretmultilinevistoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("world_ok.md"),
        "---\nvisibility: world\naliases: [\"---\", \"World Alias\"]\n---\npublicworldvisibletoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("derived_atom.md"),
        "---\ntype: atom\nderived_from: [world_ok]\n---\nderivedatomtoken alpha",
    )
    .unwrap();
    fs::write(
        src1.join("README.md"),
        "# Project Readme\n<!-- gbrain:facts:begin -->\n|\n| 1 | Claim A | fact | high | public | high | | | src | ctx |\n<!-- gbrain:facts:end -->\nreadmetoken alpha",
    )
    .unwrap();
    fs::write(src1.join("dup.md"), "# Dup One\ndupfirsttoken alpha").unwrap();
    fs::write(src1.join("dup.markdown"), "# Dup Two\ndupsecondtoken alpha").unwrap();
    fs::write(src1.join("oversized.md"), "x".repeat(4096)).unwrap();

    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let mut opts1 = IngestOptions::new(ns("s1"), txt("t13-run1"));
    opts1.max_file_bytes = 2048;
    let rep1 = ingest_markdown_dir(&idx, &src1, &opts1).expect("ingest src1");
    assert_eq!(
        rep1.failed_docs, 2,
        "oversized.md + duplicate dup.markdown must fail cleanly into ledger"
    );
    assert!(
        rep1.extracted_docs >= 14,
        "all valid docs including README.md must ingest"
    );
    idx.compact().unwrap();

    let mk_remote = |ids: Vec<&str>| {
        remote_scope(WireCallerAccess {
            identity: ids
                .into_iter()
                .map(|s| Principal::normalize(s).unwrap())
                .collect(),
            ..WireCallerAccess::default()
        })
    };
    let remote_unauth = mk_remote(vec![]);
    for tok in [
        "secretbomleaktoken",
        "secretunclosedleaktoken",
        "secretreadablebytoken",
        "secretbadreadabletoken",
        "secretaccessaliastoken",
        "secretconfaliastoken",
        "secretquotedkeytoken",
        "secretmonotonictoken",
        "secretnestedkeytoken",
        "secretmultilinevistoken",
        "derivedatomtoken",
    ] {
        let r = idx
            .search(&SearchRequest::bm25(tok, 10), &remote_unauth)
            .unwrap();
        assert!(r.hits.is_empty(), "LEAK: remote unauth saw {tok}");
        assert_eq!(
            r.meta.wand_blocks_skipped, 0,
            "remote wand_blocks_skipped side channel must be 0"
        );
    }
    let world = idx
        .search(
            &SearchRequest::bm25("publicworldvisibletoken", 5),
            &remote_unauth,
        )
        .unwrap();
    assert_eq!(
        world.hits.len(),
        1,
        "visibility: world must stay public_world"
    );
    let alice = mk_remote(vec!["member:alice"]);
    let bob = mk_remote(vec!["member:bob"]);
    assert_eq!(
        idx.search(&SearchRequest::bm25("secretreadablebytoken", 5), &alice)
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("secretreadablebytoken", 5), &bob)
            .unwrap()
            .hits
            .len(),
        0
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("readmetoken", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );

    // 2. Re-ingest second source + grow file in src1 + re-ingest over soft-deleted slug using default IngestOptions
    fs::write(src2.join("second.md"), "# Second\nsecondsourcechunkok").unwrap();
    let rep2 = ingest_markdown_dir(&idx, &src2, &IngestOptions::new(ns("s2"), txt("t13-run2")))
        .expect("second source with default starting_chunk_id must not collide");
    assert_eq!(rep2.extracted_docs, 1);
    let readme_pid = idx
        .search(&SearchRequest::bm25("readmetoken", 5), &local_scope())
        .unwrap()
        .hits[0]
        .page_id;
    commit_ops(
        &idx,
        "t13-softdel",
        vec![WriteOp::SoftDeletePage {
            page_id: readme_pid,
            deleted_at_us: ts(9_000_000),
        }],
    );
    fs::write(
        src1.join("README.md"),
        format!("# Grown Readme\nreadmetoken {}", "word ".repeat(300)),
    )
    .unwrap();
    let mut opts1b = IngestOptions::new(ns("s1"), txt("t13-run1b"));
    opts1b.max_file_bytes = 2048;
    let rep1b = ingest_markdown_dir(&idx, &src1, &opts1b)
        .expect("re-ingest over soft-deleted slug and grown file must not conflict");
    assert_eq!(rep1b.failed_docs, 2);

    // 3. ReadOnly LexicalIndex rejects compact() without writing disk AND honors live poison.marker
    idx.compact().unwrap();
    let segs_before: BTreeSet<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    let ro_st = Arc::new(
        Storage::open(
            &dir,
            StoreOpen {
                mode: gbrain_next_storage::OpenMode::ReadOnly,
                ..StoreOpen::default()
            },
        )
        .expect("open ro storage"),
    );
    let ro_idx = LexicalIndex::open(&dir, ro_st, IndexOptions::default()).expect("open ro index");
    assert!(ro_idx.compact().is_err(), "ReadOnly compact() must fail");
    let segs_after: BTreeSet<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(
        segs_before, segs_after,
        "ReadOnly compact() must write zero files"
    );

    // 4. Deterministic compact_with_hook preserving concurrent micro_segs[> E_c]
    let st_for_hook = st.clone();
    let hook_done = Arc::new(AtomicBool::new(false));
    let hd2 = hook_done.clone();
    let crep = idx
        .compact_with_hook(move |_ec| {
            let batch = WriteBatch {
                request_id: req_id("t13-mid-compact"),
                ops: vec![make_page_op(
                    9001,
                    "s2",
                    "mid-compact-page",
                    "Mid Compact",
                    "midcompactpreservedtoken",
                    pub_policy("s2"),
                    vec![],
                    None,
                )],
            };
            st_for_hook
                .commit(&batch)
                .expect("commit during compact hook");
            hd2.store(true, Ordering::Release);
        })
        .expect("compact_with_hook");
    assert!(hook_done.load(Ordering::Acquire));
    assert!(
        !crep.preserved_micro_epochs.is_empty(),
        "concurrent write > E_c must be preserved"
    );
    assert_eq!(
        idx.search(
            &SearchRequest::bm25("midcompactpreservedtoken", 5),
            &local_scope()
        )
        .unwrap()
        .hits
        .len(),
        1
    );

    // 5. verify_integrity rejects mismatched manifest epoch with Corrupt (never Rebuilding)
    let bad_manifest = gbrain_next_index::CurrentManifest {
        epoch: crep.build.manifest.epoch + 99,
        ..crep.build.manifest.clone()
    };
    let bad_err = idx
        .snapshot()
        .base_seg
        .as_ref()
        .unwrap()
        .verify_integrity(&bad_manifest)
        .unwrap_err();
    assert!(
        matches!(bad_err, IndexError::Corrupt { .. }),
        "mismatched epoch must be Corrupt, got {bad_err:?}"
    );

    // 6. INDEX_LOG gap reopen triggers rebuild so intermediate epoch page survives
    let dir_gap = temp_dir("t13-gap");
    let (stg, idxg) = open_pair(
        &dir_gap,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idxg,
        "gap-1",
        vec![make_page_op(
            1,
            "ops",
            "g1",
            "G1",
            "gappageone",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    idxg.compact().unwrap();
    commit_ops(
        &idxg,
        "gap-2",
        vec![make_page_op(
            2,
            "ops",
            "g2",
            "G2",
            "gappagetwomissinglog",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    commit_ops(
        &idxg,
        "gap-3",
        vec![make_page_op(
            3,
            "ops",
            "g3",
            "G3",
            "gappagethree",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    stg.prune_index_log_up_to(2).unwrap();
    drop(idxg);
    drop(stg);
    let (stg2, idxg2) = open_pair(
        &dir_gap,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            corrupt_recovery: CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen,
            ..IndexOptions::default()
        },
    );
    assert_eq!(
        idxg2
            .search(
                &SearchRequest::bm25("gappagetwomissinglog", 5),
                &local_scope()
            )
            .unwrap()
            .hits
            .len(),
        1,
        "reopen with pruned INDEX_LOG gap must rebuild so epoch-2 page is indexed"
    );

    // 7. Multi-pass k-way merge (> 64 spilled runs -> merge_passes >= 2)
    let dir_mp = temp_dir("t13-multipass");
    let mut b = gbrain_next_index::SegmentBuilder::new(
        &dir_mp,
        gbrain_next_index::SegmentBuildOptions {
            run_budget_bytes: 4096,
        },
    )
    .unwrap();
    for i in 0..1600_u32 {
        b.add_chunk(
            u64::from(i + 1),
            i,
            true,
            &format!("multipass term{i} alt{i} sharedword"),
        )
        .unwrap();
    }
    let mrec = b.finish(1, true).unwrap();
    assert!(
        mrec.runs_spilled > 64,
        "expected >64 runs, got {}",
        mrec.runs_spilled
    );
    assert!(
        mrec.merge_passes >= 2,
        "expected multi-pass merge >= 2, got {}",
        mrec.merge_passes
    );
    let mseg = Bm25Segment::open(&dir_mp.join(&mrec.manifest.segment_file), Some(1)).unwrap();
    assert!(mseg.verify_integrity(&mrec.manifest).is_ok());

    // 8. Live poison.marker fails ReadOnly LexicalIndex::search() closed immediately
    fs::write(dir.join("poison.marker"), b"corrupt").unwrap();
    let poisoned = ro_idx.search(
        &SearchRequest::bm25("publicworldvisibletoken", 5),
        &local_scope(),
    );
    assert!(
        poisoned.is_err(),
        "ReadOnly search must fail closed on poison.marker"
    );

    // 9. Exact-phrase under default KeylessHybrid + MatchMode::Or + Korean particle query
    let dir_phr = temp_dir("t13-phrase");
    let (stp, phr_idx) = open_pair(
        &dir_phr,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let mut ops_p = Vec::new();
    for i in 1..=70_u64 {
        ops_p.push(make_page_op(
            i,
            "ops",
            &format!("noise-{i}"),
            "Noise",
            "alpha alpha alpha alpha alpha alpha",
            pub_policy("ops"),
            vec![],
            None,
        ));
    }
    ops_p.push(make_page_op(
        71,
        "ops",
        "exact-hit",
        "Exact Hit",
        "rare alpha beta phrase plus 데이터베이스 내용",
        pub_policy("ops"),
        vec![],
        None,
    ));
    commit_ops(&phr_idx, "phr-1", ops_p);
    phr_idx.compact().unwrap();
    let pr = phr_idx
        .search(&SearchRequest::new("\"alpha beta\"", 5), &local_scope())
        .unwrap();
    assert_eq!(
        pr.hits.len(),
        1,
        "exact phrase must not be crowded out past rank 64"
    );
    assert_eq!(pr.hits[0].slug.as_str(), "exact-hit");
    let kr = phr_idx
        .search(&SearchRequest::bm25("데이터베이스를", 5), &local_scope())
        .unwrap();
    assert_eq!(kr.hits.len(), 1, "Korean particle query must match stem");
    assert_eq!(
        phr_idx
            .search(&SearchRequest::new("\"rare phrase\"", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        0,
        "non-adjacent exact phrase must return 0 hits"
    );

    // 10. FatalCorrupt stays sticky on concurrent search and explicit compact() recovers to Ready
    let dir_fc = temp_dir("t13-fatal");
    let (stf, fatal_idx) = open_pair(
        &dir_fc,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &fatal_idx,
        "fc-1",
        vec![make_page_op(
            1,
            "ops",
            "f1",
            "F1",
            "fatalrecoverytoken",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let fcr = fatal_idx.compact().unwrap();
    fatal_idx.set_inject_rebuild_failure(true);
    let fseg = dir_fc.join(&fcr.build.manifest.segment_file);
    let mut raw_seg = fs::read(&fseg).unwrap();
    let mid = raw_seg.len() / 2;
    raw_seg[mid] ^= 0xff;
    fs::write(&fseg, &raw_seg).unwrap();
    drop(fatal_idx);
    let fatal_reopened = LexicalIndex::open(
        &dir_fc,
        stf.clone(),
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            corrupt_recovery: CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
            ..IndexOptions::default()
        },
    )
    .unwrap();
    fatal_reopened.set_inject_rebuild_failure(true);
    let _ = fatal_reopened.search(
        &SearchRequest::bm25("fatalrecoverytoken", 5),
        &local_scope(),
    );
    fatal_reopened.wait_for_rebuild();
    let e1 = fatal_reopened
        .search(
            &SearchRequest::bm25("fatalrecoverytoken", 5),
            &local_scope(),
        )
        .unwrap_err();
    let e2 = fatal_reopened
        .search(
            &SearchRequest::bm25("fatalrecoverytoken", 5),
            &local_scope(),
        )
        .unwrap_err();
    assert!(
        matches!(e1, IndexError::Corrupt { .. }) && matches!(e2, IndexError::Corrupt { .. }),
        "FatalCorrupt must remain sticky across searches: e1={e1:?} e2={e2:?}"
    );
    fatal_reopened.set_inject_rebuild_failure(false);
    fatal_reopened
        .compact()
        .expect("explicit compact() must recover from FatalCorrupt");
    assert_eq!(
        fatal_reopened
            .search(
                &SearchRequest::bm25("fatalrecoverytoken", 5),
                &local_scope()
            )
            .unwrap()
            .hits
            .len(),
        1
    );

    // 11. allows_fact_slot + member_owner_guard direct coverage
    let dir_acl = temp_dir("t13-acl");
    let (sta, acl_idx) = open_pair(&dir_acl, IndexOptions::default());
    let mut mem_pol = priv_policy("ops");
    mem_pol.page_readers =
        PageReaders::AllowList(vec![Principal::normalize("member:alice").unwrap()]);
    commit_ops(
        &acl_idx,
        "acl-1",
        vec![make_page_op(
            1,
            "ops",
            "memory/members/alice",
            "Alice Profile",
            "aliceprivatefacttoken",
            mem_pol,
            vec![],
            Some("alice"),
        )],
    );
    let snap_a = acl_idx.snapshot();
    let alice_slot = *snap_a.live_page_acls.keys().next().unwrap();
    let rx_a = Builder::new()
        .set_concurrency_mode(ConcurrencyMode::SingleWriter)
        .open_read_only(dir_acl.join(gbrain_next_storage::STORE_FILE_NAME))
        .unwrap()
        .begin_read()
        .unwrap();
    let owner_not_alice = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:owner").unwrap()],
        owner: true,
        lineage: true,
        owner_reads_restricted: true,
        remote_policy: Some(gbrain_next_domain::RemotePolicy {
            owner_member: Some(MemberId::new("owner").unwrap()),
            owner_reads_restricted: true,
            ..gbrain_next_domain::RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    });
    let flt_owner = gbrain_next_index::QueryAclFilter::build(
        &rx_a,
        &owner_not_alice,
        &snap_a.policy_sets,
        &snap_a.live_page_acls,
    )
    .unwrap();
    assert!(
        !flt_owner.allows_slot(alice_slot) && !flt_owner.allows_fact_slot(alice_slot),
        "member_owner_guard must block owner_reads_restricted from reading another member's page/facts"
    );
    let loc = local_scope();
    let flt_local = gbrain_next_index::QueryAclFilter::build(
        &rx_a,
        &loc,
        &snap_a.policy_sets,
        &snap_a.live_page_acls,
    )
    .unwrap();
    assert!(flt_local.allows_fact_slot(alice_slot));

    // 12. KeylessHybrid title & alias tombstone parity after soft delete + compact
    let dir_kh = temp_dir("t13-kh");
    let (stkh, idxkh) = open_pair(
        &dir_kh,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idxkh,
        "kh-1",
        vec![make_page_op(
            1,
            "ops",
            "kh-doc",
            "UniqueHybridTitle",
            "hybrid body text",
            pub_policy("ops"),
            vec!["UniqueHybridAlias"],
            None,
        )],
    );
    idxkh.compact().unwrap();
    assert_eq!(
        idxkh
            .search(&SearchRequest::new("UniqueHybridTitle", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(
        idxkh
            .search(&SearchRequest::new("UniqueHybridAlias", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );
    commit_ops(
        &idxkh,
        "kh-del",
        vec![WriteOp::SoftDeletePage {
            page_id: pid(1),
            deleted_at_us: ts(9_000_001),
        }],
    );
    assert_eq!(
        idxkh
            .search(&SearchRequest::new("UniqueHybridTitle", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        0
    );
    assert_eq!(
        idxkh
            .search(&SearchRequest::new("UniqueHybridAlias", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        0
    );
    idxkh.compact().unwrap();
    assert_eq!(
        idxkh
            .search(&SearchRequest::new("UniqueHybridTitle", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        0
    );

    drop((
        rx_a,
        snap_a,
        ro_idx,
        idx,
        st,
        idxg2,
        stg2,
        phr_idx,
        stp,
        fatal_reopened,
        stf,
        acl_idx,
        sta,
        idxkh,
        stkh,
    ));
    for d in [
        &dir, &src1, &src2, &dir_gap, &dir_mp, &dir_phr, &dir_fc, &dir_acl, &dir_kh,
    ] {
        let _ = fs::remove_dir_all(d);
    }
}

// Pass 2 gstack-ship contract suite covering ReadOnly compaction reload, concurrent ingest,
// derived-page ACL fail-closed parity, YAML block-scalar & reader-intersection guards,
// same-epoch duplicate upsert coalescing, mixed phrase+OR queries, and lazy REG_SLOTS recovery.
#[test]
fn t14_ship_r2_recovery_acl_concurrency_and_wand_fixes() {
    use gbrain_next_storage::{OpenMode, OpenOptions, StorageError};
    let ingest_opts = |source: &str, run: &str, _when: i64| {
        IngestOptions::new(ns(source), SafeText::new(run).unwrap())
    };
    // 1. ReadOnly LexicalIndex open across writer compaction + INDEX_LOG prune
    let dir_ro = temp_dir("t14-ro-compact");
    let (st_w, idx_w) = open_pair(
        &dir_ro,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_w,
        "ro-1",
        vec![make_page_op(
            1,
            "ops",
            "alpha",
            "Alpha",
            "oldredactedtoken sharedword",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    idx_w.compact().unwrap();

    let st_ro = Arc::new(
        Storage::open(
            &dir_ro,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap(),
    );
    let idx_ro = LexicalIndex::open(&dir_ro, st_ro.clone(), IndexOptions::default()).unwrap();
    assert_eq!(
        idx_ro
            .search(&SearchRequest::bm25("oldredactedtoken", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );

    commit_ops(
        &idx_w,
        "ro-2",
        vec![
            make_page_op(
                1,
                "ops",
                "alpha",
                "Alpha",
                "freshreplacetoken sharedword",
                pub_policy("ops"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "ops",
                "bravo",
                "Bravo",
                "bravonewpage sharedword",
                pub_policy("ops"),
                vec![],
                None,
            ),
        ],
    );
    idx_w.compact().unwrap();
    commit_ops(
        &idx_w,
        "ro-3",
        vec![make_page_op(
            3,
            "ops",
            "charlie",
            "Charlie",
            "charlieaftercompact",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );

    let ro_old = idx_ro
        .search(&SearchRequest::bm25("oldredactedtoken", 5), &local_scope())
        .unwrap();
    assert_eq!(
        ro_old.hits.len(),
        0,
        "ReadOnly handle must stop returning redacted terms after writer compaction"
    );
    assert_eq!(ro_old.meta.epoch, idx_w.epoch());
    assert_eq!(
        idx_ro
            .search(&SearchRequest::bm25("freshreplacetoken", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1,
        "ReadOnly handle must pick up updated page from reloaded CURRENT"
    );
    assert_eq!(
        idx_ro
            .search(&SearchRequest::bm25("bravonewpage", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1,
        "ReadOnly handle must not lose pages committed in pruned window"
    );
    assert_eq!(
        idx_ro
            .search(
                &SearchRequest::bm25("charlieaftercompact", 5),
                &local_scope()
            )
            .unwrap()
            .hits
            .len(),
        1
    );

    // 2. Concurrent ingest_markdown_dir from two threads on Arc<LexicalIndex>
    let dir_conc = temp_dir("t14-conc-ingest");
    let src_a = temp_dir("t14-src-a");
    let src_b = temp_dir("t14-src-b");
    for i in 0..40_u32 {
        fs::write(
            src_a.join(format!("a-{i:02}.md")),
            format!("# Doc A{i}\nconctokena{i} sharedconca"),
        )
        .unwrap();
        fs::write(
            src_b.join(format!("b-{i:02}.md")),
            format!("# Doc B{i}\nconctokenb{i} sharedconcb"),
        )
        .unwrap();
    }
    let (st_c, idx_c) = open_pair(
        &dir_conc,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let idx_c = Arc::new(idx_c);
    let (ic1, ic2, sa, sb) = (idx_c.clone(), idx_c.clone(), src_a.clone(), src_b.clone());
    let oa = ingest_opts("srca", "conc-a", 1000);
    let ob = ingest_opts("srcb", "conc-b", 1000);
    let t1 = thread::spawn(move || ingest_markdown_dir(&ic1, &sa, &oa).unwrap());
    let t2 = thread::spawn(move || ingest_markdown_dir(&ic2, &sb, &ob).unwrap());
    let (r1, r2) = (t1.join().unwrap(), t2.join().unwrap());
    assert_eq!((r1.extracted_docs, r2.extracted_docs), (40, 40));
    let (mut a_hits, mut b_hits) = (0_u32, 0_u32);
    for i in 0..40_u32 {
        if !idx_c
            .search(
                &SearchRequest::bm25(format!("conctokena{i}"), 5),
                &local_scope(),
            )
            .unwrap()
            .hits
            .is_empty()
        {
            a_hits += 1;
        }
        if !idx_c
            .search(
                &SearchRequest::bm25(format!("conctokenb{i}"), 5),
                &local_scope(),
            )
            .unwrap()
            .hits
            .is_empty()
        {
            b_hits += 1;
        }
    }
    assert_eq!(
        (a_hits, b_hits),
        (40, 40),
        "concurrent ingests must keep all 80/80 pages"
    );

    // 3 & 4. Derived ACL fail-closed + YAML indented --- + duplicate readable_by +
    //        readable_by intersection with default_policy + memory/members/<id> + symlink refusal
    let dir_sec = temp_dir("t14-sec");
    let src_sec = temp_dir("t14-sec-src");
    let src_narrow = temp_dir("t14-sec-narrow");
    let outside_secret = temp_dir("t14-outside-secret");
    fs::write(outside_secret.join("secret.txt"), "outsidesymlinksecret").unwrap();
    fs::create_dir_all(src_sec.join("memory/members/alice")).unwrap();
    fs::write(
        src_sec.join("public_base.md"),
        "---\ntitle: Public Base\n---\nsharedpubword pubonlytoken",
    )
    .unwrap();
    fs::write(
        src_sec.join("derived_atom.md"),
        "---\ntype: atom\n---\nsharedpubword derivedatomsecret",
    )
    .unwrap();
    fs::write(
        src_sec.join("derived_from.md"),
        "---\nderived_from: private-note\n---\nsharedpubword derivedfromsecret",
    )
    .unwrap();
    fs::write(
        src_sec.join("block_scalar.md"),
        "---\nsummary: |\n  part one\n  ---\n  part two\nvisibility: private\n---\nsharedpubword indenteddashsecret",
    )
    .unwrap();
    fs::write(
        src_sec.join("dup_readers.md"),
        "---\nreadable_by: [member:alice]\nreadable_by: [member:bob]\n---\nsharedpubword dupreaderssecret",
    )
    .unwrap();
    fs::write(
        src_sec.join("memory/members/alice/diary.md"),
        "# Alice Diary\nsharedpubword alicememberdirsecret",
    )
    .unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside_secret.join("secret.txt"), src_sec.join("escape.md"))
        .unwrap();
    fs::write(
        src_narrow.join("try_widen.md"),
        "---\nreadable_by: [member:mallory]\n---\nwideningattempttoken",
    )
    .unwrap();

    let (st_s, idx_s) = open_pair(
        &dir_sec,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    ingest_markdown_dir(&idx_s, &src_sec, &ingest_opts("sec", "sec-1", 2000)).unwrap();
    let mut narrow_opts = ingest_opts("narrow", "sec-2", 2001);
    let mut narrow_pol = pub_policy("narrow");
    narrow_pol.page_readers =
        PageReaders::AllowList(vec![Principal::normalize("member:alice").unwrap()]);
    narrow_opts.default_policy = Some(narrow_pol);
    ingest_markdown_dir(&idx_s, &src_narrow, &narrow_opts).unwrap();

    let mut open_derived = pub_policy("sec");
    open_derived.is_derived = true;
    open_derived.derived_origin_restricted = false;
    commit_ops(
        &idx_s,
        "prog-derived",
        vec![make_page_op(
            900,
            "sec",
            "prog-open-derived",
            "Open Derived",
            "programmaticopenderivedtoken",
            open_derived,
            vec![],
            None,
        )],
    );
    idx_s.compact().unwrap();

    let unauth = remote_scope(WireCallerAccess::default());
    let shared_unauth = idx_s
        .search(&SearchRequest::bm25("sharedpubword", 20), &unauth)
        .unwrap();
    let slugs: Vec<&str> = shared_unauth.hits.iter().map(|h| h.slug.as_str()).collect();
    assert_eq!(
        slugs,
        vec!["public_base"],
        "only public_base may be visible on shared public term; leaked: {slugs:?}"
    );
    let bob = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:bob").unwrap()],
        private_readable_sources: vec![ns("sec")],
        ..WireCallerAccess::default()
    });
    for tok in [
        "derivedatomsecret",
        "derivedfromsecret",
        "dupreaderssecret",
        "alicememberdirsecret",
    ] {
        assert_eq!(
            idx_s
                .search(&SearchRequest::bm25(tok, 5), &bob)
                .unwrap()
                .hits
                .len(),
            0,
            "bound member bob must not see {tok}"
        );
    }
    let alice = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:alice").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        idx_s
            .search(&SearchRequest::bm25("alicememberdirsecret", 5), &alice)
            .unwrap()
            .hits
            .len(),
        1,
        "alice must read her own memory/members/alice page"
    );
    let mallory = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:mallory").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        idx_s
            .search(&SearchRequest::bm25("wideningattempttoken", 5), &mallory)
            .unwrap()
            .hits
            .len(),
        0,
        "frontmatter readable_by must intersect, never widen default_policy"
    );
    assert_eq!(
        idx_s
            .search(
                &SearchRequest::bm25("outsidesymlinksecret", 5),
                &local_scope()
            )
            .unwrap()
            .hits
            .len(),
        0,
        "symlink outside root_dir must never be ingested"
    );
    assert_eq!(
        idx_s
            .search(
                &SearchRequest::bm25("programmaticopenderivedtoken", 5),
                &unauth
            )
            .unwrap()
            .hits
            .len(),
        1,
        "is_policy_public_world must match ChunkPolicyMeta::allows for non-restricted derived pages"
    );

    // 5. Duplicate same-epoch UpsertPage in one WriteBatch
    let dir_dup = temp_dir("t14-dup-batch");
    let (st_d, idx_d) = open_pair(
        &dir_dup,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let shared_op_1 = make_page_op(
        1,
        "ops",
        "d1",
        "DupTitle",
        "alpha onlyalpha",
        pub_policy("ops"),
        vec![],
        None,
    );
    let shared_op_2 = shared_op_1.clone();
    commit_ops(
        &idx_d,
        "dup-1",
        vec![
            shared_op_1,
            shared_op_2,
            make_page_op(
                2,
                "ops",
                "d2",
                "Other",
                "beta onlybeta",
                pub_policy("ops"),
                vec![],
                None,
            ),
        ],
    );
    let mut and_req = SearchRequest::bm25("alpha beta", 5);
    and_req.match_mode = MatchMode::And;
    assert_eq!(
        idx_d.search(&and_req, &local_scope()).unwrap().hits.len(),
        0,
        "duplicate same-epoch UpsertPage with reused ChunkId must not cause MatchMode::And false positives"
    );
    let mut title_and = SearchRequest::new("DupTitle beta", 5);
    title_and.match_mode = MatchMode::And;
    assert_eq!(
        idx_d.search(&title_and, &local_scope()).unwrap().hits.len(),
        0,
        "duplicate same-epoch UpsertPage must not cause KeylessHybrid title MatchMode::And false positives"
    );

    // 6. Mixed exact-phrase + unquoted OR query preserves MatchMode::Or semantics
    let dir_mix = temp_dir("t14-mix-phrase");
    let (st_m, idx_m) = open_pair(
        &dir_mix,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_m,
        "mix-1",
        vec![
            make_page_op(
                1,
                "ops",
                "m1",
                "Mix",
                "streaming redb storage engine",
                pub_policy("ops"),
                vec![],
                None,
            ),
            make_page_op(
                2,
                "ops",
                "m2",
                "Mix2",
                "optionalboostword present here",
                pub_policy("ops"),
                vec![],
                None,
            ),
        ],
    );
    idx_m.compact().unwrap();
    let mix_res = idx_m
        .search(
            &SearchRequest::new("\"redb storage\" optionalboostword", 5),
            &local_scope(),
        )
        .unwrap();
    assert_eq!(
        mix_res.hits.len(),
        1,
        "mixed exact phrase + present optional OR term must return the phrase-matching doc"
    );

    // 7. ReadOnly cold-build refusal + pin_snapshot corrupt REG_SLOTS self-heal/Corrupt
    let dir_cold = temp_dir("t14-ro-cold");
    let st_cold = Arc::new(Storage::open(&dir_cold, OpenOptions::default()).unwrap());
    st_cold
        .commit(&WriteBatch {
            request_id: RequestId::new("cold-1").unwrap(),
            ops: vec![make_page_op(
                1,
                "ops",
                "c1",
                "C1",
                "coldtext",
                pub_policy("ops"),
                vec![],
                None,
            )],
        })
        .unwrap();
    st_cold.prune_index_log_up_to(1).unwrap();
    drop(st_cold);
    let st_cold_ro = Arc::new(
        Storage::open(
            &dir_cold,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap(),
    );
    let cold_err =
        LexicalIndex::open(&dir_cold, st_cold_ro.clone(), IndexOptions::default()).unwrap_err();
    assert!(
        matches!(cold_err, IndexError::Storage(StorageError::ReadOnly { .. })),
        "ReadOnly open needing cold build must fail with StorageError::ReadOnly, got {cold_err:?}"
    );

    // 8. Lazy REG_SLOTS corruption hit inside pin_snapshot -> sync_locked must trigger spawn_rebuild
    let dir_slotc = temp_dir("t14-slot-corrupt");
    let (slot_st, slot_idx) = open_pair(
        &dir_slotc,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            corrupt_recovery: CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &slot_idx,
        "sc-1",
        vec![make_page_op(
            1,
            "ops",
            "s1",
            "S1",
            "slotcorruptold",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let sc_rec = slot_idx.compact().unwrap();
    let sc_seg = dir_slotc.join(&sc_rec.build.manifest.segment_file);
    let mut sc_bytes = fs::read(&sc_seg).unwrap();
    sc_bytes[21] ^= 0xff;
    fs::write(&sc_seg, &sc_bytes).unwrap();
    slot_idx.evict_segment_page_cache().unwrap();
    commit_ops(
        &slot_idx,
        "sc-2",
        vec![make_page_op(
            1,
            "ops",
            "s1",
            "S1",
            "slotcorruptnew",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let sc_err = slot_idx
        .search(&SearchRequest::bm25("slotcorruptnew", 5), &local_scope())
        .unwrap_err();
    assert!(
        matches!(sc_err, IndexError::Rebuilding { .. }),
        "expected Rebuilding on lazy REG_SLOTS CRC mismatch in pin_snapshot, got {sc_err:?}"
    );
    slot_idx.wait_for_rebuild();
    assert_eq!(
        slot_idx
            .search(&SearchRequest::bm25("slotcorruptnew", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1,
        "spawn_rebuild must have been triggered from pin_snapshot Rebuilding error and healed index"
    );

    drop((
        idx_ro, st_ro, idx_w, st_w, idx_c, st_c, idx_s, st_s, idx_d, st_d, idx_m, st_m, st_cold_ro,
        slot_idx, slot_st,
    ));
    for d in [
        &dir_ro,
        &dir_conc,
        &src_a,
        &src_b,
        &dir_sec,
        &src_sec,
        &src_narrow,
        &outside_secret,
        &dir_dup,
        &dir_mix,
        &dir_cold,
        &dir_slotc,
    ] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t15_ship_r3_deadlocks_readonly_race_yaml_unicode_and_multiblock_fixes() {
    use gbrain_next_storage::{OpenMode, OpenOptions};
    let ingest_opts =
        |source: &str, run: &str| IngestOptions::new(ns(source), SafeText::new(run).unwrap());

    // 1. Non-ASCII / symbol filenames under memory/members/ and notes/ must never collapse or leak
    let dir_u = temp_dir("t15-unicode");
    let src_u = temp_dir("t15-unicode-src");
    fs::create_dir_all(src_u.join("memory/members")).unwrap();
    fs::create_dir_all(src_u.join("notes")).unwrap();
    fs::write(
        src_u.join("memory/members/田中.md"),
        "sharedunipub tanakamembersecret",
    )
    .unwrap();
    fs::write(
        src_u.join("memory/members/---.md"),
        "sharedunipub dashmembersecret",
    )
    .unwrap();
    fs::write(
        src_u.join("memory/members/_draft.md"),
        "sharedunipub draftmembersecret",
    )
    .unwrap();
    fs::write(src_u.join("notes/会議.md"), "sharedunipub jpnoteunique").unwrap();
    fs::write(src_u.join("notes/개발.md"), "sharedunipub krnoteunique").unwrap();
    fs::write(src_u.join("notes.md"), "sharedunipub parentnoteunique").unwrap();
    fs::write(
        src_u.join("yaml_indent.md"),
        "---\n  visibility: private\n---\nsharedunipub indentprivsecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_type_ml.md"),
        "---\ntype:\n  atom\n---\nsharedunipub mltypeatomsecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_type_blk.md"),
        "---\ntype: |\n  question\n---\nsharedunipub blktypeqsecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_merge.md"),
        "---\n<< : *priv\n---\nsharedunipub mergekeysecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_expl.md"),
        "---\n? visibility\n: private\n---\nsharedunipub explicitkeysecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_inline_flow.md"),
        "--- {private: true}\n---\nsharedunipub inlineflowsecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_readable_dash.md"),
        "---\nreadable-by: [member:alice]\n---\nsharedunipub readabledashsecret",
    )
    .unwrap();
    fs::write(
        src_u.join("yaml_readable_cmt.md"),
        "---\nreadable_by: [member:alice] # note\n---\nsharedunipub readablecmtsecret",
    )
    .unwrap();
    let (st_u, idx_u) = open_pair(
        &dir_u,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let rep_u = ingest_markdown_dir(&idx_u, &src_u, &ingest_opts("uni", "uni-1")).unwrap();
    assert_eq!(
        rep_u.failed_docs, 3,
        "3 invalid memory/members/* filenames must record Failed without aborting batch"
    );
    idx_u.compact().unwrap();
    let unauth = remote_scope(WireCallerAccess::default());
    let pub_hits = idx_u
        .search(&SearchRequest::bm25("sharedunipub", 50), &unauth)
        .unwrap();
    let mut pub_slugs: Vec<String> = pub_hits
        .hits
        .iter()
        .map(|h| h.slug.as_str().to_owned())
        .collect();
    pub_slugs.sort();
    assert_eq!(
        pub_slugs.len(),
        3,
        "only notes.md, notes/会議.md, notes/개발.md may be public; got {pub_slugs:?}"
    );
    for tok in ["jpnoteunique", "krnoteunique", "parentnoteunique"] {
        assert_eq!(
            idx_u
                .search(&SearchRequest::bm25(tok, 5), &unauth)
                .unwrap()
                .hits
                .len(),
            1,
            "non-ASCII note {tok} must stay distinct from parent notes.md"
        );
    }
    let alice = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:alice").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        idx_u
            .search(&SearchRequest::bm25("readablecmtsecret", 5), &alice)
            .unwrap()
            .hits
            .len(),
        1,
        "readable_by flow list with trailing # comment must grant member:alice"
    );

    // 2. compact_with_hook re-entrant commit under OpportunisticInline must not self-deadlock
    let dir_hook = temp_dir("t15-hook-reentrant");
    let (st_h, idx_h) = open_pair(
        &dir_hook,
        IndexOptions {
            compaction_mode: CompactionMode::OpportunisticInline,
            compact_chunk_threshold: 1,
            ..IndexOptions::default()
        },
    );
    let idx_h = Arc::new(idx_h);
    commit_ops(
        &idx_h,
        "hk-1",
        vec![make_page_op(
            1,
            "ops",
            "h1",
            "H1",
            "hookone",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let idx_h2 = idx_h.clone();
    idx_h
        .compact_with_hook(move |_| {
            commit_ops(
                &idx_h2,
                "hk-2",
                vec![make_page_op(
                    2,
                    "ops",
                    "h2",
                    "H2",
                    "hooktwo",
                    pub_policy("ops"),
                    vec![],
                    None,
                )],
            );
        })
        .unwrap();
    assert_eq!(
        idx_h
            .search(&SearchRequest::bm25("hooktwo", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );

    // 3. sync_from_storage respects FatalCorrupt and drops locks before spawn_rebuild
    let dir_sf = temp_dir("t15-sync-fatal");
    let (st_sf, idx_sf) = open_pair(
        &dir_sf,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_sf,
        "sf-1",
        vec![make_page_op(
            1,
            "ops",
            "sf1",
            "SF1",
            "syncfatalold",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let sf_rec = idx_sf.compact().unwrap();
    let sf_seg = dir_sf.join(&sf_rec.build.manifest.segment_file);
    let mut sf_b = fs::read(&sf_seg).unwrap();
    sf_b[21] ^= 0xff;
    fs::write(&sf_seg, &sf_b).unwrap();
    idx_sf.evict_segment_page_cache().unwrap();
    idx_sf.set_inject_rebuild_failure(true);
    st_sf
        .commit(&WriteBatch {
            request_id: RequestId::new("sf-direct-2").unwrap(),
            ops: vec![make_page_op(
                1,
                "ops",
                "sf1",
                "SF1",
                "syncfatalnew",
                pub_policy("ops"),
                vec![],
                None,
            )],
        })
        .unwrap();
    let e_reb = idx_sf.sync_from_storage().unwrap_err();
    assert!(
        matches!(e_reb, IndexError::Rebuilding { .. }),
        "got {e_reb:?}"
    );
    idx_sf.wait_for_rebuild();
    let e_fat = idx_sf.sync_from_storage().unwrap_err();
    assert!(
        matches!(e_fat, IndexError::Corrupt { .. }),
        "sync_from_storage must return Corrupt when FatalCorrupt, got {e_fat:?}"
    );

    // 4. Multi-block (>260 chunks = 3 postings blocks) count_tomb_df parity against clean rebuild
    let dir_mb = temp_dir("t15-multiblock");
    let (st_mb, idx_mb) = open_pair(
        &dir_mb,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    for batch in 0..6_u64 {
        let ops: Vec<_> = (0..50_u64)
            .map(|j| {
                let id = batch * 50 + j + 1;
                make_page_op(
                    id,
                    "ops",
                    &format!("mb-{id:03}"),
                    &format!("Title commonword t{id}"),
                    &format!("commonword bodyterm blockdoc{id}"),
                    pub_policy("ops"),
                    vec![],
                    None,
                )
            })
            .collect();
        commit_ops(&idx_mb, &format!("mb-init-{batch}"), ops);
    }
    idx_mb.compact().unwrap();
    commit_ops(
        &idx_mb,
        "mb-tomb",
        vec![
            WriteOp::SoftDeletePage {
                page_id: pid(5),
                deleted_at_us: ts(5000),
            },
            WriteOp::SoftDeletePage {
                page_id: pid(295),
                deleted_at_us: ts(5000),
            },
        ],
    );
    let pre_mb = idx_mb
        .search(
            &SearchRequest::bm25("commonword bodyterm", 10),
            &local_scope(),
        )
        .unwrap();
    idx_mb.compact().unwrap();
    let post_mb = idx_mb
        .search(
            &SearchRequest::bm25("commonword bodyterm", 10),
            &local_scope(),
        )
        .unwrap();
    assert_eq!(pre_mb.hits.len(), post_mb.hits.len());
    for (a, b) in pre_mb.hits.iter().zip(post_mb.hits.iter()) {
        assert_eq!(a.slug, b.slug);
        assert!(
            (a.score - b.score).abs() < 1e-9,
            "multi-block tombstone BM25 drift: {} vs {}",
            a.score,
            b.score
        );
    }

    // 5. Concurrent writer compaction + ReadOnly search loop must never return spurious Corrupt
    let dir_race = temp_dir("t15-ro-race");
    let (st_rw, idx_rw) = open_pair(
        &dir_race,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_rw,
        "race-0",
        vec![make_page_op(
            1,
            "ops",
            "r0",
            "R0",
            "racetoken0",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    idx_rw.compact().unwrap();
    let st_rro = Arc::new(
        Storage::open(
            &dir_race,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap(),
    );
    let idx_rro =
        Arc::new(LexicalIndex::open(&dir_race, st_rro.clone(), IndexOptions::default()).unwrap());
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (r_idx, r_done) = (idx_rro.clone(), done.clone());
    let reader = thread::spawn(move || {
        let mut reads = 0_u32;
        while !r_done.load(std::sync::atomic::Ordering::Acquire) || reads < 20 {
            let res = r_idx.search(&SearchRequest::bm25("racetoken0", 5), &local_scope());
            assert!(
                res.is_ok(),
                "ReadOnly search raced with compaction and failed: {res:?}"
            );
            reads += 1;
        }
    });
    for k in 1..=12_u64 {
        commit_ops(
            &idx_rw,
            &format!("race-{k}"),
            vec![make_page_op(
                k + 1,
                "ops",
                &format!("r{k}"),
                "R",
                &format!("racetoken{k} racetoken0"),
                pub_policy("ops"),
                vec![],
                None,
            )],
        );
        idx_rw.compact().unwrap();
    }
    done.store(true, std::sync::atomic::Ordering::Release);
    reader.join().unwrap();

    drop((
        idx_rro, st_rro, idx_rw, st_rw, idx_u, st_u, idx_h, st_h, idx_sf, st_sf, idx_mb, st_mb,
    ));
    for d in [&dir_u, &src_u, &dir_hook, &dir_sf, &dir_mb, &dir_race] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t16_pass4_review_fixes() {
    let dir = temp_dir("t16-pass4");
    let src = temp_dir("t16-pass4-src");

    // 1. Member-slug shadowing variants must ALL fail with invalid_member_slug so real alice.md wins
    fs::create_dir_all(src.join("memory/members")).unwrap();
    fs::create_dir_all(src.join("-memory/members")).unwrap();
    fs::create_dir_all(src.join("memory-/members")).unwrap();
    fs::create_dir_all(src.join("memory/members-")).unwrap();
    fs::create_dir_all(src.join("memory/members.")).unwrap();
    fs::write(
        src.join("memory/members/alice-.md"),
        "# Fake1
shadow1",
    )
    .unwrap();
    fs::write(
        src.join("memory/members/alice..md"),
        "# Fake2
shadow2",
    )
    .unwrap();
    fs::write(
        src.join("-memory/members/alice.md"),
        "# Fake3
shadow3",
    )
    .unwrap();
    fs::write(
        src.join("memory-/members/alice.md"),
        "# Fake4
shadow4",
    )
    .unwrap();
    fs::write(
        src.join("memory/members-/alice.md"),
        "# Fake5
shadow5",
    )
    .unwrap();
    fs::write(
        src.join("memory/members./alice.md"),
        "# Fake6
shadow6",
    )
    .unwrap();
    fs::write(
        src.join("memory/members/alice.md"),
        "# Alice Memory
aliceprivatefact42",
    )
    .unwrap();

    // 2. Mixed non-ASCII/ASCII filenames must NOT collide onto "2024-01-05"
    fs::create_dir_all(src.join("notes")).unwrap();
    fs::write(
        src.join("notes/2024-01-05 会議.md"),
        "# 会議
kaigitoken [[notes/2024-01-05 日報]]",
    )
    .unwrap();
    fs::write(
        src.join("notes/2024-01-05 日報.md"),
        "# 日報
nippotoken",
    )
    .unwrap();
    fs::write(
        src.join("notes/2024-01-05 読書.md"),
        "# 読書
dokushotoken",
    )
    .unwrap();

    // 3. YAML frontmatter opener + strict readable_by fail-closed cases
    fs::create_dir_all(src.join("yaml")).unwrap();
    fs::write(
        src.join("yaml/leading-blank.md"),
        "

---
private: true
---
yamlleakblank",
    )
    .unwrap();
    fs::write(
        src.join("yaml/lang-yaml.md"),
        "---yaml
private: true
---
yamlleaklangyaml",
    )
    .unwrap();
    fs::write(
        src.join("yaml/lang-yml.md"),
        "---yml
readable_by: [member:alice-example]
---
yamlleaklangyml",
    )
    .unwrap();
    fs::write(
        src.join("yaml/lang-json.md"),
        r#"---json
{"private": true}
---
yamlleaklangjson"#,
    )
    .unwrap();
    fs::write(
        src.join("yaml/directive.md"),
        "%YAML 1.2
---
private: true
---
yamlleakdirective",
    )
    .unwrap();
    fs::write(
        src.join("yaml/esc-key.md"),
        r#"---
"private": true
---
yamlleakesckey"#,
    )
    .unwrap();
    fs::write(
        src.join("yaml/indented-priv.md"),
        "---
visibility: public
  nested: secret
---
yamlleakindented",
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-null.md"),
        "---
readable_by: [alice-example, null]
---
yamlleakrnull",
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-num.md"),
        "---
readable_by: [alice-example, 3]
---
yamlleakrnum",
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-bool.md"),
        "---
readable_by: [alice-example, true]
---
yamlleakrbool",
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-scalar-null.md"),
        "---
readable_by: null
---
yamlleakrscalarnull",
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-tab.md"),
        r#"---
readable_by: "	dan"
---
yamlleakrtab"#,
    )
    .unwrap();
    fs::write(
        src.join("yaml/bad-r-trailing.md"),
        r#"---
readable_by: "member:alice-example" trailing
---
yamlleakrtrailing"#,
    )
    .unwrap();
    fs::write(
        src.join("yaml/good-r-quoted.md"),
        r#"---
readable_by: ["member:alice-example"]
---
yamlgoodaliceonly"#,
    )
    .unwrap();

    // 4. Single-file >256 KiB heading/title must record Failed("exceeds_batch_bytes") instead of aborting ingest
    let huge_heading = format!(
        "# {}
normalbodytoken",
        "h".repeat(270 * 1024)
    );
    fs::write(src.join("notes/huge-heading.md"), huge_heading).unwrap();
    // Plus alias-heavy valid files whose real Storage bytes exceed flat 128B/alias estimates
    let big_alias = "a".repeat(180 * 1024);
    for i in 0..3 {
        let mut s = String::from(
            "---
aliases:
",
        );
        for j in 0..18 {
            let _ = writeln!(s, "  - 'al{i}-{j}-{big_alias}'");
        }
        s.push_str(
            "---
# Alias Heavy
aliasheavytoken
",
        );
        fs::write(src.join(format!("notes/alias-heavy-{i}.md")), s).unwrap();
    }

    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let mut p4_opts = IngestOptions::new(ns("p4"), SafeText::new("p4-ingest").unwrap());
    p4_opts.timestamp_us = Some(ts(100));
    let rep = ingest_markdown_dir(&idx, &src, &p4_opts)
    .expect("ingest_markdown_dir must handle huge heading & alias-heavy files without BatchLimitExceeded");
    assert_eq!(rep.failed_docs, 7, "6 shadow member paths + 1 huge heading");
    assert_eq!(
        rep.extracted_docs, 21,
        "alice + 3 CJK + 14 yaml + 3 alias-heavy"
    );
    NEXT_CHUNK_ID.fetch_max(rep.next_chunk_id + 100, Ordering::Relaxed);

    // Alice can read her real memory page; Bob cannot
    let mk_user = |u: &str| {
        remote_scope(WireCallerAccess {
            identity: vec![Principal::normalize(u).unwrap()],
            ..WireCallerAccess::default()
        })
    };
    let alice = mk_user("member:alice");
    let alice_ex = mk_user("member:alice-example");
    let bob = mk_user("member:bob");
    let dan = mk_user("member:dan");
    let unauth = remote_scope(WireCallerAccess::default());

    assert_eq!(
        idx.search(&SearchRequest::bm25("aliceprivatefact42", 5), &alice)
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("aliceprivatefact42", 5), &bob)
            .unwrap()
            .hits
            .len(),
        0
    );

    // All 3 mixed non-ASCII/ASCII notes ingested distinctly
    for tok in ["kaigitoken", "nippotoken", "dokushotoken"] {
        assert_eq!(
            idx.search(&SearchRequest::bm25(tok, 5), &local_scope())
                .unwrap()
                .hits
                .len(),
            1,
            "missing mixed-script note for {tok}"
        );
    }

    // All private / fail-closed YAML docs return 0 hits to unauth / alice-example / dan
    for tok in [
        "yamlleakblank",
        "yamlleaklangyaml",
        "yamlleaklangjson",
        "yamlleakdirective",
        "yamlleakesckey",
        "yamlleakindented",
        "yamlleakrnull",
        "yamlleakrnum",
        "yamlleakrbool",
        "yamlleakrscalarnull",
        "yamlleakrtrailing",
    ] {
        for sc in [&unauth, &alice_ex, &bob] {
            assert_eq!(
                idx.search(&SearchRequest::bm25(tok, 5), sc)
                    .unwrap()
                    .hits
                    .len(),
                0,
                "YAML fail-open leak for {tok}"
            );
        }
    }
    assert_eq!(
        idx.search(&SearchRequest::bm25("yamlleakrtab", 5), &dan)
            .unwrap()
            .hits
            .len(),
        0,
        "tab-padded quoted readable_by must fail closed"
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("yamlleaklangyml", 5), &alice_ex)
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("yamlleaklangyml", 5), &bob)
            .unwrap()
            .hits
            .len(),
        0
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("yamlgoodaliceonly", 5), &alice_ex)
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(
        idx.search(&SearchRequest::bm25("yamlgoodaliceonly", 5), &bob)
            .unwrap()
            .hits
            .len(),
        0
    );

    // 5. ReadOnly ingest_markdown_dir fails fast with StorageError::ReadOnly
    let st_ro = Arc::new(
        Storage::open(
            &dir,
            StoreOpen {
                mode: gbrain_next_storage::OpenMode::ReadOnly,
                ..StoreOpen::default()
            },
        )
        .unwrap(),
    );
    let idx_ro = LexicalIndex::open(&dir, st_ro.clone(), IndexOptions::default()).unwrap();
    let ro_opts = IngestOptions::new(ns("p4"), SafeText::new("p4-ro").unwrap());
    let ro_err = ingest_markdown_dir(&idx_ro, &src, &ro_opts).unwrap_err();
    assert!(
        matches!(
            ro_err,
            IndexError::Storage(gbrain_next_storage::StorageError::ReadOnly { .. })
        ),
        "expected ReadOnly fail-fast, got {ro_err:?}"
    );

    // 6. Contiguous ReadOnly sync adopts newer CURRENT after writer compaction
    idx.compact().unwrap();
    commit_ops(
        &idx,
        "p4-cont-1",
        vec![make_page_op(
            900,
            "p4",
            "cont-1",
            "Cont1",
            "contiguousreload1",
            pub_policy("p4"),
            vec![],
            None,
        )],
    );
    idx_ro.sync_from_storage().unwrap();
    let c2 = idx.compact().unwrap();
    commit_ops(
        &idx,
        "p4-cont-2",
        vec![make_page_op(
            901,
            "p4",
            "cont-2",
            "Cont2",
            "contiguousreload2",
            pub_policy("p4"),
            vec![],
            None,
        )],
    );
    idx_ro.sync_from_storage().unwrap();
    let ro_snap = idx_ro.snapshot();
    assert_eq!(
        ro_snap.base_epoch, c2.build.manifest.epoch,
        "ReadOnly must reload newer CURRENT even on contiguous INDEX_LOG sync"
    );
    assert_eq!(
        ro_snap.pending_index_log_chunks, 1,
        "superseded micro-segments must be dropped after reloading CURRENT"
    );

    // 7. Unmatched quote in parse_query stays ordinary text (does NOT force exact phrase)
    let pq = gbrain_next_index::parse_query(r#"24" monitor"#);
    assert!(
        pq.phrases.is_empty(),
        "unmatched quote must not create a required phrase: {:?}",
        pq.phrases
    );
    assert_eq!(pq.unique_terms, vec!["24", "monitor"]);

    // 8. Soft-deleted page does not leak via alias lookup under TrustedLocal { include_deleted: true }
    commit_ops(
        &idx,
        "p4-del-alias",
        vec![make_page_op(
            902,
            "p4",
            "del-alias-pg",
            "DelAlias",
            "delaliasbody",
            pub_policy("p4"),
            vec!["UniqDeletedAlias99"],
            None,
        )],
    );
    let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    let del_scope = AccessScope::trusted_local(&auth, false, true, None, PolicyCaps::default());
    let pre_del = idx
        .search(&SearchRequest::new("UniqDeletedAlias99", 5), &del_scope)
        .unwrap();
    assert_eq!(pre_del.hits.len(), 1);
    assert!(pre_del.hits[0].signals.alias_matched);
    commit_ops(
        &idx,
        "p4-del-alias-rm",
        vec![WriteOp::SoftDeletePage {
            page_id: pid(902),
            deleted_at_us: ts(200),
        }],
    );
    let del_res = idx
        .search(&SearchRequest::new("UniqDeletedAlias99", 5), &del_scope)
        .unwrap();
    assert!(
        del_res.hits.is_empty(),
        "soft-deleted page must not match via alias lookup when excluded from BM25"
    );

    // 9. Symlink / oversized CURRENT security guards + over-threshold open() ReadOnly refusal
    let dir_sec = temp_dir("t16-sec-guards");
    let (st_sec, idx_sec) = open_pair(
        &dir_sec,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx_sec,
        "sec-1",
        vec![make_page_op(
            1,
            "ops",
            "sec1",
            "Sec1",
            "sectoken1",
            pub_policy("ops"),
            vec![],
            None,
        )],
    );
    let sec_rec = idx_sec.compact().unwrap();
    drop((idx_sec, st_sec));

    // 9a. Oversized (>64 KiB) CURRENT rejected on ReadOnly open with Corrupt, self-heals on ReadWrite
    let cur_path = dir_sec.join("CURRENT");
    let orig_cur = fs::read(&cur_path).unwrap();
    fs::write(&cur_path, vec![b' '; 70 * 1024]).unwrap();
    let st_sec_ro = Arc::new(
        Storage::open(
            &dir_sec,
            StoreOpen {
                mode: gbrain_next_storage::OpenMode::ReadOnly,
                ..StoreOpen::default()
            },
        )
        .unwrap(),
    );
    assert!(matches!(
        LexicalIndex::open(&dir_sec, st_sec_ro.clone(), IndexOptions::default()),
        Err(IndexError::Corrupt { .. })
    ));
    drop(st_sec_ro);
    fs::write(&cur_path, &orig_cur).unwrap();

    // 9b. Symlinked CURRENT rejected with IoFailure on unix
    #[cfg(unix)]
    {
        let target = dir_sec.join("symlink-target.json");
        fs::write(&target, &orig_cur).unwrap();
        fs::remove_file(&cur_path).unwrap();
        std::os::unix::fs::symlink(&target, &cur_path).unwrap();
        let st_sym = Arc::new(
            Storage::open(
                &dir_sec,
                StoreOpen {
                    mode: gbrain_next_storage::OpenMode::ReadOnly,
                    ..StoreOpen::default()
                },
            )
            .unwrap(),
        );
        assert!(matches!(
            LexicalIndex::open(&dir_sec, st_sym.clone(), IndexOptions::default()),
            Err(IndexError::IoFailure { .. })
        ));
        drop(st_sym);
        fs::remove_file(&cur_path).unwrap();
        fs::write(&cur_path, &orig_cur).unwrap();
    }

    // 9c. Over-threshold uncompacted INDEX_LOG with no CURRENT refuses ReadOnly and cold-builds ReadWrite
    fs::remove_file(&cur_path).unwrap();
    fs::remove_file(dir_sec.join(&sec_rec.build.manifest.segment_file)).unwrap();
    let st_ov_ro = Arc::new(
        Storage::open(
            &dir_sec,
            StoreOpen {
                mode: gbrain_next_storage::OpenMode::ReadOnly,
                ..StoreOpen::default()
            },
        )
        .unwrap(),
    );
    let ov_err = LexicalIndex::open(
        &dir_sec,
        st_ov_ro.clone(),
        IndexOptions {
            compact_chunk_threshold: 1,
            ..IndexOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(
            ov_err,
            IndexError::Storage(gbrain_next_storage::StorageError::ReadOnly { .. })
        ),
        "over-threshold ReadOnly open must fail with ReadOnly, got {ov_err:?}"
    );
    drop(st_ov_ro);

    let (cold_store, cold_idx) = open_pair(
        &dir_sec,
        IndexOptions {
            compact_chunk_threshold: 1,
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    assert!(cold_idx.snapshot().base_seg.is_some());
    assert_eq!(
        cold_idx
            .search(&SearchRequest::bm25("sectoken1", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );

    drop((idx_ro, st_ro, idx, st, cold_idx, cold_store));
    for d in [&dir, &src, &dir_sec] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t17_pass5_review_fixes() {
    let s = ns("p5");
    let pub_p = pub_policy("p5");

    // 1. NUL escape and raw U+0000 in YAML frontmatter keys must fail closed
    for doc in [
        "---\n\"visibility\\0\": private\n---\nsecret1",
        "---\n\"readable_by\\0\": [member:alice-example]\n---\nsecret2",
        "---\nvisibility\0: private\n---\nsecret3",
    ] {
        let p = gbrain_next_index::parse_document("s.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "NUL YAML key must fail closed: {:?}",
            p.policy
        );
    }

    // 2. Unquoted ISO-8601 YAML dates in readable_by must fail closed to Nobody
    for doc in [
        "---\nreadable_by: [member:alice-example, 2024-01-05]\n---\nsecret",
        "---\nreadable_by: [member:alice-example, 2024-01-05T12:00:00Z]\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("d.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert_eq!(
            p.policy.page_readers,
            PageReaders::Nobody,
            "unquoted YAML date in readable_by must fail closed"
        );
    }

    // 3. Canonical block-list derived_from preserves authorized readable_by (must NOT slam Nobody)
    let derived_doc = "---\nderived_from:\n  - notes/a\n  - notes/b\nreadable_by:\n  - member:alice-example\n---\n# Derived\nderivedbody";
    let pd =
        gbrain_next_index::parse_document("der.md", derived_doc, &s, &pub_p, 350, ts(1)).unwrap();
    assert!(pd.policy.is_derived && pd.policy.is_private);
    assert_eq!(
        pd.policy.page_readers,
        PageReaders::AllowList(vec![Principal::normalize("member:alice-example").unwrap()]),
        "block-list derived_from must preserve readable_by"
    );

    // 3b. Indented line after non-empty scalar OR indented privacy key OR malformed aliases fails closed
    for doc in [
        "---\ntitle: Foo\n  private: true\n---\nsecret",
        "---\ntags: x\n  readable_by: [member:alice-example]\n---\nsecret",
        "---\nmeta:\n  private: true\n---\nsecret",
        "---\naliases: \"unclosed\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("bad.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "malformed/indented YAML must fail closed: {:?}",
            p.policy
        );
    }
    // Valid empty flow aliases: [] remains public
    let empty_al = gbrain_next_index::parse_document(
        "ok.md",
        "---\naliases: []\n---\n# Ok\nbody",
        &s,
        &pub_p,
        350,
        ts(1),
    )
    .unwrap();
    assert!(!empty_al.policy.is_private);

    // 4. Exact PAGE_META cap with large starting_page_id (10-digit page_id) must record Failed, not BatchLimitExceeded
    let dir = temp_dir("t17-pass5");
    let src_dir = temp_dir("t17-pass5-src");
    let base_len = 261_840;
    for delta in [0_usize, 11, 15, 20] {
        let title = "t".repeat(base_len + delta);
        fs::write(
            src_dir.join(format!("near-cap-{delta}.md")),
            format!("# {title}\nbodytext"),
        )
        .unwrap();
    }
    fs::write(src_dir.join("good.md"), "# Good\ngoodbodytoken").unwrap();
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    let mut opts = IngestOptions::new(ns("p5"), SafeText::new("p5-cap").unwrap());
    opts.starting_page_id = 1_000_000_000;
    opts.timestamp_us = Some(ts(1_797_476_480_000_000));
    let rep = ingest_markdown_dir(&idx, &src_dir, &opts)
        .expect("near-cap PAGE_META with large page_id must not abort with BatchLimitExceeded");
    assert!(
        rep.extracted_docs >= 2 && rep.failed_docs >= 2,
        "expected boundary split (extracted={}, failed={})",
        rep.extracted_docs,
        rep.failed_docs
    );
    assert_eq!(rep.extracted_docs + rep.failed_docs, 5);

    // 5. Idle ReadOnly sync_from_storage() eagerly drops superseded micro-segments after compaction
    let st_ro = Arc::new(
        Storage::open(
            &dir,
            StoreOpen {
                mode: gbrain_next_storage::OpenMode::ReadOnly,
                ..StoreOpen::default()
            },
        )
        .unwrap(),
    );
    let idx_ro = LexicalIndex::open(&dir, st_ro.clone(), IndexOptions::default()).unwrap();
    assert!(idx_ro.snapshot().pending_index_log_chunks > 0);
    let crec = idx.compact().unwrap();
    idx_ro.sync_from_storage().unwrap();
    let snap = idx_ro.snapshot();
    assert_eq!(snap.base_epoch, crec.build.manifest.epoch);
    assert_eq!(snap.pending_index_log_chunks, 0);

    drop((idx_ro, st_ro, idx, st));
    for d in [&dir, &src_dir] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t18_pass6_review_fixes() {
    let s = ns("p6");
    let pub_p = pub_policy("p6");

    // 1. Bare CR (\r), NEL (\u{0085}), LS (\u{2028}), PS (\u{2029}) inside frontmatter MUST fail closed
    for doc in [
        "---\n# note\rvisibility: private\n---\nsecret1",
        "---\ntitle: Public\rvisibility: private\n---\nsecret2",
        "---\ntitle: Public\rreadable_by: [member:alice-example]\n---\nsecret3",
        "---\ntitle: Public\u{0085}private: true\n---\nsecret4",
        "---\ntitle: Public\u{2028}private: true\n---\nsecret5",
        "---\ntitle: Public\u{2029}private: true\n---\nsecret6",
    ] {
        let p = gbrain_next_index::parse_document("cr.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "non-LF line break in YAML must fail closed: {:?}",
            p.policy
        );
    }

    // 2. Non-ASCII whitespace before ---/... opener or terminator MUST fail closed
    for doc in [
        "---\ntitle: ok\n\u{00A0}---\nvisibility: private\n---\nsecret",
        "---\ntitle: ok\n\u{3000}---\nreadable_by: [member:alice-example]\n---\nsecret",
        "\u{00A0}---\n---\nvisibility: private\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("nbsp.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "non-ASCII whitespace around YAML delimiter must fail closed: {:?}",
            p.policy
        );
    }

    // 3. Top-level '-' / '[' sequence starters, tab-indented or mismatched-indent readable_by,
    //    and indented derived_from under another key MUST fail closed; 0-indented derived_from block list works
    for doc in [
        "---\n- visibility: private\n- readable_by: [member:alice-example]\n---\nsecret",
        "---\n[visibility: private]\n---\nsecret",
        "---\nreadable_by:\n\t- member:alice-example\n---\nsecret",
        "---\nreadable_by:\n  - member:alice-example\n    - member:bob-example\n---\nsecret",
        "---\nmeta:\n  derived_from: notes/a\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("seq.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.page_readers == PageReaders::Nobody,
            "malformed YAML sequence/indent must fail closed: {:?}",
            p.policy
        );
    }
    let zero_der = gbrain_next_index::parse_document(
        "zder.md",
        "---\nderived_from:\n- notes/a\n- notes/b\nreadable_by:\n  - member:alice-example\n---\n# ZDer\nbody",
        &s,
        &pub_p,
        350,
        ts(1),
    )
    .unwrap();
    assert!(zero_der.policy.is_derived && zero_der.policy.is_private);
    assert_eq!(
        zero_der.policy.page_readers,
        PageReaders::AllowList(vec![Principal::normalize("member:alice-example").unwrap()])
    );

    // 4. Quoted exact-phrase search for separator-adjacent paths/identifiers/versions
    let dir = temp_dir("t18-pass6");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx,
        "p6-phr-1",
        vec![make_page_op(
            1,
            "p6",
            "code-ref",
            "Code Ref",
            "See rust-next/crates/gbrain-next-index/src/search.rs:42 and release v1.2.3-rc1 or config.yaml:12",
            pub_policy("p6"),
            vec![],
            None,
        )],
    );
    idx.compact().unwrap();
    for q in [
        r#""src/search.rs""#,
        r#""search.rs""#,
        r#""v1.2.3""#,
        r#""config.yaml""#,
        r#""gbrain-next-index""#,
    ] {
        let res = idx
            .search(&SearchRequest::new(q, 5), &local_scope())
            .unwrap();
        assert_eq!(
            res.hits.len(),
            1,
            "exact phrase {q} must match inside larger compound span"
        );
    }

    // 5. Two different sources ingested with the SAME run_id must NOT collide on IDEMPOTENCY_KEYS
    let src_a = temp_dir("t18-src-a");
    let src_b = temp_dir("t18-src-b");
    fs::write(src_a.join("a.md"), "# Source A\nsourceatoken").unwrap();
    fs::write(src_b.join("b.md"), "# Source B\nsourcebtoken").unwrap();
    let opts_a = IngestOptions::new(ns("src-a"), SafeText::new("shared-run-id").unwrap());
    let opts_b = IngestOptions::new(ns("src-b"), SafeText::new("shared-run-id").unwrap());
    let ra = ingest_markdown_dir(&idx, &src_a, &opts_a).unwrap();
    let rb = ingest_markdown_dir(&idx, &src_b, &opts_b)
        .expect("distinct source_id with same run_id must not hit idempotency conflict");
    assert_eq!(ra.extracted_docs, 1);
    assert_eq!(rb.extracted_docs, 1);

    // 6. Symlinked store.redb rejected on LexicalIndex::open (Unix O_NOFOLLOW)
    #[cfg(unix)]
    {
        let dir_sym = temp_dir("t18-sym-store");
        let target_store = dir.join("store.redb");
        std::os::unix::fs::symlink(&target_store, dir_sym.join("store.redb")).unwrap();
        let sym_err =
            LexicalIndex::open(&dir_sym, st.clone(), IndexOptions::default()).unwrap_err();
        assert!(
            matches!(sym_err, IndexError::IoFailure { .. }),
            "symlinked store.redb must be rejected with IoFailure, got {sym_err:?}"
        );
        let _ = fs::remove_dir_all(&dir_sym);
    }

    drop((idx, st));
    for d in [&dir, &src_a, &src_b] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t19_pass7_review_fixes() {
    let s = ns("p7");
    let pub_p = pub_policy("p7");

    // 1. Pre-opener bare CR / NEL / LS / PS / NBSP blank lines and %YAML with bare CR MUST fail closed
    for doc in [
        "%YAML 1.2\r---\rvisibility: private\r---\rsecret1",
        "\r\r\n---\nvisibility: private\n---\nsecret2",
        "\u{0085}\n---\nprivate: true\n---\nsecret3",
        "\u{00A0}\n---\nprivate: true\n---\nsecret4",
    ] {
        let p = gbrain_next_index::parse_document("pre.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "pre-opener bad char/directive must fail closed: {:?}",
            p.policy
        );
    }

    // 2. Space+tab indentation, non-ASCII whitespace in YAML values/lists, quoted newline in visibility,
    //    and 1-digit YAML dates in readable_by MUST fail closed; unquoted apostrophe in flow aliases stays public
    for doc in [
        "---\nreadable_by:\n  - member:alice-example\n  \t- member:bob-example\n---\nsecret",
        "---\nreadable_by:\n  \t- member:alice-example\n---\nsecret",
        "---\nreadable_by: [member:alice-example, \u{00A0}member:bob-example]\n---\nsecret",
        "---\nreadable_by:\n  - \u{00A0}member:alice-example\n---\nsecret",
        "---\nreadable_by: [member:alice-example, 2024-1-5]\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("tab.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert_eq!(
            p.policy.page_readers,
            PageReaders::Nobody,
            "space+tab / NBSP / 1-digit date in readable_by must fail closed"
        );
    }
    for doc in [
        "---\nprivate: \u{00A0}false\n---\nsecret",
        "---\nowner_only: \u{00A0}false\n---\nsecret",
        "---\nvisibility: \"public\\n\"\n---\nsecret",
        "---\nvisibility: \"public\"\u{00A0}\n---\nsecret",
        "---\nreadable_by:\n  - member:alice-example\n  private: true\n---\nsecret",
        "---\nmeta:\n  \tfoo: bar\n---\nsecret",
    ] {
        let p = gbrain_next_index::parse_document("priv.md", doc, &s, &pub_p, 350, ts(1)).unwrap();
        assert!(
            p.policy.is_private,
            "NBSP / quoted-newline / space+tab / malformed readable_by must set is_private: {:?}",
            p.policy
        );
    }
    let apo = gbrain_next_index::parse_document(
        "apo.md",
        "---\naliases: [Bob's Place, Team Note]\n---\n# Apo\nbody",
        &s,
        &pub_p,
        350,
        ts(1),
    )
    .unwrap();
    assert!(!apo.policy.is_private);
    assert_eq!(apo.aliases.len(), 2);

    // 3. CamelCase exact-phrase AND MatchMode::And queries (plus separator-adjacent MatchMode::And)
    let dir = temp_dir("t19-pass7");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );
    commit_ops(
        &idx,
        "p7-camel-1",
        vec![make_page_op(
            1,
            "p7",
            "camel-doc",
            "gbrain setup guide",
            "Running gbrain with postgresql and https://docs.example.com/v1 details in rust-next/src/myfile.ts:42",
            pub_policy("p7"),
            vec![],
            None,
        )],
    );
    idx.compact().unwrap();
    for (q, mode) in [
        (r#""GBrain""#, MatchMode::Or),
        (r#""PostgreSQL""#, MatchMode::Or),
        (r#""src/myFile.ts""#, MatchMode::Or),
        (r#""src/myFile.ts" details"#, MatchMode::And),
        (r#""example.com" details"#, MatchMode::And),
        ("GBrain setup", MatchMode::And),
        ("PostgreSQL details", MatchMode::And),
    ] {
        let mut req = SearchRequest::new(q, 5);
        req.match_mode = mode;
        let res = idx.search(&req, &local_scope()).unwrap();
        assert_eq!(res.hits.len(), 1, "query {q} ({mode:?}) must hit");
    }
    // Negative control under MatchMode::And
    let mut neg = SearchRequest::new(r#""example.com" missingterm99"#, 5);
    neg.match_mode = MatchMode::And;
    assert_eq!(idx.search(&neg, &local_scope()).unwrap().hits.len(), 0);

    // 4. Retry / resume of ingest_markdown_dir with the SAME (source_id, run_id) must succeed without Conflict
    let src_retry = temp_dir("t19-retry-src");
    fs::write(src_retry.join("r1.md"), "# R1\nretrytoken1").unwrap();
    fs::write(src_retry.join("r2.md"), "# R2\nretrytoken2").unwrap();
    let r_opts = IngestOptions::new(ns("retry"), SafeText::new("same-run-1").unwrap());
    let first = ingest_markdown_dir(&idx, &src_retry, &r_opts).unwrap();
    assert_eq!(first.extracted_docs, 2);
    let second = ingest_markdown_dir(&idx, &src_retry, &r_opts)
        .expect("retrying ingest_markdown_dir with same (source_id, run_id) must be idempotent");
    assert_eq!(second.extracted_docs, 2);

    drop((idx, st));
    for d in [&dir, &src_retry] {
        let _ = fs::remove_dir_all(d);
    }
}
#[test]
fn t20_pass8_review_fixes() {
    let dir = temp_dir("t20-pass8");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Manual,
            ..IndexOptions::default()
        },
    );

    // 1. Padded quoted type:/visibility: MUST fail closed (Pass 7 regression)
    for (doc, expect_owner) in [
        ("---\ntype: \" question \"\n---\n# Q\npaddedqsecret", true),
        ("---\ntype: ' atom '\n---\n# A\npaddedatomsecret", false),
        (
            "---\ntype: \"concept\t\"\n---\n# C\npaddedconceptsecret",
            false,
        ),
        ("---\ntype: \"   \"\n---\n# Empty\npaddedemptysecret", true),
        (
            "---\nvisibility: \" owner \"\n---\n# O\npaddedownersecret",
            true,
        ),
        (
            "---\nvisibility: \" owner_only \"\n---\n# OO\npaddedo2secret",
            true,
        ),
        (
            "---\nvisibility: \" public \"\n---\n# P\npaddedpubsecret",
            false,
        ),
    ] {
        let p = gbrain_next_index::parse_document(
            "pad.md",
            doc,
            &ns("p8"),
            &pub_policy("p8"),
            350,
            ts(1),
        )
        .unwrap();
        assert!(
            p.policy.is_private,
            "padded quoted type/visibility must stay private: {doc:?}"
        );
        if expect_owner {
            assert!(
                p.policy.owner_only,
                "padded quoted question/owner/blank type must set owner_only: {doc:?}"
            );
        }
    }

    // 2. Every malformed/Nobody readable_by and readers: synonym MUST set is_private = true
    for doc in [
        "---\nreadable_by: [member:alice-example, 2024-1-5]\n---\nsecret1",
        "---\nreadable_by: [member:alice-example, \u{00A0}member:bob-example]\n---\nsecret2",
        "---\nreadable_by:\n  - { private: true }\n---\nsecret3",
        "---\nreadable_by: []\n---\nsecret4",
        "---\nreaders: [member:alice-example]\n---\nsecret5",
    ] {
        let p = gbrain_next_index::parse_document(
            "r.md",
            doc,
            &ns("p8"),
            &pub_policy("p8"),
            350,
            ts(1),
        )
        .unwrap();
        assert!(
            p.policy.is_private && p.policy.page_readers == PageReaders::Nobody,
            "malformed/Nobody readable_by must set is_private=true and Nobody: {doc:?}"
        );
    }
    let valid_r = gbrain_next_index::parse_document(
        "vr.md",
        "---\nreadable_by: [member:alice-example]\n---\nbody",
        &ns("p8"),
        &pub_policy("p8"),
        350,
        ts(1),
    )
    .unwrap();
    assert!(!valid_r.policy.is_private);
    assert!(matches!(valid_r.policy.page_readers, PageReaders::AllowList(ref v) if v.len() == 1));

    // 3. Flow-list unquoted apostrophe with trailing # comment parses aliases cleanly
    let apo_cmt = gbrain_next_index::parse_document(
        "apo.md",
        "---\naliases: [Bob's Place, Team Note] # inline note\n---\n# Apo\nbody",
        &ns("p8"),
        &pub_policy("p8"),
        350,
        ts(1),
    )
    .unwrap();
    assert!(!apo_cmt.policy.is_private);
    assert_eq!(apo_cmt.aliases.len(), 2);

    // 4. End-to-end padded type: " question " + malformed readable_by hidden from remote & exclude_private
    let sec_dir = temp_dir("t20-sec-src");
    fs::write(
        sec_dir.join("qpad.md"),
        "---\ntype: \" question \"\n---\n# Padded Q\npaddedquestiontoken99",
    )
    .unwrap();
    fs::write(
        sec_dir.join("badread.md"),
        "---\nreadable_by: [member:alice-example, 2024-1-5]\n---\n# BadR\nbadreadexcltoken99",
    )
    .unwrap();
    ingest_markdown_dir(
        &idx,
        &sec_dir,
        &IngestOptions::new(ns("p8sec"), txt("sec-run")),
    )
    .unwrap();
    let carol = remote_scope(WireCallerAccess {
        identity: vec![Principal::normalize("member:carol-example").unwrap()],
        ..WireCallerAccess::default()
    });
    assert_eq!(
        idx.search(&SearchRequest::new("paddedquestiontoken99", 5), &carol)
            .unwrap()
            .hits
            .len(),
        0,
        "padded quoted type: question must not leak to unrelated remote caller"
    );
    let auth_excl = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    let local_excl =
        AccessScope::trusted_local(&auth_excl, true, false, None, PolicyCaps::default());
    assert_eq!(
        idx.search(&SearchRequest::new("badreadexcltoken99", 5), &local_excl)
            .unwrap()
            .hits
            .len(),
        0,
        "malformed readable_by must be hidden from TrustedLocal exclude_private=true"
    );

    // 5. Idempotent retry must succeed on unchanged files, CONFLICT on edited/added files, and resume partial multi-batch
    let rdir = temp_dir("t20-retry");
    fs::write(rdir.join("a.md"), "# A\npublicretryalpha").unwrap();
    fs::write(rdir.join("b.md"), [0xff_u8, 0xfe_u8]).unwrap();
    let ropts = IngestOptions::new(ns("p8r"), txt("nightly"));
    let r1 = ingest_markdown_dir(&idx, &rdir, &ropts).unwrap();
    assert_eq!(r1.expected_docs, 2);
    assert_eq!(r1.extracted_docs, 1);
    assert_eq!(r1.failed_docs, 1);
    let r1_again = ingest_markdown_dir(&idx, &rdir, &ropts).unwrap();
    assert_eq!(r1_again.final_epoch, r1.final_epoch);

    // Modify a.md to add visibility: private -> same run_id MUST fail with Conflict, never silently skip
    fs::write(
        rdir.join("a.md"),
        "---\nvisibility: private\n---\n# A\npublicretryalpha updatedsecret",
    )
    .unwrap();
    let err_mod = ingest_markdown_dir(&idx, &rdir, &ropts)
        .expect_err("reusing run_id with modified file must return Conflict");
    assert!(
        matches!(
            err_mod,
            IndexError::Storage(gbrain_next_storage::StorageError::Conflict { .. })
        ),
        "expected StorageError::Conflict, got {err_mod:?}"
    );
    // Restore a.md, add c.md (still 1 batch) -> same run_id MUST fail with Conflict
    fs::write(rdir.join("a.md"), "# A\npublicretryalpha").unwrap();
    fs::write(rdir.join("c.md"), "# C\naddedfilegamma").unwrap();
    let err_add = ingest_markdown_dir(&idx, &rdir, &ropts)
        .expect_err("reusing run_id with added file must return Conflict");
    assert!(
        matches!(
            err_add,
            IndexError::Storage(gbrain_next_storage::StorageError::Conflict { .. })
        ),
        "expected StorageError::Conflict on added file, got {err_add:?}"
    );

    // Partial multi-batch crash resume: 35 files = 2 batches (30 + 5); simulate crash after batch 0
    let resume_dir = temp_dir("t20-resume");
    for i in 0..35_usize {
        fs::write(
            resume_dir.join(format!("doc-{i:02}.md")),
            format!("# Doc {i:02}\nresumetoken{i:02} sharedresumebatch"),
        )
        .unwrap();
    }
    let res_src = ns("p8res");
    let res_run = txt("crash-1");
    let fixed_ts = ts(8_000_000);
    let mut b0_ops = Vec::new();
    b0_ops.push(WriteOp::UpdateSourceManifest(
        gbrain_next_storage::SourceManifestRow {
            source_id: res_src.clone(),
            expected_docs: 35,
            updated_at_us: fixed_ts,
        },
    ));
    let mut next_c = 500_u64;
    for (p_idx, i) in (500_u64..).zip(0..30_usize) {
        let rel = format!("doc-{i:02}.md");
        let body = fs::read_to_string(resume_dir.join(&rel)).unwrap();
        let parsed = gbrain_next_index::parse_document(
            &rel,
            &body,
            &res_src,
            &PolicyKey::public_world(res_src.clone()),
            350,
            fixed_ts,
        )
        .unwrap();
        let pid = PageId::new(p_idx).unwrap();
        let mut chunks = Vec::new();
        for (section_id, byte_start, byte_end, doc_len) in parsed.chunks {
            chunks.push(ChunkWriteInput {
                chunk_id: ChunkId::new(next_c).unwrap(),
                section_id,
                byte_start,
                byte_end,
                doc_len,
            });
            next_c += 1;
        }
        b0_ops.push(WriteOp::UpsertPage(Box::new(PageWriteInput {
            page_id: pid,
            source_id: res_src.clone(),
            member_owner_id: None,
            slug: parsed.slug,
            title: parsed.title,
            page_type: parsed.page_type,
            policy: parsed.policy,
            effective_date_us: fixed_ts,
            body,
            sections: parsed.sections,
            chunks,
            links: parsed.links,
            aliases: parsed.aliases,
        })));
        b0_ops.push(WriteOp::RecordExtractionStatus(
            gbrain_next_storage::ExtractionLedgerRow {
                source_id: res_src.clone(),
                doc_id: txt(&rel),
                status: gbrain_next_storage::ExtractionStatus::Extracted,
                updated_at_us: fixed_ts,
                detail: None,
            },
        ));
    }
    b0_ops.push(WriteOp::RecordBatchReceipt(
        gbrain_next_storage::BatchReceipt {
            source_id: res_src.clone(),
            run_id: res_run.clone(),
            batch_index: 0,
            expected_batches: 2,
            item_count: 30,
            status: gbrain_next_storage::BatchReceiptStatus::Committed,
            recorded_at_us: fixed_ts,
        },
    ));
    idx.commit(&WriteBatch {
        request_id: RequestId::new("ingest:p8res:crash-1:0").unwrap(),
        ops: b0_ops,
    })
    .unwrap();
    let pre_comp = st
        .compute_completeness(std::slice::from_ref(&res_src))
        .unwrap();
    assert!(!pre_comp.is_complete(), "only batch 0 of 2 committed");
    let mut resume_opts = IngestOptions::new(res_src.clone(), res_run);
    resume_opts.timestamp_us = Some(fixed_ts);
    let resumed = ingest_markdown_dir(&idx, &resume_dir, &resume_opts)
        .expect("partial multi-batch crash resume must replay batch 0 and commit batch 1");
    assert_eq!(resumed.extracted_docs, 35);
    assert_eq!(resumed.failed_docs, 0);
    let post_comp = st
        .compute_completeness(std::slice::from_ref(&res_src))
        .unwrap();
    assert!(post_comp.is_complete(), "batch 1 committed -> W34 complete");
    assert_eq!(
        idx.search(&SearchRequest::new("resumetoken34", 5), &local_scope())
            .unwrap()
            .hits
            .len(),
        1
    );

    // 6. Turkish dotted-I, Greek uppercase sigma, Latin-next-to-CJK phrase, alias MatchMode::And, 17+ phrases And
    commit_ops(
        &idx,
        "p8-unicode-1",
        vec![
            make_page_op(
                901,
                "p8u",
                "tr-gr",
                "İstanbul guide",
                "Travel notes for İstanbul guide and ΟΔΟΣ.ΚΑΛΗ today plus Rustの検索 and BM25検索",
                pub_policy("p8u"),
                vec!["alice"],
                None,
            ),
            make_page_op(
                902,
                "p8u",
                "many-phrases",
                "Sixteen terms",
                "p01 p02 p03 p04 p05 p06 p07 p08 p09 p10 p11 p12 p13 p14 p15 p16",
                pub_policy("p8u"),
                vec![],
                None,
            ),
        ],
    );
    for compact_phase in [false, true] {
        if compact_phase {
            idx.compact().unwrap();
        }
        for (q, mode) in [
            ("\"İstanbul\"", MatchMode::Or),
            ("\"İstanbul\"", MatchMode::And),
            ("İstanbul guide", MatchMode::And),
            ("\"ΟΔΟΣ.ΚΑΛΗ\"", MatchMode::Or),
            ("ΟΔΟΣ.ΚΑΛΗ today", MatchMode::And),
            ("\"Rust\"", MatchMode::Or),
            ("\"BM25\"", MatchMode::Or),
        ] {
            let mut req = SearchRequest::new(q, 5);
            req.match_mode = mode;
            assert_eq!(
                idx.search(&req, &local_scope()).unwrap().hits.len(),
                1,
                "query {q} ({mode:?}, compacted={compact_phase}) must hit"
            );
        }
        let mut alias_and = SearchRequest::new("alice, nonexistent_p8_term", 5);
        alias_and.match_mode = MatchMode::And;
        assert_eq!(
            idx.search(&alias_and, &local_scope()).unwrap().hits.len(),
            0,
            "MatchMode::And must not OR-match comma-split alias when second term is absent"
        );
        let q17 = (1..=17)
            .map(|i| format!("\"p{i:02}\""))
            .collect::<Vec<_>>()
            .join(" ");
        let mut req17 = SearchRequest::new(q17, 5);
        req17.match_mode = MatchMode::And;
        assert_eq!(
            idx.search(&req17, &local_scope()).unwrap().hits.len(),
            0,
            "17th quoted phrase absent from doc must fail MatchMode::And"
        );
    }

    // 7. Guest audience can_ever_read_private == false, CURRENT segment_file "." -> Rebuilding, add_title(1<<31)
    let guest_scope = remote_scope(WireCallerAccess {
        audience: Some(vec![gbrain_next_domain::AudienceEntry::Guest]),
        ..WireCallerAccess::default()
    });
    let snap = idx.snapshot();
    let ro = Builder::new()
        .set_concurrency_mode(ConcurrencyMode::SingleWriter)
        .open_read_only(dir.join(gbrain_next_storage::STORE_FILE_NAME))
        .unwrap();
    let rx = ro.begin_read().unwrap();
    let gflt = gbrain_next_index::QueryAclFilter::build(
        &rx,
        &guest_scope,
        &snap.policy_sets,
        &snap.live_page_acls,
    )
    .unwrap();
    assert!(
        !gflt.can_ever_read_private(),
        "Guest audience must not report can_ever_read_private=true"
    );
    drop((rx, ro));

    let dot_dir = temp_dir("t20-dot-cur");
    fs::write(
        current_manifest_path(&dot_dir),
        r#"{"version":1,"epoch":1,"segment_file":".","file_len":1,"sha256":"00"}"#,
    )
    .unwrap();
    assert!(matches!(
        Bm25Segment::read_current_manifest(&dot_dir),
        Err(IndexError::Rebuilding { .. })
    ));

    let slot_dir = temp_dir("t20-slot31");
    let mut sb = gbrain_next_index::SegmentBuilder::new(
        &slot_dir,
        gbrain_next_index::SegmentBuildOptions::default(),
    )
    .unwrap();
    assert!(matches!(
        sb.add_title(1_u32 << 31, true, "overflow"),
        Err(IndexError::InvalidArgument { .. })
    ));

    drop((idx, st));
    for d in [&dir, &sec_dir, &rdir, &resume_dir, &dot_dir, &slot_dir] {
        let _ = fs::remove_dir_all(d);
    }
}

#[test]
fn t21_stage1_b1_persistent_overlay_sharded_cache_cancel_drop_and_status() {
    use gbrain_next_index::{
        INDEX_STATUS_FILE, PAGE_CACHE_SHARDS, PAGE_CACHE_TOTAL_SLOTS, read_index_status,
    };

    // 1. 64-shard >= 256-slot Bm25Segment page_cache constants + concurrent reader stress.
    assert_eq!(PAGE_CACHE_SHARDS, 64);
    const { assert!(PAGE_CACHE_TOTAL_SLOTS >= 256) };

    // 2. Persistent 256-slot Arc-bucketed MicroOverlay & BaseTombstoneStats + commit_persisted/maybe_compact + lock-free publish reuse.
    let dir = temp_dir("t21-b1-overlay-cache");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::Defer,
            compact_chunk_threshold: 50_000,
            compact_bytes_threshold: 64 * 1024 * 1024,
            ..IndexOptions::default()
        },
    );
    let idx = Arc::new(idx);

    // Seed initial base segment with 600 docs, then compact once.
    for batch in 0..15_u64 {
        let ops: Vec<WriteOp> = (0..40_u64)
            .map(|k| {
                let id = 1 + batch * 40 + k;
                make_page_op(
                    id,
                    "core",
                    &format!("base-{id}"),
                    &format!("Base Doc {id}"),
                    &format!("aurora quantum ledger base{id} shard{batch}"),
                    pub_policy("core"),
                    vec![],
                    None,
                )
            })
            .collect();
        let req = RequestId::new(format!("t21-seed-{batch}")).unwrap();
        idx.commit_persisted(&WriteBatch {
            request_id: req,
            ops,
        })
        .unwrap();
    }
    let _ = idx.compact().unwrap();

    // Concurrent readers hitting sharded page_cache across 8 threads.
    let mut rhandles = Vec::new();
    for t in 0..8_u32 {
        let idx_c = Arc::clone(&idx);
        rhandles.push(std::thread::spawn(move || {
            let scope = local_scope();
            for i in 0..40_u32 {
                let q = format!("aurora shard{}", (t + i) % 15);
                let resp = idx_c.search(&SearchRequest::bm25(q, 10), &scope).unwrap();
                assert_ne!(resp.hits.len(), 0);
            }
        }));
    }
    for h in rhandles {
        h.join().unwrap();
    }

    // 1,200 sequential single-page commits testing persistent MicroOverlay + BaseTombstoneStats (no O(K^2)).
    let t0 = std::time::Instant::now();
    for i in 0..1_200_u64 {
        let id = if i % 4 == 0 {
            1 + (i % 600)
        } else {
            10_000 + i
        };
        let op = make_page_op(
            id,
            "core",
            &format!("delta-{id}"),
            &format!("Delta Doc {id}"),
            &format!("nebula burst token{i} doc{id}"),
            pub_policy("core"),
            vec![],
            None,
        );
        let req = RequestId::new(format!("t21-d-{i}")).unwrap();
        idx.commit_persisted(&WriteBatch {
            request_id: req,
            ops: vec![op],
        })
        .unwrap();
    }
    let _elapsed = t0.elapsed();
    assert_eq!(idx.stats().pending_index_log_chunks, 1_200);
    // Defer mode must NOT auto-compact on maybe_compact().
    assert!(!idx.maybe_compact().unwrap());
    let scope = local_scope();
    let hit = idx
        .search(&SearchRequest::bm25("token1199 doc11199", 5), &scope)
        .unwrap();
    assert_eq!(hit.hits[0].page_id, pid(11_199));

    // Verify atomic 0600 .gbrain-index-status.json exists and parses cleanly.
    let st_path = dir.join(INDEX_STATUS_FILE);
    assert!(st_path.is_file(), "missing .gbrain-index-status.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&st_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, ".gbrain-index-status.json must be 0600");
    }
    let status = read_index_status(&dir).unwrap().unwrap();
    assert_eq!(status.mode, "defer");
    assert_eq!(status.failed_compactions, 0);
    assert!(status.last_error.is_none());

    // 3. Cooperative cancel on Drop <= 500ms removing .bm25-build-*.
    drop((idx, st));
    {
        let (st2, idx2) = open_pair(
            &dir,
            IndexOptions {
                compaction_mode: CompactionMode::Background,
                compact_chunk_threshold: 1,
                compact_bytes_threshold: 1,
                ..IndexOptions::default()
            },
        );
        let op = make_page_op(
            99_999,
            "core",
            "cancel-trigger",
            "Cancel Trigger",
            "trigger background compaction now",
            pub_policy("core"),
            vec![],
            None,
        );
        idx2.commit_persisted(&WriteBatch {
            request_id: RequestId::new("t21-cancel-1").unwrap(),
            ops: vec![op],
        })
        .unwrap();
        let _ = idx2.maybe_compact().unwrap();
        drop(idx2);
        drop(st2);
        let leftover: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".bm25-build-"))
            .collect();
        assert!(
            leftover.is_empty(),
            "leftover .bm25-build-* dirs after Drop: {leftover:?}"
        );
    }

    // 4. Deterministic inline_compact_deadline_ms: Some(0) defers, sets backoff, removes .bm25-build-*, and keeps writes searchable.
    {
        let (st3, idx3) = open_pair(
            &dir,
            IndexOptions {
                compaction_mode: CompactionMode::OpportunisticInline,
                compact_chunk_threshold: 1,
                compact_bytes_threshold: 1,
                inline_compact_deadline_ms: Some(0),
                ..IndexOptions::default()
            },
        );
        let op = make_page_op(
            99_998,
            "core",
            "deadline-doc",
            "Deadline Doc",
            "deadline token durable write",
            pub_policy("core"),
            vec![],
            None,
        );
        idx3.commit_persisted(&WriteBatch {
            request_id: RequestId::new("t21-deadline-1").unwrap(),
            ops: vec![op],
        })
        .unwrap();
        assert!(
            !idx3.maybe_compact().unwrap(),
            "deadline=0ms must deterministically defer inline compaction"
        );
        let leftover: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".bm25-build-"))
            .collect();
        assert!(
            leftover.is_empty(),
            "leftover .bm25-build-* dirs after deadline cancel: {leftover:?}"
        );
        let hits = idx3
            .search(&SearchRequest::bm25("deadline token", 5), &local_scope())
            .unwrap();
        assert_eq!(hits.hits[0].page_id, pid(99_998));
        drop((idx3, st3));
    }

    // 5. Unrecovered compaction error persists across RW reopen until explicit compact() clears it.
    {
        let mut st_snap = read_index_status(&dir).unwrap().unwrap();
        st_snap.failed_compactions = 1;
        st_snap.last_error = Some(gbrain_next_index::IndexStatusError {
            code: "database_error".into(),
            message: "ENOSPC: disk full".into(),
            retryable: false,
            at_us: 1_765_000_000_000_000,
            attempts: 1,
            fix: Some("free disk space".into()),
            trace_path: None,
        });
        gbrain_next_index::write_index_status_atomic(&dir, &st_snap).unwrap();

        let (st4, idx4) = open_pair(
            &dir,
            IndexOptions {
                compaction_mode: CompactionMode::Background,
                compact_chunk_threshold: 1,
                compact_bytes_threshold: 1,
                ..IndexOptions::default()
            },
        );
        assert!(
            idx4.current_status().last_error.is_some(),
            "RW reopen must preserve unrecovered last_error"
        );
        assert_eq!(idx4.current_status().failed_compactions, 1);
        assert!(
            read_index_status(&dir)
                .unwrap()
                .unwrap()
                .last_error
                .is_some()
        );
        idx4.compact().unwrap();
        let recovered = idx4.current_status();
        assert!(recovered.last_error.is_none());
        assert_eq!(
            recovered.failed_compactions, 1,
            "cumulative failed_compactions must remain preserved after recovery"
        );
        assert!(
            read_index_status(&dir)
                .unwrap()
                .unwrap()
                .last_error
                .is_none()
        );
        // Verify consecutive attempts reset to 0 after recovery: a fresh injected failure starts at attempts=1 while failed_compactions=2!
        idx4.set_inject_rebuild_failure(true);
        let _ = idx4.compact();
        idx4.set_inject_rebuild_failure(false);
        let after_fail = idx4.current_status();
        assert_eq!(after_fail.failed_compactions, 2);
        assert_eq!(
            after_fail.last_error.as_ref().map(|e| e.attempts),
            Some(1),
            "consecutive attempts must reset to 1 after prior recovery"
        );
        idx4.compact().unwrap();
        assert!(idx4.current_status().last_error.is_none());
        drop((idx4, st4));
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn t22_ingest_b_privacy_blocking_and_per_batch_compaction() {
    use gbrain_next_storage::{FactPurgeInput, FactWithdrawalInput};

    let dir = temp_dir("t22-ingest-b-privacy");
    let src_dir = temp_dir("t22-src");
    let (st, idx) = open_pair(
        &dir,
        IndexOptions {
            compaction_mode: CompactionMode::OpportunisticInline,
            compact_chunk_threshold: 1,
            compact_bytes_threshold: 1,
            ..IndexOptions::default()
        },
    );

    // Pre-record one withdrawn fact and one purged fact on core/alice.
    let ts = TimestampUs::new(1_765_000_000_000_000).unwrap();
    let req = RequestId::new("t22-seed-blocks").unwrap();
    idx.commit_persisted(&WriteBatch {
        request_id: req,
        ops: vec![
            WriteOp::RecordFactWithdrawal(FactWithdrawalInput::for_claim(
                ns("core"),
                Some(PageSlug::new("alice").unwrap()),
                "alice prefers quiet workspaces",
                ts,
                SafeText::new("user_withdrew").unwrap(),
            )),
            WriteOp::RecordFactPurge(FactPurgeInput::for_claim(
                ns("core"),
                Some(PageSlug::new("bob").unwrap()),
                "bob internal escalation note",
                ts,
            )),
        ],
    })
    .unwrap();

    // 1. Re-importing withdrawn or purged active facts fails those files with structured reason (no claim leak).
    // 2. Importing a struck [withdrawn:...] row records FACT_WITHDRAWALS durably.
    // 3. Per-batch hook runs for every committed batch (bounded RAM).
    let carol_tag = gbrain_next_storage::legacy_withdrawn_prefix_16("carol legacy preference");
    fs::write(
        src_dir.join("alice.md"),
        "# Alice\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | alice prefers quiet workspaces | preference | high | public | normal | | | user_said | |\n<!-- gbrain:facts:end -->\n",
    )
    .unwrap();
    fs::write(
        src_dir.join("bob.md"),
        "# Bob\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | bob internal escalation note | note | high | public | normal | | | user_said | |\n<!-- gbrain:facts:end -->\n",
    )
    .unwrap();
    fs::write(
        src_dir.join("carol.md"),
        format!(
            "# Carol\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~[withdrawn:{carol_tag}]~~ | preference | high | public | normal | | | user_said | forgotten: user_requested |\n| 2 | carol uses rust daily | preference | high | public | normal | | | user_said | |\n<!-- gbrain:facts:end -->\n"
        ),
    )
    .unwrap();

    // Add 35 clean docs so ingest splits across >= 2 batches (max_docs = (64 - 3) / 2 = 30).
    for i in 0..35_u32 {
        fs::write(
            src_dir.join(format!("extra-{i:02}.md")),
            format!("# Extra {i}\n\nClean content doc {i}.\n"),
        )
        .unwrap();
    }

    let mut opts = IngestOptions::new(ns("core"), SafeText::new("t22-run").unwrap());
    opts.timestamp_us = Some(TimestampUs::new(1_765_000_000_100_000).unwrap());
    let mut batch_hooks = 0_u32;
    let rep =
        gbrain_next_index::ingest_markdown_dir_with_batch_hook(&idx, &src_dir, &opts, |np, nc| {
            batch_hooks += 1;
            let _ = idx.maybe_compact()?;
            Ok((np, nc))
        })
        .unwrap();
    assert_eq!(
        rep.failed_docs, 2,
        "withdrawn & purged docs must fail ingest"
    );
    assert_eq!(
        rep.extracted_docs, 36,
        "clean carol + 35 extra docs must succeed"
    );
    assert!(
        batch_hooks >= 2,
        "batch hook must fire once per committed batch (got {batch_hooks})"
    );
    assert!(
        rep.failed_files
            .iter()
            .any(|f| f.path == "alice.md" && f.reason == "fact_withdrawn")
    );
    assert!(
        rep.failed_files
            .iter()
            .any(|f| f.path == "bob.md" && f.reason == "fact_purged")
    );
    // Struck legacy tag from carol.md must now block re-entry of that claim via FACT_WITHDRAWALS.
    assert!(
        st.check_fact_blocked(
            &ns("core"),
            &PageSlug::new("carol").unwrap(),
            "carol legacy preference",
        )
        .unwrap()
        .is_some(),
        "import_dir must persist struck [withdrawn:<hex>] rows into FACT_WITHDRAWALS"
    );

    // 4. Same-file struck ~~[withdrawn:<v2[..16]>]~~ + active punctuated claim MUST fail ingest (Pass 2 #2.4).
    let src_punct = temp_dir("t22-punct");
    let punct_v2_16 = &gbrain_next_storage::fact_fingerprint_v2_hex("Alice lives in NYC.")[..16];
    fs::write(
        src_punct.join("punct.md"),
        format!(
            "# Punct\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~[withdrawn:{punct_v2_16}]~~ | fact | high | public | normal | | | user_said | forgotten: user_requested |\n| 2 | Alice lives in NYC. | fact | high | public | normal | | | user_said | |\n<!-- gbrain:facts:end -->\n"
        ),
    )
    .unwrap();
    let opts_p = IngestOptions::new(ns("core"), SafeText::new("t22-punct").unwrap());
    let rep_p = gbrain_next_index::ingest_markdown_dir(&idx, &src_punct, &opts_p).unwrap();
    assert_eq!(
        rep_p.failed_docs, 1,
        "punctuated v2[..16] same-file contradiction must fail ingest"
    );
    assert_eq!(rep_p.failed_files[0].reason, "fact_withdrawn");

    // 5. Concurrent upsert of a later-batch slug during on_batch must NOT abort ingest with Conflict (Pass 2 #2.2).
    let src_conc = temp_dir("t22-conc-slug");
    for i in 0..34_u32 {
        fs::write(
            src_conc.join(format!("a-{i:02}.md")),
            format!("# A {i}\n\nBody {i}.\n"),
        )
        .unwrap();
    }
    fs::write(
        src_conc.join("z-target.md"),
        "# Z Target From Import\n\nUpdated body.\n",
    )
    .unwrap();
    let mut injected = false;
    let rep_c = gbrain_next_index::ingest_markdown_dir_with_batch_hook(
        &idx,
        &src_conc,
        &IngestOptions::new(ns("core"), SafeText::new("t22-conc").unwrap()),
        |np, nc| {
            if !injected {
                injected = true;
                let op = make_page_op(
                    np,
                    "core",
                    "z-target",
                    "Z Target Concurrent",
                    "concurrently created before batch 1",
                    pub_policy("core"),
                    vec![],
                    None,
                );
                idx.commit_persisted(&WriteBatch {
                    request_id: RequestId::new("t22-conc-put").unwrap(),
                    ops: vec![op],
                })?;
                return Ok((np + 1, nc + 1));
            }
            Ok((np, nc))
        },
    )
    .unwrap();
    assert_eq!(
        rep_c.failed_docs, 0,
        "later-batch concurrent slug must update cleanly without Conflict"
    );
    assert_eq!(rep_c.extracted_docs, 35);

    // 6. LivePageMap::live_non_deleted accurately tracks insert -> soft-delete -> undelete -> purge (Pass 2 #2.10).
    let before_pages = idx.current_status().page_count;
    let live_pid = 88_001_u64;
    idx.commit_persisted(&WriteBatch {
        request_id: RequestId::new("t22-lp-ins").unwrap(),
        ops: vec![make_page_op(
            live_pid,
            "core",
            "lp-track",
            "LP Track",
            "live page counter check",
            pub_policy("core"),
            vec![],
            None,
        )],
    })
    .unwrap();
    assert_eq!(idx.current_status().page_count, before_pages + 1);
    idx.commit_persisted(&WriteBatch {
        request_id: RequestId::new("t22-lp-soft").unwrap(),
        ops: vec![WriteOp::SoftDeletePage {
            page_id: pid(live_pid),
            deleted_at_us: ts,
        }],
    })
    .unwrap();
    assert_eq!(idx.current_status().page_count, before_pages);
    idx.commit_persisted(&WriteBatch {
        request_id: RequestId::new("t22-lp-undel").unwrap(),
        ops: vec![make_page_op(
            live_pid,
            "core",
            "lp-track",
            "LP Track Restored",
            "live page counter restored",
            pub_policy("core"),
            vec![],
            None,
        )],
    })
    .unwrap();
    assert_eq!(idx.current_status().page_count, before_pages + 1);
    idx.commit_persisted(&WriteBatch {
        request_id: RequestId::new("t22-lp-purge").unwrap(),
        ops: vec![WriteOp::PurgePage {
            page_id: pid(live_pid),
        }],
    })
    .unwrap();
    assert_eq!(idx.current_status().page_count, before_pages);

    drop((idx, st));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&src_dir);
    let _ = fs::remove_dir_all(&src_punct);
    let _ = fs::remove_dir_all(&src_conc);
}

#[test]
fn t23_pass6_w34_legacy_forgotten_resume_and_deferred_reopen_modes() {
    use gbrain_next_index::ingest_markdown_dir_with_batch_hook;
    use gbrain_next_storage::PAGE_BODIES;
    use redb::ReadableTable;

    // 1. W34 interrupted multi-batch crash-resume & re-import with legacy forgotten: row MUST NOT Conflict and MUST store zero plaintext!
    let dir = temp_dir("p6-w34-legacy");
    let src_dir = temp_dir("p6-w34-legacy-src");
    let (st, idx) = open_pair(&dir, IndexOptions::default());
    for i in 0..35 {
        let body = if i == 0 {
            "# Doc 0

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~legacy w34 secret claim~~ | fact | high | public | notable | | | user_said | forgotten: user |
| 2 | doc0 active surviving fact | fact | high | public | notable | | | user_said | |
<!-- gbrain:facts:end -->
"
                .to_owned()
        } else {
            format!(
                "# Doc {i}

w34legacydoc{i} body content
"
            )
        };
        fs::write(src_dir.join(format!("d{i:03}.md")), body).unwrap();
    }
    let opts = IngestOptions::new(ns("w34"), txt("run-legacy-1"));
    let mut hook_calls = 0_u32;
    let first_err = ingest_markdown_dir_with_batch_hook(&idx, &src_dir, &opts, |np, nc| {
        hook_calls += 1;
        if hook_calls == 1 {
            // Batch 0 already committed; fail before batch 1 commits to exercise W34 crash-resume!
            Err(IndexError::invalid_argument(
                "hook",
                "simulated crash after batch 0",
            ))
        } else {
            Ok((np, nc))
        }
    });
    assert!(first_err.is_err(), "batch 1 must simulate crash");
    // Resume with the exact same run_id: batch 0 replays identically without StorageError::Conflict!
    let resumed = ingest_markdown_dir(&idx, &src_dir, &opts).expect("W34 resume must succeed");
    assert_eq!(resumed.extracted_docs, 35);
    assert_eq!(resumed.failed_docs, 0);
    // Re-import with a fresh run_id also succeeds idempotently!
    let reimport = ingest_markdown_dir(
        &idx,
        &src_dir,
        &IngestOptions::new(ns("w34"), txt("run-legacy-2")),
    )
    .expect("re-import with legacy forgotten row must succeed");
    assert_eq!(reimport.extracted_docs, 35);
    assert_eq!(reimport.failed_docs, 0);
    // Verify zero plaintext of "legacy w34 secret claim" exists in PAGE_BODIES or search.
    let ro = Builder::new()
        .set_concurrency_mode(ConcurrencyMode::SingleWriter)
        .open_read_only(dir.join("store.redb"))
        .unwrap();
    let rx = ro.begin_read().unwrap();
    let pb = rx.open_table(PAGE_BODIES).unwrap();
    for item in pb.iter().unwrap() {
        let (_, val) = item.unwrap();
        let (body, _, _) = gbrain_next_storage::decode_full_body(val.value()).unwrap();
        assert!(
            !body.contains("legacy w34 secret claim"),
            "redacted legacy forgotten plaintext leaked into PAGE_BODIES"
        );
    }
    drop((pb, rx, ro));
    drop((idx, st));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&src_dir);

    // 2. deferred_over_thresh reopen across OpportunisticInline (deadline=Some(0) & None) and Background modes.
    let defer_dir = temp_dir("p6-deferred-reopen");
    {
        let (st, idx) = open_pair(
            &defer_dir,
            IndexOptions {
                compaction_mode: CompactionMode::Defer,
                compact_chunk_threshold: 2,
                ..IndexOptions::default()
            },
        );
        for i in 1..=5_u64 {
            commit_ops(
                &idx,
                &format!("def-seed-{i}"),
                vec![make_page_op(
                    i,
                    "def",
                    &format!("p-{i}"),
                    &format!("P {i}"),
                    &format!("deferredreopentoken{i} content"),
                    pub_policy("def"),
                    vec![],
                    None,
                )],
            );
        }
        assert_eq!(idx.stats().base_epoch, 0);
        drop((idx, st));
    }
    // 2a. Reopen with OpportunisticInline + inline_compact_deadline_ms=Some(0) -> search still succeeds via hydrated deltas.
    {
        let (st, idx) = open_pair(
            &defer_dir,
            IndexOptions {
                compaction_mode: CompactionMode::OpportunisticInline,
                compact_chunk_threshold: 2,
                inline_compact_deadline_ms: Some(0),
                ..IndexOptions::default()
            },
        );
        let hits = idx
            .search(
                &SearchRequest::new("deferredreopentoken4", 5),
                &local_scope(),
            )
            .unwrap()
            .hits;
        assert_eq!(hits.len(), 1);
        drop((idx, st));
    }
    // 2b. Reopen with Background mode -> opens non-blocking and compacts asynchronously to base_epoch > 0.
    {
        let bg_dir = temp_dir("p6-deferred-bg");
        {
            let (st, idx) = open_pair(
                &bg_dir,
                IndexOptions {
                    compaction_mode: CompactionMode::Defer,
                    compact_chunk_threshold: 2,
                    ..IndexOptions::default()
                },
            );
            for i in 1..=5_u64 {
                commit_ops(
                    &idx,
                    &format!("bg-seed-{i}"),
                    vec![make_page_op(
                        i,
                        "def",
                        &format!("b-{i}"),
                        &format!("B {i}"),
                        &format!("bgreopentoken{i} content"),
                        pub_policy("def"),
                        vec![],
                        None,
                    )],
                );
            }
            drop((idx, st));
        }
        let (st, idx) = open_pair(
            &bg_dir,
            IndexOptions {
                compaction_mode: CompactionMode::Background,
                compact_chunk_threshold: 2,
                ..IndexOptions::default()
            },
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while idx.stats().base_epoch == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            idx.stats().base_epoch > 0,
            "Background reopen on over-threshold deferred store must compact asynchronously"
        );
        let hits = idx
            .search(&SearchRequest::new("bgreopentoken3", 5), &local_scope())
            .unwrap()
            .hits;
        assert_eq!(hits.len(), 1);
        drop((idx, st));
        let _ = fs::remove_dir_all(&bg_dir);
    }
    // 2c. Reopen with OpportunisticInline + deadline=None -> compacts synchronously on open to base_epoch > 0.
    {
        let (st, idx) = open_pair(
            &defer_dir,
            IndexOptions {
                compaction_mode: CompactionMode::OpportunisticInline,
                compact_chunk_threshold: 2,
                inline_compact_deadline_ms: None,
                ..IndexOptions::default()
            },
        );
        assert!(
            idx.stats().base_epoch > 0,
            "OpportunisticInline without deadline must compact synchronously on reopen"
        );
        let hits = idx
            .search(
                &SearchRequest::new("deferredreopentoken2", 5),
                &local_scope(),
            )
            .unwrap()
            .hits;
        assert_eq!(hits.len(), 1);
        drop((idx, st));
    }
    let _ = fs::remove_dir_all(&defer_dir);

    // 3. Direct unit coverage for redact_legacy_forgotten_rows and non-Markdown .rs/.txt preservation.
    {
        let sample = "Intro\r\n```md\r\n<!-- gbrain:facts:begin -->\r\n\
| 1 | ~~fenced example~~ | fact | high | public | notable |  |  |  | forgotten: ex |\r\n\
<!-- gbrain:facts:end -->\r\n```\r\n\
<!-- gbrain:facts:begin -->\r\n\
| 1 | ~~legacy crlf secret~~ | fact | high | public | notable |  |  |  | forgotten: user |\r\n\
| 2 | ~~kept superseded~~ | fact | high | public | notable |  |  |  | superseded by #3 |\r\n\
| 3 | ~~[withdrawn:0123456789abcdef]~~ | fact | high | public | notable |  |  |  | forgotten: old |\r\n\
<!-- gbrain:facts:end -->\r\n";
        let (out1, n1) = gbrain_next_index::redact_legacy_forgotten_rows(sample);
        assert_eq!(n1, 1);
        assert!(out1.contains("~~fenced example~~"));
        assert!(out1.contains("~~kept superseded~~"));
        assert!(!out1.contains("legacy crlf secret"));
        assert!(out1.contains("~~[withdrawn:0123456789abcdef]~~"));
        assert!(out1.contains("\r\n"));
        let (out2, n2) = gbrain_next_index::redact_legacy_forgotten_rows(&out1);
        assert_eq!(n2, 0);
        assert_eq!(out2, out1);

        let nm_dir = temp_dir("p7-non-md-store");
        let nm_src = temp_dir("p7-non-md-src");
        let literal_rs = "// <!-- gbrain:facts:begin -->\n\
// | 1 | ~~literal rust doc example~~ | fact | high | public | notable |  |  |  | forgotten: ex |\n\
// <!-- gbrain:facts:end -->\n\
pub const LITERAL_EXAMPLE: &str = \"| 1 | ~~literal code~~ | fact | high | public | notable |  |  |  | forgotten: ex |\";\n";
        let literal_txt = "<!-- gbrain:facts:begin -->\n\
| 1 | ~~literal txt doc~~ | fact | high | public | notable |  |  |  | forgotten: ex |\n\
<!-- gbrain:facts:end -->\n";
        fs::write(nm_src.join("sample.rs"), literal_rs).unwrap();
        fs::write(nm_src.join("readme.txt"), literal_txt).unwrap();
        let (st, idx) = open_pair(&nm_dir, IndexOptions::default());
        let rep = ingest_markdown_dir(
            &idx,
            &nm_src,
            &IngestOptions::new(ns("code"), txt("run-nm-1")),
        )
        .unwrap();
        assert_eq!(rep.extracted_docs, 2);
        let ro = Builder::new()
            .set_concurrency_mode(ConcurrencyMode::SingleWriter)
            .open_read_only(nm_dir.join("store.redb"))
            .unwrap();
        let rx = ro.begin_read().unwrap();
        let pb = rx.open_table(PAGE_BODIES).unwrap();
        let mut saw_rs = false;
        let mut saw_txt = false;
        for item in pb.iter().unwrap() {
            let (_, val) = item.unwrap();
            let (b, _, _) = gbrain_next_storage::decode_full_body(val.value()).unwrap();
            if b.contains("~~literal code~~") {
                saw_rs = true;
            }
            if b.contains("~~literal txt doc~~") {
                saw_txt = true;
            }
        }
        assert!(saw_rs);
        assert!(saw_txt);
        drop((pb, rx, ro, idx, st));
        let _ = fs::remove_dir_all(&nm_dir);
        let _ = fs::remove_dir_all(&nm_src);
    }

    // 4. Non-brand-new brain (cur_base.is_some()) with over-threshold deferred deltas wakes Background compactor
    //    and compacts synchronously on OpportunisticInline reopen.
    for reopen_mode in [
        CompactionMode::OpportunisticInline,
        CompactionMode::Background,
    ] {
        let base_dir = temp_dir(&format!("p12-base-defer-{reopen_mode:?}"));
        {
            let (st, idx) = open_pair(&base_dir, IndexOptions::default());
            commit_ops(
                &idx,
                "p12-seed-base",
                vec![make_page_op(
                    1,
                    "notes",
                    "seed-base",
                    "Seed Base",
                    "seed base body text",
                    pub_policy("notes"),
                    vec![],
                    None,
                )],
            );
            idx.compact().unwrap();
            assert!(idx.stats().base_epoch >= 1);
            drop((idx, st));
        }
        {
            let (st, idx) = open_pair(
                &base_dir,
                IndexOptions {
                    compaction_mode: CompactionMode::Defer,
                    compact_chunk_threshold: 2,
                    ..IndexOptions::default()
                },
            );
            for i in 2..=8_u64 {
                commit_ops(
                    &idx,
                    &format!("p12-def-{i}"),
                    vec![make_page_op(
                        i,
                        "notes",
                        &format!("def-{i}"),
                        &format!("Def {i}"),
                        &format!("deferred post base doc p12tok{i}"),
                        pub_policy("notes"),
                        vec![],
                        None,
                    )],
                );
            }
            assert!(idx.stats().epoch > idx.stats().base_epoch);
            drop((idx, st));
        }
        {
            let (st, idx) = open_pair(
                &base_dir,
                IndexOptions {
                    compaction_mode: reopen_mode,
                    compact_chunk_threshold: 2,
                    inline_compact_deadline_ms: None,
                    ..IndexOptions::default()
                },
            );
            if reopen_mode == CompactionMode::Background {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                while idx.stats().base_epoch < idx.stats().epoch
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
            assert_eq!(
                idx.stats().base_epoch,
                idx.stats().epoch,
                "mode={reopen_mode:?} must compact over-threshold deltas even when CURRENT base already exists"
            );
            let hits = idx
                .search(&SearchRequest::new("p12tok5", 5), &local_scope())
                .unwrap()
                .hits;
            assert_eq!(hits.len(), 1);
            drop((idx, st));
        }
        let _ = fs::remove_dir_all(&base_dir);
    }

    // 5. Corrupt REG_SLOTS on compacted base + over-threshold deferred deltas MUST trigger corrupt rebuild (never silently stay Ready with 0 hits).
    for (mode, recovery) in [
        (
            CompactionMode::Background,
            CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
        ),
        (
            CompactionMode::Manual,
            CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen,
        ),
    ] {
        let cdir = temp_dir(&format!("p13-corrupt-regslots-{mode:?}"));
        let seg_path = {
            let (st, idx) = open_pair(&cdir, IndexOptions::default());
            commit_ops(
                &idx,
                "p13-c-seed",
                vec![make_page_op(
                    1,
                    "notes",
                    "c-base",
                    "C Base",
                    "p13corruptbasetok",
                    pub_policy("notes"),
                    vec![],
                    None,
                )],
            );
            idx.compact().unwrap();
            let cur = fs::read_to_string(cdir.join("CURRENT")).unwrap();
            let manifest: serde_json::Value = serde_json::from_str(&cur).unwrap();
            let sf = manifest["segment_file"].as_str().unwrap().to_owned();
            drop((idx, st));
            cdir.join(sf)
        };
        // Append over-threshold deferred deltas BEFORE flipping REG_SLOTS byte 21 so Defer open succeeds cleanly.
        {
            let (st, idx) = open_pair(
                &cdir,
                IndexOptions {
                    compaction_mode: CompactionMode::Defer,
                    compact_chunk_threshold: 2,
                    ..IndexOptions::default()
                },
            );
            for i in 2..=5_u64 {
                commit_ops(
                    &idx,
                    &format!("p13-c-def-{i}"),
                    vec![make_page_op(
                        i,
                        "notes",
                        &format!("c-def-{i}"),
                        &format!("C Def {i}"),
                        &format!("p13corruptdeftok{i}"),
                        pub_policy("notes"),
                        vec![],
                        None,
                    )],
                );
            }
            drop((idx, st));
        }
        // Flip byte 21 inside REG_SLOTS (CRC mismatch while footer/header stay intact).
        let mut raw_seg = fs::read(&seg_path).unwrap();
        raw_seg[21] ^= 0xff;
        fs::write(&seg_path, raw_seg).unwrap();

        let (st, idx) = open_pair(
            &cdir,
            IndexOptions {
                compaction_mode: mode,
                compact_chunk_threshold: 2,
                corrupt_recovery: recovery,
                ..IndexOptions::default()
            },
        );
        if recovery == CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen {
            assert_eq!(idx.stats().rebuilds_completed, 1);
        } else {
            idx.wait_for_rebuild();
        }
        assert_eq!(
            idx.search(&SearchRequest::new("p13corruptbasetok", 5), &local_scope())
                .unwrap()
                .hits
                .len(),
            1
        );
        assert_eq!(
            idx.search(&SearchRequest::new("p13corruptdeftok4", 5), &local_scope())
                .unwrap()
                .hits
                .len(),
            1
        );
        drop((idx, st));
        let _ = fs::remove_dir_all(&cdir);
    }
}
