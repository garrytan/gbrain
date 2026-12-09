/**
 * Northbound Session Control tool registry & execution engine for GBrain Agent
 * Relay v2 (Section 4.2 — 10 MCP tools, strict RBAC & bound_session_id isolation,
 * taint enforcement, pubsub + PRAGMA data_version wake, outbound sanitization).
 *
 * Strictly engine-free; zero src/relay/** or external npm runtime imports.
 */
import { projectEventsForTail } from './compact.ts';
import type { RelayV2DriverExecutionBridge } from './drivers/mock-driver.ts';
import {
  RelayV2Error,
  defaultRelayV2RenderContext,
  renderRelayV2Error,
  relayIdempotencyConflictError,
  relaySecretBlockedError,
  relayTargetCannotEnforceApprovalsError,
  type RelayV2AgentEnvelope,
} from './errors.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import {
  computeSessionStartRequestHash,
  enqueueStartCommandInStore,
  getActiveHandoffForSession,
  getPendingApprovalRecords,
  getSessionEffectiveStatus,
  listSessionsFromStore,
  mintBoundSessionObserverGrant,
  readVerifiedArtifactPartFromStore,
  resolveSessionApprovalInStore,
  startSessionHandoffInStore,
  steerSessionInStore,
  stopSessionInStore,
  type RelayV2EffectiveStatus,
} from './store-ops.ts';
import { extractAdvertisedCapabilityId, mapSessionRow } from './store-rows.ts';
import type {
  RelayV2ApprovalPolicy,
  RelayV2GrantRecord,
  RelayV2HandoffStrategy,
  RelayV2SessionRecord,
  RelayV2TargetRecord,
} from './types.ts';

export const RELAY_V2_SUPPORTED_MCP_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
] as const;

export const RELAY_V2_MCP_WAIT_CAP_MS = 10_000;
export const RELAY_V2_CLI_WAIT_CAP_MS = 25_000;
export const RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS = 2_000;

export type RelayV2ToolName =
  | 'session_capabilities'
  | 'session_start'
  | 'session_list'
  | 'session_status'
  | 'session_tail'
  | 'session_steer'
  | 'session_approve'
  | 'session_stop'
  | 'session_handoff'
  | 'session_artifact';

export const RELAY_V2_SESSIONLESS_TOOLS: ReadonlySet<string> = new Set([
  'session_capabilities',
  'session_start',
  'session_list',
]);

export const RELAY_V2_SESSION_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  'session_status',
  'session_tail',
  'session_steer',
  'session_approve',
  'session_stop',
  'session_handoff',
  'session_artifact',
]);

