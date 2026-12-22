#![forbid(unsafe_code)]

use crate::codec::{decode_ops, encode_op, encode_ops};
use sha2::{Digest, Sha256};
use crate::fs::trigger_failpoint;
use gbrain_contract::{
    CheckpointState, ContractError, CrashFailpoint, DEFAULT_GROUP_COMMIT_MAX_OPS,
    DEFAULT_MAX_WAL_RETAIN_BYTES, DEFAULT_WAL_SEGMENT_BYTES, DerivedViewKind, DowngradeToV1Receipt,
    DurableFs, Lsn, SEGMENT_MANIFEST_VERSION, STORE_FORMAT_MAGIC_V1, STORE_FORMAT_VERSION,
    STORE_FORMAT_VERSION_V1, StoreFormatV2Meta, WAL_BATCH_FLAG_ATOMIC_TX,
    WAL_BATCH_FLAG_TX_BOUNDARIES, WAL_BATCH_HEADER_BYTES,
    WAL_BATCH_TRAILER_BYTES, WAL_FLAG_PREALLOCATED, WAL_SEGMENT_HEADER_BYTES, WAL_VERSION,
    WalAclPolicyOverride, WalBatchHeader, WalConsumerKind,
    WalConsumerSlot, WalConsumerState, WalOp, WalPolicyOverride, WalSegmentHeader, WalSegmentInfo,
    WalTailMask, WalWithdrawalEntry, WriteRequestReceiptV2, WriteRequestStatus, crc32c,
    enforce_wal_retention_cap,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FORMAT_META_PATH: &str = "format.meta";
const POISON_MARKER_PATH: &str = "poison.marker";
const WAL_DIR: &str = "wal";
const IDEMPOTENCY_RECEIPTS_PATH: &str = "wal/idempotency_receipts.json";
const ACL_POLICY_STATE_PATH: &str = "wal/acl_policy_state.json";
const MAX_RETAINED_CHECKPOINTED_RECEIPTS: usize = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct PersistedAclPolicy {
    lsn: Lsn,
    is_public_world: bool,
}

pub fn now_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct WalConfig {
    pub segment_bytes: u64,
    pub max_wal_retain_bytes: u64,
    pub gc_max_wait_ms: u64,
    pub gc_max_ops: usize,
    pub preallocate: bool,
    pub read_only: bool,
}

impl Default for WalConfig {
    fn default() -> Self {
        Self {
            segment_bytes: DEFAULT_WAL_SEGMENT_BYTES,
            max_wal_retain_bytes: DEFAULT_MAX_WAL_RETAIN_BYTES,
            gc_max_wait_ms: 2,
            gc_max_ops: DEFAULT_GROUP_COMMIT_MAX_OPS,
            preallocate: true,
            read_only: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum WalError {
    Contract(ContractError),
    Io(String),
    InvalidOp(String),
    OutcomeUnknown {
        request_id: Option<String>,
        reason: String,
    },
    IdempotencyConflict(String),
    Poisoned(String),
}

impl fmt::Display for WalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Contract(e) => write!(f, "{e}"),
            Self::Io(m) => write!(f, "io_error: {m}"),
            Self::InvalidOp(m) => write!(f, "invalid_op: {m}"),
            Self::OutcomeUnknown { request_id, reason } => write!(
                f,
                "owner_unavailable(reason=outcome_unknown, request_id={request_id:?}): {reason}"
            ),
            Self::IdempotencyConflict(m) => write!(f, "idempotency_conflict: {m}"),
            Self::Poisoned(m) => write!(f, "rust_next_kernel_poisoned: {m}"),
        }
    }
}

impl std::error::Error for WalError {}

impl From<ContractError> for WalError {
    fn from(e: ContractError) -> Self {
        Self::Contract(e)
    }
}

impl From<io::Error> for WalError {
    fn from(e: io::Error) -> Self {
        Self::Io(e.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct CommitReceipt {
    pub lsn: Lsn,
    pub policy_epoch: u64,
    pub caller_grant_epoch: u64,
    pub batch_size: usize,
    pub idempotent_replay: bool,
}

#[derive(Debug, Clone)]
pub struct BatchSubmitResult {
    pub receipts: Vec<Result<CommitReceipt, WalError>>,
}

#[derive(Debug, Clone)]
pub struct WalRecoveredState {
    pub format_meta: StoreFormatV2Meta,
    pub durable_lsn: Lsn,
    pub checkpoint_lsn: Lsn,
    pub policy_epoch: u64,
    pub caller_grant_epoch: u64,
    pub recovered_ops: Vec<(Lsn, WalOp)>,
    pub torn_tail_fenced: bool,
    pub segments_scanned: usize,
}

enum WaiterState {
    Waiting,
    PromotedLeader,
    Completed(Result<CommitReceipt, WalError>),
}

struct PendingWaiter {
    ops: Vec<WalOp>,
    state: Mutex<WaiterState>,
    cvar: Condvar,
}

impl PendingWaiter {
    fn new(ops: Vec<WalOp>) -> Arc<Self> {
        Arc::new(Self {
            ops,
            state: Mutex::new(WaiterState::Waiting),
            cvar: Condvar::new(),
        })
    }

    fn complete(&self, res: Result<CommitReceipt, WalError>) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *g = WaiterState::Completed(res);
        self.cvar.notify_one();
    }

    fn complete_if_pending(&self, res: Result<CommitReceipt, WalError>) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*g, WaiterState::Completed(_)) {
            *g = WaiterState::Completed(res);
            self.cvar.notify_one();
        }
    }

    fn promote_to_leader(&self) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, WaiterState::Waiting) {
            *g = WaiterState::PromotedLeader;
            self.cvar.notify_one();
        }
    }

    fn is_completed(&self) -> bool {
        let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        matches!(*g, WaiterState::Completed(_))
    }

    fn wait_or_take_leadership(&self) -> Option<Result<CommitReceipt, WalError>> {
        let mut g = self.state.lock().unwrap();
        loop {
            match std::mem::replace(&mut *g, WaiterState::Waiting) {
                WaiterState::Completed(res) => return Some(res),
                WaiterState::PromotedLeader => return None,
                WaiterState::Waiting => {
                    g = self.cvar.wait(g).unwrap();
                }
            }
        }
    }

    fn wait(&self) -> Result<CommitReceipt, WalError> {
        let mut g = self.state.lock().unwrap();
        loop {
            match std::mem::replace(&mut *g, WaiterState::Waiting) {
                WaiterState::Completed(res) => return res,
                other => {
                    *g = other;
                    g = self.cvar.wait(g).unwrap();
                }
            }
        }
    }
}

struct GroupQueue {
    pending: VecDeque<Arc<PendingWaiter>>,
    flushing: bool,
    last_batch_len: usize,
    last_commit_at: Option<Instant>,
}

/// Immutable persistent batch node in the uncheckpointed WAL tail chain.
/// Enables O(1) snapshot sharing across uncheckpointed write bursts without deep-cloning prior ops.
struct TailBatchNode {
    prev: Option<Arc<TailBatchNode>>,
    ops: Arc<[Arc<(Lsn, WalOp)>]>,
    min_lsn: Lsn,
    max_lsn: Lsn,
    total_len: usize,
}

impl TailBatchNode {
    fn push_onto(
        prev: Option<Arc<TailBatchNode>>,
        ops: Vec<Arc<(Lsn, WalOp)>>,
    ) -> Option<Arc<TailBatchNode>> {
        if ops.is_empty() {
            return prev;
        }
        let min_lsn = ops.first().unwrap().0;
        let max_lsn = ops.last().unwrap().0;
        let prev_len = prev.as_ref().map_or(0, |n| n.total_len);
        let total_len = prev_len + ops.len();
        Some(Arc::new(Self {
            prev,
            ops: Arc::from(ops),
            min_lsn,
            max_lsn,
            total_len,
        }))
    }

    fn collect_all_arcs(head: &Option<Arc<TailBatchNode>>) -> Vec<Arc<(Lsn, WalOp)>> {
        let Some(top) = head else {
            return Vec::new();
        };
        let mut nodes: Vec<&TailBatchNode> = Vec::new();
        let mut cur: Option<&TailBatchNode> = Some(top.as_ref());
        while let Some(n) = cur {
            nodes.push(n);
            cur = n.prev.as_deref();
        }
        let mut out = Vec::with_capacity(top.total_len);
        for n in nodes.into_iter().rev() {
            out.extend(n.ops.iter().map(Arc::clone));
        }
        out
    }

    fn collect_after_arcs(
        head: &Option<Arc<TailBatchNode>>,
        after_lsn: Lsn,
    ) -> Vec<Arc<(Lsn, WalOp)>> {
        let mut nodes: Vec<&TailBatchNode> = Vec::new();
        let mut cur: Option<&TailBatchNode> = head.as_deref();
        while let Some(n) = cur {
            if n.max_lsn <= after_lsn {
                break;
            }
            nodes.push(n);
            cur = n.prev.as_deref();
        }
        let mut out = Vec::new();
        for n in nodes.into_iter().rev() {
            if n.min_lsn > after_lsn {
                out.extend(n.ops.iter().map(Arc::clone));
            } else {
                for entry in n.ops.iter() {
                    if entry.0 > after_lsn {
                        out.push(Arc::clone(entry));
                    }
                }
            }
        }
        out
    }
}

impl Drop for TailBatchNode {
    fn drop(&mut self) {
        let mut cur = self.prev.take();
        while let Some(node) = cur {
            match Arc::try_unwrap(node) {
                Ok(mut inner) => cur = inner.prev.take(),
                Err(_) => break,
            }
        }
    }
}

struct WalCore {
    format_meta: StoreFormatV2Meta,
    segments: Vec<WalSegmentInfo>,
    active_segment_id: u64,
    active_offset: u64,
    durable_lsn: Lsn,
    checkpoint_lsn: Lsn,
    policy_epoch: u64,
    caller_grant_epoch: u64,
    wal_tail_mask: WalTailMask,
    checkpoint_acl_policies: BTreeMap<u32, PersistedAclPolicy>,
    known_acl_policies: BTreeMap<u32, PersistedAclPolicy>,
    published_base_mask: Arc<WalTailMask>,
    published_base_known_acl: Arc<BTreeMap<u32, PersistedAclPolicy>>,
    published_base_lsn: Lsn,
    ops_since_base_mask: usize,
    tail_head: Option<Arc<TailBatchNode>>,
    idempotency: HashMap<String, WriteRequestReceiptV2>,
    consumers: Vec<WalConsumerSlot>,
    poisoned: Option<String>,
    downgraded: bool,
    total_batches_committed: u64,
    total_ops_committed: u64,
    total_wal_bytes_written: u64,
}

impl WalCore {
    fn tail_len(&self) -> usize {
        self.tail_head.as_ref().map_or(0, |n| n.total_len)
    }

    fn reset_published_base_mask(&mut self) {
        self.published_base_mask = Arc::new(self.wal_tail_mask.clone());
        self.published_base_known_acl = Arc::new(self.known_acl_policies.clone());
        self.published_base_lsn = self.durable_lsn;
        self.ops_since_base_mask = 0;
    }

    fn refresh_published_base_mask_if_needed(&mut self) {
        let threshold = 64_usize.max(self.tail_len() / 4);
        if self.ops_since_base_mask >= threshold {
            self.reset_published_base_mask();
        }
    }
}

/// Shared immutable slice of tail `(Lsn, WalOp)` entries returned by WAL snapshots.
pub type SharedTailOps = Arc<[Arc<(Lsn, WalOp)>]>;

/// Atomic read-snapshot tuple of WAL coordinates, Arc-shared tail mask, and Arc-shared tail ops.
pub type WalTailSnapshot = (Lsn, Lsn, u64, u64, Arc<WalTailMask>, SharedTailOps);

struct PublishedWalSnapshot {
    checkpoint_lsn: Lsn,
    durable_lsn: Lsn,
    policy_epoch: u64,
    caller_grant_epoch: u64,
    base_mask: Arc<WalTailMask>,
    base_known_acl: Arc<BTreeMap<u32, PersistedAclPolicy>>,
    base_lsn: Lsn,
    tail_head: Option<Arc<TailBatchNode>>,
    materialized_mask: OnceLock<Arc<WalTailMask>>,
    materialized_tail_ops: OnceLock<SharedTailOps>,
}

impl PublishedWalSnapshot {
    fn wal_tail_mask(&self) -> Arc<WalTailMask> {
        if self.base_lsn >= self.durable_lsn {
            return Arc::clone(&self.base_mask);
        }
        Arc::clone(self.materialized_mask.get_or_init(|| {
            let mut mask = (*self.base_mask).clone();
            let mut known = (*self.base_known_acl).clone();
            let suffix = TailBatchNode::collect_after_arcs(&self.tail_head, self.base_lsn);
            for entry in suffix {
                apply_op_to_tail_mask(&mut mask, &mut known, entry.0, &entry.1);
            }
            Arc::new(mask)
        }))
    }

    fn tail_ops_arc(&self) -> SharedTailOps {
        Arc::clone(
            self.materialized_tail_ops
                .get_or_init(|| Arc::from(TailBatchNode::collect_all_arcs(&self.tail_head))),
        )
    }
}

pub struct WalEngine {
    fs: Arc<dyn DurableFs>,
    cfg: WalConfig,
    core: Mutex<WalCore>,
    published_snap: RwLock<Arc<PublishedWalSnapshot>>,
    durable_lsn_atomic: AtomicU64,
    downgraded_atomic: AtomicBool,
    queue: Mutex<GroupQueue>,
    queue_cv: Condvar,
}

fn downgraded_v1_error() -> WalError {
    WalError::Contract(ContractError::UnsupportedVersion {
        found: STORE_FORMAT_VERSION_V1,
        expected: STORE_FORMAT_VERSION,
    })
}

fn seg_rel_path(segment_id: u64) -> PathBuf {
    PathBuf::from(format!("{WAL_DIR}/wal-{segment_id:020}.log"))
}

