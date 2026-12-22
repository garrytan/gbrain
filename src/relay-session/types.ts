/**
 * Core type definitions and wire constants for GBrain Agent Relay v2
 * (physically isolated under src/relay-session/ — zero coupling with Relay v1
 * or BrainEngine).
 */

export const RELAY_V2_SQLITE_SCHEMA_VERSION = 2 as const;
export const RELAY_V2_TOKEN_PREFIX = 'gbrain_rs_' as const;
export const RELAY_V1_TOKEN_PREFIX = 'gbrain_rl_' as const;
export const RELAY_V2_ED25519_SCHEME = 'gbrain-relay-ed25519-v1' as const;
export const RELAY_V2_DEFAULT_HOST = '127.0.0.1' as const;
export const RELAY_V2_DEFAULT_PORT = 8720 as const;

export const RELAY_V2_NONCE_MAX_SKEW_SEC = 300 as const;
export const RELAY_V2_NONCE_MIN_RETENTION_SEC = 605 as const;
export const RELAY_V2_NONCE_FUTURE_PAD_SEC = 305 as const;

export const RELAY_V2_DEFAULT_MAX_RETAINED_EVENTS = 4096 as const;
export const RELAY_V2_DEFAULT_MAX_RETAINED_BYTES = 16 * 1024 * 1024;
export const RELAY_V2_DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
export const RELAY_V2_DEFAULT_CANARY_TTL_HOURS = 24 as const;
export const RELAY_V2_DEFAULT_GRANT_TTL_DAYS = 30 as const;
export const RELAY_V2_MAILBOX_DEFAULT_RETENTION_SECONDS = 7 * 86_400;
export const RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS = 30 * 86_400;

export type RelayV2Role = 'controller' | 'observer' | 'worker' | 'admin' | 'peer';
export type RelayV2MailboxScope =
  | 'mailbox:send'
  | 'mailbox:reply'
  | 'mailbox:poll'
  | 'mailbox:ack'
  | 'mailbox:status';
export const RELAY_V2_MAILBOX_SCOPES: readonly RelayV2MailboxScope[] = [
  'mailbox:send',
  'mailbox:reply',
  'mailbox:poll',
  'mailbox:ack',
  'mailbox:status',
] as const;
export type RelayV2MailboxContentMode = 'plaintext' | 'e2ee_v1';
export type RelayV2MailboxMessageStatus = 'queued' | 'leased' | 'acked' | 'expired' | 'purged';
export type RelayV2RequireRoute = 'any' | 'loopback' | 'tailnet';
export type RelayV2ListenerRouteClass = 'loopback' | 'tailnet' | 'proxied';
export type RelayV2IsolationLevel = 'os_isolated' | 'same_uid_advisory';
export type RelayV2WorkerTrustTier = 'owner_only' | 'standard' | 'sandboxed';
export type RelayV2TargetKind = 'local_host' | 'remote_sandbox' | 'herdr' | 'openclaw' | 'orchestrator';
export type RelayV2TargetTransport = 'uds' | 'worker_pull';
export type RelayV2TargetStatus = 'online' | 'asleep' | 'offline';
export type RelayV2SourceQuiescence = 'verified' | 'unverified_timeout';
export type RelayV2ApprovalPolicy = 'harness_default' | 'ask_high_risk' | 'ask_all' | 'read_only';
export type RelayV2RiskTier = 'low' | 'medium' | 'high';

export type RelayV2SessionStatus =
  | 'starting'
  | 'running'
  | 'idle'
  | 'handing_off'
  | 'reconciling'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const RELAY_V2_TERMINAL_SESSION_STATUSES: readonly RelayV2SessionStatus[] = [
  'completed',
  'failed',
  'cancelled',
] as const;

export const RELAY_V2_ACP_HARNESSES = [
  'claude-code',
  'codex',
  'gemini-cli',
  'antigravity',
  'opencode',
  'hermes',
  'openclaw',
] as const;

export type RelayV2ApprovalDecision = 'approve' | 'deny' | 'allow_once' | 'allow_session' | 'cancel';

