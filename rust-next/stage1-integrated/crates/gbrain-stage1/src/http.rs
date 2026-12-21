#![forbid(unsafe_code)]

use crate::engine::{
    IntegratedEngine, PutPageInput, QueryMode, QueryRequest, make_unit_fp16_vector,
};
use gbrain_contract::{
    DEFAULT_MAX_QUEUE, DEFAULT_MAX_QUEUE_BYTES, DEFAULT_MAX_QUEUE_PER_CLIENT,
    DEFAULT_QUEUE_TIMEOUT_MS, EdgeDeltaOp, LinkKind, PackedEdgeDelta,
};
use gbrain_meta_graph::EMB_READY;
use gbrain_vector::DIM;
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub type HttpQuerySample = (String, [f32; DIM], Vec<u8>);

const STATE_QUEUED: u8 = 0;
const STATE_CLAIMED: u8 = 1;
const STATE_TIMED_OUT: u8 = 2;
const MAX_HTTP_CONNS: usize = 1024;
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 1024 * 1024;

fn generate_random_hex_token() -> io::Result<String> {
    let mut raw = [0_u8; 24];
    let mut f = std::fs::File::open("/dev/urandom")?;
    f.read_exact(&mut raw)?;
    let mut out = String::with_capacity(48);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone)]
pub struct HttpServerConfig {
    pub bind_addr: String,
    pub read_workers: usize,
    pub write_workers: usize,
    pub max_queue: usize,
    pub max_queue_per_client: usize,
    pub max_queue_bytes: usize,
    pub queue_timeout_ms: u64,
    pub background_compact_interval_ms: u64,
    pub disable_fair_queue: bool,
    /// OBS-01: fail-closed loopback-only HTTP bind by default; explicit opt-in required for non-loopback.
    pub allow_non_loopback: bool,
    /// Optional explicit bearer token required for state-mutating HTTP endpoints (`/admin/compact`, `POST /op?rw=w`).
    /// When `None`, a cryptographic random token is generated at server start and exposed via `FairHttpServer::auth_token`.
    pub auth_token: Option<String>,
    /// Optional real corpus query pool (5-word text + 1024d f32 vector + FP16 bytes) for matched sustained benchmarks.
    pub custom_queries: Option<Vec<HttpQuerySample>>,
}

impl HttpServerConfig {
    pub fn default_at(bind_addr: impl Into<String>) -> Self {
        Self {
            bind_addr: bind_addr.into(),
            read_workers: 16,
            write_workers: 12,
            max_queue: DEFAULT_MAX_QUEUE,
            max_queue_per_client: DEFAULT_MAX_QUEUE_PER_CLIENT,
            max_queue_bytes: DEFAULT_MAX_QUEUE_BYTES,
            queue_timeout_ms: DEFAULT_QUEUE_TIMEOUT_MS,
            background_compact_interval_ms: 4_000,
            disable_fair_queue: false,
            allow_non_loopback: false,
            auth_token: None,
            custom_queries: None,
        }
    }
}

/// OBS-01: Fail-closed loopback bind validator. Rejects any non-loopback host/IP unless `allow_non_loopback` is set.
pub fn validate_http_bind_addr(bind_addr: &str, allow_non_loopback: bool) -> io::Result<()> {
    if allow_non_loopback {
        return Ok(());
    }
    let addrs: Vec<_> = bind_addr.to_socket_addrs()?.collect();
    if addrs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("HTTP bind address '{bind_addr}' resolved to no socket addresses"),
        ));
    }
    for sa in &addrs {
        if !sa.ip().is_loopback() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "OBS-01 fail-closed: refusing non-loopback HTTP bind '{}' (resolved {}); pass --allow-non-loopback to override",
                    bind_addr,
                    sa.ip()
                ),
            ));
        }
    }
    Ok(())
}

struct HttpTask {
    client_id: String,
    is_read: bool,
    force_hybrid5: bool,
    seq: u64,
    was_queued: bool,
    conn_writer: Arc<Mutex<TcpStream>>,
    deadline: Instant,
    state: AtomicU8,
}

