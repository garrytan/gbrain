#![forbid(unsafe_code)]

use crate::engine::{IntegratedEngine, PutPageInput, QueryMode, QueryRequest, RrfCalibration};
use gbrain_contract::{
    DEFAULT_MAX_QUEUE, DEFAULT_MAX_QUEUE_BYTES, DEFAULT_MAX_QUEUE_PER_CLIENT,
    DEFAULT_QUEUE_TIMEOUT_MS, EdgeDeltaOp, LinkKind, PackedEdgeDelta,
};
use gbrain_meta_graph::{AclPolicyRule, EMB_READY};
use gbrain_vector::DIM;
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const STATE_QUEUED: u8 = 0;
const STATE_CLAIMED: u8 = 1;
const STATE_TIMED_OUT: u8 = 2;
const MAX_UDS_CONNS: usize = 1024;
const MAX_UDS_FRAME_BYTES: usize = 4 * 1024 * 1024;

fn is_privileged_admin_caller(caller_id: Option<&str>) -> bool {
    match caller_id {
        None => true,
        Some("__admin__") => true,
        Some(c) if c.starts_with("admin:") => true,
        Some(_) => false,
    }
}

#[derive(Debug, Clone)]
pub struct UdsServerConfig {
    pub socket_path: PathBuf,
    pub read_workers: usize,
    pub write_workers: usize,
    pub max_queue: usize,
    pub max_queue_per_client: usize,
    pub max_queue_bytes: usize,
    pub queue_timeout_ms: u64,
    pub background_compact_interval_ms: u64,
    /// W1 positive control: disables fair priority read lane & enables inline compaction lock!
    pub disable_fair_queue: bool,
}

