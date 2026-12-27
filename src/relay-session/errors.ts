/**
 * Engine-free AGENT_OPERATOR_v1 error envelope builder for Agent Relay v2.
 *
 * Intentionally does NOT import src/core/agent-output.ts (which transitively
 * loads postgres-engine). Matches the exact AgentEnvelope wire contract and
 * deriveNext() decision table from src/core/agent-output.ts so CLI --json,
 * MCP tool errors, and HTTP responses share one canonical operator contract.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION } from '../version.ts';

export const RELAY_V2_CONTRACT_VERSION = 1 as const;

export type RelayV2Effect = 'paid' | 'destructive' | 'credentials' | 'egress' | 'persistent_install';
export type RelayV2Actor = 'agent' | 'user' | 'host_admin' | 'provider';
export type RelayV2Next = 'run' | 'ask_user' | 'tell_user_to_run' | 'wait' | 'report';
export type RelayV2Transport = 'cli' | 'stdio' | 'http';
export type RelayV2ErrorClass = 'caller' | 'consent' | 'retryable' | 'unavailable' | 'server' | 'host_only';

export type RelayV2ErrorCode =
  | 'relay_idempotency_conflict'
  | 'relay_epoch_mismatch'
  | 'relay_session_awaiting_approval'
  | 'relay_steer_now_unsupported'
  | 'relay_turn_already_ended'
  | 'relay_session_reconciling'
  | 'relay_target_missing_base_commit'
  | 'relay_target_cannot_enforce_approvals'
  | 'relay_secret_blocked'
  | 'relay_driver_version_incompatible'
  | 'relay_quota_exceeded'
  | 'relay_canary_required'
  | 'relay_store_security_error'
  | 'relay_mailbox_e2ee_required'
  | 'relay_mailbox_route_forbidden'
  | 'relay_mailbox_lease_conflict'
  | 'relay_mailbox_e2ee_invalid';

export interface RelayV2McpCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface RelayV2ActionInput {
  name: string;
  how: string;
}

export interface RelayV2Action {
  ask_user?: true;
  argv?: string[];
  mcp?: RelayV2McpCall;
  consent: RelayV2Effect[];
  actor: RelayV2Actor;
  why: string;
  user_message?: string;
  verify?: { argv?: string[]; mcp?: RelayV2McpCall };
  docs?: string;
  requires_exclusive: boolean;
  inputs?: RelayV2ActionInput[];
  then?: RelayV2Action;
}

export interface RelayV2RenderedAction extends Omit<RelayV2Action, 'then' | 'docs' | 'ask_user'> {
  command?: string;
  next: RelayV2Next;
  docs?: string;
  then?: RelayV2RenderedAction;
}

export interface RelayV2AgentEnvelope {
  error: string;
  code: RelayV2ErrorCode;
  reason?: string;
  message: string;
  suggestion: string;
  why?: string;
  fix?: RelayV2RenderedAction;
  docs: string;
  docs_cmd: string[];
  class: RelayV2ErrorClass;
  retryable: boolean;
  not_admitted?: true;
  contract_version: 1;
  detail?: string;
}

export interface RelayV2RenderContext {
  transport: RelayV2Transport;
  isCallable(toolName: string, args?: Record<string, unknown>): boolean;
  preapproved(effects: RelayV2Effect[]): boolean;
}

export function defaultRelayV2RenderContext(transport: RelayV2Transport = 'http'): RelayV2RenderContext {
  return {
    transport,
    isCallable: (toolName: string) => transport !== 'cli' && toolName.startsWith('session_'),
    preapproved: () => false,
  };
}

const MARKER_RE = /\[(\/?)(AGENT|SHOW USER|gbrain notice)/gi;
const MAX_INLINE = 2_000;
const SAFE_SHELL = /^[A-Za-z0-9_@%+=:,./-]+$/;
const REPO_BLOB = 'https://github.com/garrytan/gbrain/blob';

export function relayV2InertText(value: string, max: number = MAX_INLINE): string {
  const flat = value.replace(/\r\n|\r|\n|\u2028|\u2029/g, ' ').replace(MARKER_RE, '($1$2');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function relayV2ShellQuote(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (arg === '') return "''";
      if (SAFE_SHELL.test(arg)) return arg;
      return `'${relayV2InertText(arg).replace(/'/g, `'\\''`)}'`;
    })
    .join(' ');
}

function relayV2DocsUrl(anchor: string): string {
  if (/^https?:\/\//.test(anchor)) return anchor;
  const clean = anchor.replace(/^\.?\//, '');
  const root = join(import.meta.dir, '..', '..');
  const ref = existsSync(join(root, '.git')) ? 'master' : `v${VERSION}`;
  return `${REPO_BLOB}/${ref}/${clean}`;
}

/** Exact match for live deriveNext() in src/core/agent-output.ts. */
export function deriveRelayV2Next(a: RelayV2Action, ctx: RelayV2RenderContext): RelayV2Next {
  if (a.ask_user) return 'ask_user';
  const callableMcp = a.mcp !== undefined && ctx.isCallable(a.mcp.tool, a.mcp.arguments);
  const mcpOnlyOnCli = ctx.transport === 'cli' && !a.argv?.length && a.mcp !== undefined && !callableMcp;
  if (!a.argv?.length && !callableMcp && !mcpOnlyOnCli) return 'report';
  if (a.actor === 'provider') return 'wait';
  if (a.actor === 'user' || a.actor === 'host_admin' || mcpOnlyOnCli) return 'tell_user_to_run';
  if (ctx.transport !== 'cli' && !callableMcp) return 'tell_user_to_run';
  if (a.consent.length > 0 && (a.consent.includes('destructive') || !ctx.preapproved(a.consent))) return 'ask_user';
  return 'run';
}

