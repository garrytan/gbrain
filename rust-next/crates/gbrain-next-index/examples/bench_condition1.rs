//! Condition 1 streaming-memory & latency executable benchmark:
//! Measures actual Linux `VmHWM` + /`proc/self/smaps_rollup` PSS, build latency, disk size,
//! cold open, warm latency, and fadvise(DontNeed) disk-cold latency at 200k and 1M chunks.

use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use gbrain_next_domain::{
    AccessScope, ChunkId, HandleTrustCeiling, LocalAuthority, PageId, PageSlug, PolicyCaps,
    RequestId, SafeText, SourceNamespace, TimestampUs,
};
use gbrain_next_index::{
    Bm25Segment, CompactionMode, DEFAULT_RUN_BUDGET_BYTES, FieldKind, IndexOptions, LexicalIndex,
    SearchRequest, SegmentBuildOptions, SegmentBuilder, bm25_idf, bm25_term_score, tokenize_query,
    tokenize_text,
};
use gbrain_next_storage::{
    ChunkWriteInput, OpenOptions as StoreOpen, PageWriteInput, PolicyKey, SectionSpan, Storage,
    WriteBatch, WriteOp,
};
use serde::Serialize;

const BROAD_TERMS: &[&str] = &[
    "architecture",
    "deployment",
    "latency",
    "storage",
    "pipeline",
    "consensus",
    "recovery",
    "indexing",
    "protocol",
    "security",
    "metadata",
    "snapshot",
];

const MED_TERMS: &[&str] = &[
    "compaction",
    "writeahead",
    "checkpoint",
    "serialization",
    "btree",
    "lsmtree",
    "bloomfilter",
    "checksum",
    "memtable",
    "sstable",
    "journal",
    "isolation",
    "mvcc",
    "durability",
    "fsync",
    "barriers",
    "segment",
    "posting",
    "varint",
    "deltaenc",
    "bm25rank",
    "tokenizer",
    "unicode",
    "normalization",
    "hydration",
    "decompression",
    "lz4block",
    "mmapslice",
    "readlock",
    "epoch",
    "idempotency",
    "fingerprint",
    "policy",
    "visibility",
    "redaction",
    "lineage",
    "auditlog",
    "supersession",
    "amendment",
    "ratification",
    "quorum",
    "fencing",
    "throttle",
    "backpressure",
    "sharding",
    "partition",
    "replica",
    "failover",
    "observer",
    "telemetry",
    "histogram",
    "percentile",
    "throughput",
    "bandwidth",
    "cacheline",
    "prefault",
    "fadvise",
    "pagecache",
    "resident",
    "footprint",
    "sandbox",
    "ephemeral",
    "bootstrap",
    "migration",
    "export",
    "restore",
    "manifest",
    "extraction",
    "coverage",
    "abstention",
    "predicate",
    "evidence",
    "verbatim",
    "citation",
    "collision",
    "canonical",
    "aliasmap",
    "backlink",
    "salience",
    "recency",
    "decay",
    "timeline",
    "calendar",
    "deadline",
    "milestone",
    "roadmap",
    "incident",
    "postmortem",
    "runbook",
    "playbook",
    "triage",
    "escalation",
    "rollback",
    "canary",
    "staging",
    "production",
    "artifact",
    "receipt",
    "digest",
    "signature",
    "verifier",
    "oracle",
    "baseline",
    "ablation",
    "control",
    "cohort",
    "stratified",
    "selectivity",
    "cardinality",
    "histogram2",
    "planner",
    "executor",
    "iterator",
    "cursor",
    "gallop",
    "intersect",
    "union",
    "conjunct",
    "disjunct",
    "proximity",
    "phrase",
    "snippet",
    "section",
    "heading",
    "markdown",
    "frontmatter",
    "schema",
    "version",
    "envelope",
    "transport",
    "socket",
    "ipcwire",
    "supervisor",
    "watchdog",
    "heartbeat",
    "poison",
    "quarantine",
    "integrity",
    "scrub",
    "vacuum",
    "reclaim",
    "coalesce",
    "mergetree",
    "tombstone",
    "gcwindow",
    "retention",
    "archive",
    "coldtier",
    "warmtier",
    "hottier",
];

struct Rng(u64);
impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn gen_range(&mut self, n: usize) -> usize {
        (self.next_u64() as usize) % n
    }
}

