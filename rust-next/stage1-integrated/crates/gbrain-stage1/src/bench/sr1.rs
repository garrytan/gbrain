#![forbid(unsafe_code)]

use crate::bench::{
    cgroup_limits_string, hardware_fingerprint, latency_summary, os_sync_filesystems,
    read_block_dev_write_bytes, read_proc_write_bytes,
};
use crate::engine::{EngineOpenConfig, IntegratedEngine, PutPageInput, make_unit_fp16_vector};
use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta, SrVerdictRecord};
use gbrain_meta_graph::EMB_READY;
use gbrain_wal::WalConfig;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteArmMetrics {
    pub arm: String,
    pub writers: usize,
    pub writes: usize,
    pub logical_kib_per_put: f64,
    pub proc_kib_per_put: f64,
    pub block_dev_wal_only_kib_per_put: f64,
    pub block_dev_drained_total_kib_per_put: f64,
    pub throughput_wps: f64,
    pub avg_batch_size: f64,
    pub ack_p50_ms: f64,
    pub ack_p95_ms: f64,
    pub ack_p99_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sr1Report {
    pub block_device: String,
    pub idle_control_secs: u64,
    pub idle_block_dev_bytes: u64,
    pub w1_unprealloc_block_dev_kib_per_put: f64,
    pub w1_unprealloc_proc_kib_per_put: f64,
    pub w1_prealloc_block_dev_kib_per_put: f64,
    pub w1_jbd2_savings_ratio: f64,
    pub w1_positive_control_fired: bool,
    pub arms: Vec<WriteArmMetrics>,
    pub verdicts: Vec<SrVerdictRecord>,
}

fn make_9_links(slot: u32) -> Vec<PackedEdgeDelta> {
    (0..9_u32)
        .map(|k| PackedEdgeDelta {
            src_slot: slot,
            dst_slot: (slot.wrapping_mul(31).wrapping_add(k * 997 + 17)) % 100_000,
            kind: if k == 8 {
                LinkKind::Supersedes
            } else {
                LinkKind::WikiLink
            },
            op: EdgeDeltaOp::Add,
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn run_write_arm(
    dir: &Path,
    block_dev: &str,
    arm_name: &str,
    writers: usize,
    writes_per_writer: usize,
    include_vectors: bool,
    preallocate: bool,
    gc_wait_ms: u64,
    drain_checkpoint: bool,
) -> io::Result<WriteArmMetrics> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    let cfg = EngineOpenConfig {
        wal: WalConfig {
            segment_bytes: 32 * 1024 * 1024,
            gc_max_wait_ms: gc_wait_ms,
            gc_max_ops: 64,
            preallocate,
            ..Default::default()
        },
        ..Default::default()
    };
    let engine = IntegratedEngine::open_or_create(dir, cfg)
        .map_err(|e| io::Error::other(e.to_string()))?;

    // Drain initial preallocation & format.meta writes completely BEFORE measuring!
    os_sync_filesystems();
    std::thread::sleep(Duration::from_millis(200));

    let total_writes = writers * writes_per_writer;
    let (_, sample_vec_a) = make_unit_fp16_vector(101);
    let (_, sample_vec_b) = make_unit_fp16_vector(202);
    let (_, sample_vec_c) = make_unit_fp16_vector(303);

    let bdev_start = read_block_dev_write_bytes(block_dev)?;
    let proc_start = read_proc_write_bytes();
    let t0 = Instant::now();

    let (all_lats, total_batch_sum, logical_bytes): (Vec<f64>, u64, u64) = std::thread::scope(|sc| {
        let mut handles = Vec::with_capacity(writers);
        for w in 0..writers {
            let eng = Arc::clone(&engine);
            let va = sample_vec_a.clone();
            let vb = sample_vec_b.clone();
            let vc = sample_vec_c.clone();
            handles.push(sc.spawn(move || {
                let mut lats = Vec::with_capacity(writes_per_writer);
                let mut bsum = 0_u64;
                let mut lbytes = 0_u64;
                for i in 0..writes_per_writer {
                    let gid = (w * writes_per_writer + i) as u32;
                    let slot = 100_000 + gid;
                    let body = format!(
                        "Integrated Stage 1 write workload document {gid} with deterministic lexical tokens alpha{gid} beta{} gamma.",
                        gid % 97
                    );
                    let edges = make_9_links(slot);
                    // Average 2.365 vectors per page in P0-full mode (2 vecs for 63.5%, 3 vecs for 36.5%)
                    let mut chunks = Vec::new();
                    if include_vectors {
                        let n_vecs = if (gid % 200) < 127 { 2 } else { 3 };
                        chunks.push((0, 0, EMB_READY, body.clone(), Some(va.clone())));
                        chunks.push((0, 1, EMB_READY, format!("second section {gid}"), Some(vb.clone())));
                        if n_vecs == 3 {
                            chunks.push((0, 2, EMB_READY, format!("third section {gid}"), Some(vc.clone())));
                        }
                        lbytes += (body.len() + 64 + edges.len() * 10 + n_vecs * 2048) as u64;
                    } else {
                        chunks.push((0, 0, EMB_READY, body.clone(), None));
                        lbytes += (body.len() + 64 + edges.len() * 10) as u64;
                    }
                    let inp = PutPageInput {
                        dense_slot: Some(slot),
                        page_id: Some(u64::from(slot) + 1),
                        source_id: "default".into(),
                        slug: format!("sr1/doc-{gid}"),
                        title: format!("Doc {gid}"),
                        page_type: "type-000".into(),
                        body,
                        acl_ref: 0,
                        is_public_world: true,
                        member_owner_id: None,
                        chunks,
                        edge_deltas: edges,
                        request_id: Some(format!("sr1-{arm_name}-{gid}")),
                    };
                    let wt0 = Instant::now();
                    let (_, rec) = eng.put_page(inp).expect("put_page must succeed");
                    lats.push(wt0.elapsed().as_secs_f64() * 1000.0);
                    bsum += rec.batch_size as u64;
                }
                (lats, bsum, lbytes)
            }));
        }
        let mut lats = Vec::with_capacity(total_writes);
        let mut bsum = 0_u64;
        let mut lbytes = 0_u64;
        for h in handles {
            let (l, b, lb) = h.join().unwrap();
            lats.extend(l);
            bsum += b;
            lbytes += lb;
        }
        (lats, bsum, lbytes)
    });

    let elapsed = t0.elapsed().as_secs_f64();
    os_sync_filesystems();
    let bdev_wal_end = read_block_dev_write_bytes(block_dev)?;
    let proc_wal_end = read_proc_write_bytes();

    if drain_checkpoint {
        engine
            .compact_and_checkpoint(false)
            .map_err(|e| io::Error::other(e.to_string()))?;
        os_sync_filesystems();
    }
    let bdev_drained_end = read_block_dev_write_bytes(block_dev)?;

    let mut lats = all_lats;
    let (p50, p95, p99, _) = latency_summary(&mut lats);
    let wal_kib = (bdev_wal_end.saturating_sub(bdev_start)) as f64 / 1024.0 / (total_writes as f64);
    let drained_kib =
        (bdev_drained_end.saturating_sub(bdev_start)) as f64 / 1024.0 / (total_writes as f64);
    let proc_kib =
        (proc_wal_end.saturating_sub(proc_start)) as f64 / 1024.0 / (total_writes as f64);
    let logical_kib = (logical_bytes as f64) / 1024.0 / (total_writes as f64);

    Ok(WriteArmMetrics {
        arm: arm_name.to_string(),
        writers,
        writes: total_writes,
        logical_kib_per_put: logical_kib,
        proc_kib_per_put: proc_kib,
        block_dev_wal_only_kib_per_put: wal_kib,
        block_dev_drained_total_kib_per_put: drained_kib,
        throughput_wps: (total_writes as f64) / elapsed.max(1e-6),
        avg_batch_size: (total_batch_sum as f64) / (total_writes as f64),
        ack_p50_ms: p50,
        ack_p95_ms: p95,
        ack_p99_ms: p99,
    })
}

pub fn run_sr1(mount_dir: &Path, block_dev: &str, engine_sha: &str) -> io::Result<Sr1Report> {
    // 1. 3-second idle disk control on dedicated loopback ext4 (`idle == 0 B`!)
    os_sync_filesystems();
    std::thread::sleep(Duration::from_millis(300));
    let idle_start = read_block_dev_write_bytes(block_dev)?;
    std::thread::sleep(Duration::from_secs(3));
    let idle_end = read_block_dev_write_bytes(block_dev)?;
    let idle_bytes = idle_end.saturating_sub(idle_start);

    // 2. W1 Positive Control: Unpreallocated WAL (`preallocate = false`) vs Preallocated (`preallocate = true`)
    let w1_unpre = run_write_arm(
        &mount_dir.join("w1_unpre"),
        block_dev,
        "w1_unprealloc_1w",
        1,
        200,
        true,
        false,
        0,
        false,
    )?;

    // 3. S/R-1a (WAL + metadata + 9 packed links/page, 1w & 32w gc=2ms, drained!)
    let sr1a_1w = run_write_arm(
        &mount_dir.join("sr1a_1w"),
        block_dev,
        "sr1a_meta_9links_1w",
        1,
        300,
        false,
        true,
        0,
        true,
    )?;
    let sr1a_32w = run_write_arm(
        &mount_dir.join("sr1a_32w"),
        block_dev,
        "sr1a_meta_9links_32w_gc2ms",
        32,
        50,
        false,
        true,
        2,
        true,
    )?;

    // 4. S/R-1b (Full P0-full: page + chunks + 2.365 avg 1024d FP16 vectors + 9 links + BM25 + Roaring + CSR, 1w & 32w gc=2ms, drained!)
    let sr1b_1w = run_write_arm(
        &mount_dir.join("sr1b_1w"),
        block_dev,
        "sr1b_full_p0_1w",
        1,
        300,
        true,
        true,
        0,
        true,
    )?;
    let sr1b_32w = run_write_arm(
        &mount_dir.join("sr1b_32w"),
        block_dev,
        "sr1b_full_p0_32w_gc2ms",
        32,
        40,
        true,
        true,
        2,
        true,
    )?;

    let savings_ratio = w1_unpre.block_dev_wal_only_kib_per_put
        / sr1b_1w.block_dev_wal_only_kib_per_put.max(0.01);
    let w1_fired = w1_unpre.block_dev_wal_only_kib_per_put > sr1b_1w.block_dev_wal_only_kib_per_put * 1.5;

    let hw = hardware_fingerprint();
    let cg = cgroup_limits_string();
    let verdicts = vec![
        SrVerdictRecord {
            kill_switch: "S/R-1a".into(),
            candidate: "gbrain-stage1-integrated".into(),
            metric: "block_dev_jbd2_inclusive_1w_kib_per_write".into(),
            value: sr1a_1w.block_dev_drained_total_kib_per_put,
            threshold: 25.0,
            unit: "KiB/write".into(),
            pass: sr1a_1w.block_dev_drained_total_kib_per_put <= 25.0 && idle_bytes == 0 && w1_fired,
            engine_sha: engine_sha.to_string(),
            proof_of_execution: format!(
                "idle={idle_bytes}B; 300 1w puts (9 links+BM25+Roaring+CSR); WAL={:.2}, drained={:.2} KiB/w @ {:.0} W/s",
                sr1a_1w.block_dev_wal_only_kib_per_put,
                sr1a_1w.block_dev_drained_total_kib_per_put,
                sr1a_1w.throughput_wps
            ),
            hardware_fingerprint: hw.clone(),
            cgroup_limits: cg.clone(),
            seed: 284464,
            positive_control_fired: w1_fired,
        },
        SrVerdictRecord {
            kill_switch: "S/R-1a".into(),
            candidate: "gbrain-stage1-integrated".into(),
            metric: "block_dev_jbd2_inclusive_32w_gc2ms_kib_per_write".into(),
            value: sr1a_32w.block_dev_drained_total_kib_per_put,
            threshold: 25.0,
            unit: "KiB/write".into(),
            pass: sr1a_32w.block_dev_drained_total_kib_per_put <= 25.0 && idle_bytes == 0 && w1_fired,
            engine_sha: engine_sha.to_string(),
            proof_of_execution: format!(
                "1600 32w gc=2ms puts (avg_batch={:.1}); WAL={:.2}, drained={:.2} KiB/w @ {:.0} W/s",
                sr1a_32w.avg_batch_size,
                sr1a_32w.block_dev_wal_only_kib_per_put,
                sr1a_32w.block_dev_drained_total_kib_per_put,
                sr1a_32w.throughput_wps
            ),
            hardware_fingerprint: hw.clone(),
            cgroup_limits: cg.clone(),
            seed: 284464,
            positive_control_fired: w1_fired,
        },
        SrVerdictRecord {
            kill_switch: "S/R-1b".into(),
            candidate: "gbrain-stage1-integrated".into(),
            metric: "p0_full_1w_fdatasync_drained_kib_per_put".into(),
            value: sr1b_1w.block_dev_drained_total_kib_per_put,
            threshold: 64.0,
            unit: "KiB/write".into(),
            pass: sr1b_1w.block_dev_drained_total_kib_per_put <= 64.0 && idle_bytes == 0 && w1_fired,
            engine_sha: engine_sha.to_string(),
            proof_of_execution: format!(
                "300 1w P0-full puts (2.365x1024d FP16+9 links+BM25); WAL={:.2}, drained={:.2} KiB/put @ {:.0} W/s; W1 unprealloc={:.2} KiB/put ({:.2}x jbd2)",
                sr1b_1w.block_dev_wal_only_kib_per_put,
                sr1b_1w.block_dev_drained_total_kib_per_put,
                sr1b_1w.throughput_wps,
                w1_unpre.block_dev_wal_only_kib_per_put,
                savings_ratio
            ),
            hardware_fingerprint: hw.clone(),
            cgroup_limits: cg.clone(),
            seed: 284464,
            positive_control_fired: w1_fired,
        },
        SrVerdictRecord {
            kill_switch: "S/R-1b".into(),
            candidate: "gbrain-stage1-integrated".into(),
            metric: "p0_full_32w_gc2ms_drained_kib_per_put".into(),
            value: sr1b_32w.block_dev_drained_total_kib_per_put,
            threshold: 64.0,
            unit: "KiB/write".into(),
            pass: sr1b_32w.block_dev_drained_total_kib_per_put <= 64.0 && idle_bytes == 0 && w1_fired,
            engine_sha: engine_sha.to_string(),
            proof_of_execution: format!(
                "1280 32w gc=2ms P0-full puts (avg_batch={:.1}); WAL={:.2}, drained={:.2} KiB/put @ {:.0} W/s",
                sr1b_32w.avg_batch_size,
                sr1b_32w.block_dev_wal_only_kib_per_put,
                sr1b_32w.block_dev_drained_total_kib_per_put,
                sr1b_32w.throughput_wps
            ),
            hardware_fingerprint: hw,
            cgroup_limits: cg,
            seed: 284464,
            positive_control_fired: w1_fired,
        },
    ];

    // Clean up temporary mount test subdirs
    for sub in ["w1_unpre", "sr1a_1w", "sr1a_32w", "sr1b_1w", "sr1b_32w"] {
        let _ = std::fs::remove_dir_all(mount_dir.join(sub));
    }

    Ok(Sr1Report {
        block_device: block_dev.to_string(),
        idle_control_secs: 3,
        idle_block_dev_bytes: idle_bytes,
        w1_unprealloc_block_dev_kib_per_put: w1_unpre.block_dev_wal_only_kib_per_put,
        w1_unprealloc_proc_kib_per_put: w1_unpre.proc_kib_per_put,
        w1_prealloc_block_dev_kib_per_put: sr1b_1w.block_dev_wal_only_kib_per_put,
        w1_jbd2_savings_ratio: savings_ratio,
        w1_positive_control_fired: w1_fired,
        arms: vec![w1_unpre, sr1a_1w, sr1a_32w, sr1b_1w, sr1b_32w],
        verdicts,
    })
}
