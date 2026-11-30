//! Single-writer page saves on a real disk never stall on the keyword fold (`keyword/pending.rs`).
//!
//! Ignored in a normal run: it needs a real disk and a few minutes. Run it with
//! `cargo test --release -p gbrain-store --test fold_stall -- --ignored --nocapture`.
//! `FOLD_STALL_DIR` names the directory to build the brain in (default: cargo's target tmp dir).
//!
//! It builds a brain of 10,000 import-shaped pages (a page and three chunks each), then times 200
//! saves of new pages of the same shape, each a page put and a chunk upsert (two durable commits),
//! one client, single writer, and asserts the 99th percentile save stays under 110 ms (the agreed
//! bound for the slice-paced walk, which lands at about 100 ms here). Before the
//! pre-fold, the save that brought the pending count to the fold threshold rewrote the postings
//! of every pending document in one commit, whose disk sync took over a second on a disk
//! that limits random writes.

mod common;

use std::time::Instant;

use common::TempDir;
use gbrain_store::chunks::{ChunkInput, UpsertChunksOptions};
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::{OpenOptions, Store};
use serde_json::json;

const PAGES: u64 = 10_000;
const SAVES: u64 = 200;
const P99_LIMIT_MS: f64 = 110.0;

/// `n` words from a vocabulary of 20,000, picked by `seed`.
fn words(seed: u64, n: usize) -> String {
    let mut x = seed
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
    let mut out = String::new();
    for _ in 0..n {
        x = x
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let mut v = (x >> 33) % 20_000;
        out.push('q');
        for _ in 0..4 {
            out.push(char::from(b'a' + (v % 26) as u8));
            v /= 26;
        }
        out.push(' ');
    }
    out
}

fn page_input(i: u64) -> PageInput {
    serde_json::from_value(json!({
        "type": "note",
        "title": format!("Page {i} {}", words(i ^ 0x5eed, 3)),
        "compiled_truth": words(i, 200),
        "frontmatter": { "tags": ["bench"] },
    }))
    .unwrap()
}

fn chunk_inputs(i: u64) -> Vec<ChunkInput> {
    (0..3u32)
        .map(|c| ChunkInput {
            chunk_index: c,
            chunk_text: words(i * 7 + u64::from(c) + 1, 80),
            modality: Some("text".to_owned()),
            ..ChunkInput::default()
        })
        .collect()
}

fn save(store: &Store, slug: &str, i: u64) {
    store
        .put_page(slug, &page_input(i), &PutPageOptions::default())
        .unwrap();
    store
        .upsert_chunks(slug, &chunk_inputs(i), &UpsertChunksOptions::default())
        .unwrap();
}

/// A directory of this run's own under `base`, made new (with `base` when it does not exist yet):
/// a run never opens or deletes another's brain.
fn own_dir(base: &std::path::Path) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::fs::create_dir_all(base).unwrap();
    let dir = base.join(format!("fold-stall-{}-{nanos}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    dir
}

/// The `q` percentile of `sorted` (ascending) by nearest rank: the sample at rank `ceil(q * N)`,
/// index `ceil(q * N) - 1`, kept inside `[0, N - 1]`.
fn nearest_rank(sorted: &[f64], q: f64) -> f64 {
    let rank = (q * sorted.len() as f64).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

#[test]
fn the_99th_percentile_of_200_saves_is_the_198th_by_nearest_rank() {
    let mut ms = vec![100.0; 198];
    ms.extend([120.0, 120.0]);
    assert_eq!(nearest_rank(&ms, 0.99), 100.0);
    assert_eq!(nearest_rank(&ms, 0.5), 100.0);
    assert_eq!(nearest_rank(&[1.0, 2.0, 3.0], 0.5), 2.0);
    assert_eq!(nearest_rank(&[7.0], 0.99), 7.0);
}

#[test]
fn a_run_directory_is_made_under_a_parent_that_does_not_exist_yet() {
    let tmp = TempDir::new("fold-stall-parent");
    let base = tmp.path().join("not").join("yet");
    let dir = own_dir(&base);
    assert!(
        dir.is_dir() && dir.parent() == Some(base.as_path()),
        "{dir:?}"
    );
}

#[test]
#[ignore]
fn single_writer_saves_never_stall_on_the_keyword_fold() {
    let tmp = TempDir::new("fold-stall");
    // Under FOLD_STALL_DIR (a tmpfs, say), a directory of this run's own.
    let own = std::env::var_os("FOLD_STALL_DIR").map(|base| own_dir(std::path::Path::new(&base)));
    let dir = match &own {
        Some(own) => own.join("brain"),
        None => tmp.path().join("brain"),
    };
    let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
    assert!(
        store.occ_stats().is_none(),
        "the brain must be single writer"
    );
    eprintln!("mode: single writer (no concurrent writes)");
    let seeded = Instant::now();
    for batch in 0..PAGES / 200 {
        let tx = store.begin_transaction(false).unwrap();
        for i in batch * 200..(batch + 1) * 200 {
            save(&tx, &format!("seed/p{i}"), i);
        }
        tx.commit_transaction().unwrap();
    }
    eprintln!(
        "seeded {PAGES} pages in {:.1} s",
        seeded.elapsed().as_secs_f64()
    );
    let mut ms: Vec<f64> = Vec::new();
    for i in 0..SAVES {
        let start = Instant::now();
        save(&store, &format!("writes/w{i}"), PAGES + i);
        ms.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    let mut sorted = ms.clone();
    sorted.sort_by(f64::total_cmp);
    let mean = ms.iter().sum::<f64>() / ms.len() as f64;
    let (p50, p99, max) = (
        nearest_rank(&sorted, 0.5),
        nearest_rank(&sorted, 0.99),
        sorted[sorted.len() - 1],
    );
    eprintln!("saves: p50 {p50:.1} ms, p99 {p99:.1} ms, max {max:.1} ms, mean {mean:.1} ms");
    drop(store);
    if let Some(own) = &own {
        let _ = std::fs::remove_dir_all(own);
    }
    assert!(
        p99 < P99_LIMIT_MS,
        "save p99 {p99:.1} ms is not under {P99_LIMIT_MS} ms (p50 {p50:.1}, max {max:.1}, mean {mean:.1})"
    );
}
