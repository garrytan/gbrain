/**
 * Hardened standalone SQLite opener & ordered migration for relay-v2.sqlite.
 *
 * Uses bun:sqlite prepare()/run() ONLY (zero BrainEngine/Postgres/PGLite/Rust
 * coupling, raw-SQL ratchet = 0). Enforces path + (dev, ino) alias refusal
 * against Relay v1's relay.sqlite AND rejects any DB already containing Relay
 * v1 tables before modifying a single byte.
 */
import { Database } from 'bun:sqlite';
import { lstatSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  assertPrivateFile,
  assertPrivateSidecars,
  canonicalPathOrParent,
  createPrivateFile,
  ensurePrivateDir,
  lstatOrNull,
  RelayV2StoreSecurityError,
  resolveV1CandidateDbPaths,
} from './paths.ts';
import { RELAY_V2_SQLITE_SCHEMA_VERSION } from './types.ts';

const V1_MARKER_TABLES = [
  'relay_tokens',
  'relay_requests',
  'relay_meta',
  'relay_canary_runs',
  'relay_audit',
  'relay_catalogs',
] as const;

export const RELAY_V2_SCHEMA_V1_STATEMENTS: readonly string[] = [
  // 1. Durable v2 Grants
  `CREATE TABLE IF NOT EXISTS relay_v2_grants (
    grant_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    label TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('controller', 'observer', 'worker', 'admin')),
    token_sha256 TEXT UNIQUE,
    ed25519_pubkey_b64url TEXT,
    require_route TEXT NOT NULL DEFAULT 'any' CHECK (require_route IN ('any', 'loopback', 'tailnet')),
    allowed_tailnet_node_id TEXT,
    allowed_tailnet_tag TEXT,
    bound_target_id TEXT,
    bound_session_id TEXT,
    max_isolation_level TEXT CHECK (max_isolation_level IN ('os_isolated', 'same_uid_advisory')),
    worker_trust_tier TEXT CHECK (worker_trust_tier IN ('owner_only', 'standard', 'sandboxed')),
    worker_allowed_drivers_json TEXT,
    worker_allowed_roots_json TEXT,
    scopes_json TEXT NOT NULL,
    allowed_targets_json TEXT NOT NULL DEFAULT '["*"]',
    allowed_harnesses_json TEXT NOT NULL DEFAULT '["*"]',
    max_concurrent_sessions INTEGER NOT NULL DEFAULT 8,
    max_lanes INTEGER NOT NULL DEFAULT 4,
    taint_flags_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT,
    CHECK ((token_sha256 IS NOT NULL) OR (ed25519_pubkey_b64url IS NOT NULL)),
    CHECK (role != 'worker' OR (bound_target_id IS NOT NULL AND max_isolation_level IS NOT NULL AND worker_trust_tier IS NOT NULL)),
    CHECK (bound_session_id IS NULL OR role = 'observer'),
    CHECK ((instr(taint_flags_json, '"agent_in_session"') = 0) OR (role = 'observer' AND bound_session_id IS NOT NULL)),
    CHECK (allowed_tailnet_node_id IS NULL OR require_route = 'tailnet'),
    CHECK (allowed_tailnet_tag IS NULL OR require_route = 'tailnet')
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_grants_bound_session_idx ON relay_v2_grants (bound_session_id) WHERE bound_session_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS relay_v2_grants_active_pubkey_uq ON relay_v2_grants (ed25519_pubkey_b64url) WHERE ed25519_pubkey_b64url IS NOT NULL AND revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS relay_v2_grants_pubkey_idx ON relay_v2_grants (ed25519_pubkey_b64url) WHERE ed25519_pubkey_b64url IS NOT NULL`,

  // 2. Registered Execution Targets
  `CREATE TABLE IF NOT EXISTS relay_v2_targets (
    target_id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES relay_v2_grants(grant_id),
    label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('local_host', 'remote_sandbox', 'herdr', 'openclaw', 'orchestrator')),
    isolation_level TEXT NOT NULL CHECK (isolation_level IN ('os_isolated', 'same_uid_advisory')),
    trust_tier TEXT NOT NULL CHECK (trust_tier IN ('owner_only', 'standard', 'sandboxed')),
    can_enforce_approvals INTEGER NOT NULL CHECK (can_enforce_approvals IN (0, 1)),
    allowed_workspace_roots_json TEXT NOT NULL,
    worker_incarnation_id TEXT NOT NULL,
    drivers_json TEXT NOT NULL,
    harnesses_json TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('uds', 'worker_pull')),
    status TEXT NOT NULL CHECK (status IN ('online', 'asleep', 'offline')),
    last_seen_at TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    CHECK (isolation_level = 'os_isolated' OR can_enforce_approvals = 0)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_targets_grant_idx ON relay_v2_targets (grant_id)`,

  // 3. Durable Sessions
  `CREATE TABLE IF NOT EXISTS relay_v2_sessions (
    session_id TEXT PRIMARY KEY,
    owner_principal_id TEXT NOT NULL,
    grant_id TEXT NOT NULL REFERENCES relay_v2_grants(grant_id),
    parent_session_id TEXT REFERENCES relay_v2_sessions(session_id) ON DELETE SET NULL,
    forked_from_session_id TEXT REFERENCES relay_v2_sessions(session_id) ON DELETE SET NULL,
    source_quiescence TEXT NOT NULL DEFAULT 'verified' CHECK (source_quiescence IN ('verified', 'unverified_timeout')),
    title TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    lease_owner_target_id TEXT NOT NULL REFERENCES relay_v2_targets(target_id),
    lease_epoch INTEGER NOT NULL DEFAULT 1,
    lease_expires_at TEXT NOT NULL,
    lane TEXT NOT NULL DEFAULT 'default',
    status TEXT NOT NULL CHECK (status IN (
      'starting', 'running', 'idle', 'handing_off', 'reconciling', 'stopping', 'completed', 'failed', 'cancelled'
    )),
    stop_requested_at TEXT,
    stop_deadline_at TEXT,
    approval_policy TEXT NOT NULL DEFAULT 'harness_default' CHECK (approval_policy IN (
      'harness_default', 'ask_high_risk', 'ask_all', 'read_only'
    )),
    require_enforced_approvals INTEGER NOT NULL DEFAULT 0 CHECK (require_enforced_approvals IN (0, 1)),
    auto_deny_tainted_high_risk INTEGER NOT NULL DEFAULT 0 CHECK (auto_deny_tainted_high_risk IN (0, 1)),
    native_session_id TEXT,
    workspace_handle TEXT NOT NULL,
    workspace_meta_json TEXT NOT NULL DEFAULT '{}',
    latest_plan_json TEXT,
    rolling_snapshot_json TEXT NOT NULL DEFAULT '{}',
    last_seq INTEGER NOT NULL DEFAULT 0,
    min_retained_seq INTEGER NOT NULL DEFAULT 1,
    taint_flags_json TEXT NOT NULL DEFAULT '[]',
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    stop_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (owner_principal_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_owner_status_idx ON relay_v2_sessions (owner_principal_id, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_grant_status_idx ON relay_v2_sessions (grant_id, status)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_target_status_idx ON relay_v2_sessions (lease_owner_target_id, status)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_parent_idx ON relay_v2_sessions (parent_session_id)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_forked_idx ON relay_v2_sessions (forked_from_session_id)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_lease_sweep_idx ON relay_v2_sessions (status, lease_expires_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_sessions_expires_idx ON relay_v2_sessions (expires_at)`,

  // 4. Append-Only Monotonic Session Event WAL + Durable Dedupe Ledger
  `CREATE TABLE IF NOT EXISTS relay_v2_session_events (
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    lease_epoch INTEGER NOT NULL,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'session.state', 'message.delta', 'message.complete', 'tool.start', 'tool.update',
      'tool.result', 'plan.update', 'approval.requested', 'approval.resolved',
      'checkpoint.created', 'handoff.started', 'handoff.completed', 'handoff.failed',
      'notice', 'error'
    )),
    turn_id TEXT,
    item_id TEXT,
    redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
    payload_json TEXT,
    bytes INTEGER NOT NULL,
    CHECK (redacted = 0 OR (payload_json IS NULL AND bytes = 0)),
    PRIMARY KEY (session_id, seq),
    UNIQUE (session_id, event_id)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_events_kind_idx ON relay_v2_session_events (session_id, kind, seq)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_events_item_idx ON relay_v2_session_events (session_id, item_id, seq)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_event_dedupe (
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload_sha256 TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (session_id, event_id)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_event_dedupe_exp_idx ON relay_v2_event_dedupe (expires_at)`,

  // 5. Durable Idempotent Command Queue
  `CREATE TABLE IF NOT EXISTS relay_v2_commands (
    command_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    grant_id TEXT NOT NULL REFERENCES relay_v2_grants(grant_id),
    target_id TEXT NOT NULL REFERENCES relay_v2_targets(target_id),
    kind TEXT NOT NULL CHECK (kind IN (
      'start', 'resume', 'steer', 'approve', 'stop', 'reconcile',
      'handoff_export', 'handoff_stage', 'handoff_activate', 'handoff_abort'
    )),
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    expected_epoch INTEGER,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'leased', 'applied', 'rejected', 'cancelled', 'expired', 'outcome_unknown'
    )),
    attempt_token TEXT,
    attempt_expires_at TEXT,
    native_receipt_json TEXT,
    result_json TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (session_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_commands_target_status_idx ON relay_v2_commands (target_id, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_commands_session_status_idx ON relay_v2_commands (session_id, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_commands_attempt_sweep_idx ON relay_v2_commands (status, attempt_expires_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_commands_grant_idx ON relay_v2_commands (grant_id)`,

  // 6. Two-Phase Handoffs
  `CREATE TABLE IF NOT EXISTS relay_v2_handoffs (
    handoff_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    from_target_id TEXT NOT NULL REFERENCES relay_v2_targets(target_id),
    to_target_id TEXT NOT NULL REFERENCES relay_v2_targets(target_id),
    from_epoch INTEGER NOT NULL,
    to_epoch INTEGER NOT NULL,
    to_harness_id TEXT NOT NULL,
    to_driver_id TEXT NOT NULL,
    strategy TEXT NOT NULL CHECK (strategy IN ('auto', 'git_ref', 'patch_bundle', 'transcript_only')),
    resolved_transport TEXT CHECK (resolved_transport IN ('git_ref', 'patch_bundle', 'transcript_only')),
    phase TEXT NOT NULL CHECK (phase IN (
      'exporting', 'staging', 'activating', 'completed', 'rolled_back', 'failed_uncertain'
    )),
    source_quiesced_at TEXT,
    source_quiesce_receipt_json TEXT,
    activation_receipt_id TEXT UNIQUE,
    activation_receipt_json TEXT,
    bundle_artifact_ref TEXT,
    transcript_artifact_ref TEXT,
    manifest_sha256 TEXT,
    remote_ref_name TEXT,
    export_deadline_at TEXT NOT NULL,
    stage_deadline_at TEXT,
    activate_deadline_at TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (session_id, idempotency_key)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS relay_v2_handoffs_one_active_idx ON relay_v2_handoffs (session_id) WHERE phase IN ('exporting', 'staging', 'activating')`,
  `CREATE INDEX IF NOT EXISTS relay_v2_handoffs_dst_epoch_idx ON relay_v2_handoffs (to_target_id, to_epoch, phase)`,

  // 7. Immutable Call-Bound Approvals
  `CREATE TABLE IF NOT EXISTS relay_v2_approvals (
    approval_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    lease_epoch INTEGER NOT NULL,
    worker_incarnation_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    native_request_id TEXT NOT NULL,
    action_kind TEXT NOT NULL CHECK (action_kind IN ('command', 'file_change', 'mcp_tool', 'permission', 'elicitation_form', 'elicitation_url')),
    canonical_action_json TEXT NOT NULL,
    canonical_action_sha256 TEXT NOT NULL,
    risk_tier TEXT NOT NULL CHECK (risk_tier IN ('low', 'medium', 'high')),
    display_title TEXT NOT NULL,
    display_summary TEXT NOT NULL,
    form_schema_json TEXT,
    url_target TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
    decided_by_principal_id TEXT,
    decided_by_grant_id TEXT REFERENCES relay_v2_grants(grant_id),
    decision_note TEXT,
    form_values_json TEXT,
    delivery_command_id TEXT,
    delivery_status TEXT NOT NULL DEFAULT 'none' CHECK (delivery_status IN ('none', 'queued', 'delivered', 'invalidated')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    resolved_at TEXT,
    UNIQUE (session_id, lease_epoch, worker_incarnation_id, native_request_id)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_approvals_session_status_idx ON relay_v2_approvals (session_id, status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_approvals_expiry_sweep_idx ON relay_v2_approvals (status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_approvals_decider_idx ON relay_v2_approvals (decided_by_grant_id)`,

  // 8. Verified Immutable Artifacts
  `CREATE TABLE IF NOT EXISTS relay_v2_artifacts (
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    artifact_ref TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('tool_output', 'diff', 'handoff_manifest', 'transcript_snapshot')),
    total_parts INTEGER NOT NULL,
    whole_sha256 TEXT NOT NULL,
    total_bytes INTEGER NOT NULL,
    verified_at TEXT NOT NULL,
    PRIMARY KEY (session_id, artifact_ref)
  )`,
  `CREATE TABLE IF NOT EXISTS relay_v2_artifact_parts (
    session_id TEXT NOT NULL,
    artifact_ref TEXT NOT NULL,
    part INTEGER NOT NULL,
    part_sha256 TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (session_id, artifact_ref, part),
    FOREIGN KEY (session_id, artifact_ref) REFERENCES relay_v2_artifacts(session_id, artifact_ref) ON DELETE CASCADE
  )`,

  // 9. Standard Webhooks v1.0.0, Delivery Queue/DLQ, Nonces & v2 Canary
  `CREATE TABLE IF NOT EXISTS relay_v2_webhooks (
    webhook_id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES relay_v2_grants(grant_id),
    url TEXT NOT NULL,
    secret_plain TEXT NOT NULL,
    event_kinds_json TEXT NOT NULL,
    session_filter TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'paused_circuit_open', 'disabled')),
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhooks_grant_idx ON relay_v2_webhooks (grant_id)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES relay_v2_webhooks(webhook_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'dlq')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_status_code INTEGER,
    last_error TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_due_idx ON relay_v2_webhook_deliveries (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_deliv_wh_idx ON relay_v2_webhook_deliveries (webhook_id)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_deliv_sess_idx ON relay_v2_webhook_deliveries (session_id, event_seq)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_nonces (
    nonce_hash TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_nonces_expires_idx ON relay_v2_nonces (expires_at)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_canary_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release_sha TEXT NOT NULL,
    driver_digests_json TEXT NOT NULL,
    trust_mode TEXT NOT NULL,
    config_hash TEXT NOT NULL,
    passed INTEGER NOT NULL,
    owner_brain_reads INTEGER NOT NULL,
    cross_profile_leaks INTEGER NOT NULL,
    sentinel_bytes_leaked INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    receipt_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_canary_lookup_idx ON relay_v2_canary_runs (release_sha, config_hash, id)`,
];