export type RelayV2EventKind =
  | 'session.state'
  | 'message.delta'
  | 'message.complete'
  | 'tool.start'
  | 'tool.update'
  | 'tool.result'
  | 'plan.update'
  | 'approval.requested'
  | 'approval.resolved'
  | 'checkpoint.created'
  | 'handoff.started'
  | 'handoff.completed'
  | 'handoff.failed'
  | 'notice'
  | 'error';

export type RelayV2CommandKind =
  | 'start'
  | 'resume'
  | 'steer'
  | 'approve'
  | 'stop'
  | 'reconcile'
  | 'handoff_export'
  | 'handoff_stage'
  | 'handoff_activate'
  | 'handoff_abort';

export type RelayV2CommandStatus =
  | 'queued'
  | 'leased'
  | 'applied'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'outcome_unknown';

export type RelayV2HandoffStrategy = 'auto' | 'git_ref' | 'patch_bundle' | 'transcript_only';
export type RelayV2HandoffTransport = 'git_ref' | 'patch_bundle' | 'transcript_only';
export type RelayV2HandoffPhase =
  | 'exporting'
  | 'staging'
  | 'activating'
  | 'completed'
  | 'rolled_back'
  | 'failed_uncertain';

export type RelayV2ApprovalActionKind =
  | 'command'
  | 'file_change'
  | 'mcp_tool'
  | 'permission'
  | 'elicitation_form'
  | 'elicitation_url';

export type RelayV2ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
export type RelayV2ApprovalDeliveryStatus = 'none' | 'queued' | 'delivered' | 'invalidated';
export type RelayV2ArtifactKind = 'tool_output' | 'diff' | 'handoff_manifest' | 'transcript_snapshot';
export type RelayV2WebhookStatus = 'active' | 'paused_circuit_open' | 'disabled';
export type RelayV2WebhookDeliveryStatus = 'pending' | 'delivered' | 'dlq';

