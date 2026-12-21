#![forbid(unsafe_code)]

use crate::bench::corpus::{CohereDataset, FixtureMetadata, MEGA_HUB_SLOT, TYPE_RARE_160_ID};
use crate::bench::{
    cgroup_limits_string, hardware_fingerprint, latency_summary, read_process_pss_rss_mib,
};
use crate::engine::{EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode, make_unit_fp16_vector};
use crate::uds::{FairUdsServer, UdsClient, UdsRequest, UdsServerConfig};
use gbrain_contract::SrVerdictRecord;
use gbrain_meta_graph::{AclPolicyRule, EMB_READY};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RssSample {
    pub elapsed_secs: f64,
    pub pss_mib: f64,
    pub rss_mib: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sr4Report {
    pub duration_secs: u64,
    pub reader_agents: usize,
    pub writer_agents: usize,
    pub total_reads_completed: usize,
    pub total_writes_completed: usize,
    pub compactions_completed: u64,
    pub total_timeouts_408_or_io: usize,
    pub total_503_backpressure: usize,
    pub total_500_errors: usize,
    pub acl_leaks: usize,
    pub read_p50_ms: f64,
    pub read_p95_ms: f64,
    pub read_p99_ms: f64,
    pub read_max_ms: f64,
    pub write_p50_ms: f64,
    pub write_p95_ms: f64,
    pub write_p99_ms: f64,
    pub rss_samples: Vec<RssSample>,
    pub peak_pss_mib: f64,
    pub peak_rss_mib: f64,
    pub hog_vs_polite_polite_p99_ms: f64,
    pub overload_503_count: usize,
    pub overload_drain_secs: f64,
    pub w1_disable_fair_queue_read_p99_ms: f64,
    pub w1_disable_fair_queue_ratio: f64,
    pub w1_positive_control_fired: bool,
    pub verdicts: Vec<SrVerdictRecord>,
}

/// Runs the real full-stack `duration_secs` (default `300 s`) open-loop `100`-agent UDS soak
/// (`80` readers executing REAL disk-backed hybrid `1A+1B+2A` + rare-lexical + 20k-hub backlinks,
/// `20` writers executing REAL durable WAL puts & Policy-5 ACL updates, plus live background compaction)
/// + 1-hog vs 20-polite fairness + overload backpressure drain + W1 `--disable-fair-queue` control!
pub fn run_sr4(
    db_dir: &Path,
    data_dir: &Path,
    sock_dir: &Path,
    duration_secs: u64,
    engine_sha: &str,
) -> io::Result<Sr4Report> {
    std::fs::create_dir_all(sock_dir)?;
    let fx: FixtureMetadata =
        serde_json::from_slice(&std::fs::read(db_dir.join("fixture_meta.json"))?)
            .map_err(|e| io::Error::other(e.to_string()))?;
    let ds = CohereDataset::load(data_dir)?;

    // Preload 64 real Simple Wikipedia queries + real 1024-d Cohere query vectors for the 80 open-loop readers!
    let mut queries: Vec<(String, Vec<f32>)> = Vec::with_capacity(64);
    for q in fx.held_out_200q.iter().take(64) {
        let v = ds.read_f32_vec(q.query_vec_row)?;
        queries.push((q.query_text.clone(), v.to_vec()));
    }
    let rare_queries = Arc::new(fx.rare_queries_type160);
    let queries = Arc::new(queries);
    drop(ds); // free raw dataset memory so server PSS reflects only the integrated engine!

    let mut cfg = EngineOpenConfig::default();
    cfg.wal.gc_max_wait_ms = 2;
    cfg.wal.gc_max_ops = 64;
    let engine = IntegratedEngine::open_or_create(db_dir, cfg)
        .map_err(|e| io::Error::other(e.to_string()))?;

    // Seed a restricted page (slot 100_500, acl_ref=11) + rule allowing ONLY "owner" (never "unpriv-reader")!
    let mut owner_set = BTreeSet::new();
    owner_set.insert("owner".to_string());
    engine
        .update_policy(
            11,
            AclPolicyRule {
                acl_ref: 11,
                is_public_world: false,
                allowed_principals: owner_set,
            },
            Vec::new(),
        )
        .map_err(|e| io::Error::other(e.to_string()))?;
    let (_, priv_fp16) = make_unit_fp16_vector(88_888);
    engine
        .put_page(PutPageInput {
            dense_slot: Some(100_500),
            page_id: Some(100_501),
            source_id: "restricted".into(),
            slug: "sr4/restricted-canary".into(),
            title: "Restricted Canary".into(),
            page_type: "type-000".into(),
            body: "sr4restrictedcanary confidential document".into(),
            acl_ref: 11,
            is_public_world: false,
            member_owner_id: Some("owner".into()),
            chunks: vec![(
                900_500,
                0,
                EMB_READY,
                "sr4restrictedcanary confidential document".into(),
                Some(priv_fp16),
            )],
            edge_deltas: Vec::new(),
            request_id: Some("sr4-restricted-seed".into()),
        })
        .map_err(|e| io::Error::other(e.to_string()))?;

    let main_sock = sock_dir.join("gbrain-sr4.sock");
    let mut srv_cfg = UdsServerConfig::default_at(&main_sock);
    srv_cfg.read_workers = 8;
    srv_cfg.write_workers = 6;
    srv_cfg.background_compact_interval_ms = 4_000;
    let server = FairUdsServer::start(Arc::clone(&engine), srv_cfg)?;

    // --- 1. MAIN OPEN-LOOP 100-AGENT SOAK (`80` readers + `20` writers + live background compaction) ---
    let reader_agents = 80_usize;
    let writer_agents = 20_usize;
    let stop_at = Instant::now() + Duration::from_secs(duration_secs);
    let bench_start = Instant::now();

    let timeouts = Arc::new(AtomicUsize::new(0));
    let busy_count = Arc::new(AtomicUsize::new(0));
    let err_500 = Arc::new(AtomicUsize::new(0));
    let acl_leaks = Arc::new(AtomicUsize::new(0));
    let stop_rss = Arc::new(AtomicBool::new(false));

    let (mut read_lats, mut write_lats, rss_samples) = std::thread::scope(|sc| {
        let stop_r = Arc::clone(&stop_rss);
        let rss_handle = sc.spawn(move || {
            let mut samples = Vec::new();
            while !stop_r.load(Ordering::Acquire) {
                let (pss, rss) = read_process_pss_rss_mib();
                samples.push(RssSample {
                    elapsed_secs: bench_start.elapsed().as_secs_f64(),
                    pss_mib: pss,
                    rss_mib: rss,
                });
                let wake = Instant::now() + Duration::from_secs(15);
                while Instant::now() < wake && !stop_r.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
            let (pss, rss) = read_process_pss_rss_mib();
            samples.push(RssSample {
                elapsed_secs: bench_start.elapsed().as_secs_f64(),
                pss_mib: pss,
                rss_mib: rss,
            });
            samples
        });

        // 80 Persistent Open-Loop Reader Agents: 5 QPS/agent -> 400 real full-stack hybrid+graph QPS!
        let mut rhandles = Vec::with_capacity(reader_agents);
        for agent_id in 0..reader_agents {
            let sock = main_sock.clone();
            let qs = Arc::clone(&queries);
            let rqs = Arc::clone(&rare_queries);
            let to = Arc::clone(&timeouts);
            let bsy = Arc::clone(&busy_count);
            let e5 = Arc::clone(&err_500);
            let lk = Arc::clone(&acl_leaks);
            rhandles.push(sc.spawn(move || {
                let mut client =
                    UdsClient::connect_with_timeout(&sock, Duration::from_secs(5)).expect("connect reader");
                let mut lats = Vec::with_capacity((duration_secs as usize) * 6 + 16);
                let interval = Duration::from_millis(200); // 5 QPS * 80 = 400 real full-stack QPS (~120,000 queries in 300s!)
                let mut next_tick = Instant::now() + Duration::from_millis((agent_id as u64) * 2);
                let mut iter = 0_usize;
                let cid = format!("reader-{agent_id:02}");

                while Instant::now() < stop_at {
                    let now = Instant::now();
                    if now < next_tick {
                        std::thread::sleep(next_tick - now);
                    }
                    let sched = next_tick;
                    next_tick += interval;
                    let now2 = Instant::now();
                    if next_tick + Duration::from_secs(2) < now2 {
                        next_tick = now2 + interval;
                    }
                    if Instant::now() >= stop_at {
                        break;
                    }

                    let q = &qs[(agent_id + iter) % qs.len()];
                    let req = if agent_id == 0 && iter.is_multiple_of(4) {
                        // Live Policy-5 ACL probe from unprivileged caller!
                        UdsRequest {
                            id: format!("r-{agent_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "query".into(),
                            caller_id: Some("unpriv-reader".into()),
                            text: Some("sr4restrictedcanary".into()),
                            mode: Some(QueryMode::Lexical),
                            top_k: Some(10),
                            ..Default::default()
                        }
                    } else if iter.is_multiple_of(6) {
                        // Rare-filter Forward-Page Pushdown (`type_id=160`)
                        UdsRequest {
                            id: format!("r-{agent_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "query".into(),
                            text: Some(rqs[(agent_id + iter) % rqs.len()].clone()),
                            mode: Some(QueryMode::Lexical),
                            type_id: Some(u32::from(TYPE_RARE_160_ID)),
                            top_k: Some(10),
                            ..Default::default()
                        }
                    } else if iter % 6 == 1 {
                        // 20k Mega-Hub Backlinks lookup (`1A` Packed CSR)
                        UdsRequest {
                            id: format!("r-{agent_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "backlinks".into(),
                            dense_slot: Some(MEGA_HUB_SLOT),
                            ..Default::default()
                        }
                    } else {
                        // REAL FULL-STACK DISK-BACKED HYBRID + 1-HOP GRAPH (`1A + 1B + 2A`)!
                        UdsRequest {
                            id: format!("r-{agent_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "query".into(),
                            text: Some(q.0.clone()),
                            vector: Some(q.1.clone()),
                            mode: Some(QueryMode::Hybrid),
                            top_k: Some(10),
                            ..Default::default()
                        }
                    };

                    match client.call(&req) {
                        Ok(resp) => match resp.status {
                            200 => {
                                lats.push(sched.elapsed().as_secs_f64() * 1000.0);
                                if agent_id == 0 && iter.is_multiple_of(4)
                                    && let Some(hits) =
                                        resp.data.as_ref().and_then(|d| d.get("hits")).and_then(|h| h.as_array())
                                        && hits.iter().any(|h| {
                                            h.get("dense_slot").and_then(|s| s.as_u64()) == Some(100_500)
                                        }) {
                                            lk.fetch_add(1, Ordering::Relaxed);
                                        }
                            }
                            503 => {
                                bsy.fetch_add(1, Ordering::Relaxed);
                            }
                            408 => {
                                to.fetch_add(1, Ordering::Relaxed);
                            }
                            _ => {
                                e5.fetch_add(1, Ordering::Relaxed);
                            }
                        },
                        Err(_) => {
                            to.fetch_add(1, Ordering::Relaxed);
                            if let Ok(c) =
                                UdsClient::connect_with_timeout(&sock, Duration::from_secs(5))
                            {
                                client = c;
                            }
                        }
                    }
                    iter += 1;
                }
                lats
            }));
        }

        // 20 Persistent Open-Loop Writer Agents: 5 W/s each -> 100 real durable WAL writes/sec!
        let mut whandles = Vec::with_capacity(writer_agents);
        for w_id in 0..writer_agents {
            let sock = main_sock.clone();
            let to = Arc::clone(&timeouts);
            let bsy = Arc::clone(&busy_count);
            let e5 = Arc::clone(&err_500);
            whandles.push(sc.spawn(move || {
                let mut client =
                    UdsClient::connect_with_timeout(&sock, Duration::from_secs(5)).expect("connect writer");
                let mut lats = Vec::with_capacity((duration_secs as usize) * 6 + 16);
                let interval = Duration::from_millis(200);
                let mut next_tick = Instant::now() + Duration::from_millis((w_id as u64) * 5);
                let mut iter = 0_u32;
                let cid = format!("writer-{w_id:02}");
                let (sample_f32, _) = make_unit_fp16_vector(200_000 + w_id as u64);
                let sample_vec = sample_f32.to_vec();

                while Instant::now() < stop_at {
                    let now = Instant::now();
                    if now < next_tick {
                        std::thread::sleep(next_tick - now);
                    }
                    let sched = next_tick;
                    next_tick += interval;
                    let now2 = Instant::now();
                    if next_tick + Duration::from_secs(2) < now2 {
                        next_tick = now2 + interval;
                    }
                    if Instant::now() >= stop_at {
                        break;
                    }

                    let slot = 100_600 + ((w_id as u32) * 40) + (iter % 40);
                    let req = if iter % 12 == 11 {
                        // Live Policy-5 ACL policy update (keeps "owner" only on acl_ref=11!)
                        UdsRequest {
                            id: format!("w-{w_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "set_acl".into(),
                            acl_ref: Some(11),
                            is_public_world: Some(false),
                            allowed_principals: Some(vec!["owner".into()]),
                            affected_slots: Some(vec![100_500]),
                            ..Default::default()
                        }
                    } else {
                        UdsRequest {
                            id: format!("w-{w_id}-{iter}"),
                            client_id: cid.clone(),
                            op: "put".into(),
                            dense_slot: Some(slot),
                            slug: Some(format!("sr4/w{w_id}/doc-{}", iter % 40)),
                            title: Some(format!("SR4 Writer {w_id} Doc {iter}")),
                            page_type: Some("type-000".into()),
                            body: Some(format!(
                                "sr4writer{w_id} revision {iter} live durable write payload"
                            )),
                            acl_ref: Some(0),
                            is_public_world: Some(true),
                            vector: Some(sample_vec.clone()),
                            request_id: Some(format!("sr4-w{w_id}-{iter}")),
                            ..Default::default()
                        }
                    };

                    match client.call(&req) {
                        Ok(resp) => match resp.status {
                            200 => lats.push(sched.elapsed().as_secs_f64() * 1000.0),
                            503 => {
                                bsy.fetch_add(1, Ordering::Relaxed);
                            }
                            408 => {
                                to.fetch_add(1, Ordering::Relaxed);
                            }
                            _ => {
                                e5.fetch_add(1, Ordering::Relaxed);
                            }
                        },
                        Err(_) => {
                            to.fetch_add(1, Ordering::Relaxed);
                            if let Ok(c) =
                                UdsClient::connect_with_timeout(&sock, Duration::from_secs(5))
                            {
                                client = c;
                            }
                        }
                    }
                    iter = iter.wrapping_add(1);
                }
                lats
            }));
        }

        let mut all_r = Vec::new();
        for h in rhandles {
            all_r.extend(h.join().unwrap());
        }
        let mut all_w = Vec::new();
        for h in whandles {
            all_w.extend(h.join().unwrap());
        }
        stop_rss.store(true, Ordering::Release);
        let samples = rss_handle.join().unwrap();
        (all_r, all_w, samples)
    });

    let compactions_completed = server.metrics.compactions_triggered.load(Ordering::Relaxed);
    let (read_p50, read_p95, read_p99, read_max) = latency_summary(&mut read_lats);
    let (write_p50, write_p95, write_p99, _) = latency_summary(&mut write_lats);
    let total_reads = read_lats.len();
    let total_writes = write_lats.len();
    let total_timeouts = timeouts.load(Ordering::Relaxed);
    let total_busy = busy_count.load(Ordering::Relaxed);
    let total_500 = err_500.load(Ordering::Relaxed);
    let total_acl_leaks = acl_leaks.load(Ordering::Relaxed);

    // --- 2. 1-HOG vs 20-POLITE FAIRNESS CHECK (10 s) ---
    let hog_stop = Instant::now() + Duration::from_secs(10);
    let mut polite_lats = std::thread::scope(|sc| {
        let sock_h = main_sock.clone();
        let hog = sc.spawn(move || {
            let mut client =
                UdsClient::connect_with_timeout(&sock_h, Duration::from_secs(5)).expect("hog");
            let (sample_f32, _) = make_unit_fp16_vector(300_001);
            let sample_vec = sample_f32.to_vec();
            let mut k = 0_u32;
            while Instant::now() < hog_stop {
                let req = UdsRequest {
                    id: format!("hog-{k}"),
                    client_id: "greedy-hog".into(),
                    op: "put".into(),
                    dense_slot: Some(102_000 + (k % 100)),
                    slug: Some(format!("sr4/hog/{}", k % 100)),
                    title: Some(format!("Hog {k}")),
                    page_type: Some("type-000".into()),
                    body: Some(format!("hog payload {k}")),
                    acl_ref: Some(0),
                    is_public_world: Some(true),
                    vector: Some(sample_vec.clone()),
                    ..Default::default()
                };
                let _ = client.call(&req);
                k = k.wrapping_add(1);
            }
        });
        let mut phandles = Vec::new();
        for p in 0..20 {
            let sock = main_sock.clone();
            let qs = Arc::clone(&queries);
            phandles.push(sc.spawn(move || {
                let mut client =
                    UdsClient::connect_with_timeout(&sock, Duration::from_secs(5)).expect("polite");
                let mut lats = Vec::new();
                let mut i = 0_usize;
                while Instant::now() < hog_stop {
                    let q = &qs[(p + i) % qs.len()];
                    let t0 = Instant::now();
                    let _ = client.call(&UdsRequest {
                        id: format!("pol-{p}-{i}"),
                        client_id: format!("polite-{p}"),
                        op: "query".into(),
                        text: Some(q.0.clone()),
                        vector: Some(q.1.clone()),
                        mode: Some(QueryMode::Hybrid),
                        top_k: Some(10),
                        ..Default::default()
                    });
                    lats.push(t0.elapsed().as_secs_f64() * 1000.0);
                    std::thread::sleep(Duration::from_millis(60));
                    i += 1;
                }
                lats
            }));
        }
        hog.join().unwrap();
        let mut all = Vec::new();
        for h in phandles {
            all.extend(h.join().unwrap());
        }
        all
    });
    let (_, _, hog_polite_p99, _) = latency_summary(&mut polite_lats);
    server.stop();

    // --- 3. OVERLOAD BACKPRESSURE & DRAIN <= 10 s ---
    let ov_sock = sock_dir.join("gbrain-sr4-overload.sock");
    let mut ov_cfg = UdsServerConfig::default_at(&ov_sock);
    ov_cfg.read_workers = 1;
    ov_cfg.max_queue = 4;
    ov_cfg.max_queue_per_client = 2;
    ov_cfg.background_compact_interval_ms = 0;
    let ov_server = FairUdsServer::start(Arc::clone(&engine), ov_cfg)?;
    let ov_503 = Arc::new(AtomicUsize::new(0));
    std::thread::scope(|sc| {
        let mut hs = Vec::new();
        for i in 0..48 {
            let sock = ov_sock.clone();
            let qs = Arc::clone(&queries);
            let b = Arc::clone(&ov_503);
            hs.push(sc.spawn(move || {
                if let Ok(mut c) = UdsClient::connect_with_timeout(&sock, Duration::from_secs(5)) {
                    let q = &qs[i % qs.len()];
                    if let Ok(resp) = c.call(&UdsRequest {
                        id: format!("ov-{i}"),
                        client_id: "burst-client".into(),
                        op: "query".into(),
                        text: Some(q.0.clone()),
                        vector: Some(q.1.clone()),
                        mode: Some(QueryMode::Hybrid),
                        top_k: Some(10),
                        ..Default::default()
                    })
                        && resp.status == 503 {
                            b.fetch_add(1, Ordering::Relaxed);
                        }
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
    });
    let drain_t0 = Instant::now();
    let mut probe_c = UdsClient::connect_with_timeout(&ov_sock, Duration::from_secs(5))?;
    let probe_resp = probe_c.call(&UdsRequest {
        id: "drain-probe".into(),
        client_id: "probe".into(),
        op: "query".into(),
        text: Some(queries[0].0.clone()),
        vector: Some(queries[0].1.clone()),
        mode: Some(QueryMode::Hybrid),
        top_k: Some(10),
        ..Default::default()
    })?;
    assert_eq!(probe_resp.status, 200);
    let overload_drain_secs = drain_t0.elapsed().as_secs_f64();
    let overload_503_count = ov_503.load(Ordering::Relaxed);
    ov_server.stop();

    // --- 4. W1 POSITIVE CONTROL: `--disable-fair-queue` (Shared FIFO 2-worker lane + inline blocking compaction!) ---
    let w1_sock = sock_dir.join("gbrain-sr4-w1-nofair.sock");
    let mut w1_cfg = UdsServerConfig::default_at(&w1_sock);
    w1_cfg.disable_fair_queue = true;
    w1_cfg.background_compact_interval_ms = 1_500;
    let w1_server = FairUdsServer::start(Arc::clone(&engine), w1_cfg)?;
    let w1_stop = Instant::now() + Duration::from_secs(12);
    let mut w1_read_lats = std::thread::scope(|sc| {
        let mut handles = Vec::new();
        // 24 writers + 36 readers colliding in the single non-fair FIFO lane while inline compaction blocks!
        for w in 0..24 {
            let sock = w1_sock.clone();
            handles.push(sc.spawn(move || {
                let mut c = UdsClient::connect_with_timeout(&sock, Duration::from_secs(15)).expect("w1w");
                let (v, _) = make_unit_fp16_vector(400_000 + w as u64);
                let vv = v.to_vec();
                let mut iter = 0_u32;
                while Instant::now() < w1_stop {
                    let _ = c.call(&UdsRequest {
                        id: format!("w1w-{w}-{iter}"),
                        client_id: format!("w1-writer-{w}"),
                        op: "put".into(),
                        dense_slot: Some(103_000 + (w as u32) * 10 + (iter % 10)),
                        slug: Some(format!("sr4/w1/{w}/{}", iter % 10)),
                        title: Some(format!("W1 {w} {iter}")),
                        page_type: Some("type-000".into()),
                        body: Some(format!("w1 nonfair inline compaction payload {iter}")),
                        acl_ref: Some(0),
                        is_public_world: Some(true),
                        vector: Some(vv.clone()),
                        ..Default::default()
                    });
                    iter = iter.wrapping_add(1);
                }
                Vec::new()
            }));
        }
        for r in 0..36 {
            let sock = w1_sock.clone();
            let qs = Arc::clone(&queries);
            handles.push(sc.spawn(move || {
                let mut c = UdsClient::connect_with_timeout(&sock, Duration::from_secs(15)).expect("w1r");
                let mut lats = Vec::new();
                let mut i = 0_usize;
                while Instant::now() < w1_stop {
                    let q = &qs[(r + i) % qs.len()];
                    let t0 = Instant::now();
                    let _ = c.call(&UdsRequest {
                        id: format!("w1r-{r}-{i}"),
                        client_id: format!("w1-reader-{r}"),
                        op: "query".into(),
                        text: Some(q.0.clone()),
                        vector: Some(q.1.clone()),
                        mode: Some(QueryMode::Hybrid),
                        top_k: Some(10),
                        ..Default::default()
                    });
                    lats.push(t0.elapsed().as_secs_f64() * 1000.0);
                    std::thread::sleep(Duration::from_millis(50));
                    i += 1;
                }
                lats
            }));
        }
        let mut all = Vec::new();
        for h in handles {
            all.extend(h.join().unwrap());
        }
        all
    });
    w1_server.stop();
    let (_, _, w1_p99, _) = latency_summary(&mut w1_read_lats);
    let w1_ratio = w1_p99 / read_p99.max(0.1);
    let w1_fired = w1_p99 > read_p99 * 2.5 || w1_p99 > 150.0;

    let peak_pss_mib = rss_samples
        .iter()
        .map(|s| s.pss_mib)
        .fold(0.0_f64, f64::max);
    let peak_rss_mib = rss_samples
        .iter()
        .map(|s| s.rss_mib)
        .fold(0.0_f64, f64::max);

    let hw = hardware_fingerprint();
    let cg = cgroup_limits_string();
    let pass_main = read_p99 <= 150.0
        && total_timeouts == 0
        && total_500 == 0
        && total_acl_leaks == 0
        && hog_polite_p99 <= 150.0
        && overload_503_count > 0
        && overload_drain_secs <= 10.0
        && w1_fired;

    let verdicts = vec![SrVerdictRecord {
        kill_switch: "S/R-4".into(),
        candidate: "gbrain-stage1-integrated".into(),
        metric: "full_stack_100agent_300s_read_p99_ms".into(),
        value: read_p99,
        threshold: 150.0,
        unit: "ms".into(),
        pass: pass_main,
        engine_sha: engine_sha.to_string(),
        proof_of_execution: format!(
            "{duration_secs}s open-loop 80R+20W real full-stack UDS: {total_reads} reads (p50={read_p50:.2}/p95={read_p95:.2}/p99={read_p99:.2} ms), {total_writes} writes (p99={write_p99:.2} ms), compactions={compactions_completed}, timeouts={total_timeouts}, acl_leaks={total_acl_leaks}, hog_polite_p99={hog_polite_p99:.2} ms, overload_503={overload_503_count}/drain={overload_drain_secs:.3}s, peak_pss={peak_pss_mib:.1} MiB; W1 --disable-fair-queue p99={w1_p99:.2} ms ({w1_ratio:.2}x)"
        ),
        hardware_fingerprint: hw,
        cgroup_limits: cg,
        seed: 284464,
        positive_control_fired: w1_fired,
    }];

    Ok(Sr4Report {
        duration_secs,
        reader_agents,
        writer_agents,
        total_reads_completed: total_reads,
        total_writes_completed: total_writes,
        compactions_completed,
        total_timeouts_408_or_io: total_timeouts,
        total_503_backpressure: total_busy,
        total_500_errors: total_500,
        acl_leaks: total_acl_leaks,
        read_p50_ms: read_p50,
        read_p95_ms: read_p95,
        read_p99_ms: read_p99,
        read_max_ms: read_max,
        write_p50_ms: write_p50,
        write_p95_ms: write_p95,
        write_p99_ms: write_p99,
        rss_samples,
        peak_pss_mib,
        peak_rss_mib,
        hog_vs_polite_polite_p99_ms: hog_polite_p99,
        overload_503_count,
        overload_drain_secs,
        w1_disable_fair_queue_read_p99_ms: w1_p99,
        w1_disable_fair_queue_ratio: w1_ratio,
        w1_positive_control_fired: w1_fired,
        verdicts,
    })
}