export function renderRelayV2Action(a: RelayV2Action, ctx: RelayV2RenderContext): RelayV2RenderedAction {
  const callable = a.mcp && ctx.isCallable(a.mcp.tool, a.mcp.arguments) ? a.mcp : undefined;
  const cliOnlyOnMcp = ctx.transport !== 'cli' && !callable && a.actor === 'agent' && !!a.argv?.length;
  const relay = ctx.transport === 'cli' && !callable && !a.argv?.length && a.mcp ? a.mcp : undefined;
  const mcp = callable ?? relay;
  const actor: RelayV2Actor = cliOnlyOnMcp
    ? (ctx.transport === 'http' ? 'host_admin' : 'user')
    : relay && a.actor === 'agent'
      ? 'user'
      : a.actor;
  const effective: RelayV2Action = { ...a, mcp, actor };
  const userMessage =
    a.user_message ??
    (relay ? `Call the ${relay.tool} tool over MCP with ${JSON.stringify(relay.arguments)}; this command line cannot call it.` : undefined);
  const verifyMcp = a.verify?.mcp && ctx.isCallable(a.verify.mcp.tool, a.verify.mcp.arguments) ? a.verify.mcp : undefined;
  const verify =
    a.verify && (a.verify.argv || verifyMcp)
      ? { ...(a.verify.argv ? { argv: a.verify.argv } : {}), ...(verifyMcp ? { mcp: verifyMcp } : {}) }
      : undefined;

  return {
    ...(a.argv ? { argv: a.argv, command: relayV2ShellQuote(a.argv) } : {}),
    ...(mcp ? { mcp } : {}),
    consent: a.consent,
    actor,
    next: deriveRelayV2Next(effective, ctx),
    why: relayV2InertText(a.why),
    ...(userMessage !== undefined ? { user_message: relayV2InertText(userMessage) } : {}),
    ...(verify ? { verify } : {}),
    ...(a.docs ? { docs: relayV2DocsUrl(a.docs) } : {}),
    requires_exclusive: a.requires_exclusive,
    ...(a.inputs?.length ? { inputs: a.inputs } : {}),
    ...(a.then ? { then: renderRelayV2Action(a.then, ctx) } : {}),
  };
}