const RELAY_V2_GRANTS_V2_TABLE_DDL = `CREATE TABLE IF NOT EXISTS relay_v2_grants (
    grant_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    label TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('controller', 'observer', 'worker', 'admin', 'peer')),
    token_sha256 TEXT UNIQUE,
    ed25519_pubkey_b64url TEXT,
    x25519_pubkey_b64url TEXT,
    require_route TEXT NOT NULL DEFAULT 'any' CHECK (require_route IN ('any', 'loopback', 'tailnet')),
    allowed_tailnet_node_id TEXT,
    allowed_tailnet_tag TEXT,
    bound_target_id TEXT,
    bound_session_id TEXT,
    max_isolation_level TEXT CHECK (max_isolation_level IN ('os_isolated', 'same_uid_advisory')),
    worker_trust_tier TEXT CHECK (worker_trust_tier IN ('owner_only', 'standard', 'sandboxed')),
    worker_allowed_drivers_json TEXT,
    worker_allowed_roots_json TEXT,
    scopes_json TEXT NOT NULL,
    allowed_targets_json TEXT NOT NULL DEFAULT '["*"]',
    allowed_harnesses_json TEXT NOT NULL DEFAULT '["*"]',
    max_concurrent_sessions INTEGER NOT NULL DEFAULT 8,
    max_lanes INTEGER NOT NULL DEFAULT 4,
    taint_flags_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT,
    CHECK ((token_sha256 IS NOT NULL) OR (ed25519_pubkey_b64url IS NOT NULL)),
    CHECK (role != 'worker' OR (bound_target_id IS NOT NULL AND max_isolation_level IS NOT NULL AND worker_trust_tier IS NOT NULL)),
    CHECK (bound_session_id IS NULL OR role = 'observer'),
    CHECK (role != 'peer' OR (bound_target_id IS NULL AND bound_session_id IS NULL)),
    CHECK (x25519_pubkey_b64url IS NULL OR role = 'peer'),
    CHECK ((instr(taint_flags_json, '"agent_in_session"') = 0) OR (role = 'observer' AND bound_session_id IS NOT NULL)),
    CHECK (allowed_tailnet_node_id IS NULL OR require_route = 'tailnet'),
    CHECK (allowed_tailnet_tag IS NULL OR require_route = 'tailnet')
  )`;

