#![forbid(unsafe_code)]

//! Authoritative pure-safe Rust v355 domain state store persisted durably alongside
//! the single-LSN WAL (`v355_state.json`, atomic temp + strict sync + rename + dir sync).
//!
//! Ensures ALL post-switch v355 state accepted on `rust-next` is durably persisted on disk
//! (surviving `SIGKILL` crashes, cold restarts, checkpoints, and purge WAL scrubs with 0
//! surviving purged canary bytes) and extractable cold from disk via `gbrain-stage1 export-delta`
//! without any running daemon or in-memory side accumulator.

use gbrain_meta_graph::fact_fingerprint_v2;
use gbrain_wal::fs::{sync_dir_strict, sync_file_strict};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

const V355_STATE_FILE: &str = "v355_state.json";
const V355_CHECKPOINTED_SENTINEL: &str = "v355_checkpointed";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct V355CheckpointedSentinel {
    schema: String,
    checkpoint_lsn: u64,
    wal_scrubbed: bool,
}

fn encode_hex_32(bytes: &[u8; 32]) -> String {
    let mut s = String::with_capacity(64);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

pub fn sha256_hex_str(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    let out: [u8; 32] = h.finalize().into();
    encode_hex_32(&out)
}

pub fn v355_fact_hash(claim: &str) -> String {
    encode_hex_32(&fact_fingerprint_v2(claim))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355ChunkRecord {
    pub chunk_index: i32,
    pub chunk_text: String,
    pub chunk_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PageVersion {
    pub knowledge_revision: String,
    pub title: String,
    pub page_type: String,
    pub compiled_truth: String,
    pub timeline: String,
    pub frontmatter: serde_json::Value,
    pub content_hash: String,
    pub trust_tier: String,
    pub write_origin: Option<serde_json::Value>,
    pub snapshot_at: String,
    pub change_reason: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PageRecord {
    pub source_id: String,
    pub slug: String,
    pub page_type: String,
    pub title: String,
    pub compiled_truth: String,
    #[serde(default)]
    pub timeline: String,
    pub frontmatter: serde_json::Value,
    pub content_hash: String,
    pub knowledge_revision: String,
    pub trust_tier: String,
    #[serde(default)]
    pub write_origin: Option<serde_json::Value>,
    pub is_public_world: bool,
    #[serde(default)]
    pub readable_by: Vec<String>,
    #[serde(default)]
    pub acl_ref: u32,
    #[serde(default)]
    pub dense_slot: u32,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub chunks: Vec<V355ChunkRecord>,
    #[serde(default)]
    pub versions: Vec<V355PageVersion>,
    #[serde(default)]
    pub created_lsn: u64,
    #[serde(default)]
    pub updated_lsn: u64,
    #[serde(default)]
    pub deleted_lsn: Option<u64>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355EntityIdentity {
    pub entity_id: String,
    pub source_id: String,
    pub slug: String,
    #[serde(default = "default_confidence")]
    pub confidence: f64,
    #[serde(default = "default_established_by")]
    pub established_by: String,
    #[serde(default = "default_true")]
    pub canonical: bool,
    #[serde(default)]
    pub lsn: u64,
}

fn default_confidence() -> f64 {
    1.0
}

fn default_established_by() -> String {
    "manual".to_string()
}

fn default_true() -> bool {
    true
}

fn default_origin() -> String {
    "frontmatter".to_string()
}

fn default_member_kind() -> String {
    "person".to_string()
}

fn default_notability() -> String {
    "medium".to_string()
}

fn default_fact_source() -> String {
    "rust-next".to_string()
}

fn default_fact_conf() -> f32 {
    1.0
}

fn default_target_kind() -> String {
    "page".to_string()
}

fn default_one_i32() -> i32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355SlugAlias {
    pub source_id: String,
    pub alias_slug: String,
    pub canonical_slug: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PageAlias {
    pub source_id: String,
    pub alias_norm: String,
    #[serde(default)]
    pub alias_text: Option<String>,
    pub slug: String,
    #[serde(default = "default_origin")]
    pub origin: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355SlugRename {
    pub source_id: String,
    pub old_slug: String,
    pub new_slug: String,
    #[serde(default)]
    pub entity_id: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355LinkRecord {
    pub source_id: String,
    pub from_slug: String,
    pub to_slug: String,
    pub link_type: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub link_source: Option<String>,
    #[serde(default)]
    pub link_kind: Option<String>,
    #[serde(default)]
    pub origin_slug: Option<String>,
    #[serde(default)]
    pub origin_field: Option<String>,
    #[serde(default)]
    pub resolution_type: Option<String>,
    #[serde(default)]
    pub assertion_tense: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355AccessMember {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default = "default_member_kind")]
    pub kind: String,
    #[serde(default)]
    pub labelled_only: bool,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub disabled_at: Option<String>,
    #[serde(default)]
    pub tombstoned_at: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355AccessGroup {
    pub id: String,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355AccessRule {
    pub source_id: String,
    pub rule_id: String,
    pub prefix: String,
    pub readable_by: Vec<String>,
    pub revision: i64,
    #[serde(default)]
    pub created_by: Option<String>,
    #[serde(default = "default_true")]
    pub covers_derived: bool,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355FactRecord {
    pub source_id: String,
    #[serde(default)]
    pub entity_slug: Option<String>,
    #[serde(default)]
    pub source_markdown_slug: Option<String>,
    pub fact: String,
    pub kind: String,
    pub visibility: String,
    #[serde(default = "default_notability")]
    pub notability: String,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default = "default_fact_source")]
    pub source: String,
    #[serde(default = "default_fact_conf")]
    pub confidence: f32,
    pub trust_tier: String,
    #[serde(default)]
    pub write_origin: Option<serde_json::Value>,
    #[serde(default)]
    pub write_request_id: Option<String>,
    #[serde(default)]
    pub write_principal_kind: Option<String>,
    #[serde(default)]
    pub write_principal_id: Option<String>,
    #[serde(default)]
    pub attributed_to: Option<String>,
    #[serde(default)]
    pub fact_hash: String,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355FactWithdrawal {
    pub source_id: String,
    pub visibility: String,
    pub subject: String,
    pub fact_hash: String,
    pub withdrawn_at: String,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355FactPurge {
    pub source_id: String,
    pub visibility: String,
    pub subject: String,
    pub fact_hash: String,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    pub purged_at: String,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355WriteGateReceipt {
    pub target_table: String,
    pub target_id: String,
    #[serde(default)]
    pub target_slug: Option<String>,
    #[serde(default)]
    pub target_fact_write_request_id: Option<String>,
    #[serde(default)]
    pub source_id: Option<String>,
    pub content_hash: String,
    pub tier: String,
    pub detector_version: i32,
    pub verdict: String,
    #[serde(default)]
    pub reason_families: Vec<String>,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub detector_error: bool,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub acknowledged_at: Option<String>,
    #[serde(default)]
    pub acknowledged_by: Option<String>,
    #[serde(default)]
    pub acknowledged_revision: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355WriteGateHold {
    pub kind: String,
    pub source_id: String,
    pub slug: String,
    #[serde(default)]
    pub target_slug: Option<String>,
    pub fingerprint: String,
    pub detector_version: i32,
    pub tier: String,
    #[serde(default)]
    pub reason_families: Vec<String>,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub detector_error: bool,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub write_origin: Option<serde_json::Value>,
    #[serde(default)]
    pub request_id: Option<String>,
    pub status: String,
    #[serde(default = "default_one_i32")]
    pub seen_count: i32,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PersistenceRequest {
    pub id: String,
    pub principal_kind: String,
    pub principal_id: String,
    pub request_id: String,
    pub operation: String,
    pub source_id: String,
    pub source_incarnation: String,
    pub slug: String,
    pub digest: String,
    #[serde(default)]
    pub intent: Option<serde_json::Value>,
    pub authority: serde_json::Value,
    pub state: String,
    #[serde(default)]
    pub outcome: Option<serde_json::Value>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default = "default_target_kind")]
    pub target_kind: String,
    #[serde(default)]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PersistenceEffect {
    pub request_id: String,
    pub kind: String,
    #[serde(default)]
    pub revision: Option<String>,
    pub data: serde_json::Value,
    pub state: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub source_incarnation: Option<String>,
    #[serde(default)]
    pub outcome: Option<serde_json::Value>,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355PagePurge {
    pub source_id: String,
    pub slug: String,
    pub content_hash: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tombstoned_hashes: Vec<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    pub purged_at: String,
    #[serde(default)]
    pub lsn: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355CommittedRequest {
    pub request_id: String,
    pub lsn: u64,
    pub result_json: serde_json::Value,
    #[serde(default)]
    pub payload_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum V355MutationOp {
    SeedBatch {
        #[serde(default)]
        pages: Vec<V355PageRecord>,
        #[serde(default)]
        entity_identities: Vec<V355EntityIdentity>,
        #[serde(default)]
        access_members: Vec<V355AccessMember>,
        #[serde(default)]
        access_groups: Vec<V355AccessGroup>,
        #[serde(default)]
        access_rules: Vec<V355AccessRule>,
        #[serde(default)]
        facts: Vec<V355FactRecord>,
    },
    UpsertPage {
        page: V355PageRecord,
        #[serde(default)]
        expected_revision: Option<String>,
        #[serde(default)]
        entity_identity: Option<V355EntityIdentity>,
        #[serde(default)]
        aliases: Vec<V355PageAlias>,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    RenameMergePage {
        source_id: String,
        old_slug: String,
        new_slug: String,
        entity_id: String,
        title: String,
        compiled_truth: String,
        #[serde(default)]
        timeline: String,
        frontmatter: serde_json::Value,
        content_hash: String,
        knowledge_revision: String,
        #[serde(default)]
        expected_revision: Option<String>,
        trust_tier: String,
        #[serde(default)]
        write_origin: Option<serde_json::Value>,
        is_public_world: bool,
        #[serde(default)]
        readable_by: Vec<String>,
        #[serde(default)]
        acl_ref: u32,
        #[serde(default)]
        new_dense_slot: u32,
        #[serde(default)]
        chunks: Vec<V355ChunkRecord>,
        #[serde(default)]
        aliases: Vec<V355PageAlias>,
        #[serde(default)]
        slug_alias_notes: Option<String>,
        #[serde(default)]
        snapshot_at: String,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    AddLink {
        link: V355LinkRecord,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    UpsertMember {
        member: V355AccessMember,
    },
    UpsertGroup {
        group: V355AccessGroup,
    },
    UpsertAccessRule {
        rule: V355AccessRule,
    },
    SetPageAcl {
        source_id: String,
        slug: String,
        is_public_world: bool,
        readable_by: Vec<String>,
        acl_ref: u32,
        frontmatter: serde_json::Value,
        knowledge_revision: String,
        #[serde(default)]
        expected_revision: Option<String>,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    AssertFact {
        fact: V355FactRecord,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    WithdrawFact {
        withdrawal: V355FactWithdrawal,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    PurgeFact {
        purge: V355FactPurge,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    RecordWriteGate {
        #[serde(default)]
        receipts: Vec<V355WriteGateReceipt>,
        #[serde(default)]
        holds: Vec<V355WriteGateHold>,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    AcknowledgeWriteGateReceipt {
        target_table: String,
        target_id: String,
        content_hash: String,
        detector_version: i32,
        acknowledged_at: String,
        acknowledged_by: String,
        acknowledged_revision: String,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    SoftDeletePage {
        source_id: String,
        slug: String,
        deleted_at: String,
        new_knowledge_revision: String,
        #[serde(default)]
        expected_revision: Option<String>,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
    PurgePage {
        source_id: String,
        slug: String,
        content_hash: String,
        #[serde(default)]
        request_id: Option<String>,
        purged_at: String,
        #[serde(default)]
        expected_revision: Option<String>,
        #[serde(default)]
        persistence_request: Option<V355PersistenceRequest>,
        #[serde(default)]
        persistence_effects: Vec<V355PersistenceEffect>,
    },
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct V355StateSnapshot {
    pub checkpoint_lsn: u64,
    #[serde(default)]
    pub last_applied_lsn: u64,
    pub pages: BTreeMap<String, V355PageRecord>,
    pub entity_identities: BTreeMap<String, V355EntityIdentity>,
    pub slug_aliases: BTreeMap<String, V355SlugAlias>,
    pub page_aliases: BTreeMap<String, V355PageAlias>,
    pub slug_rename_history: BTreeMap<String, V355SlugRename>,
    pub links: BTreeMap<String, V355LinkRecord>,
    pub access_members: BTreeMap<String, V355AccessMember>,
    pub access_groups: BTreeMap<String, V355AccessGroup>,
    pub access_rules: BTreeMap<String, V355AccessRule>,
    pub facts: BTreeMap<String, V355FactRecord>,
    pub fact_withdrawals: BTreeMap<String, V355FactWithdrawal>,
    pub fact_purges: BTreeMap<String, V355FactPurge>,
    pub write_gate_receipts: BTreeMap<String, V355WriteGateReceipt>,
    pub write_gate_holds: BTreeMap<String, V355WriteGateHold>,
    pub persistence_requests: BTreeMap<String, V355PersistenceRequest>,
    pub persistence_effects: BTreeMap<String, V355PersistenceEffect>,
    pub page_purges: BTreeMap<String, V355PagePurge>,
    pub committed_requests: BTreeMap<String, V355CommittedRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V355ExportedDelta {
    pub schema: String,
    pub exported_from_disk_cold: bool,
    pub extractor_pid: u32,
    pub since_lsn: u64,
    pub durable_lsn: u64,
    pub checkpoint_lsn: u64,
    pub created_pages: Vec<V355PageRecord>,
    pub updated_pages: Vec<V355PageRecord>,
    pub soft_deleted_pages: Vec<V355PageRecord>,
    pub entity_identities: Vec<V355EntityIdentity>,
    pub slug_aliases: Vec<V355SlugAlias>,
    pub page_aliases: Vec<V355PageAlias>,
    pub slug_rename_history: Vec<V355SlugRename>,
    pub links: Vec<V355LinkRecord>,
    pub access_members: Vec<V355AccessMember>,
    pub access_groups: Vec<V355AccessGroup>,
    pub access_rules: Vec<V355AccessRule>,
    pub facts: Vec<V355FactRecord>,
    pub fact_withdrawals: Vec<V355FactWithdrawal>,
    pub fact_purges: Vec<V355FactPurge>,
    pub write_gate_receipts: Vec<V355WriteGateReceipt>,
    pub write_gate_holds: Vec<V355WriteGateHold>,
    pub persistence_requests: Vec<V355PersistenceRequest>,
    pub persistence_effects: Vec<V355PersistenceEffect>,
    pub page_purges: Vec<V355PagePurge>,
    pub counts: BTreeMap<String, usize>,
    pub delta_sha256: String,
}

pub struct V355StateStore {
    root: PathBuf,
    inner: RwLock<V355StateSnapshot>,
    persist_lock: Mutex<()>,
    dirty_gen: AtomicU64,
    persisted_gen: AtomicU64,
}

fn page_key(source_id: &str, slug: &str) -> String {
    format!("{source_id}\u{001f}{slug}")
}

fn link_key(l: &V355LinkRecord) -> String {
    format!(
        "{}\u{001f}{}\u{001f}{}\u{001f}{}\u{001f}{}",
        l.source_id, l.from_slug, l.to_slug, l.link_type, l.context
    )
}

fn withdrawal_key(source_id: &str, visibility: &str, subject: &str, fact_hash: &str) -> String {
    format!("{source_id}\u{001f}{visibility}\u{001f}{subject}\u{001f}{fact_hash}")
}

fn receipt_key(target_table: &str, target_id: &str, content_hash: &str, detector_version: i32) -> String {
    format!("{target_table}\u{001f}{target_id}\u{001f}{content_hash}\u{001f}{detector_version}")
}

fn hold_key(
    source_id: &str,
    kind: &str,
    slug: &str,
    fingerprint: &str,
    detector_version: i32,
) -> String {
    format!("{source_id}\u{001f}{kind}\u{001f}{slug}\u{001f}{fingerprint}\u{001f}{detector_version}")
}

fn is_page_hash_purged(g: &V355StateSnapshot, source_id: &str, hash: &str) -> bool {
    if g.page_purges
        .contains_key(&format!("{source_id}\u{001f}{hash}"))
    {
        return true;
    }
    g.page_purges.values().any(|pp| {
        pp.source_id == source_id
            && (pp.content_hash == hash || pp.tombstoned_hashes.iter().any(|h| h == hash))
    })
}

fn v355_body_hash(compiled_truth: &str) -> Option<String> {
    let trimmed = compiled_truth.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut h = Sha256::new();
    h.update(trimmed.as_bytes());
    let d: [u8; 32] = h.finalize().into();
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("sha256_body:{hex}"))
}

fn caller_owns_member_slug(caller: &str, slug: &str) -> bool {
    let bare = caller.strip_prefix("member:").unwrap_or(caller);
    slug == format!("memory/members/{bare}") || slug == format!("memory/members/{caller}")
}

/// GST-2346 fail-closed subject coverage for v355 facts:
/// - memory/members/* facts NEVER match wildcard "*" (require exact member slug match on entity_slug or source_markdown_slug)
/// - checks BOTH entity_slug and source_markdown_slug independently with exact equality.
pub fn v355_subject_covers_fact(
    w_subject: &str,
    entity_slug: Option<&str>,
    source_markdown_slug: Option<&str>,
) -> bool {
    let src = source_markdown_slug.unwrap_or("");
    let ent = entity_slug.unwrap_or("");
    if src.starts_with("memory/members/") || ent.starts_with("memory/members/") {
        let src_match = src.starts_with("memory/members/") && w_subject == src;
        let ent_match = ent.starts_with("memory/members/") && w_subject == ent;
        return src_match || ent_match;
    }
    if w_subject == "*" {
        return true;
    }
    (!ent.is_empty() && w_subject == ent) || (!src.is_empty() && w_subject == src)
}

fn canonicalize_json_value(v: &serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = serde_json::Map::with_capacity(map.len());
            for k in keys {
                out.insert(k.clone(), canonicalize_json_value(&map[k]));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json_value).collect())
        }
        other => other.clone(),
    }
}

/// Computes a deterministic SHA-256 hex digest over the canonicalized JSON form of a `V355MutationOp`.
pub fn canonical_op_sha256(op: &V355MutationOp) -> String {
    let val = serde_json::to_value(op).unwrap_or(serde_json::Value::Null);
    let canon = canonicalize_json_value(&val);
    let bytes = serde_json::to_vec(&canon).unwrap_or_default();
    let mut h = Sha256::new();
    h.update(&bytes);
    let d: [u8; 32] = h.finalize().into();
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_valid_write_gate_verdict(v: &str) -> bool {
    matches!(v, "allow" | "flag" | "quarantine")
}

fn is_valid_write_gate_receipt_table(t: &str) -> bool {
    matches!(
        t,
        "pages" | "facts" | "takes" | "timeline_entries" | "write_gate_holds"
    )
}

fn is_valid_write_gate_hold_kind(k: &str) -> bool {
    matches!(k, "page" | "fact" | "take")
}

fn is_active_hold_status(s: &str) -> bool {
    s == "held"
}

fn is_terminal_hold_status(s: &str) -> bool {
    matches!(
        s,
        "released" | "dismissed" | "approved" | "rejected" | "dropped"
    )
}

fn is_valid_write_gate_hold_status(s: &str) -> bool {
    is_active_hold_status(s) || is_terminal_hold_status(s)
}

fn slug_matches_rule_prefix(slug: &str, prefix: &str) -> bool {
    if prefix.is_empty() {
        return true;
    }
    if prefix.ends_with('/') {
        slug.starts_with(prefix)
    } else {
        slug == prefix
            || slug
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
    }
}

fn write_atomic_synced(root: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    let tmp = root.join(format!("{name}.tmp.{}", std::process::id()));
    let dst = root.join(name);
    let write_res: io::Result<()> = (|| {
        let mut f = File::create(&tmp)?;
        f.write_all(data)?;
        sync_file_strict(&f)?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &dst)?;
    sync_dir_strict(root)?;
    Ok(())
}

impl V355StateStore {
    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let path = root.join(V355_STATE_FILE);
        let sentinel_path = root.join(V355_CHECKPOINTED_SENTINEL);
        let sentinel_opt: Option<V355CheckpointedSentinel> = if sentinel_path.exists() {
            let raw = std::fs::read(&sentinel_path).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unreadable {V355_CHECKPOINTED_SENTINEL} sentinel: {e}"),
                )
            })?;
            let parsed: V355CheckpointedSentinel = serde_json::from_slice(&raw).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("corrupt {V355_CHECKPOINTED_SENTINEL} sentinel: {e}"),
                )
            })?;
            Some(parsed)
        } else {
            None
        };

        if let Some(ref sentinel) = sentinel_opt
            && !path.is_file()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "fail-closed missing {V355_STATE_FILE} while {V355_CHECKPOINTED_SENTINEL} sentinel exists (checkpoint_lsn={}, wal_scrubbed={})",
                    sentinel.checkpoint_lsn, sentinel.wal_scrubbed
                ),
            ));
        }

        let snap: V355StateSnapshot = if path.is_file() {
            let raw = std::fs::read(&path)?;
            serde_json::from_slice(&raw).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("corrupt {V355_STATE_FILE}: {e}"),
                )
            })?
        } else {
            V355StateSnapshot::default()
        };

        if let Some(ref sentinel) = sentinel_opt
            && sentinel.wal_scrubbed
            && snap.checkpoint_lsn < sentinel.checkpoint_lsn
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "fail-closed stale {V355_STATE_FILE} (checkpoint_lsn={}) behind scrubbed {V355_CHECKPOINTED_SENTINEL} sentinel (checkpoint_lsn={})",
                    snap.checkpoint_lsn, sentinel.checkpoint_lsn
                ),
            ));
        }

        Ok(Self {
            root,
            inner: RwLock::new(snap),
            persist_lock: Mutex::new(()),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
        })
    }

    pub fn has_any_state(&self) -> bool {
        let g = self.inner.read().unwrap();
        g.checkpoint_lsn > 0
            || !g.pages.is_empty()
            || !g.entity_identities.is_empty()
            || !g.slug_aliases.is_empty()
            || !g.page_aliases.is_empty()
            || !g.slug_rename_history.is_empty()
            || !g.links.is_empty()
            || !g.access_members.is_empty()
            || !g.access_groups.is_empty()
            || !g.access_rules.is_empty()
            || !g.facts.is_empty()
            || !g.fact_withdrawals.is_empty()
            || !g.fact_purges.is_empty()
            || !g.write_gate_receipts.is_empty()
            || !g.write_gate_holds.is_empty()
            || !g.persistence_requests.is_empty()
            || !g.persistence_effects.is_empty()
            || !g.page_purges.is_empty()
            || !g.committed_requests.is_empty()
    }

    pub fn checkpoint_lsn(&self) -> u64 {
        self.inner.read().unwrap().checkpoint_lsn
    }

    pub fn lookup_committed_request(&self, request_id: &str) -> Option<V355CommittedRequest> {
        self.inner
            .read()
            .unwrap()
            .committed_requests
            .get(request_id)
            .cloned()
    }

    pub fn get_page(&self, source_id: &str, slug: &str) -> Option<V355PageRecord> {
        self.inner
            .read()
            .unwrap()
            .pages
            .get(&page_key(source_id, slug))
            .cloned()
    }

    pub fn get_write_gate_hold(
        &self,
        source_id: &str,
        kind: &str,
        slug: &str,
        fingerprint: &str,
        detector_version: i32,
    ) -> Option<V355WriteGateHold> {
        self.inner
            .read()
            .unwrap()
            .write_gate_holds
            .get(&hold_key(source_id, kind, slug, fingerprint, detector_version))
            .cloned()
    }

    pub fn get_write_gate_receipt(
        &self,
        target_table: &str,
        target_id: &str,
        content_hash: &str,
        detector_version: i32,
    ) -> Option<V355WriteGateReceipt> {
        self.inner
            .read()
            .unwrap()
            .write_gate_receipts
            .get(&receipt_key(target_table, target_id, content_hash, detector_version))
            .cloned()
    }

    pub fn is_caller_disabled_or_revoked(&self, caller: &str) -> bool {
        let g = self.inner.read().unwrap();
        Self::caller_principal_tokens(&g, caller).is_none()
    }

    fn caller_member_record<'a>(
        g: &'a V355StateSnapshot,
        caller: &str,
    ) -> Option<&'a V355AccessMember> {
        g.access_members.get(caller).or_else(|| {
            caller
                .strip_prefix("member:")
                .and_then(|bare| g.access_members.get(bare))
        })
    }

    fn caller_self_member_tokens(
        g: &V355StateSnapshot,
        caller: &str,
    ) -> Option<std::collections::HashSet<String>> {
        if caller.is_empty() || caller.starts_with("group:") {
            return None;
        }
        let mut tokens = std::collections::HashSet::new();
        if let Some(m) = Self::caller_member_record(g, caller) {
            if m.disabled_at.is_some() || m.tombstoned_at.is_some() {
                return None;
            }
            tokens.insert(caller.to_string());
            if let Some(bare) = caller.strip_prefix("member:") {
                tokens.insert(bare.to_string());
            } else {
                tokens.insert(format!("member:{caller}"));
            }
            tokens.insert(m.id.clone());
            if let Some(bare) = m.id.strip_prefix("member:") {
                tokens.insert(bare.to_string());
            } else {
                tokens.insert(format!("member:{}", m.id));
            }
            return Some(tokens);
        }
        if !g.access_members.is_empty() {
            // Fail closed when access_members registry is active: unknown or removed members get zero access.
            return None;
        }
        tokens.insert(caller.to_string());
        if let Some(bare) = caller.strip_prefix("member:") {
            tokens.insert(bare.to_string());
        } else {
            tokens.insert(format!("member:{caller}"));
        }
        Some(tokens)
    }

    fn caller_principal_tokens(
        g: &V355StateSnapshot,
        caller: &str,
    ) -> Option<std::collections::HashSet<String>> {
        let mut tokens = Self::caller_self_member_tokens(g, caller)?;
        if let Some(m) = Self::caller_member_record(g, caller) {
            for grp in &m.groups {
                if g.access_groups.is_empty()
                    || g.access_groups.contains_key(grp)
                    || grp
                        .strip_prefix("group:")
                        .is_some_and(|b| g.access_groups.contains_key(b))
                {
                    tokens.insert(grp.clone());
                    if let Some(bare) = grp.strip_prefix("group:") {
                        tokens.insert(bare.to_string());
                    } else {
                        tokens.insert(format!("group:{grp}"));
                    }
                }
            }
        }
        Some(tokens)
    }

    /// Authoritative Policy-5 v355 page read check (independent of `engine.roaring` slots).
    /// Fail-closed on soft-deleted pages and disabled/tombstoned members.
    pub fn can_caller_read_page(&self, caller: &str, page: &V355PageRecord) -> bool {
        if page.deleted_at.is_some() {
            return false;
        }
        let g = self.inner.read().unwrap();
        let Some(tokens) = Self::caller_principal_tokens(&g, caller) else {
            return false;
        };
        if page.is_public_world {
            return true;
        }
        if page.readable_by.iter().any(|r| tokens.contains(r)) {
            return true;
        }
        for rule in g.access_rules.values() {
            if rule.source_id == page.source_id
                && slug_matches_rule_prefix(&page.slug, &rule.prefix)
                && rule.readable_by.iter().any(|r| tokens.contains(r))
            {
                return true;
            }
        }
        false
    }

    /// Authorizes non-admin callers on mutating `V355MutationOp`s against authoritative v355 state.
    /// Returns `Ok(())` if allowed or `Err(reason)` for 403 Forbidden.
    pub fn check_non_admin_caller_mutation(
        &self,
        caller: &str,
        op: &V355MutationOp,
    ) -> Result<(), String> {
        let g = self.inner.read().unwrap();
        let Some(self_tokens) = Self::caller_self_member_tokens(&g, caller) else {
            return Err(format!("caller {caller:?} is unknown, disabled, tombstoned, or invalid"));
        };
        let Some(tokens) = Self::caller_principal_tokens(&g, caller) else {
            return Err(format!("caller {caller:?} is disabled or tombstoned"));
        };
        let check_no_persistence = |req: &Option<V355PersistenceRequest>,
                                    effs: &[V355PersistenceEffect]|
         -> Result<(), String> {
            if req.is_some() || !effs.is_empty() {
                return Err(format!(
                    "non-admin caller {caller:?} cannot supply persistence_request or persistence_effects"
                ));
            }
            Ok(())
        };
        let can_write_existing = |existing: &V355PageRecord| -> bool {
            if existing.slug.starts_with("memory/members/") {
                return caller_owns_member_slug(caller, &existing.slug);
            }
            existing.readable_by.iter().any(|r| tokens.contains(r))
                || g.access_rules.values().any(|rule| {
                    rule.source_id == existing.source_id
                        && slug_matches_rule_prefix(&existing.slug, &rule.prefix)
                        && rule.readable_by.iter().any(|r| tokens.contains(r))
                })
        };
        let acl_sets_equal = |a: &[String], b: &[String]| -> bool {
            let sa: std::collections::BTreeSet<&str> = a.iter().map(String::as_str).collect();
            let sb: std::collections::BTreeSet<&str> = b.iter().map(String::as_str).collect();
            sa == sb
        };
        match op {
            V355MutationOp::SeedBatch { .. }
            | V355MutationOp::UpsertMember { .. }
            | V355MutationOp::UpsertGroup { .. }
            | V355MutationOp::UpsertAccessRule { .. }
            | V355MutationOp::SetPageAcl { .. }
            | V355MutationOp::PurgePage { .. }
            | V355MutationOp::PurgeFact { .. }
            | V355MutationOp::RecordWriteGate { .. } => {
                Err(format!("caller {caller:?} lacks admin authority for privileged v355_op"))
            }
            V355MutationOp::AcknowledgeWriteGateReceipt {
                acknowledged_by,
                persistence_request,
                persistence_effects,
                ..
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                if !caller.starts_with("reviewer:") {
                    return Err(format!(
                        "caller {caller:?} lacks reviewer/admin authority to acknowledge write-gate receipts"
                    ));
                }
                if acknowledged_by != caller {
                    return Err(format!(
                        "acknowledged_by {acknowledged_by:?} must match authenticated caller {caller:?}"
                    ));
                }
                Ok(())
            }
            V355MutationOp::UpsertPage {
                page,
                entity_identity,
                aliases,
                persistence_request,
                persistence_effects,
                ..
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                if let Some(ei) = entity_identity
                    && (ei.source_id != page.source_id || ei.slug != page.slug)
                {
                    return Err(format!(
                        "non-admin caller {caller:?} cannot attach cross-page entity_identity {}/{} to {}/{}",
                        ei.source_id, ei.slug, page.source_id, page.slug
                    ));
                }
                for al in aliases {
                    if al.source_id != page.source_id || al.slug != page.slug {
                        return Err(format!(
                            "non-admin caller {caller:?} cannot attach cross-page alias {}/{} to {}/{}",
                            al.source_id, al.slug, page.source_id, page.slug
                        ));
                    }
                }
                if page.slug.starts_with("memory/members/")
                    && !caller_owns_member_slug(caller, &page.slug)
                {
                    return Err(format!(
                        "caller {caller:?} cannot mutate another member's page {}",
                        page.slug
                    ));
                }
                if let Some(existing) = g.pages.get(&page_key(&page.source_id, &page.slug)) {
                    if !can_write_existing(existing) {
                        return Err(format!(
                            "caller {caller:?} cannot overwrite non-owned page {}/{}",
                            page.source_id, page.slug
                        ));
                    }
                    if page.is_public_world != existing.is_public_world
                        || page.acl_ref != existing.acl_ref
                        || !acl_sets_equal(&page.readable_by, &existing.readable_by)
                    {
                        return Err(format!(
                            "non-admin caller {caller:?} cannot alter ACL on existing page {}/{} (admin SetPageAcl required)",
                            page.source_id, page.slug
                        ));
                    }
                } else {
                    if page.is_public_world || page.acl_ref != 0 {
                        return Err(format!(
                            "non-admin caller {caller:?} cannot create public or custom-ACL page {}/{}",
                            page.source_id, page.slug
                        ));
                    }
                    if page.readable_by.is_empty()
                        || page.readable_by.iter().any(|r| !self_tokens.contains(r))
                    {
                        return Err(format!(
                            "non-admin caller {caller:?} must scope new-page readable_by strictly to self member token"
                        ));
                    }
                }
                Ok(())
            }
            V355MutationOp::RenameMergePage {
                source_id,
                old_slug,
                new_slug,
                is_public_world,
                readable_by,
                acl_ref,
                aliases,
                persistence_request,
                persistence_effects,
                ..
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                for al in aliases {
                    if al.source_id != *source_id || al.slug != *new_slug {
                        return Err(format!(
                            "non-admin caller {caller:?} cannot attach cross-page alias {}/{} during rename to {source_id}/{new_slug}",
                            al.source_id, al.slug
                        ));
                    }
                }
                if new_slug.starts_with("memory/members/")
                    && !caller_owns_member_slug(caller, new_slug)
                {
                    return Err(format!(
                        "caller {caller:?} cannot rename into another member's namespace {new_slug}"
                    ));
                }
                let Some(existing_old) = g.pages.get(&page_key(source_id, old_slug)) else {
                    return Err(format!(
                        "caller {caller:?} cannot rename missing page {source_id}/{old_slug}"
                    ));
                };
                if !can_write_existing(existing_old) {
                    return Err(format!(
                        "caller {caller:?} lacks write authority on {source_id}/{old_slug}"
                    ));
                }
                if let Some(existing_new) = g.pages.get(&page_key(source_id, new_slug))
                    && !can_write_existing(existing_new)
                {
                    return Err(format!(
                        "caller {caller:?} lacks write authority on target {source_id}/{new_slug}"
                    ));
                }
                if *is_public_world != existing_old.is_public_world
                    || *acl_ref != existing_old.acl_ref
                    || !acl_sets_equal(readable_by, &existing_old.readable_by)
                {
                    return Err(format!(
                        "non-admin caller {caller:?} cannot alter ACL during rename {old_slug}->{new_slug}"
                    ));
                }
                if !existing_old.is_public_world {
                    let mut old_readers: std::collections::HashSet<&str> =
                        existing_old.readable_by.iter().map(String::as_str).collect();
                    for rule in g.access_rules.values() {
                        if rule.source_id == *source_id
                            && slug_matches_rule_prefix(old_slug, &rule.prefix)
                        {
                            for r in &rule.readable_by {
                                old_readers.insert(r.as_str());
                            }
                        }
                    }
                    for rule in g.access_rules.values() {
                        if rule.source_id == *source_id
                            && slug_matches_rule_prefix(new_slug, &rule.prefix)
                            && rule
                                .readable_by
                                .iter()
                                .any(|r| !old_readers.contains(r.as_str()))
                        {
                            return Err(format!(
                                "non-admin caller {caller:?} cannot rename {old_slug} under broader access_rule prefix {}",
                                rule.prefix
                            ));
                        }
                    }
                }
                Ok(())
            }
            V355MutationOp::SoftDeletePage {
                source_id,
                slug,
                persistence_request,
                persistence_effects,
                ..
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                let Some(existing) = g.pages.get(&page_key(source_id, slug)) else {
                    return Err(format!(
                        "caller {caller:?} cannot delete missing page {source_id}/{slug}"
                    ));
                };
                if !can_write_existing(existing) {
                    return Err(format!(
                        "caller {caller:?} lacks write authority to delete {source_id}/{slug}"
                    ));
                }
                Ok(())
            }
            V355MutationOp::AssertFact {
                fact,
                persistence_request,
                persistence_effects,
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                let mut checked_any = false;
                for sl_opt in [
                    fact.source_markdown_slug.as_deref(),
                    fact.entity_slug.as_deref(),
                ] {
                    let Some(sl) = sl_opt.filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    checked_any = true;
                    if sl == "*" {
                        return Err(
                            "non-admin caller cannot assert fact targeting wildcard '*'".into(),
                        );
                    }
                    if sl.starts_with("memory/members/") {
                        if !caller_owns_member_slug(caller, sl) {
                            return Err(format!(
                                "caller {caller:?} cannot assert fact for another member's slug {sl}"
                            ));
                        }
                        continue;
                    }
                    let Some(existing) = g.pages.get(&page_key(&fact.source_id, sl)) else {
                        return Err(format!(
                            "non-admin caller {caller:?} cannot assert fact for unowned slug {sl}"
                        ));
                    };
                    if !can_write_existing(existing) {
                        return Err(format!(
                            "caller {caller:?} lacks write authority on {}/{sl}",
                            fact.source_id
                        ));
                    }
                }
                if !checked_any {
                    return Err(
                        "non-admin caller must target an owned slug for AssertFact".into(),
                    );
                }
                Ok(())
            }
            V355MutationOp::WithdrawFact {
                withdrawal,
                persistence_request,
                persistence_effects,
            } => {
                check_no_persistence(persistence_request, persistence_effects)?;
                if withdrawal.subject.is_empty() || withdrawal.subject == "*" {
                    return Err("non-admin caller cannot issue wildcard WithdrawFact".into());
                }
                if withdrawal.subject.starts_with("memory/members/") {
                    if !caller_owns_member_slug(caller, &withdrawal.subject) {
                        return Err(format!(
                            "caller {caller:?} cannot withdraw fact for another member's subject {}",
                            withdrawal.subject
                        ));
                    }
                    return Ok(());
                }
                let Some(existing) =
                    g.pages.get(&page_key(&withdrawal.source_id, &withdrawal.subject))
                else {
                    return Err(format!(
                        "non-admin caller {caller:?} cannot withdraw fact for unowned subject {}",
                        withdrawal.subject
                    ));
                };
                if !can_write_existing(existing) {
                    return Err(format!(
                        "caller {caller:?} lacks write authority on {}/{}",
                        withdrawal.source_id, withdrawal.subject
                    ));
                }
                Ok(())
            }
            _ => Err(format!(
                "non-admin caller {caller:?} is not authorized for this v355_op variant"
            )),
        }
    }

    pub fn stats(&self) -> serde_json::Value {
        let g = self.inner.read().unwrap();
        let live_pages = g.pages.values().filter(|p| p.deleted_at.is_none()).count();
        let soft_deleted = g.pages.values().filter(|p| p.deleted_at.is_some()).count();
        serde_json::json!({
            "checkpoint_lsn": g.checkpoint_lsn,
            "live_pages": live_pages,
            "soft_deleted_pages": soft_deleted,
            "entity_identities": g.entity_identities.len(),
            "slug_aliases": g.slug_aliases.len(),
            "page_aliases": g.page_aliases.len(),
            "slug_rename_history": g.slug_rename_history.len(),
            "links": g.links.len(),
            "access_members": g.access_members.len(),
            "access_groups": g.access_groups.len(),
            "access_rules": g.access_rules.len(),
            "facts": g.facts.len(),
            "fact_withdrawals": g.fact_withdrawals.len(),
            "fact_purges": g.fact_purges.len(),
            "write_gate_receipts": g.write_gate_receipts.len(),
            "write_gate_holds": g.write_gate_holds.len(),
            "persistence_requests": g.persistence_requests.len(),
            "persistence_effects": g.persistence_effects.len(),
            "page_purges": g.page_purges.len(),
            "committed_requests": g.committed_requests.len(),
        })
    }

    /// Validates CAS (`expected_revision`) and fact non-resurrection preconditions BEFORE WAL commit.
    pub fn check_preconditions(&self, op: &V355MutationOp) -> Result<(), String> {
        let g = self.inner.read().unwrap();
        match op {
            V355MutationOp::UpsertPage {
                page,
                expected_revision,
                ..
            } => {
                if let Some(exp) = expected_revision {
                    let existing = g.pages.get(&page_key(&page.source_id, &page.slug));
                    match existing {
                        None => {
                            return Err(format!(
                                "revision_conflict: page {} does not exist (expected {exp})",
                                page.slug
                            ));
                        }
                        Some(p) if p.knowledge_revision != *exp => {
                            return Err(format!(
                                "revision_conflict: page {} has revision {}, expected {exp}",
                                page.slug, p.knowledge_revision
                            ));
                        }
                        _ => {}
                    }
                }
                if is_page_hash_purged(&g, &page.source_id, &page.content_hash) {
                    return Err(format!(
                        "page_purged: refusing to resurrect purged content_hash {}",
                        page.content_hash
                    ));
                }
                if let Some(bh) = v355_body_hash(&page.compiled_truth)
                    && is_page_hash_purged(&g, &page.source_id, &bh)
                {
                    return Err(format!(
                        "page_purged: refusing to resurrect purged content body hash {bh}"
                    ));
                }
                Ok(())
            }
            V355MutationOp::RenameMergePage {
                source_id,
                old_slug,
                compiled_truth,
                content_hash,
                expected_revision,
                ..
            } => {
                let existing = g.pages.get(&page_key(source_id, old_slug));
                if let Some(exp) = expected_revision {
                    match existing {
                        None => {
                            return Err(format!(
                                "revision_conflict: rename source {old_slug} missing (expected {exp})"
                            ));
                        }
                        Some(p) if p.knowledge_revision != *exp => {
                            return Err(format!(
                                "revision_conflict: rename source {old_slug} has {}, expected {exp}",
                                p.knowledge_revision
                            ));
                        }
                        _ => {}
                    }
                }
                if is_page_hash_purged(&g, source_id, content_hash) {
                    return Err(format!(
                        "page_purged: refusing to resurrect purged content_hash {content_hash} via rename_merge"
                    ));
                }
                if let Some(bh) = v355_body_hash(compiled_truth)
                    && is_page_hash_purged(&g, source_id, &bh)
                {
                    return Err(format!(
                        "page_purged: refusing to resurrect purged content body hash {bh} via rename_merge"
                    ));
                }
                Ok(())
            }
            V355MutationOp::SetPageAcl {
                source_id,
                slug,
                expected_revision,
                ..
            }
            | V355MutationOp::SoftDeletePage {
                source_id,
                slug,
                expected_revision,
                ..
            }
            | V355MutationOp::PurgePage {
                source_id,
                slug,
                expected_revision,
                ..
            } => {
                if let Some(exp) = expected_revision {
                    match g.pages.get(&page_key(source_id, slug)) {
                        None => {
                            return Err(format!(
                                "revision_conflict: page {slug} missing (expected {exp})"
                            ));
                        }
                        Some(p) if p.knowledge_revision != *exp => {
                            return Err(format!(
                                "revision_conflict: page {slug} has {}, expected {exp}",
                                p.knowledge_revision
                            ));
                        }
                        _ => {}
                    }
                }
                Ok(())
            }
            V355MutationOp::AssertFact { fact, .. } => {
                let fh = v355_fact_hash(&fact.fact);
                if g.fact_purges.values().any(|p| {
                    p.source_id == fact.source_id
                        && p.fact_hash == fh
                        && v355_subject_covers_fact(
                            &p.subject,
                            fact.entity_slug.as_deref(),
                            fact.source_markdown_slug.as_deref(),
                        )
                }) {
                    return Err(format!(
                        "fact_purged: refusing to resurrect purged fact_hash {fh}"
                    ));
                }
                if g.fact_withdrawals.values().any(|w| {
                    w.source_id == fact.source_id
                        && w.fact_hash == fh
                        && v355_subject_covers_fact(
                            &w.subject,
                            fact.entity_slug.as_deref(),
                            fact.source_markdown_slug.as_deref(),
                        )
                }) {
                    return Err(format!(
                        "fact_withdrawn: refusing to resurrect withdrawn fact_hash {fh}"
                    ));
                }
                Ok(())
            }
            V355MutationOp::RecordWriteGate {
                receipts, holds, ..
            } => {
                let mut seen_receipt_verdict: std::collections::HashMap<String, String> =
                    std::collections::HashMap::new();
                for r in receipts {
                    if !is_valid_write_gate_receipt_table(&r.target_table) {
                        return Err(format!(
                            "write_gate_receipt_invalid_table: unsupported target_table {:?}",
                            r.target_table
                        ));
                    }
                    if !is_valid_write_gate_verdict(&r.verdict) {
                        return Err(format!(
                            "write_gate_receipt_invalid_verdict: unsupported verdict {:?}",
                            r.verdict
                        ));
                    }
                    let ack_count = usize::from(r.acknowledged_at.is_some())
                        + usize::from(r.acknowledged_by.is_some())
                        + usize::from(r.acknowledged_revision.is_some());
                    if ack_count != 0 && ack_count != 3 {
                        return Err(
                            "write_gate_receipt_partial_ack: acknowledged_at/by/revision must be all-or-none"
                                .to_string(),
                        );
                    }
                    if ack_count > 0 && r.verdict != "flag" {
                        return Err(format!(
                            "write_gate_receipt_not_flaggable: verdict={} cannot carry acknowledgement fields",
                            r.verdict
                        ));
                    }
                    let k = receipt_key(&r.target_table, &r.target_id, &r.content_hash, r.detector_version);
                    let prev_verdict = seen_receipt_verdict
                        .get(&k)
                        .map(String::as_str)
                        .or_else(|| g.write_gate_receipts.get(&k).map(|p| p.verdict.as_str()));
                    if prev_verdict == Some("quarantine") && r.verdict == "flag" && ack_count > 0 {
                        return Err(
                            "write_gate_receipt_quarantine_downgrade_with_ack: cannot downgrade quarantine directly to pre-acknowledged flag"
                                .to_string(),
                        );
                    }
                    if matches!(prev_verdict, Some("quarantine") | Some("flag"))
                        && r.verdict == "allow"
                    {
                        return Err(format!(
                            "write_gate_receipt_invalid_downgrade: cannot downgrade verdict {:?} directly to 'allow'",
                            prev_verdict.unwrap_or("")
                        ));
                    }
                    seen_receipt_verdict.insert(k, r.verdict.clone());
                }
                let mut seen_hold_status: std::collections::HashMap<String, String> =
                    std::collections::HashMap::new();
                for h in holds {
                    if !is_valid_write_gate_hold_kind(&h.kind) {
                        return Err(format!(
                            "write_gate_hold_invalid_kind: unsupported hold kind {:?}",
                            h.kind
                        ));
                    }
                    if !is_valid_write_gate_hold_status(&h.status) {
                        return Err(format!(
                            "write_gate_hold_invalid_status: unsupported hold status {:?}",
                            h.status
                        ));
                    }
                    if h.seen_count < 1 {
                        return Err(format!(
                            "write_gate_hold_invalid_seen_count: seen_count={} must be >= 1",
                            h.seen_count
                        ));
                    }
                    let k = hold_key(
                        &h.source_id,
                        &h.kind,
                        &h.slug,
                        &h.fingerprint,
                        h.detector_version,
                    );
                    let prev_status = seen_hold_status
                        .get(&k)
                        .map(String::as_str)
                        .or_else(|| g.write_gate_holds.get(&k).map(|p| p.status.as_str()));
                    if let Some(ps) = prev_status
                        && is_terminal_hold_status(ps)
                    {
                        return Err(format!(
                            "write_gate_hold_invalid_transition: terminal status {:?} is immutable and cannot be overwritten with {:?}",
                            ps, h.status
                        ));
                    }
                    seen_hold_status.insert(k, h.status.clone());
                }
                Ok(())
            }
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table,
                target_id,
                content_hash,
                detector_version,
                ..
            } => {
                if !is_valid_write_gate_receipt_table(target_table) {
                    return Err(format!(
                        "write_gate_receipt_invalid_table: unsupported target_table {target_table:?}"
                    ));
                }
                let k = receipt_key(target_table, target_id, content_hash, *detector_version);
                match g.write_gate_receipts.get(&k) {
                    None => Err(format!(
                        "write_gate_receipt_not_found: no receipt for {target_table}/{target_id}/{content_hash}/v{detector_version}"
                    )),
                    Some(r) if r.verdict != "flag" => Err(format!(
                        "write_gate_receipt_not_flaggable: verdict={} cannot be acknowledged",
                        r.verdict
                    )),
                    Some(_) => Ok(()),
                }
            }
            _ => Ok(()),
        }
    }

    fn apply_persistence(
        g: &mut V355StateSnapshot,
        req: Option<V355PersistenceRequest>,
        effects: Vec<V355PersistenceEffect>,
        lsn: u64,
    ) {
        if let Some(mut pr) = req {
            pr.lsn = lsn;
            let k = format!(
                "{}\u{001f}{}\u{001f}{}",
                pr.principal_kind, pr.principal_id, pr.request_id
            );
            g.persistence_requests.entry(k).or_insert(pr);
        }
        for mut eff in effects {
            eff.lsn = lsn;
            let k = format!("{}\u{001f}{}", eff.request_id, eff.kind);
            g.persistence_effects.insert(k, eff);
        }
    }

    /// Applies an already-WAL-committed `V355MutationOp` at `lsn` cleanly into state.
    pub fn apply_committed(
        &self,
        op: V355MutationOp,
        lsn: u64,
        request_id: Option<&str>,
    ) -> serde_json::Value {
        let payload_sha256 = request_id.map(|_| canonical_op_sha256(&op));
        let mut g = self.inner.write().unwrap();
        if let Some(rid) = request_id
            && let Some(existing) = g.committed_requests.get(rid)
        {
            return existing.result_json.clone();
        }

        let result_json = match op {
            V355MutationOp::SeedBatch {
                pages,
                entity_identities,
                access_members,
                access_groups,
                access_rules,
                facts,
            } => {
                let mut p_cnt = 0_usize;
                for mut p in pages {
                    p.created_lsn = lsn;
                    p.updated_lsn = lsn;
                    for v in &mut p.versions {
                        v.lsn = lsn;
                    }
                    g.pages.insert(page_key(&p.source_id, &p.slug), p);
                    p_cnt += 1;
                }
                for mut ei in entity_identities {
                    ei.lsn = lsn;
                    g.entity_identities
                        .insert(page_key(&ei.source_id, &ei.slug), ei);
                }
                for mut m in access_members {
                    m.lsn = lsn;
                    g.access_members.insert(m.id.clone(), m);
                }
                for mut grp in access_groups {
                    grp.lsn = lsn;
                    g.access_groups.insert(grp.id.clone(), grp);
                }
                for mut r in access_rules {
                    r.lsn = lsn;
                    g.access_rules
                        .insert(format!("{}\u{001f}{}", r.source_id, r.rule_id), r);
                }
                for mut f in facts {
                    f.lsn = lsn;
                    f.fact_hash = v355_fact_hash(&f.fact);
                    let fk = f.write_request_id.clone().unwrap_or_else(|| {
                        format!(
                            "{}\u{001f}{}\u{001f}{}",
                            f.source_id,
                            f.entity_slug.as_deref().unwrap_or("*"),
                            f.fact_hash
                        )
                    });
                    g.facts.insert(fk, f);
                }
                serde_json::json!({ "seeded_pages": p_cnt, "lsn": lsn })
            }
            V355MutationOp::UpsertPage {
                mut page,
                entity_identity,
                aliases,
                persistence_request,
                persistence_effects,
                ..
            } => {
                let pk = page_key(&page.source_id, &page.slug);
                let prev = g.pages.get(&pk).cloned();
                let created_lsn = prev.as_ref().map(|p| p.created_lsn).unwrap_or(lsn);
                let mut merged_versions = prev.map(|p| p.versions).unwrap_or_default();
                for mut v in page.versions {
                    v.lsn = lsn;
                    if !merged_versions
                        .iter()
                        .any(|ev| ev.knowledge_revision == v.knowledge_revision)
                    {
                        merged_versions.push(v);
                    }
                }
                page.versions = merged_versions;
                page.created_lsn = created_lsn;
                page.updated_lsn = lsn;
                let rev = page.knowledge_revision.clone();
                let slug = page.slug.clone();
                let slot = page.dense_slot;
                g.pages.insert(pk, page);

                if let Some(mut ei) = entity_identity {
                    ei.lsn = lsn;
                    g.entity_identities
                        .insert(page_key(&ei.source_id, &ei.slug), ei);
                }
                for mut al in aliases {
                    al.lsn = lsn;
                    let ak = format!("{}\u{001f}{}\u{001f}{}", al.source_id, al.alias_norm, al.slug);
                    g.page_aliases.insert(ak, al);
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "slug": slug, "dense_slot": slot, "knowledge_revision": rev, "lsn": lsn })
            }
            V355MutationOp::RenameMergePage {
                source_id,
                old_slug,
                new_slug,
                entity_id,
                title,
                compiled_truth,
                timeline,
                frontmatter,
                content_hash,
                knowledge_revision,
                trust_tier,
                write_origin,
                is_public_world,
                readable_by,
                acl_ref,
                new_dense_slot,
                chunks,
                aliases,
                slug_alias_notes,
                snapshot_at,
                persistence_request,
                persistence_effects,
                ..
            } => {
                let new_k = page_key(&source_id, &new_slug);
                if let Some(existing_new) = g.pages.get(&new_k)
                    && existing_new.updated_lsn >= lsn
                    && existing_new.knowledge_revision == knowledge_revision
                {
                    return serde_json::json!({
                        "old_slug": old_slug,
                        "new_slug": new_slug,
                        "entity_id": entity_id,
                        "knowledge_revision": knowledge_revision,
                        "lsn": lsn
                    });
                }
                let old_k = page_key(&source_id, &old_slug);
                let prev = g.pages.remove(&old_k);
                g.entity_identities.remove(&old_k);

                let created_lsn = prev.as_ref().map(|p| p.created_lsn).unwrap_or(lsn);
                let mut versions = prev.as_ref().map(|p| p.versions.clone()).unwrap_or_default();
                let page_type = prev
                    .as_ref()
                    .map(|p| p.page_type.clone())
                    .unwrap_or_else(|| "concept".to_string());
                versions.push(V355PageVersion {
                    knowledge_revision: knowledge_revision.clone(),
                    title: title.clone(),
                    page_type: page_type.clone(),
                    compiled_truth: compiled_truth.clone(),
                    timeline: timeline.clone(),
                    frontmatter: frontmatter.clone(),
                    content_hash: content_hash.clone(),
                    trust_tier: trust_tier.clone(),
                    write_origin: write_origin.clone(),
                    snapshot_at: if snapshot_at.is_empty() {
                        "2026-12-19T12:00:00Z".to_string()
                    } else {
                        snapshot_at
                    },
                    change_reason: Some(format!("rename:{old_slug}->{new_slug}")),
                    lsn,
                });

                let new_rec = V355PageRecord {
                    source_id: source_id.clone(),
                    slug: new_slug.clone(),
                    page_type,
                    title,
                    compiled_truth,
                    timeline,
                    frontmatter,
                    content_hash,
                    knowledge_revision: knowledge_revision.clone(),
                    trust_tier,
                    write_origin,
                    is_public_world,
                    readable_by,
                    acl_ref,
                    dense_slot: new_dense_slot,
                    deleted_at: None,
                    chunks,
                    versions,
                    created_lsn,
                    updated_lsn: lsn,
                    deleted_lsn: None,
                    request_id: request_id.map(|s| s.to_string()),
                };
                g.pages.insert(page_key(&source_id, &new_slug), new_rec);

                g.entity_identities.insert(
                    page_key(&source_id, &new_slug),
                    V355EntityIdentity {
                        entity_id: entity_id.clone(),
                        source_id: source_id.clone(),
                        slug: new_slug.clone(),
                        confidence: 1.0,
                        established_by: "rename_merge".to_string(),
                        canonical: true,
                        lsn,
                    },
                );
                g.slug_aliases.insert(
                    format!("{source_id}\u{001f}{old_slug}"),
                    V355SlugAlias {
                        source_id: source_id.clone(),
                        alias_slug: old_slug.clone(),
                        canonical_slug: new_slug.clone(),
                        notes: slug_alias_notes,
                        lsn,
                    },
                );
                g.slug_rename_history.insert(
                    format!("{source_id}\u{001f}{old_slug}\u{001f}{new_slug}"),
                    V355SlugRename {
                        source_id: source_id.clone(),
                        old_slug: old_slug.clone(),
                        new_slug: new_slug.clone(),
                        entity_id: Some(entity_id.clone()),
                        lsn,
                    },
                );
                for mut al in aliases {
                    al.lsn = lsn;
                    let ak = format!("{}\u{001f}{}\u{001f}{}", al.source_id, al.alias_norm, al.slug);
                    g.page_aliases.insert(ak, al);
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({
                    "old_slug": old_slug,
                    "new_slug": new_slug,
                    "entity_id": entity_id,
                    "knowledge_revision": knowledge_revision,
                    "lsn": lsn
                })
            }
            V355MutationOp::AddLink {
                mut link,
                persistence_request,
                persistence_effects,
            } => {
                link.lsn = lsn;
                let k = link_key(&link);
                g.links.insert(k, link);
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "lsn": lsn })
            }
            V355MutationOp::UpsertMember { mut member } => {
                member.lsn = lsn;
                let id = member.id.clone();
                g.access_members.insert(id.clone(), member);
                serde_json::json!({ "member_id": id, "lsn": lsn })
            }
            V355MutationOp::UpsertGroup { mut group } => {
                group.lsn = lsn;
                let id = group.id.clone();
                g.access_groups.insert(id.clone(), group);
                serde_json::json!({ "group_id": id, "lsn": lsn })
            }
            V355MutationOp::UpsertAccessRule { mut rule } => {
                rule.lsn = lsn;
                let k = format!("{}\u{001f}{}", rule.source_id, rule.rule_id);
                let rid = rule.rule_id.clone();
                g.access_rules.insert(k, rule);
                serde_json::json!({ "rule_id": rid, "lsn": lsn })
            }
            V355MutationOp::SetPageAcl {
                source_id,
                slug,
                is_public_world,
                readable_by,
                acl_ref,
                frontmatter,
                knowledge_revision,
                persistence_request,
                persistence_effects,
                ..
            } => {
                let pk = page_key(&source_id, &slug);
                if let Some(p) = g.pages.get_mut(&pk) {
                    p.is_public_world = is_public_world;
                    p.readable_by = readable_by;
                    p.acl_ref = acl_ref;
                    p.frontmatter = frontmatter;
                    p.knowledge_revision = knowledge_revision.clone();
                    p.updated_lsn = lsn;
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "slug": slug, "knowledge_revision": knowledge_revision, "lsn": lsn })
            }
            V355MutationOp::AssertFact {
                mut fact,
                persistence_request,
                persistence_effects,
            } => {
                fact.lsn = lsn;
                fact.fact_hash = v355_fact_hash(&fact.fact);
                let fh = fact.fact_hash.clone();
                let fk = fact.write_request_id.clone().unwrap_or_else(|| {
                    format!(
                        "{}\u{001f}{}\u{001f}{}",
                        fact.source_id,
                        fact.entity_slug.as_deref().unwrap_or("*"),
                        fh
                    )
                });
                g.facts.insert(fk, fact);
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "fact_hash": fh, "lsn": lsn })
            }
            V355MutationOp::WithdrawFact {
                mut withdrawal,
                persistence_request,
                persistence_effects,
            } => {
                withdrawal.lsn = lsn;
                let wk = withdrawal_key(
                    &withdrawal.source_id,
                    &withdrawal.visibility,
                    &withdrawal.subject,
                    &withdrawal.fact_hash,
                );
                let src = withdrawal.source_id.clone();
                let fh = withdrawal.fact_hash.clone();
                let subj = withdrawal.subject.clone();
                g.fact_withdrawals.insert(wk, withdrawal);
                g.facts.retain(|_, f| {
                    !(f.source_id == src
                        && f.fact_hash == fh
                        && v355_subject_covers_fact(
                            &subj,
                            f.entity_slug.as_deref(),
                            f.source_markdown_slug.as_deref(),
                        ))
                });
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "fact_hash": fh, "withdrawn": true, "lsn": lsn })
            }
            V355MutationOp::PurgeFact {
                mut purge,
                persistence_request,
                persistence_effects,
            } => {
                purge.lsn = lsn;
                let pk = withdrawal_key(
                    &purge.source_id,
                    &purge.visibility,
                    &purge.subject,
                    &purge.fact_hash,
                );
                let src = purge.source_id.clone();
                let fh = purge.fact_hash.clone();
                let subj = purge.subject.clone();
                g.fact_purges.insert(pk, purge);
                // Hard-erase matching fact payload, holds, effects & request intents/outcomes so ZERO canary bytes survive!
                let mut scrubbed_req_ids = std::collections::HashSet::new();
                g.facts.retain(|_, f| {
                    let drop_it = f.source_id == src
                        && f.fact_hash == fh
                        && v355_subject_covers_fact(
                            &subj,
                            f.entity_slug.as_deref(),
                            f.source_markdown_slug.as_deref(),
                        );
                    if drop_it
                        && let Some(ref wrid) = f.write_request_id
                    {
                        scrubbed_req_ids.insert(wrid.clone());
                    }
                    !drop_it
                });
                g.write_gate_holds.retain(|_, h| {
                    let payload_matches = h
                        .payload
                        .get("fact")
                        .or_else(|| h.payload.get("claim"))
                        .and_then(|v| v.as_str())
                        .is_some_and(|txt| v355_fact_hash(txt) == fh);
                    let subj_matches = subj == "*"
                        || h.slug == subj
                        || h.target_slug.as_deref() == Some(subj.as_str());
                    !(h.source_id == src
                        && (h.fingerprint == fh || (payload_matches && subj_matches)))
                });
                for pr in g.persistence_requests.values_mut() {
                    if pr.digest == fh
                        || scrubbed_req_ids.contains(&pr.request_id)
                        || scrubbed_req_ids.contains(&pr.id)
                    {
                        scrubbed_req_ids.insert(pr.request_id.clone());
                        scrubbed_req_ids.insert(pr.id.clone());
                        pr.intent = None;
                        pr.outcome = None;
                    }
                }
                g.persistence_effects.retain(|_, eff| {
                    !scrubbed_req_ids.contains(&eff.request_id)
                });
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "fact_hash": fh, "purged": true, "lsn": lsn })
            }
            V355MutationOp::RecordWriteGate {
                receipts,
                holds,
                persistence_request,
                persistence_effects,
            } => {
                let mut rc = 0_usize;
                let mut hc = 0_usize;
                for mut r in receipts {
                    r.lsn = lsn;
                    let k = receipt_key(&r.target_table, &r.target_id, &r.content_hash, r.detector_version);
                    if r.verdict != "flag" {
                        r.acknowledged_at = None;
                        r.acknowledged_by = None;
                        r.acknowledged_revision = None;
                    } else if let Some(prev) = g.write_gate_receipts.get(&k)
                        && prev.verdict == "flag"
                        && prev.tier == r.tier
                        && prev.detector_error == r.detector_error
                        && prev.reason_families == r.reason_families
                        && prev.reasons == r.reasons
                        && r.acknowledged_at.is_none()
                        && r.acknowledged_by.is_none()
                        && r.acknowledged_revision.is_none()
                    {
                        r.acknowledged_at = prev.acknowledged_at.clone();
                        r.acknowledged_by = prev.acknowledged_by.clone();
                        r.acknowledged_revision = prev.acknowledged_revision.clone();
                    }
                    g.write_gate_receipts.insert(k, r);
                    rc += 1;
                }
                for mut h in holds {
                    let k = hold_key(
                        &h.source_id,
                        &h.kind,
                        &h.slug,
                        &h.fingerprint,
                        h.detector_version,
                    );
                    if let Some(prev) = g.write_gate_holds.get(&k) {
                        if prev.lsn >= lsn {
                            continue;
                        }
                        if is_active_hold_status(&prev.status) && is_active_hold_status(&h.status) {
                            h.seen_count = prev.seen_count.saturating_add(h.seen_count.max(1));
                        } else {
                            h.seen_count = prev.seen_count.max(h.seen_count);
                        }
                    }
                    h.lsn = lsn;
                    g.write_gate_holds.insert(k, h);
                    hc += 1;
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "receipts": rc, "holds": hc, "lsn": lsn })
            }
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table,
                target_id,
                content_hash,
                detector_version,
                acknowledged_at,
                acknowledged_by,
                acknowledged_revision,
                persistence_request,
                persistence_effects,
            } => {
                // Non-promoting v356 security invariant: updates ONLY write_gate_receipts ack columns;
                // NEVER mutates pages.trust_tier or facts.trust_tier.
                let k = receipt_key(&target_table, &target_id, &content_hash, detector_version);
                let mut updated = false;
                if let Some(r) = g.write_gate_receipts.get_mut(&k) {
                    r.acknowledged_at = Some(acknowledged_at.clone());
                    r.acknowledged_by = Some(acknowledged_by.clone());
                    r.acknowledged_revision = Some(acknowledged_revision.clone());
                    r.lsn = lsn;
                    updated = true;
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({
                    "acknowledged": updated,
                    "trust_promoted": false,
                    "acknowledged_revision": acknowledged_revision,
                    "lsn": lsn
                })
            }
            V355MutationOp::SoftDeletePage {
                source_id,
                slug,
                deleted_at,
                new_knowledge_revision,
                persistence_request,
                persistence_effects,
                ..
            } => {
                let pk = page_key(&source_id, &slug);
                if let Some(p) = g.pages.get_mut(&pk) {
                    p.deleted_at = Some(deleted_at);
                    p.knowledge_revision = new_knowledge_revision.clone();
                    p.updated_lsn = lsn;
                    p.deleted_lsn = Some(lsn);
                }
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "slug": slug, "soft_deleted": true, "knowledge_revision": new_knowledge_revision, "lsn": lsn })
            }
            V355MutationOp::PurgePage {
                source_id,
                slug,
                content_hash,
                request_id: purge_req_id,
                purged_at,
                persistence_request,
                persistence_effects,
                ..
            } => {
                // Compute transitive closure of all prior/aliased slugs for (source_id, slug)
                // so pre-rename history, receipts, aliases, links, holds & committed_requests are completely scrubbed!
                let mut purged_slugs = std::collections::HashSet::new();
                purged_slugs.insert(slug.clone());
                loop {
                    let before = purged_slugs.len();
                    for rn in g.slug_rename_history.values() {
                        if rn.source_id == source_id {
                            if purged_slugs.contains(&rn.new_slug) {
                                purged_slugs.insert(rn.old_slug.clone());
                            }
                            if purged_slugs.contains(&rn.old_slug) {
                                purged_slugs.insert(rn.new_slug.clone());
                            }
                        }
                    }
                    for sa in g.slug_aliases.values() {
                        if sa.source_id == source_id {
                            if purged_slugs.contains(&sa.canonical_slug) {
                                purged_slugs.insert(sa.alias_slug.clone());
                            }
                            if purged_slugs.contains(&sa.alias_slug) {
                                purged_slugs.insert(sa.canonical_slug.clone());
                            }
                        }
                    }
                    if purged_slugs.len() == before {
                        break;
                    }
                }

                let mut scrubbed_req_ids = std::collections::HashSet::new();
                let mut purged_target_ids = std::collections::HashSet::new();
                let mut purged_hashes = std::collections::BTreeSet::new();
                purged_hashes.insert(content_hash.clone());
                for s in &purged_slugs {
                    purged_target_ids.insert(s.clone());
                    purged_target_ids.insert(format!("{source_id}/{s}"));
                    purged_target_ids.insert(format!("{source_id}:{s}"));
                    let pk = page_key(&source_id, s);
                    if let Some(removed_page) = g.pages.remove(&pk) {
                        if !removed_page.content_hash.is_empty() {
                            purged_hashes.insert(removed_page.content_hash.clone());
                        }
                        if let Some(bh) = v355_body_hash(&removed_page.compiled_truth) {
                            purged_hashes.insert(bh);
                        }
                        for v in &removed_page.versions {
                            if !v.content_hash.is_empty() {
                                purged_hashes.insert(v.content_hash.clone());
                            }
                            if let Some(bh) = v355_body_hash(&v.compiled_truth) {
                                purged_hashes.insert(bh);
                            }
                        }
                        if let Some(rid) = removed_page.request_id {
                            scrubbed_req_ids.insert(rid);
                        }
                    }
                    g.entity_identities.remove(&pk);
                }
                g.page_aliases
                    .retain(|_, a| !(a.source_id == source_id && purged_slugs.contains(&a.slug)));
                g.links.retain(|_, l| {
                    !(l.source_id == source_id
                        && (purged_slugs.contains(&l.from_slug)
                            || purged_slugs.contains(&l.to_slug)))
                });
                g.facts.retain(|_, f| {
                    let drop_fact = f.source_id == source_id
                        && (f.entity_slug.as_deref().is_some_and(|s| purged_slugs.contains(s))
                            || f.source_markdown_slug
                                .as_deref()
                                .is_some_and(|s| purged_slugs.contains(s)));
                    if drop_fact
                        && let Some(ref wrid) = f.write_request_id
                    {
                        scrubbed_req_ids.insert(wrid.clone());
                    }
                    !drop_fact
                });
                g.slug_aliases.retain(|_, a| {
                    !(a.source_id == source_id
                        && (purged_slugs.contains(&a.alias_slug)
                            || purged_slugs.contains(&a.canonical_slug)))
                });
                g.slug_rename_history.retain(|_, rn| {
                    !(rn.source_id == source_id
                        && (purged_slugs.contains(&rn.old_slug)
                            || purged_slugs.contains(&rn.new_slug)))
                });
                g.write_gate_holds.retain(|_, h| {
                    let drop = h.source_id == source_id
                        && (purged_slugs.contains(&h.slug)
                            || h.target_slug
                                .as_deref()
                                .is_some_and(|s| purged_slugs.contains(s)));
                    if drop && let Some(ref rid) = h.request_id {
                        scrubbed_req_ids.insert(rid.clone());
                    }
                    !drop
                });
                g.write_gate_receipts.retain(|_, r| {
                    let drop = r.target_table == "pages"
                        && (purged_target_ids.contains(&r.target_id)
                            || purged_hashes.contains(&r.content_hash));
                    if drop && let Some(ref rid) = r.request_id {
                        scrubbed_req_ids.insert(rid.clone());
                    }
                    !drop
                });
                for pr in g.persistence_requests.values_mut() {
                    if (pr.source_id == source_id && purged_slugs.contains(&pr.slug))
                        || scrubbed_req_ids.contains(&pr.request_id)
                        || scrubbed_req_ids.contains(&pr.id)
                    {
                        scrubbed_req_ids.insert(pr.request_id.clone());
                        scrubbed_req_ids.insert(pr.id.clone());
                        pr.intent = None;
                        pr.outcome = None;
                    }
                }
                g.persistence_effects.retain(|_, eff| {
                    !(scrubbed_req_ids.contains(&eff.request_id)
                        || (eff.source_id.as_deref() == Some(source_id.as_str())
                            && eff
                                .data
                                .get("slug")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| purged_slugs.contains(s))))
                });
                g.committed_requests.retain(|rid, cr| {
                    let mentions_purged = scrubbed_req_ids.contains(rid)
                        || cr
                            .result_json
                            .get("slug")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| purged_slugs.contains(s))
                        || cr
                            .result_json
                            .get("old_slug")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| purged_slugs.contains(s))
                        || cr
                            .result_json
                            .get("new_slug")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| purged_slugs.contains(s));
                    !mentions_purged
                });
                let tombstoned_hashes: Vec<String> = purged_hashes.into_iter().collect();
                g.page_purges.insert(
                    format!("{source_id}\u{001f}{content_hash}"),
                    V355PagePurge {
                        source_id,
                        slug: slug.clone(),
                        content_hash: content_hash.clone(),
                        tombstoned_hashes,
                        request_id: purge_req_id,
                        purged_at,
                        lsn,
                    },
                );
                Self::apply_persistence(&mut g, persistence_request, persistence_effects, lsn);
                serde_json::json!({ "slug": slug, "purged": true, "content_hash": content_hash, "lsn": lsn })
            }
        };

        g.last_applied_lsn = g.last_applied_lsn.max(lsn);
        if let Some(rid) = request_id {
            g.committed_requests.insert(
                rid.to_string(),
                V355CommittedRequest {
                    request_id: rid.to_string(),
                    lsn,
                    result_json: result_json.clone(),
                    payload_sha256,
                },
            );
        }
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        result_json
    }

    /// H1-safe atomic persistence (`dirty_gen`/`persisted_gen` + `persist_lock` + atomic sync+rename+dir-sync)
    /// plus synced `v355_checkpointed` sentinel so missing post-checkpoint state fails closed (G4-H1).
    pub fn persist(&self, checkpoint_lsn: u64) -> io::Result<()> {
        let _guard = self.persist_lock.lock().unwrap();
        let snap_gen = self.dirty_gen.load(Ordering::Acquire);
        if snap_gen == self.persisted_gen.load(Ordering::Acquire) {
            return Ok(());
        }
        let (bytes, eff_cp_lsn) = {
            let mut g = self.inner.write().unwrap();
            let eff = g.checkpoint_lsn.max(checkpoint_lsn).max(g.last_applied_lsn);
            g.checkpoint_lsn = eff;
            let b = serde_json::to_vec(&*g).map_err(|e| io::Error::other(e.to_string()))?;
            (b, g.checkpoint_lsn)
        };
        write_atomic_synced(&self.root, V355_STATE_FILE, &bytes)?;
        let prev_scrubbed = self
            .root
            .join(V355_CHECKPOINTED_SENTINEL)
            .is_file()
            && std::fs::read(self.root.join(V355_CHECKPOINTED_SENTINEL))
                .ok()
                .and_then(|raw| serde_json::from_slice::<V355CheckpointedSentinel>(&raw).ok())
                .is_some_and(|s| s.wal_scrubbed);
        let sentinel = V355CheckpointedSentinel {
            schema: "gbrain-stage1/v356-checkpointed-sentinel/v1".to_string(),
            checkpoint_lsn: eff_cp_lsn,
            wal_scrubbed: prev_scrubbed,
        };
        let sentinel_bytes =
            serde_json::to_vec(&sentinel).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_synced(&self.root, V355_CHECKPOINTED_SENTINEL, &sentinel_bytes)?;
        self.persisted_gen.store(snap_gen, Ordering::Release);
        Ok(())
    }

    /// Marks the synced `v355_checkpointed` sentinel with `wal_scrubbed: true` strictly BEFORE
    /// `physical_scrub_wal()` reclaims prior WAL segments (G4-H1 fail-closed durability fence).
    pub fn mark_wal_scrubbed(&self, checkpoint_lsn: u64) -> io::Result<()> {
        let _guard = self.persist_lock.lock().unwrap();
        let state_path = self.root.join(V355_STATE_FILE);
        let has_state = state_path.is_file() || self.has_any_state();
        if !has_state {
            return Ok(());
        }
        let snap_gen = self.dirty_gen.load(Ordering::Acquire);
        let (bytes, eff_cp_lsn) = {
            let mut g = self.inner.write().unwrap();
            let eff = g.checkpoint_lsn.max(checkpoint_lsn).max(g.last_applied_lsn);
            g.checkpoint_lsn = eff;
            let b = serde_json::to_vec(&*g).map_err(|e| io::Error::other(e.to_string()))?;
            (b, g.checkpoint_lsn)
        };
        write_atomic_synced(&self.root, V355_STATE_FILE, &bytes)?;
        let sentinel = V355CheckpointedSentinel {
            schema: "gbrain-stage1/v356-checkpointed-sentinel/v1".to_string(),
            checkpoint_lsn: eff_cp_lsn,
            wal_scrubbed: true,
        };
        let sentinel_bytes =
            serde_json::to_vec(&sentinel).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_synced(&self.root, V355_CHECKPOINTED_SENTINEL, &sentinel_bytes)?;
        self.persisted_gen.store(snap_gen, Ordering::Release);
        Ok(())
    }

    /// Cold-disk export of ALL persisted v355 state changed strictly after `since_lsn`.
    pub fn export_delta(
        &self,
        since_lsn: u64,
        durable_lsn: u64,
        checkpoint_lsn: u64,
    ) -> V355ExportedDelta {
        let g = self.inner.read().unwrap();

        let mut created_pages = Vec::new();
        let mut updated_pages = Vec::new();
        let mut soft_deleted_pages = Vec::new();

        for p in g.pages.values() {
            if p.updated_lsn <= since_lsn {
                continue;
            }
            let mut exported_page = p.clone();
            exported_page.versions.retain(|v| v.lsn > since_lsn);
            if p.deleted_at.is_some() {
                soft_deleted_pages.push(exported_page);
            } else if p.created_lsn > since_lsn {
                created_pages.push(exported_page);
            } else {
                updated_pages.push(exported_page);
            }
        }

        let entity_identities: Vec<V355EntityIdentity> = g
            .entity_identities
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let slug_aliases: Vec<V355SlugAlias> = g
            .slug_aliases
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let page_aliases: Vec<V355PageAlias> = g
            .page_aliases
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let slug_rename_history: Vec<V355SlugRename> = g
            .slug_rename_history
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let links: Vec<V355LinkRecord> = g
            .links
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let access_members: Vec<V355AccessMember> = g
            .access_members
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let access_groups: Vec<V355AccessGroup> = g
            .access_groups
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let access_rules: Vec<V355AccessRule> = g
            .access_rules
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let facts: Vec<V355FactRecord> = g
            .facts
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let fact_withdrawals: Vec<V355FactWithdrawal> = g
            .fact_withdrawals
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let fact_purges: Vec<V355FactPurge> = g
            .fact_purges
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let write_gate_receipts: Vec<V355WriteGateReceipt> = g
            .write_gate_receipts
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let write_gate_holds: Vec<V355WriteGateHold> = g
            .write_gate_holds
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let persistence_requests: Vec<V355PersistenceRequest> = g
            .persistence_requests
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let persistence_effects: Vec<V355PersistenceEffect> = g
            .persistence_effects
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();
        let page_purges: Vec<V355PagePurge> = g
            .page_purges
            .values()
            .filter(|x| x.lsn > since_lsn)
            .cloned()
            .collect();

        let mut counts = BTreeMap::new();
        counts.insert("created_pages".into(), created_pages.len());
        counts.insert("updated_pages".into(), updated_pages.len());
        counts.insert("soft_deleted_pages".into(), soft_deleted_pages.len());
        counts.insert("entity_identities".into(), entity_identities.len());
        counts.insert("slug_aliases".into(), slug_aliases.len());
        counts.insert("page_aliases".into(), page_aliases.len());
        counts.insert("slug_rename_history".into(), slug_rename_history.len());
        counts.insert("links".into(), links.len());
        counts.insert("access_members".into(), access_members.len());
        counts.insert("access_groups".into(), access_groups.len());
        counts.insert("access_rules".into(), access_rules.len());
        counts.insert("facts".into(), facts.len());
        counts.insert("fact_withdrawals".into(), fact_withdrawals.len());
        counts.insert("fact_purges".into(), fact_purges.len());
        let acked_receipts = write_gate_receipts
            .iter()
            .filter(|r| r.acknowledged_at.is_some())
            .count();
        let unacked_receipts = write_gate_receipts.len() - acked_receipts;
        counts.insert("write_gate_receipts".into(), write_gate_receipts.len());
        counts.insert("acknowledged_write_gate_receipts".into(), acked_receipts);
        counts.insert("unacknowledged_write_gate_receipts".into(), unacked_receipts);
        counts.insert("write_gate_holds".into(), write_gate_holds.len());
        counts.insert("persistence_requests".into(), persistence_requests.len());
        counts.insert("persistence_effects".into(), persistence_effects.len());
        counts.insert("page_purges".into(), page_purges.len());

        let mut delta = V355ExportedDelta {
            schema: "gbrain-stage1/v356-exported-delta/v1".to_string(),
            exported_from_disk_cold: true,
            extractor_pid: std::process::id(),
            since_lsn,
            durable_lsn,
            checkpoint_lsn,
            created_pages,
            updated_pages,
            soft_deleted_pages,
            entity_identities,
            slug_aliases,
            page_aliases,
            slug_rename_history,
            links,
            access_members,
            access_groups,
            access_rules,
            facts,
            fact_withdrawals,
            fact_purges,
            write_gate_receipts,
            write_gate_holds,
            persistence_requests,
            persistence_effects,
            page_purges,
            counts,
            delta_sha256: String::new(),
        };
        let canonical = serde_json::to_string(&delta).unwrap_or_default();
        delta.delta_sha256 = sha256_hex_str(&canonical);
        delta
    }
}