export interface RelayV2ErrorOptions {
  code: RelayV2ErrorCode;
  errorClass: RelayV2ErrorClass;
  message: string;
  suggestion: string;
  why?: string;
  reason?: string;
  detail?: string;
  retryable?: boolean;
  notAdmitted?: true;
  httpStatus?: number;
  fix?: RelayV2Action;
  docs?: string;
}

export class RelayV2Error extends Error {
  readonly code: RelayV2ErrorCode;
  readonly errorClass: RelayV2ErrorClass;
  readonly suggestion: string;
  readonly why?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly retryable: boolean;
  readonly notAdmitted?: true;
  readonly httpStatus: number;
  readonly fix?: RelayV2Action;
  readonly docs: string;

  constructor(opts: RelayV2ErrorOptions) {
    super(opts.message);
    this.name = 'RelayV2Error';
    this.code = opts.code;
    this.errorClass = opts.errorClass;
    this.suggestion = opts.suggestion;
    this.why = opts.why;
    this.reason = opts.reason;
    this.detail = opts.detail;
    this.retryable = opts.retryable ?? opts.errorClass === 'retryable';
    this.notAdmitted = opts.notAdmitted;
    this.httpStatus = opts.httpStatus ?? (opts.errorClass === 'retryable' ? 409 : opts.errorClass === 'caller' ? 400 : 403);
    this.fix = opts.fix;
    this.docs = opts.docs ?? `docs/guides/error-codes.md#${opts.code}`;
  }
}

export function renderRelayV2Error(
  err: RelayV2Error,
  ctx: RelayV2RenderContext = defaultRelayV2RenderContext('http'),
): RelayV2AgentEnvelope {
  return {
    error: err.code,
    code: err.code,
    ...(err.reason ? { reason: err.reason } : {}),
    message: relayV2InertText(err.message),
    suggestion: relayV2InertText(err.suggestion),
    ...(err.why ? { why: relayV2InertText(err.why) } : {}),
    ...(err.fix ? { fix: renderRelayV2Action(err.fix, ctx) } : {}),
    docs: relayV2DocsUrl(err.docs),
    docs_cmd: ['gbrain', 'errors', err.code],
    class: err.errorClass,
    retryable: err.retryable,
    ...(err.notAdmitted ? { not_admitted: true as const } : {}),
    contract_version: RELAY_V2_CONTRACT_VERSION,
    ...(err.detail ? { detail: relayV2InertText(err.detail) } : {}),
  };
}

export function relayIdempotencyConflictError(idempotencyKey: string, reason = 'payload_mismatch'): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_idempotency_conflict',
    errorClass: 'caller',
    reason,
    message: 'A different request payload was submitted under an existing idempotency key; nothing was admitted.',
    why: 'Idempotency keys guarantee at-most-once execution for one canonical payload and reject conflicting reuses.',
    suggestion: 'Inspect the prior result or generate a fresh idempotency key for the new request.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 409,
    detail: `idempotency_key=${relayV2InertText(idempotencyKey, 128)}`,
    fix: {
      consent: [],
      actor: 'agent',
      why: 'No mutation was admitted because the idempotency key already belongs to a different payload.',
      requires_exclusive: false,
    },
  });
}

export function relayEpochMismatchError(sessionId: string, expectedEpoch: number, actualEpoch: number): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_epoch_mismatch',
    errorClass: 'retryable',
    message: `Session lease epoch changed (expected ${expectedEpoch}, current ${actualEpoch}).`,
    why: 'Epoch fencing prevents stale commands from acting after a handoff or worker restart.',
    suggestion: 'Read the latest session status to fetch the current lease epoch before retrying.',
    retryable: true,
    httpStatus: 409,
    detail: `expected_epoch=${expectedEpoch} current_epoch=${actualEpoch}`,
    fix: {
      mcp: { tool: 'session_status', arguments: { session_id: sessionId } },
      verify: { mcp: { tool: 'session_status', arguments: { session_id: sessionId } } },
      consent: [],
      actor: 'agent',
      why: 'Refresh the session lease epoch before reissuing the control command.',
      requires_exclusive: false,
    },
  });
}