#[derive(Clone, Copy, Default, Serialize)]
struct ProcMem {
    rss_bytes: u64,
    pss_bytes: u64,
    pss_anon_bytes: u64,
    pss_file_bytes: u64,
    vm_hwm_bytes: u64,
    open_fds: usize,
}

impl ProcMem {
    fn read_self() -> Self {
        let mut out = Self::default();
        if let Ok(s) = fs::read_to_string("/proc/self/smaps_rollup") {
            for line in s.lines() {
                let mut it = line.split_whitespace();
                let key = it.next().unwrap_or("");
                let kb: u64 = it.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                match key {
                    "Rss:" => out.rss_bytes = kb * 1024,
                    "Pss:" => out.pss_bytes = kb * 1024,
                    "Pss_Anon:" => out.pss_anon_bytes = kb * 1024,
                    "Pss_File:" => out.pss_file_bytes = kb * 1024,
                    _ => {}
                }
            }
        }
        if let Ok(s) = fs::read_to_string("/proc/self/status") {
            for line in s.lines() {
                if line.starts_with("VmHWM:") {
                    let kb: u64 = line
                        .split_whitespace()
                        .nth(1)
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(0);
                    out.vm_hwm_bytes = kb * 1024;
                    break;
                }
            }
        }
        if let Ok(rd) = fs::read_dir("/proc/self/fd") {
            out.open_fds = rd.count();
        }
        out
    }

    fn max_with(&mut self, o: Self) {
        self.rss_bytes = self.rss_bytes.max(o.rss_bytes);
        self.pss_bytes = self.pss_bytes.max(o.pss_bytes);
        self.pss_anon_bytes = self.pss_anon_bytes.max(o.pss_anon_bytes);
        self.pss_file_bytes = self.pss_file_bytes.max(o.pss_file_bytes);
        self.vm_hwm_bytes = self.vm_hwm_bytes.max(o.vm_hwm_bytes);
        self.open_fds = self.open_fds.max(o.open_fds);
    }
}

struct PeakSampler {
    stop: Arc<AtomicBool>,
    peak: Arc<Mutex<ProcMem>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl PeakSampler {
    fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(Mutex::new(ProcMem::read_self()));
        let s2 = stop.clone();
        let p2 = peak.clone();
        let handle = thread::spawn(move || {
            while !s2.load(Ordering::Acquire) {
                let m = ProcMem::read_self();
                p2.lock().unwrap().max_with(m);
                thread::sleep(Duration::from_millis(25));
            }
            let m = ProcMem::read_self();
            p2.lock().unwrap().max_with(m);
        });
        Self {
            stop,
            peak,
            handle: Some(handle),
        }
    }
    fn finish(mut self) -> ProcMem {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        *self.peak.lock().unwrap()
    }
}