impl UdsServerConfig {
    pub fn default_at(socket_path: impl AsRef<Path>) -> Self {
        Self {
            socket_path: socket_path.as_ref().to_path_buf(),
            read_workers: 12,
            write_workers: 8,
            max_queue: DEFAULT_MAX_QUEUE,
            max_queue_per_client: DEFAULT_MAX_QUEUE_PER_CLIENT,
            max_queue_bytes: DEFAULT_MAX_QUEUE_BYTES,
            queue_timeout_ms: DEFAULT_QUEUE_TIMEOUT_MS,
            background_compact_interval_ms: 4_000,
            disable_fair_queue: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireEdge {
    pub src_slot: u32,
    pub dst_slot: u32,
    pub kind: u8,
    pub remove: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WireBatchPage {
    #[serde(default)]
    pub dense_slot: Option<u32>,
    pub slug: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub page_type: Option<String>,
    #[serde(default)]
    pub acl_ref: Option<u32>,
    #[serde(default)]
    pub is_public_world: Option<bool>,
    #[serde(default)]
    pub vector: Option<Vec<f32>>,
    #[serde(default)]
    pub edges: Option<Vec<WireEdge>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UdsRequest {
    pub id: String,
    pub client_id: String,
    pub op: String,
    #[serde(default)]
    pub caller_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub vector: Option<Vec<f32>>,
    #[serde(default)]
    pub mode: Option<QueryMode>,
    #[serde(default)]
    pub top_k: Option<usize>,
    #[serde(default)]
    pub page_type: Option<String>,
    #[serde(default)]
    pub type_id: Option<u32>,
    #[serde(default)]
    pub source_id: Option<u32>,
    #[serde(default)]
    pub tag_id: Option<u32>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub dense_slot: Option<u32>,
    #[serde(default)]
    pub acl_ref: Option<u32>,
    #[serde(default)]
    pub is_public_world: Option<bool>,
    #[serde(default)]
    pub allowed_principals: Option<Vec<String>>,
    #[serde(default)]
    pub affected_slots: Option<Vec<u32>>,
    #[serde(default)]
    pub principal_id: Option<String>,
    #[serde(default)]
    pub edges: Option<Vec<WireEdge>>,
    #[serde(default)]
    pub claim_text: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub physical_purge: Option<bool>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub batch_pages: Option<Vec<WireBatchPage>>,
    #[serde(default)]
    pub v355_op: Option<serde_json::Value>,
    #[serde(default)]
    pub source_name: Option<String>,
}

impl UdsRequest {
    pub fn is_read_op(&self) -> bool {
        matches!(
            self.op.as_str(),
            "query"
                | "get_page"
                | "backlinks"
                | "write_request"
                | "stats"
                | "ping"
                | "is_fact_withdrawn"
                | "v355_get_page"
                | "v355_stats"
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UdsResponse {
    pub id: String,
    pub status: u16,
    pub side_effects: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct QueuedTask {
    req: UdsRequest,
    raw_bytes: usize,
    conn_writer: Arc<Mutex<UnixStream>>,
    enqueued_at: Instant,
    deadline: Instant,
    state: AtomicU8,
}

impl QueuedTask {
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

/// Fair round-robin per-client queue (bounded globally, per-client, and by total bytes).
struct FairLaneQueue {
    client_order: VecDeque<String>,
    per_client: HashMap<String, VecDeque<Arc<QueuedTask>>>,
    total_items: usize,
    total_bytes: usize,
    peak_depth: usize,
    closed: bool,
}

impl FairLaneQueue {
    fn new() -> Self {
        Self {
            client_order: VecDeque::new(),
            per_client: HashMap::new(),
            total_items: 0,
            total_bytes: 0,
            peak_depth: 0,
            closed: false,
        }
    }

    fn push(
        &mut self,
        task: Arc<QueuedTask>,
        max_queue: usize,
        max_per_client: usize,
        max_bytes: usize,
        enforce_fair_per_client: bool,
    ) -> Result<(), &'static str> {
        if self.total_items >= max_queue {
            return Err("global_queue_full");
        }
        if self.total_bytes + task.raw_bytes > max_bytes {
            return Err("queue_bytes_exceeded");
        }
        let cid = task.req.client_id.clone();
        let cq = self.per_client.entry(cid.clone()).or_default();
        if enforce_fair_per_client && cq.len() >= max_per_client {
            return Err("per_client_queue_full");
        }
        let raw_bytes = task.raw_bytes;
        let was_empty = cq.is_empty();
        cq.push_back(task);
        if was_empty {
            self.client_order.push_back(cid);
        }
        self.total_items += 1;
        self.total_bytes = self.total_bytes.saturating_add(raw_bytes);
        if self.total_items > self.peak_depth {
            self.peak_depth = self.total_items;
        }
        Ok(())
    }

    fn pop_round_robin(&mut self) -> Option<Arc<QueuedTask>> {
        while let Some(cid) = self.client_order.pop_front() {
            let mut remove_key = false;
            let mut popped = None;
            if let Some(q) = self.per_client.get_mut(&cid) {
                popped = q.pop_front();
                if q.is_empty() {
                    remove_key = true;
                } else {
                    self.client_order.push_back(cid.clone());
                }
            }
            if remove_key {
                self.per_client.remove(&cid);
            }
            if let Some(t) = popped {
                self.total_items = self.total_items.saturating_sub(1);
                self.total_bytes = self.total_bytes.saturating_sub(t.raw_bytes);
                return Some(t);
            }
        }
        None
    }

    /// Reaps any expired queued tasks atomically (`QUEUED -> TIMED_OUT`) and returns them for 408 replies.
    fn reap_expired(&mut self, now: Instant) -> Vec<Arc<QueuedTask>> {
        let mut expired = Vec::new();
        let mut empty_clients = Vec::new();
        for (cid, q) in self.per_client.iter_mut() {
            while let Some(front) = q.front() {
                if now >= front.deadline {
                    let t = q.pop_front().unwrap();
                    self.total_items = self.total_items.saturating_sub(1);
                    self.total_bytes = self.total_bytes.saturating_sub(t.raw_bytes);
                    if t.try_timeout() {
                        expired.push(t);
                    }
                } else {
                    break;
                }
            }
            if q.is_empty() {
                empty_clients.push(cid.clone());
            }
        }
        for c in empty_clients {
            self.per_client.remove(&c);
        }
        self.client_order
            .retain(|c| self.per_client.contains_key(c));
        expired
    }
}

#[derive(Debug, Default)]
pub struct UdsMetrics {
    pub accepted_reads: AtomicU64,
    pub accepted_writes: AtomicU64,
    pub rejected_503: AtomicU64,
    pub timed_out_408: AtomicU64,
    pub errors_500: AtomicU64,
    pub peak_read_queue: AtomicU64,
    pub peak_write_queue: AtomicU64,
    pub compactions_triggered: AtomicU64,
}

fn send_json_line(conn: &Arc<Mutex<UnixStream>>, resp: &UdsResponse) {
    if let Ok(mut line) = serde_json::to_vec(resp) {
        line.push(b'\n');
        if let Ok(mut stream) = conn.lock() {
            let mut off = 0_usize;
            let deadline = Instant::now() + Duration::from_secs(2);
            while off < line.len() {
                match stream.write(&line[off..]) {
                    Ok(0) => break,
                    Ok(n) => off += n,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_micros(100));
                    }
                    Err(_) => break,
                }
            }
        }
    }
}

fn caller_owns_member_subject(caller: &str, subject: &str) -> bool {
    let bare = caller.strip_prefix("member:").unwrap_or(caller);
    subject == format!("memory/members/{bare}") || subject == format!("memory/members/{caller}")
}

fn authorize_non_admin_fact_subject(
    engine: &IntegratedEngine,
    caller: &str,
    source_id: &str,
    subject: Option<&str>,
) -> Result<Option<u32>, String> {
    let Some(subj) = subject.filter(|s| !s.is_empty()) else {
        return Err("non-admin caller must provide an explicit authorized subject".into());
    };
    if subj == "*" {
        return Err("non-admin caller cannot target wildcard '*' subject".into());
    }
    if subj.starts_with("memory/members/") {
        if !caller_owns_member_subject(caller, subj) {
            return Err(format!(
                "caller {caller:?} cannot access another member's subject {subj:?}"
            ));
        }
        let slot = engine
            .meta
            .lookup_slug_in_source(source_id, subj)
            .ok()
            .flatten();
        return Ok(slot);
    }
    let snap = engine.snapshot();
    let allowed = engine
        .acl
        .allowed_pages(Some(caller), &engine.roaring, &snap)
        .map_err(|e| e.to_string())?;
    let Some(slot) = engine
        .meta
        .lookup_slug_in_source(source_id, subj)
        .ok()
        .flatten()
    else {
        return Err(format!(
            "caller {caller:?} cannot target unbacked/unknown subject {subj:?}"
        ));
    };
    if !allowed.contains(slot) {
        return Err(format!(
            "caller {caller:?} lacks ACL authority for subject {subj:?}"
        ));
    }
    Ok(Some(slot))
}

fn execute_request(engine: &IntegratedEngine, req: &UdsRequest) -> UdsResponse {
    let requires_admin = matches!(
        req.op.as_str(),
        "put" | "put_batch" | "delete" | "set_acl" | "grant_principal" | "revoke_grant" | "purge" | "compact"
    ) || (req.op == "retract_fact" && req.physical_purge.unwrap_or(false));
    if requires_admin && !is_privileged_admin_caller(req.caller_id.as_deref()) {
        return UdsResponse {
            id: req.id.clone(),
            status: 403,
            side_effects: "none".into(),
            retry_after_ms: None,
            data: None,
            error: Some(format!(
                "forbidden: caller {:?} lacks admin authority for op {}",
                req.caller_id, req.op
            )),
        };
    }
    match req.op.as_str() {
        "ping" => UdsResponse {
            id: req.id.clone(),
            status: 200,
            side_effects: "none".into(),
            retry_after_ms: None,
            data: Some(serde_json::json!({"pong": true, "lsn": engine.wal.durable_lsn().get()})),
            error: None,
        },
        "stats" => match engine.verify_integrity() {
            Ok(v) => UdsResponse {
                id: req.id.clone(),
                status: 200,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: Some(v),
                error: None,
            },
            Err(e) => UdsResponse {
                id: req.id.clone(),
                status: 500,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: None,
                error: Some(e.to_string()),
            },
        },
        "get_page" => {
            let key = req
                .slug
                .clone()
                .or_else(|| req.dense_slot.map(|s| s.to_string()))
                .unwrap_or_default();
            match engine.get_page(&key, req.caller_id.as_deref()) {
                Ok(Some(p)) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "found": true,
                        "dense_slot": p.dense_slot,
                        "page_id": p.page_id,
                        "slug": p.slug,
                        "title": p.title,
                        "body": p.body,
                        "body_len": p.body.len(),
                        "acl_ref": p.acl_ref,
                        "is_public_world": p.is_public_world,
                    })),
                    error: None,
                },
                Ok(None) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({"found": false})),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "backlinks" => {
            let slot = req.dense_slot.unwrap_or(0);
            match engine.backlinks(slot, None, req.caller_id.as_deref()) {
                Ok(edges) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "slot": slot,
                        "count": edges.len(),
                        "sample": edges.iter().take(16).map(|e| (e.neighbor, e.kind as u8)).collect::<Vec<_>>(),
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "query" => {
            let mut qvec: Option<[f32; DIM]> = None;
            if let Some(v) = &req.vector {
                if v.len() == DIM {
                    let mut arr = [0.0_f32; DIM];
                    arr.copy_from_slice(v);
                    qvec = Some(arr);
                } else {
                    return UdsResponse {
                        id: req.id.clone(),
                        status: 400,
                        side_effects: "none".into(),
                        retry_after_ms: None,
                        data: None,
                        error: Some(format!("expected {DIM}d vector, got {}", v.len())),
                    };
                }
            }
            let qreq = QueryRequest {
                text: req.text.clone(),
                vector: qvec,
                mode: req.mode.unwrap_or(QueryMode::Hybrid),
                top_k: req.top_k.unwrap_or(10),
                caller_id: req.caller_id.clone(),
                page_type: req.page_type.clone(),
                type_id: req.type_id,
                source_id: req.source_id,
                tag_id: req.tag_id,
                public_world_idf: req.caller_id.is_some(),
                use_graph_boost: true,
                parallel_hybrid: true,
                rrf: RrfCalibration::default(),
                nprobe_override: None,
                rerank_k_override: None,
                max_scan_threads_override: None,
            };
            match engine.query(&qreq) {
                Ok(res) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "lsn": res.snapshot_lsn.get(),
                        "used_exact_fallback": res.used_exact_vector_fallback,
                        "clusters_probed": res.clusters_probed,
                        "fp16_preads_delta": res.fp16_preads_delta,
                        "hits": res.hits,
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "put" => {
            let slug = req.slug.clone().unwrap_or_default();
            let title = req.title.clone().unwrap_or_else(|| slug.clone());
            let body = req.body.clone().unwrap_or_default();
            let page_type = req.page_type.clone().unwrap_or_else(|| "type-000".into());
            let acl_ref = req.acl_ref.unwrap_or(0);
            let is_public_world = req.is_public_world.unwrap_or(acl_ref == 0);
            let vec_bytes = req.vector.as_ref().and_then(|v| {
                if v.len() == DIM {
                    Some(gbrain_vector::encode_f32_slice_to_fp16(v))
                } else {
                    None
                }
            });
            let mut edge_deltas = Vec::new();
            if let Some(es) = &req.edges {
                for we in es {
                    let kind = match we.kind {
                        1 => LinkKind::WikiLink,
                        2 => LinkKind::Mention,
                        3 => LinkKind::RelatesTo,
                        4 => LinkKind::Supersedes,
                        _ => LinkKind::Other,
                    };
                    let op = if we.remove.unwrap_or(false) {
                        EdgeDeltaOp::Remove
                    } else {
                        EdgeDeltaOp::Add
                    };
                    edge_deltas.push(PackedEdgeDelta {
                        src_slot: we.src_slot,
                        dst_slot: we.dst_slot,
                        kind,
                        op,
                    });
                }
            }
            let inp = PutPageInput {
                dense_slot: req.dense_slot,
                page_id: None,
                source_id: "default".into(),
                slug,
                title,
                page_type,
                body: body.clone(),
                acl_ref,
                is_public_world,
                member_owner_id: None,
                chunks: vec![(0, 0, EMB_READY, body, vec_bytes)],
                edge_deltas,
                request_id: req.request_id.clone(),
            };
            match engine.put_page(inp) {
                Ok((slot, rec)) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "dense_slot": slot,
                        "lsn": rec.lsn.get(),
                        "batch_size": rec.batch_size,
                        "idempotent_replay": rec.idempotent_replay,
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 400,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "delete" => {
            let slot = req.dense_slot.unwrap_or(0);
            match engine.delete_page(slot, req.request_id.clone()) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({"dense_slot": slot, "lsn": rec.lsn.get()})),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "purge" => {
            let slot = req.dense_slot.unwrap_or(0);
            match engine.purge_page(slot, req.request_id.clone()) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({"purged_slot": slot, "lsn": rec.lsn.get()})),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "set_acl" => {
            let acl_ref = req.acl_ref.unwrap_or(1);
            let is_pub = req.is_public_world.unwrap_or(false);
            let allowed: BTreeSet<String> = req
                .allowed_principals
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
            let rule = AclPolicyRule {
                acl_ref,
                is_public_world: is_pub,
                allowed_principals: allowed,
            };
            let slots = req.affected_slots.clone().unwrap_or_default();
            match engine.update_policy(acl_ref, rule, slots) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "lsn": rec.lsn.get(),
                        "policy_epoch": rec.policy_epoch,
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "grant_principal" => {
            let principal = req.principal_id.clone().unwrap_or_default();
            let acl_ref = req.acl_ref.unwrap_or(0);
            match engine.grant_principal(&principal, acl_ref) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "lsn": rec.lsn.get(),
                        "caller_grant_epoch": rec.caller_grant_epoch,
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "revoke_grant" => {
            let principal = req.principal_id.clone().unwrap_or_default();
            match engine.revoke_grant(&principal, None) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({
                        "lsn": rec.lsn.get(),
                        "caller_grant_epoch": rec.caller_grant_epoch,
                    })),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "put_batch" => {
            let pages = req.batch_pages.clone().unwrap_or_default();
            let mut inputs = Vec::with_capacity(pages.len());
            for bp in pages {
                let title = bp.title.unwrap_or_else(|| bp.slug.clone());
                let body = bp.body.unwrap_or_default();
                let page_type = bp.page_type.unwrap_or_else(|| "type-000".into());
                let acl_ref = bp.acl_ref.unwrap_or(0);
                let is_public_world = bp.is_public_world.unwrap_or(acl_ref == 0);
                let vec_bytes = bp.vector.as_ref().and_then(|v| {
                    if v.len() == DIM {
                        Some(gbrain_vector::encode_f32_slice_to_fp16(v))
                    } else {
                        None
                    }
                });
                let mut edge_deltas = Vec::new();
                if let Some(es) = &bp.edges {
                    for we in es {
                        let kind = match we.kind {
                            1 => LinkKind::WikiLink,
                            2 => LinkKind::Mention,
                            3 => LinkKind::RelatesTo,
                            4 => LinkKind::Supersedes,
                            _ => LinkKind::Other,
                        };
                        let op = if we.remove.unwrap_or(false) {
                            EdgeDeltaOp::Remove
                        } else {
                            EdgeDeltaOp::Add
                        };
                        edge_deltas.push(PackedEdgeDelta {
                            src_slot: we.src_slot,
                            dst_slot: we.dst_slot,
                            kind,
                            op,
                        });
                    }
                }
                inputs.push(PutPageInput {
                    dense_slot: bp.dense_slot,
                    page_id: None,
                    source_id: "default".into(),
                    slug: bp.slug,
                    title,
                    page_type,
                    body: body.clone(),
                    acl_ref,
                    is_public_world,
                    member_owner_id: None,
                    chunks: vec![(0, 0, EMB_READY, body, vec_bytes)],
                    edge_deltas,
                    request_id: None,
                });
            }
            match engine.put_pages_batch(inputs) {
                Ok(results) => {
                    let rows: Vec<serde_json::Value> = results
                        .into_iter()
                        .map(|(slot, lsn)| serde_json::json!({"dense_slot": slot, "lsn": lsn}))
                        .collect();
                    UdsResponse {
                        id: req.id.clone(),
                        status: 200,
                        side_effects: "committed".into(),
                        retry_after_ms: None,
                        data: Some(serde_json::json!({"count": rows.len(), "results": rows})),
                        error: None,
                    }
                }
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 400,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "assert_fact" => {
            let source_id = req.source_name.as_deref().unwrap_or("default");
            let target_slug = req.slug.clone().or_else(|| req.subject.clone());
            if let Some(caller) = req.caller_id.as_deref()
                && !is_privileged_admin_caller(Some(caller))
            {
                let auth_subject = target_slug.as_deref().or(req.subject.as_deref());
                if let Err(msg) =
                    authorize_non_admin_fact_subject(engine, caller, source_id, auth_subject)
                {
                    return UdsResponse {
                        id: req.id.clone(),
                        status: 403,
                        side_effects: "none".into(),
                        retry_after_ms: None,
                        data: None,
                        error: Some(format!("forbidden: {msg}")),
                    };
                }
            }
            let claim = req.claim_text.clone().unwrap_or_default();
            let aid = req.dense_slot.map(u64::from).unwrap_or_else(|| {
                let ts = crate::engine::now_us();
                ts.max(1) as u64
            });
            match engine.assert_fact(
                aid,
                source_id,
                req.subject.clone(),
                target_slug,
                &claim,
                req.request_id.clone(),
            ) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({"fact_id": aid, "lsn": rec.lsn.get()})),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 400,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "is_fact_withdrawn" => {
            let source_id = req.source_name.as_deref().unwrap_or("default");
            let claim = req.claim_text.clone().unwrap_or_default();
            let snap = engine.snapshot();
            let withdrawn = if let Some(caller) = req.caller_id.as_deref()
                && !is_privileged_admin_caller(Some(caller))
            {
                let origin_slot = match authorize_non_admin_fact_subject(
                    engine,
                    caller,
                    source_id,
                    req.subject.as_deref(),
                ) {
                    Ok(slot) => slot,
                    Err(msg) => {
                        return UdsResponse {
                            id: req.id.clone(),
                            status: 403,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some(format!("forbidden: {msg}")),
                        };
                    }
                };
                match engine.acl.allowed_pages(Some(caller), &engine.roaring, &snap) {
                    Ok(allowed) => engine.facts.is_claim_withdrawn_scoped(
                        source_id,
                        req.subject.as_deref(),
                        origin_slot,
                        &claim,
                        &snap,
                        Some(&allowed),
                    ),
                    Err(e) => {
                        return UdsResponse {
                            id: req.id.clone(),
                            status: 500,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some(e.to_string()),
                        };
                    }
                }
            } else {
                engine
                    .facts
                    .is_claim_withdrawn(source_id, req.subject.as_deref(), &claim, &snap)
            };
            UdsResponse {
                id: req.id.clone(),
                status: 200,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: Some(serde_json::json!({"withdrawn": withdrawn})),
                error: None,
            }
        }
        "retract_fact" => {
            let source_id = req.source_name.as_deref().unwrap_or("default");
            if let Some(caller) = req.caller_id.as_deref()
                && !is_privileged_admin_caller(Some(caller))
                && let Err(msg) = authorize_non_admin_fact_subject(
                    engine,
                    caller,
                    source_id,
                    req.subject.as_deref(),
                )
            {
                return UdsResponse {
                    id: req.id.clone(),
                    status: 403,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(format!("forbidden: {msg}")),
                };
            }
            let claim = req.claim_text.clone().unwrap_or_default();
            let purge = req.physical_purge.unwrap_or(false);
            match engine.retract_fact(
                source_id,
                req.subject.clone(),
                &claim,
                purge,
                req.request_id.clone(),
            ) {
                Ok(rec) => UdsResponse {
                    id: req.id.clone(),
                    status: 200,
                    side_effects: "committed".into(),
                    retry_after_ms: None,
                    data: Some(serde_json::json!({"lsn": rec.lsn.get(), "purged": purge})),
                    error: None,
                },
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 500,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(e.to_string()),
                },
            }
        }
        "write_request" => {
            let rid = req.request_id.clone().unwrap_or_default();
            let rec = engine.get_write_request(&rid);
            UdsResponse {
                id: req.id.clone(),
                status: 200,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: serde_json::to_value(rec).ok(),
                error: None,
            }
        }
        "v355_op" => {
            let Some(raw_val) = req.v355_op.clone() else {
                return UdsResponse {
                    id: req.id.clone(),
                    status: 400,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some("missing v355_op payload".into()),
                };
            };
            let parsed: Result<crate::v355_state::V355MutationOp, _> =
                serde_json::from_value(raw_val);
            match parsed {
                Err(e) => UdsResponse {
                    id: req.id.clone(),
                    status: 400,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some(format!("invalid v355_op: {e}")),
                },
                Ok(mut_op) => {
                    if let Some(caller) = req.caller_id.as_deref()
                        && !is_privileged_admin_caller(Some(caller))
                        && let Err(msg) = engine.v355.check_non_admin_caller_mutation(caller, &mut_op)
                    {
                        return UdsResponse {
                            id: req.id.clone(),
                            status: 403,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some(format!("forbidden: {msg}")),
                        };
                    }
                    match engine.apply_v355_op(mut_op, req.request_id.clone()) {
                    Ok((res, lsn, replay)) => UdsResponse {
                        id: req.id.clone(),
                        status: 200,
                        side_effects: if replay { "idempotent_replay" } else { "committed" }.into(),
                        retry_after_ms: None,
                        data: Some(serde_json::json!({
                            "lsn": lsn,
                            "idempotent_replay": replay,
                            "result": res,
                        })),
                        error: None,
                    },
                    Err(e) => {
                        let msg = e.to_string();
                        let status = if msg.contains("revision_conflict") { 409 } else { 400 };
                        UdsResponse {
                            id: req.id.clone(),
                            status,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some(msg),
                        }
                    }
                }
                }
            }
        }
        "v355_get_page" => {
            let src = req.source_name.as_deref().unwrap_or("default");
            let slug = req.slug.as_deref().unwrap_or_default();
            let mut page = engine.v355.get_page(src, slug);
            if let Some(p) = page.as_ref() {
                if p.deleted_at.is_some() {
                    page = None;
                } else if let Some(caller) = req.caller_id.as_deref()
                    && !is_privileged_admin_caller(Some(caller))
                    && !engine.v355.can_caller_read_page(caller, p)
                {
                    page = None;
                }
            }
            UdsResponse {
                id: req.id.clone(),
                status: 200,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: Some(serde_json::json!({
                    "found": page.is_some(),
                    "page": page,
                })),
                error: None,
            }
        }
        "v355_stats" => UdsResponse {
            id: req.id.clone(),
            status: 200,
            side_effects: "none".into(),
            retry_after_ms: None,
            data: Some(engine.v355.stats()),
            error: None,
        },
        "compact" => match engine.compact_and_checkpoint(false) {
            Ok((mgen, lsn)) => UdsResponse {
                id: req.id.clone(),
                status: 200,
                side_effects: "committed".into(),
                retry_after_ms: None,
                data: Some(serde_json::json!({"manifest_gen": mgen, "checkpoint_lsn": lsn.get()})),
                error: None,
            },
            Err(e) => UdsResponse {
                id: req.id.clone(),
                status: 500,
                side_effects: "none".into(),
                retry_after_ms: None,
                data: None,
                error: Some(e.to_string()),
            },
        },
        other => UdsResponse {
            id: req.id.clone(),
            status: 400,
            side_effects: "none".into(),
            retry_after_ms: None,
            data: None,
            error: Some(format!("capability_unsupported: unknown op {other}")),
        },
    }
}

/// Zero-Tokio `rustix::event::poll` Fair Open-Loop UDS Reactor Server!
pub struct FairUdsServer {
    shutdown: Arc<AtomicBool>,
    pub metrics: Arc<UdsMetrics>,
    join_handle: Option<std::thread::JoinHandle<()>>,
    socket_path: PathBuf,
}

impl FairUdsServer {
    pub fn start(engine: Arc<IntegratedEngine>, cfg: UdsServerConfig) -> io::Result<Self> {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let _ = std::fs::remove_file(&cfg.socket_path);
        if let Some(parent) = cfg.socket_path.parent()
            && !parent.as_os_str().is_empty()
            && !parent.exists()
        {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)?;
        }
        let listener = UnixListener::bind(&cfg.socket_path)?;
        if let Err(e) = std::fs::set_permissions(
            &cfg.socket_path,
            std::fs::Permissions::from_mode(0o600),
        ) {
            let _ = std::fs::remove_file(&cfg.socket_path);
            return Err(e);
        }
        listener.set_nonblocking(true)?;

        // W1 positive control toggles inline locking compaction
        engine.bm25.set_inline_compaction_bug(cfg.disable_fair_queue);

        let shutdown = Arc::new(AtomicBool::new(false));
        let metrics = Arc::new(UdsMetrics::default());

        let read_q = Arc::new((Mutex::new(FairLaneQueue::new()), Condvar::new()));
        let write_q = Arc::new((Mutex::new(FairLaneQueue::new()), Condvar::new()));

        let shutdown_c = Arc::clone(&shutdown);
        let metrics_c = Arc::clone(&metrics);
        let socket_path = cfg.socket_path.clone();

        let join_handle = std::thread::spawn(move || {
            let mut worker_handles = Vec::new();

            if cfg.disable_fair_queue {
                // W1 Positive Control: NO priority read lane, tiny 2-worker shared serialized queue!
                for _ in 0..2 {
                    let eng = Arc::clone(&engine);
                    let rq = Arc::clone(&read_q);
                    let sh = Arc::clone(&shutdown_c);
                    let m = Arc::clone(&metrics_c);
                    worker_handles.push(std::thread::spawn(move || {
                        worker_loop(eng, rq, sh, m);
                    }));
                }
            } else {
                // Priority Read Lane workers (never starved by writers or compaction!)
                for _ in 0..cfg.read_workers.max(1) {
                    let eng = Arc::clone(&engine);
                    let rq = Arc::clone(&read_q);
                    let sh = Arc::clone(&shutdown_c);
                    let m = Arc::clone(&metrics_c);
                    worker_handles.push(std::thread::spawn(move || {
                        worker_loop(eng, rq, sh, m);
                    }));
                }
                // Fair Token-Bucket Writer Lane workers
                for _ in 0..cfg.write_workers.max(1) {
                    let eng = Arc::clone(&engine);
                    let wq = Arc::clone(&write_q);
                    let sh = Arc::clone(&shutdown_c);
                    let m = Arc::clone(&metrics_c);
                    worker_handles.push(std::thread::spawn(move || {
                        worker_loop(eng, wq, sh, m);
                    }));
                }
            }

            // Background zero-freeze compaction worker
            let bg_handle = if cfg.background_compact_interval_ms > 0 {
                let eng = Arc::clone(&engine);
                let sh = Arc::clone(&shutdown_c);
                let m = Arc::clone(&metrics_c);
                let iv = Duration::from_millis(cfg.background_compact_interval_ms);
                Some(std::thread::spawn(move || {
                    let mut last = Instant::now();
                    while !sh.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(100));
                        if last.elapsed() >= iv && eng.bm25.l0_chunk_count() > 0 {
                            let _ = eng.compact_and_checkpoint(false);
                            m.compactions_triggered.fetch_add(1, Ordering::Relaxed);
                            last = Instant::now();
                        }
                    }
                }))
            } else {
                None
            };

            // Single-reactor `rustix::event::poll` loop accepting & reading non-blocking UDS streams
            struct ConnState {
                reader: UnixStream,
                writer: Arc<Mutex<UnixStream>>,
                buf: Vec<u8>,
            }
            let mut conns: Vec<ConnState> = Vec::new();
            let mut jitter_rng: u64 = 0x517cc1b727220a95;
            let mut last_reap = Instant::now();

            while !shutdown_c.load(Ordering::Relaxed) {
                let revents: Vec<PollFlags> = {
                    let mut fds: Vec<PollFd<'_>> = Vec::with_capacity(1 + conns.len());
                    fds.push(PollFd::new(&listener, PollFlags::IN));
                    for c in &conns {
                        fds.push(PollFd::new(&c.reader, PollFlags::IN));
                    }
                    let ts = Timespec {
                        tv_sec: 0,
                        tv_nsec: 5_000_000, // 5 ms poll tick
                    };
                    let _ = poll(&mut fds, Some(&ts));
                    fds.iter().map(|f| f.revents()).collect()
                };

                // 1. Accept any new non-blocking connections
                if revents[0].contains(PollFlags::IN) {
                    loop {
                        match listener.accept() {
                            Ok((stream, _)) => {
                                if conns.len() >= MAX_UDS_CONNS {
                                    let _ = stream.set_nonblocking(true);
                                    let w = Arc::new(Mutex::new(stream));
                                    let resp = UdsResponse {
                                        id: String::new(),
                                        status: 503,
                                        side_effects: "none".into(),
                                        retry_after_ms: Some(50),
                                        data: None,
                                        error: Some("backpressure: too_many_connections".into()),
                                    };
                                    send_json_line(&w, &resp);
                                    continue;
                                }
                                // Keep O_NONBLOCK=true on the shared open file description!
                                // (Clearing O_NONBLOCK on dup'd w_clone would make reader block!)
                                let _ = stream.set_nonblocking(true);
                                if let Ok(w_clone) = stream.try_clone() {
                                    conns.push(ConnState {
                                        reader: stream,
                                        writer: Arc::new(Mutex::new(w_clone)),
                                        buf: Vec::with_capacity(4096),
                                    });
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(_) => break,
                        }
                    }
                }

                // 2. Read available lines from ready connections
                let mut to_remove: Vec<usize> = Vec::new();
                let mut tmp = [0_u8; 8192];
                #[allow(clippy::needless_range_loop)]
                for ci in 0..conns.len() {
                    let rev = revents
                        .get(ci + 1)
                        .copied()
                        .unwrap_or(PollFlags::empty());
                    if rev.contains(PollFlags::ERR) || rev.contains(PollFlags::NVAL) {
                        to_remove.push(ci);
                        continue;
                    }
                    if !rev.contains(PollFlags::IN) && !rev.contains(PollFlags::HUP) {
                        continue;
                    }
                    let mut closed = false;
                    let mut oversized_frame = false;
                    loop {
                        match conns[ci].reader.read(&mut tmp) {
                            Ok(0) => {
                                closed = true;
                                break;
                            }
                            Ok(n) => {
                                if conns[ci].buf.len().saturating_add(n) > MAX_UDS_FRAME_BYTES {
                                    oversized_frame = true;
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
                    if oversized_frame {
                        let resp = UdsResponse {
                            id: String::new(),
                            status: 413,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some("frame_too_large: exceeded max UDS line buffer".into()),
                        };
                        send_json_line(&conns[ci].writer, &resp);
                        conns[ci].buf.clear();
                    }

                    // Extract complete newline-delimited JSON requests
                    while let Some(nl) = conns[ci].buf.iter().position(|&b| b == b'\n') {
                        let line: Vec<u8> = conns[ci].buf.drain(..=nl).collect();
                        let raw_len = line.len();
                        let trimmed = line.strip_suffix(b"\n").unwrap_or(&line);
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_slice::<UdsRequest>(trimmed) {
                            Ok(req) => {
                                let is_read = req.is_read_op();
                                let now = Instant::now();
                                let task = Arc::new(QueuedTask {
                                    req,
                                    raw_bytes: raw_len,
                                    conn_writer: Arc::clone(&conns[ci].writer),
                                    enqueued_at: now,
                                    deadline: now + Duration::from_millis(cfg.queue_timeout_ms),
                                    state: AtomicU8::new(STATE_QUEUED),
                                });

                                let (target_q, is_read_lane) = if cfg.disable_fair_queue || is_read {
                                    (&read_q, true)
                                } else {
                                    (&write_q, false)
                                };

                                let push_res = {
                                    let mut q = target_q.0.lock().unwrap();
                                    let r = q.push(
                                        Arc::clone(&task),
                                        cfg.max_queue,
                                        cfg.max_queue_per_client,
                                        cfg.max_queue_bytes,
                                        !cfg.disable_fair_queue,
                                    );
                                    if r.is_ok() {
                                        if is_read_lane {
                                            metrics_c.peak_read_queue.fetch_max(
                                                q.total_items as u64,
                                                Ordering::Relaxed,
                                            );
                                        } else {
                                            metrics_c.peak_write_queue.fetch_max(
                                                q.total_items as u64,
                                                Ordering::Relaxed,
                                            );
                                        }
                                    }
                                    r
                                };

                                match push_res {
                                    Ok(()) => {
                                        if is_read {
                                            metrics_c.accepted_reads.fetch_add(1, Ordering::Relaxed);
                                        } else {
                                            metrics_c.accepted_writes.fetch_add(1, Ordering::Relaxed);
                                        }
                                        target_q.1.notify_one();
                                    }
                                    Err(reason) => {
                                        metrics_c.rejected_503.fetch_add(1, Ordering::Relaxed);
                                        jitter_rng ^= jitter_rng << 13;
                                        jitter_rng ^= jitter_rng >> 7;
                                        jitter_rng ^= jitter_rng << 17;
                                        let retry_ms = 5 + (jitter_rng % 45);
                                        let resp = UdsResponse {
                                            id: task.req.id.clone(),
                                            status: 503,
                                            side_effects: "none".into(),
                                            retry_after_ms: Some(retry_ms),
                                            data: None,
                                            error: Some(format!("backpressure: {reason}")),
                                        };
                                        send_json_line(&task.conn_writer, &resp);
                                    }
                                }
                            }
                            Err(e) => {
                                let resp = UdsResponse {
                                    id: String::new(),
                                    status: 400,
                                    side_effects: "none".into(),
                                    retry_after_ms: None,
                                    data: None,
                                    error: Some(format!("bad_json: {e}")),
                                };
                                send_json_line(&conns[ci].writer, &resp);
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

                // 3. Periodically reap timed-out queued tasks -> 408 Timeout (`side_effects: none`)
                if last_reap.elapsed() >= Duration::from_millis(25) {
                    let now = Instant::now();
                    let mut expired = read_q.0.lock().unwrap().reap_expired(now);
                    expired.extend(write_q.0.lock().unwrap().reap_expired(now));
                    for t in expired {
                        metrics_c.timed_out_408.fetch_add(1, Ordering::Relaxed);
                        let resp = UdsResponse {
                            id: t.req.id.clone(),
                            status: 408,
                            side_effects: "none".into(),
                            retry_after_ms: None,
                            data: None,
                            error: Some("queue_timeout: not_started".into()),
                        };
                        send_json_line(&t.conn_writer, &resp);
                    }
                    last_reap = now;
                }
            }

            // Graceful shutdown
            read_q.0.lock().unwrap().closed = true;
            read_q.1.notify_all();
            write_q.0.lock().unwrap().closed = true;
            write_q.1.notify_all();
            for h in worker_handles {
                let _ = h.join();
            }
            if let Some(bg) = bg_handle {
                let _ = bg.join();
            }
        });

        Ok(Self {
            shutdown,
            metrics,
            join_handle: Some(join_handle),
            socket_path,
        })
    }

    pub fn stop(mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.join_handle.take() {
            let _ = h.join();
        }
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

impl Drop for FairUdsServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.join_handle.take() {
            let _ = h.join();
        }
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

fn worker_loop(
    engine: Arc<IntegratedEngine>,
    lane: Arc<(Mutex<FairLaneQueue>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    metrics: Arc<UdsMetrics>,
) {
    loop {
        let task = {
            let mut q = lane.0.lock().unwrap();
            loop {
                if let Some(t) = q.pop_round_robin() {
                    break Some(t);
                }
                if q.closed || shutdown.load(Ordering::Relaxed) {
                    break None;
                }
                q = lane.1.wait(q).unwrap();
            }
        };
        let Some(task) = task else {
            break;
        };
        if Instant::now() >= task.deadline {
            if task.try_timeout() {
                metrics.timed_out_408.fetch_add(1, Ordering::Relaxed);
                let resp = UdsResponse {
                    id: task.req.id.clone(),
                    status: 408,
                    side_effects: "none".into(),
                    retry_after_ms: None,
                    data: None,
                    error: Some("queue_timeout: not_started".into()),
                };
                send_json_line(&task.conn_writer, &resp);
            }
            continue;
        }
        if !task.try_claim() {
            continue;
        }
        let _wait = task.enqueued_at.elapsed();
        let resp = execute_request(&engine, &task.req);
        if resp.status >= 500 {
            metrics.errors_500.fetch_add(1, Ordering::Relaxed);
        }
        send_json_line(&task.conn_writer, &resp);
    }
}

/// Simple synchronous JSON-over-UDS client for CLI commands and benchmarks.
pub struct UdsClient {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
}

impl UdsClient {
    pub fn connect(sock: impl AsRef<Path>) -> io::Result<Self> {
        Self::connect_with_timeout(sock, Duration::from_secs(10))
    }

    pub fn connect_with_timeout(sock: impl AsRef<Path>, timeout: Duration) -> io::Result<Self> {
        let stream = UnixStream::connect(sock)?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let r_clone = stream.try_clone()?;
        Ok(Self {
            writer: stream,
            reader: BufReader::new(r_clone),
        })
    }

    pub fn call(&mut self, req: &UdsRequest) -> io::Result<UdsResponse> {
        let mut line = serde_json::to_vec(req).map_err(|e| io::Error::other(e.to_string()))?;
        line.push(b'\n');
        self.writer.write_all(&line)?;
        self.writer.flush()?;
        let mut resp_line = String::new();
        let n = self.reader.read_line(&mut resp_line)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "UDS closed"));
        }
        serde_json::from_str(&resp_line)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
    }
}