export function relaySessionAwaitingApprovalError(
  sessionId: string,
  approvalId: string,
  displayTitle: string,
): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_session_awaiting_approval',
    errorClass: 'consent',
    message: 'The session has a pending approval and cannot accept steering until the approval is resolved.',
    why: 'Pending approvals gate sensitive tool calls and must be explicitly approved or denied.',
    suggestion: 'Ask the user to approve or deny the pending action before steering the session.',
    retryable: false,
    httpStatus: 409,
    fix: {
      ask_user: true,
      mcp: { tool: 'session_approve', arguments: { session_id: sessionId, approval_id: approvalId } },
      consent: ['destructive'],
      actor: 'user',
      why: 'A human approver must resolve the pending action before the session can proceed.',
      user_message: `Pending approval ${approvalId}: ${displayTitle}. Approve or deny it to continue.`,
      requires_exclusive: false,
    },
  });
}

export function relaySteerModeError(
  code: 'relay_steer_now_unsupported' | 'relay_turn_already_ended',
  sessionId: string,
): RelayV2Error {
  const isEnded = code === 'relay_turn_already_ended';
  return new RelayV2Error({
    code,
    errorClass: 'consent',
    message: isEnded
      ? 'The active turn already ended before strict steer_now could attach.'
      : 'This harness driver does not support proven mid-turn steer_now.',
    why: 'Relay v2 never silently converts strict steer_now into an interrupt.',
    suggestion: 'Ask the user whether to submit the prompt with mode queue or auto instead.',
    retryable: false,
    httpStatus: 409,
    fix: {
      ask_user: true,
      mcp: { tool: 'session_steer', arguments: { session_id: sessionId, mode: 'auto' } },
      consent: [],
      actor: 'user',
      why: 'Confirm whether to queue the prompt or start a new turn rather than interrupting.',
      user_message: 'Strict mid-turn steer was not possible. Retry with mode "queue" or "auto"?',
      requires_exclusive: false,
    },
  });
}

export function relaySessionReconcilingError(sessionId: string, retryAfterMs = 5000): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_session_reconciling',
    errorClass: 'retryable',
    message: 'The session is reconciling after a worker disconnect or lease expiry.',
    why: 'Core waits for worker reconciliation before accepting new commands so execution does not double-run.',
    suggestion: 'Wait briefly and poll session status until reconciliation completes.',
    retryable: true,
    httpStatus: 503,
    detail: `retry_after_ms=${retryAfterMs}`,
    fix: {
      mcp: { tool: 'session_status', arguments: { session_id: sessionId } },
      verify: { mcp: { tool: 'session_status', arguments: { session_id: sessionId } } },
      consent: [],
      actor: 'provider',
      why: 'Wait for worker lease reconciliation to settle.',
      requires_exclusive: false,
    },
  });
}

export function relayTargetMissingBaseCommitError(remote = 'origin', branch?: string): RelayV2Error {
  const argv = branch ? ['git', 'push', remote, branch] : ['git', 'push', remote, 'HEAD'];
  return new RelayV2Error({
    code: 'relay_target_missing_base_commit',
    errorClass: 'host_only',
    message: 'The destination target does not have the source base commit reachable on the remote.',
    why: 'Workspace handoff requires the base commit on the configured git remote before applying dirty edits.',
    suggestion: 'Push the base branch to the remote on the source machine, or retry handoff with transcript_only.',
    retryable: false,
    httpStatus: 422,
    fix: {
      argv,
      consent: ['egress'],
      actor: 'user',
      why: 'Publish the base commit so the destination target can stage the workspace cleanly.',
      requires_exclusive: false,
    },
  });
}