export interface RelayV2ToolAnnotations {
  readOnlyHint: boolean;
  idempotentHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

export interface RelayV2ToolDefinition {
  name: RelayV2ToolName;
  description: string;
  annotations: RelayV2ToolAnnotations;
  sessionScoped: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export const RELAY_V2_TOOL_DEFINITIONS: readonly RelayV2ToolDefinition[] = Object.freeze<RelayV2ToolDefinition[]>([
  {
    name: 'session_capabilities',
    description: 'Return caller principal, scopes, filtered online execution targets, protocol versions, and limits.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'session_start',
    description: 'Start a durable, replayable coding harness session on an authorized target.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    sessionScoped: false,
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', minLength: 1 },
        prompt: { type: 'string', minLength: 1 },
        target_id: { type: 'string' },
        driver_id: { type: 'string' },
        parent_session_id: { type: 'string' },
        title: { type: 'string' },
        lane: { type: 'string' },
        workspace: {
          type: 'object',
          properties: {
            repo_handle: { type: 'string' },
            branch: { type: 'string' },
            rel_subdir: { type: 'string' },
            worktree: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        approval_policy: { type: 'string', enum: ['harness_default', 'ask_high_risk', 'ask_all', 'read_only'] },
        require_enforced_approvals: { type: 'boolean' },
        auto_deny_tainted_high_risk: { type: 'boolean' },
        mcp_passthrough_profile: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 1 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
      },
      required: ['harness', 'prompt', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_list',
    description: 'List authorized coding sessions with cursor pagination and derived effective_status.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: false,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        target_id: { type: 'string' },
        harness: { type: 'string' },
        lane: { type: 'string' },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_status',
    description: 'Read a re-scanned status snapshot including pending approvals, plan, taint, and active handoff.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_tail',
    description: 'Cursor-resumable event tail with long-poll wake, compaction snapshot resync, and lossless compact view.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        after_seq: { type: 'integer', minimum: 0 },
        from: { type: 'string', enum: ['latest', 'min_retained'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
        kinds: { type: 'array', items: { type: 'string' } },
        view: { type: 'string', enum: ['events', 'compact'] },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_steer',
    description: 'Send follow-up steering input to an active or idle session with taint and epoch enforcement.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
        mode: { type: 'string', enum: ['auto', 'steer_now', 'queue', 'interrupt_and_steer'] },
        expected_epoch: { type: 'integer', minimum: 1 },
        force_resume_from_reconcile: { type: 'boolean' },
        ttl_seconds: { type: 'integer', minimum: 10, maximum: 86400 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'text', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_approve',
    description: 'Resolve a pending call-bound approval once-only by verifying its canonical_action_sha256.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        approval_id: { type: 'string', minLength: 1 },
        decision: { type: 'string', enum: ['approve', 'deny'] },
        expected_canonical_sha256: { type: 'string', minLength: 64, maxLength: 64 },
        form_values: { type: 'object' },
        note: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'approval_id', 'decision', 'expected_canonical_sha256', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_stop',
    description: 'Interrupt the active turn or stop the session (optionally cascading across child sessions).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        mode: { type: 'string', enum: ['interrupt_turn', 'stop_session'] },
        tree: { type: 'boolean' },
        reason: { type: 'string' },
        expected_epoch: { type: 'integer', minimum: 1 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_handoff',
    description: 'Initiate a quiescence-verified cross-target handoff or unverified lid-closed transcript fork.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: true },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        destination_target_id: { type: 'string', minLength: 1 },
        destination_harness: { type: 'string' },
        destination_driver: { type: 'string' },
        strategy: { type: 'string', enum: ['auto', 'git_ref', 'patch_bundle', 'transcript_only'] },
        include_uncommitted: { type: 'boolean' },
        force_interrupt: { type: 'boolean' },
        allow_unverified_fork: { type: 'boolean' },
        expected_epoch: { type: 'integer', minimum: 1 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'destination_target_id', 'expected_epoch', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_artifact',
    description: 'Read a verified, outbound-scanned immutable artifact part stored for a session.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        artifact_ref: { type: 'string', minLength: 1 },
        part: { type: 'integer', minimum: 1 },
      },
      required: ['session_id', 'artifact_ref'],
      additionalProperties: false,
    },
  },
]);

export function isRelayV2ToolName(name: string): name is RelayV2ToolName {
  return RELAY_V2_SESSIONLESS_TOOLS.has(name) || RELAY_V2_SESSION_SCOPED_TOOLS.has(name);
}

/** Render the 10 tool schemas for Era 1 (no x-mcp-header) or Era 2 (x-mcp-header on the 7 session-scoped tools only). */
export function buildRelayV2ToolListForEra(era: '2025' | '2026-07-28'): Array<Record<string, unknown>> {
  return RELAY_V2_TOOL_DEFINITIONS.map((def) => {
    const props: Record<string, Record<string, unknown>> = {};
    for (const [key, schema] of Object.entries(def.inputSchema.properties)) {
      if (era === '2026-07-28' && def.sessionScoped && key === 'session_id') {
        props[key] = { ...schema, 'x-mcp-header': 'Session-Id' };
      } else {
        props[key] = { ...schema };
      }
    }
    return {
      name: def.name,
      description: def.description,
      annotations: { ...def.annotations },
      inputSchema: {
        type: 'object',
        properties: props,
        ...(def.inputSchema.required ? { required: [...def.inputSchema.required] } : {}),
        ...(def.inputSchema.additionalProperties === false ? { additionalProperties: false } : {}),
      },
    };
  });
}

/** Lightweight in-process wake bus paired with 2s PRAGMA data_version polling for cross-process wakes. */
export class RelayV2PubSub {
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  private readonly grantListeners = new Map<string, Set<() => void>>();

  subscribeSession(sessionId: string, cb: () => void): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.sessionListeners.delete(sessionId);
    };
  }

  notifySession(sessionId: string): void {
    const set = this.sessionListeners.get(sessionId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch { // silent-read-ok: individual wake listener error must not break fanout
      }
    }
  }

  subscribeGrant(grantId: string, cb: () => void): () => void {
    let set = this.grantListeners.get(grantId);
    if (!set) {
      set = new Set();
      this.grantListeners.set(grantId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.grantListeners.delete(grantId);
    };
  }

  notifyGrantRevoked(grantId: string): void {
    const set = this.grantListeners.get(grantId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch { // silent-read-ok: individual revocation listener error must not break fanout
      }
    }
  }
}

export interface RelayV2ToolCallResult {
  ok: boolean;
  httpStatus: number;
  data?: Record<string, unknown>;
  error?: RelayV2AgentEnvelope | { error: string; code: string; message: string };
}

export interface ExecuteRelayV2ToolOpts {
  store: RelayV2Store;
  grant: RelayV2GrantRecord;
  toolName: RelayV2ToolName;
  args: Record<string, unknown>;
  pubsub?: RelayV2PubSub;
  driverBridges?: ReadonlyMap<string, RelayV2DriverExecutionBridge>;
  waitCapMs?: number;
  dataVersionPollMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

function errResult(httpStatus: number, code: string, message: string): RelayV2ToolCallResult {
  return { ok: false, httpStatus, error: { error: code, code, message } };
}

function isGrantStillActive(store: RelayV2Store, grantId: string, nowMs: number): boolean {
  const fresh = store.getGrantById(grantId);
  if (!fresh) return false;
  if (fresh.revoked_at !== null) return false;
  return Date.parse(fresh.expires_at) > nowMs;
}

type AuthorizedSessionLookup =
  | { ok: true; session: RelayV2SessionRecord }
  | { ok: false; result: RelayV2ToolCallResult };

function authorizeSessionAccess(
  store: RelayV2Store,
  grant: RelayV2GrantRecord,
  sessionId: string,
  surface: 'read' | 'control' | 'approve',
  nowMs: number,
): AuthorizedSessionLookup {
  if (surface !== 'read' && (grant.bound_session_id !== null || grant.taint_flags.includes('agent_in_session'))) {
    return { ok: false, result: errResult(403, 'forbidden', 'Grant lacks permission for ' + surface) };
  }
  if (grant.bound_session_id !== null && grant.bound_session_id !== sessionId) {
    return { ok: false, result: errResult(404, 'session_not_found', 'Session not found') };
  }
  const sess = store.getSession(sessionId);
  if (!sess) {
    return { ok: false, result: errResult(404, 'session_not_found', 'Session not found') };
  }
  const action =
    surface === 'read'
      ? ({
          surface: 'read',
          session_id: sess.session_id,
          owner_principal_id: sess.owner_principal_id,
          target_id: sess.lease_owner_target_id,
          harness_id: sess.harness_id,
        } as const)
      : surface === 'approve'
        ? ({
            surface: 'approve',
            owner_principal_id: sess.owner_principal_id,
            target_id: sess.lease_owner_target_id,
            harness_id: sess.harness_id,
            risk_tier: 'low',
          } as const)
        : ({
            surface: 'control',
            owner_principal_id: sess.owner_principal_id,
            target_id: sess.lease_owner_target_id,
            harness_id: sess.harness_id,
          } as const);
  const decision = authorizeRelayV2Grant(grant, action, nowMs);
  if (!decision.allowed) {
    if (decision.status === 404) {
      return { ok: false, result: errResult(404, 'session_not_found', 'Session not found') };
    }
    return { ok: false, result: errResult(403, decision.reason, 'Grant denied by Relay v2 policy (' + decision.reason + ')') };
  }
  return { ok: true, session: sess };
}

function canMutateSession(grant: RelayV2GrantRecord, requireApproveScope = false): boolean {
  if (grant.bound_session_id !== null) return false;
  if (grant.taint_flags.includes('agent_in_session')) return false;
  if (grant.role === 'admin') return true;
  if (grant.role !== 'controller') return false;
  if (requireApproveScope) return grant.scopes.includes('session:approve');
  return grant.scopes.includes('session:control');
}

function filterTargetSummary(t: RelayV2TargetRecord): Record<string, unknown> {
  return {
    target_id: t.target_id,
    label: t.label,
    kind: t.kind,
    isolation_level: t.isolation_level,
    trust_tier: t.trust_tier,
    can_enforce_approvals: t.can_enforce_approvals,
    drivers: t.drivers,
    harnesses: t.harnesses,
    status: t.status,
    last_seen_at: t.last_seen_at,
  };
}

function sanitizeToolOutput(store: RelayV2Store, data: Record<string, unknown>, sessionId?: string): RelayV2ToolCallResult {
  const san = relayV2Sanitize(data, store.getSanitizeOptsForSession(sessionId));
  if (!san.ok) {
    const env = renderRelayV2Error(relaySecretBlockedError('outbound tool result blocked: ' + san.reason), defaultRelayV2RenderContext('http'));
    return { ok: false, httpStatus: 422, error: env };
  }
  return { ok: true, httpStatus: 200, data: san.value as Record<string, unknown> };
}

function formatPendingApprovalWire(a: ReturnType<typeof getPendingApprovalRecords>[number]): Record<string, unknown> {
  let canonicalAction: unknown = null;
  try {
    canonicalAction = JSON.parse(a.canonical_action_json);
  } catch { // silent-read-ok: fallback to null if column is malformed
  }
  return {
    approval_id: a.approval_id,
    native_request_id: a.native_request_id,
    action_kind: a.action_kind,
    canonical_action: canonicalAction,
    canonical_action_sha256: a.canonical_action_sha256,
    risk_tier: a.risk_tier,
    display_title: a.display_title,
    display_summary: a.display_summary,
    ...(a.form_schema ? { form_schema: a.form_schema } : {}),
    ...(a.url_target ? { url_target: a.url_target } : {}),
    status: a.status,
    delivery_status: a.delivery_status,
    created_at: a.created_at,
    expires_at: a.expires_at,
  };
}

const VALID_APPROVAL_POLICIES = new Set<string>(['harness_default', 'ask_high_risk', 'ask_all', 'read_only']);
const VALID_STEER_MODES = new Set<string>(['auto', 'steer_now', 'queue', 'interrupt_and_steer']);
const VALID_HANDOFF_STRATEGIES = new Set<string>(['auto', 'git_ref', 'patch_bundle', 'transcript_only']);

function claimQueuedStartCommand(store: RelayV2Store, commandId: string, nowIso: string): boolean {
  const res = store
    .prepareStatement("UPDATE relay_v2_commands SET status = 'leased', updated_at = ? WHERE command_id = ? AND status = 'queued'")
    .run(nowIso, commandId);
  return res.changes === 1;
}

function releaseLeasedStartCommand(store: RelayV2Store, commandId: string, nowIso: string): void {
  store
    .prepareStatement("UPDATE relay_v2_commands SET status = 'queued', updated_at = ? WHERE command_id = ? AND status = 'leased'")
    .run(nowIso, commandId);
}

function handleCapabilities(opts: ExecuteRelayV2ToolOpts): RelayV2ToolCallResult {
  const { store, grant } = opts;
  const online = store.listTargets({ status: 'online' });
  let filtered: RelayV2TargetRecord[];
  if (grant.bound_session_id !== null) {
    const boundSess = store.getSession(grant.bound_session_id);
    filtered = boundSess ? online.filter((t) => t.target_id === boundSess.lease_owner_target_id) : [];
  } else if (grant.role === 'admin') {
    filtered = online;
  } else {
    filtered = online.filter(
      (t) => grant.allowed_targets.includes('*') || grant.allowed_targets.includes(t.target_id),
    );
  }
  return sanitizeToolOutput(store, {
    principal_id: grant.principal_id,
    role: grant.role,
    ...(grant.bound_session_id ? { bound_session_id: grant.bound_session_id } : {}),
    scopes: [...grant.scopes],
    taint_flags: [...grant.taint_flags],
    online_targets: filtered.map(filterTargetSummary),
    protocol_versions: [...RELAY_V2_SUPPORTED_MCP_VERSIONS],
    limits: {
      max_concurrent_sessions: grant.max_concurrent_sessions,
      max_lanes: grant.max_lanes,
      mcp_wait_ms_max: RELAY_V2_MCP_WAIT_CAP_MS,
      cli_wait_ms_max: RELAY_V2_CLI_WAIT_CAP_MS,
      tail_limit_max: 200,
      list_limit_max: 50,
    },
  });
}

async function handleSessionStart(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  const now = new Date(nowMs);
  const nowIso = now.toISOString();
  if (!canMutateSession(grant)) return errResult(403, 'forbidden', 'Grant lacks permission to start sessions');
  const harness = typeof args.harness === 'string' ? args.harness.trim() : '';
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key.trim() : '';
  if (!harness || !prompt || !idempotencyKey) {
    return errResult(400, 'invalid_params', 'session_start requires harness, prompt, and idempotency_key');
  }

  const requestedTargetId = typeof args.target_id === 'string' && args.target_id.trim() ? args.target_id.trim() : undefined;
  const requestedDriverId = typeof args.driver_id === 'string' && args.driver_id.trim() ? args.driver_id.trim() : undefined;
  if (grant.role !== 'admin') {
    if (!grant.allowed_harnesses.includes('*') && !grant.allowed_harnesses.includes(harness)) {
      return errResult(403, 'harness_not_allowed', 'Grant is not authorized for harness ' + harness);
    }
    if (requestedTargetId && !grant.allowed_targets.includes('*') && !grant.allowed_targets.includes(requestedTargetId)) {
      return errResult(403, 'target_not_allowed', 'Grant is not authorized for target ' + requestedTargetId);
    }
  }

  const promptSan = relayV2Sanitize(prompt, store.getSanitizeOptsForSession());
  if (!promptSan.ok) throw relaySecretBlockedError('session prompt blocked: ' + promptSan.reason);
  const cleanPrompt = String(promptSan.value);

  let parentTaint: string[] = [];
  const parentSessionId = typeof args.parent_session_id === 'string' ? args.parent_session_id : null;
  if (parentSessionId) {
    const parentAuth = authorizeSessionAccess(store, grant, parentSessionId, 'read', nowMs);
    if (!parentAuth.ok) return parentAuth.result;
    const parent = parentAuth.session;
    const seen = new Set<string>([parent.session_id]);
    let cur: RelayV2SessionRecord | null = parent;
    while (cur && cur.parent_session_id) {
      if (seen.has(cur.parent_session_id)) return errResult(400, 'invalid_parent_cycle', 'Parent session cycle detected');
      seen.add(cur.parent_session_id);
      cur = store.getSession(cur.parent_session_id);
    }
    parentTaint = [...parent.taint_flags];
  }

  if (args.approval_policy !== undefined && (typeof args.approval_policy !== 'string' || !VALID_APPROVAL_POLICIES.has(args.approval_policy))) {
    return errResult(400, 'invalid_params', 'approval_policy must be one of harness_default, ask_high_risk, ask_all, read_only');
  }
  if (args.require_enforced_approvals !== undefined && typeof args.require_enforced_approvals !== 'boolean') {
    return errResult(400, 'invalid_params', 'require_enforced_approvals must be a boolean');
  }
  if (args.auto_deny_tainted_high_risk !== undefined && typeof args.auto_deny_tainted_high_risk !== 'boolean') {
    return errResult(400, 'invalid_params', 'auto_deny_tainted_high_risk must be a boolean');
  }

  const effectiveTaint = Array.from(new Set([...grant.taint_flags, ...parentTaint]));
  let approvalPolicy: RelayV2ApprovalPolicy =
    typeof args.approval_policy === 'string' ? (args.approval_policy as RelayV2ApprovalPolicy) : 'harness_default';
  let requireEnforced = args.require_enforced_approvals === true;
  if (effectiveTaint.length > 0) {
    if (approvalPolicy === 'harness_default') approvalPolicy = 'ask_high_risk';
    requireEnforced = true;
  }

  const wsObj = args.workspace && typeof args.workspace === 'object' && !Array.isArray(args.workspace)
    ? (args.workspace as Record<string, unknown>)
    : {};
  const workspaceHandle = typeof wsObj.repo_handle === 'string' && wsObj.repo_handle.trim() ? wsObj.repo_handle.trim() : 'default';
  const titleRaw = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : cleanPrompt.slice(0, 80);
  const titleSan = relayV2Sanitize(titleRaw, store.getSanitizeOptsForSession());
  if (!titleSan.ok) throw relaySecretBlockedError('session title blocked: ' + titleSan.reason);
  const cleanTitle = String(titleSan.value);
  const lane = typeof args.lane === 'string' && args.lane.trim() ? args.lane.trim() : 'default';
  const mcpProfile = typeof args.mcp_passthrough_profile === 'string' && args.mcp_passthrough_profile.trim()
    ? args.mcp_passthrough_profile.trim()
    : undefined;
  const autoDenyTainted = args.auto_deny_tainted_high_risk === true;

  // Fingerprint ALL caller-supplied behavior-changing fields (never the auto-picked target_id).
  const requestHash = computeSessionStartRequestHash({
    harness,
    prompt: cleanPrompt,
    requested_target_id: requestedTargetId ?? null,
    requested_driver_id: requestedDriverId ?? null,
    parent_session_id: parentSessionId,
    lane,
    workspace_handle: workspaceHandle,
    workspace: wsObj,
    approval_policy: approvalPolicy,
    require_enforced_approvals: requireEnforced,
    auto_deny_tainted_high_risk: autoDenyTainted,
    mcp_passthrough_profile: mcpProfile ?? null,
  });

  // Check idempotency replay BEFORE target resolution so retries survive target churn and transient driver failures.
  const existingRow = store
    .prepareStatement('SELECT * FROM relay_v2_sessions WHERE owner_principal_id = ? AND idempotency_key = ?')
    .get(grant.principal_id, idempotencyKey) as Record<string, unknown> | null;
  if (existingRow) {
    const existingSess = mapSessionRow(existingRow);
    const replayAuth = authorizeSessionAccess(store, grant, existingSess.session_id, 'control', nowMs);
    if (!replayAuth.ok) return replayAuth.result;
    if (existingSess.request_hash !== requestHash) {
      throw relayIdempotencyConflictError(idempotencyKey);
    }
    let retryGrantId: string | undefined;
    if (existingSess.status === 'starting') {
      const cmdRow = store
        .prepareStatement('SELECT command_id, status FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
        .get(existingSess.session_id, 'start:' + idempotencyKey) as { command_id: string; status: string } | null;
      const bridge = opts.driverBridges?.get(existingSess.lease_owner_target_id);
      if (cmdRow && cmdRow.status === 'queued' && bridge && claimQueuedStartCommand(store, cmdRow.command_id, nowIso)) {
        let retryToken: string | undefined;
        if (mcpProfile) {
          store
            .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
            .run(nowIso, existingSess.session_id);
          const minted = mintBoundSessionObserverGrant(store, {
            session_id: existingSess.session_id,
            owner_principal_id: grant.principal_id,
            target_id: existingSess.lease_owner_target_id,
            harness_id: existingSess.harness_id,
            now,
          });
          retryGrantId = minted.grant.grant_id;
          retryToken = minted.token;
        }
        try {
          await bridge.onSessionStarted(existingSess, cmdRow.command_id, cleanPrompt, idempotencyKey, {
            mcp_passthrough_profile: mcpProfile,
            injected_relay_grant_token: retryToken,
          });
        } catch (err) {
          releaseLeasedStartCommand(store, cmdRow.command_id, new Date().toISOString());
          throw err;
        }
        opts.pubsub?.notifySession(existingSess.session_id);
      }
    }
    const freshReplay = store.getSession(existingSess.session_id) ?? existingSess;
    const pendingReplay = getPendingApprovalRecords(store, freshReplay.session_id, nowIso);
    return sanitizeToolOutput(store, {
      session_id: freshReplay.session_id,
      status: freshReplay.status,
      effective_status: getSessionEffectiveStatus(store, freshReplay, nowIso),
      lease_epoch: freshReplay.lease_epoch,
      target_id: freshReplay.lease_owner_target_id,
      harness: freshReplay.harness_id,
      driver_id: freshReplay.driver_id,
      lane: freshReplay.lane,
      last_seq: freshReplay.last_seq,
      taint_flags: freshReplay.taint_flags,
      idempotent_replay: true,
      ...(retryGrantId ? { injected_observer_grant_id: retryGrantId } : {}),
      pending_approvals: pendingReplay.map(formatPendingApprovalWire),
    }, freshReplay.session_id);
  }

  const online = store.listTargets({ status: 'online' });
  let target: RelayV2TargetRecord | undefined;
  if (requestedTargetId) {
    target = online.find((t) => t.target_id === requestedTargetId);
    if (!target) return errResult(404, 'target_unavailable', 'Target is missing or offline');
    const advertisesHarness = target.harnesses.some(
      (h) => extractAdvertisedCapabilityId(h, ['harness_id', 'id', 'name']) === harness,
    );
    if (!advertisesHarness) {
      return errResult(400, 'target_capability_unsupported', 'Target does not advertise harness ' + harness);
    }
  } else {
    const eligible = online.filter((t) => {
      const tOk = grant.role === 'admin' || grant.allowed_targets.includes('*') || grant.allowed_targets.includes(t.target_id);
      const hOk = t.harnesses.some((h) => extractAdvertisedCapabilityId(h, ['harness_id', 'id', 'name']) === harness);
      const dOk =
        !requestedDriverId ||
        t.drivers.some((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id']) === requestedDriverId);
      return tOk && hOk && dOk;
    });
    target = requireEnforced
      ? eligible.find((t) => t.can_enforce_approvals && t.isolation_level === 'os_isolated' && t.trust_tier !== 'owner_only') ?? eligible[0]
      : eligible[0];
    if (!target) return errResult(404, 'no_eligible_target', 'No online target supports harness ' + harness);
  }

  if (requireEnforced && (!target.can_enforce_approvals || target.isolation_level !== 'os_isolated' || target.trust_tier === 'owner_only')) {
    const osTargets = online
      .filter((t) => {
        const tOk = grant.role === 'admin' || grant.allowed_targets.includes('*') || grant.allowed_targets.includes(t.target_id);
        return tOk && t.can_enforce_approvals && t.isolation_level === 'os_isolated' && t.trust_tier !== 'owner_only';
      })
      .map((t) => t.target_id);
    throw relayTargetCannotEnforceApprovalsError(osTargets);
  }

  const driverId =
    requestedDriverId ??
    target.drivers.map((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id'])).find((x): x is string => x !== null) ??
    'mock';
  const advertisesDriver = target.drivers.some(
    (d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id']) === driverId,
  );
  if (!advertisesDriver) {
    return errResult(400, 'target_capability_unsupported', 'Target does not advertise driver ' + driverId);
  }

  const created = store.createSession({
    owner_principal_id: grant.principal_id,
    grant_id: grant.grant_id,
    parent_session_id: parentSessionId,
    title: cleanTitle,
    harness_id: harness,
    driver_id: driverId,
    lease_owner_target_id: target.target_id,
    lane,
    approval_policy: approvalPolicy,
    require_enforced_approvals: requireEnforced,
    auto_deny_tainted_high_risk: autoDenyTainted,
    workspace_handle: workspaceHandle,
    workspace_meta: wsObj,
    taint_flags: effectiveTaint,
    lease_expires_at: new Date(nowMs + 30_000).toISOString(),
    expires_at: new Date(nowMs + 7 * 86_400_000).toISOString(),
    idempotency_key: idempotencyKey,
    request_hash: requestHash,
    now,
  });

  let injectedGrantId: string | undefined;
  let injectedToken: string | undefined;
  if (!created.idempotent_replay && mcpProfile) {
    const minted = mintBoundSessionObserverGrant(store, {
      session_id: created.session.session_id,
      owner_principal_id: grant.principal_id,
      target_id: target.target_id,
      harness_id: harness,
      now,
    });
    injectedGrantId = minted.grant.grant_id;
    injectedToken = minted.token;
  }

  const startCmd = enqueueStartCommandInStore(store, {
    session: created.session,
    grant,
    prompt: cleanPrompt,
    idempotency_key: idempotencyKey,
    injected_relay_grant_token: injectedToken,
    mcp_passthrough_profile: mcpProfile,
    now,
  });

  if (!created.idempotent_replay) {
    const bridge = opts.driverBridges?.get(target.target_id);
    if (bridge && claimQueuedStartCommand(store, startCmd.command_id, nowIso)) {
      try {
        await bridge.onSessionStarted(created.session, startCmd.command_id, cleanPrompt, idempotencyKey, {
          mcp_passthrough_profile: mcpProfile,
          injected_relay_grant_token: injectedToken,
        });
      } catch (err) {
        releaseLeasedStartCommand(store, startCmd.command_id, new Date().toISOString());
        throw err;
      }
    }
  }
  opts.pubsub?.notifySession(created.session.session_id);

  const fresh = store.getSession(created.session.session_id) ?? created.session;
  const pending = getPendingApprovalRecords(store, fresh.session_id, nowIso);
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    status: fresh.status,
    effective_status: getSessionEffectiveStatus(store, fresh, nowIso),
    lease_epoch: fresh.lease_epoch,
    target_id: fresh.lease_owner_target_id,
    harness: fresh.harness_id,
    driver_id: fresh.driver_id,
    lane: fresh.lane,
    last_seq: fresh.last_seq,
    taint_flags: fresh.taint_flags,
    idempotent_replay: created.idempotent_replay,
    ...(injectedGrantId ? { injected_observer_grant_id: injectedGrantId } : {}),
    pending_approvals: pending.map(formatPendingApprovalWire),
  }, fresh.session_id);
}

function handleSessionList(opts: ExecuteRelayV2ToolOpts): RelayV2ToolCallResult {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  if (grant.role !== 'admin' && !grant.scopes.includes('session:read')) {
    return errResult(403, 'missing_scope_session_read', 'Grant lacks session:read scope');
  }
  const result = listSessionsFromStore(store, {
    grant,
    owner_principal_id: grant.role === 'admin' ? undefined : grant.principal_id,
    bound_session_id: grant.bound_session_id,
    status: typeof args.status === 'string' ? (args.status as RelayV2EffectiveStatus) : undefined,
    target_id: typeof args.target_id === 'string' ? args.target_id : undefined,
    harness: typeof args.harness === 'string' ? args.harness : undefined,
    lane: typeof args.lane === 'string' ? args.lane : undefined,
    cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
    limit: typeof args.limit === 'number' ? args.limit : undefined,
    now: new Date(nowMs),
  });
  return sanitizeToolOutput(store, {
    sessions: result.sessions.map((item) => ({
      session_id: item.session.session_id,
      title: item.session.title,
      status: item.session.status,
      effective_status: item.effective_status,
      pending_approval_count: item.pending_approval_count,
      lease_epoch: item.session.lease_epoch,
      target_id: item.session.lease_owner_target_id,
      harness: item.session.harness_id,
      driver_id: item.session.driver_id,
      lane: item.session.lane,
      last_seq: item.session.last_seq,
      created_at: item.session.created_at,
      updated_at: item.session.updated_at,
    })),
    next_cursor: result.next_cursor,
  });
}

function handleSessionStatus(opts: ExecuteRelayV2ToolOpts): RelayV2ToolCallResult {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'read', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const pending = getPendingApprovalRecords(store, sess.session_id, nowIso);
  const activeHandoff = getActiveHandoffForSession(store, sess.session_id);
  return sanitizeToolOutput(store, {
    session_id: sess.session_id,
    status: sess.status,
    effective_status: getSessionEffectiveStatus(store, sess, nowIso),
    stop_reason: sess.stop_reason,
    source_quiescence: sess.source_quiescence,
    ...(sess.forked_from_session_id ? { forked_from_session_id: sess.forked_from_session_id } : {}),
    lease_epoch: sess.lease_epoch,
    target_id: sess.lease_owner_target_id,
    harness: sess.harness_id,
    driver_id: sess.driver_id,
    last_seq: sess.last_seq,
    min_retained_seq: sess.min_retained_seq,
    workspace_handle: sess.workspace_handle,
    workspace_meta: sess.workspace_meta,
    latest_plan: sess.latest_plan,
    pending_approvals: pending.map(formatPendingApprovalWire),
    ...(activeHandoff ? { active_handoff: activeHandoff } : {}),
    taint_flags: sess.taint_flags,
  }, sess.session_id);
}

async function handleSessionTail(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowFn = opts.now ?? Date.now;
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const initialAuth = authorizeSessionAccess(store, grant, sessionId, 'read', nowFn());
  if (!initialAuth.ok) return initialAuth.result;

  const afterSeq = typeof args.after_seq === 'number' && Number.isInteger(args.after_seq) && args.after_seq >= 0 ? args.after_seq : 0;
  const from: 'latest' | 'min_retained' = args.from === 'min_retained' ? 'min_retained' : 'latest';
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(args.limit, 200)) : 200;
  const view: 'events' | 'compact' = args.view === 'compact' ? 'compact' : 'events';
  const kinds = Array.isArray(args.kinds) ? args.kinds.filter((k): k is string => typeof k === 'string') : undefined;
  const waitCap = opts.waitCapMs ?? RELAY_V2_MCP_WAIT_CAP_MS;
  const waitMs = typeof args.wait_ms === 'number' && Number.isFinite(args.wait_ms) ? Math.max(0, Math.min(Math.floor(args.wait_ms), waitCap)) : 0;
  const pollMs = opts.dataVersionPollMs ?? RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS;

  const readPage = () => {
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const auth = authorizeSessionAccess(store, grant, sessionId, 'read', nowMs);
    if (!auth.ok) return { ok: false as const, result: auth.result };
    const sess = auth.session;
    const raw = store.readSessionEvents(sessionId, { afterSeq, limit, from });
    const events = projectEventsForTail(store, sess, raw.events, {
      view,
      kinds,
      upToSeq: raw.next_after_seq,
      snapshot: raw.snapshot,
    });
    const pending = getPendingApprovalRecords(store, sessionId, nowIso);
    const effectiveStatus = getSessionEffectiveStatus(store, sess, nowIso);
    const hasMore = raw.next_after_seq < raw.last_seq;
    return { ok: true as const, sess, raw, events, pending, effectiveStatus, hasMore };
  };

  let page = readPage();
  if (!page.ok) return page.result;

  if (waitMs > 0 && page.events.length === 0 && !page.raw.truncated) {
    const deadline = nowFn() + waitMs;
    let lastDataVersion = store.getDataVersion();
    while (nowFn() < deadline && !opts.signal?.aborted) {
      if (!isGrantStillActive(store, grant.grant_id, nowFn())) {
        return errResult(401, 'unauthorized', 'Grant revoked or expired');
      }
      const remaining = Math.max(1, Math.min(pollMs, deadline - nowFn()));
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubSess();
          unsubGrant();
          opts.signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        const unsubSess = opts.pubsub ? opts.pubsub.subscribeSession(sessionId, finish) : () => {};
        const unsubGrant = opts.pubsub ? opts.pubsub.subscribeGrant(grant.grant_id, finish) : () => {};
        opts.signal?.addEventListener('abort', finish, { once: true });
      });
      if (!isGrantStillActive(store, grant.grant_id, nowFn())) {
        return errResult(401, 'unauthorized', 'Grant revoked or expired');
      }
      const dv = store.getDataVersion();
      if (dv !== lastDataVersion || opts.pubsub) {
        lastDataVersion = dv;
        page = readPage();
        if (!page.ok) return page.result;
        if (page.events.length > 0 || page.raw.truncated) break;
      }
    }
  }

  const tailSanOpts = store.getSanitizeOptsForSession(page.sess.session_id);
  let safeSnapshot: unknown = undefined;
  if (page.raw.truncated && page.raw.snapshot) {
    const snapSan = relayV2Sanitize(page.raw.snapshot, tailSanOpts);
    safeSnapshot = snapSan.ok ? snapSan.value : { as_of_seq: page.raw.snapshot_seq, redacted: true };
  }
  // Events are already individually sanitized by projectEventsForTail; sanitize envelope metadata separately so 200-event pages never trip MAX_WALK_NODES.
  const metaSan = sanitizeToolOutput(
    store,
    {
      session_id: page.sess.session_id,
      effective_status: page.effectiveStatus,
      lease_epoch: page.sess.lease_epoch,
      next_after_seq: page.raw.next_after_seq,
      ...(page.raw.truncated ? { snapshot_seq: page.raw.snapshot_seq, snapshot: safeSnapshot } : {}),
      min_retained_seq: page.raw.min_retained_seq,
      truncated: page.raw.truncated,
      has_more: page.hasMore,
      pending_approvals: page.pending.map(formatPendingApprovalWire),
    },
    page.sess.session_id,
  );
  if (!metaSan.ok) return metaSan;
  return { ok: true, httpStatus: 200, data: { ...(metaSan.data ?? {}), events: page.events } };
}

async function handleSessionSteer(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  if (!canMutateSession(grant)) return errResult(403, 'forbidden', 'Grant lacks session:control permission');
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'control', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const text = typeof args.text === 'string' ? args.text : '';
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : '';
  if (!text || !idempotencyKey) return errResult(400, 'invalid_params', 'session_steer requires text and idempotency_key');
  if (args.mode !== undefined && args.mode !== null && (typeof args.mode !== 'string' || !VALID_STEER_MODES.has(args.mode))) {
    return errResult(400, 'invalid_params', 'session_steer mode must be auto, steer_now, queue, or interrupt_and_steer');
  }
  if (args.expected_epoch !== undefined && args.expected_epoch !== null && (typeof args.expected_epoch !== 'number' || !Number.isInteger(args.expected_epoch))) {
    return errResult(400, 'invalid_params', 'expected_epoch must be an integer');
  }
  const mode = typeof args.mode === 'string' ? (args.mode as 'auto' | 'steer_now' | 'queue' | 'interrupt_and_steer') : 'auto';

  const res = steerSessionInStore(store, {
    session_id: sess.session_id,
    grant,
    text,
    mode,
    expected_epoch: typeof args.expected_epoch === 'number' ? args.expected_epoch : undefined,
    force_resume_from_reconcile: args.force_resume_from_reconcile === true,
    ttl_seconds: typeof args.ttl_seconds === 'number' ? args.ttl_seconds : undefined,
    idempotency_key: idempotencyKey,
    now: new Date((opts.now ?? Date.now)()),
  });

  let driverOutcome: unknown = null;
  if (!res.idempotent_replay && !res.held_until_idle) {
    const bridge = opts.driverBridges?.get(res.session.lease_owner_target_id);
    if (bridge) {
      driverOutcome = await bridge.onSessionSteered(res.session, res.command.command_id, {
        text: String(res.command.payload.text ?? text),
        mode,
        idempotency_key: idempotencyKey,
      });
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  const fresh = store.getSession(sess.session_id) ?? res.session;
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    command_id: res.command.command_id,
    command_kind: res.command.kind,
    status: fresh.status,
    effective_status: getSessionEffectiveStatus(store, fresh),
    lease_epoch: fresh.lease_epoch,
    held_until_idle: res.held_until_idle,
    idempotent_replay: res.idempotent_replay,
    ...(driverOutcome ? { driver_outcome: driverOutcome } : {}),
  }, fresh.session_id);
}

async function handleSessionApprove(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  if (!canMutateSession(grant, true)) {
    return errResult(403, 'forbidden', 'session_approve requires explicit session:approve scope on an unbound non-agent grant');
  }
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'approve', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const approvalId = typeof args.approval_id === 'string' ? args.approval_id : '';
  const decision = args.decision === 'approve' || args.decision === 'deny' ? args.decision : null;
  const expectedSha = typeof args.expected_canonical_sha256 === 'string' ? args.expected_canonical_sha256 : '';
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : '';
  if (!approvalId || !decision || !expectedSha || !idempotencyKey) {
    return errResult(400, 'invalid_params', 'session_approve requires approval_id, decision, expected_canonical_sha256, and idempotency_key');
  }

  const resolved = resolveSessionApprovalInStore(store, {
    session_id: sess.session_id,
    approval_id: approvalId,
    decision,
    expected_canonical_sha256: expectedSha,
    grant,
    idempotency_key: idempotencyKey,
    form_values: args.form_values && typeof args.form_values === 'object' && !Array.isArray(args.form_values)
      ? (args.form_values as Record<string, unknown>)
      : undefined,
    note: typeof args.note === 'string' ? args.note : undefined,
    now: new Date((opts.now ?? Date.now)()),
  });

  if (!resolved.idempotent_replay) {
    const bridge = opts.driverBridges?.get(sess.lease_owner_target_id);
    if (bridge) {
      await bridge.onApprovalResolved(sess, resolved.command.command_id, {
        approval_id: resolved.approval.approval_id,
        native_request_id: resolved.approval.native_request_id,
        decision: resolved.approval.status === 'approved' ? 'approve' : 'deny',
        canonical_action_sha256: resolved.approval.canonical_action_sha256,
        form_values: resolved.approval.form_values ?? undefined,
        note: resolved.approval.decision_note ?? undefined,
      });
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  const fresh = store.getSession(sess.session_id) ?? sess;
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    approval_id: resolved.approval.approval_id,
    decision: resolved.approval.status,
    delivery_status: resolved.approval.delivery_status,
    command_id: resolved.command.command_id,
    effective_status: getSessionEffectiveStatus(store, fresh),
    idempotent_replay: resolved.idempotent_replay,
    auto_denied_tainted_high_risk: resolved.auto_denied_tainted_high_risk,
    taint_warning: resolved.taint_warning,
  }, fresh.session_id);
}

async function handleSessionStop(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  if (!canMutateSession(grant)) return errResult(403, 'forbidden', 'Grant lacks session:control permission');
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'control', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : '';
  if (!idempotencyKey) return errResult(400, 'invalid_params', 'session_stop requires idempotency_key');
  let mode: 'interrupt_turn' | 'stop_session' = 'stop_session';
  if (args.mode !== undefined && args.mode !== null) {
    if (args.mode !== 'interrupt_turn' && args.mode !== 'stop_session') {
      return errResult(400, 'invalid_params', 'session_stop mode must be stop_session or interrupt_turn');
    }
    mode = args.mode;
  }
  if (args.expected_epoch !== undefined && args.expected_epoch !== null && (typeof args.expected_epoch !== 'number' || !Number.isInteger(args.expected_epoch))) {
    return errResult(400, 'invalid_params', 'expected_epoch must be an integer');
  }

  const stopped = stopSessionInStore(store, {
    session_id: sess.session_id,
    grant,
    mode,
    tree: args.tree === true,
    reason: typeof args.reason === 'string' ? args.reason : undefined,
    expected_epoch: typeof args.expected_epoch === 'number' ? args.expected_epoch : undefined,
    idempotency_key: idempotencyKey,
    now: new Date(nowMs),
  });

  for (const revId of stopped.revoked_grant_ids) {
    opts.pubsub?.notifyGrantRevoked(revId);
  }
  if (!stopped.idempotent_replay && stopped.stopped_commands.length > 0) {
    for (const item of stopped.stopped_commands) {
      const targetSess = store.getSession(item.session_id);
      if (!targetSess) continue;
      const bridge = opts.driverBridges?.get(targetSess.lease_owner_target_id);
      if (bridge) {
        await bridge.onSessionStopped(
          targetSess,
          item.command_id,
          mode,
          typeof args.reason === 'string' ? args.reason : undefined,
        );
      }
      opts.pubsub?.notifySession(item.session_id);
    }
  } else {
    opts.pubsub?.notifySession(sess.session_id);
  }

  const fresh = store.getSession(sess.session_id) ?? stopped.session;
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    status: fresh.status,
    effective_status: getSessionEffectiveStatus(store, fresh),
    stopped_session_ids: stopped.stopped_session_ids,
    revoked_bound_grant_ids: stopped.revoked_grant_ids,
    ...(stopped.command ? { command_id: stopped.command.command_id } : {}),
    ...(stopped.no_op_reason ? { no_op_reason: stopped.no_op_reason } : {}),
    idempotent_replay: stopped.idempotent_replay,
  }, fresh.session_id);
}

async function handleSessionHandoff(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  if (!canMutateSession(grant)) return errResult(403, 'forbidden', 'Grant lacks session:control permission');
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'control', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const dstTargetId = typeof args.destination_target_id === 'string' ? args.destination_target_id : '';
  const expectedEpoch = typeof args.expected_epoch === 'number' ? args.expected_epoch : NaN;
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : '';
  if (!dstTargetId || !Number.isInteger(expectedEpoch) || !idempotencyKey) {
    return errResult(400, 'invalid_params', 'session_handoff requires destination_target_id, expected_epoch, and idempotency_key');
  }
  if (args.strategy !== undefined && args.strategy !== null && (typeof args.strategy !== 'string' || !VALID_HANDOFF_STRATEGIES.has(args.strategy))) {
    return errResult(400, 'invalid_params', 'session_handoff strategy must be auto, git_ref, patch_bundle, or transcript_only');
  }
  const started = startSessionHandoffInStore(store, {
    session_id: sess.session_id,
    grant,
    destination_target_id: dstTargetId,
    destination_harness: typeof args.destination_harness === 'string' ? args.destination_harness : undefined,
    destination_driver: typeof args.destination_driver === 'string' ? args.destination_driver : undefined,
    strategy: typeof args.strategy === 'string' ? (args.strategy as RelayV2HandoffStrategy) : 'auto',
    include_uncommitted: args.include_uncommitted !== false,
    force_interrupt: args.force_interrupt === true,
    allow_unverified_fork: args.allow_unverified_fork === true,
    expected_epoch: expectedEpoch,
    idempotency_key: idempotencyKey,
    now: new Date(nowMs),
  });
  if (
    started.kind === 'unverified_fork' &&
    !started.idempotent_replay &&
    started.forked_session &&
    started.fork_start_command
  ) {
    const dstBridge = opts.driverBridges?.get(started.forked_session.lease_owner_target_id);
    if (dstBridge) {
      await dstBridge.onSessionStarted(
        started.forked_session,
        started.fork_start_command.command_id,
        'Continue forked session from ' + sess.session_id,
        started.fork_start_command.idempotency_key,
      );
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  const freshFork = started.forked_session
    ? store.getSession(started.forked_session.session_id) ?? started.forked_session
    : undefined;
  if (freshFork) opts.pubsub?.notifySession(freshFork.session_id);
  return sanitizeToolOutput(store, {
    kind: started.kind,
    session_id: started.session.session_id,
    status: started.session.status,
    ...(started.handoff ? { handoff: started.handoff } : {}),
    ...(freshFork ? { forked_session: { session_id: freshFork.session_id, forked_from_session_id: freshFork.forked_from_session_id, source_quiescence: freshFork.source_quiescence, target_id: freshFork.lease_owner_target_id, status: freshFork.status } } : {}),
    idempotent_replay: started.idempotent_replay,
  }, sess.session_id);
}

function handleSessionArtifact(opts: ExecuteRelayV2ToolOpts): RelayV2ToolCallResult {
  const { store, grant, args } = opts;
  const nowMs = (opts.now ?? Date.now)();
  const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
  const auth = authorizeSessionAccess(store, grant, sessionId, 'read', nowMs);
  if (!auth.ok) return auth.result;
  const sess = auth.session;
  const artifactRef = typeof args.artifact_ref === 'string' ? args.artifact_ref : '';
  if (!artifactRef) return errResult(400, 'invalid_params', 'session_artifact requires artifact_ref');
  const part = typeof args.part === 'number' && Number.isInteger(args.part) && args.part >= 1 ? args.part : 1;
  const record = readVerifiedArtifactPartFromStore(store, sess.session_id, artifactRef, part);
  if (!record) return errResult(404, 'artifact_not_found', 'Verified artifact part not found');
  return sanitizeToolOutput(store, { ...record }, sess.session_id);
}

function mapCaughtToolError(err: unknown): RelayV2ToolCallResult {
  if (err instanceof RelayV2Error) {
    const env = renderRelayV2Error(err, defaultRelayV2RenderContext('http'));
    return { ok: false, httpStatus: err.httpStatus, error: env };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'session_not_found') return errResult(404, 'session_not_found', 'Session not found');
  if (msg === 'approval_not_found') return errResult(404, 'approval_not_found', 'Approval not found');
  if (msg.startsWith('destination_target_offline:')) {
    return errResult(404, 'target_unavailable', 'Destination target is missing or offline');
  }
  if (
    msg === 'taint_policy_violation' ||
    msg === 'tainted_approver_blocked_high_risk' ||
    msg === 'destination_target_forbidden' ||
    msg === 'destination_harness_forbidden' ||
    msg === 'destination_driver_forbidden' ||
    msg === 'destination_worker_grant_invalid'
  ) {
    return errResult(403, msg, 'Operation refused by Relay v2 security policy (' + msg + ')');
  }
  if (msg.includes('is not authorized for target')) {
    return errResult(403, 'target_not_allowed', 'Grant is not authorized for the requested target');
  }
  if (msg.includes('is not authorized for harness')) {
    return errResult(403, 'harness_not_allowed', 'Grant is not authorized for the requested harness');
  }
  if (msg.includes('worker grant is revoked or expired') || msg.includes('worker grant does not permit driver')) {
    return errResult(403, 'worker_grant_forbidden', 'Target worker grant is revoked, expired, or does not permit the requested driver');
  }
  if (msg === 'destination_driver_or_harness_unsupported' || msg.includes('does not advertise driver') || msg.includes('does not advertise harness')) {
    return errResult(400, 'target_capability_unsupported', 'Target does not advertise the requested harness or driver');
  }
  if (msg === 'Invalid pagination cursor' || msg === 'form_schema_sha256_mismatch') {
    return errResult(400, 'invalid_params', msg);
  }
  if (
    msg === 'canonical_action_sha256_mismatch' ||
    msg.startsWith('approval_already_resolved') ||
    msg === 'approval_expired' ||
    msg === 'session_terminal' ||
    msg === 'session_stopping' ||
    msg === 'handoff_in_progress' ||
    msg === 'session_starting' ||
    msg === 'no_active_turn' ||
    msg === 'session_running_requires_force_interrupt' ||
    msg === 'reconciling_requires_unverified_fork_transcript_only' ||
    msg.startsWith('cannot_interrupt_in_status')
  ) {
    return errResult(409, msg, 'Session state conflict: ' + msg);
  }
  return errResult(500, 'internal_error', 'Internal Relay v2 error');
}

export async function executeRelayV2Tool(opts: ExecuteRelayV2ToolOpts): Promise<RelayV2ToolCallResult> {
  if (opts.grant.role === 'worker') {
    return errResult(403, 'forbidden', 'Worker grants cannot invoke Session Control MCP tools');
  }
  try {
    switch (opts.toolName) {
      case 'session_capabilities': return handleCapabilities(opts);
      case 'session_start': return await handleSessionStart(opts);
      case 'session_list': return handleSessionList(opts);
      case 'session_status': return handleSessionStatus(opts);
      case 'session_tail': return await handleSessionTail(opts);
      case 'session_steer': return await handleSessionSteer(opts);
      case 'session_approve': return await handleSessionApprove(opts);
      case 'session_stop': return await handleSessionStop(opts);
      case 'session_handoff': return await handleSessionHandoff(opts);
      case 'session_artifact': return handleSessionArtifact(opts);
    }
  } catch (err) {
    return mapCaughtToolError(err);
  }
}
