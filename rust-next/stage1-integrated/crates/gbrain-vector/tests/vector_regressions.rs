#![forbid(unsafe_code)]

use gbrain_contract::{ConsistentSnapshot, Lsn, WalTailMask};
use gbrain_meta_graph::EMB_READY;
use gbrain_vector::fp16::{DIM, FP16_VEC_BYTES, encode_f32_slice_to_fp16};
use gbrain_vector::ivfpq::{
    ENTRY_BYTES, IVFPQ_MAGIC_V2, IVFPQ_V2_HEADER_BYTES, IvfPqBuildConfig, PQ_D_SUB, PQ_KS, PQ_M,
    PartitionedIvfPqIndex,
};
use gbrain_vector::{Fp16DirEntry, VectorEngine, VectorSearchOptions};
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "gbrain-vector-{prefix}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn basis_vec(axis: usize) -> [f32; DIM] {
    let mut v = [0.0_f32; DIM];
    v[axis % DIM] = 1.0;
    v
}

fn empty_snap(lsn: u64) -> ConsistentSnapshot {
    ConsistentSnapshot {
        durable_lsn: Lsn(lsn),
        checkpoint_lsn: Lsn(0),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: WalTailMask::default(),
    }
}

fn build_two_slot_disk_engine(root: &std::path::Path) -> Arc<VectorEngine> {
    let v0 = basis_vec(0);
    let v1 = basis_vec(1);
    let mut fp16_bytes = Vec::with_capacity(2 * FP16_VEC_BYTES);
    fp16_bytes.extend_from_slice(&encode_f32_slice_to_fp16(&v0));
    fp16_bytes.extend_from_slice(&encode_f32_slice_to_fp16(&v1));
    let entries = vec![
        Fp16DirEntry {
            chunk_id: 101,
            dense_slot: 1,
            emb_state: EMB_READY,
            flags: 0,
            vector_space_id: 1,
        },
        Fp16DirEntry {
            chunk_id: 201,
            dense_slot: 2,
            emb_state: EMB_READY,
            flags: 0,
            vector_space_id: 1,
        },
    ];
    let cfg = IvfPqBuildConfig {
        num_clusters: 2,
        seed: 7,
        coarse_iters: 2,
        pq_iters: 2,
        max_train_samples: 8,
    };
    VectorEngine::build(root, &entries, &fp16_bytes, 4, Lsn(5), &cfg, 4, 4).expect("build engine")
}

#[test]
fn cleared_disk_slots_preserved_across_l0_upsert_and_removal() {
    let tmp = TempDir::new("cleared-disk-preserve");
    let eng = build_two_slot_disk_engine(&tmp.path);
    let snap = empty_snap(20);
    let opts = VectorSearchOptions {
        top_k: 5,
        ..Default::default()
    };

    // Baseline: disk chunk 101 on slot 1 is visible.
    let res0 = eng.search(&basis_vec(0), None, &snap, &opts).expect("search");
    assert_eq!(res0.hits.first().map(|h| h.chunk_id), Some(101));

    // Clear slot 1, upsert a fresh L0 vector for chunk 102, and persist.
    eng.clear_slot_vectors(1);
    let v2 = encode_f32_slice_to_fp16(&basis_vec(2));
    eng.upsert_l0_vector(102, 1, EMB_READY, 1, Lsn(10), Some(v2))
        .expect("upsert l0");
    eng.persist_l0().expect("persist l0");

    // Live search returns L0 chunk 102 and does not return old disk chunk 101.
    let res_v2 = eng.search(&basis_vec(2), None, &snap, &opts).expect("search");
    assert_eq!(res_v2.hits.first().map(|h| h.chunk_id), Some(102));
    let res_v0 = eng.search(&basis_vec(0), None, &snap, &opts).expect("search");
    assert!(
        !res_v0.hits.iter().any(|h| h.chunk_id == 101),
        "old disk chunk 101 must remain shadowed while slot 1 has L0 replacement"
    );

    // Embedded chunk inventory must include 102 and 201, NOT superseded disk chunk 101.
    let embedded = VectorEngine::load_embedded_chunk_ids(&tmp.path).expect("load embedded");
    assert!(embedded.contains(&102));
    assert!(embedded.contains(&201));
    assert!(
        !embedded.contains(&101),
        "superseded disk chunk 101 must not resurrect in load_embedded_chunk_ids"
    );

    // Removing the L0 vector must NOT resurrect old disk chunk 101, neither live nor across reopen.
    eng.upsert_l0_vector(102, 1, EMB_READY, 1, Lsn(11), None)
        .expect("remove l0");
    eng.persist_l0().expect("persist after remove");

    let res_live = eng.search(&basis_vec(0), None, &snap, &opts).expect("search");
    assert!(
        !res_live.hits.iter().any(|h| h.chunk_id == 101),
        "old disk chunk 101 must not resurrect after removing L0 replacement"
    );

    let reopened = VectorEngine::open_or_empty(&tmp.path, 4, 4).expect("reopen");
    let res_reopened = reopened
        .search(&basis_vec(0), None, &snap, &opts)
        .expect("search reopened");
    assert!(
        !res_reopened.hits.iter().any(|h| h.chunk_id == 101),
        "old disk chunk 101 must not resurrect after reopen"
    );
    let embedded_after = VectorEngine::load_embedded_chunk_ids(&tmp.path).expect("load embedded");
    assert!(embedded_after.contains(&201));
    assert!(!embedded_after.contains(&101));
    assert!(!embedded_after.contains(&102));
}