const RELAY_V2_GRANTS_INDEXES: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS relay_v2_grants_bound_session_idx ON relay_v2_grants (bound_session_id) WHERE bound_session_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS relay_v2_grants_active_pubkey_uq ON relay_v2_grants (ed25519_pubkey_b64url) WHERE ed25519_pubkey_b64url IS NOT NULL AND revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS relay_v2_grants_pubkey_idx ON relay_v2_grants (ed25519_pubkey_b64url) WHERE ed25519_pubkey_b64url IS NOT NULL`,
];

const RELAY_V2_WEBHOOK_DELIVERIES_V2_TABLE_DDL = `CREATE TABLE IF NOT EXISTS relay_v2_webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES relay_v2_webhooks(webhook_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES relay_v2_sessions(session_id) ON DELETE CASCADE,
    mailbox_message_id TEXT REFERENCES relay_v2_mailbox_messages(message_id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'dlq')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_status_code INTEGER,
    last_error TEXT,
    created_at TEXT NOT NULL,
    CHECK ((session_id IS NOT NULL AND mailbox_message_id IS NULL) OR (session_id IS NULL AND mailbox_message_id IS NOT NULL))
  )`;

const RELAY_V2_WEBHOOK_DELIVERIES_INDEXES: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_due_idx ON relay_v2_webhook_deliveries (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_deliv_wh_idx ON relay_v2_webhook_deliveries (webhook_id)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_deliv_sess_idx ON relay_v2_webhook_deliveries (session_id, event_seq)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_webhook_deliv_mbox_idx ON relay_v2_webhook_deliveries (mailbox_message_id, event_seq) WHERE mailbox_message_id IS NOT NULL`,
];

