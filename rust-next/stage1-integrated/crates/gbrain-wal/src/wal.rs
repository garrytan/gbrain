#![forbid(unsafe_code)]

use crate::codec::{decode_ops, encode_op, encode_ops};
use sha2::{Digest, Sha256};
use crate::fs::trigger_failpoint;
use gbrain_contract::{
    CheckpointState, ContractError, CrashFailpoint, DEFAULT_GROUP_COMMIT_MAX_OPS,
    DEFAULT_MAX_WAL_RETAIN_BYTES, DEFAULT_WAL_SEGMENT_BYTES, DerivedViewKind, DowngradeToV1Receipt,
    DurableFs, Lsn, SEGMENT_MANIFEST_VERSION, STORE_FORMAT_MAGIC_V1, STORE_FORMAT_VERSION,
    STORE_FORMAT_VERSION_V1, StoreFormatV2Meta, WAL_BATCH_FLAG_ATOMIC_TX, WAL_BATCH_HEADER_BYTES,
    WAL_BATCH_TRAILER_BYTES, WAL_FLAG_PREALLOCATED, WAL_SEGMENT_HEADER_BYTES, WAL_VERSION,
    WalBatchHeader, WalConsumerKind,
    WalConsumerSlot, WalConsumerState, WalOp, WalPolicyOverride, WalSegmentHeader, WalSegmentInfo,
    WalTailMask, WalWithdrawalEntry, WriteRequestReceiptV2, WriteRequestStatus, crc32c,
    enforce_wal_retention_cap,
};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FORMAT_META_PATH: &str = "format.meta";
const POISON_MARKER_PATH: &str = "poison.marker";
const WAL_DIR: &str = "wal";
const IDEMPOTENCY_RECEIPTS_PATH: &str = "wal/idempotency_receipts.json";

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

struct PendingWaiter {
    ops: Vec<WalOp>,
    result: Mutex<Option<Result<CommitReceipt, WalError>>>,
    cvar: Condvar,
}

impl PendingWaiter {
    fn new(ops: Vec<WalOp>) -> Arc<Self> {
        Arc::new(Self {
            ops,
            result: Mutex::new(None),
            cvar: Condvar::new(),
        })
    }

    fn complete(&self, res: Result<CommitReceipt, WalError>) {
        let mut g = self.result.lock().unwrap();
        *g = Some(res);
        self.cvar.notify_one();
    }

    fn wait(&self) -> Result<CommitReceipt, WalError> {
        let mut g = self.result.lock().unwrap();
        while g.is_none() {
            g = self.cvar.wait(g).unwrap();
        }
        g.take().unwrap()
    }
}

struct GroupQueue {
    pending: VecDeque<Arc<PendingWaiter>>,
    flushing: bool,
    last_batch_len: usize,
    last_commit_at: Option<Instant>,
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
    tail_ops: Vec<(Lsn, WalOp)>,
    idempotency: HashMap<String, WriteRequestReceiptV2>,
    consumers: Vec<WalConsumerSlot>,
    poisoned: Option<String>,
    downgraded: bool,
    total_batches_committed: u64,
    total_ops_committed: u64,
    total_wal_bytes_written: u64,
}