#[test]
fn direct_l0_upsert_shadows_disk_slot_even_after_later_l0_removal() {
    let tmp = TempDir::new("direct-l0-shadow");
    let eng = build_two_slot_disk_engine(&tmp.path);
    let snap = empty_snap(20);
    let opts = VectorSearchOptions {
        top_k: 5,
        ..Default::default()
    };

    // Upsert directly without prior clear_slot_vectors.
    let v3 = encode_f32_slice_to_fp16(&basis_vec(3));
    eng.upsert_l0_vector(103, 1, EMB_READY, 1, Lsn(12), Some(v3))
        .expect("direct upsert");
    eng.persist_l0().expect("persist");

    let embedded = VectorEngine::load_embedded_chunk_ids(&tmp.path).expect("load embedded");
    assert!(embedded.contains(&103));
    assert!(!embedded.contains(&101));

    // Later remove chunk 103 from L0 and verify old disk chunk 101 stays suppressed across reopen.
    eng.upsert_l0_vector(103, 1, EMB_READY, 1, Lsn(13), None)
        .expect("remove l0");
    eng.persist_l0().expect("persist");

    let reopened = VectorEngine::open_or_empty(&tmp.path, 4, 4).expect("reopen");
    let res = reopened
        .search(&basis_vec(0), None, &snap, &opts)
        .expect("search");
    assert!(!res.hits.iter().any(|h| h.chunk_id == 101));
}