export function relayTargetCannotEnforceApprovalsError(availableOsIsolatedTargets: readonly string[]): RelayV2Error {
  const targetList = availableOsIsolatedTargets.length > 0 ? availableOsIsolatedTargets.join(', ') : 'none currently online';
  return new RelayV2Error({
    code: 'relay_target_cannot_enforce_approvals',
    errorClass: 'consent',
    message: 'The requested target runs in advisory same-UID isolation and cannot enforce approvals.',
    why: 'Strict approval enforcement requires an OS-isolated supervisor target.',
    suggestion: 'Select an os_isolated target from session_capabilities or relax require_enforced_approvals explicitly.',
    retryable: false,
    httpStatus: 403,
    fix: {
      ask_user: true,
      mcp: { tool: 'session_capabilities', arguments: {} },
      consent: [],
      actor: 'user',
      why: 'Confirm an OS-isolated target before starting an approval-enforced session.',
      user_message: `Target cannot enforce approvals. Available os_isolated targets: ${targetList}.`,
      requires_exclusive: false,
    },
  });
}

export function relaySecretBlockedError(reason = 'secret_detected'): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_secret_blocked',
    errorClass: 'caller',
    reason,
    message: 'Payload was refused because it held a secret of the relay host, a forbidden host path or, in peer mail and git handoffs, text shaped like a key; nothing was written.',
    why: "Relay v2 keeps the host's own secrets and credential paths out of storage, streams and handoffs.",
    suggestion: 'Remove the secret or forbidden path from the input and submit again.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 422,
    fix: {
      consent: [],
      actor: 'user',
      why: 'Nothing was written to SQLite, WAL, or remote git refs, and no secret preview is returned.',
      requires_exclusive: false,
    },
  });
}

export function relayDriverVersionIncompatibleError(driverId: string, detail?: string): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_driver_version_incompatible',
    errorClass: 'unavailable',
    message: `Worker driver ${relayV2InertText(driverId, 64)} reported an incompatible CLI or protocol schema.`,
    why: 'Relay v2 refuses drivers whose pinned protocol schema hash does not match the expected contract.',
    suggestion: 'Check the installed harness binary version on the worker host and upgrade it to a supported protocol schema.',
    retryable: false,
    httpStatus: 422,
    ...(detail ? { detail } : {}),
    fix: {
      consent: [],
      actor: 'host_admin',
      why: 'Inspect and upgrade the worker harness CLI to match the pinned protocol schema.',
      requires_exclusive: false,
    },
  });
}

export function relayQuotaExceededError(quotaKind: 'max_concurrent_sessions' | 'max_lanes', limit: number): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_quota_exceeded',
    errorClass: 'caller',
    reason: quotaKind,
    message: `Grant quota exceeded for ${quotaKind} (limit ${limit}); nothing was admitted.`,
    why: 'Per-grant session and lane quotas bound concurrent resource usage on the relay host.',
    suggestion: 'Stop an existing session or ask an administrator to raise the grant quota.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 429,
    detail: `${quotaKind}=${limit}`,
    fix: {
      consent: [],
      actor: 'agent',
      why: 'No session was admitted because the grant reached its active quota.',
      requires_exclusive: false,
    },
  });
}