#[derive(Clone)]
struct PublishedWalSnapshot {
    checkpoint_lsn: Lsn,
    durable_lsn: Lsn,
    policy_epoch: u64,
    caller_grant_epoch: u64,
    wal_tail_mask: WalTailMask,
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
            effective_date_us,
            request_id,
            payload_sha256,
            ..
        } => {
            *effective_date_us = 0;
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
            ..
        }
        | WalOp::GrantPrincipal {
            new_caller_grant_epoch,
            ..
        } => {
            *new_caller_grant_epoch = 0;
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
                let h = payload_sha256
                    .clone()
                    .unwrap_or_else(|| canonical_op_payload_sha256(op));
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
            if slug.is_empty() || slug.contains("..") {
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
        WalOp::AssertStructuredFact { record, .. } => {
            if record.assertion_id == 0 || record.assertion_id > gbrain_contract::MAX_SAFE_INT {
                return Err(WalError::InvalidOp("assertion_id out of range".into()));
            }
            if record.supersedes == Some(record.assertion_id) {
                return Err(WalError::InvalidOp("assertion supersedes self".into()));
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

fn apply_op_to_tail_mask(mask: &mut WalTailMask, lsn: Lsn, op: &WalOp) {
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
            mask.policy_overrides.insert(
                *dense_slot,
                WalPolicyOverride {
                    acl_ref: *acl_ref,
                    is_public_world: *is_public_world,
                    lsn,
                },
            );
            mask.edge_deltas.extend_from_slice(edge_deltas);
        }
        WalOp::DeletePage { dense_slot, .. } | WalOp::PurgePage { dense_slot, .. } => {
            mask.deleted_or_purged_slots.insert(*dense_slot);
            mask.shadowed_slots.insert(*dense_slot, lsn);
        }
        WalOp::UpdatePolicy {
            acl_ref,
            is_public_world,
            affected_slots,
            ..
        } => {
            if !(*acl_ref == 0 && *is_public_world) {
                for ov in mask.policy_overrides.values_mut() {
                    if ov.acl_ref == *acl_ref {
                        ov.is_public_world = *is_public_world;
                        ov.lsn = lsn;
                    }
                }
            }
            for &slot in affected_slots {
                mask.policy_overrides.insert(
                    slot,
                    WalPolicyOverride {
                        acl_ref: *acl_ref,
                        is_public_world: *is_public_world,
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
                }
                Some(s) => {
                    if let Ok(rule_ref) = s.parse::<u32>() {
                        mask.revoked_rule_grants
                            .insert((principal_id.clone(), rule_ref), *new_caller_grant_epoch);
                        mask.revoked_rule_grants
                            .insert((alias, rule_ref), *new_caller_grant_epoch);
                    } else {
                        mask.revoked_principals
                            .insert(principal_id.clone(), *new_caller_grant_epoch);
                        mask.revoked_principals
                            .insert(alias, *new_caller_grant_epoch);
                    }
                }
            }
        }
        WalOp::GrantPrincipal {
            principal_id,
            acl_ref,
            ..
        } => {
            let alias = if let Some(bare) = principal_id.strip_prefix("member:") {
                bare.to_string()
            } else {
                format!("member:{principal_id}")
            };
            mask.revoked_principals.remove(principal_id);
            mask.revoked_principals.remove(&alias);
            mask.revoked_rule_grants
                .remove(&(principal_id.clone(), *acl_ref));
            mask.revoked_rule_grants.remove(&(alias, *acl_ref));
        }
        WalOp::MutateEdgesPacked { deltas, .. } => {
            mask.edge_deltas.extend_from_slice(deltas);
        }
        WalOp::WithdrawFact {
            source_id,
            subject,
            fingerprint_v2,
            fingerprint_v1,
            ..
        } => {
            mask.fact_tombstones.push(WalWithdrawalEntry {
                source_id: source_id.clone(),
                subject: subject.clone(),
                fingerprint_v2: *fingerprint_v2,
                fingerprint_v1: *fingerprint_v1,
                is_purge: false,
                lsn,
            });
        }
        WalOp::PurgeFact {
            source_id,
            subject,
            fingerprint_v2,
            ..
        } => {
            mask.fact_tombstones.push(WalWithdrawalEntry {
                source_id: source_id.clone(),
                subject: subject.clone(),
                fingerprint_v2: *fingerprint_v2,
                fingerprint_v1: [0_u8; 32],
                is_purge: true,
                lsn,
            });
        }
        _ => {}
    }
}

impl WalEngine {
    fn load_idempotency_receipts(
        fs: &dyn DurableFs,
    ) -> Result<HashMap<String, WriteRequestReceiptV2>, WalError> {
        let p = Path::new(IDEMPOTENCY_RECEIPTS_PATH);
        if !fs.exists(p) {
            return Ok(HashMap::new());
        }
        let raw = fs.read_all(p)?;
        let map: HashMap<String, WriteRequestReceiptV2> = serde_json::from_slice(&raw)
            .map_err(|e| WalError::Io(format!("corrupt idempotency_receipts.json: {e}")))?;
        Ok(map)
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

    pub fn open_or_create(
        fs: Arc<dyn DurableFs>,
        cfg: WalConfig,
        store_uuid: [u8; 16],
    ) -> Result<(Arc<Self>, WalRecoveredState), WalError> {
        let meta_path = Path::new(FORMAT_META_PATH);
        let poison_path = Path::new(POISON_MARKER_PATH);
        if fs.exists(poison_path) {
            let reason = fs
                .read_all(poison_path)
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_else(|| "poison.marker present".into());
            return Err(WalError::Poisoned(reason));
        }

        let format_meta = if fs.exists(meta_path) {
            let raw = fs.read_all(meta_path)?;
            StoreFormatV2Meta::decode(&raw)?
        } else if cfg.read_only {
            return Err(WalError::Io("format.meta missing in read_only mode".into()));
        } else {
            let meta = StoreFormatV2Meta {
                format_version: STORE_FORMAT_VERSION,
                segment_manifest_version: SEGMENT_MANIFEST_VERSION,
                store_uuid,
                created_at_us: now_us(),
                upgraded_from_v1_at_us: 0,
                withdrawal_backfill_completed: true,
            };
            let tmp = Path::new("format.meta.tmp");
            fs.write_at(tmp, 0, &meta.encode())?;
            fs.full_sync_file(tmp)?;
            fs.atomic_rename(tmp, meta_path)?;
            fs.sync_dir(Path::new(""))?;
            meta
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
        let mut seg_ids: Vec<u64> = wal_entries
            .into_iter()
            .filter_map(|n| parse_seg_id(&n))
            .collect();
        seg_ids.sort_unstable();
        let max_existing_seg_id = seg_ids.iter().copied().max().unwrap_or(0);

        let mut durable_lsn = Lsn::ZERO;
        let mut checkpoint_lsn = Lsn::ZERO;
        let mut policy_epoch = 0_u64;
        let mut caller_grant_epoch = 0_u64;
        let mut recovered_ops: Vec<(Lsn, WalOp)> = Vec::new();
        let mut segments: Vec<WalSegmentInfo> = Vec::new();
        let mut idempotency: HashMap<String, WriteRequestReceiptV2> =
            Self::load_idempotency_receipts(fs.as_ref())?;
        let mut torn_tail_fenced = false;
        let mut active_segment_id = 0_u64;
        let mut active_offset = WAL_SEGMENT_HEADER_BYTES as u64;

        let total_segs = seg_ids.len();
        for (idx, seg_id) in seg_ids.iter().copied().enumerate() {
            let is_last_seg = idx + 1 == total_segs;
            let rel = seg_rel_path(seg_id);
            let data = fs.read_all(&rel)?;
            if data.len() < WAL_SEGMENT_HEADER_BYTES {
                if is_last_seg {
                    torn_tail_fenced = true;
                    if !cfg.read_only {
                        let _ = fs.remove_file(&rel);
                        let _ = fs.sync_dir(Path::new(WAL_DIR));
                    }
                    break;
                }
                return Err(WalError::Contract(ContractError::CorruptHeader(
                    "truncated sealed WAL segment",
                )));
            }
            let hdr_arr: [u8; WAL_SEGMENT_HEADER_BYTES] = data[0..WAL_SEGMENT_HEADER_BYTES]
                .try_into()
                .unwrap();
            let sh = match WalSegmentHeader::decode(&hdr_arr) {
                Ok(v) => v,
                Err(_) if is_last_seg && hdr_arr.iter().all(|&b| b == 0) => {
                    torn_tail_fenced = true;
                    if !cfg.read_only {
                        let _ = fs.remove_file(&rel);
                        let _ = fs.sync_dir(Path::new(WAL_DIR));
                    }
                    break;
                }
                Err(e) => return Err(WalError::Contract(e)),
            };
            if sh.store_uuid != format_meta.store_uuid {
                return Err(WalError::Contract(ContractError::StoreUuidMismatch));
            }
            // If we scrubbed prior segments, durable_lsn can start from base_lsn - 1
            if durable_lsn == Lsn::ZERO && sh.base_lsn.get() > 1 {
                durable_lsn = Lsn(sh.base_lsn.get() - 1);
            }

            let mut off = WAL_SEGMENT_HEADER_BYTES;
            let mut seg_first_lsn = sh.base_lsn;
            let mut seg_last_lsn = Lsn(sh.base_lsn.get().saturating_sub(1));
            let mut saw_any_in_seg = false;

            let zero_tail_full = |rel: &Path, start: usize, total: usize| -> Result<(), WalError> {
                const CHUNK: usize = 256 * 1024;
                let zeros = vec![0_u8; CHUNK];
                let mut cur = start;
                while cur < total {
                    let n = (total - cur).min(CHUNK);
                    fs.write_at(rel, cur as u64, &zeros[..n])?;
                    cur += n;
                }
                fs.full_sync_file(rel)?;
                Ok(())
            };

            while off + WAL_BATCH_HEADER_BYTES <= data.len() {
                let bh_arr: [u8; WAL_BATCH_HEADER_BYTES] =
                    data[off..off + WAL_BATCH_HEADER_BYTES].try_into().unwrap();
                let maybe_bh = match WalBatchHeader::decode(&bh_arr) {
                    Ok(v) => v,
                    Err(e) => {
                        if is_last_seg {
                            torn_tail_fenced = true;
                            if !cfg.read_only {
                                zero_tail_full(&rel, off, data.len())?;
                            }
                            break;
                        } else {
                            return Err(WalError::Contract(e));
                        }
                    }
                };
                let Some(bh) = maybe_bh else {
                    if data[off..].iter().any(|&b| b != 0) {
                        if is_last_seg {
                            torn_tail_fenced = true;
                            if !cfg.read_only {
                                zero_tail_full(&rel, off, data.len())?;
                            }
                        } else {
                            return Err(WalError::Contract(ContractError::CorruptHeader(
                                "non-zero tail bytes after zero gap in sealed segment",
                            )));
                        }
                    }
                    break;
                };

                let frame_len = WalBatchHeader::aligned_frame_bytes(bh.payload_len);
                if off + frame_len > data.len() {
                    if is_last_seg {
                        torn_tail_fenced = true;
                        if !cfg.read_only {
                            zero_tail_full(&rel, off, data.len())?;
                        }
                        break;
                    }
                    return Err(WalError::Contract(ContractError::CorruptHeader(
                        "truncated batch frame in sealed segment",
                    )));
                }

                let payload_start = off + WAL_BATCH_HEADER_BYTES;
                let payload_end = payload_start + bh.payload_len as usize;
                let payload = &data[payload_start..payload_end];
                let trailer_bytes = &data[payload_end..payload_end + WAL_BATCH_TRAILER_BYTES];
                let commit_lsn = Lsn(u64::from_le_bytes(trailer_bytes.try_into().unwrap()));

                if crc32c(payload) != bh.payload_crc32c || commit_lsn != bh.last_lsn {
                    if is_last_seg {
                        torn_tail_fenced = true;
                        if !cfg.read_only {
                            zero_tail_full(&rel, off, data.len())?;
                        }
                        break;
                    }
                    return Err(WalError::Contract(ContractError::CrcMismatch(
                        "WAL batch payload CRC or commit_lsn mismatch in sealed segment",
                    )));
                }

                if durable_lsn != Lsn::ZERO && bh.prev_lsn != durable_lsn {
                    return Err(WalError::Contract(ContractError::LsnDiscontinuity {
                        expected: durable_lsn,
                        found: bh.prev_lsn,
                    }));
                }

                let ops = decode_ops(payload, bh.op_count as usize)?;
                let tx_fp = if (bh.flags & WAL_BATCH_FLAG_ATOMIC_TX) != 0 && ops.len() > 1 {
                    Some(canonical_tx_fingerprint(&ops))
                } else {
                    None
                };
                if !saw_any_in_seg {
                    seg_first_lsn = bh.first_lsn;
                    saw_any_in_seg = true;
                }
                for (i, op) in ops.into_iter().enumerate() {
                    let op_lsn = Lsn(bh.first_lsn.get() + i as u64);
                    if let WalOp::CheckpointMarker {
                        view: DerivedViewKind::StorageCheckpoint,
                        applied_lsn,
                        ..
                    } = &op
                        && *applied_lsn > checkpoint_lsn {
                            checkpoint_lsn = *applied_lsn;
                        }
                    let (req_id, hash) = op_request_id_and_hash(&op);
                    if let Some(rid) = req_id {
                        let effective_hash = tx_fp.clone().or(hash);
                        idempotency.insert(
                            rid.to_string(),
                            WriteRequestReceiptV2 {
                                request_id: rid.to_string(),
                                status: WriteRequestStatus::Committed,
                                epoch: Some(op_lsn.get()),
                                lsn: Some(op_lsn),
                                checkpoint_state: Some(CheckpointState::WalDurable),
                                payload_sha256: effective_hash,
                                committed_at_us: Some(bh.tx_timestamp_us),
                            },
                        );
                    }
                    recovered_ops.push((op_lsn, op));
                }

                durable_lsn = bh.last_lsn;
                seg_last_lsn = bh.last_lsn;
                policy_epoch = policy_epoch.max(bh.policy_epoch);
                caller_grant_epoch = caller_grant_epoch.max(bh.caller_grant_epoch);
                off += frame_len;
            }

            if !torn_tail_fenced && off < data.len() && data[off..].iter().any(|&b| b != 0) {
                if is_last_seg {
                    torn_tail_fenced = true;
                    if !cfg.read_only {
                        zero_tail_full(&rel, off, data.len())?;
                    }
                } else {
                    return Err(WalError::Contract(ContractError::CorruptHeader(
                        "non-zero truncated tail in sealed segment",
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

        for rec in idempotency.values_mut() {
            if let Some(lsn) = rec.lsn
                && lsn <= checkpoint_lsn {
                    rec.checkpoint_state = Some(CheckpointState::Checkpointed);
                }
        }

        let mut wal_tail_mask = WalTailMask::default();
        let mut tail_ops = Vec::new();
        for (lsn, op) in &recovered_ops {
            if *lsn > checkpoint_lsn {
                apply_op_to_tail_mask(&mut wal_tail_mask, *lsn, op);
                tail_ops.push((*lsn, op.clone()));
            }
        }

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
            )?;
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

        let initial_snap = Arc::new(PublishedWalSnapshot {
            checkpoint_lsn,
            durable_lsn,
            policy_epoch,
            caller_grant_epoch,
            wal_tail_mask: wal_tail_mask.clone(),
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
                tail_ops,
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
    ) -> Result<(), WalError> {
        let rel = seg_rel_path(segment_id);
        let tmp_rel = Path::new(WAL_DIR).join(format!("wal-tmp-{segment_id:020}.log"));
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
            fs.sync_dir(Path::new(WAL_DIR))?;
            Ok(())
        })();
        if res.is_err() {
            let _ = fs.remove_file(&tmp_rel);
        }
        res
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

        if !is_leader {
            return waiter.wait();
        }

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
                break;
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
        for op in &mut to_write {
            match op {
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
        let frame_bytes = WalBatchHeader::aligned_frame_bytes(payload.len() as u32) as u64;
        let first_lsn = Lsn(core.durable_lsn.get() + 1);
        let last_lsn = Lsn(core.durable_lsn.get() + to_write.len() as u64);

        if self.cfg.preallocate
            && core.active_offset + frame_bytes > self.cfg.segment_bytes
            && core.active_offset > WAL_SEGMENT_HEADER_BYTES as u64
        {
            let cur_durable = core.durable_lsn;
            let new_seg_id = core.active_segment_id + 1;
            Self::create_segment_on_fs(
                self.fs.as_ref(),
                &self.cfg,
                core.format_meta.store_uuid,
                new_seg_id,
                first_lsn,
            )?;
            if let Some(last_seg) = core.segments.last_mut() {
                last_seg.sealed = true;
                last_seg.last_lsn = cur_durable;
            }
            core.active_segment_id = new_seg_id;
            core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
            core.segments.push(WalSegmentInfo {
                segment_id: new_seg_id,
                first_lsn,
                last_lsn: cur_durable,
                bytes_on_disk: self.cfg.segment_bytes,
                sealed: false,
            });
        }

        let tx_ts = now_us();
        let bh = WalBatchHeader {
            op_count: to_write.len() as u32,
            first_lsn,
            last_lsn,
            prev_lsn: core.durable_lsn,
            tx_timestamp_us: tx_ts,
            policy_epoch: next_policy_epoch,
            caller_grant_epoch: next_grant_epoch,
            payload_len: payload.len() as u32,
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
            if !self.cfg.preallocate {
                last_seg.bytes_on_disk = cur_off;
            }
        }
        for (i, op) in to_write.into_iter().enumerate() {
            let op_lsn = Lsn(first_lsn.get() + i as u64);
            apply_op_to_tail_mask(&mut core.wal_tail_mask, op_lsn, &op);
            let (req_id, hash) = op_request_id_and_hash(&op);
            if let Some(rid) = req_id {
                let effective_hash = tx_fp.clone().or(hash);
                core.idempotency.insert(
                    rid.to_string(),
                    WriteRequestReceiptV2 {
                        request_id: rid.to_string(),
                        status: WriteRequestStatus::Committed,
                        epoch: Some(op_lsn.get()),
                        lsn: Some(op_lsn),
                        checkpoint_state: Some(CheckpointState::WalDurable),
                        payload_sha256: effective_hash,
                        committed_at_us: Some(tx_ts),
                    },
                );
            }
            core.tail_ops.push((op_lsn, op));
        }
        self.publish_snapshot(&core);

        Ok(CommitReceipt {
            lsn: last_lsn,
            policy_epoch: next_policy_epoch,
            caller_grant_epoch: next_grant_epoch,
            batch_size,
            idempotent_replay: false,
        })
    }

    fn flush_leader_batch(&self, waiters: Vec<Arc<PendingWaiter>>) {
        let mut core = self.core.lock().unwrap();
        if let Some(reason) = &core.poisoned {
            for w in waiters {
                w.complete(Err(WalError::Poisoned(reason.clone())));
            }
            return;
        }
        if core.downgraded {
            for w in waiters {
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
            return;
        }

        // Pack frames into one contiguous buffer so one write_at + one full_sync_file commits the
        // entire group batch, while giving each multi-op waiter its own WAL_BATCH_FLAG_ATOMIC_TX frame
        // so crash recovery reconstructs the exact transaction-wide idempotency digest!
        let tx_ts = now_us();
        let first_lsn = Lsn(core.durable_lsn.get() + 1);
        let last_lsn = Lsn(core.durable_lsn.get() + to_write_ops.len() as u64);

        let mut frame_ranges: Vec<(usize, usize, u32)> = Vec::new();
        let mut cursor = 0usize;
        for &(_, count, _) in &to_write_waiters {
            let end = cursor + count;
            if count > 1 {
                frame_ranges.push((cursor, end, WAL_BATCH_FLAG_ATOMIC_TX));
            } else if let Some(last_spec) = frame_ranges.last_mut()
                && last_spec.2 == 0
            {
                last_spec.1 = end;
            } else {
                frame_ranges.push((cursor, end, 0));
            }
            cursor = end;
        }

        let mut encoded_buf = Vec::new();
        let mut cur_prev_lsn = core.durable_lsn;
        let mut running_policy_epoch = core.policy_epoch;
        let mut running_grant_epoch = core.caller_grant_epoch;
        for &(start, end, flags) in &frame_ranges {
            let slice = &to_write_ops[start..end];
            for op in slice {
                match op {
                    WalOp::UpdatePolicy {
                        new_policy_epoch, ..
                    } => running_policy_epoch = running_policy_epoch.max(*new_policy_epoch),
                    WalOp::RevokeGrant {
                        new_caller_grant_epoch,
                        ..
                    }
                    | WalOp::GrantPrincipal {
                        new_caller_grant_epoch,
                        ..
                    } => running_grant_epoch = running_grant_epoch.max(*new_caller_grant_epoch),
                    _ => {}
                }
            }
            let f_first = Lsn(cur_prev_lsn.get() + 1);
            let f_last = Lsn(cur_prev_lsn.get() + slice.len() as u64);
            let payload = encode_ops(slice);
            let aligned_len = WalBatchHeader::aligned_frame_bytes(payload.len() as u32);
            let bh = WalBatchHeader {
                op_count: slice.len() as u32,
                first_lsn: f_first,
                last_lsn: f_last,
                prev_lsn: cur_prev_lsn,
                tx_timestamp_us: tx_ts,
                policy_epoch: running_policy_epoch,
                caller_grant_epoch: running_grant_epoch,
                payload_len: payload.len() as u32,
                payload_crc32c: crc32c(&payload),
                flags,
            };
            let hdr_bytes = match bh.encode() {
                Ok(b) => b,
                Err(e) => {
                    for &(idx, _, _) in &to_write_waiters {
                        waiters[idx].complete(Err(WalError::Contract(e.clone())));
                    }
                    for &(dup_idx, _) in &same_batch_dups {
                        waiters[dup_idx].complete(Err(WalError::Contract(e.clone())));
                    }
                    return;
                }
            };
            let base_len = encoded_buf.len();
            encoded_buf.extend_from_slice(&hdr_bytes);
            encoded_buf.extend_from_slice(&payload);
            encoded_buf.extend_from_slice(&f_last.get().to_le_bytes());
            encoded_buf.resize(base_len + aligned_len, 0);
            cur_prev_lsn = f_last;
        }
        let frame_bytes = encoded_buf.len() as u64;

        if self.cfg.preallocate
            && core.active_offset + frame_bytes > self.cfg.segment_bytes
            && core.active_offset > WAL_SEGMENT_HEADER_BYTES as u64
        {
            let cur_durable = core.durable_lsn;
            let new_seg_id = core.active_segment_id + 1;
            if let Err(e) = Self::create_segment_on_fs(
                self.fs.as_ref(),
                &self.cfg,
                core.format_meta.store_uuid,
                new_seg_id,
                first_lsn,
            ) {
                for &(idx, _, _) in &to_write_waiters {
                    waiters[idx].complete(Err(e.clone()));
                }
                for &(dup_idx, _) in &same_batch_dups {
                    waiters[dup_idx].complete(Err(e.clone()));
                }
                return;
            }
            if let Some(last_seg) = core.segments.last_mut() {
                last_seg.sealed = true;
                last_seg.last_lsn = cur_durable;
            }
            core.active_segment_id = new_seg_id;
            core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64;
            core.segments.push(WalSegmentInfo {
                segment_id: new_seg_id,
                first_lsn,
                last_lsn: cur_durable,
                bytes_on_disk: self.cfg.segment_bytes,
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
            if !self.cfg.preallocate {
                last_seg.bytes_on_disk = cur_off;
            }
        }

        let batch_writers = to_write_waiters.len();
        let mut op_iter = to_write_ops.into_iter();
        let mut cur_lsn_val = first_lsn.get();
        let mut completions: Vec<(usize, Lsn)> = Vec::with_capacity(to_write_waiters.len());
        for (w_idx, count, w_tx_fp) in to_write_waiters {
            let mut waiter_last_lsn = Lsn(cur_lsn_val);
            for _ in 0..count {
                let op = op_iter.next().unwrap();
                let op_lsn = Lsn(cur_lsn_val);
                waiter_last_lsn = op_lsn;
                cur_lsn_val += 1;
                apply_op_to_tail_mask(&mut core.wal_tail_mask, op_lsn, &op);
                let (req_id, hash) = op_request_id_and_hash(&op);
                if let Some(rid) = req_id {
                    let effective_hash = w_tx_fp.clone().or(hash);
                    core.idempotency.insert(
                        rid.to_string(),
                        WriteRequestReceiptV2 {
                            request_id: rid.to_string(),
                            status: WriteRequestStatus::Committed,
                            epoch: Some(op_lsn.get()),
                            lsn: Some(op_lsn),
                            checkpoint_state: Some(CheckpointState::WalDurable),
                            payload_sha256: effective_hash,
                            committed_at_us: Some(tx_ts),
                        },
                    );
                }
                core.tail_ops.push((op_lsn, op));
            }
            completions.push((w_idx, waiter_last_lsn));
        }
        self.publish_snapshot(&core);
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
            let lsn = primary_lsns.get(&primary_idx).copied().unwrap_or(last_lsn);
            waiters[dup_idx].complete(Ok(CommitReceipt {
                lsn,
                policy_epoch: next_policy_epoch,
                caller_grant_epoch: next_grant_epoch,
                batch_size: batch_writers,
                idempotent_replay: true,
            }));
        }
    }

    fn publish_snapshot(&self, core: &WalCore) {
        let snap = Arc::new(PublishedWalSnapshot {
            checkpoint_lsn: core.checkpoint_lsn,
            durable_lsn: core.durable_lsn,
            policy_epoch: core.policy_epoch,
            caller_grant_epoch: core.caller_grant_epoch,
            wal_tail_mask: core.wal_tail_mask.clone(),
        });
        *self.published_snap.write().unwrap() = snap;
        self.durable_lsn_atomic
            .store(core.durable_lsn.get(), Ordering::Release);
    }

    pub fn snapshot_coords(&self) -> (Lsn, Lsn, u64, u64, WalTailMask) {
        let snap = Arc::clone(&self.published_snap.read().unwrap());
        (
            snap.checkpoint_lsn,
            snap.durable_lsn,
            snap.policy_epoch,
            snap.caller_grant_epoch,
            snap.wal_tail_mask.clone(),
        )
    }

    pub fn tail_ops_since(&self, since_lsn: Lsn) -> Vec<(Lsn, WalOp)> {
        let core = self.core.lock().unwrap();
        core.tail_ops
            .iter()
            .filter(|(lsn, _)| *lsn > since_lsn)
            .cloned()
            .collect()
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
            self.publish_snapshot(&core);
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
                && lsn <= cp_cur {
                    rec.checkpoint_state = Some(CheckpointState::Checkpointed);
                }
        }
        let cp = core.checkpoint_lsn;
        core.tail_ops.retain(|(lsn, _)| *lsn > cp);
        let mut new_mask = WalTailMask::default();
        for (lsn, op) in &core.tail_ops {
            apply_op_to_tail_mask(&mut new_mask, *lsn, op);
        }
        core.wal_tail_mask = new_mask;

        let cp_lsn = core.checkpoint_lsn;
        let active_seg_id = core.active_segment_id;
        let segs_snapshot = core.segments.clone();
        let mut reclaimed = enforce_wal_retention_cap(
            self.cfg.max_wal_retain_bytes,
            cp_lsn,
            now_us(),
            &segs_snapshot,
            &mut core.consumers,
        );
        reclaimed.retain(|&sid| sid != active_seg_id);
        if !reclaimed.is_empty() {
            let rset: BTreeSet<u64> = reclaimed.iter().copied().collect();
            core.segments.retain(|s| !rset.contains(&s.segment_id));
        }
        if !core.idempotency.is_empty() && !self.cfg.read_only {
            Self::persist_idempotency_receipts(self.fs.as_ref(), &core.idempotency)?;
        }
        self.publish_snapshot(&core);
        drop(core);
        for seg_id in &reclaimed {
            let _ = self.fs.remove_file(&seg_rel_path(*seg_id));
        }
        if !reclaimed.is_empty() {
            let _ = self.fs.sync_dir(Path::new(WAL_DIR));
        }
        Ok(reclaimed)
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
        if let Some((lsn, _)) = core
            .tail_ops
            .iter()
            .find(|(lsn, op)| *lsn > checkpoint_lsn && !matches!(op, WalOp::CheckpointMarker { .. }))
        {
            return Err(WalError::InvalidOp(format!(
                "cannot physically scrub WAL at checkpoint_lsn={} while uncheckpointed operation at lsn={} remains (durable_lsn={})",
                checkpoint_lsn.get(),
                lsn.get(),
                core.durable_lsn.get()
            )));
        }
        let mut old_seg_ids: Vec<u64> = core.segments.iter().map(|s| s.segment_id).collect();
        old_seg_ids.sort_unstable();
        let new_seg_id = core.active_segment_id + 1;
        let prev_lsn = core.durable_lsn;
        let base_lsn = Lsn(prev_lsn.get() + 1);
        Self::create_segment_on_fs(
            self.fs.as_ref(),
            &self.cfg,
            core.format_meta.store_uuid,
            new_seg_id,
            base_lsn,
        )?;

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

        core.active_segment_id = new_seg_id;
        core.active_offset = WAL_SEGMENT_HEADER_BYTES as u64 + frame_bytes;
        core.durable_lsn = marker_lsn;
        core.checkpoint_lsn = core.checkpoint_lsn.max(checkpoint_lsn).max(marker_lsn);
        let cp_cur = core.checkpoint_lsn;
        for rec in core.idempotency.values_mut() {
            if let Some(lsn) = rec.lsn
                && lsn <= cp_cur {
                    rec.checkpoint_state = Some(CheckpointState::Checkpointed);
                }
        }
        core.tail_ops.clear();
        core.wal_tail_mask = WalTailMask::default();
        core.segments = vec![WalSegmentInfo {
            segment_id: new_seg_id,
            first_lsn: base_lsn,
            last_lsn: marker_lsn,
            bytes_on_disk: if self.cfg.preallocate {
                self.cfg.segment_bytes
            } else {
                WAL_SEGMENT_HEADER_BYTES as u64 + frame_bytes
            },
            sealed: false,
        }];

        if !core.idempotency.is_empty() {
            Self::persist_idempotency_receipts(self.fs.as_ref(), &core.idempotency)?;
        }
        self.publish_snapshot(&core);

        // Unlink old segments in ascending segment_id order AFTER new segment + marker + receipts are synced!
        let mut removed = 0;
        for sid in old_seg_ids {
            if sid != new_seg_id {
                self.fs.remove_file(&seg_rel_path(sid))?;
                removed += 1;
            }
        }
        self.fs.sync_dir(Path::new(WAL_DIR))?;
        Ok(removed)
    }

    pub fn downgrade_to_v1(&self, live_pages: u64) -> Result<DowngradeToV1Receipt, WalError> {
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
        if let Some((lsn, _)) = core
            .tail_ops
            .iter()
            .find(|(_, op)| !matches!(op, WalOp::CheckpointMarker { .. }))
        {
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
        let tmp = Path::new("format.meta.v1.tmp");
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

            let mut removed = 0_u64;
            for seg in &core.segments {
                self.fs.remove_file(&seg_rel_path(seg.segment_id))?;
                removed += 1;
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
        core.tail_ops.clear();
        core.wal_tail_mask = WalTailMask::default();
        self.publish_snapshot(&core);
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
}