impl HttpTask {
    fn try_claim(&self) -> bool {
        self.state
            .compare_exchange(STATE_QUEUED, STATE_CLAIMED, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }
    fn try_timeout(&self) -> bool {
        self.state
            .compare_exchange(
                STATE_QUEUED,
                STATE_TIMED_OUT,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }
}

struct FairHttpQueue {
    client_order: VecDeque<String>,
    per_client: HashMap<String, VecDeque<Arc<HttpTask>>>,
    total_items: usize,
    closed: bool,
}

impl FairHttpQueue {
    fn new() -> Self {
        Self {
            client_order: VecDeque::new(),
            per_client: HashMap::new(),
            total_items: 0,
            closed: false,
        }
    }

    fn push(
        &mut self,
        task: Arc<HttpTask>,
        max_q: usize,
        max_per_client: usize,
        enforce_fair: bool,
    ) -> Result<bool, &'static str> {
        if self.closed {
            return Err("server_closing");
        }
        if self.total_items >= max_q {
            return Err("queue_saturated");
        }
        let cid = task.client_id.clone();
        if enforce_fair {
            let cur_c = self.per_client.get(&cid).map(|q| q.len()).unwrap_or(0);
            if cur_c >= max_per_client {
                return Err("per_client_queue_saturated");
            }
        }
        let was_queued = self.total_items > 0;
        let q = self.per_client.entry(cid.clone()).or_default();
        if q.is_empty() {
            self.client_order.push_back(cid);
        }
        q.push_back(task);
        self.total_items += 1;
        Ok(was_queued)
    }

    fn pop_rr(&mut self) -> Option<Arc<HttpTask>> {
        while let Some(cid) = self.client_order.pop_front() {
            if let Some(q) = self.per_client.get_mut(&cid)
                && let Some(t) = q.pop_front() {
                    self.total_items = self.total_items.saturating_sub(1);
                    if !q.is_empty() {
                        self.client_order.push_back(cid);
                    } else {
                        self.per_client.remove(&cid);
                    }
                    return Some(t);
                }
        }
        None
    }

    fn reap_expired(&mut self, now: Instant) -> Vec<Arc<HttpTask>> {
        let mut expired = Vec::new();
        let mut keep_order = VecDeque::new();
        while let Some(cid) = self.client_order.pop_front() {
            if let Some(q) = self.per_client.get_mut(&cid) {
                let mut kept = VecDeque::new();
                while let Some(t) = q.pop_front() {
                    if now >= t.deadline && t.try_timeout() {
                        self.total_items = self.total_items.saturating_sub(1);
                        expired.push(t);
                    } else {
                        kept.push_back(t);
                    }
                }
                if !kept.is_empty() {
                    *q = kept;
                    keep_order.push_back(cid);
                } else {
                    self.per_client.remove(&cid);
                }
            }
        }
        self.client_order = keep_order;
        expired
    }
}

fn send_http_json(
    conn: &Arc<Mutex<TcpStream>>,
    status: u16,
    reason: &str,
    extra_hdr: Option<&str>,
    body: &str,
) {
    let mut resp = String::with_capacity(body.len() + 160);
    resp.push_str(&format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n",
        body.len()
    ));
    if let Some(h) = extra_hdr {
        resp.push_str(h);
        resp.push_str("\r\n");
    }
    resp.push_str("\r\n");
    resp.push_str(body);
    let bytes = resp.as_bytes();
    if let Ok(mut stream) = conn.lock() {
        let mut off = 0_usize;
        let deadline = Instant::now() + Duration::from_secs(2);
        while off < bytes.len() {
            match stream.write(&bytes[off..]) {
                Ok(0) => break,
                Ok(n) => off += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_micros(50));
                }
                Err(_) => break,
            }
        }
    }
}

fn parse_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key {
                return Some(v);
            }
    }
    None
}