fn parse_seg_id(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("wal-")?.strip_suffix(".log")?;
    rest.parse::<u64>().ok()
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn canonical_op_payload_sha256(op: &WalOp) -> String {
    let mut normalized = op.clone();
    match &mut normalized {
        WalOp::PutPage {
            request_id,
            payload_sha256,
            ..
        } => {
            *request_id = None;
            *payload_sha256 = None;
        }
        WalOp::DeletePage {
            deleted_at_us,
            request_id,
            ..
        } => {
            *deleted_at_us = 0;
            *request_id = None;
        }
        WalOp::PurgePage {
            purged_at_us,
            request_id,
            ..
        } => {
            *purged_at_us = 0;
            *request_id = None;
        }
        WalOp::MutateEdgesPacked { request_id, .. } => {
            *request_id = None;
        }
        WalOp::AssertStructuredFact { record, request_id } => {
            record.recorded_at_us = 0;
            *request_id = None;
        }
        WalOp::AddSupersedesEdge { edge, request_id } => {
            edge.recorded_at_us = 0;
            *request_id = None;
        }
        WalOp::WithdrawFact {
            withdrawn_at_us,
            request_id,
            ..
        } => {
            *withdrawn_at_us = 0;
            *request_id = None;
        }
        WalOp::PurgeFact {
            purged_at_us,
            request_id,
            ..
        } => {
            *purged_at_us = 0;
            *request_id = None;
        }
        WalOp::V355Mutation { request_id, .. } => {
            *request_id = None;
        }
        WalOp::UpdatePolicy {
            new_policy_epoch, ..
        } => {
            *new_policy_epoch = 0;
        }
        WalOp::RevokeGrant {
            new_caller_grant_epoch,
            revoked_at_us,
            ..
        } => {
            *new_caller_grant_epoch = 0;
            *revoked_at_us = 0;
        }
        WalOp::GrantPrincipal {
            new_caller_grant_epoch,
            granted_at_us,
            ..
        } => {
            *new_caller_grant_epoch = 0;
            *granted_at_us = 0;
        }
        _ => {}
    }
    let mut buf = Vec::with_capacity(256);
    encode_op(&normalized, &mut buf);
    hex_sha256(&buf)
}

fn canonical_tx_fingerprint(ops: &[WalOp]) -> String {
    let mut buf = Vec::with_capacity(64 + ops.len() * 80);
    buf.extend_from_slice(&(ops.len() as u64).to_le_bytes());
    for (idx, op) in ops.iter().enumerate() {
        buf.extend_from_slice(&(idx as u64).to_le_bytes());
        if let WalOp::PutPage {
            payload_sha256: Some(explicit),
            ..
        } = op
        {
            buf.push(1);
            let eb = explicit.as_bytes();
            buf.extend_from_slice(&(eb.len() as u32).to_le_bytes());
            buf.extend_from_slice(eb);
        } else {
            buf.push(0);
        }
        let op_hash = canonical_op_payload_sha256(op);
        let hb = op_hash.as_bytes();
        buf.extend_from_slice(&(hb.len() as u32).to_le_bytes());
        buf.extend_from_slice(hb);
    }
    format!("tx:{}", hex_sha256(&buf))
}

fn op_request_id_and_hash(op: &WalOp) -> (Option<&str>, Option<String>) {
    match op {
        WalOp::PutPage {
            request_id,
            payload_sha256,
            ..
        } => match request_id.as_deref() {
            Some(rid) => {
                let canon = canonical_op_payload_sha256(op);
                let h = match payload_sha256 {
                    Some(explicit) => format!("explicit:{explicit}:canon:{canon}"),
                    None => canon,
                };
                (Some(rid), Some(h))
            }
            None => (None, None),
        },
        WalOp::DeletePage { request_id, .. }
        | WalOp::PurgePage { request_id, .. }
        | WalOp::MutateEdgesPacked { request_id, .. }
        | WalOp::AssertStructuredFact { request_id, .. }
        | WalOp::AddSupersedesEdge { request_id, .. }
        | WalOp::WithdrawFact { request_id, .. }
        | WalOp::PurgeFact { request_id, .. }
        | WalOp::V355Mutation { request_id, .. } => match request_id.as_deref() {
            Some(rid) => (Some(rid), Some(canonical_op_payload_sha256(op))),
            None => (None, None),
        },
        WalOp::UpdatePolicy { .. }
        | WalOp::RevokeGrant { .. }
        | WalOp::GrantPrincipal { .. }
        | WalOp::UpsertVectorChunk { .. }
        | WalOp::RecordCompletenessCheckpoint { .. }
        | WalOp::CheckpointMarker { .. } => (None, None),
    }
}

pub fn validate_wal_op(op: &WalOp) -> Result<(), WalError> {
    match op {
        WalOp::PutPage {
            slug,
            source_id,
            page_id,
            edge_deltas,
            ..
        } => {
            if slug.is_empty()
                || slug.contains("..")
                || slug.starts_with('/')
                || slug.contains('\\')
                || slug.contains('\0')
            {
                return Err(WalError::InvalidOp("slug must be non-empty and clean".into()));
            }
            if source_id.is_empty() {
                return Err(WalError::InvalidOp("source_id must be non-empty".into()));
            }
            if *page_id == 0 || *page_id > gbrain_contract::MAX_SAFE_INT {
                return Err(WalError::InvalidOp("page_id out of 1..=MAX_SAFE_INT".into()));
            }
            for e in edge_deltas {
                if e.kind == gbrain_contract::LinkKind::Supersedes && e.src_slot == e.dst_slot {
                    return Err(WalError::InvalidOp(
                        "supersedes self-loop rejected at write time".into(),
                    ));
                }
            }
            Ok(())
        }
        WalOp::AddSupersedesEdge { edge, .. } => {
            if edge.newer_fact_id == edge.older_fact_id {
                return Err(WalError::InvalidOp(
                    "supersedes edge self-loop rejected".into(),
                ));
            }
            Ok(())
        }
        WalOp::MutateEdgesPacked { deltas, .. } => {
            for e in deltas {
                if e.kind == gbrain_contract::LinkKind::Supersedes && e.src_slot == e.dst_slot {
                    return Err(WalError::InvalidOp(
                        "supersedes self-loop rejected at write time".into(),
                    ));
                }
            }
            Ok(())
        }
        WalOp::AssertStructuredFact { record, .. } => {
            if record.assertion_id == 0 || record.assertion_id > gbrain_contract::MAX_SAFE_INT {
                return Err(WalError::InvalidOp("assertion_id out of range".into()));
            }
            if record.supersedes == Some(record.assertion_id) {
                return Err(WalError::InvalidOp("assertion supersedes self".into()));
            }
            if let (Some(from_us), Some(until_us)) = (record.valid_from_us, record.valid_until_us)
                && until_us <= from_us
            {
                return Err(WalError::InvalidOp(
                    "assertion valid_until_us must be strictly greater than valid_from_us".into(),
                ));
            }
            record.completeness.validate()?;
            Ok(())
        }
        WalOp::RecordCompletenessCheckpoint { header, .. } => {
            header.validate()?;
            Ok(())
        }
        WalOp::GrantPrincipal { principal_id, .. } => {
            if principal_id.is_empty() {
                return Err(WalError::InvalidOp("principal_id must be non-empty".into()));
            }
            Ok(())
        }
        WalOp::RevokeGrant {
            principal_id,
            revoked_rule_id,
            ..
        } => {
            if principal_id.is_empty() {
                return Err(WalError::InvalidOp("principal_id must be non-empty".into()));
            }
            if let Some(rule_id) = revoked_rule_id
                && rule_id.parse::<u32>().is_err()
            {
                return Err(WalError::InvalidOp(format!(
                    "revoked_rule_id must be a numeric u32 acl_ref, got '{rule_id}'"
                )));
            }
            Ok(())
        }
        WalOp::UpsertVectorChunk {
            vector_bytes: Some(bytes),
            ..
        } => {
            if bytes.len() != 1024 * 2 {
                return Err(WalError::InvalidOp(format!(
                    "mismatched vector byte length {} (expected 2048 for 1024d FP16)",
                    bytes.len()
                )));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn record_known_acl_policy(
    known: &mut BTreeMap<u32, PersistedAclPolicy>,
    lsn: Lsn,
    op: &WalOp,
) {
    if let WalOp::UpdatePolicy {
        acl_ref,
        is_public_world,
        affected_slots,
        ..
    } = op
        && (*acl_ref != 0 || !*is_public_world || affected_slots.is_empty())
        && known.get(acl_ref).is_none_or(|prev| lsn >= prev.lsn)
    {
        known.insert(
            *acl_ref,
            PersistedAclPolicy {
                lsn,
                is_public_world: *is_public_world,
            },
        );
    }
}

fn apply_op_to_tail_mask(
    mask: &mut WalTailMask,
    known_acl_policies: &mut BTreeMap<u32, PersistedAclPolicy>,
    lsn: Lsn,
    op: &WalOp,
) {
    match op {
        WalOp::PutPage {
            dense_slot,
            acl_ref,
            is_public_world,
            edge_deltas,
            ..
        } => {
            mask.deleted_or_purged_slots.remove(dense_slot);
            mask.shadowed_slots.insert(*dense_slot, lsn);
            let clamped_by_tail = mask
                .acl_policy_overrides
                .get(acl_ref)
                .is_none_or(|a| a.is_public_world);
            let clamped_by_known = known_acl_policies
                .get(acl_ref)
                .is_none_or(|a| a.is_public_world);
            let effective_public = *is_public_world && clamped_by_tail && clamped_by_known;
            mask.policy_overrides.insert(
                *dense_slot,
                WalPolicyOverride {
                    acl_ref: *acl_ref,
                    is_public_world: effective_public,
                    lsn,
                },
            );
            mask.edge_deltas.extend_from_slice(edge_deltas);
        }
        WalOp::DeletePage { dense_slot, .. } | WalOp::PurgePage { dense_slot, .. } => {
            mask.deleted_or_purged_slots.insert(*dense_slot);
            mask.shadowed_slots.insert(*dense_slot, lsn);
            mask.policy_overrides.remove(dense_slot);
            mask.edge_deltas.retain(|ed| {
                ed.op == gbrain_contract::EdgeDeltaOp::Remove
                    || (ed.src_slot != *dense_slot && ed.dst_slot != *dense_slot)
            });
        }
        WalOp::UpdatePolicy {
            acl_ref,
            policy_json,
            is_public_world,
            affected_slots,
            ..
        } => {
            record_known_acl_policy(known_acl_policies, lsn, op);
            if *acl_ref != 0 || !*is_public_world || affected_slots.is_empty() {
                mask.acl_policy_overrides.insert(
                    *acl_ref,
                    WalAclPolicyOverride {
                        policy_json: policy_json.clone(),
                        is_public_world: *is_public_world,
                        lsn,
                    },
                );
            }
            if *acl_ref != 0 || !*is_public_world {
                for ov in mask.policy_overrides.values_mut() {
                    if ov.acl_ref == *acl_ref {
                        ov.is_public_world = *is_public_world;
                        ov.lsn = lsn;
                    }
                }
            }
            let clamped_by_tail = mask
                .acl_policy_overrides
                .get(acl_ref)
                .is_none_or(|a| a.is_public_world);
            let clamped_by_known = known_acl_policies
                .get(acl_ref)
                .is_none_or(|a| a.is_public_world);
            let effective_public = *is_public_world && clamped_by_tail && clamped_by_known;
            for &slot in affected_slots {
                mask.policy_overrides.insert(
                    slot,
                    WalPolicyOverride {
                        acl_ref: *acl_ref,
                        is_public_world: effective_public,
                        lsn,
                    },
                );
            }
        }
        WalOp::RevokeGrant {
            principal_id,
            revoked_rule_id,
            new_caller_grant_epoch,
            ..
        } => {
            let alias = if let Some(bare) = principal_id.strip_prefix("member:") {
                bare.to_string()
            } else {
                format!("member:{principal_id}")
            };
            match revoked_rule_id.as_deref() {
                None => {
                    mask.revoked_principals
                        .insert(principal_id.clone(), *new_caller_grant_epoch);
                    mask.revoked_principals
                        .insert(alias.clone(), *new_caller_grant_epoch);
                    mask.revoked_rule_grants
                        .retain(|(p, _), _| p != principal_id && p != &alias);
                    mask.regranted_rule_grants
                        .retain(|(p, _), _| p != principal_id && p != &alias);
                }
                Some(s) => {
                    if let Ok(rule_ref) = s.parse::<u32>() {
                        mask.revoked_rule_grants
                            .insert((principal_id.clone(), rule_ref), *new_caller_grant_epoch);
                        mask.revoked_rule_grants
                            .insert((alias.clone(), rule_ref), *new_caller_grant_epoch);
                        mask.regranted_rule_grants
                            .remove(&(principal_id.clone(), rule_ref));
                        mask.regranted_rule_grants.remove(&(alias, rule_ref));
                    } else {
                        mask.revoked_principals
                            .insert(principal_id.clone(), *new_caller_grant_epoch);
                        mask.revoked_principals
                            .insert(alias.clone(), *new_caller_grant_epoch);
                        mask.regranted_rule_grants
                            .retain(|(p, _), _| p != principal_id && p != &alias);
                    }
                }
            }
        }
        WalOp::GrantPrincipal {
            principal_id,
            acl_ref,
            new_caller_grant_epoch,
            ..
        } => {
            let alias = if let Some(bare) = principal_id.strip_prefix("member:") {
                bare.to_string()
            } else {
                format!("member:{principal_id}")
            };
            // NEVER clear mask.revoked_principals on a single-rule grant; preserve any prior
            // blanket revocation for all other checkpointed rules and record only this acl_ref
            // in regranted_rule_grants at the newer epoch.
            mask.revoked_rule_grants
                .remove(&(principal_id.clone(), *acl_ref));
            mask.revoked_rule_grants.remove(&(alias.clone(), *acl_ref));
            mask.regranted_rule_grants
                .insert((principal_id.clone(), *acl_ref), *new_caller_grant_epoch);
            mask.regranted_rule_grants
                .insert((alias, *acl_ref), *new_caller_grant_epoch);
        }
        WalOp::MutateEdgesPacked { deltas, .. } => {
            mask.edge_deltas.extend_from_slice(deltas);
        }
        WalOp::WithdrawFact {
            source_id,
            subject,
            fingerprint_v2,
            fingerprint_v1,
            legacy_prefix_16hex,
            ..
        } => {
            mask.fact_tombstones.push(WalWithdrawalEntry {
                source_id: source_id.clone(),
                subject: subject.clone(),
                fingerprint_v2: *fingerprint_v2,
                fingerprint_v1: Some(*fingerprint_v1),
                legacy_prefix_16hex: legacy_prefix_16hex.clone(),
                is_purge: false,
                lsn,
            });
        }
        WalOp::PurgeFact {
            source_id,
            subject,
            fingerprint_v2,
            fingerprint_v1,
            legacy_prefix_16hex,
            ..
        } => {
            mask.fact_tombstones.push(WalWithdrawalEntry {
                source_id: source_id.clone(),
                subject: subject.clone(),
                fingerprint_v2: *fingerprint_v2,
                fingerprint_v1: *fingerprint_v1,
                legacy_prefix_16hex: legacy_prefix_16hex.clone(),
                is_purge: true,
                lsn,
            });
        }
        _ => {}
    }
}

/// Builds a committed idempotency receipt preserving transaction-specific `tx_last_lsn`
/// for multi-op atomic transactions and per-op `op_lsn` for standalone operations.
fn build_tx_receipt(
    request_id: &str,
    op_hash: Option<String>,
    tx_fp: Option<&str>,
    op_lsn: Lsn,
    tx_last_lsn: Lsn,
    committed_at_us: i64,
) -> WriteRequestReceiptV2 {
    let (receipt_lsn, effective_hash) = match tx_fp {
        Some(fp) => (tx_last_lsn, Some(fp.to_string())),
        None => (op_lsn, op_hash),
    };
    WriteRequestReceiptV2 {
        request_id: request_id.to_string(),
        status: WriteRequestStatus::Committed,
        epoch: Some(receipt_lsn.get()),
        lsn: Some(receipt_lsn),
        checkpoint_state: Some(CheckpointState::WalDurable),
        payload_sha256: effective_hash,
        committed_at_us: Some(committed_at_us),
    }
}

/// Applies ONE durably-synced live transaction's ops into `WalCore`, computing its exact
/// transaction-specific `tx_last_lsn` internally so grouped commits can never flatten waiter LSNs
/// to the outer batch's ending LSN.
fn apply_committed_tx_ops(
    core: &mut WalCore,
    first_lsn: Lsn,
    tx_ops: impl ExactSizeIterator<Item = WalOp>,
    tx_fp: Option<&str>,
    committed_at_us: i64,
    out_tail_entries: &mut Vec<Arc<(Lsn, WalOp)>>,
) -> Lsn {
    let count = tx_ops.len();
    debug_assert!(count > 0);
    let tx_last_lsn = Lsn(first_lsn.get() + count as u64 - 1);
    for (i, op) in tx_ops.enumerate() {
        let op_lsn = Lsn(first_lsn.get() + i as u64);
        {
            let WalCore {
                ref mut wal_tail_mask,
                ref mut known_acl_policies,
                ..
            } = *core;
            apply_op_to_tail_mask(wal_tail_mask, known_acl_policies, op_lsn, &op);
        }
        let (req_id, hash) = op_request_id_and_hash(&op);
        if let Some(rid) = req_id {
            core.idempotency.insert(
                rid.to_string(),
                build_tx_receipt(rid, hash, tx_fp, op_lsn, tx_last_lsn, committed_at_us),
            );
        }
        out_tail_entries.push(Arc::new((op_lsn, op)));
        core.ops_since_base_mask += 1;
    }
    tx_last_lsn
}

impl WalEngine {
    fn load_idempotency_receipts(
        fs: &dyn DurableFs,
    ) -> Result<(HashMap<String, WriteRequestReceiptV2>, bool), WalError> {
        let p = Path::new(IDEMPOTENCY_RECEIPTS_PATH);
        let raw = match fs.read_all(p) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((HashMap::new(), false)),
            Err(e) => return Err(WalError::Io(e.to_string())),
        };
        let map: HashMap<String, WriteRequestReceiptV2> = serde_json::from_slice(&raw).map_err(
            |_| WalError::Contract(ContractError::CorruptHeader("corrupt WAL idempotency_receipts.json")),
        )?;
        Ok((map, true))
    }

    fn persist_idempotency_receipts(
        fs: &dyn DurableFs,
        map: &HashMap<String, WriteRequestReceiptV2>,
    ) -> Result<(), WalError> {
        static NEXT_IDEM_TMP_SEQ: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(1);
        let bytes = serde_json::to_vec(map)
            .map_err(|e| WalError::Io(format!("serialize idempotency_receipts: {e}")))?;
        let seq = NEXT_IDEM_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp_str = format!("wal/idempotency_receipts.json.tmp.{}.{seq}", std::process::id());
        let tmp = Path::new(&tmp_str);
        let target = Path::new(IDEMPOTENCY_RECEIPTS_PATH);
        let _ = fs.remove_file(tmp);
        let res = (|| -> Result<(), WalError> {
            fs.write_at(tmp, 0, &bytes)?;
            fs.full_sync_file(tmp)?;
            fs.atomic_rename(tmp, target)?;
            fs.sync_dir(Path::new(WAL_DIR))?;
            Ok(())
        })();
        if res.is_err() {
            let _ = fs.remove_file(tmp);
        }
        res
    }

    fn prune_bounded_checkpointed_receipts(
        idempotency: &mut HashMap<String, WriteRequestReceiptV2>,
    ) {
        if idempotency.len() <= MAX_RETAINED_CHECKPOINTED_RECEIPTS {
            return;
        }
        let excess = idempotency.len() - MAX_RETAINED_CHECKPOINTED_RECEIPTS;
        let mut by_tx_lsn: BTreeMap<u64, Vec<String>> = BTreeMap::new();
        for (k, r) in idempotency.iter() {
            if r.checkpoint_state == Some(CheckpointState::Checkpointed) {
                by_tx_lsn
                    .entry(r.lsn.map_or(0, Lsn::get))
                    .or_default()
                    .push(k.clone());
            }
        }
        let mut removed = 0_usize;
        for (_, keys) in by_tx_lsn {
            if removed >= excess {
                break;
            }
            for k in keys {
                if idempotency.remove(&k).is_some() {
                    removed += 1;
                }
            }
        }
    }

    fn load_acl_policy_state(
        fs: &dyn DurableFs,
    ) -> Result<(BTreeMap<u32, PersistedAclPolicy>, bool), WalError> {
        let p = Path::new(ACL_POLICY_STATE_PATH);
        let raw = match fs.read_all(p) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((BTreeMap::new(), false)),
            Err(e) => return Err(WalError::Io(e.to_string())),
        };
        let map: BTreeMap<u32, PersistedAclPolicy> = serde_json::from_slice(&raw)
            .map_err(|_| WalError::Contract(ContractError::CorruptHeader("corrupt WAL acl_policy_state.json")))?;
        Ok((map, true))
    }

    fn persist_acl_policy_state(
        fs: &dyn DurableFs,
        map: &BTreeMap<u32, PersistedAclPolicy>,
    ) -> Result<(), WalError> {
        let bytes = serde_json::to_vec(map)
            .map_err(|e| WalError::Io(format!("serialize acl_policy_state: {e}")))?;
        fs.write_atomic_0600(Path::new(ACL_POLICY_STATE_PATH), &bytes)?;
        Ok(())
    }

    pub fn open_or_create(
        fs: Arc<dyn DurableFs>,
        cfg: WalConfig,
        store_uuid: [u8; 16],
    ) -> Result<(Arc<Self>, WalRecoveredState), WalError> {
        if cfg.gc_max_ops == 0 {
            return Err(WalError::InvalidOp("WalConfig::gc_max_ops must be >= 1".into()));
        }
        let min_seg = (WAL_SEGMENT_HEADER_BYTES + WAL_BATCH_HEADER_BYTES + WAL_BATCH_TRAILER_BYTES) as u64;
        if cfg.segment_bytes < min_seg {
            return Err(WalError::InvalidOp(format!(
                "WalConfig::segment_bytes ({}) must be >= {min_seg}",
                cfg.segment_bytes
            )));
        }

        let meta_path = Path::new(FORMAT_META_PATH);
        let poison_path = Path::new(POISON_MARKER_PATH);
        match fs.read_all(poison_path) {
            Ok(bytes) => {
                let reason = String::from_utf8(bytes)
                    .unwrap_or_else(|_| "poison.marker present".into());
                return Err(WalError::Poisoned(reason));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(WalError::Poisoned(format!(
                    "unreadable poison.marker (fail-closed): {e}"
                )));
            }
        }

        let (format_meta, format_existed) = match fs.read_all(meta_path) {
            Ok(raw) => (StoreFormatV2Meta::decode(&raw)?, true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if cfg.read_only {
                    return Err(WalError::Io("format.meta missing in read_only mode".into()));
                }
                let meta = StoreFormatV2Meta {
                    format_version: STORE_FORMAT_VERSION,
                    segment_manifest_version: SEGMENT_MANIFEST_VERSION,
                    store_uuid,
                    created_at_us: now_us(),
                    upgraded_from_v1_at_us: 0,
                    withdrawal_backfill_completed: true,
                };
                (meta, false)
            }
            Err(e) => return Err(WalError::Io(e.to_string())),
        };

        if !cfg.read_only {
            // Durably publish the wal/ directory entry in store root BEFORE acknowledging any WAL writes.
            fs.sync_dir(Path::new(WAL_DIR))?;
            fs.sync_dir(Path::new(""))?;
        }
        let wal_entries = fs.list_dir(Path::new(WAL_DIR))?;
        if !cfg.read_only {
            let mut cleaned_tmp = false;
            for name in &wal_entries {
                if name.starts_with("wal-tmp-") && name.ends_with(".log") {
                    let _ = fs.remove_file(&Path::new(WAL_DIR).join(name));
                    cleaned_tmp = true;
                }
            }
            if cleaned_tmp {
                let _ = fs.sync_dir(Path::new(WAL_DIR));
            }
        }
        let mut has_non_seg_wal_sidecar = false;
        let mut seg_ids: Vec<u64> = Vec::new();
        for name in wal_entries {
            if let Some(sid) = parse_seg_id(&name) {
                seg_ids.push(sid);
            } else if !(name.starts_with("wal-tmp-") && name.ends_with(".log")) {
                has_non_seg_wal_sidecar = true;
            }
        }
        seg_ids.sort_unstable();
        let mut max_existing_seg_id = seg_ids.iter().copied().max().unwrap_or(0);

        let mut durable_lsn = Lsn::ZERO;
        let mut checkpoint_lsn = Lsn::ZERO;
        let mut policy_epoch = 0_u64;
        let mut caller_grant_epoch = 0_u64;
        let mut recovered_ops: Vec<(Lsn, WalOp)> = Vec::new();
        let mut segments: Vec<WalSegmentInfo> = Vec::new();
        let (mut idempotency, idempotency_receipts_existed) =
            Self::load_idempotency_receipts(fs.as_ref())?;
        let (mut checkpoint_acl_policies, acl_policy_state_existed) =
            Self::load_acl_policy_state(fs.as_ref())?;
        let max_persisted_receipt_lsn = idempotency
            .values()
            .filter_map(|r| r.lsn)
            .max()
            .unwrap_or(Lsn::ZERO);
        let max_persisted_policy_lsn = checkpoint_acl_policies
            .values()
            .map(|p| p.lsn)
            .max()
            .unwrap_or(Lsn::ZERO);
        let min_persisted_lsn = max_persisted_receipt_lsn.max(max_persisted_policy_lsn);
        let mut torn_tail_fenced = false;
        let mut pending_zero_tail: Option<(PathBuf, usize, usize)> = None;
        let mut pending_last_frame: Option<(PathBuf, usize, Vec<u8>)> = None;
        let mut active_segment_id = 0_u64;
        let mut active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
        let mut first_seg_base_lsn: Option<Lsn> = None;

        // Interrupted brand-new store initialization recovery: format.meta is written strictly AFTER
        // creating initial wal-000001.log. If power failed in that window, wal-000001.log is the
        // sole file in wal/, carries a valid base_lsn=1 header, has zero acknowledged frames
        // (all-zero body), and zero sidecars exist. Cleanly discard that empty orphan segment so
        // fresh initialization completes; fail closed on any non-empty segment or sidecar.
        if !format_existed && !seg_ids.is_empty() {
            let mut recovered_empty_init = false;
            if seg_ids.as_slice() == [1]
                && !idempotency_receipts_existed
                && !acl_policy_state_existed
                && !has_non_seg_wal_sidecar
            {
                let rel1 = seg_rel_path(1);
                let data1 = fs.read_all(&rel1)?;
                if data1.len() >= WAL_SEGMENT_HEADER_BYTES {
                    let hdr_arr: [u8; WAL_SEGMENT_HEADER_BYTES] = data1
                        [0..WAL_SEGMENT_HEADER_BYTES]
                        .try_into()
                        .unwrap();
                    if let Ok(sh1) = WalSegmentHeader::decode(&hdr_arr)
                        && sh1.segment_id == 1
                        && sh1.base_lsn == Lsn(1)
                        && ((sh1.flags & WAL_FLAG_PREALLOCATED) == 0
                            || (data1.len() as u64) >= sh1.segment_size_bytes)
                        && data1[WAL_SEGMENT_HEADER_BYTES..].iter().all(|&b| b == 0)
                    {
                        fs.remove_file(&rel1)?;
                        fs.sync_dir(Path::new(WAL_DIR))?;
                        seg_ids.clear();
                        max_existing_seg_id = 0;
                        recovered_empty_init = true;
                    }
                }
            }
            if !recovered_empty_init {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "format.meta missing while WAL segments exist",
                )));
            }
        }

        let total_segs = seg_ids.len();
        if total_segs == 0 && !idempotency.is_empty() {
            return Err(WalError::Contract(ContractError::CorruptHeader(
                "WAL segments missing while persisted idempotency receipts exist",
            )));
        }
        if total_segs == 0 && format_existed {
            return Err(WalError::Contract(ContractError::CorruptHeader(
                "WAL segments missing for existing format.meta",
            )));
        }
        for (idx, seg_id) in seg_ids.iter().copied().enumerate() {
            let is_last_seg = idx + 1 == total_segs;
            let rel = seg_rel_path(seg_id);
            let data = fs.read_all(&rel)?;
            // Every published wal-*.log carries an atomically renamed, fsynced 64-byte header
            // (and format.meta is published strictly after initial segment 1), so a truncated or
            // invalid segment header always indicates storage corruption and fails closed.
            if data.len() < WAL_SEGMENT_HEADER_BYTES {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "truncated WAL segment",
                )));
            }
            let hdr_arr: [u8; WAL_SEGMENT_HEADER_BYTES] = data[0..WAL_SEGMENT_HEADER_BYTES]
                .try_into()
                .unwrap();
            let sh = WalSegmentHeader::decode(&hdr_arr).map_err(WalError::Contract)?;
            if (sh.flags & WAL_FLAG_PREALLOCATED) != 0
                && (data.len() as u64) < sh.segment_size_bytes
            {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "preallocated WAL segment truncated below segment_size_bytes",
                )));
            }
            if sh.store_uuid != format_meta.store_uuid {
                return Err(WalError::Contract(ContractError::StoreUuidMismatch));
            }
            if sh.segment_id != seg_id {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "WAL segment header segment_id does not match filename",
                )));
            }
            if sh.base_lsn == Lsn::ZERO {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "WAL segment header base_lsn must be >= 1",
                )));
            }
            // Only the earliest retained segment (idx == 0) may anchor durable_lsn after prior reclamation/scrub.
            if idx == 0 {
                first_seg_base_lsn = Some(sh.base_lsn);
                durable_lsn = Lsn(sh.base_lsn.get() - 1);
            } else if sh.base_lsn != Lsn(durable_lsn.get() + 1) {
                return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                    expected: Lsn(durable_lsn.get() + 1),
                    found: sh.base_lsn,
                }));
            }

            let mut off = WAL_SEGMENT_HEADER_BYTES;
            let mut last_frame_start = off;
            let mut seg_first_lsn = sh.base_lsn;
            let mut seg_last_lsn = Lsn(sh.base_lsn.get().saturating_sub(1));
            let mut saw_any_in_seg = false;

            // Scan ahead for any valid committed frame after a corrupt offset: if a later valid
            // batch exists in the active segment, this is mid-segment corruption, NOT a torn tail.
            let has_later_valid_frame = |scan_start: usize, min_prev_lsn: Lsn| -> bool {
                let mut pos = scan_start;
                while pos + WAL_BATCH_HEADER_BYTES <= data.len() {
                    if let Ok(arr) = data[pos..pos + WAL_BATCH_HEADER_BYTES].try_into()
                        && let Ok(Some(cand)) = WalBatchHeader::decode(&arr)
                        && cand.prev_lsn >= min_prev_lsn
                        && cand.payload_len >= cand.op_count
                    {
                        let flen = WalBatchHeader::aligned_frame_bytes(cand.payload_len);
                        if pos + flen <= data.len() {
                            let pstart = pos + WAL_BATCH_HEADER_BYTES;
                            let pend = pstart + cand.payload_len as usize;
                            let pl = &data[pstart..pend];
                            let tr = &data[pend..pend + WAL_BATCH_TRAILER_BYTES];
                            let clsn = Lsn(u64::from_le_bytes(tr.try_into().unwrap()));
                            if crc32c(pl) == cand.payload_crc32c && clsn == cand.last_lsn {
                                return true;
                            }
                        }
                    }
                    pos += 8;
                }
                false
            };

            let allow_torn_tail = |cur_durable: Lsn, saw_any: bool| -> bool {
                is_last_seg
                    && !(idx == 0 && total_segs == 1 && sh.base_lsn > Lsn(1) && !saw_any)
                    && cur_durable >= min_persisted_lsn
            };

            while off + WAL_BATCH_HEADER_BYTES <= data.len() {
                let bh_arr: [u8; WAL_BATCH_HEADER_BYTES] =
                    data[off..off + WAL_BATCH_HEADER_BYTES].try_into().unwrap();
                let maybe_bh = match WalBatchHeader::decode(&bh_arr) {
                    Ok(v) => v,
                    Err(e) => {
                        if allow_torn_tail(durable_lsn, saw_any_in_seg)
                            && !has_later_valid_frame(off + 8, durable_lsn)
                        {
                            torn_tail_fenced = true;
                            if !cfg.read_only {
                                pending_zero_tail = Some((rel.clone(), off, data.len()));
                            }
                            break;
                        } else {
                            return Err(WalError::Contract(e));
                        }
                    }
                };
                let Some(bh) = maybe_bh else {
                    if data[off..].iter().any(|&b| b != 0) {
                        if allow_torn_tail(durable_lsn, saw_any_in_seg)
                            && !has_later_valid_frame(off + 8, durable_lsn)
                        {
                            torn_tail_fenced = true;
                            if !cfg.read_only {
                                pending_zero_tail = Some((rel.clone(), off, data.len()));
                            }
                        } else {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "non-zero bytes or committed frame after zero gap in WAL segment",
                            )));
                        }
                    }
                    break;
                };

                let frame_len = WalBatchHeader::aligned_frame_bytes(bh.payload_len);
                if off + frame_len > data.len() {
                    if allow_torn_tail(durable_lsn, saw_any_in_seg) {
                        torn_tail_fenced = true;
                        if !cfg.read_only {
                            pending_zero_tail = Some((rel.clone(), off, data.len()));
                        }
                        break;
                    }
                    return Err(WalError::Contract(ContractError::CorruptHeader(
                        "truncated batch frame in WAL segment",
                    )));
                }

                let payload_start = off + WAL_BATCH_HEADER_BYTES;
                let payload_end = payload_start + bh.payload_len as usize;
                let payload = &data[payload_start..payload_end];
                let trailer_bytes = &data[payload_end..payload_end + WAL_BATCH_TRAILER_BYTES];
                let commit_lsn = Lsn(u64::from_le_bytes(trailer_bytes.try_into().unwrap()));

                if crc32c(payload) != bh.payload_crc32c || commit_lsn != bh.last_lsn {
                    if allow_torn_tail(durable_lsn, saw_any_in_seg)
                        && !has_later_valid_frame(off + frame_len, durable_lsn)
                    {
                        torn_tail_fenced = true;
                        if !cfg.read_only {
                            pending_zero_tail = Some((rel.clone(), off, data.len()));
                        }
                        break;
                    }
                    return Err(WalError::Contract(ContractError::CrcMismatch(
                        "WAL batch payload CRC or commit_lsn mismatch",
                    )));
                }

                if bh.prev_lsn != durable_lsn {
                    return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                        expected: durable_lsn,
                        found: bh.prev_lsn,
                    }));
                }
                if !saw_any_in_seg && bh.first_lsn != sh.base_lsn {
                    return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                        expected: sh.base_lsn,
                        found: bh.first_lsn,
                    }));
                }

                let (ops, tx_groups): (Vec<WalOp>, Vec<(usize, usize)>) =
                    if (bh.flags & WAL_BATCH_FLAG_TX_BOUNDARIES) != 0 {
                        if payload.len() < 4 {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "truncated WAL tx boundary header",
                            )));
                        }
                        let tx_count = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
                        let table_bytes = tx_count.checked_mul(4).and_then(|n| n.checked_add(4));
                        let Some(ops_offset) = table_bytes.filter(|&n| tx_count >= 1 && n <= payload.len()) else {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "invalid WAL tx boundary table length",
                            )));
                        };
                        let mut groups = Vec::with_capacity(tx_count);
                        let mut sum = 0usize;
                        for t in 0..tx_count {
                            let pos = 4 + t * 4;
                            let cnt = u32::from_le_bytes(payload[pos..pos + 4].try_into().unwrap()) as usize;
                            if cnt == 0 {
                                return Err(WalError::Contract(ContractError::CorruptHeader(
                                    "zero-length transaction in WAL tx boundary table",
                                )));
                            }
                            groups.push((sum, cnt));
                            sum = sum.checked_add(cnt).ok_or(WalError::Contract(
                                ContractError::CorruptHeader("overflow in WAL tx boundary table"),
                            ))?;
                        }
                        if sum != bh.op_count as usize {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "WAL tx boundary sum does not match batch op_count",
                            )));
                        }
                        let decoded = decode_ops(&payload[ops_offset..], bh.op_count as usize)?;
                        (decoded, groups)
                    } else {
                        let decoded = decode_ops(payload, bh.op_count as usize)?;
                        let groups = if (bh.flags & WAL_BATCH_FLAG_ATOMIC_TX) != 0 && decoded.len() > 1 {
                            vec![(0, decoded.len())]
                        } else {
                            (0..decoded.len()).map(|i| (i, 1)).collect()
                        };
                        (decoded, groups)
                    };

                if !saw_any_in_seg {
                    seg_first_lsn = bh.first_lsn;
                    saw_any_in_seg = true;
                }
                let mut tx_meta: Vec<(Option<String>, Lsn)> = vec![(None, Lsn::ZERO); ops.len()];
                for &(start, len) in &tx_groups {
                    if len > 1 {
                        let fp = canonical_tx_fingerprint(&ops[start..start + len]);
                        let tx_last_lsn = Lsn(bh.first_lsn.get() + (start + len - 1) as u64);
                        for slot in &mut tx_meta[start..start + len] {
                            *slot = (Some(fp.clone()), tx_last_lsn);
                        }
                    }
                }
                for (i, op) in ops.into_iter().enumerate() {
                    let op_lsn = Lsn(bh.first_lsn.get() + i as u64);
                    if let WalOp::CheckpointMarker {
                        view,
                        applied_lsn,
                        ..
                    } = &op
                    {
                        if *applied_lsn > op_lsn {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "checkpoint marker applied_lsn exceeds marker lsn",
                            )));
                        }
                        if *view == DerivedViewKind::StorageCheckpoint
                            && *applied_lsn > checkpoint_lsn
                        {
                            checkpoint_lsn = *applied_lsn;
                        }
                    }
                    let (req_id, hash) = op_request_id_and_hash(&op);
                    if let Some(rid) = req_id {
                        let (ref tx_fp, tx_last_lsn) = tx_meta[i];
                        idempotency.insert(
                            rid.to_string(),
                            build_tx_receipt(
                                rid,
                                hash,
                                tx_fp.as_deref(),
                                op_lsn,
                                tx_last_lsn,
                                bh.tx_timestamp_us,
                            ),
                        );
                    }
                    recovered_ops.push((op_lsn, op));
                }

                durable_lsn = bh.last_lsn;
                seg_last_lsn = bh.last_lsn;
                policy_epoch = policy_epoch.max(bh.policy_epoch);
                caller_grant_epoch = caller_grant_epoch.max(bh.caller_grant_epoch);
                last_frame_start = off;
                off += frame_len;
            }
            if !cfg.read_only && saw_any_in_seg {
                pending_last_frame =
                    Some((rel.clone(), last_frame_start, data[last_frame_start..off].to_vec()));
            }

            if !torn_tail_fenced && off < data.len() && data[off..].iter().any(|&b| b != 0) {
                if allow_torn_tail(durable_lsn, saw_any_in_seg) {
                    torn_tail_fenced = true;
                    if !cfg.read_only {
                        pending_zero_tail = Some((rel.clone(), off, data.len()));
                    }
                } else {
                    return Err(WalError::Contract(ContractError::CorruptHeader(
                        "non-zero truncated tail in WAL segment",
                    )));
                }
            }

            segments.push(WalSegmentInfo {
                segment_id: seg_id,
                first_lsn: seg_first_lsn,
                last_lsn: seg_last_lsn,
                bytes_on_disk: data.len() as u64,
                sealed: !is_last_seg,
            });
            if is_last_seg {
                active_segment_id = seg_id;
                active_offset = off as u64;
            }
        }

        // Phase 2: validate ALL cross-segment and persisted-state invariants BEFORE mutating disk.
        if durable_lsn < max_persisted_receipt_lsn {
            return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                expected: max_persisted_receipt_lsn,
                found: durable_lsn,
            }));
        }
        if durable_lsn < max_persisted_policy_lsn {
            return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                expected: max_persisted_policy_lsn,
                found: durable_lsn,
            }));
        }
        if let Some(first_base) = first_seg_base_lsn {
            if first_base > Lsn(1) && recovered_ops.is_empty() {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "post-scrub WAL anchor segment recovered zero durable frames",
                )));
            }
            if first_base.get() > checkpoint_lsn.get().saturating_add(1) {
                return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                    expected: Lsn(checkpoint_lsn.get().saturating_add(1)),
                    found: first_base,
                }));
            }
            if first_base > Lsn(1) && !acl_policy_state_existed {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "WAL acl_policy_state.json missing after prefix segment reclamation",
                )));
            }
            if first_base > Lsn(1) && !idempotency_receipts_existed {
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "WAL idempotency_receipts.json missing after prefix segment reclamation",
                )));
            }
        }

        // Phase 3: all invariants verified; fence any active-segment torn tail on disk.
        if let Some((rel, start, total)) = pending_zero_tail {
            const CHUNK: usize = 256 * 1024;
            let zeros = vec![0_u8; CHUNK];
            let mut cur = start;
            while cur < total {
                let n = (total - cur).min(CHUNK);
                fs.write_at(&rel, cur as u64, &zeros[..n])?;
                cur += n;
            }
            fs.full_sync_file(&rel)?;
        }
        // The last frame may be readable without being on disk: its fsync failed or never ran. Linux
        // marks pages clean after a failed fsync, so write the bytes again before syncing. Every
        // earlier frame was synced before the next one was written.
        if let Some((rel, start, frame)) = pending_last_frame {
            fs.write_at(&rel, start as u64, &frame)?;
            fs.full_sync_file(&rel)?;
        }

        for rec in idempotency.values_mut() {
            if let Some(lsn) = rec.lsn
                && lsn <= checkpoint_lsn {
                    rec.checkpoint_state = Some(CheckpointState::Checkpointed);
                }
        }

        for (lsn, op) in &recovered_ops {
            if *lsn <= checkpoint_lsn {
                record_known_acl_policy(&mut checkpoint_acl_policies, *lsn, op);
            }
        }
        let mut known_acl_policies = checkpoint_acl_policies.clone();
        let mut wal_tail_mask = WalTailMask::default();
        let mut tail_arcs: Vec<Arc<(Lsn, WalOp)>> = Vec::new();
        for (lsn, op) in &recovered_ops {
            if *lsn > checkpoint_lsn {
                apply_op_to_tail_mask(&mut wal_tail_mask, &mut known_acl_policies, *lsn, op);
                tail_arcs.push(Arc::new((*lsn, op.clone())));
            }
        }
        let tail_head = TailBatchNode::push_onto(None, tail_arcs);

        let mut created_initial_seg: Option<u64> = None;
        if active_segment_id == 0 && !cfg.read_only {
            for seg in &mut segments {
                seg.sealed = true;
            }
            let next_seg_id = max_existing_seg_id.saturating_add(1).max(1);
            active_segment_id = next_seg_id;
            active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
            Self::create_segment_on_fs(
                fs.as_ref(),
                &cfg,
                format_meta.store_uuid,
                next_seg_id,
                Lsn(durable_lsn.get() + 1),
            )
            .map_err(|(e, _)| e)?;
            created_initial_seg = Some(next_seg_id);
            segments.push(WalSegmentInfo {
                segment_id: next_seg_id,
                first_lsn: Lsn(durable_lsn.get() + 1),
                last_lsn: durable_lsn,
                bytes_on_disk: if cfg.preallocate {
                    cfg.segment_bytes
                } else {
                    WAL_SEGMENT_HEADER_BYTES as u64
                },
                sealed: false,
            });
        }

        if !format_existed {
            // Publish format.meta strictly AFTER the initial WAL segment exists durably on disk so
            // a crash during initialization can never leave format.meta with zero WAL segments.
            if let Err(e) = fs.write_atomic_0600(meta_path, &format_meta.encode()) {
                if let Some(sid) = created_initial_seg {
                    let _ = fs.remove_file(&seg_rel_path(sid));
                    let _ = fs.sync_dir(Path::new(WAL_DIR));
                }
                return Err(e.into());
            }
        }

        let consumers = vec![WalConsumerSlot {
            consumer_id: "index-checkpointer".into(),
            kind: WalConsumerKind::IndexCheckpointer,
            state: WalConsumerState::Active {
                acked_lsn: checkpoint_lsn,
                last_heartbeat_us: now_us(),
            },
        }];

        let recovered = WalRecoveredState {
            format_meta,
            durable_lsn,
            checkpoint_lsn,
            policy_epoch,
            caller_grant_epoch,
            recovered_ops,
            torn_tail_fenced,
            segments_scanned: total_segs,
        };

        let published_base_mask = Arc::new(wal_tail_mask.clone());
        let published_base_known_acl = Arc::new(known_acl_policies.clone());
        let initial_snap = Arc::new(PublishedWalSnapshot {
            checkpoint_lsn,
            durable_lsn,
            policy_epoch,
            caller_grant_epoch,
            base_mask: Arc::clone(&published_base_mask),
            base_known_acl: Arc::clone(&published_base_known_acl),
            base_lsn: durable_lsn,
            tail_head: tail_head.clone(),
            materialized_mask: OnceLock::new(),
            materialized_tail_ops: OnceLock::new(),
        });
        let engine = Arc::new(Self {
            fs,
            cfg,
            core: Mutex::new(WalCore {
                format_meta,
                segments,
                active_segment_id,
                active_offset,
                durable_lsn,
                checkpoint_lsn,
                policy_epoch,
                caller_grant_epoch,
                wal_tail_mask,
                checkpoint_acl_policies,
                known_acl_policies,
                published_base_mask,
                published_base_known_acl,
                published_base_lsn: durable_lsn,
                ops_since_base_mask: 0,
                tail_head,
                idempotency,
                consumers,
                poisoned: None,
                downgraded: false,
                total_batches_committed: 0,
                total_ops_committed: 0,
                total_wal_bytes_written: 0,
            }),
            published_snap: RwLock::new(initial_snap),
            durable_lsn_atomic: AtomicU64::new(durable_lsn.get()),
            downgraded_atomic: AtomicBool::new(false),
            queue: Mutex::new(GroupQueue {
                pending: VecDeque::new(),
                flushing: false,
                last_batch_len: 1,
                last_commit_at: None,
            }),
            queue_cv: Condvar::new(),
        });

        Ok((engine, recovered))
    }

    fn create_segment_on_fs(
        fs: &dyn DurableFs,
        cfg: &WalConfig,
        store_uuid: [u8; 16],
        segment_id: u64,
        base_lsn: Lsn,
    ) -> Result<(), (WalError, bool)> {
        let rel = seg_rel_path(segment_id);
        let tmp_rel = Path::new(WAL_DIR).join(format!("wal-tmp-{segment_id:020}.log"));
        let mut renamed = false;
        let res: Result<(), WalError> = (|| {
            let flags = if cfg.preallocate {
                fs.preallocate_file(&tmp_rel, cfg.segment_bytes)?;
                WAL_FLAG_PREALLOCATED
            } else {
                fs.write_at(&tmp_rel, 0, &[0_u8; WAL_SEGMENT_HEADER_BYTES])?;
                0
            };
            let sh = WalSegmentHeader {
                version: WAL_VERSION,
                segment_id,
                segment_size_bytes: if cfg.preallocate {
                    cfg.segment_bytes
                } else {
                    WAL_SEGMENT_HEADER_BYTES as u64
                },
                base_lsn,
                store_uuid,
                flags,
            };
            fs.write_at(&tmp_rel, 0, &sh.encode())?;
            fs.full_sync_file(&tmp_rel)?;
            fs.atomic_rename(&tmp_rel, &rel)?;
            renamed = true;
            fs.sync_dir(Path::new(WAL_DIR))?;
            Ok(())
        })();
        if let Err(err) = res {
            if renamed {
                let _ = fs.remove_file(&rel);
                let _ = fs.sync_dir(Path::new(WAL_DIR));
            } else {
                let _ = fs.remove_file(&tmp_rel);
            }
            return Err((err, renamed));
        }
        Ok(())
    }

    pub fn commit_op(&self, op: WalOp) -> Result<CommitReceipt, WalError> {
        self.commit_ops_grouped(vec![op])
    }

    /// Submits 1 or more atomic ops (e.g., PutPage + UpsertVectorChunk) through the
    /// leader-elected group commit queue so 32 concurrent P0-full writers coalesce cleanly!
    pub fn commit_ops_grouped(&self, ops: Vec<WalOp>) -> Result<CommitReceipt, WalError> {
        if self.cfg.read_only {
            return Err(WalError::InvalidOp("read_only WAL refuses writes".into()));
        }
        if self.downgraded_atomic.load(Ordering::Acquire) {
            return Err(downgraded_v1_error());
        }
        if ops.is_empty() {
            return Err(WalError::InvalidOp("empty op list".into()));
        }
        for op in &ops {
            validate_wal_op(op)?;
        }

        let waiter = PendingWaiter::new(ops);
        let is_leader = {
            let mut q = self.queue.lock().unwrap();
            q.pending.push_back(Arc::clone(&waiter));
            if q.pending.len() >= self.cfg.gc_max_ops {
                self.queue_cv.notify_one();
            }
            if !q.flushing {
                q.flushing = true;
                true
            } else {
                false
            }
        };

        if !is_leader
            && let Some(res) = waiter.wait_or_take_leadership()
        {
            return res;
        }

        struct FlushGuard<'a> {
            engine: &'a WalEngine,
            active: bool,
        }
        impl Drop for FlushGuard<'_> {
            fn drop(&mut self) {
                if self.active {
                    let mut q = self.engine.queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.flushing = false;
                    while let Some(w) = q.pending.pop_front() {
                        w.complete_if_pending(Err(WalError::Io(
                            "group-commit leader panicked before flushing waiter".into(),
                        )));
                    }
                    drop(q);
                    self.engine.queue_cv.notify_all();
                }
            }
        }
        let mut flush_guard = FlushGuard {
            engine: self,
            active: true,
        };

        loop {
            let batch: Vec<Arc<PendingWaiter>> = {
                let mut q = self.queue.lock().unwrap();
                let in_burst = q.pending.len() > 1
                    || (q.last_batch_len > 1
                        && q.last_commit_at
                            .is_some_and(|t| t.elapsed() < Duration::from_millis(10)));
                if self.cfg.gc_max_wait_ms > 0
                    && in_burst
                    && q.pending.len() < self.cfg.gc_max_ops
                {
                    let deadline =
                        Instant::now() + Duration::from_millis(self.cfg.gc_max_wait_ms);
                    while q.pending.len() < self.cfg.gc_max_ops {
                        let rem = deadline.saturating_duration_since(Instant::now());
                        if rem.is_zero() {
                            break;
                        }
                        let (guard, timeout) = self.queue_cv.wait_timeout(q, rem).unwrap();
                        q = guard;
                        if timeout.timed_out() {
                            break;
                        }
                    }
                }
                let take = q.pending.len().min(self.cfg.gc_max_ops);
                let mut v = Vec::with_capacity(take);
                for _ in 0..take {
                    if let Some(w) = q.pending.pop_front() {
                        v.push(w);
                    }
                }
                if v.is_empty() {
                    q.flushing = false;
                    flush_guard.active = false;
                    break;
                }
                q.last_batch_len = v.len();
                q.last_commit_at = Some(Instant::now());
                v
            };

            self.flush_leader_batch(batch);

            let mut q = self.queue.lock().unwrap();
            if q.pending.is_empty() {
                q.flushing = false;
                flush_guard.active = false;
                break;
            }
            if waiter.is_completed() {
                // Hand leadership to the next queued waiter so this caller returns immediately
                // instead of starving indefinitely under sustained concurrent write load.
                if let Some(next_leader) = q.pending.front() {
                    next_leader.promote_to_leader();
                    flush_guard.active = false;
                    break;
                }
            }
        }

        waiter.wait()
    }

    /// Commits a multi-op atomic transaction in a single WAL batch frame (e.g. PutPage + vectors).
    pub fn commit_ops_atomic(&self, ops: Vec<WalOp>) -> Result<CommitReceipt, WalError> {
        if self.cfg.read_only {
            return Err(WalError::InvalidOp(
                "read_only WAL refuses commit_ops_atomic".into(),
            ));
        }
        if ops.is_empty() {
            return Err(WalError::InvalidOp("empty atomic op list".into()));
        }
        for op in &ops {
            validate_wal_op(op)?;
        }
        let mut core = self.core.lock().unwrap();
        if let Some(reason) = &core.poisoned {
            return Err(WalError::Poisoned(reason.clone()));
        }
        if core.downgraded {
            return Err(downgraded_v1_error());
        }

        // Validate idempotency across every op (including companion ops without request_ids) before writing.
        let tx_fp = if ops.len() > 1 {
            Some(canonical_tx_fingerprint(&ops))
        } else {
            None
        };
        let mut seen_in_atomic: HashMap<String, String> = HashMap::new();
        let mut all_req_ids = 0usize;
        let mut all_replays = 0usize;
        let mut replay_lsn = Lsn::ZERO;
        for op in &ops {
            let (req_id, op_hash) = op_request_id_and_hash(op);
            if let Some(rid) = req_id {
                let per_op_h = op_hash.unwrap_or_default();
                let effective_h = tx_fp.clone().unwrap_or_else(|| per_op_h.clone());
                if let Some(prev_op_h) = seen_in_atomic.get(rid) {
                    if prev_op_h != &per_op_h {
                        return Err(WalError::IdempotencyConflict(format!(
                            "duplicate request_id {rid} in atomic batch with different payload"
                        )));
                    }
                    continue;
                }
                seen_in_atomic.insert(rid.to_string(), per_op_h);
                all_req_ids += 1;
                if let Some(existing) = core.idempotency.get(rid) {
                    if existing.payload_sha256.as_deref() == Some(effective_h.as_str()) {
                        all_replays += 1;
                        replay_lsn = replay_lsn.max(existing.lsn.unwrap_or(Lsn::ZERO));
                    } else {
                        return Err(WalError::IdempotencyConflict(format!(
                            "request_id {rid} payload_sha256 mismatch"
                        )));
                    }
                }
            }
        }
        if all_req_ids > 0 && all_replays == all_req_ids {
            return Ok(CommitReceipt {
                lsn: replay_lsn,
                policy_epoch: core.policy_epoch,
                caller_grant_epoch: core.caller_grant_epoch,
                batch_size: 1,
                idempotent_replay: true,
            });
        }
        if all_replays > 0 {
            return Err(WalError::IdempotencyConflict(
                "mixed committed and uncommitted request_ids in atomic batch".into(),
            ));
        }

        let mut next_policy_epoch = core.policy_epoch;
        let mut next_grant_epoch = core.caller_grant_epoch;
        let mut to_write = ops;
        let op_count_u32 = u32::try_from(to_write.len())
            .map_err(|_| WalError::InvalidOp("atomic batch op_count exceeds u32::MAX".into()))?;
        for (i, op) in to_write.iter_mut().enumerate() {
            let tentative_op_lsn = Lsn(core.durable_lsn.get() + 1 + i as u64);
            match op {
                WalOp::CheckpointMarker { applied_lsn, .. } => {
                    if *applied_lsn > tentative_op_lsn {
                        return Err(WalError::InvalidOp(format!(
                            "checkpoint marker applied_lsn={} exceeds tentative op lsn={}",
                            applied_lsn.get(),
                            tentative_op_lsn.get()
                        )));
                    }
                }
                WalOp::UpdatePolicy {
                    new_policy_epoch, ..
                } => {
                    next_policy_epoch += 1;
                    *new_policy_epoch = next_policy_epoch;
                }
                WalOp::RevokeGrant {
                    new_caller_grant_epoch,
                    ..
                }
                | WalOp::GrantPrincipal {
                    new_caller_grant_epoch,
                    ..
                } => {
                    next_grant_epoch += 1;
                    *new_caller_grant_epoch = next_grant_epoch;
                }
                _ => {}
            }
        }

        let payload = encode_ops(&to_write);
        let payload_len_u32 = u32::try_from(payload.len())
            .map_err(|_| WalError::InvalidOp("atomic batch payload exceeds u32::MAX".into()))?;
        let frame_bytes = WalBatchHeader::aligned_frame_bytes(payload_len_u32) as u64;
        let first_lsn = Lsn(core.durable_lsn.get() + 1);
        let last_lsn = Lsn(core.durable_lsn.get() + to_write.len() as u64);

        if core.active_offset + frame_bytes > self.cfg.segment_bytes
            && core.active_offset > WAL_SEGMENT_HEADER_BYTES as u64
        {
            let cur_durable = core.durable_lsn;
            let new_seg_id = core.active_segment_id + 1;
            if let Err((err, post_rename)) = Self::create_segment_on_fs(
                self.fs.as_ref(),
                &self.cfg,
                core.format_meta.store_uuid,
                new_seg_id,
                first_lsn,
            ) {
                if post_rename {
                    let reason = format!("WAL rollover sync_dir failed after rename: {err}");
                    core.poisoned = Some(reason.clone());
                    let _ = self
                        .fs
                        .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
                    return Err(WalError::OutcomeUnknown {
                        request_id: None,
                        reason,
                    });
                }
                return Err(err);
            }
            let mut sealed_seg_id = None;
            if let Some(last_seg) = core.segments.last_mut() {
                last_seg.sealed = true;
                last_seg.last_lsn = cur_durable;
                sealed_seg_id = Some(last_seg.segment_id);
            }
            if let Some(sid) = sealed_seg_id {
                self.fs.evict_cached_fd(&seg_rel_path(sid));
            }
            core.active_segment_id = new_seg_id;
            core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
            core.segments.push(WalSegmentInfo {
                segment_id: new_seg_id,
                first_lsn,
                last_lsn: cur_durable,
                bytes_on_disk: if self.cfg.preallocate {
                    self.cfg.segment_bytes
                } else {
                    WAL_SEGMENT_HEADER_BYTES as u64
                },
                sealed: false,
            });
        }

        let tx_ts = now_us();
        let bh = WalBatchHeader {
            op_count: op_count_u32,
            first_lsn,
            last_lsn,
            prev_lsn: core.durable_lsn,
            tx_timestamp_us: tx_ts,
            policy_epoch: next_policy_epoch,
            caller_grant_epoch: next_grant_epoch,
            payload_len: payload_len_u32,
            payload_crc32c: crc32c(&payload),
            flags: if to_write.len() > 1 {
                WAL_BATCH_FLAG_ATOMIC_TX
            } else {
                0
            },
        };
        let hdr_bytes = bh.encode()?;
        let mut frame = Vec::with_capacity(frame_bytes as usize);
        frame.extend_from_slice(&hdr_bytes);
        frame.extend_from_slice(&payload);
        frame.extend_from_slice(&last_lsn.get().to_le_bytes());
        frame.resize(frame_bytes as usize, 0);

        let seg_path = seg_rel_path(core.active_segment_id);
        let write_off = core.active_offset;
        if let Err(e) = self.fs.write_at(&seg_path, write_off, &frame) {
            let reason = format!("write_at failed: {e}");
            core.poisoned = Some(reason.clone());
            let _ = self
                .fs
                .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
            return Err(WalError::OutcomeUnknown {
                request_id: None,
                reason,
            });
        }
        trigger_failpoint(CrashFailpoint::PreWalFsync);
        if let Err(e) = self.fs.full_sync_file(&seg_path) {
            let reason = format!("full_sync_file failed: {e}");
            core.poisoned = Some(reason.clone());
            let _ = self
                .fs
                .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
            return Err(WalError::OutcomeUnknown {
                request_id: None,
                reason,
            });
        }
        trigger_failpoint(CrashFailpoint::PostWalFsyncPreAck);

        let batch_size = to_write.len();
        core.active_offset += frame_bytes;
        core.durable_lsn = last_lsn;
        core.policy_epoch = next_policy_epoch;
        core.caller_grant_epoch = next_grant_epoch;
        core.total_batches_committed += 1;
        core.total_ops_committed += batch_size as u64;
        core.total_wal_bytes_written += frame_bytes;
        let cur_off = core.active_offset;
        if let Some(last_seg) = core.segments.last_mut() {
            last_seg.last_lsn = last_lsn;
            last_seg.bytes_on_disk = last_seg.bytes_on_disk.max(cur_off);
        }
        let mut batch_tail = Vec::with_capacity(batch_size);
        let applied_last_lsn = apply_committed_tx_ops(
            &mut core,
            first_lsn,
            to_write.into_iter(),
            tx_fp.as_deref(),
            tx_ts,
            &mut batch_tail,
        );
        debug_assert_eq!(applied_last_lsn, last_lsn);
        core.tail_head = TailBatchNode::push_onto(core.tail_head.take(), batch_tail);
        self.publish_snapshot(&mut core);

        Ok(CommitReceipt {
            lsn: last_lsn,
            policy_epoch: next_policy_epoch,
            caller_grant_epoch: next_grant_epoch,
            batch_size,
            idempotent_replay: false,
        })
    }

    fn flush_leader_batch(&self, waiters: Vec<Arc<PendingWaiter>>) {
        struct BatchPanicGuard<'a>(&'a [Arc<PendingWaiter>]);
        impl Drop for BatchPanicGuard<'_> {
            fn drop(&mut self) {
                for w in self.0 {
                    w.complete_if_pending(Err(WalError::OutcomeUnknown {
                        request_id: None,
                        reason: "group-commit flush panicked".into(),
                    }));
                }
            }
        }
        let _batch_guard = BatchPanicGuard(&waiters);
        let mut core = self.core.lock().unwrap();
        if let Some(reason) = &core.poisoned {
            for w in &waiters {
                w.complete(Err(WalError::Poisoned(reason.clone())));
            }
            return;
        }
        if core.downgraded {
            for w in &waiters {
                w.complete(Err(downgraded_v1_error()));
            }
            return;
        }

        // Track (waiter_idx, op_count_for_waiter, tx_fingerprint_opt) so multi-op P0-full puts stay
        // atomic and preserve exact companion-op idempotency across replay & crash recovery!
        let mut to_write_waiters: Vec<(usize, usize, Option<String>)> =
            Vec::with_capacity(waiters.len());
        let mut same_batch_dups: Vec<(usize, usize)> = Vec::new();
        let mut to_write_ops: Vec<WalOp> = Vec::with_capacity(waiters.len() * 2);
        let mut pre_results: Vec<Option<Result<CommitReceipt, WalError>>> =
            vec![None; waiters.len()];
        let mut batch_seen_req_ids: HashMap<String, (String, usize)> = HashMap::new();

        let mut next_policy_epoch = core.policy_epoch;
        let mut next_grant_epoch = core.caller_grant_epoch;

        for (idx, w) in waiters.iter().enumerate() {
            let tx_fp = if w.ops.len() > 1 {
                Some(canonical_tx_fingerprint(&w.ops))
            } else {
                None
            };
            let mut waiter_req_pairs: Vec<(String, String)> = Vec::new();
            let mut conflict: Option<String> = None;
            let mut existing_replays = 0usize;
            let mut existing_replay_lsn = Lsn::ZERO;
            let mut same_batch_primary: Option<usize> = None;
            let mut same_batch_matches = 0usize;
            let mut local_seen: HashMap<String, String> = HashMap::new();

            for op in &w.ops {
                let (req_id, hash) = op_request_id_and_hash(op);
                if let Some(rid) = req_id {
                    let per_op_h = hash.unwrap_or_default();
                    let effective_h = tx_fp.clone().unwrap_or_else(|| per_op_h.clone());
                    if let Some(prev_local) = local_seen.get(rid) {
                        if prev_local != &per_op_h {
                            conflict = Some(format!(
                                "duplicate request_id {rid} within same waiter with different payload"
                            ));
                            break;
                        }
                        continue;
                    }
                    local_seen.insert(rid.to_string(), per_op_h);
                    if let Some(existing) = core.idempotency.get(rid) {
                        if existing.payload_sha256.as_deref() == Some(effective_h.as_str()) {
                            existing_replays += 1;
                            existing_replay_lsn =
                                existing_replay_lsn.max(existing.lsn.unwrap_or(Lsn::ZERO));
                        } else {
                            conflict = Some(format!("request_id {rid} payload_sha256 mismatch"));
                            break;
                        }
                    } else if let Some((prev_hash, primary_idx)) = batch_seen_req_ids.get(rid) {
                        if prev_hash != &effective_h {
                            conflict = Some(format!(
                                "duplicate request_id {rid} in same batch with different payload"
                            ));
                            break;
                        }
                        same_batch_matches += 1;
                        if let Some(prev_primary) = same_batch_primary {
                            if prev_primary != *primary_idx {
                                conflict = Some(format!(
                                    "request_id {rid} spans multiple waiters in same batch"
                                ));
                                break;
                            }
                        } else {
                            same_batch_primary = Some(*primary_idx);
                        }
                    } else {
                        waiter_req_pairs.push((rid.to_string(), effective_h));
                    }
                }
            }

            if let Some(msg) = conflict {
                pre_results[idx] = Some(Err(WalError::IdempotencyConflict(msg)));
                continue;
            }
            let total_unique_rids = local_seen.len();
            if total_unique_rids > 0 && existing_replays == total_unique_rids {
                pre_results[idx] = Some(Ok(CommitReceipt {
                    lsn: existing_replay_lsn,
                    policy_epoch: core.policy_epoch,
                    caller_grant_epoch: core.caller_grant_epoch,
                    batch_size: 1,
                    idempotent_replay: true,
                }));
                continue;
            }
            if existing_replays > 0 {
                pre_results[idx] = Some(Err(WalError::IdempotencyConflict(
                    "mixed committed and uncommitted request_ids in waiter".into(),
                )));
                continue;
            }
            if total_unique_rids > 0
                && same_batch_matches == total_unique_rids
                && let Some(primary_idx) = same_batch_primary
                && waiters[primary_idx].ops.len() == w.ops.len()
            {
                same_batch_dups.push((idx, primary_idx));
                continue;
            }
            if same_batch_matches > 0 {
                pre_results[idx] = Some(Err(WalError::IdempotencyConflict(
                    "partial duplicate request_id overlap in same batch".into(),
                )));
                continue;
            }
            let base_tentative = core.durable_lsn.get() + to_write_ops.len() as u64 + 1;
            let mut invalid_marker: Option<String> = None;
            for (k, op) in w.ops.iter().enumerate() {
                if let WalOp::CheckpointMarker { applied_lsn, .. } = op {
                    let tentative_op_lsn = Lsn(base_tentative + k as u64);
                    if *applied_lsn > tentative_op_lsn {
                        invalid_marker = Some(format!(
                            "checkpoint marker applied_lsn={} exceeds tentative op lsn={}",
                            applied_lsn.get(),
                            tentative_op_lsn.get()
                        ));
                        break;
                    }
                }
            }
            if let Some(msg) = invalid_marker {
                pre_results[idx] = Some(Err(WalError::InvalidOp(msg)));
                continue;
            }
            for (rid, h) in waiter_req_pairs {
                batch_seen_req_ids.insert(rid, (h, idx));
            }
            let count = w.ops.len();
            for op in &w.ops {
                let mut op_cloned = op.clone();
                match &mut op_cloned {
                    WalOp::UpdatePolicy {
                        new_policy_epoch, ..
                    } => {
                        next_policy_epoch += 1;
                        *new_policy_epoch = next_policy_epoch;
                    }
                    WalOp::RevokeGrant {
                        new_caller_grant_epoch,
                        ..
                    }
                    | WalOp::GrantPrincipal {
                        new_caller_grant_epoch,
                        ..
                    } => {
                        next_grant_epoch += 1;
                        *new_caller_grant_epoch = next_grant_epoch;
                    }
                    _ => {}
                }
                to_write_ops.push(op_cloned);
            }
            to_write_waiters.push((idx, count, tx_fp));
        }

        for (idx, res) in pre_results.into_iter().enumerate() {
            if let Some(r) = res {
                waiters[idx].complete(r);
            }
        }

        if to_write_ops.is_empty() {
            for &(dup_idx, _) in &same_batch_dups {
                waiters[dup_idx].complete(Err(WalError::IdempotencyConflict(
                    "duplicate waiter matched no committed primary waiter".into(),
                )));
            }
            return;
        }

        // Emit ONE single CRC32C-and-trailer-protected WalBatchHeader frame per write_at +
        // full_sync_file barrier so out-of-order pre-fsync 4 KiB sector persistence can never
        // leave a valid later WalBatchHeader after a torn earlier one.
        let tx_ts = now_us();
        let first_lsn = Lsn(core.durable_lsn.get() + 1);
        let last_lsn = Lsn(core.durable_lsn.get() + to_write_ops.len() as u64);
        let has_multi_op = to_write_waiters.iter().any(|&(_, count, _)| count > 1);

        let complete_all_err = |err: WalError| {
            for &(idx, _, _) in &to_write_waiters {
                waiters[idx].complete(Err(err.clone()));
            }
            for &(dup_idx, _) in &same_batch_dups {
                waiters[dup_idx].complete(Err(err.clone()));
            }
        };

        let op_count_u32 = match u32::try_from(to_write_ops.len()) {
            Ok(v) => v,
            Err(_) => {
                complete_all_err(WalError::InvalidOp("batch op_count exceeds u32::MAX".into()));
                return;
            }
        };
        let (flags, payload) = if to_write_waiters.len() > 1 && has_multi_op {
            let tx_count_u32 = match u32::try_from(to_write_waiters.len()) {
                Ok(v) => v,
                Err(_) => {
                    complete_all_err(WalError::InvalidOp("tx_count exceeds u32::MAX".into()));
                    return;
                }
            };
            let ops_bytes = encode_ops(&to_write_ops);
            let mut buf = Vec::with_capacity(4 + to_write_waiters.len() * 4 + ops_bytes.len());
            buf.extend_from_slice(&tx_count_u32.to_le_bytes());
            for &(_, count, _) in &to_write_waiters {
                let c_u32 = match u32::try_from(count) {
                    Ok(v) => v,
                    Err(_) => {
                        complete_all_err(WalError::InvalidOp("waiter op_count exceeds u32::MAX".into()));
                        return;
                    }
                };
                buf.extend_from_slice(&c_u32.to_le_bytes());
            }
            buf.extend_from_slice(&ops_bytes);
            (WAL_BATCH_FLAG_TX_BOUNDARIES, buf)
        } else if to_write_waiters.len() == 1 && has_multi_op {
            (WAL_BATCH_FLAG_ATOMIC_TX, encode_ops(&to_write_ops))
        } else {
            (0_u32, encode_ops(&to_write_ops))
        };

        let payload_len_u32 = match u32::try_from(payload.len()) {
            Ok(v) => v,
            Err(_) => {
                complete_all_err(WalError::InvalidOp("batch payload exceeds u32::MAX".into()));
                return;
            }
        };
        let aligned_len = WalBatchHeader::aligned_frame_bytes(payload_len_u32);
        let bh = WalBatchHeader {
            op_count: op_count_u32,
            first_lsn,
            last_lsn,
            prev_lsn: core.durable_lsn,
            tx_timestamp_us: tx_ts,
            policy_epoch: next_policy_epoch,
            caller_grant_epoch: next_grant_epoch,
            payload_len: payload_len_u32,
            payload_crc32c: crc32c(&payload),
            flags,
        };
        let hdr_bytes = match bh.encode() {
            Ok(b) => b,
            Err(e) => {
                complete_all_err(WalError::Contract(e));
                return;
            }
        };
        let mut encoded_buf = Vec::with_capacity(aligned_len);
        encoded_buf.extend_from_slice(&hdr_bytes);
        encoded_buf.extend_from_slice(&payload);
        encoded_buf.extend_from_slice(&last_lsn.get().to_le_bytes());
        encoded_buf.resize(aligned_len, 0);
        let frame_bytes = encoded_buf.len() as u64;

        if core.active_offset + frame_bytes > self.cfg.segment_bytes
            && core.active_offset > WAL_SEGMENT_HEADER_BYTES as u64
        {
            let cur_durable = core.durable_lsn;
            let new_seg_id = core.active_segment_id + 1;
            if let Err((e, post_rename)) = Self::create_segment_on_fs(
                self.fs.as_ref(),
                &self.cfg,
                core.format_meta.store_uuid,
                new_seg_id,
                first_lsn,
            ) {
                if post_rename {
                    let reason = format!("WAL rollover sync_dir failed after rename: {e}");
                    core.poisoned = Some(reason.clone());
                    let _ = self
                        .fs
                        .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
                    for &(idx, _, _) in &to_write_waiters {
                        let (rid, _) = op_request_id_and_hash(&waiters[idx].ops[0]);
                        waiters[idx].complete(Err(WalError::OutcomeUnknown {
                            request_id: rid.map(|s| s.to_string()),
                            reason: reason.clone(),
                        }));
                    }
                    for &(dup_idx, _) in &same_batch_dups {
                        let (rid, _) = op_request_id_and_hash(&waiters[dup_idx].ops[0]);
                        waiters[dup_idx].complete(Err(WalError::OutcomeUnknown {
                            request_id: rid.map(|s| s.to_string()),
                            reason: reason.clone(),
                        }));
                    }
                } else {
                    complete_all_err(e);
                }
                return;
            }
            let mut sealed_seg_id = None;
            if let Some(last_seg) = core.segments.last_mut() {
                last_seg.sealed = true;
                last_seg.last_lsn = cur_durable;
                sealed_seg_id = Some(last_seg.segment_id);
            }
            if let Some(sid) = sealed_seg_id {
                self.fs.evict_cached_fd(&seg_rel_path(sid));
            }
            core.active_segment_id = new_seg_id;
            core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
            core.segments.push(WalSegmentInfo {
                segment_id: new_seg_id,
                first_lsn,
                last_lsn: cur_durable,
                bytes_on_disk: if self.cfg.preallocate {
                    self.cfg.segment_bytes
                } else {
                    WAL_SEGMENT_HEADER_BYTES as u64
                },
                sealed: false,
            });
        }

        let seg_path = seg_rel_path(core.active_segment_id);
        let write_off = core.active_offset;
        if let Err(e) = self.fs.write_at(&seg_path, write_off, &encoded_buf) {
            let reason = format!("write_at failed: {e}");
            core.poisoned = Some(reason.clone());
            let _ = self
                .fs
                .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
            for &(idx, _, _) in &to_write_waiters {
                let (rid, _) = op_request_id_and_hash(&waiters[idx].ops[0]);
                waiters[idx].complete(Err(WalError::OutcomeUnknown {
                    request_id: rid.map(|s| s.to_string()),
                    reason: reason.clone(),
                }));
            }
            for &(dup_idx, _) in &same_batch_dups {
                let (rid, _) = op_request_id_and_hash(&waiters[dup_idx].ops[0]);
                waiters[dup_idx].complete(Err(WalError::OutcomeUnknown {
                    request_id: rid.map(|s| s.to_string()),
                    reason: reason.clone(),
                }));
            }
            return;
        }

        trigger_failpoint(CrashFailpoint::PreWalFsync);

        if let Err(e) = self.fs.full_sync_file(&seg_path) {
            let reason = format!("full_sync_file failed: {e}");
            core.poisoned = Some(reason.clone());
            let _ = self
                .fs
                .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
            for &(idx, _, _) in &to_write_waiters {
                let (rid, _) = op_request_id_and_hash(&waiters[idx].ops[0]);
                waiters[idx].complete(Err(WalError::OutcomeUnknown {
                    request_id: rid.map(|s| s.to_string()),
                    reason: reason.clone(),
                }));
            }
            for &(dup_idx, _) in &same_batch_dups {
                let (rid, _) = op_request_id_and_hash(&waiters[dup_idx].ops[0]);
                waiters[dup_idx].complete(Err(WalError::OutcomeUnknown {
                    request_id: rid.map(|s| s.to_string()),
                    reason: reason.clone(),
                }));
            }
            return;
        }

        trigger_failpoint(CrashFailpoint::PostWalFsyncPreAck);

        core.active_offset += frame_bytes;
        core.durable_lsn = last_lsn;
        core.policy_epoch = next_policy_epoch;
        core.caller_grant_epoch = next_grant_epoch;
        core.total_batches_committed += 1;
        core.total_ops_committed += to_write_ops.len() as u64;
        core.total_wal_bytes_written += frame_bytes;
        let cur_off = core.active_offset;
        if let Some(last_seg) = core.segments.last_mut() {
            last_seg.last_lsn = last_lsn;
            last_seg.bytes_on_disk = last_seg.bytes_on_disk.max(cur_off);
        }

        let batch_writers = to_write_waiters.len();
        let mut batch_tail = Vec::with_capacity(to_write_ops.len());
        let mut op_iter = to_write_ops.into_iter();
        let mut cur_lsn_val = first_lsn.get();
        let mut completions: Vec<(usize, Lsn)> = Vec::with_capacity(to_write_waiters.len());
        for (w_idx, count, w_tx_fp) in to_write_waiters {
            let tx_ops: Vec<WalOp> = op_iter.by_ref().take(count).collect();
            let waiter_last_lsn = apply_committed_tx_ops(
                &mut core,
                Lsn(cur_lsn_val),
                tx_ops.into_iter(),
                w_tx_fp.as_deref(),
                tx_ts,
                &mut batch_tail,
            );
            cur_lsn_val += count as u64;
            completions.push((w_idx, waiter_last_lsn));
        }
        core.tail_head = TailBatchNode::push_onto(core.tail_head.take(), batch_tail);
        self.publish_snapshot(&mut core);
        drop(core);
        let mut primary_lsns: HashMap<usize, Lsn> = HashMap::with_capacity(completions.len());
        for (w_idx, waiter_last_lsn) in completions {
            primary_lsns.insert(w_idx, waiter_last_lsn);
            waiters[w_idx].complete(Ok(CommitReceipt {
                lsn: waiter_last_lsn,
                policy_epoch: next_policy_epoch,
                caller_grant_epoch: next_grant_epoch,
                batch_size: batch_writers,
                idempotent_replay: false,
            }));
        }
        for (dup_idx, primary_idx) in same_batch_dups {
            if let Some(&lsn) = primary_lsns.get(&primary_idx) {
                waiters[dup_idx].complete(Ok(CommitReceipt {
                    lsn,
                    policy_epoch: next_policy_epoch,
                    caller_grant_epoch: next_grant_epoch,
                    batch_size: batch_writers,
                    idempotent_replay: true,
                }));
            } else {
                waiters[dup_idx].complete(Err(WalError::IdempotencyConflict(
                    "duplicate waiter matched no committed primary waiter".into(),
                )));
            }
        }
    }

    fn publish_snapshot(&self, core: &mut WalCore) {
        core.refresh_published_base_mask_if_needed();
        let snap = Arc::new(PublishedWalSnapshot {
            checkpoint_lsn: core.checkpoint_lsn,
            durable_lsn: core.durable_lsn,
            policy_epoch: core.policy_epoch,
            caller_grant_epoch: core.caller_grant_epoch,
            base_mask: Arc::clone(&core.published_base_mask),
            base_known_acl: Arc::clone(&core.published_base_known_acl),
            base_lsn: core.published_base_lsn,
            tail_head: core.tail_head.clone(),
            materialized_mask: OnceLock::new(),
            materialized_tail_ops: OnceLock::new(),
        });
        *self.published_snap.write().unwrap() = snap;
        self.durable_lsn_atomic
            .store(core.durable_lsn.get(), Ordering::Release);
    }

    pub fn snapshot_coords(&self) -> (Lsn, Lsn, u64, u64, WalTailMask) {
        let (cp, dur, pe, ge, mask) = self.snapshot_coords_arc();
        (cp, dur, pe, ge, (*mask).clone())
    }

    /// Zero-clone Arc-shared snapshot coordinates + tail mask for hot readers.
    pub fn snapshot_coords_arc(&self) -> (Lsn, Lsn, u64, u64, Arc<WalTailMask>) {
        let snap = Arc::clone(&self.published_snap.read().unwrap());
        (
            snap.checkpoint_lsn,
            snap.durable_lsn,
            snap.policy_epoch,
            snap.caller_grant_epoch,
            snap.wal_tail_mask(),
        )
    }

    /// Atomically returns consistent coordinates, Arc-shared tail mask, and the exact matching
    /// Arc-shared WAL tail ops covering `(checkpoint_lsn, durable_lsn]` so concurrent checkpoints
    /// never split mask and ops.
    pub fn snapshot_with_tail_ops(&self) -> WalTailSnapshot {
        let snap = Arc::clone(&self.published_snap.read().unwrap());
        (
            snap.checkpoint_lsn,
            snap.durable_lsn,
            snap.policy_epoch,
            snap.caller_grant_epoch,
            snap.wal_tail_mask(),
            snap.tail_ops_arc(),
        )
    }

    /// Returns WAL tail ops strictly after `since_lsn`, failing closed if `since_lsn` has already
    /// been pruned below `checkpoint_lsn`.
    pub fn tail_ops_since(&self, since_lsn: Lsn) -> Result<Vec<(Lsn, WalOp)>, WalError> {
        let snap = Arc::clone(&self.published_snap.read().unwrap());
        if since_lsn < snap.checkpoint_lsn {
            return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                expected: snap.checkpoint_lsn,
                found: since_lsn,
            }));
        }
        Ok(TailBatchNode::collect_after_arcs(&snap.tail_head, since_lsn)
            .into_iter()
            .map(|e| (*e).clone())
            .collect())
    }

    pub fn durable_lsn(&self) -> Lsn {
        Lsn(self.durable_lsn_atomic.load(Ordering::Acquire))
    }

    pub fn checkpoint_lsn(&self) -> Lsn {
        self.published_snap.read().unwrap().checkpoint_lsn
    }

    pub fn epochs(&self) -> (u64, u64) {
        let snap = self.published_snap.read().unwrap();
        (snap.policy_epoch, snap.caller_grant_epoch)
    }

    pub fn ensure_min_epochs(&self, policy_epoch: u64, caller_grant_epoch: u64) {
        let mut core = self.core.lock().unwrap();
        let mut changed = false;
        if policy_epoch > core.policy_epoch {
            core.policy_epoch = policy_epoch;
            changed = true;
        }
        if caller_grant_epoch > core.caller_grant_epoch {
            core.caller_grant_epoch = caller_grant_epoch;
            changed = true;
        }
        if changed {
            self.publish_snapshot(&mut core);
        }
    }

    pub fn get_write_request(&self, request_id: &str) -> WriteRequestReceiptV2 {
        let core = self.core.lock().unwrap();
        if let Some(rec) = core.idempotency.get(request_id) {
            return rec.clone();
        }
        if core.poisoned.is_some() {
            return WriteRequestReceiptV2 {
                request_id: request_id.to_string(),
                status: WriteRequestStatus::Unknown,
                epoch: None,
                lsn: None,
                checkpoint_state: None,
                payload_sha256: None,
                committed_at_us: None,
            };
        }
        WriteRequestReceiptV2 {
            request_id: request_id.to_string(),
            status: WriteRequestStatus::NotFound,
            epoch: None,
            lsn: None,
            checkpoint_state: None,
            payload_sha256: None,
            committed_at_us: None,
        }
    }

    pub fn register_consumer(&self, slot: WalConsumerSlot) {
        let mut core = self.core.lock().unwrap();
        core.consumers.retain(|c| c.consumer_id != slot.consumer_id);
        core.consumers.push(slot);
    }

    pub fn consumer_states(&self) -> Vec<WalConsumerSlot> {
        self.core.lock().unwrap().consumers.clone()
    }

    pub fn mark_checkpointed(&self, applied_lsn: Lsn, manifest_gen: u64) -> Result<Vec<u64>, WalError> {
        if self.cfg.read_only {
            return Err(WalError::InvalidOp(
                "read_only WAL refuses mark_checkpointed".into(),
            ));
        }
        {
            let core = self.core.lock().unwrap();
            if let Some(ref reason) = core.poisoned {
                return Err(WalError::Poisoned(reason.clone()));
            }
            if core.downgraded {
                return Err(downgraded_v1_error());
            }
            if applied_lsn > core.durable_lsn {
                return Err(WalError::InvalidOp(format!(
                    "cannot mark_checkpointed applied_lsn={} beyond durable_lsn={}",
                    applied_lsn.get(),
                    core.durable_lsn.get()
                )));
            }
            if applied_lsn < core.checkpoint_lsn {
                return Err(WalError::InvalidOp(format!(
                    "cannot mark_checkpointed regressive applied_lsn={} below checkpoint_lsn={}",
                    applied_lsn.get(),
                    core.checkpoint_lsn.get()
                )));
            }
        }

        self.commit_op(WalOp::CheckpointMarker {
            view: DerivedViewKind::StorageCheckpoint,
            applied_lsn,
            manifest_gen,
        })?;

        let mut core = self.core.lock().unwrap();
        if let Some(ref reason) = core.poisoned {
            return Err(WalError::Poisoned(reason.clone()));
        }
        if core.downgraded {
            return Err(downgraded_v1_error());
        }
        if applied_lsn > core.durable_lsn {
            return Err(WalError::InvalidOp(format!(
                "cannot mark_checkpointed applied_lsn={} beyond durable_lsn={}",
                applied_lsn.get(),
                core.durable_lsn.get()
            )));
        }
        if applied_lsn < core.checkpoint_lsn {
            return Err(WalError::InvalidOp(format!(
                "cannot mark_checkpointed regressive applied_lsn={} below checkpoint_lsn={}",
                applied_lsn.get(),
                core.checkpoint_lsn.get()
            )));
        }
        if applied_lsn > core.checkpoint_lsn {
            core.checkpoint_lsn = applied_lsn;
        }
        let cp_cur = core.checkpoint_lsn;
        for c in &mut core.consumers {
            if c.kind == WalConsumerKind::IndexCheckpointer {
                c.state = WalConsumerState::Active {
                    acked_lsn: cp_cur,
                    last_heartbeat_us: now_us(),
                };
            }
        }
        for rec in core.idempotency.values_mut() {
            if let Some(lsn) = rec.lsn
                && lsn <= cp_cur
            {
                rec.checkpoint_state = Some(CheckpointState::Checkpointed);
            }
        }
        let cp = core.checkpoint_lsn;
        let all_tail = TailBatchNode::collect_all_arcs(&core.tail_head);
        let mut remaining_tail: Vec<Arc<(Lsn, WalOp)>> = Vec::new();
        for entry in all_tail {
            if entry.0 <= cp {
                record_known_acl_policy(&mut core.checkpoint_acl_policies, entry.0, &entry.1);
            } else {
                remaining_tail.push(entry);
            }
        }
        let mut new_known = core.checkpoint_acl_policies.clone();
        let mut new_mask = WalTailMask::default();
        for entry in &remaining_tail {
            apply_op_to_tail_mask(&mut new_mask, &mut new_known, entry.0, &entry.1);
        }
        core.tail_head = TailBatchNode::push_onto(None, remaining_tail);
        core.known_acl_policies = new_known;
        core.wal_tail_mask = new_mask;
        core.reset_published_base_mask();
        Self::prune_bounded_checkpointed_receipts(&mut core.idempotency);
        // Publish updated checkpoint_lsn, wal_tail_mask, and tail_ops immediately so readers never
        // observe stale coordinates if receipt persistence or segment unlinking fails.
        self.publish_snapshot(&mut core);

        let cp_lsn = core.checkpoint_lsn;
        let active_seg_id = core.active_segment_id;
        let segs_snapshot = core.segments.clone();
        let mut candidate_consumers = core.consumers.clone();
        let mut reclaimed = enforce_wal_retention_cap(
            self.cfg.max_wal_retain_bytes,
            cp_lsn,
            now_us(),
            &segs_snapshot,
            &mut candidate_consumers,
        );
        reclaimed.retain(|&sid| sid != active_seg_id);
        reclaimed.sort_unstable();

        // Persist idempotency receipts and checkpoint ACL policy flags (unconditionally before any
        // prefix reclamation, even when empty) BEFORE unlinking any reclaimed segments.
        if !self.cfg.read_only && (!core.idempotency.is_empty() || !reclaimed.is_empty()) {
            Self::persist_idempotency_receipts(self.fs.as_ref(), &core.idempotency)?;
        }
        if !self.cfg.read_only && (!core.checkpoint_acl_policies.is_empty() || !reclaimed.is_empty()) {
            Self::persist_acl_policy_state(self.fs.as_ref(), &core.checkpoint_acl_policies)?;
        }

        // Unlink reclaimed segments strictly in ascending segment_id order with a per-unlink
        // directory barrier, stopping at the first error so surviving segments never have an LSN gap.
        let mut actually_reclaimed: Vec<u64> = Vec::with_capacity(reclaimed.len());
        let mut unlink_err: Option<WalError> = None;
        for &seg_id in &reclaimed {
            match self
                .fs
                .remove_file(&seg_rel_path(seg_id))
                .and_then(|()| self.fs.sync_dir(Path::new(WAL_DIR)))
            {
                Ok(()) => actually_reclaimed.push(seg_id),
                Err(e) => {
                    unlink_err = Some(e.into());
                    break;
                }
            }
        }

        if !actually_reclaimed.is_empty() {
            let rset: BTreeSet<u64> = actually_reclaimed.iter().copied().collect();
            core.segments.retain(|s| !rset.contains(&s.segment_id));
            if actually_reclaimed.len() == reclaimed.len() {
                core.consumers = candidate_consumers;
            } else {
                // Partial prefix unlinked before I/O error: evict only consumers lagging below the actual new floor.
                let ts = now_us();
                if let Some(new_floor) = core.segments.first().map(|s| s.first_lsn) {
                    for c in &mut core.consumers {
                        if c.kind == WalConsumerKind::IndexCheckpointer {
                            continue;
                        }
                        match &mut c.state {
                            WalConsumerState::Active { acked_lsn, .. }
                                if acked_lsn.get().saturating_add(1) < new_floor.get() =>
                            {
                                c.state = WalConsumerState::EvictedRequiresSnapshotResync {
                                    evicted_at_lsn: *acked_lsn,
                                    new_wal_floor_lsn: new_floor,
                                    evicted_at_us: ts,
                                };
                            }
                            WalConsumerState::EvictedRequiresSnapshotResync {
                                new_wal_floor_lsn,
                                ..
                            } if *new_wal_floor_lsn < new_floor => {
                                *new_wal_floor_lsn = new_floor;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        self.publish_snapshot(&mut core);
        if let Some(err) = unlink_err {
            return Err(err);
        }
        Ok(actually_reclaimed)
    }

    pub fn physical_scrub_wal(&self, checkpoint_lsn: Lsn) -> Result<usize, WalError> {
        if self.cfg.read_only {
            return Err(WalError::InvalidOp(
                "read_only WAL refuses physical_scrub_wal".into(),
            ));
        }
        let mut core = self.core.lock().unwrap();
        if let Some(ref reason) = core.poisoned {
            return Err(WalError::Poisoned(reason.clone()));
        }
        if core.downgraded {
            return Err(downgraded_v1_error());
        }
        if checkpoint_lsn > core.checkpoint_lsn {
            return Err(WalError::InvalidOp(format!(
                "cannot physically scrub WAL at checkpoint_lsn={} beyond durable checkpoint_lsn={}",
                checkpoint_lsn.get(),
                core.checkpoint_lsn.get()
            )));
        }
        let uncheckpointed_tail = TailBatchNode::collect_after_arcs(&core.tail_head, checkpoint_lsn);
        if let Some(entry) = uncheckpointed_tail
            .iter()
            .find(|e| !matches!(e.1, WalOp::CheckpointMarker { .. }))
        {
            let lsn = entry.0;
            return Err(WalError::InvalidOp(format!(
                "cannot physically scrub WAL at checkpoint_lsn={} while uncheckpointed operation at lsn={} remains (durable_lsn={})",
                checkpoint_lsn.get(),
                lsn.get(),
                core.durable_lsn.get()
            )));
        }
        let mut old_seg_set: BTreeSet<u64> = core.segments.iter().map(|s| s.segment_id).collect();
        for name in self.fs.list_dir(Path::new(WAL_DIR))? {
            if let Some(sid) = parse_seg_id(&name) {
                old_seg_set.insert(sid);
            }
        }
        let max_known_seg = old_seg_set
            .iter()
            .copied()
            .max()
            .unwrap_or(0)
            .max(core.active_segment_id);
        let new_seg_id = max_known_seg + 1;
        let prev_lsn = core.durable_lsn;
        let base_lsn = Lsn(prev_lsn.get() + 1);
        if let Err((err, post_rename)) = Self::create_segment_on_fs(
            self.fs.as_ref(),
            &self.cfg,
            core.format_meta.store_uuid,
            new_seg_id,
            base_lsn,
        ) {
            if post_rename {
                let reason = format!("physical_scrub_wal sync_dir failed after rename: {err}");
                core.poisoned = Some(reason.clone());
                let _ = self
                    .fs
                    .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
                return Err(WalError::OutcomeUnknown {
                    request_id: None,
                    reason,
                });
            }
            return Err(err);
        }

        // Write a clean zero-user-data CheckpointMarker carrying durable checkpoint_lsn,
        // policy_epoch, and caller_grant_epoch so reopening after scrub never resets epochs or LSNs!
        let marker_lsn = base_lsn;
        let marker_op = WalOp::CheckpointMarker {
            view: DerivedViewKind::StorageCheckpoint,
            applied_lsn: marker_lsn,
            manifest_gen: 0,
        };
        let payload = encode_ops(&[marker_op]);
        let frame_bytes = WalBatchHeader::aligned_frame_bytes(payload.len() as u32) as u64;
        let bh = WalBatchHeader {
            op_count: 1,
            first_lsn: marker_lsn,
            last_lsn: marker_lsn,
            prev_lsn,
            tx_timestamp_us: now_us(),
            policy_epoch: core.policy_epoch,
            caller_grant_epoch: core.caller_grant_epoch,
            payload_len: payload.len() as u32,
            payload_crc32c: crc32c(&payload),
            flags: 0,
        };
        let hdr_bytes = bh.encode()?;
        let mut frame = Vec::with_capacity(frame_bytes as usize);
        frame.extend_from_slice(&hdr_bytes);
        frame.extend_from_slice(&payload);
        frame.extend_from_slice(&marker_lsn.get().to_le_bytes());
        frame.resize(frame_bytes as usize, 0);

        let new_seg_path = seg_rel_path(new_seg_id);
        if let Err(e) = self
            .fs
            .write_at(&new_seg_path, WAL_SEGMENT_HEADER_BYTES as u64, &frame)
            .and_then(|()| self.fs.full_sync_file(&new_seg_path))
        {
            let _ = self.fs.remove_file(&new_seg_path);
            let _ = self.fs.sync_dir(Path::new(WAL_DIR));
            let reason = format!("physical_scrub_wal write/sync failed: {e}");
            core.poisoned = Some(reason.clone());
            let _ = self
                .fs
                .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
            return Err(WalError::OutcomeUnknown {
                request_id: None,
                reason,
            });
        }

        // The new segment is now durably synced on disk; advance core active coordinates and seal prior segments.
        let cur_durable_before_scrub = prev_lsn;
        let mut sealed_seg_id = None;
        if let Some(last_seg) = core.segments.last_mut() {
            last_seg.sealed = true;
            last_seg.last_lsn = cur_durable_before_scrub;
            sealed_seg_id = Some(last_seg.segment_id);
        }
        if let Some(sid) = sealed_seg_id {
            self.fs.evict_cached_fd(&seg_rel_path(sid));
        }
        core.active_segment_id = new_seg_id;
        core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64 + frame_bytes;
        core.durable_lsn = marker_lsn;
        core.checkpoint_lsn = core.checkpoint_lsn.max(checkpoint_lsn).max(marker_lsn);
        let cp_cur = core.checkpoint_lsn;
        for rec in core.idempotency.values_mut() {
            if let Some(lsn) = rec.lsn
                && lsn <= cp_cur
            {
                rec.checkpoint_state = Some(CheckpointState::Checkpointed);
            }
        }
        for entry in TailBatchNode::collect_all_arcs(&core.tail_head) {
            record_known_acl_policy(&mut core.checkpoint_acl_policies, entry.0, &entry.1);
        }
        core.known_acl_policies = core.checkpoint_acl_policies.clone();
        core.tail_head = None;
        core.wal_tail_mask = WalTailMask::default();
        core.reset_published_base_mask();
        Self::prune_bounded_checkpointed_receipts(&mut core.idempotency);
        core.segments.push(WalSegmentInfo {
            segment_id: new_seg_id,
            first_lsn: base_lsn,
            last_lsn: marker_lsn,
            bytes_on_disk: if self.cfg.preallocate {
                self.cfg.segment_bytes
            } else {
                WAL_SEGMENT_HEADER_BYTES as u64 + frame_bytes
            },
            sealed: false,
        });

        // Persist idempotency receipts and checkpoint ACL policy flags (even when empty) BEFORE
        // unlinking any old segments so reopen can require both sidecars whenever first_base > 1.
        if let Err(e) = Self::persist_idempotency_receipts(self.fs.as_ref(), &core.idempotency) {
            self.publish_snapshot(&mut core);
            return Err(e);
        }
        if let Err(e) =
            Self::persist_acl_policy_state(self.fs.as_ref(), &core.checkpoint_acl_policies)
        {
            self.publish_snapshot(&mut core);
            return Err(e);
        }

        // Unlink old segments strictly in ascending segment_id order with per-unlink sync_dir barriers,
        // stopping at the first error so surviving segments remain a contiguous suffix with zero LSN gaps.
        let mut removed_ids: BTreeSet<u64> = BTreeSet::new();
        let mut unlink_err: Option<WalError> = None;
        for sid in old_seg_set {
            if sid == new_seg_id {
                continue;
            }
            match self
                .fs
                .remove_file(&seg_rel_path(sid))
                .and_then(|()| self.fs.sync_dir(Path::new(WAL_DIR)))
            {
                Ok(()) => {
                    removed_ids.insert(sid);
                }
                Err(e) => {
                    unlink_err = Some(e.into());
                    break;
                }
            }
        }
        if !removed_ids.is_empty() {
            core.segments.retain(|s| !removed_ids.contains(&s.segment_id));
        }

        // Update IndexCheckpointer and evict active non-checkpoint consumers whose cursor falls below the new WAL floor.
        let ts = now_us();
        let new_floor = core.segments.first().map(|s| s.first_lsn).unwrap_or(base_lsn);
        for c in &mut core.consumers {
            if c.kind == WalConsumerKind::IndexCheckpointer {
                c.state = WalConsumerState::Active {
                    acked_lsn: cp_cur,
                    last_heartbeat_us: ts,
                };
                continue;
            }
            if !removed_ids.is_empty() {
                match &mut c.state {
                    WalConsumerState::Active { acked_lsn, .. }
                        if acked_lsn.get().saturating_add(1) < new_floor.get() =>
                    {
                        c.state = WalConsumerState::EvictedRequiresSnapshotResync {
                            evicted_at_lsn: *acked_lsn,
                            new_wal_floor_lsn: new_floor,
                            evicted_at_us: ts,
                        };
                    }
                    WalConsumerState::EvictedRequiresSnapshotResync {
                        new_wal_floor_lsn,
                        ..
                    } if *new_wal_floor_lsn < new_floor => {
                        *new_wal_floor_lsn = new_floor;
                    }
                    _ => {}
                }
            }
        }

        self.publish_snapshot(&mut core);
        if let Some(err) = unlink_err {
            return Err(err);
        }
        Ok(removed_ids.len())
    }

    pub fn downgrade_to_v1(&self, live_pages: u64) -> Result<DowngradeToV1Receipt, WalError> {
        static NEXT_V1_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
        if self.cfg.read_only {
            return Err(WalError::InvalidOp(
                "read_only WAL refuses downgrade_to_v1".into(),
            ));
        }
        let mut core = self.core.lock().unwrap();
        if let Some(ref reason) = core.poisoned {
            return Err(WalError::Poisoned(reason.clone()));
        }
        if core.downgraded {
            return Err(downgraded_v1_error());
        }
        let uncheckpointed_tail = TailBatchNode::collect_all_arcs(&core.tail_head);
        if let Some(entry) = uncheckpointed_tail
            .iter()
            .find(|e| !matches!(e.1, WalOp::CheckpointMarker { .. }))
        {
            let lsn = entry.0;
            return Err(WalError::InvalidOp(format!(
                "cannot downgrade_to_v1 while uncheckpointed WAL operation at lsn={} remains (checkpoint_lsn={}, durable_lsn={})",
                lsn.get(),
                core.checkpoint_lsn.get(),
                core.durable_lsn.get()
            )));
        }
        let drained_lsn = core.durable_lsn;
        let mut v1_bytes = Vec::with_capacity(32);
        v1_bytes.extend_from_slice(STORE_FORMAT_MAGIC_V1);
        v1_bytes.extend_from_slice(&STORE_FORMAT_VERSION_V1.to_le_bytes());
        v1_bytes.extend_from_slice(&now_us().to_le_bytes());
        let seq = NEXT_V1_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_str = format!("format.meta.v1.tmp.{}.{seq}", std::process::id());
        let tmp = Path::new(&tmp_str);
        let _ = self.fs.remove_file(tmp);
        if let Err(e) = self
            .fs
            .write_at(tmp, 0, &v1_bytes)
            .and_then(|()| self.fs.full_sync_file(tmp))
        {
            let _ = self.fs.remove_file(tmp);
            return Err(e.into());
        }
        // Establish terminal write fence BEFORE flipping format.meta to v1 so neither queued
        // nor subsequent v2 writers can ever recreate or append to WAL segments after downgrade.
        core.downgraded = true;
        self.downgraded_atomic.store(true, Ordering::Release);

        let finalize = (|| -> Result<u64, WalError> {
            self.fs.atomic_rename(tmp, Path::new(FORMAT_META_PATH))?;
            self.fs.sync_dir(Path::new(""))?;

            let mut all_seg_ids: BTreeSet<u64> =
                core.segments.iter().map(|s| s.segment_id).collect();
            for name in self.fs.list_dir(Path::new(WAL_DIR))? {
                if let Some(sid) = parse_seg_id(&name) {
                    all_seg_ids.insert(sid);
                }
            }
            let mut removed = 0_u64;
            for sid in all_seg_ids {
                self.fs.remove_file(&seg_rel_path(sid))?;
                removed += 1;
            }
            match self.fs.remove_file(Path::new(IDEMPOTENCY_RECEIPTS_PATH)) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            match self.fs.remove_file(Path::new(ACL_POLICY_STATE_PATH)) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            self.fs.sync_dir(Path::new(WAL_DIR))?;
            Ok(removed)
        })();

        let removed = match finalize {
            Ok(r) => r,
            Err(e) => {
                let reason = format!("downgrade_to_v1 failed after format fence: {e}");
                core.poisoned = Some(reason.clone());
                let _ = self
                    .fs
                    .write_atomic_0600(Path::new(POISON_MARKER_PATH), reason.as_bytes());
                return Err(e);
            }
        };

        core.segments.clear();
        core.tail_head = None;
        core.wal_tail_mask = WalTailMask::default();
        core.reset_published_base_mask();
        core.idempotency.clear();
        self.publish_snapshot(&mut core);
        Ok(DowngradeToV1Receipt {
            drained_through_lsn: drained_lsn,
            live_pages_materialized: live_pages,
            wal_segments_removed: removed,
            target_format_version: STORE_FORMAT_VERSION_V1,
        })
    }

    pub fn stats(&self) -> (u64, u64, u64, usize) {
        let core = self.core.lock().unwrap();
        (
            core.total_batches_committed,
            core.total_ops_committed,
            core.total_wal_bytes_written,
            core.segments.len(),
        )
    }

    pub fn format_meta(&self) -> StoreFormatV2Meta {
        self.core.lock().unwrap().format_meta
    }

    pub fn fs(&self) -> &Arc<dyn DurableFs> {
        &self.fs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::SimDiskFs;
    use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};

    fn sample_put(slot: u32, req: Option<&str>) -> WalOp {
        WalOp::PutPage {
            dense_slot: slot,
            page_id: (slot as u64) + 1,
            source_id: "default".into(),
            slug: format!("doc-{slot}"),
            title: format!("Doc {slot}"),
            page_type: "note".into(),
            body: format!("body content for slot {slot}"),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 1_700_000_000_000_000,
            revision: 1,
            chunks: vec![],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: slot,
                dst_slot: slot + 1,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            }],
            request_id: req.map(|s| s.to_string()),
            payload_sha256: req.map(|s| format!("sha-{s}")),
        }
    }

    #[test]
    fn simdisk_power_loss_and_w1_missing_fsync_positive_control() {
        let bad_fs = Arc::new(SimDiskFs::new());
        let cfg = WalConfig {
            segment_bytes: 256 * 1024,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(bad_fs.clone(), cfg.clone(), [0x11; 16]).unwrap();
        bad_fs.set_skip_fsync_bug(true);
        for i in 0..20 {
            wal.commit_op(sample_put(i, None)).unwrap();
        }
        assert_eq!(wal.durable_lsn(), Lsn(20));
        bad_fs.crash_drop_unsynced();
        bad_fs.set_skip_fsync_bug(false);
        let (_, rec_bad) = WalEngine::open_or_create(bad_fs.clone(), cfg.clone(), [0x11; 16]).unwrap();
        assert_eq!(rec_bad.durable_lsn, Lsn::ZERO, "W1 control must lose all 20 unsynced writes!");

        let good_fs = Arc::new(SimDiskFs::new());
        let (wal2, _) = WalEngine::open_or_create(good_fs.clone(), cfg.clone(), [0x22; 16]).unwrap();
        for i in 0..20 {
            wal2.commit_op(sample_put(i, Some(&format!("req-{i}")))).unwrap();
        }
        good_fs.crash_drop_unsynced();
        let (_, rec_good) = WalEngine::open_or_create(good_fs.clone(), cfg.clone(), [0x22; 16]).unwrap();
        assert_eq!(rec_good.durable_lsn, Lsn(20));
        assert_eq!(rec_good.recovered_ops.len(), 20);
    }

    #[test]
    fn eio_poisons_kernel_and_returns_outcome_unknown() {
        let fs = Arc::new(SimDiskFs::new());
        let cfg = WalConfig {
            segment_bytes: 256 * 1024,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg, [0x33; 16]).unwrap();
        wal.commit_op(sample_put(1, Some("ok-1"))).unwrap();
        fs.set_inject_eio(true);
        let err = wal.commit_op(sample_put(2, Some("fail-2"))).unwrap_err();
        assert!(matches!(err, WalError::OutcomeUnknown { .. }));
        assert_eq!(wal.durable_lsn(), Lsn(1));
        assert_eq!(wal.get_write_request("fail-2").status, WriteRequestStatus::Unknown);
        fs.set_inject_eio(false);
        let err2 = wal.commit_op(sample_put(3, None)).unwrap_err();
        assert!(matches!(err2, WalError::Poisoned(_)));
    }

    #[test]
    fn concurrent_group_commit_zero_cross_writer_contamination() {
        let fs = Arc::new(SimDiskFs::new());
        let cfg = WalConfig {
            segment_bytes: 4 * 1024 * 1024,
            gc_max_wait_ms: 2,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg, [0x44; 16]).unwrap();
        std::thread::scope(|s| {
            for t in 0..16_u32 {
                let w = Arc::clone(&wal);
                s.spawn(move || {
                    for k in 0..10_u32 {
                        let slot = t * 100 + k;
                        if k == 5 {
                            let mut bad = sample_put(slot, None);
                            if let WalOp::PutPage { slug, .. } = &mut bad {
                                slug.clear();
                            }
                            assert!(matches!(w.commit_op(bad), Err(WalError::InvalidOp(_))));
                        } else {
                            w.commit_op(sample_put(slot, None)).unwrap();
                        }
                    }
                });
            }
        });
        assert_eq!(wal.durable_lsn(), Lsn(16 * 9));
    }

    #[test]
    fn downgrade_to_v1_and_v2_fence_rejection() {
        let fs = Arc::new(SimDiskFs::new());
        let cfg = WalConfig {
            segment_bytes: 256 * 1024,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0x55; 16]).unwrap();
        let rec = wal.commit_op(sample_put(0, None)).unwrap();
        // Refuses while uncheckpointed ops remain
        assert!(matches!(wal.downgrade_to_v1(1), Err(WalError::InvalidOp(_))));
        wal.mark_checkpointed(rec.lsn, 1).unwrap();
        let receipt = wal.downgrade_to_v1(1).unwrap();
        assert_eq!(receipt.target_format_version, STORE_FORMAT_VERSION_V1);
        assert!(receipt.drained_through_lsn >= Lsn(1));
        // Terminal write fence rejects subsequent commits and maintenance calls
        assert!(matches!(
            wal.commit_op(sample_put(1, None)),
            Err(WalError::Contract(ContractError::UnsupportedVersion {
                found: 1,
                expected: 2
            }))
        ));
        assert!(matches!(
            wal.commit_ops_atomic(vec![sample_put(2, None)]),
            Err(WalError::Contract(ContractError::UnsupportedVersion {
                found: 1,
                expected: 2
            }))
        ));
        let err = match WalEngine::open_or_create(fs.clone(), cfg, [0x55; 16]) {
            Err(e) => e,
            Ok(_) => panic!("expected UnsupportedVersion error"),
        };
        assert!(matches!(
            err,
            WalError::Contract(ContractError::UnsupportedVersion { found: 1, expected: 2 })
        ));
    }

    #[test]
    fn prune_bounded_checkpointed_receipts_evicts_whole_transactions_atomically() {
        let mut map = HashMap::new();
        // Insert a 3-op multi-op transaction at LSN 10 (all 3 receipts share lsn=10).
        for idx in 0..3 {
            map.insert(
                format!("tx-oldest-{idx}"),
                WriteRequestReceiptV2 {
                    request_id: format!("tx-oldest-{idx}"),
                    status: WriteRequestStatus::Committed,
                    epoch: Some(10),
                    lsn: Some(Lsn(10)),
                    checkpoint_state: Some(CheckpointState::Checkpointed),
                    payload_sha256: Some("fp-10".into()),
                    committed_at_us: Some(10),
                },
            );
        }
        // Fill remaining capacity so total == MAX_RETAINED_CHECKPOINTED_RECEIPTS + 1 (excess = 1).
        for i in 0..(MAX_RETAINED_CHECKPOINTED_RECEIPTS - 2) {
            let lsn_v = 100 + i as u64;
            map.insert(
                format!("tx-{lsn_v}"),
                WriteRequestReceiptV2 {
                    request_id: format!("tx-{lsn_v}"),
                    status: WriteRequestStatus::Committed,
                    epoch: Some(lsn_v),
                    lsn: Some(Lsn(lsn_v)),
                    checkpoint_state: Some(CheckpointState::Checkpointed),
                    payload_sha256: None,
                    committed_at_us: Some(lsn_v as i64),
                },
            );
        }
        assert_eq!(map.len(), MAX_RETAINED_CHECKPOINTED_RECEIPTS + 1);
        WalEngine::prune_bounded_checkpointed_receipts(&mut map);
        // All 3 companion receipts from LSN 10 must be evicted together (never split mid-tx).
        let remaining_lsn10 = (0..3)
            .filter(|idx| map.contains_key(&format!("tx-oldest-{idx}")))
            .count();
        assert_eq!(
            remaining_lsn10, 0,
            "boundary transaction at LSN 10 must be pruned whole, never half-evicted"
        );
        assert_eq!(map.len(), MAX_RETAINED_CHECKPOINTED_RECEIPTS - 2);
    }
}