export function relayCanaryRequiredError(
  reason: string,
  host: string,
  port: number,
  opts: { behindServe?: boolean; funnel?: boolean } = {},
): RelayV2Error {
  const argv = ['gbrain', 'relay', 'canary', '--v2', '--host', host, '--port', String(port)];
  if (opts.behindServe) argv.push('--behind-serve');
  if (opts.funnel) argv.push('--funnel');
  argv.push('--json');
  return new RelayV2Error({
    code: 'relay_canary_required',
    errorClass: 'host_only',
    reason,
    message: `Relay v2 startup refused: valid canary receipt required (${relayV2InertText(reason, 120)}).`,
    why: 'Non-loopback listeners and --require-canary mode require a fresh passing v2 canary receipt matching release_sha and config_hash.',
    suggestion: 'Run gbrain relay canary --v2 for this host and port before starting the server.',
    retryable: false,
    httpStatus: 503,
    fix: {
      argv,
      consent: [],
      actor: 'host_admin',
      why: 'Certify the current release digest and listener configuration in relay-v2.sqlite.',
      requires_exclusive: false,
    },
  });
}

export function relayMailboxE2eeRequiredError(fromPrincipalId: string, toPrincipalId: string): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_mailbox_e2ee_required',
    errorClass: 'caller',
    reason: 'e2ee_required',
    message: 'Plaintext mailbox message refused because end-to-end encryption (e2ee_v1) is required; nothing was written.',
    why: 'This Relay v2 Core listener or peer route enforces require_e2ee=true and fails closed on plaintext payloads.',
    suggestion: 'Encrypt the message payload with e2ee_v1 (x25519-hkdf-sha256-aes256gcm) bound to pinned peer keys and resend.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 403,
    detail: `route=${relayV2InertText(fromPrincipalId, 64)}->${relayV2InertText(toPrincipalId, 64)}`,
    fix: {
      consent: [],
      actor: 'agent',
      why: 'Re-encrypt with content_mode="e2ee_v1" before submitting.',
      requires_exclusive: false,
    },
  });
}

export function relayMailboxRouteForbiddenError(reason = 'route_not_allowed'): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_mailbox_route_forbidden',
    errorClass: 'caller',
    reason,
    message: 'Mailbox operation refused because no active peer route or required scope permits it.',
    why: 'Relay v2 peer mailboxes enforce an explicit directed allowlist and fail closed immediately when a route is missing or revoked.',
    suggestion: 'Verify the peer grant scopes and active mailbox routes with gbrain relay mailbox route list.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 403,
    fix: {
      consent: [],
      actor: 'host_admin',
      why: 'Authorize or re-enable the directed peer mailbox route if appropriate.',
      requires_exclusive: false,
    },
  });
}

export function relayMailboxLeaseConflictError(reason = 'lease_mismatch'): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_mailbox_lease_conflict',
    errorClass: 'retryable',
    reason,
    message: 'Mailbox acknowledgment refused because the lease is invalid, expired, or superseded.',
    why: 'Atomic lease verification prevents stale or crashed consumers from acknowledging another consumer\'s active lease.',
    suggestion: 'Poll /relay/v2/mailbox/poll to acquire a fresh lease if the message is still pending.',
    retryable: true,
    httpStatus: 409,
    fix: {
      consent: [],
      actor: 'agent',
      why: 'Re-poll the mailbox to obtain the current lease_id or check delivery status.',
      requires_exclusive: false,
    },
  });
}

export function relayMailboxE2eeInvalidError(reason = 'invalid_e2ee_envelope'): RelayV2Error {
  return new RelayV2Error({
    code: 'relay_mailbox_e2ee_invalid',
    errorClass: 'caller',
    reason,
    message: 'Mailbox e2ee_v1 envelope failed structural, AAD, or sender Ed25519 signature verification; nothing was written.',
    why: 'Relay v2 validates e2ee_v1 routing AAD and sender ephemeral-key signatures at ingress without decrypting ciphertext.',
    suggestion: 'Verify sender_ed25519_pubkey, recipient_x25519_pubkey, thread_id, message_id, aad_sha256, and ephemeral_sig_ed25519.',
    retryable: false,
    notAdmitted: true,
    httpStatus: 400,
    fix: {
      consent: [],
      actor: 'agent',
      why: 'Recompute the e2ee_v1 envelope against the exact thread_id, message_id, and principal pair.',
      requires_exclusive: false,
    },
  });
}