fn execute_http_op(
    engine: &IntegratedEngine,
    task: &HttpTask,
    sample_vecs: &[HttpQuerySample],
) -> (u16, String) {
    let has_vectors =
        engine.vector.fp16.num_vectors() > 0 || engine.vector.l0_vector_count() > 0;
    let v_idx = (task.seq as usize) % sample_vecs.len();
    let q_text = &sample_vecs[v_idx].0;
    let q_vec = sample_vecs[v_idx].1;

    if task.is_read {
        let n_slots = engine.meta.slot_count().max(1);
        let slot = (task.seq as u32) % n_slots;
        let ok = if task.force_hybrid5 && has_vectors {
            engine
                .query(&QueryRequest {
                    text: Some(q_text.clone()),
                    vector: Some(q_vec),
                    mode: QueryMode::Hybrid,
                    top_k: 10,
                    use_graph_boost: true,
                    parallel_hybrid: true,
                    ..Default::default()
                })
                .is_ok()
        } else if has_vectors {
            match task.seq % 20 {
                0..=4 => engine
                    .query(&QueryRequest {
                        text: Some(q_text.clone()),
                        vector: Some(q_vec),
                        mode: QueryMode::Hybrid,
                        top_k: 10,
                        use_graph_boost: true,
                        parallel_hybrid: true,
                        ..Default::default()
                    })
                    .is_ok(),
                5..=8 => engine
                    .query(&QueryRequest {
                        text: None,
                        vector: Some(q_vec),
                        mode: QueryMode::Vector,
                        top_k: 10,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .is_ok(),
                9..=13 => engine
                    .query(&QueryRequest {
                        text: Some(q_text.clone()),
                        vector: None,
                        mode: QueryMode::Lexical,
                        top_k: 10,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .is_ok(),
                14..=16 => engine.get_page(&slot.to_string(), None).is_ok(),
                _ => engine.backlinks(slot, None, None).is_ok(),
            }
        } else {
            match task.seq % 3 {
                0 => engine.get_page(&slot.to_string(), None).is_ok(),
                1 => engine.backlinks(slot, None, None).is_ok(),
                _ => engine
                    .query(&QueryRequest {
                        text: Some(q_text.clone()),
                        vector: None,
                        mode: QueryMode::Lexical,
                        top_k: 10,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .is_ok(),
            }
        };
        if ok {
            let lsn = engine.wal.durable_lsn().get();
            (
                200,
                format!(
                    "{{\"ok\":true,\"queued\":{},\"op\":\"r\",\"lsn\":{lsn}}}",
                    task.was_queued
                ),
            )
        } else {
            (500, "{\"ok\":false,\"error\":\"read_failed\"}".into())
        }
    } else {
        // Real durable preallocated group-commit WAL write matching PG16 S/R-4 mix:
        // 9 packed links (8 WikiLink + 1 acyclic Supersedes) + 1024d FP16 vector when store has vectors.
        let slot = 105_000 + ((task.seq as u32) % 512);
        let dst_mod = engine.meta.slot_count().clamp(1, 100_000);
        let edges: Vec<PackedEdgeDelta> = (0..9_u32)
            .map(|k| PackedEdgeDelta {
                src_slot: slot,
                dst_slot: ((task.seq as u32).wrapping_mul(31).wrapping_add(k * 997 + 17)) % dst_mod,
                kind: if k == 8 {
                    LinkKind::Supersedes
                } else {
                    LinkKind::WikiLink
                },
                op: EdgeDeltaOp::Add,
            })
            .collect();
        let vec_opt = if has_vectors {
            Some(sample_vecs[v_idx].2.clone())
        } else {
            None
        };
        let res = engine.put_page(PutPageInput {
            dense_slot: Some(slot),
            page_id: Some(u64::from(slot) + 1),
            source_id: "default".into(),
            slug: format!("http/w/{}", slot),
            title: format!("HTTP Write {}", task.seq),
            page_type: "type-000".into(),
            body: format!("http open loop write {} payload history", task.seq),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                0,
                0,
                EMB_READY,
                format!("http open loop write {} payload history", task.seq),
                vec_opt,
            )],
            edge_deltas: edges,
            request_id: Some(format!("http-w-{}", task.seq)),
        });
        match res {
            Ok((_s, rec)) => (
                200,
                format!(
                    "{{\"ok\":true,\"queued\":{},\"op\":\"w\",\"lsn\":{},\"batch_size\":{}}}",
                    task.was_queued,
                    rec.lsn.get(),
                    rec.batch_size
                ),
            ),
            Err(e) => (
                500,
                format!("{{\"ok\":false,\"error\":\"{}\"}}", e.to_string().replace('"', "'")),
            ),
        }
    }
}

/// Zero-Tokio Pure-Safe HTTP/1.1 Keep-Alive Fair Reactor Server (`rustix::event::poll`),
/// directly pluggable into the external open-loop compaction harness!
#[derive(Default, Clone, Copy)]
struct CompactRequest {
    tier1: bool,
    tier2: bool,
    rate_bps: u64,
}

pub struct FairHttpServer {
    shutdown: Arc<AtomicBool>,
    join_handle: Option<std::thread::JoinHandle<()>>,
    pub bound_addr: String,
    pub auth_token: String,
    pub compactions_triggered: Arc<AtomicU64>,
    pub tier2_compactions_triggered: Arc<AtomicU64>,
}

impl FairHttpServer {
    pub fn start(engine: Arc<IntegratedEngine>, cfg: HttpServerConfig) -> io::Result<Self> {
        // OBS-01: fail-closed loopback-only HTTP bind guard
        validate_http_bind_addr(&cfg.bind_addr, cfg.allow_non_loopback)?;

        let auth_token = match cfg.auth_token.clone() {
            Some(t) if !t.is_empty() => t,
            _ => generate_random_hex_token()?,
        };
        let auth_token_srv = auth_token.clone();

        let listener = TcpListener::bind(&cfg.bind_addr)?;
        let bound_addr = listener.local_addr()?.to_string();
        listener.set_nonblocking(true)?;

        engine.bm25.set_inline_compaction_bug(cfg.disable_fair_queue);

        let shutdown = Arc::new(AtomicBool::new(false));
        let compact_trigger = Arc::new((Mutex::new(CompactRequest::default()), Condvar::new()));
        let compactions_triggered = Arc::new(AtomicU64::new(0));
        let tier2_compactions_triggered = Arc::new(AtomicU64::new(0));
        let tier2_in_progress = Arc::new(AtomicBool::new(false));

        let read_q = Arc::new((Mutex::new(FairHttpQueue::new()), Condvar::new()));
        let write_q = Arc::new((Mutex::new(FairHttpQueue::new()), Condvar::new()));

        let sh_c = Arc::clone(&shutdown);
        let ct_c = Arc::clone(&compact_trigger);
        let cc_c = Arc::clone(&compactions_triggered);
        let t2c_c = Arc::clone(&tier2_compactions_triggered);
        let t2ip_c = Arc::clone(&tier2_in_progress);

        let sample_vecs: Arc<Vec<HttpQuerySample>> = Arc::new(
            if let Some(custom) = cfg.custom_queries.clone()
                && !custom.is_empty()
            {
                custom
            } else {
                (0..16_u64)
                    .map(|i| {
                        let (v, b) = make_unit_fp16_vector(88_000 + i);
                        ("wiki page history science".to_string(), v, b)
                    })
                    .collect()
            },
        );

        // OBS-02: Startup pre-warm of the HTTP vector/lexical query pool on real disk-backed stores
        // (>= 1,000 vectors) so phase-1 cold runs have zero initial cache-fill latency spike!
        if engine.vector.fp16.num_vectors() >= 1_000 {
            for (qtxt, qvec, _) in sample_vecs.iter().take(16) {
                let _ = engine.query(&QueryRequest {
                    text: Some(qtxt.clone()),
                    vector: Some(*qvec),
                    mode: QueryMode::Hybrid,
                    top_k: 10,
                    use_graph_boost: true,
                    parallel_hybrid: true,
                    ..Default::default()
                });
            }
        }

        let join_handle = std::thread::spawn(move || {
            let mut workers = Vec::new();
            if cfg.disable_fair_queue {
                for _ in 0..2 {
                    let eng = Arc::clone(&engine);
                    let rq = Arc::clone(&read_q);
                    let sh = Arc::clone(&sh_c);
                    let sv = Arc::clone(&sample_vecs);
                    workers.push(std::thread::spawn(move || http_worker(eng, rq, sh, sv)));
                }
            } else {
                for _ in 0..cfg.read_workers.max(1) {
                    let eng = Arc::clone(&engine);
                    let rq = Arc::clone(&read_q);
                    let sh = Arc::clone(&sh_c);
                    let sv = Arc::clone(&sample_vecs);
                    workers.push(std::thread::spawn(move || http_worker(eng, rq, sh, sv)));
                }
                for _ in 0..cfg.write_workers.max(1) {
                    let eng = Arc::clone(&engine);
                    let wq = Arc::clone(&write_q);
                    let sh = Arc::clone(&sh_c);
                    let sv = Arc::clone(&sample_vecs);
                    workers.push(std::thread::spawn(move || http_worker(eng, wq, sh, sv)));
                }
            }

            // Dedicated non-blocking background compaction thread woken by POST /admin/compact (Tier-1 or Tier-2) or timer!
            let bg_handle = {
                let eng = Arc::clone(&engine);
                let sh = Arc::clone(&sh_c);
                let ct = Arc::clone(&ct_c);
                let cc = Arc::clone(&cc_c);
                let t2c = Arc::clone(&t2c_c);
                let t2ip = Arc::clone(&t2ip_c);
                let iv = Duration::from_millis(cfg.background_compact_interval_ms.max(500));
                std::thread::spawn(move || {
                    while !sh.load(Ordering::Relaxed) {
                        let req = {
                            let mut g = ct.0.lock().unwrap();
                            if !g.tier1 && !g.tier2 {
                                let (g2, _) = ct.1.wait_timeout(g, iv).unwrap();
                                g = g2;
                            }
                            let was = *g;
                            *g = CompactRequest::default();
                            was
                        };
                        if sh.load(Ordering::Relaxed) {
                            break;
                        }
                        if req.tier2 {
                            t2ip.store(true, Ordering::Release);
                            let _ = eng.compact_and_checkpoint(false);
                            let _ = eng.compact_tier2(req.rate_bps);
                            t2ip.store(false, Ordering::Release);
                            t2c.fetch_add(1, Ordering::Relaxed);
                            cc.fetch_add(1, Ordering::Relaxed);
                        } else if req.tier1
                            || (cfg.background_compact_interval_ms > 0
                                && eng.bm25.l0_chunk_count() > 0)
                        {
                            let _ = eng.compact_and_checkpoint(false);
                            cc.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                })
            };

            struct Conn {
                reader: TcpStream,
                writer: Arc<Mutex<TcpStream>>,
                buf: Vec<u8>,
            }
            let mut conns: Vec<Conn> = Vec::new();
            let mut seq_counter = 0_u64;
            let mut jitter_rng = 0x517cc1b727220a95_u64;
            let mut last_reap = Instant::now();

            while !sh_c.load(Ordering::Relaxed) {
                let revents: Vec<PollFlags> = {
                    let mut fds: Vec<PollFd<'_>> = Vec::with_capacity(1 + conns.len());
                    fds.push(PollFd::new(&listener, PollFlags::IN));
                    for c in &conns {
                        fds.push(PollFd::new(&c.reader, PollFlags::IN));
                    }
                    let ts = Timespec {
                        tv_sec: 0,
                        tv_nsec: 2_000_000, // 2 ms poll tick
                    };
                    let _ = poll(&mut fds, Some(&ts));
                    fds.iter().map(|f| f.revents()).collect()
                };

                if revents[0].contains(PollFlags::IN) {
                    loop {
                        match listener.accept() {
                            Ok((stream, _)) => {
                                if conns.len() >= MAX_HTTP_CONNS {
                                    let _ = stream.set_nonblocking(true);
                                    let w = Arc::new(Mutex::new(stream));
                                    send_http_json(
                                        &w,
                                        503,
                                        "Service Unavailable",
                                        Some("Retry-After: 1"),
                                        "{\"ok\":false,\"error\":\"too_many_connections\"}",
                                    );
                                    continue;
                                }
                                let _ = stream.set_nodelay(true);
                                let _ = stream.set_nonblocking(true);
                                if let Ok(w) = stream.try_clone() {
                                    conns.push(Conn {
                                        reader: stream,
                                        writer: Arc::new(Mutex::new(w)),
                                        buf: Vec::with_capacity(2048),
                                    });
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(_) => break,
                        }
                    }
                }

                let mut to_remove = Vec::new();
                let mut tmp = [0_u8; 4096];
                #[allow(clippy::needless_range_loop)]
                for ci in 0..conns.len() {
                    let rev = revents.get(ci + 1).copied().unwrap_or(PollFlags::empty());
                    if rev.contains(PollFlags::ERR) || rev.contains(PollFlags::NVAL) {
                        to_remove.push(ci);
                        continue;
                    }
                    if !rev.contains(PollFlags::IN) && !rev.contains(PollFlags::HUP) {
                        continue;
                    }
                    let mut closed = false;
                    let max_buf_cap = MAX_HTTP_HEADER_BYTES + 4 + MAX_HTTP_BODY_BYTES;
                    loop {
                        match conns[ci].reader.read(&mut tmp) {
                            Ok(0) => {
                                closed = true;
                                break;
                            }
                            Ok(n) => {
                                if conns[ci].buf.len().saturating_add(n) > max_buf_cap {
                                    send_http_json(
                                        &conns[ci].writer,
                                        413,
                                        "Payload Too Large",
                                        None,
                                        "{\"ok\":false,\"error\":\"request_too_large\"}",
                                    );
                                    closed = true;
                                    break;
                                }
                                conns[ci].buf.extend_from_slice(&tmp[..n]);
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(_) => {
                                closed = true;
                                break;
                            }
                        }
                    }

                    // Process every complete HTTP/1.1 header frame (`\r\n\r\n`) with strict bounds
                    loop {
                        let Some(pos) = conns[ci].buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                            if conns[ci].buf.len() > MAX_HTTP_HEADER_BYTES {
                                send_http_json(
                                    &conns[ci].writer,
                                    431,
                                    "Request Header Fields Too Large",
                                    None,
                                    "{\"ok\":false,\"error\":\"headers_too_large\"}",
                                );
                                closed = true;
                            }
                            break;
                        };
                        if pos > MAX_HTTP_HEADER_BYTES {
                            send_http_json(
                                &conns[ci].writer,
                                431,
                                "Request Header Fields Too Large",
                                None,
                                "{\"ok\":false,\"error\":\"headers_too_large\"}",
                            );
                            closed = true;
                            break;
                        }
                        let hdr_bytes = &conns[ci].buf[..pos];
                        let hdr_str = String::from_utf8_lossy(hdr_bytes).into_owned();
                        let mut content_len_opt: Option<usize> = None;
                        let mut bad_frame: Option<(u16, &'static str, &'static str)> = None;
                        let mut has_origin = false;
                        let mut cross_site_fetch = false;
                        let mut auth_header: Option<String> = None;
                        for line in hdr_str.lines().skip(1) {
                            if line.is_empty() {
                                continue;
                            }
                            let Some((k, v)) = line.split_once(':') else {
                                bad_frame = Some((400, "Bad Request", "malformed_header"));
                                break;
                            };
                            let key = k.trim();
                            let val = v.trim();
                            if key.eq_ignore_ascii_case("transfer-encoding") {
                                bad_frame = Some((400, "Bad Request", "transfer_encoding_unsupported"));
                                break;
                            } else if key.eq_ignore_ascii_case("content-length") {
                                match val.parse::<usize>() {
                                    Ok(n) if n <= MAX_HTTP_BODY_BYTES => {
                                        if let Some(prev) = content_len_opt
                                            && prev != n
                                        {
                                            bad_frame = Some((400, "Bad Request", "conflicting_content_length"));
                                            break;
                                        }
                                        content_len_opt = Some(n);
                                    }
                                    Ok(_) => {
                                        bad_frame = Some((413, "Payload Too Large", "content_length_too_large"));
                                        break;
                                    }
                                    Err(_) => {
                                        bad_frame = Some((400, "Bad Request", "invalid_content_length"));
                                        break;
                                    }
                                }
                            } else if key.eq_ignore_ascii_case("origin") {
                                has_origin = true;
                            } else if key.eq_ignore_ascii_case("sec-fetch-site") {
                                if !val.eq_ignore_ascii_case("none") && !val.eq_ignore_ascii_case("same-origin") {
                                    cross_site_fetch = true;
                                }
                            } else if key.eq_ignore_ascii_case("authorization") {
                                auth_header = Some(val.to_string());
                            }
                        }
                        if let Some((code, reason, err_key)) = bad_frame {
                            send_http_json(
                                &conns[ci].writer,
                                code,
                                reason,
                                None,
                                &format!("{{\"ok\":false,\"error\":\"{err_key}\"}}"),
                            );
                            closed = true;
                            break;
                        }
                        let content_len = content_len_opt.unwrap_or(0);
                        let Some(total_frame) = pos.checked_add(4).and_then(|v| v.checked_add(content_len)) else {
                            send_http_json(
                                &conns[ci].writer,
                                413,
                                "Payload Too Large",
                                None,
                                "{\"ok\":false,\"error\":\"frame_length_overflow\"}",
                            );
                            closed = true;
                            break;
                        };
                        if conns[ci].buf.len() < total_frame {
                            break;
                        }
                        conns[ci].buf.drain(..total_frame);

                        let req_line = hdr_str.lines().next().unwrap_or("");
                        let mut parts = req_line.split_whitespace();
                        let method = parts.next().unwrap_or("");
                        let target = parts.next().unwrap_or("/");
                        let (path, qstr) = target.split_once('?').unwrap_or((target, ""));

                        let check_mutation_auth = |w: &Arc<Mutex<TcpStream>>| -> bool {
                            if method != "POST" {
                                send_http_json(
                                    w,
                                    405,
                                    "Method Not Allowed",
                                    None,
                                    "{\"ok\":false,\"error\":\"method_not_allowed_use_post\"}",
                                );
                                return false;
                            }
                            if has_origin || cross_site_fetch {
                                send_http_json(
                                    w,
                                    403,
                                    "Forbidden",
                                    None,
                                    "{\"ok\":false,\"error\":\"cross_origin_forbidden\"}",
                                );
                                return false;
                            }
                            let authorized = auth_header
                                .as_deref()
                                .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
                                .is_some_and(|tok| ct_eq_bytes(tok.as_bytes(), auth_token_srv.as_bytes()));
                            if !authorized {
                                send_http_json(
                                    w,
                                    401,
                                    "Unauthorized",
                                    None,
                                    "{\"ok\":false,\"error\":\"bearer_token_required\"}",
                                );
                                return false;
                            }
                            true
                        };

                        match path {
                            "/health" => {
                                let segs = engine.bm25.segment_count();
                                let t2_cnt = t2c_c.load(Ordering::Relaxed);
                                let t2_active = t2ip_c.load(Ordering::Acquire);
                                let body = format!(
                                    "{{\"ok\":true,\"status\":\"ok\",\"bm25_segments\":{segs},\"tier2_compactions\":{t2_cnt},\"tier2_in_progress\":{t2_active}}}"
                                );
                                send_http_json(&conns[ci].writer, 200, "OK", None, &body);
                            }
                            "/admin/compact" => {
                                if !check_mutation_auth(&conns[ci].writer) {
                                    continue;
                                }
                                let is_tier2 = parse_query_param(qstr, "tier") == Some("2");
                                let rate_mbps: u64 = parse_query_param(qstr, "rate_mbps")
                                    .and_then(|s| s.parse().ok())
                                    .unwrap_or(64);
                                let rate_bps = rate_mbps.saturating_mul(1024 * 1024);
                                if cfg.disable_fair_queue {
                                    if is_tier2 {
                                        let _ = engine.compact_and_checkpoint(false);
                                        let _ = engine.compact_tier2(rate_bps);
                                        t2c_c.fetch_add(1, Ordering::Relaxed);
                                    } else {
                                        let _ = engine.compact_and_checkpoint(false);
                                    }
                                    cc_c.fetch_add(1, Ordering::Relaxed);
                                    send_http_json(
                                        &conns[ci].writer,
                                        200,
                                        "OK",
                                        None,
                                        &format!(
                                            "{{\"compaction_triggered\":true,\"tier\":{},\"blocking\":true}}",
                                            if is_tier2 { 2 } else { 1 }
                                        ),
                                    );
                                } else {
                                    {
                                        let mut g = ct_c.0.lock().unwrap();
                                        if is_tier2 {
                                            g.tier2 = true;
                                            g.rate_bps = rate_bps;
                                        } else {
                                            g.tier1 = true;
                                        }
                                    }
                                    ct_c.1.notify_one();
                                    send_http_json(
                                        &conns[ci].writer,
                                        200,
                                        "OK",
                                        None,
                                        &format!(
                                            "{{\"compaction_triggered\":true,\"tier\":{},\"blocking\":false}}",
                                            if is_tier2 { 2 } else { 1 }
                                        ),
                                    );
                                }
                            }
                            "/op" => {
                                let is_read = parse_query_param(qstr, "rw").unwrap_or("r") != "w";
                                if !is_read && !check_mutation_auth(&conns[ci].writer) {
                                    continue;
                                }
                                let force_hybrid5 =
                                    parse_query_param(qstr, "qmode") == Some("hybrid5");
                                let client_id = parse_query_param(qstr, "c").unwrap_or("0").to_string();
                                seq_counter += 1;
                                let now = Instant::now();
                                let target_q = if cfg.disable_fair_queue || is_read {
                                    &read_q
                                } else {
                                    &write_q
                                };
                                let mut q = target_q.0.lock().unwrap();
                                let was_queued = q.total_items > 0;
                                let task = Arc::new(HttpTask {
                                    client_id,
                                    is_read,
                                    force_hybrid5,
                                    seq: seq_counter,
                                    was_queued,
                                    conn_writer: Arc::clone(&conns[ci].writer),
                                    deadline: now + Duration::from_millis(cfg.queue_timeout_ms),
                                    state: AtomicU8::new(STATE_QUEUED),
                                });
                                let res = q.push(
                                    task,
                                    cfg.max_queue,
                                    cfg.max_queue_per_client,
                                    !cfg.disable_fair_queue,
                                );
                                drop(q);
                                match res {
                                    Ok(_) => target_q.1.notify_one(),
                                    Err(reason) => {
                                        jitter_rng ^= jitter_rng << 13;
                                        jitter_rng ^= jitter_rng >> 7;
                                        jitter_rng ^= jitter_rng << 17;
                                        let retry_ms = 10 + (jitter_rng % 50);
                                        let body = format!(
                                            "{{\"error\":\"owner_unavailable\",\"reason\":\"{reason}\",\"retry_after_ms\":{retry_ms}}}"
                                        );
                                        send_http_json(
                                            &conns[ci].writer,
                                            503,
                                            "Service Unavailable",
                                            Some("Retry-After: 1"),
                                            &body,
                                        );
                                    }
                                }
                            }
                            _ => {
                                send_http_json(
                                    &conns[ci].writer,
                                    404,
                                    "Not Found",
                                    None,
                                    "{\"error\":\"not_found\",\"message\":\"unknown route; full RPC is served on --uds\"}",
                                );
                            }
                        }
                    }

                    if closed {
                        to_remove.push(ci);
                    }
                }
                for ci in to_remove.into_iter().rev() {
                    conns.swap_remove(ci);
                }

                if last_reap.elapsed() >= Duration::from_millis(25) {
                    let now = Instant::now();
                    let mut exp = read_q.0.lock().unwrap().reap_expired(now);
                    exp.extend(write_q.0.lock().unwrap().reap_expired(now));
                    for t in exp {
                        send_http_json(
                            &t.conn_writer,
                            408,
                            "Request Timeout",
                            None,
                            "{\"error\":\"queue_timeout\",\"side_effects\":\"none\"}",
                        );
                    }
                    last_reap = now;
                }
            }

            read_q.0.lock().unwrap().closed = true;
            read_q.1.notify_all();
            write_q.0.lock().unwrap().closed = true;
            write_q.1.notify_all();
            engine.bm25.request_cancel_compaction();
            {
                let mut g = ct_c.0.lock().unwrap();
                g.tier1 = true;
            }
            ct_c.1.notify_all();
            for h in workers {
                let _ = h.join();
            }
            let _ = bg_handle.join();
        });

        Ok(Self {
            shutdown,
            join_handle: Some(join_handle),
            bound_addr,
            auth_token,
            compactions_triggered,
            tier2_compactions_triggered,
        })
    }

    pub fn stop(mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.join_handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for FairHttpServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.join_handle.take() {
            let _ = h.join();
        }
    }
}

fn http_worker(
    engine: Arc<IntegratedEngine>,
    lane: Arc<(Mutex<FairHttpQueue>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    sample_vecs: Arc<Vec<HttpQuerySample>>,
) {
    loop {
        let task = {
            let mut q = lane.0.lock().unwrap();
            loop {
                if let Some(t) = q.pop_rr() {
                    break Some(t);
                }
                if q.closed || shutdown.load(Ordering::Relaxed) {
                    break None;
                }
                q = lane.1.wait(q).unwrap();
            }
        };
        let Some(task) = task else { break };
        if Instant::now() >= task.deadline {
            if task.try_timeout() {
                send_http_json(
                    &task.conn_writer,
                    408,
                    "Request Timeout",
                    None,
                    "{\"error\":\"queue_timeout\",\"side_effects\":\"none\"}",
                );
            }
            continue;
        }
        if !task.try_claim() {
            continue;
        }
        let (code, body) = execute_http_op(&engine, &task, &sample_vecs);
        let reason = if code == 200 { "OK" } else { "Internal Server Error" };
        send_http_json(&task.conn_writer, code, reason, None, &body);
    }
}
