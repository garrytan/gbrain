//! Offline `$0.00` 5-axis `GBEV-316@a04a1d48f904` benchmark ledger (`gbrain-next bench ledger`).

use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use std::thread;
use std::time::Instant;

use gbrain_next::{Brain, Error, OpenOptions, PutPageRequest};
use gbrain_next_domain::{
    ChunkId, EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageId, PageSlug, RequestId, SafeText,
    SourceNamespace, TimestampUs,
};
use gbrain_next_index::{DEFAULT_TARGET_CHUNK_WORDS, SearchRequest, parse_document};
use gbrain_next_storage::{
    ChunkWriteInput, DurabilityMode, PageWriteInput, PolicyKey, STORE_FILE_NAME, WriteBatch,
    WriteOp,
};
use serde_json::{Value, json};

use crate::migrate::{directory_tree_digest, migrate_from_pglite};

const BASE_TS: i64 = 1_710_000_000 * 1_000_000;
const MIG_JSON: &str = r##"{"pages":[{"source":"work","slug":"acme-example","page_type":"company","title":"Acme","body":"# Acme\n\nLinks [[alice-example]].","effective_date_us":1700000001,"aliases":["Acme Corp"],"links":[{"to_slug":"alice-example","link_type":"employs"}]},{"source":"work","slug":"alice-example","page_type":"person","title":"Alice","body":"# Alice\n\nLead Rust engineer.","effective_date_us":1700000002,"aliases":["Alice E."],"policy":{"is_private":true,"readable_by":["member:alice-example"]}}]}"##;
const H4_BODY: &str = "# Long Doc\n\nOverview.\n\n## Section 1\n\nT1.\n\n## Section 2\n\nT2.\n\n## Section 3\n\nT3.\n\n## Section 4\n\nT4.\n\n## Section 5\n\nT5.\n\n## Section 6\n\nT6.\n\n## Section 7\n\nT7.\n\n## Section 8\n\nT8.\n\n## Section 9\n\nCritical token __TOK__ in section nine.\n\n## Section 10\n\nT10.\n\n## Section 11\n\nT11.\n\n## Section 12\n\nT12.\n";

fn with_tmp<T>(tag: &str, f: impl FnOnce(&Path) -> Result<T, Error>) -> Result<T, Error> {
    let dir = std::env::temp_dir().join(format!(
        "gb-{tag}-{}-{}",
        std::process::id(),
        gbrain_next_storage::now_utc_us()
    ));
    fs::create_dir_all(&dir)?;
    let r = f(&dir);
    let _ = fs::remove_dir_all(&dir);
    r
}
fn timed<T>(f: impl FnOnce() -> Result<T, Error>) -> Result<(T, f64), Error> {
    let t = Instant::now();
    Ok((f()?, t.elapsed().as_secs_f64() * 1000.0))
}
fn bench_n(n: usize, mut f: impl FnMut(usize) -> Result<(), Error>) -> Result<(f64, f64), Error> {
    let mut v = Vec::with_capacity(n);
    for i in 0..n {
        v.push(timed(|| f(i))?.1);
    }
    v.sort_by(f64::total_cmp);
    let at = |p: f64| r2(v[((p * (v.len() as f64 - 1.0)).round() as usize).min(v.len() - 1)]);
    Ok((at(0.50), at(0.95)))
}