fn mib(b: u64) -> f64 {
    (b as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = (((sorted.len() as f64) * p).ceil() as usize).saturating_sub(1);
    (sorted[idx.min(sorted.len() - 1)] * 1000.0).round() / 1000.0
}

struct Cur {
    dirs: Vec<gbrain_next_index::BlockDirEntry>,
    bi: usize,
    dec: Vec<(u32, u16, u32)>,
    ii: usize,
    doc: u32,
    tf: u16,
    dl: u32,
    idf: f64,
    max_s: f64,
    done: bool,
    skipped: u64,
}

impl Cur {
    fn load(&mut self, seg: &Bm25Segment, bi: usize) {
        if bi >= self.dirs.len() {
            self.done = true;
            self.doc = u32::MAX;
            return;
        }
        self.bi = bi;
        seg.decode_postings_block(&self.dirs[bi], &mut self.dec)
            .unwrap();
        self.ii = 0;
        let (d, t, l) = self.dec[0];
        self.doc = d;
        self.tf = t;
        self.dl = l;
    }
    fn next(&mut self, seg: &Bm25Segment) {
        self.ii += 1;
        if self.ii < self.dec.len() {
            let (d, t, l) = self.dec[self.ii];
            self.doc = d;
            self.tf = t;
            self.dl = l;
        } else {
            self.load(seg, self.bi + 1);
        }
    }
    fn seek(&mut self, seg: &Bm25Segment, target: u32) {
        if self.done || self.doc >= target {
            return;
        }
        if target > self.dirs[self.bi].max_doc_id {
            let mut nb = self.bi + 1;
            while nb < self.dirs.len() && self.dirs[nb].max_doc_id < target {
                nb += 1;
                self.skipped += 1;
            }
            if nb >= self.dirs.len() {
                self.done = true;
                self.doc = u32::MAX;
                return;
            }
            self.load(seg, nb);
        }
        let pos = self.dec[self.ii..].partition_point(|&(d, _, _)| d < target);
        self.ii += pos;
        if self.ii < self.dec.len() {
            let (d, t, l) = self.dec[self.ii];
            self.doc = d;
            self.tf = t;
            self.dl = l;
        } else {
            self.load(seg, self.bi + 1);
        }
    }
    fn block_info(&self, doc_id: u32, avgdl: f64) -> (f64, u32) {
        let mut bi = self.bi;
        while bi < self.dirs.len() && self.dirs[bi].max_doc_id < doc_id {
            bi += 1;
        }
        if bi >= self.dirs.len() {
            (0.0, u32::MAX)
        } else {
            let d = &self.dirs[bi];
            (
                bm25_term_score(self.idf, d.max_tf, d.min_dl, avgdl),
                d.max_doc_id,
            )
        }
    }
}

fn run_wand_query(seg: &Bm25Segment, query: &str, limit: usize) -> (usize, u64) {
    let terms = tokenize_query(query);
    if terms.is_empty() {
        return (0, 0);
    }
    let n = f64::from(seg.header.body.docs.max(1));
    let avgdl = (seg.header.body.total_len as f64 / n).max(1.0);

    let mut cursors = Vec::new();
    for t in &terms {
        if let Some(meta) = seg.lookup_term(FieldKind::Body, t).unwrap() {
            let idf = bm25_idf(n, f64::from(meta.df_total));
            let dirs = seg.read_block_dir(FieldKind::Body, &meta).unwrap();
            let max_s = bm25_term_score(idf, meta.max_tf, meta.min_dl, avgdl);
            let mut c = Cur {
                dirs,
                bi: 0,
                dec: Vec::with_capacity(128),
                ii: 0,
                doc: u32::MAX,
                tf: 0,
                dl: 1,
                idf,
                max_s,
                done: false,
                skipped: 0,
            };
            c.load(seg, 0);
            if !c.done {
                cursors.push(c);
            }
        }
    }
    let mut top: Vec<(f64, u32)> = Vec::with_capacity(limit + 1);
    loop {
        cursors.sort_by_key(|c| c.doc);
        let active = cursors.iter().take_while(|c| !c.done).count();
        if active == 0 {
            break;
        }
        let thr = if top.len() < limit {
            -1.0
        } else {
            top.last().unwrap().0
        };
        let mut up = 0.0;
        let mut piv = None;
        for (i, c) in cursors[..active].iter().enumerate() {
            up += c.max_s;
            if up >= thr {
                piv = Some(i);
                break;
            }
        }
        let Some(mut p) = piv else { break };
        let pdoc = cursors[p].doc;
        while p + 1 < active && cursors[p + 1].doc == pdoc {
            p += 1;
        }
        if thr > 0.0 {
            let mut bmax = 0.0;
            let mut bend = u32::MAX;
            for c in &cursors[..=p] {
                let (m, e) = c.block_info(pdoc, avgdl);
                bmax += m;
                bend = bend.min(e);
            }
            if bmax < thr {
                let mut jump = bend.saturating_add(1);
                if p + 1 < active {
                    jump = jump.min(cursors[p + 1].doc);
                }
                let tgt = jump.max(pdoc.saturating_add(1));
                for c in &mut cursors[..=p] {
                    c.seek(seg, tgt);
                }
                continue;
            }
        }
        if cursors[0].doc == pdoc {
            let mut s = 0.0;
            for c in &mut cursors[..active] {
                if c.doc == pdoc {
                    s += bm25_term_score(c.idf, c.tf, c.dl, avgdl);
                    c.next(seg);
                } else {
                    break;
                }
            }
            if top.len() < limit || s > top.last().unwrap().0 {
                let pos = top.partition_point(|x| x.0 > s);
                top.insert(pos, (s, pdoc));
                if top.len() > limit {
                    top.pop();
                }
            }
        } else {
            for c in &mut cursors[..p] {
                if c.doc < pdoc {
                    c.seek(seg, pdoc);
                }
            }
        }
    }
    let skipped: u64 = cursors.iter().map(|c| c.skipped).sum();
    (top.len(), skipped)
}

#[derive(Serialize)]
struct BuildReport {
    mode: &'static str,
    chunks: u32,
    pages: u32,
    run_budget_mib: f64,
    build_seconds: f64,
    runs_spilled: u32,
    merge_passes: u32,
    segment_bytes: u64,
    segment_mib: f64,
    peak_build_pss_mib: f64,
    peak_build_pss_anon_mib: f64,
    peak_build_rss_mib: f64,
    peak_build_vm_hwm_mib: f64,
    peak_open_fds: usize,
    stage0b_baseline_1m_pss_mib: f64,
    verify_integrity_ok: bool,
    verify_blocks: u64,
}

#[derive(Serialize)]
struct CompactE2eReport {
    mode: &'static str,
    chunks: u32,
    pages: u32,
    run_budget_mib: f64,
    ingest_seconds: f64,
    compact_seconds: f64,
    segment_bytes: u64,
    segment_mib: f64,
    peak_compact_pss_mib: f64,
    peak_compact_pss_anon_mib: f64,
    peak_compact_vm_hwm_mib: f64,
    warm_p50_ms: f64,
    warm_p95_ms: f64,
    warm_p99_ms: f64,
    cold_p50_ms: f64,
    cold_p95_ms: f64,
    cold_p99_ms: f64,
    verify_integrity_ok: bool,
    positive_control_ok: bool,
}

#[derive(Serialize)]
struct QueryReport {
    mode: &'static str,
    chunks: u32,
    cold_open_ms: f64,
    warm_p50_ms: f64,
    warm_p95_ms: f64,
    warm_p99_ms: f64,
    cold_p50_ms: f64,
    cold_p95_ms: f64,
    cold_p99_ms: f64,
    avg_wand_blocks_skipped: f64,
    query_pss_mib: f64,
    query_vm_hwm_mib: f64,
}

fn prepare_bench_dir(dir: &PathBuf) {
    let marker = dir.join(".gbrain-bench-marker");
    if dir.exists() {
        let non_empty = fs::read_dir(dir).is_ok_and(|mut rd| rd.next().is_some());
        assert!(
            !non_empty || marker.exists(),
            "refusing to wipe non-empty directory without .gbrain-bench-marker: {}",
            dir.display()
        );
        let _ = fs::remove_dir_all(dir);
    }
    fs::create_dir_all(dir).unwrap();
    fs::write(marker, b"gbrain-bench").unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map_or("build", String::as_str);
    let dir =
        PathBuf::from(args.get(2).expect(
            "usage: bench_condition1 <build|query|compact-e2e> <dir> [chunks] [budget_mib]",
        ));

    if mode == "compact-e2e" {
        let chunks: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(200_000);
        let budget_mib: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(12);
        let budget_bytes = budget_mib.max(1) * 1024 * 1024;
        prepare_bench_dir(&dir);

        let storage = Arc::new(Storage::open(&dir, StoreOpen::default()).unwrap());
        let mut rng = Rng(280_467);
        let pages = chunks.div_ceil(8);
        let ns = SourceNamespace::new("default").unwrap();
        let page_type = SafeText::new("note").unwrap();
        let t_ingest = Instant::now();
        let mut cid = 1_u64;
        let mut batch_ops = Vec::with_capacity(64);
        let mut batch_no = 0_u64;
        for slot in 0..pages {
            let is_pub = (slot % 10) < 8;
            let title_s = format!(
                "default note {:07} {}",
                slot + 1,
                MED_TERMS[(slot as usize) % MED_TERMS.len()]
            );
            let mut body = String::with_capacity(2048);
            let mut section_spans = Vec::with_capacity(8);
            let mut chunk_inputs = Vec::with_capacity(8);
            for s in 0..8_u32 {
                if cid > u64::from(chunks) {
                    break;
                }
                let b0 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let b1 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let b2 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let m0 = MED_TERMS[rng.gen_range(MED_TERMS.len())];
                let m1 = MED_TERMS[rng.gen_range(MED_TERMS.len())];
                let r0 = rng.gen_range(20_000);
                let r1 = rng.gen_range(20_000);
                let start = body.len() as u32;
                let _ = write!(
                    body,
                    "Technical note {} section {}: {} {} {} design covering {} and {} with component rarex_{:05} subsystem rarey_{:05} verified under offline benchmark harness conditions and operational durability checks.",
                    slot + 1,
                    s + 1,
                    b0,
                    b1,
                    b2,
                    m0,
                    m1,
                    r0,
                    r1
                );
                if (100..150).contains(&slot) && s == 2 {
                    let q = slot - 100;
                    let _ = write!(
                        body,
                        " Planted identifier TKT-{:06} rareterm_{:04} specialist_{:04} exact resolution trace.",
                        100 + q,
                        q,
                        q
                    );
                }
                body.push('\n');
                let end = body.len() as u32;
                let dl = tokenize_text(&body[start as usize..end as usize]).len() as u32;
                section_spans.push(SectionSpan {
                    section_id: s as u16,
                    byte_start: start,
                    byte_end: end,
                });
                chunk_inputs.push(ChunkWriteInput {
                    chunk_id: ChunkId::new(cid).unwrap(),
                    section_id: s as u16,
                    byte_start: start,
                    byte_end: end,
                    doc_len: dl,
                });
                cid += 1;
            }
            let mut policy = PolicyKey::public_world(ns.clone());
            if !is_pub {
                policy.is_private = true;
            }
            batch_ops.push(WriteOp::UpsertPage(Box::new(PageWriteInput {
                page_id: PageId::new(u64::from(slot) + 1).unwrap(),
                source_id: ns.clone(),
                slug: PageSlug::new(format!("note-{:07}", slot + 1)).unwrap(),
                title: SafeText::new(title_s).unwrap(),
                page_type: page_type.clone(),
                body,
                sections: section_spans,
                chunks: chunk_inputs,
                policy,
                member_owner_id: None,
                aliases: Vec::new(),
                links: Vec::new(),
                effective_date_us: TimestampUs::new(1_700_000_000_000_000 + i64::from(slot))
                    .unwrap(),
            })));
            if batch_ops.len() >= 64 {
                batch_no += 1;
                storage
                    .commit(&WriteBatch {
                        request_id: RequestId::new(format!("e2e-b{batch_no}")).unwrap(),
                        ops: std::mem::take(&mut batch_ops),
                    })
                    .unwrap();
            }
        }
        if !batch_ops.is_empty() {
            batch_no += 1;
            storage
                .commit(&WriteBatch {
                    request_id: RequestId::new(format!("e2e-b{batch_no}")).unwrap(),
                    ops: batch_ops,
                })
                .unwrap();
        }
        let ingest_seconds = (t_ingest.elapsed().as_secs_f64() * 100.0).round() / 100.0;

        // Prune INDEX_LOG before opening so LexicalIndex::open triggers full streaming SegmentBuilder
        // from live PAGE_META + CHUNKS + PAGE_BODIES (real streaming compaction path at 200k chunks).
        let _ = storage.prune_index_log_up_to(u64::MAX).unwrap();
        let sampler = PeakSampler::start();
        let t_compact = Instant::now();
        let index = LexicalIndex::open(
            &dir,
            storage,
            IndexOptions {
                compaction_mode: CompactionMode::Manual,
                run_budget_bytes: budget_bytes,
                ..IndexOptions::default()
            },
        )
        .unwrap();
        assert!(index.snapshot().base_seg.is_some());
        let compact_seconds = (t_compact.elapsed().as_secs_f64() * 100.0).round() / 100.0;
        let peak = sampler.finish();
        let verify_integrity_ok = index.verify_integrity().is_ok();
        let snap = index.snapshot();
        let seg_bytes = snap.base_manifest.as_ref().map_or(0, |m| m.file_len);

        let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
        let scope = AccessScope::trusted_local(&auth, false, false, None, PolicyCaps::default());
        let queries = [
            "architecture compaction rarex_00123",
            "deployment checkpoint rarey_01234",
            "latency durability btree",
            "storage fsync segment posting",
            "pipeline bm25rank tokenizer",
            "TKT-000105 rareterm_0005",
            "TKT-000120 specialist_0020",
            "rarex_00420 rarey_04200",
            "compaction durability fsync",
            "writeahead journal mvcc",
        ];
        let mut positive_control_ok = true;
        for q in &queries {
            let res = index.search(&SearchRequest::bm25(*q, 10), &scope).unwrap();
            if res.hits.is_empty() {
                positive_control_ok = false;
            }
        }
        let mut warm = Vec::with_capacity(queries.len() * 5);
        for _ in 0..5 {
            for q in &queries {
                let t = Instant::now();
                let res = index.search(&SearchRequest::bm25(*q, 10), &scope).unwrap();
                assert!(
                    !res.hits.is_empty(),
                    "positive control hit required for {q}"
                );
                warm.push(t.elapsed().as_secs_f64() * 1000.0);
            }
        }
        warm.sort_by(f64::total_cmp);

        let mut cold = Vec::with_capacity(queries.len());
        for q in &queries {
            index.evict_segment_page_cache().unwrap();
            let t = Instant::now();
            let res = index.search(&SearchRequest::bm25(*q, 10), &scope).unwrap();
            assert!(
                !res.hits.is_empty(),
                "cold positive control hit required for {q}"
            );
            cold.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        cold.sort_by(f64::total_cmp);

        let report = CompactE2eReport {
            mode: "compact-e2e",
            chunks,
            pages,
            run_budget_mib: mib(budget_bytes as u64),
            ingest_seconds,
            compact_seconds,
            segment_bytes: seg_bytes,
            segment_mib: mib(seg_bytes),
            peak_compact_pss_mib: mib(peak.pss_bytes),
            peak_compact_pss_anon_mib: mib(peak.pss_anon_bytes),
            peak_compact_vm_hwm_mib: mib(peak.vm_hwm_bytes),
            warm_p50_ms: percentile(&warm, 0.50),
            warm_p95_ms: percentile(&warm, 0.95),
            warm_p99_ms: percentile(&warm, 0.99),
            cold_p50_ms: percentile(&cold, 0.50),
            cold_p95_ms: percentile(&cold, 0.95),
            cold_p99_ms: percentile(&cold, 0.99),
            verify_integrity_ok,
            positive_control_ok,
        };
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
    } else if mode == "build" {
        let chunks: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(200_000);
        let budget_mib: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(12);
        let budget_bytes = budget_mib.max(1) * 1024 * 1024;
        prepare_bench_dir(&dir);

        let sampler = PeakSampler::start();
        let t0 = Instant::now();
        let mut builder = SegmentBuilder::new(
            &dir,
            SegmentBuildOptions {
                run_budget_bytes: budget_bytes.max(DEFAULT_RUN_BUDGET_BYTES / 12),
            },
        )
        .unwrap();
        let mut rng = Rng(280_467);
        let pages = chunks.div_ceil(8);
        let mut cid = 1_u64;
        let mut text = String::with_capacity(512);
        for slot in 0..pages {
            let is_pub = (slot % 10) < 8;
            let title = format!(
                "default note {:07} {}",
                slot + 1,
                MED_TERMS[(slot as usize) % MED_TERMS.len()]
            );
            builder.add_title(slot, is_pub, &title).unwrap();
            for s in 0..8_u32 {
                if cid > u64::from(chunks) {
                    break;
                }
                let b0 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let b1 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let b2 = BROAD_TERMS[rng.gen_range(BROAD_TERMS.len())];
                let m0 = MED_TERMS[rng.gen_range(MED_TERMS.len())];
                let m1 = MED_TERMS[rng.gen_range(MED_TERMS.len())];
                let r0 = rng.gen_range(20_000);
                let r1 = rng.gen_range(20_000);
                text.clear();
                let _ = write!(
                    text,
                    "Technical note {} section {}: {} {} {} design covering {} and {} with component rarex_{:05} subsystem rarey_{:05} verified under offline benchmark harness conditions and operational durability checks.",
                    slot + 1,
                    s + 1,
                    b0,
                    b1,
                    b2,
                    m0,
                    m1,
                    r0,
                    r1
                );
                if (100..150).contains(&slot) && s == 2 {
                    let q = slot - 100;
                    let _ = write!(
                        text,
                        " Planted identifier TKT-{:06} rareterm_{:04} specialist_{:04} exact resolution trace.",
                        100 + q,
                        q,
                        q
                    );
                }
                builder.add_chunk(cid, slot, is_pub, &text).unwrap();
                cid += 1;
            }
        }
        let receipt = builder.finish(1, true).unwrap();
        let build_seconds = (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0;
        let peak = sampler.finish();

        // Offline verify_integrity check (full SHA-256 + every CRC32C block)
        let seg = Bm25Segment::open(&dir.join(&receipt.manifest.segment_file), Some(1)).unwrap();
        let integ = seg.verify_integrity(&receipt.manifest).unwrap();

        let report = BuildReport {
            mode: "build",
            chunks: receipt.num_docs,
            pages,
            run_budget_mib: mib(budget_bytes as u64),
            build_seconds,
            runs_spilled: receipt.runs_spilled,
            merge_passes: receipt.merge_passes,
            segment_bytes: receipt.manifest.file_len,
            segment_mib: mib(receipt.manifest.file_len),
            peak_build_pss_mib: mib(peak.pss_bytes),
            peak_build_pss_anon_mib: mib(peak.pss_anon_bytes),
            peak_build_rss_mib: mib(peak.rss_bytes),
            peak_build_vm_hwm_mib: mib(peak.vm_hwm_bytes),
            peak_open_fds: peak.open_fds,
            stage0b_baseline_1m_pss_mib: 511.7,
            verify_integrity_ok: integ.sha256 == receipt.manifest.sha256,
            verify_blocks: integ.blocks_verified,
        };
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
    } else {
        let manifest = Bm25Segment::read_current_manifest(&dir)
            .unwrap()
            .expect("CURRENT");
        let t_open = Instant::now();
        let seg =
            Bm25Segment::open(&dir.join(&manifest.segment_file), Some(manifest.epoch)).unwrap();
        let cold_open_ms = (t_open.elapsed().as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0;

        let queries = [
            "architecture compaction rarex_00123",
            "deployment checkpoint rarey_01234",
            "latency durability btree",
            "storage fsync segment posting",
            "pipeline bm25rank tokenizer",
            "consensus quorum fencing",
            "recovery checksum auditlog",
            "indexing varint deltaenc",
            "protocol telemetry histogram",
            "security visibility redaction",
            "metadata manifest extraction",
            "snapshot rollback canary",
            "TKT-000105 rareterm_0005",
            "TKT-000120 specialist_0020",
            "rarex_00420 rarey_04200",
            "compaction durability fsync",
            "writeahead journal mvcc",
            "bloomfilter memtable sstable",
            "hydration decompression lz4block",
            "idempotency fingerprint policy",
        ];

        // Warmup
        for q in &queries {
            let (n, _) = run_wand_query(&seg, q, 10);
            assert!(n > 0, "positive control failed for {q}");
        }

        let mut warm = Vec::with_capacity(queries.len() * 5);
        let mut total_skipped = 0_u64;
        for _ in 0..5 {
            for q in &queries {
                let t = Instant::now();
                let (n, sk) = run_wand_query(&seg, q, 10);
                assert!(n > 0);
                warm.push(t.elapsed().as_secs_f64() * 1000.0);
                total_skipped += sk;
            }
        }
        warm.sort_by(f64::total_cmp);

        let mut cold = Vec::with_capacity(queries.len());
        for q in &queries {
            seg.evict_page_cache().unwrap();
            let t = Instant::now();
            let (n, _) = run_wand_query(&seg, q, 10);
            assert!(n > 0);
            cold.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        cold.sort_by(f64::total_cmp);

        let mem = ProcMem::read_self();
        let report = QueryReport {
            mode: "query",
            chunks: seg.header.body.docs,
            cold_open_ms,
            warm_p50_ms: percentile(&warm, 0.50),
            warm_p95_ms: percentile(&warm, 0.95),
            warm_p99_ms: percentile(&warm, 0.99),
            cold_p50_ms: percentile(&cold, 0.50),
            cold_p95_ms: percentile(&cold, 0.95),
            cold_p99_ms: percentile(&cold, 0.99),
            avg_wand_blocks_skipped: (total_skipped as f64 / warm.len() as f64 * 10.0).round()
                / 10.0,
            query_pss_mib: mib(mem.pss_bytes),
            query_vm_hwm_mib: mib(mem.vm_hwm_bytes),
        };
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
    }
}
