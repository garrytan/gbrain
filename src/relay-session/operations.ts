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
import { enforceBoundSessionGrantIsolation } from './quarantine.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import {
  computeSessionStartRequestHash,
  enqueueStartCommandInStore,
  getActiveHandoffForSession,
  getApprovalById,
  getPendingApprovalRecords,
  getSessionEffectiveStatus,
  listSessionsFromStore,
  mintBoundSessionObserverGrant,
  readVerifiedArtifactPartFromStore,
  reconcileExpiredHandoff,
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

import {
  RELAY_V2_SESSION_SCOPED_TOOLS,
  RELAY_V2_SESSIONLESS_TOOLS,
  RELAY_V2_TOOL_DEFINITIONS,
  isRelayV2ToolName,
  type RelayV2ToolAnnotations,
  type RelayV2ToolDefinition,
  type RelayV2ToolName,
} from './tool-definitions.ts';
export {
  RELAY_V2_SESSION_SCOPED_TOOLS,
  RELAY_V2_SESSIONLESS_TOOLS,
  RELAY_V2_TOOL_DEFINITIONS,
  isRelayV2ToolName,
  type RelayV2ToolAnnotations,
  type RelayV2ToolDefinition,
  type RelayV2ToolName,
};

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
  private readonly targetListeners = new Map<string, Set<() => void>>();
  private readonly mailboxListeners = new Map<string, Set<() => void>>();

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

  subscribeTarget(targetId: string, cb: () => void): () => void {
    let set = this.targetListeners.get(targetId);
    if (!set) {
      set = new Set();
      this.targetListeners.set(targetId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.targetListeners.delete(targetId);
    };
  }

  notifyTarget(targetId: string): void {
    const set = this.targetListeners.get(targetId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch { // silent-read-ok: individual target wake listener error must not break fanout
      }
    }
  }

  subscribeMailboxPrincipal(principalId: string, cb: () => void): () => void {
    let set = this.mailboxListeners.get(principalId);
    if (!set) {
      set = new Set();
      this.mailboxListeners.set(principalId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.mailboxListeners.delete(principalId);
    };
  }

  notifyMailboxPrincipal(principalId: string): void {
    const set = this.mailboxListeners.get(principalId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch { // silent-read-ok: individual mailbox wake listener error must not break fanout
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
  /** Ephemeral in-memory map (command_id -> plaintext bound_session_id observer token) delivered on /worker/pull and scrubbed on /worker/ack. Never written to SQLite. */
  ephemeralInjectedTokens?: Map<string, string>;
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
  if (grant.bound_session_id !== null || grant.taint_flags.includes('agent_in_session')) {
    const iso = enforceBoundSessionGrantIsolation(grant, sess, surface, nowMs);
    if (!iso.allowed) {
      return { ok: false, result: errResult(iso.status, iso.status === 404 ? 'session_not_found' : 'forbidden', iso.reason) };
    }
    return { ok: true, session: sess };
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

const COMMAND_LEASE_STALE_MS = 60_000;
const TARGET_STALE_HEARTBEAT_MS = 60_000;

function claimQueuedCommand(
  store: RelayV2Store,
  commandId: string,
  nowMs: number,
  fence?: { targetId?: string; expectedEpoch?: number },
): boolean {
  const nowIso = new Date(nowMs).toISOString();
  const staleIso = new Date(nowMs - COMMAND_LEASE_STALE_MS).toISOString();
  return store.runInImmediateTx(() => {
    // Only steer, resume, and handoff_export carry a delivery-deadline TTL; accepted start, approve, and stop commands must remain redeliverable so sessions cannot strand.
    store
      .prepareStatement(
        "UPDATE relay_v2_commands SET status = 'expired', updated_at = ? WHERE command_id = ? AND kind IN ('steer', 'resume', 'handoff_export') AND status IN ('queued', 'leased') AND expires_at <= ?",
      )
      .run(nowIso, commandId, nowIso);
    const clauses = [
      'command_id = ?',
      "(status = 'queued' OR (status = 'leased' AND updated_at <= ?))",
      "(kind NOT IN ('steer', 'resume', 'handoff_export') OR expires_at > ?)",
    ];
    const params: Array<string | number> = [nowIso, commandId, staleIso, nowIso];
    if (fence?.targetId !== undefined) {
      clauses.push('target_id = ?');
      params.push(fence.targetId);
    }
    if (fence?.expectedEpoch !== undefined) {
      clauses.push('(expected_epoch IS NULL OR expected_epoch = ?)');
      params.push(fence.expectedEpoch);
    }
    const res = store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'leased', updated_at = ? WHERE " + clauses.join(' AND '))
      .run(...params);
    return res.changes === 1;
  });
}

function releaseLeasedCommand(store: RelayV2Store, commandId: string, nowIso: string): void {
  store
    .prepareStatement("UPDATE relay_v2_commands SET status = 'queued', updated_at = ? WHERE command_id = ? AND status = 'leased'")
    .run(nowIso, commandId);
}

function isTargetFreshForRouting(
  target: RelayV2TargetRecord,
  nowMs: number,
  driverBridges?: ReadonlyMap<string, RelayV2DriverExecutionBridge>,
): boolean {
  if (driverBridges?.has(target.target_id)) return true;
  const seenMs = Date.parse(target.last_seen_at);
  return Number.isFinite(seenMs) && nowMs - seenMs <= TARGET_STALE_HEARTBEAT_MS;
}

function extractCommandInjectedGrantId(payloadJson: string | null | undefined): string | null {
  if (!payloadJson) return null;
  try {
    const parsed = JSON.parse(payloadJson) as { injected_grant_id?: unknown };
    return typeof parsed.injected_grant_id === 'string' && parsed.injected_grant_id.length > 0
      ? parsed.injected_grant_id
      : null;
  } catch { // silent-read-ok: malformed payload falls back to null
    return null;
  }
}

function setCommandInjectedGrantId(store: RelayV2Store, commandId: string, grantId: string, nowIso: string): void {
  const row = store
    .prepareStatement('SELECT payload_json FROM relay_v2_commands WHERE command_id = ?')
    .get(commandId) as { payload_json: string } | null;
  if (!row) return;
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch { // silent-read-ok: overwrite malformed JSON safely
  }
  payload.injected_grant_id = grantId;
  payload.has_injected_observer_grant = true;
  store
    .prepareStatement('UPDATE relay_v2_commands SET payload_json = ?, updated_at = ? WHERE command_id = ?')
    .run(JSON.stringify(payload), nowIso, commandId);
}

function buildSanitizedForkTranscriptPrompt(store: RelayV2Store, sourceSessionId: string): string {
  const tailRows = store
    .prepareStatement(
      `SELECT seq, kind, payload_json, redacted
       FROM relay_v2_session_events
       WHERE session_id = ? AND redacted = 0 AND payload_json IS NOT NULL
       ORDER BY seq DESC
       LIMIT 200`,
    )
    .all(sourceSessionId) as Array<{ seq: number; kind: string; payload_json: string | null; redacted: number }>;
  const sanOpts = store.getSanitizeOptsForSession(sourceSessionId);
  const newestFirstLines: string[] = [];
  let charBudget = 0;
  for (const ev of tailRows) {
    if (ev.redacted || ev.payload_json === null) continue;
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(ev.payload_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch { // silent-read-ok: skip unparseable event payload
    }
    if (!payload) continue;
    let snippet: string | null = null;
    if (ev.kind === 'message.complete' && typeof payload.text === 'string') {
      snippet = '[message] ' + payload.text;
    } else if (ev.kind === 'message.delta' && (typeof payload.delta === 'string' || typeof payload.text === 'string')) {
      snippet = '[delta] ' + String(payload.delta ?? payload.text);
    } else if (ev.kind === 'plan.update') {
      snippet = '[plan] ' + JSON.stringify(payload);
    } else if (ev.kind === 'notice' && typeof payload.message === 'string') {
      snippet = '[notice] ' + payload.message;
    }
    if (!snippet) continue;
    const san = relayV2Sanitize(snippet, sanOpts);
    if (!san.ok || typeof san.value !== 'string') continue;
    const trimmed = san.value.slice(0, 1024);
    if (charBudget + trimmed.length > 8192) break;
    newestFirstLines.push(trimmed);
    charBudget += trimmed.length;
  }
  if (newestFirstLines.length === 0) {
    return 'Continue forked session from ' + sourceSessionId + ' (no prior transcript events)';
  }
  newestFirstLines.reverse();
  return (
    'Continue forked session from ' +
    sourceSessionId +
    '. Sanitized transcript excerpt:\n' +
    newestFirstLines.join('\n')
  );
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

async function replayExistingSessionStart(
  opts: ExecuteRelayV2ToolOpts,
  ctx: {
    existingRow: Record<string, unknown>;
    idempotencyKey: string;
    requestHash: string;
    cleanPrompt: string;
    mcpProfile: string | undefined;
    now: Date;
    nowMs: number;
    nowIso: string;
  },
): Promise<RelayV2ToolCallResult> {
  const { store, grant } = opts;
  const { existingRow, idempotencyKey, requestHash, cleanPrompt, mcpProfile, now, nowMs, nowIso } = ctx;
  const existingSess = mapSessionRow(existingRow);
  const replayAuth = authorizeSessionAccess(store, grant, existingSess.session_id, 'control', nowMs);
  if (!replayAuth.ok) return replayAuth.result;
  if (existingSess.request_hash !== requestHash) {
    throw relayIdempotencyConflictError(idempotencyKey);
  }
  let retryGrantId: string | undefined;
  if (existingSess.status === 'starting') {
    let cmdRow = store
      .prepareStatement('SELECT command_id, status, payload_json FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
      .get(existingSess.session_id, 'start:' + idempotencyKey) as { command_id: string; status: string; payload_json: string } | null;
    if (!cmdRow) {
      const recovered = enqueueStartCommandInStore(store, {
        session: existingSess,
        grant,
        prompt: cleanPrompt,
        idempotency_key: idempotencyKey,
        mcp_passthrough_profile: mcpProfile,
        now,
      });
      cmdRow = { command_id: recovered.command_id, status: recovered.status, payload_json: JSON.stringify(recovered.payload) };
    }
    const bridge = opts.driverBridges?.get(existingSess.lease_owner_target_id);
    if (cmdRow && bridge && claimQueuedCommand(store, cmdRow.command_id, nowMs)) {
      let retryToken: string | undefined;
      if (mcpProfile) {
        const prevInjectedId = extractCommandInjectedGrantId(cmdRow.payload_json);
        if (prevInjectedId) {
          store
            .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
            .run(nowIso, prevInjectedId);
        }
        const minted = mintBoundSessionObserverGrant(store, {
          session_id: existingSess.session_id,
          owner_principal_id: grant.principal_id,
          target_id: existingSess.lease_owner_target_id,
          harness_id: existingSess.harness_id,
          now,
        });
        retryGrantId = minted.grant.grant_id;
        retryToken = minted.token;
        setCommandInjectedGrantId(store, cmdRow.command_id, retryGrantId, nowIso);
      }
      try {
        await bridge.onSessionStarted(existingSess, cmdRow.command_id, cleanPrompt, idempotencyKey, {
          mcp_passthrough_profile: mcpProfile,
          injected_relay_grant_token: retryToken,
        });
      } catch (err) {
        if (retryGrantId) {
          store
            .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
            .run(new Date().toISOString(), retryGrantId);
        }
        releaseLeasedCommand(store, cmdRow.command_id, new Date().toISOString());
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

/**
 * The `workspace` options nothing downstream reads. A worker runs the harness in the root of the registered checkout on
 * the branch it has; only an in-process driver is handed a branch and a folder, and no target makes a worktree.
 */
function unappliedWorkspaceOptions(workspace: Record<string, unknown>, inProcessDriver: boolean): string[] {
  const applied = inProcessDriver ? ['repo_handle', 'branch', 'rel_subdir', 'relative_subdir'] : ['repo_handle'];
  return Object.entries(workspace)
    .filter(([name, value]) => !applied.includes(name) && value !== undefined && value !== null && value !== false && !(typeof value === 'string' && !value.trim()))
    .map(([name]) => name);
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
    return replayExistingSessionStart(opts, {
      existingRow,
      idempotencyKey,
      requestHash,
      cleanPrompt,
      mcpProfile,
      now,
      nowMs,
      nowIso,
    });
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
      if (!isTargetFreshForRouting(t, nowMs, opts.driverBridges)) return false;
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

  const matchedHarnessDriver = target.drivers
    .filter((d) => d && typeof d === 'object' && !Array.isArray(d) && (d as { harness_id?: unknown }).harness_id === harness)
    .map((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id']))
    .find((x): x is string => x !== null);
  const driverId =
    requestedDriverId ??
    matchedHarnessDriver ??
    target.drivers.map((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id'])).find((x): x is string => x !== null) ??
    'mock';
  const advertisesDriver = target.drivers.some(
    (d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id']) === driverId,
  );
  if (!advertisesDriver) {
    return errResult(400, 'target_capability_unsupported', 'Target does not advertise driver ' + driverId);
  }
  const unapplied = unappliedWorkspaceOptions(wsObj, opts.driverBridges?.has(target.target_id) === true);
  if (unapplied.length > 0) {
    return errResult(
      400,
      'target_capability_unsupported',
      `Target ${target.target_id} cannot apply workspace ${unapplied.join(', ')}; no session was started. ` +
        'On that machine, register the folder or worktree you want with `gbrain relay worker repo add <handle> <path>`, then pass only that repo_handle.',
    );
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

  if (created.idempotent_replay) {
    const concurrentReplayAuth = authorizeSessionAccess(store, grant, created.session.session_id, 'control', nowMs);
    if (!concurrentReplayAuth.ok) return concurrentReplayAuth.result;
  }

  const bridge = opts.driverBridges?.get(created.session.lease_owner_target_id);
  let injectedGrantId: string | undefined;
  let injectedToken: string | undefined;
  if (!created.idempotent_replay && mcpProfile && (bridge || opts.ephemeralInjectedTokens)) {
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
    injected_grant_id: injectedGrantId,
    mcp_passthrough_profile: mcpProfile,
    now,
  });
  if (!bridge && injectedToken && opts.ephemeralInjectedTokens) {
    opts.ephemeralInjectedTokens.set(startCmd.command_id, injectedToken);
  }

  if (!created.idempotent_replay && bridge && claimQueuedCommand(store, startCmd.command_id, nowMs)) {
    try {
      await bridge.onSessionStarted(created.session, startCmd.command_id, cleanPrompt, idempotencyKey, {
        mcp_passthrough_profile: mcpProfile,
        injected_relay_grant_token: injectedToken,
      });
    } catch (err) {
      if (injectedGrantId) {
        store
          .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
          .run(new Date().toISOString(), injectedGrantId);
      }
      releaseLeasedCommand(store, startCmd.command_id, new Date().toISOString());
      throw err;
    }
  }
  opts.pubsub?.notifySession(created.session.session_id);
  opts.pubsub?.notifyTarget(created.session.lease_owner_target_id);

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
  if (auth.session.status === 'handing_off') {
    reconcileExpiredHandoff(store, auth.session.session_id, nowIso);
  }
  const sess = store.getSession(auth.session.session_id) ?? auth.session;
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

  if (waitMs > 0 && page.events.length === 0 && !page.raw.truncated && !page.hasMore) {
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
        if (page.events.length > 0 || page.raw.truncated || page.hasMore) break;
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
  const steerNowMs = (opts.now ?? Date.now)();
  const liveBeforeSteer = store.getSession(sess.session_id) ?? res.session;
  const shouldDispatchNow = !res.held_until_idle || liveBeforeSteer.status === 'idle';
  if (shouldDispatchNow) {
    const bridge = opts.driverBridges?.get(liveBeforeSteer.lease_owner_target_id);
    if (
      bridge &&
      claimQueuedCommand(store, res.command.command_id, steerNowMs, {
        targetId: liveBeforeSteer.lease_owner_target_id,
        expectedEpoch: liveBeforeSteer.lease_epoch,
      })
    ) {
      try {
        driverOutcome = await bridge.onSessionSteered(liveBeforeSteer, res.command.command_id, {
          text: String(res.command.payload.text ?? text),
          mode,
          idempotency_key: idempotencyKey,
        });
      } catch (err) {
        releaseLeasedCommand(store, res.command.command_id, new Date().toISOString());
        throw err;
      }
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  opts.pubsub?.notifyTarget(liveBeforeSteer.lease_owner_target_id);
  const fresh = store.getSession(sess.session_id) ?? res.session;
  const cmdAfterRow = store
    .prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?')
    .get(res.command.command_id) as { status: string } | null;
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    command_id: res.command.command_id,
    command_kind: res.command.kind,
    command_status: cmdAfterRow?.status ?? res.command.status,
    status: fresh.status,
    effective_status: getSessionEffectiveStatus(store, fresh),
    lease_epoch: fresh.lease_epoch,
    held_until_idle: res.held_until_idle && cmdAfterRow?.status === 'queued',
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

  const approveBridge = opts.driverBridges?.get(sess.lease_owner_target_id);
  if (approveBridge && claimQueuedCommand(store, resolved.command.command_id, nowMs)) {
    try {
      await approveBridge.onApprovalResolved(sess, resolved.command.command_id, {
        approval_id: resolved.approval.approval_id,
        native_request_id: resolved.approval.native_request_id,
        decision: resolved.approval.status === 'approved' ? 'approve' : 'deny',
        canonical_action_sha256: resolved.approval.canonical_action_sha256,
        form_values: resolved.approval.form_values ?? undefined,
        note: resolved.approval.decision_note ?? undefined,
      });
    } catch (err) {
      releaseLeasedCommand(store, resolved.command.command_id, new Date().toISOString());
      throw err;
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  opts.pubsub?.notifyTarget(sess.lease_owner_target_id);
  const fresh = store.getSession(sess.session_id) ?? sess;
  const freshApproval = getApprovalById(store, resolved.approval.approval_id) ?? resolved.approval;
  return sanitizeToolOutput(store, {
    session_id: fresh.session_id,
    approval_id: freshApproval.approval_id,
    decision: freshApproval.status,
    delivery_status: freshApproval.delivery_status,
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
  if (stopped.stopped_commands.length > 0) {
    for (const item of stopped.stopped_commands) {
      const targetSess = store.getSession(item.session_id);
      if (!targetSess) continue;
      const bridge = opts.driverBridges?.get(targetSess.lease_owner_target_id);
      if (bridge && claimQueuedCommand(store, item.command_id, nowMs)) {
        try {
          await bridge.onSessionStopped(
            targetSess,
            item.command_id,
            mode,
            typeof args.reason === 'string' ? args.reason : undefined,
          );
        } catch (err) {
          releaseLeasedCommand(store, item.command_id, new Date().toISOString());
          throw err;
        }
      }
      opts.pubsub?.notifySession(item.session_id);
      opts.pubsub?.notifyTarget(targetSess.lease_owner_target_id);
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
  const transcriptSummary = buildSanitizedForkTranscriptPrompt(store, sess.session_id);
  const forkPrompt =
    args.allow_unverified_fork === true && args.strategy === 'transcript_only'
      ? transcriptSummary
      : undefined;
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
    allow_sensitive_config_files: args.allow_sensitive_config_files === true,
    expected_epoch: expectedEpoch,
    idempotency_key: idempotencyKey,
    fork_prompt: forkPrompt,
    transcript_summary: transcriptSummary,
    now: new Date(nowMs),
  });
  if (
    started.kind === 'unverified_fork' &&
    started.forked_session &&
    started.fork_start_command
  ) {
    const dstBridge = opts.driverBridges?.get(started.forked_session.lease_owner_target_id);
    if (dstBridge && claimQueuedCommand(store, started.fork_start_command.command_id, nowMs)) {
      const promptToSend =
        typeof started.fork_start_command.payload.prompt === 'string' && started.fork_start_command.payload.prompt.length > 0
          ? started.fork_start_command.payload.prompt
          : forkPrompt ?? 'Continue forked session from ' + sess.session_id;
      try {
        await dstBridge.onSessionStarted(
          started.forked_session,
          started.fork_start_command.command_id,
          promptToSend,
          started.fork_start_command.idempotency_key,
        );
      } catch (err) {
        releaseLeasedCommand(store, started.fork_start_command.command_id, new Date().toISOString());
        throw err;
      }
    }
  }
  opts.pubsub?.notifySession(sess.session_id);
  opts.pubsub?.notifyTarget(sess.lease_owner_target_id);
  if (started.forked_session) opts.pubsub?.notifyTarget(started.forked_session.lease_owner_target_id);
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
  if (opts.grant.role === 'worker' || opts.grant.role === 'peer') {
    return errResult(
      403,
      'forbidden',
      opts.grant.role === 'peer'
        ? 'Peer grants cannot invoke Session Control MCP tools'
        : 'Worker grants cannot invoke Session Control MCP tools',
    );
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