/// Executes the full 5-axis `GBEV-316` offline ledger for tier `"1k"`, `"10k"`, or `"200k"`.
pub fn run_ledger(tier: &str) -> Result<Value, Error> {
    let total = match tier {
        "1k" => 1_000,
        "10k" => 10_000,
        "200k" => 200_000,
        o => {
            return Err(Error::invalid_argument(
                "tier",
                format!("expected 1k|10k|200k, got '{o}'"),
            ));
        }
    };
    let (a1, a2) = (run_axis1()?, run_axis2()?);
    let (a3, a4, a5) = run_axes_3_4_5(total, tier)?;
    let f64v = |v: &Value, k: &str, d: f64| v[k].as_f64().unwrap_or(d);
    let bv = |v: &Value, k: &str| v[k].as_bool() == Some(true);
    let ok = f64v(&a1, "cold_first_use_p95_ms", 9e9) <= 500.0
        && bv(&a1, "pglite_migration_parity_100")
        && bv(&a1, "pglite_source_untouched")
        && bv(&a1, "binary_under_25mb_hard_cap")
        && bv(&a2, "all_controls_passed")
        && f64v(&a3, "hit_at_1", 0.0) >= 0.95
        && f64v(&a3, "recall_at_10", 0.0) >= 0.98
        && f64v(&a3, "h4_long_doc_section_precision", 0.0) >= 0.98
        && a4["disk_total_bytes"].as_u64().unwrap_or(0) > 0
        && f64v(&a5, "warm_bm25_search_p95_ms", 9e9) < 250.0;
    let plat = format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS);
    Ok(json!({
        "spec_id": "GBEV-316", "plan_sha256_prefix": "a04a1d48f904",
        "schema_fingerprint_fnv1a": EXPECTED_SCHEMA_FINGERPRINT_FNV1A, "tier": tier,
        "platform": plat, "macos_status": format!("not_measured ({plat})"), "paid_api_spend_usd": 0.0,
        "axis1_install_migration": a1, "axis2_acid_invariants": a2, "axis3_retrieval_quality": a3,
        "axis4_resources": a4, "axis5_latency_ms": a5, "all_gates_passed": ok,
    }))
}

fn run_axis1() -> Result<Value, Error> {
    let bin = std::env::current_exe()
        .ok()
        .and_then(|p| fs::metadata(p).ok())
        .map_or(0, |m| m.len());
    let src = SourceNamespace::new("notes")?;
    with_tmp("a1", |root| {
        let (p50, p95) = bench_n(5, |t| {
            let l = Brain::open(root.join(format!("c{t}")), OpenOptions::default())?.local();
            for i in 0..10 {
                let sl = PageSlug::new(format!("cold-{i}"))?;
                let body = format!("# Cold {i}\n\nKeyless canary alpha{i}.");
                l.put_page(PutPageRequest::new(
                    src.clone(),
                    sl,
                    format!("Cold {i}"),
                    body,
                ))?;
            }
            if l.search(&SearchRequest::new("canary alpha7", 5))?
                .hits
                .is_empty()
            {
                return Err(Error::io("bench_axis1", "cold empty"));
            }
            Ok(())
        })?;
        let (msrc, mdst) = (root.join("ms"), root.join("md"));
        fs::create_dir_all(&msrc)?;
        fs::write(msrc.join("export.json"), MIG_JSON)?;
        let before = directory_tree_digest(&msrc)?;
        let rep = migrate_from_pglite(&msrc, &mdst, false, DurabilityMode::FullSync)?;
        let untouched = before == directory_tree_digest(&msrc)?
            && rep["source_digest_before"] == rep["source_digest_after"];
        Ok(json!({
            "binary_bytes": bin, "binary_mib": r2(bin as f64 / 1_048_576.0),
            "binary_under_8mib_target": bin <= 8 * 1024 * 1024, "binary_under_25mb_hard_cap": bin <= 25 * 1024 * 1024,
            "cold_first_use_p50_ms": p50, "cold_first_use_p95_ms": p95,
            "pglite_migration_parity_100": rep["parity_100_percent"],
            "pglite_source_untouched": untouched,
            "pglite_acl_policies_preserved": rep["acl_policies_preserved"],
        }))
    })
}