export interface RelayV2GrantRecord {
  grant_id: string;
  principal_id: string;
  label: string;
  role: RelayV2Role;
  token_sha256: string | null;
  ed25519_pubkey_b64url: string | null;
  x25519_pubkey_b64url: string | null;
  require_route: RelayV2RequireRoute;
  allowed_tailnet_node_id: string | null;
  allowed_tailnet_tag: string | null;
  bound_target_id: string | null;
  bound_session_id: string | null;
  max_isolation_level: RelayV2IsolationLevel | null;
  worker_trust_tier: RelayV2WorkerTrustTier | null;
  worker_allowed_drivers: string[] | null;
  worker_allowed_roots: string[] | null;
  scopes: string[];
  allowed_targets: string[];
  allowed_harnesses: string[];
  max_concurrent_sessions: number;
  max_lanes: number;
  taint_flags: string[];
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface RelayV2TargetRecord {
  target_id: string;
  grant_id: string;
  label: string;
  kind: RelayV2TargetKind;
  isolation_level: RelayV2IsolationLevel;
  trust_tier: RelayV2WorkerTrustTier;
  can_enforce_approvals: boolean;
  allowed_workspace_roots: string[];
  worker_incarnation_id: string;
  drivers: unknown[];
  harnesses: string[];
  transport: RelayV2TargetTransport;
  status: RelayV2TargetStatus;
  last_seen_at: string;
  meta: Record<string, unknown>;
}

export interface RelayV2InProgressItem {
  item_id: string;
  turn_id: string | null;
  text: string;
  last_seq: number;
  redacted?: boolean;
}

export interface RelayV2RollingSnapshot {
  as_of_seq: number;
  effective_status: RelayV2SessionStatus | null;
  latest_plan: unknown | null;
  in_progress_items: Record<string, RelayV2InProgressItem>;
  last_messages_by_turn: Record<string, { item_id: string | null; text: string; seq: number }>;
  modified_paths: string[];
  last_exit_codes: Array<{ seq: number; item_id: string | null; exit_code: number }>;
  pending_approvals: Record<string, { approval_id: string; display_title?: string; seq: number }>;
}

export interface RelayV2SessionRecord {
  session_id: string;
  owner_principal_id: string;
  grant_id: string;
  parent_session_id: string | null;
  forked_from_session_id: string | null;
  source_quiescence: RelayV2SourceQuiescence;
  title: string;
  harness_id: string;
  driver_id: string;
  lease_owner_target_id: string;
  lease_epoch: number;
  lease_expires_at: string;
  lane: string;
  status: RelayV2SessionStatus;
  stop_requested_at: string | null;
  stop_deadline_at: string | null;
  approval_policy: RelayV2ApprovalPolicy;
  require_enforced_approvals: boolean;
  auto_deny_tainted_high_risk: boolean;
  native_session_id: string | null;
  workspace_handle: string;
  workspace_meta: Record<string, unknown>;
  latest_plan: unknown | null;
  rolling_snapshot: RelayV2RollingSnapshot;
  last_seq: number;
  min_retained_seq: number;
  taint_flags: string[];
  idempotency_key: string;
  request_hash: string;
  stop_reason: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface RelayV2EventRecord {
  session_id: string;
  seq: number;
  event_id: string;
  payload_sha256: string;
  lease_epoch: number;
  ts: string;
  kind: RelayV2EventKind;
  turn_id: string | null;
  item_id: string | null;
  redacted: boolean;
  payload_json: string | null;
  bytes: number;
}

export interface RelayV2CanaryCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface RelayV2CanaryReceipt {
  release_sha: string;
  driver_digests: Record<string, string>;
  trust_mode: RelayV2ListenerRouteClass;
  config_hash: string;
  passed: boolean;
  owner_brain_reads: number;
  cross_profile_leaks: number;
  sentinel_bytes_leaked: number;
  checks: RelayV2CanaryCheck[];
  recorded_at: string;
  expires_at: string;
}

export interface RelayV2CanaryRunRecord {
  id: number;
  release_sha: string;
  driver_digests: Record<string, string>;
  trust_mode: string;
  config_hash: string;
  passed: boolean;
  owner_brain_reads: number;
  cross_profile_leaks: number;
  sentinel_bytes_leaked: number;
  expires_at: string;
  receipt: RelayV2CanaryReceipt;
  recorded_at: string;
}

export interface RelayV2TailnetIdentity {
  node_id: string;
  tags: readonly string[];
}

export interface RelayV2E2eeV1Envelope {
  version: 'e2ee_v1';
  alg: 'x25519-hkdf-sha256-aes256gcm';
  sender_ed25519_pubkey: string;
  recipient_x25519_pubkey: string;
  ephemeral_x25519_pubkey: string;
  ephemeral_sig_ed25519: string;
  nonce: string;
  ciphertext: string;
  aad_sha256: string;
}

export interface RelayV2MailboxRouteRecord {
  route_id: string;
  from_principal_id: string;
  to_principal_id: string;
  require_e2ee: boolean;
  allowed_thread_prefix: string | null;
  retention_seconds: number | null;
  created_at: string;
  revoked_at: string | null;
}

export interface RelayV2MailboxThreadRecord {
  thread_id: string;
  participant_a: string;
  participant_b: string;
  created_by_principal_id: string;
  created_at: string;
  updated_at: string;
}

export interface RelayV2MailboxMessageRecord {
  message_id: string;
  seq: number;
  thread_id: string;
  in_reply_to: string | null;
  from_principal_id: string;
  to_principal_id: string;
  from_grant_id: string;
  idempotency_key: string;
  request_hash: string;
  content_mode: RelayV2MailboxContentMode;
  body: Record<string, unknown> | RelayV2E2eeV1Envelope | null;
  metadata: Record<string, string | number | boolean | null> | null;
  status: RelayV2MailboxMessageStatus;
  lease_id: string | null;
  lease_expires_at: string | null;
  leased_by_grant_id: string | null;
  delivery_count: number;
  last_leased_at: string | null;
  acked_at: string | null;
  acked_by_grant_id: string | null;
  acked_lease_id: string | null;
  created_at: string;
  expires_at: string;
  purged_at: string | null;
}