fn write_synthetic_ivfpq2(
    path: &std::path::Path,
    l1_cluster_ids: &[u16],
    part0_toc: (u64, u32),
) {
    let num_clusters: usize = 2;
    let l1_k: usize = 1;
    let mut buf = vec![0_u8; IVFPQ_V2_HEADER_BYTES];

    let centroids_off = buf.len() as u64;
    buf.resize(buf.len() + num_clusters * FP16_VEC_BYTES, 0);

    let l1_off = buf.len() as u64;
    buf.resize(buf.len() + l1_k * DIM * 4, 0);
    buf.extend_from_slice(&0_u32.to_le_bytes());
    buf.extend_from_slice(&(l1_cluster_ids.len() as u32).to_le_bytes());
    for &cid in l1_cluster_ids {
        buf.extend_from_slice(&cid.to_le_bytes());
    }
    let l1_len = (buf.len() as u64 - l1_off) as u32;

    let codebooks_off = buf.len() as u64;
    buf.resize(buf.len() + PQ_M * PQ_KS * PQ_D_SUB * 4, 0);

    let part_toc_off = buf.len() as u64;
    // Reserve 2 * 16 bytes for part_toc, patched after part_data_off is known.
    buf.resize(buf.len() + num_clusters * 16, 0);

    let part_data_off = buf.len() as u64;
    buf.resize(buf.len() + ENTRY_BYTES, 0);

    let cluster_bm_off = buf.len() as u64;
    let mut bm_blob = Vec::new();
    let empty_bm = roaring::RoaringBitmap::new();
    for _ in 0..num_clusters {
        let mut ser = Vec::new();
        empty_bm.serialize_into(&mut ser).expect("serialize bm");
        bm_blob.extend_from_slice(&(ser.len() as u32).to_le_bytes());
        bm_blob.extend_from_slice(&ser);
    }
    let cluster_bm_len = bm_blob.len() as u32;
    buf.extend_from_slice(&bm_blob);

    // Patch part_toc entries: cluster 0 uses caller's (offset, count), cluster 1 empty at part_data_off.
    let (p0_off, p0_cnt) = if part0_toc == (0, 0) {
        (part_data_off, 1)
    } else {
        part0_toc
    };
    let toc_start = part_toc_off as usize;
    buf[toc_start..toc_start + 8].copy_from_slice(&p0_off.to_le_bytes());
    buf[toc_start + 8..toc_start + 12].copy_from_slice(&p0_cnt.to_le_bytes());
    buf[toc_start + 16..toc_start + 24].copy_from_slice(&part_data_off.to_le_bytes());
    buf[toc_start + 24..toc_start + 28].copy_from_slice(&0_u32.to_le_bytes());

    // Write GBIVFPQ2 header + CRC32C.
    let mut hdr = [0_u8; IVFPQ_V2_HEADER_BYTES];
    hdr[0..8].copy_from_slice(IVFPQ_MAGIC_V2);
    hdr[8..12].copy_from_slice(&(num_clusters as u32).to_le_bytes());
    hdr[12..16].copy_from_slice(&(PQ_M as u32).to_le_bytes());
    hdr[16..20].copy_from_slice(&(PQ_KS as u32).to_le_bytes());
    hdr[20..24].copy_from_slice(&1_u32.to_le_bytes());
    hdr[24..32].copy_from_slice(&centroids_off.to_le_bytes());
    hdr[32..40].copy_from_slice(&codebooks_off.to_le_bytes());
    hdr[40..48].copy_from_slice(&part_toc_off.to_le_bytes());
    hdr[48..56].copy_from_slice(&part_data_off.to_le_bytes());
    hdr[56..64].copy_from_slice(&cluster_bm_off.to_le_bytes());
    hdr[64..68].copy_from_slice(&cluster_bm_len.to_le_bytes());
    hdr[68..72].copy_from_slice(&(l1_k as u32).to_le_bytes());
    hdr[72..80].copy_from_slice(&l1_off.to_le_bytes());
    hdr[80..84].copy_from_slice(&l1_len.to_le_bytes());
    let crc = gbrain_contract::crc32c(&hdr[0..92]);
    hdr[92..96].copy_from_slice(&crc.to_le_bytes());
    buf[0..IVFPQ_V2_HEADER_BYTES].copy_from_slice(&hdr);

    std::fs::write(path, &buf).expect("write synthetic ivfpq2");
}

#[test]
fn ivfpq_v2_open_rejects_out_of_bounds_l1_cluster_id() {
    let tmp = TempDir::new("ivfpq-l1-bounds");
    let valid_path = tmp.path.join("valid.bin");
    write_synthetic_ivfpq2(&valid_path, &[0, 1], (0, 0));
    PartitionedIvfPqIndex::open(&valid_path, 4).expect("valid GBIVFPQ2 must open");

    let bad_path = tmp.path.join("bad_l1.bin");
    write_synthetic_ivfpq2(&bad_path, &[0, 2], (0, 0));
    let err = match PartitionedIvfPqIndex::open(&bad_path, 4) {
        Ok(_) => panic!("out-of-range l1_groups cluster id must fail closed"),
        Err(e) => e,
    };
    assert_eq!(err.kind(), ErrorKind::InvalidData);
    assert!(
        err.to_string().contains("l1_groups cluster id"),
        "unexpected error: {err}"
    );
}

#[test]
fn ivfpq_open_rejects_out_of_bounds_part_toc_span() {
    let tmp = TempDir::new("ivfpq-toc-bounds");

    // Span past EOF.
    let eof_path = tmp.path.join("bad_toc_eof.bin");
    write_synthetic_ivfpq2(&eof_path, &[0, 1], (1024, 1_000_000));
    let err = match PartitionedIvfPqIndex::open(&eof_path, 4) {
        Ok(_) => panic!("part_toc span exceeding file_len must fail closed"),
        Err(e) => e,
    };
    assert_eq!(err.kind(), ErrorKind::InvalidData);
    assert!(err.to_string().contains("part_toc"), "unexpected error: {err}");

    // Offset + byte_len arithmetic overflow.
    let ovf_path = tmp.path.join("bad_toc_ovf.bin");
    write_synthetic_ivfpq2(&ovf_path, &[0, 1], (u64::MAX - 8, 1));
    let err_ovf = match PartitionedIvfPqIndex::open(&ovf_path, 4) {
        Ok(_) => panic!("part_toc offset overflow must fail closed"),
        Err(e) => e,
    };
    assert_eq!(err_ovf.kind(), ErrorKind::InvalidData);
    assert!(
        err_ovf.to_string().contains("part_toc"),
        "unexpected error: {err_ovf}"
    );
}