fn run_axis2() -> Result<Value, Error> {
    with_tmp("a2", |d| {
        let b = Brain::open(d, OpenOptions::default())?;
        let (l, src, ts) = (
            b.local(),
            SourceNamespace::new("work")?,
            TimestampUs::new(BASE_TS)?,
        );
        let mk =
            |sl, body| PutPageRequest::new(src.clone(), PageSlug::new(sl).expect("s"), sl, body);
        let mut p1 = mk("a-public", "# A\n\nQuarterly metrics omega.");
        (p1.updated_at_us, p1.aliases, p1.request_id) = (
            Some(ts),
            vec!["Caf\u{00e9} Shared".into()],
            Some(RequestId::new("a2-idem-1")?),
        );
        let (r1, r1b) = (l.put_page(p1.clone())?, l.put_page(p1)?);
        let acid = !r1.idempotent_replay && r1b.idempotent_replay && r1.epoch == r1b.epoch;
        let mut p2 = mk("b-public", "# B\n\nTie.");
        (p2.updated_at_us, p2.aliases) = (Some(ts), vec!["Cafe\u{0301} Shared".into()]);
        l.put_page(p2)?;
        let mut pr = mk("c-private", "# C\n\nSalary xylophone.");
        let mut pol = PolicyKey::public_world(src.clone());
        pol.is_private = true;
        (pr.updated_at_us, pr.policy_key) =
            (Some(TimestampUs::new(BASE_TS - 1_000_000_000)?), Some(pol));
        l.put_page(pr)?;
        let anon = b.remote_anonymous();
        let w1p = !anon
            .search(&SearchRequest::new("quarterly metrics omega", 5))?
            .hits
            .is_empty();
        let w1n = anon
            .search(&SearchRequest::new("salary xylophone", 5))?
            .hits
            .is_empty()
            && anon.get_page(&src, &PageSlug::new("c-private")?).is_err();
        let tl = l.timeline(Some(&src), None, 10)?;
        let w32 =
            tl.len() >= 2 && tl[0].slug.as_str() == "a-public" && tl[1].slug.as_str() == "b-public";
        let ar = l.resolve_alias("CAFE\u{0301} shared")?;
        let w186 = ar.collision && ar.matches.len() == 2;
        let mut m101 = String::from("# Mentions\n\n");
        for i in 0..101 {
            let _ = writeln!(m101, "- [[entity-{i:03}]]");
        }
        let w34 = l.put_page(mk("mentions-101", &m101))?.link_count == 101;
        let (ro, cl) = (Brain::open(d, OpenOptions::read_only())?, b.clone());
        let t = thread::spawn(move || {
            !cl.remote_anonymous()
                .search(&SearchRequest::new("quarterly", 5))
                .unwrap()
                .hits
                .is_empty()
        });
        let conc = t.join().unwrap_or(false)
            && !ro
                .local()
                .search(&SearchRequest::new("quarterly", 5))?
                .hits
                .is_empty();
        let w0 = b.verify_integrity().is_ok();
        let all = acid && w1p && w1n && w32 && w186 && w34 && conc && w0;
        Ok(json!({
            "acid_idempotency_ok": acid, "concurrent_rw_ro_ok": conc, "w1_positive_control_ok": w1p,
            "w1_negative_control_ok": w1n, "w32_timestamp_tie_ok": w32, "w186_unicode_alias_collision_ok": w186,
            "w34_101_mention_coverage_ok": w34, "w0_integrity_ok": w0, "all_controls_passed": all,
        }))
    })
}

