/**
 * Southbound SessionDriverAdapter SPI and worker config schema for
 * GBrain Agent Relay v2 (Section 5.1).
 *
 * Strictly engine-free and zero external npm runtime dependencies.
 */
import type {
  RelayV2ApprovalActionKind,
  RelayV2ApprovalPolicy,
  RelayV2ArtifactKind,
  RelayV2EventKind,
} from '../types.ts';

export interface DriverCapabilities {
  driver_id: string;
  harness_id: string;
  harness_version: string;
  protocol_version: string;
  schema_hash?: string;
  supports_proven_mid_turn_steer: boolean;
  supports_queued_prompt: boolean;
  supports_interrupt_turn: boolean;
  supports_approvals: boolean;
  /** true ONLY if OS-isolated supervisor UID + verified enforcement hook/RPC. */
  can_enforce_approvals: boolean;
  supports_elicitation_form: boolean;
  supports_elicitation_url: boolean;
  supports_native_resume: boolean;
  supports_native_reconcile: boolean;
  supports_diff_snapshot: boolean;
}

export interface DriverSessionHandle {
  session_id: string;
  driver_id: string;
  harness_id: string;
  native_session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  workspace_root?: string;
}

export interface DriverStartRequest {
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  harness_id: string;
  prompt: string;
  title?: string;
  workspace_handle: string;
  workspace_root?: string;
  rel_subdir?: string;
  branch?: string;
  approval_policy: RelayV2ApprovalPolicy;
  require_enforced_approvals: boolean;
  mcp_passthrough_profile?: string;
  injected_relay_grant_token?: string;
  idempotency_key: string;
}

export interface DriverResumeRequest {
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  harness_id: string;
  native_session_id: string;
  workspace_handle: string;
  workspace_root?: string;
  prompt?: string;
  approval_policy: RelayV2ApprovalPolicy;
  require_enforced_approvals: boolean;
  idempotency_key: string;
}

export type DriverSteerMode = 'auto' | 'steer_now' | 'queue' | 'interrupt_and_steer';

export interface DriverSteerRequest {
  text: string;
  mode: DriverSteerMode;
  idempotency_key: string;
  expected_turn_id?: string;
}

export interface DriverSteerResult {
  ack_state: 'written_local' | 'accepted_proven' | 'completed';
  outcome: 'steered_mid_turn' | 'accepted_queued' | 'started_new_turn';
  native_turn_id?: string;
}

export interface DriverApprovalRequest {
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  display_title?: string;
  display_summary?: string;
  form_schema?: Record<string, unknown>;
  url_target?: string;
  expires_at?: string;
  turn_id?: string;
  item_id?: string;
}

export interface DriverApprovalResolution {
  approval_id: string;
  native_request_id: string;
  decision: 'approve' | 'deny';
  canonical_action_sha256: string;
  form_values?: Record<string, unknown>;
  note?: string;
}

export interface NormalizedEventInput {
  event_id: string;
  ts?: string;
  kind: RelayV2EventKind;
  turn_id?: string | null;
  item_id?: string | null;
  payload: Record<string, unknown> | null;
  redacted?: boolean;
}

export interface DriverArtifactInput {
  artifact_ref: string;
  kind: RelayV2ArtifactKind;
  content: string;
}

export interface NormalizedEventSink {
  emit(event: NormalizedEventInput): Promise<void> | void;
  requestApproval(req: DriverApprovalRequest): Promise<string>;
  recordArtifact?(artifact: DriverArtifactInput): Promise<void> | void;
}

export interface ReconcileResult {
  outcome:
    | 'native_running'
    | 'native_idle_applied'
    | 'native_idle_not_applied'
    | 'native_unconfirmable'
    | 'native_not_found';
  native_session_id?: string | null;
  command_confirmed?: boolean;
  detail?: string;
}

export interface DriverCheckpointExport {
  native_session_id: string;
  exported_at: string;
  transcript_summary?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionDriverAdapter {
  readonly driver_id: string;
  readonly harness_id: string;
  probe(): Promise<DriverCapabilities>;
  startSession(req: DriverStartRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle>;
  resumeSession(req: DriverResumeRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle>;
  reconcileSession(
    nativeSessionId: string | null,
    commandIdempotencyKey: string | null,
  ): Promise<ReconcileResult>;
  steer(handle: DriverSessionHandle, req: DriverSteerRequest): Promise<DriverSteerResult>;
  /** Must re-verify canonical_action_sha256 against the live outstanding native request. */
  resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void>;
  interruptTurn(handle: DriverSessionHandle): Promise<void>;
  quiesceAndStop(
    handle: DriverSessionHandle,
    opts: { tree: boolean; reason?: string },
  ): Promise<{
    quiesced: boolean;
    exited_pids?: number[];
    native_receipt?: string;
  }>;
  exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport>;
  close(): Promise<void>;
}

export interface WorkerConfigRepoEntry {
  root_path: string;
  allowed_push_remotes?: string[];
}

export interface WorkerMcpProfile {
  inject_session_bound_relay_mcp?: boolean;
  extra_servers?: Array<{ name: string; url?: string; command?: string; args?: string[] }>;
}

export interface RelayV2WorkerConfig {
  repos: Record<string, WorkerConfigRepoEntry>;
  mcp_profiles?: Record<string, WorkerMcpProfile>;
  allowed_harness_env?: string[];
}