export const RELAY_V2_MAILBOX_V2_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS relay_v2_mailbox_routes (
    route_id TEXT PRIMARY KEY,
    from_principal_id TEXT NOT NULL,
    to_principal_id TEXT NOT NULL,
    require_e2ee INTEGER NOT NULL DEFAULT 0 CHECK (require_e2ee IN (0, 1)),
    allowed_thread_prefix TEXT,
    retention_seconds INTEGER CHECK (retention_seconds IS NULL OR retention_seconds >= 60),
    created_at TEXT NOT NULL,
    revoked_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS relay_v2_mailbox_routes_active_pair_uq ON relay_v2_mailbox_routes (from_principal_id, to_principal_id) WHERE revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_routes_to_idx ON relay_v2_mailbox_routes (to_principal_id, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_routes_from_idx ON relay_v2_mailbox_routes (from_principal_id, revoked_at)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_mailbox_threads (
    thread_id TEXT PRIMARY KEY,
    participant_a TEXT NOT NULL,
    participant_b TEXT NOT NULL,
    created_by_principal_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (participant_a <= participant_b)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_threads_participants_idx ON relay_v2_mailbox_threads (participant_a, participant_b, updated_at)`,

  `CREATE TABLE IF NOT EXISTS relay_v2_mailbox_sequences (
    principal_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS relay_v2_mailbox_messages (
    message_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    thread_id TEXT NOT NULL REFERENCES relay_v2_mailbox_threads(thread_id) ON DELETE CASCADE,
    in_reply_to TEXT REFERENCES relay_v2_mailbox_messages(message_id) ON DELETE SET NULL,
    from_principal_id TEXT NOT NULL,
    to_principal_id TEXT NOT NULL,
    from_grant_id TEXT NOT NULL REFERENCES relay_v2_grants(grant_id),
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    content_mode TEXT NOT NULL CHECK (content_mode IN ('plaintext', 'e2ee_v1')),
    body_json TEXT,
    metadata_json TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'leased', 'acked', 'expired', 'purged')),
    lease_id TEXT,
    lease_expires_at TEXT,
    leased_by_grant_id TEXT REFERENCES relay_v2_grants(grant_id),
    delivery_count INTEGER NOT NULL DEFAULT 0,
    last_leased_at TEXT,
    acked_at TEXT,
    acked_by_grant_id TEXT REFERENCES relay_v2_grants(grant_id),
    acked_lease_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    purged_at TEXT,
    UNIQUE (from_principal_id, idempotency_key),
    UNIQUE (to_principal_id, seq),
    CHECK (status != 'purged' OR (body_json IS NULL AND metadata_json IS NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_inbox_poll_idx ON relay_v2_mailbox_messages (to_principal_id, status, seq)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_lease_exp_idx ON relay_v2_mailbox_messages (to_principal_id, status, lease_expires_at)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_thread_idx ON relay_v2_mailbox_messages (thread_id, created_at, message_id)`,
  `CREATE INDEX IF NOT EXISTS relay_v2_mailbox_expires_idx ON relay_v2_mailbox_messages (status, expires_at)`,
];

export const RELAY_V2_SCHEMA_STATEMENTS: readonly string[] = [
  RELAY_V2_GRANTS_V2_TABLE_DDL,
  ...RELAY_V2_GRANTS_INDEXES,
  ...RELAY_V2_SCHEMA_V1_STATEMENTS.slice(4, -8),
  ...RELAY_V2_MAILBOX_V2_STATEMENTS,
  RELAY_V2_WEBHOOK_DELIVERIES_V2_TABLE_DDL,
  ...RELAY_V2_WEBHOOK_DELIVERIES_INDEXES,
  ...RELAY_V2_SCHEMA_V1_STATEMENTS.slice(-4),
];

function statBigIntOrNull(path: string) {
  try {
    return statSync(path, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Refuse if dbPath is a symlink, canonicalizes to Relay v1's relay.sqlite, or
 * shares a (dev, ino) inode with any candidate Relay v1 database file.
 */
export function assertNotRelayV1DbAlias(
  dbPath: string,
  env: Record<string, string | undefined> = process.env,
  extraV1Paths: readonly string[] = [],
): void {
  const abs = resolve(dbPath);
  const directLstat = lstatOrNull(abs);
  if (directLstat?.isSymbolicLink()) {
    throw new RelayV2StoreSecurityError(`Refusing relay v2 database that is a symlink: ${abs}`);
  }

  const targetCanonical = canonicalPathOrParent(abs);
  const targetStat = directLstat ? lstatSync(abs, { bigint: true }) : null;

  const candidates = new Set<string>([
    ...resolveV1CandidateDbPaths(abs, env),
    ...extraV1Paths.map((p) => resolve(p)),
  ]);

  for (const v1Path of candidates) {
    const v1Canonical = canonicalPathOrParent(v1Path);
    if (targetCanonical === v1Canonical) {
      throw new RelayV2StoreSecurityError(
        `Refusing Relay v2 database path that aliases Relay v1 relay.sqlite: ${abs} -> ${v1Canonical}`,
      );
    }
    if (targetStat) {
      const v1Stat = statBigIntOrNull(v1Path);
      if (v1Stat && targetStat.dev === v1Stat.dev && targetStat.ino === v1Stat.ino) {
        throw new RelayV2StoreSecurityError(
          `Refusing Relay v2 database path sharing inode (${targetStat.dev}:${targetStat.ino}) with Relay v1 database ${v1Path}`,
        );
      }
    }
  }
}

function withStmt<T>(db: Database, sql: string, fn: (stmt: ReturnType<Database['prepare']>) => T): T {
  const stmt = db.prepare(sql);
  try {
    return fn(stmt);
  } finally {
    stmt.finalize();
  }
}

function applyPragmas(db: Database, expectWal: boolean): void {
  db.run('PRAGMA busy_timeout = 5000');
  const mode = withStmt(db, 'PRAGMA journal_mode = WAL', (s) => s.get()) as { journal_mode?: string } | null;
  if (expectWal && mode?.journal_mode?.toLowerCase() !== 'wal') {
    throw new RelayV2StoreSecurityError(
      `Relay v2 database did not enter WAL mode (journal_mode=${String(mode?.journal_mode)})`,
    );
  }
  db.run('PRAGMA foreign_keys = ON');
  db.run('PRAGMA synchronous = FULL');
}

function assertEmptyOrRelayV2Db(db: Database): void {
  const placeholders = V1_MARKER_TABLES.map(() => '?').join(', ');
  const v1Rows = withStmt(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
    (s) => s.all(...V1_MARKER_TABLES),
  ) as Array<{ name: string }>;
  if (v1Rows.length > 0) {
    throw new RelayV2StoreSecurityError(
      `Refusing to open Relay v1 database as Relay v2 store (found v1 tables: ${v1Rows.map((r) => r.name).join(', ')})`,
    );
  }

  // Use GLOB 'sqlite_*' (literal underscore, unlike LIKE wildcard '_') and inspect
  // ALL user schema objects (tables, views, triggers, indexes) so user views or
  // tables like sqliteData are never mistaken for an empty database.
  const userObjects = withStmt(
    db,
    "SELECT type, name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'",
    (s) => s.all(),
  ) as Array<{ type: string; name: string }>;
  if (userObjects.length === 0) return;

  const hasV2Meta = userObjects.some((o) => o.type === 'table' && o.name === 'relay_v2_meta');
  const foreignObjects = userObjects.map((o) => o.name).filter((name) => !name.startsWith('relay_v2_'));
  if (!hasV2Meta || foreignObjects.length > 0) {
    const sample =
      foreignObjects.length > 0
        ? foreignObjects.slice(0, 6).join(', ')
        : userObjects.slice(0, 6).map((o) => `${o.type}:${o.name}`).join(', ');
    throw new RelayV2StoreSecurityError(
      `Refusing to initialize Relay v2 store on populated non-v2 SQLite database (objects: ${sample})`,
    );
  }
}

const INIT_LOCK_WAIT_MS = 5_000;
const activeInitLocks = new Set<string>();

/**
 * OS-kernel-enforced exclusive initialization lock (<dbPath>.init.lock, mode 0600)
 * backed by SQLite POSIX fcntl locking (BEGIN IMMEDIATE + busy_timeout) and shared
 * by Relay v2 store opening and Relay v1 CLI opening. Concurrent first-open calls
 * on a custom --db-path serialize strictly, and crashed/SIGKILLed holders release
 * their lock instantaneously via the kernel with zero stale-lock or reaper races.
 */
export function withRelayDbInitLock<T>(dbPath: string, fn: () => T): T {
  if (!dbPath || dbPath === ':memory:') return fn();
  const lockPath = `${canonicalPathOrParent(resolve(dbPath))}.init.lock`;
  if (activeInitLocks.has(lockPath)) return fn();

  try {
    createPrivateFile(lockPath);
    assertPrivateFile(lockPath, 'relay init lock');
  } catch (err: unknown) {
    if (err instanceof RelayV2StoreSecurityError) throw err;
    throw new RelayV2StoreSecurityError(
      `Unable to prepare Relay DB initialization lock (${lockPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let lockDb: Database;
  try {
    lockDb = new Database(lockPath, { create: true, readwrite: true });
  } catch (err: unknown) {
    throw new RelayV2StoreSecurityError(
      `Unable to open Relay DB initialization lock (${lockPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let locked = false;
  try {
    lockDb.run(`PRAGMA busy_timeout = ${INIT_LOCK_WAIT_MS}`);
    lockDb.run('BEGIN IMMEDIATE');
    locked = true;
    activeInitLocks.add(lockPath);
    return fn();
  } catch (err: unknown) {
    if (!locked) {
      throw new RelayV2StoreSecurityError(
        `Unable to acquire Relay DB initialization lock (${lockPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    throw err;
  } finally {
    activeInitLocks.delete(lockPath);
    if (locked) {
      try {
        lockDb.run('ROLLBACK');
      } catch { // silent-read-ok: best-effort lock release
      }
    }
    try {
      lockDb.close();
    } catch { // silent-read-ok: best-effort lock close
    }
  }
}

function migrateRelayV2V1ToV2(db: Database): void {
  // 1. Rebuild relay_v2_grants to add 'peer' role + optional x25519_pubkey_b64url.
  db.run(RELAY_V2_GRANTS_V2_TABLE_DDL.replace('CREATE TABLE IF NOT EXISTS relay_v2_grants', 'CREATE TABLE relay_v2_grants_v2_mig'));
  db.run(`INSERT INTO relay_v2_grants_v2_mig (
    grant_id, principal_id, label, role, token_sha256, ed25519_pubkey_b64url, x25519_pubkey_b64url,
    require_route, allowed_tailnet_node_id, allowed_tailnet_tag,
    bound_target_id, bound_session_id, max_isolation_level, worker_trust_tier,
    worker_allowed_drivers_json, worker_allowed_roots_json,
    scopes_json, allowed_targets_json, allowed_harnesses_json,
    max_concurrent_sessions, max_lanes, taint_flags_json,
    created_at, expires_at, revoked_at, last_used_at
  ) SELECT
    grant_id, principal_id, label, role, token_sha256, ed25519_pubkey_b64url, NULL,
    require_route, allowed_tailnet_node_id, allowed_tailnet_tag,
    bound_target_id, bound_session_id, max_isolation_level, worker_trust_tier,
    worker_allowed_drivers_json, worker_allowed_roots_json,
    scopes_json, allowed_targets_json, allowed_harnesses_json,
    max_concurrent_sessions, max_lanes, taint_flags_json,
    created_at, expires_at, revoked_at, last_used_at
  FROM relay_v2_grants`);
  db.run('DROP TABLE relay_v2_grants');
  db.run('ALTER TABLE relay_v2_grants_v2_mig RENAME TO relay_v2_grants');
  for (const idx of RELAY_V2_GRANTS_INDEXES) db.run(idx);

  // 2. Add additive peer mailbox tables + indexes.
  for (const stmt of RELAY_V2_MAILBOX_V2_STATEMENTS) db.run(stmt);

  // 3. Rebuild relay_v2_webhook_deliveries to make session_id nullable and add mailbox_message_id XOR constraint.
  db.run(
    RELAY_V2_WEBHOOK_DELIVERIES_V2_TABLE_DDL.replace(
      'CREATE TABLE IF NOT EXISTS relay_v2_webhook_deliveries',
      'CREATE TABLE relay_v2_webhook_deliveries_v2_mig',
    ),
  );
  db.run(`INSERT INTO relay_v2_webhook_deliveries_v2_mig (
    delivery_id, webhook_id, session_id, mailbox_message_id, event_seq, payload_json,
    status, attempts, next_attempt_at, last_status_code, last_error, created_at
  ) SELECT
    delivery_id, webhook_id, session_id, NULL, event_seq, payload_json,
    status, attempts, next_attempt_at, last_status_code, last_error, created_at
  FROM relay_v2_webhook_deliveries`);
  db.run('DROP TABLE relay_v2_webhook_deliveries');
  db.run('ALTER TABLE relay_v2_webhook_deliveries_v2_mig RENAME TO relay_v2_webhook_deliveries');
  for (const idx of RELAY_V2_WEBHOOK_DELIVERIES_INDEXES) db.run(idx);
}

const ORDERED_MIGRATIONS: ReadonlyArray<{ version: number; run: (db: Database) => void }> = [
  {
    version: 1,
    run: (db: Database) => {
      for (const stmt of RELAY_V2_SCHEMA_V1_STATEMENTS) {
        db.run(stmt);
      }
    },
  },
  {
    version: 2,
    run: migrateRelayV2V1ToV2,
  },
];

/**
 * Single BEGIN IMMEDIATE schema & ordered migration protocol:
 *  1. Reject any existing Relay v1 tables before touching a byte.
 *  2. Ensure relay_v2_meta exists and seed schema_version='0' via INSERT OR IGNORE.
 *  3. Validate schema_version is a non-negative integer <= CURRENT_VERSION.
 *  4. Run ordered migrations strictly up to CURRENT_VERSION.
 *  5. Verify PRAGMA foreign_key_check is empty.
 *  6. CAS UPDATE schema_version WHERE CAST(value AS INTEGER) < CURRENT_VERSION.
 *  7. Re-read and assert exact target schema_version.
 */
const EXPECTED_V2_SCHEMA_OBJECTS: ReadonlyArray<string> = (() => {
  const out: string[] = [];
  for (const stmt of RELAY_V2_SCHEMA_STATEMENTS) {
    const m = /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(stmt.trim());
    if (m) out.push(`${m[1]!.toLowerCase()}:${m[2]!}`);
  }
  return out;
})();

function isRelayV2SchemaCurrentReadOnly(db: Database): boolean {
  assertEmptyOrRelayV2Db(db);
  const existingRows = withStmt(
    db,
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')",
    (s) => s.all(),
  ) as Array<{ type?: string; name?: string }>;
  const existing = new Set(existingRows.map((r) => `${String(r.type ?? '').toLowerCase()}:${String(r.name ?? '')}`));
  if (!existing.has('table:relay_v2_meta')) return false;
  const row = withStmt(db, 'SELECT value FROM relay_v2_meta WHERE key = ?', (s) =>
    s.get('schema_version'),
  ) as { value?: string } | null;
  if (row?.value !== String(RELAY_V2_SQLITE_SCHEMA_VERSION)) return false;
  return EXPECTED_V2_SCHEMA_OBJECTS.every((obj) => existing.has(obj));
}

export function applyRelayV2Schema(db: Database): void {
  if (isRelayV2SchemaCurrentReadOnly(db)) {
    return;
  }
  // Disable FK enforcement only outside the transaction for safe SQLite 12-step
  // table rebuilds (PRAGMA foreign_keys is a no-op inside transactions); restored
  // unconditionally in finally and verified with PRAGMA foreign_key_check before COMMIT.
  db.run('PRAGMA foreign_keys = OFF');
  try {
    db.run('BEGIN IMMEDIATE');
    try {
      assertEmptyOrRelayV2Db(db);
      db.run('CREATE TABLE IF NOT EXISTS relay_v2_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      withStmt(db, 'INSERT OR IGNORE INTO relay_v2_meta (key, value) VALUES (?, ?)', (s) => s.run('schema_version', '0'));

      const row = withStmt(db, 'SELECT value FROM relay_v2_meta WHERE key = ?', (s) =>
        s.get('schema_version'),
      ) as { value?: string } | null;
      if (!row || typeof row.value !== 'string' || !/^\d+$/.test(row.value)) {
        throw new RelayV2StoreSecurityError(
          `Relay v2 database has malformed schema_version: ${JSON.stringify(row?.value ?? null)}`,
        );
      }

      const currentVersion = Number.parseInt(row.value, 10);
      if (!Number.isSafeInteger(currentVersion) || currentVersion > RELAY_V2_SQLITE_SCHEMA_VERSION) {
        throw new RelayV2StoreSecurityError(
          `Relay v2 database schema version ${currentVersion} is newer than this gbrain supports (${RELAY_V2_SQLITE_SCHEMA_VERSION})`,
        );
      }

      if (currentVersion === RELAY_V2_SQLITE_SCHEMA_VERSION) {
        for (const stmt of RELAY_V2_SCHEMA_STATEMENTS) {
          db.run(stmt);
        }
      } else {
        for (const step of ORDERED_MIGRATIONS) {
          if (step.version > currentVersion && step.version <= RELAY_V2_SQLITE_SCHEMA_VERSION) {
            step.run(db);
          }
        }
      }

      const fkViolations = withStmt(db, 'PRAGMA foreign_key_check', (s) => s.all()) as unknown[];
      if (fkViolations.length > 0) {
        throw new RelayV2StoreSecurityError(
          `Relay v2 schema migration failed foreign_key_check (${fkViolations.length} violation(s))`,
        );
      }

      withStmt(
        db,
        "UPDATE relay_v2_meta SET value = ? WHERE key = 'schema_version' AND CAST(value AS INTEGER) < ?",
        (s) => s.run(String(RELAY_V2_SQLITE_SCHEMA_VERSION), RELAY_V2_SQLITE_SCHEMA_VERSION),
      );

      const verified = withStmt(db, 'SELECT value FROM relay_v2_meta WHERE key = ?', (s) =>
        s.get('schema_version'),
      ) as { value?: string } | null;
      if (verified?.value !== String(RELAY_V2_SQLITE_SCHEMA_VERSION)) {
        throw new RelayV2StoreSecurityError(
          `Relay v2 schema migration verification failed (expected ${RELAY_V2_SQLITE_SCHEMA_VERSION}, got ${String(verified?.value)})`,
        );
      }

      db.run('COMMIT');
    } catch (err) {
      try {
        db.run('ROLLBACK');
      } catch { // silent-read-ok: best-effort ROLLBACK cleanup before rethrowing original schema error
      }
      throw err;
    }
  } finally {
    db.run('PRAGMA foreign_keys = ON');
  }
}

export interface OpenRelayV2DbOpts {
  dbPath: string;
  env?: Record<string, string | undefined>;
  extraV1Paths?: readonly string[];
}

export function openHardenedRelayV2Db(opts: OpenRelayV2DbOpts): { db: Database; location: string } {
  const { dbPath, env = process.env, extraV1Paths = [] } = opts;
  if (dbPath === ':memory:') {
    const db = new Database(':memory:', { strict: true });
    try {
      applyPragmas(db, false);
      applyRelayV2Schema(db);
    } catch (err) {
      db.close();
      throw err;
    }
    return { db, location: ':memory:' };
  }

  const location = resolve(dbPath);
  assertNotRelayV1DbAlias(location, env, extraV1Paths);
  ensurePrivateDir(dirname(location), 'relay v2 directory');
  assertNotRelayV1DbAlias(location, env, extraV1Paths);

  const inspectExistingReadOnly = (): void => {
    const existingStat = lstatOrNull(location);
    if (!existingStat) return;
    assertPrivateFile(location, 'relay v2 database');
    assertPrivateSidecars(location);
    if (existingStat.size === 0) return;
    let roDb: Database | null = null;
    try {
      roDb = new Database(location, { readonly: true, strict: true });
      roDb.run('PRAGMA busy_timeout = 5000');
      assertEmptyOrRelayV2Db(roDb);
    } catch (err) {
      if (err instanceof RelayV2StoreSecurityError) throw err;
      throw new RelayV2StoreSecurityError(
        `Refusing to open non-Relay-v2 file at ${location}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      roDb?.close();
    }
  };

  // Refuse populated unrelated or v1 databases read-only before creating any lockfile or WAL.
  inspectExistingReadOnly();

  return withRelayDbInitLock(location, () => {
    assertNotRelayV1DbAlias(location, env, extraV1Paths);
    inspectExistingReadOnly();
    createPrivateFile(location);
    assertPrivateFile(location, 'relay v2 database');
    assertPrivateSidecars(location);

    const db = new Database(location, { readwrite: true, create: false, strict: true });
    try {
      // Re-verify empty or positive Relay v2 identity before PRAGMA journal_mode=WAL can touch the file.
      assertEmptyOrRelayV2Db(db);
      applyPragmas(db, true);
      applyRelayV2Schema(db);
      assertPrivateSidecars(location);
    } catch (err) {
      db.close();
      throw err;
    }
    return { db, location };
  });
}