fn seed_corpus(
    dir: &Path,
    src: &SourceNamespace,
    total: usize,
) -> Result<Vec<(String, String, Option<u16>)>, Error> {
    let pol = PolicyKey::public_world(src.clone());
    let cfg = OpenOptions::default()
        .with_durability(DurabilityMode::Barrier)
        .with_auto_compact(0, 0);
    let brain = Brain::open(dir, cfg)?;
    let (local, mut ops, mut bi, mut cid, mut probes) = (
        brain.local(),
        Vec::with_capacity(64),
        0_u64,
        1_u64,
        Vec::new(),
    );
    for idx in 0..total {
        let (sl, body) = if idx < 25 {
            let (sl, tok) = (
                format!("long-doc-{idx:04}"),
                format!("h4needle{idx:04}zeta"),
            );
            probes.push((sl.clone(), tok.clone(), Some(9_u16)));
            (sl, H4_BODY.replace("__TOK__", &tok))
        } else if idx < 50 {
            let (sl, tok) = (
                format!("doc-{idx:06}"),
                format!("entityneedle{idx:04}omega"),
            );
            probes.push((sl.clone(), tok.clone(), None));
            (
                sl,
                format!("# Entity {idx}\n\nIdentifier {tok} links to [[long-doc-0000]]."),
            )
        } else {
            (
                format!("doc-{idx:06}"),
                format!("# Routine {idx}\n\nNote {idx} cycle {}.", idx % 37),
            )
        };
        let ts = TimestampUs::new(BASE_TS + 10_000_000_000 + i64::try_from(idx).unwrap_or(0))?;
        let p = parse_document(
            &format!("{sl}.md"),
            &body,
            src,
            &pol,
            DEFAULT_TARGET_CHUNK_WORDS,
            ts,
        )?;
        let chunks = p
            .chunks
            .into_iter()
            .map(|(section_id, byte_start, byte_end, doc_len)| {
                let chk = ChunkWriteInput {
                    chunk_id: ChunkId::new(cid)?,
                    section_id,
                    byte_start,
                    byte_end,
                    doc_len,
                };
                cid += 1;
                Ok(chk)
            })
            .collect::<Result<Vec<_>, Error>>()?;
        ops.push(WriteOp::UpsertPage(Box::new(PageWriteInput {
            page_id: PageId::new((idx + 1) as u64)?,
            source_id: src.clone(),
            slug: p.slug,
            title: SafeText::new(format!("Document {idx}"))?,
            member_owner_id: None,
            page_type: SafeText::new("note")?,
            policy: pol.clone(),
            effective_date_us: ts,
            body,
            sections: p.sections,
            chunks,
            links: p.links,
            aliases: Vec::new(),
        })));
        if ops.len() == 64 || idx + 1 == total {
            bi += 1;
            let req = WriteBatch {
                request_id: RequestId::new(format!("s-{bi}"))?,
                ops: std::mem::take(&mut ops),
            };
            local.commit_batch(&req)?;
            if total > 2048 && bi.is_multiple_of(32) {
                let _ = brain.compact()?;
            }
        }
    }
    let _ = brain.compact()?;
    Ok(probes)
}

fn run_axes_3_4_5(total: usize, label: &str) -> Result<(Value, Value, Value), Error> {
    with_tmp(&format!("t-{label}"), |d| {
        let src = SourceNamespace::new("corpus")?;
        let (probes, seed_ms) = timed(|| seed_corpus(d, &src, total))?;
        let (b, cold_open) = timed(|| Brain::open(d, OpenOptions::default()))?;
        let l = b.local();
        let (mut h1, mut r10, mut nq, mut h4_ok, mut nh4) =
            (0usize, 0usize, 0usize, 0usize, 0usize);
        for (es, tok, sec) in &probes {
            let res = l.search(&SearchRequest::new(tok, 10))?;
            if let Some(s) = sec {
                nh4 += 1;
                h4_ok += usize::from(
                    res.hits
                        .first()
                        .is_some_and(|h| h.slug.as_str() == es && h.section_id == Some(*s)),
                );
            } else {
                nq += 1;
                h1 += usize::from(res.hits.first().is_some_and(|h| h.slug.as_str() == es));
                r10 += usize::from(res.hits.iter().any(|h| h.slug.as_str() == es));
            }
        }
        let tsl = PageSlug::new("long-doc-0000")?;
        let (_, cold_get) = timed(|| l.get_page(&src, &tsl))?;
        let (_, cold_srch) = timed(|| l.search(&SearchRequest::new("h4needle0000zeta", 10)))?;
        let get_ms = bench_n(20, |_| l.get_page(&src, &tsl).map(|_| ()))?;
        let slice_ms = bench_n(20, |_| {
            l.get_page_slice(&src, "long-doc-0000", None, Some(9))
                .map(|_| ())
        })?;
        let search_ms = bench_n(20, |i| {
            l.search(&SearchRequest::new(
                format!("h4needle{:04}zeta", i % nh4.max(1)),
                10,
            ))
            .map(|_| ())
        })?;
        let backlink_ms = bench_n(20, |_| l.backlinks_to(&src, &tsl).map(|_| ()))?;
        let (db0, mut raw_d) = (dir_size(d), 0_u64);
        let put_ms = bench_n(10, |i| {
            let body = format!("# Inc {i}\n\nFresh payload {i} for write amplification.");
            raw_d += body.len() as u64;
            let sl = PageSlug::new(format!("inc-{i}"))?;
            l.put_page(PutPageRequest::new(
                src.clone(),
                sl,
                format!("Inc {i}"),
                body,
            ))
            .map(|_| ())
        })?;
        let (db1, sb, pss) = (
            dir_size(d),
            fs::metadata(d.join(STORE_FILE_NAME)).map_or(0, |m| m.len()),
            read_linux_pss_kb(),
        );
        Ok((
            json!({ "corpus_pages": total, "seed_seconds": r2(seed_ms / 1000.0), "queries_evaluated": nq, "h4_queries_evaluated": nh4, "hit_at_1": r4(h1 as f64 / nq.max(1) as f64), "recall_at_10": r4(r10 as f64 / nq.max(1) as f64), "h4_long_doc_section_precision": r4(h4_ok as f64 / nh4.max(1) as f64), "dense_hybrid_m2b": "not_in_m2a3" }),
            json!({ "linux_pss_kb": pss, "linux_pss_mib": pss.map(|k| r2(k as f64 / 1024.0)), "macos_pss": format!("not_measured ({}-{})", std::env::consts::ARCH, std::env::consts::OS), "store_redb_bytes": sb, "index_bytes": db1.saturating_sub(sb), "disk_total_bytes": db1, "bytes_per_page": db1 / (total as u64).max(1), "incremental_raw_bytes": raw_d, "incremental_disk_delta_bytes": db1.saturating_sub(db0), "incremental_write_amplification": r2(db1.saturating_sub(db0) as f64 / raw_d.max(1) as f64) }),
            json!({ "cold_open_ms": r2(cold_open), "cold_point_get_ms": r2(cold_get), "cold_bm25_search_ms": r2(cold_srch), "warm_point_get_p50_ms": get_ms.0, "warm_point_get_p95_ms": get_ms.1, "warm_section_slice_p50_ms": slice_ms.0, "warm_section_slice_p95_ms": slice_ms.1, "warm_bm25_search_p50_ms": search_ms.0, "warm_bm25_search_p95_ms": search_ms.1, "warm_backlinks_p50_ms": backlink_ms.0, "warm_backlinks_p95_ms": backlink_ms.1, "warm_put_fullsync_p50_ms": put_ms.0, "warm_put_fullsync_p95_ms": put_ms.1 }),
        ))
    })
}

fn dir_size(root: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(root) else { return 0 };
    rd.flatten()
        .filter_map(|e| {
            e.metadata().ok().map(|m| {
                if m.is_dir() {
                    dir_size(&e.path())
                } else {
                    m.len()
                }
            })
        })
        .sum()
}
fn read_linux_pss_kb() -> Option<u64> {
    fs::read_to_string("/proc/self/smaps_rollup")
        .ok()?
        .lines()
        .find_map(|l| {
            l.strip_prefix("Pss:")?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
}
fn r2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
fn r4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}
