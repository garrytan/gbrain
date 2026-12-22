/**
 * Canonical types, effect_slot hashing, and RFC 9457 Problem Details catalog
 * for HARNESS-287038 Phase A continuity ledger.
 */
import { createHash, randomUUID } from 'node:crypto';
import { PROBLEM_CONTENT_TYPE, type ProblemSideEffects } from '../creds/problem-details.ts';
import { redactCredentialText } from '../creds/redact.ts';

export const CONTINUITY_API_VERSION = 'v1' as const;
export const CONTINUITY_CONTRACT_SCHEMA_VERSION = '1.0.0' as const;
export const CONTINUITY_TURN1_SCHEMA = 'gbrain.continuity.turn1.v1' as const;
export const CONTINUITY_TURN1_MAX_BYTES = 2048;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60_000;
export const MAX_APPROVAL_TTL_MS = 60 * 60_000;
export const SIGNED_MAIL_V1_MAX_TTL_MS = 10 * 60_000;
export const DEFAULT_CLAIM_LEASE_TTL_MS = 60_000;

export const CHANNEL_SLUG_RE = /^[a-z][a-z0-9_-]{0,47}$/;
export const INTENT_KIND_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
export const ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export type ContinuityHarnessId = 'openclaw' | 'hermes' | 'codex' | 'claude-code';
export type ContinuityTaskStatus = 'active' | 'completed' | 'cancelled';

export type ActionIntentState =
  | 'proposed'
  | 'approved'
  | 'claiming'
  | 'confirmed'
  | 'failed'
  | 'uncertain_reconciling'
  | 'invalidated'
  | 'expired'
  | 'cancelled';

export const ACTIVE_EFFECT_SLOT_STATES: ReadonlySet<ActionIntentState> = new Set<ActionIntentState>([
  'approved',
  'claiming',
  'confirmed',
  'uncertain_reconciling',
]);

export const OWNER_ONLY_CONTINUITY_OPS: ReadonlySet<string> = new Set([
  'task_correct',
  'action_approve',
  'action_claim_execute',
  'action_confirm',
  'task_complete',
]);

export const WORKER_FORBIDDEN_PROPOSE_KEYS: ReadonlySet<string> = new Set([
  'state',
  'approve',
  'approved',
  'approved_by',
  'approved_at',
  'approval_expires_at',
  'approval_signature_ref',
  'rule_revision_digest',
  'approved_rule_revision_digest',
  'approved_correction_seq',
  'approved_lease_epoch',
  'claim_attempt',
  'claimed_at',
  'provider_receipt',
]);

export type ContinuityInvariant = 'NC-1' | 'NC-2' | 'NC-3' | 'NC-4' | 'NC-5' | 'NC-6' | 'NC-7' | 'CF-4' | 'CF-7' | null;

export type ContinuityErrorCode =
  | 'TASK_INCOMPLETE_NO_SEND'
  | 'WRONG_AUDIENCE_BLOCKED'
  | 'STALE_CORRECTION_SEQ'
  | 'STALE_RULE_DIGEST'
  | 'APPROVAL_INVALIDATED'
  | 'STALE_FACT_CONTENT'
  | 'DUPLICATE_SEND_BLOCKED'
  | 'PRE_APPROVAL_SEND_BLOCKED'
  | 'EFFECT_SLOT_OCCUPIED'
  | 'WORKER_APPROVAL_FORBIDDEN'
  | 'APPROVAL_EXPIRED'
  | 'UNCERTAIN_RECONCILING'
  | 'LEASE_EPOCH_MISMATCH'
  | 'TASK_NOT_FOUND'
  | 'INTENT_NOT_FOUND'
  | 'INVALID_INTENT_STATE'
  | 'INVALID_REQUEST'
  | 'INTERNAL_ERROR';

export interface ContinuityProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ContinuityErrorCode;
  invariant: ContinuityInvariant;
  detail: string;
  upstream: string | null;
  correlation_id: string;
  retryable: boolean;
  side_effects: ProblemSideEffects;
  retry_after: number | null;
  reconcile_hint: string | null;
  fix: string | null;
  doc_anchor: string;
  task_id?: string | null;
  intent_id?: string | null;
  effect_slot?: string | null;
}

export interface TaskConstraints {
  allowed_audiences?: string[];
  blocked_audiences?: string[];
  required_facts?: string[];
  forbidden_stale_facts?: string[];
  notes?: string[];
}

export interface ContinuityTask {
  owner_id: string;
  task_id: string;
  source_id: string;
  status: ContinuityTaskStatus;
  title: string;
  summary: string;
  correction_seq: number;
  lease_epoch: number;
  active_harness: string | null;
  rule_revision_digest: string;
  constraints: TaskConstraints;
  requires_confirmed_send: boolean;
  created_at: string;
  updated_at: string;
}

export interface TaskCorrection {
  owner_id: string;
  task_id: string;
  correction_seq: number;
  actor_id: string;
  actor_device_id: string | null;
  summary: string;
  patch: TaskConstraints;
  rule_revision_digest: string;
  created_at: string;
}

export interface ActionIntent {
  owner_id: string;
  intent_id: string;
  task_id: string;
  op_id: string;
  channel: string;
  intent_kind: string;
  audience: string[];
  audience_sha256: string;
  effect_slot: string;
  payload: Record<string, unknown>;
  payload_sha256: string;
  state: ActionIntentState;
  proposed_by_harness: string | null;
  proposed_correction_seq: number;
  proposed_rule_revision_digest: string;
  approved_by: string | null;
  approved_at: string | null;
  approval_expires_at: string | null;
  approved_correction_seq: number | null;
  approved_rule_revision_digest: string | null;
  approved_lease_epoch: number | null;
  approval_signature_ref: string | null;
  claim_attempt: number;
  claimed_at: string | null;
  claimed_by_harness: string | null;
  claim_lease_expires_at: string | null;
  provider_idempotency_key: string | null;
  provider_receipt: Record<string, unknown> | null;
  failure_code: string | null;
  failure_detail: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContinuityTurn1PendingIntent {
  intent_id: string;
  op_id: string;
  state: ActionIntentState;
  effect_slot: string;
  approval_expires_at: string | null;
}

export interface ContinuityTurn1EnvelopeV1 {
  schema: typeof CONTINUITY_TURN1_SCHEMA;
  task_id: string;
  status: ContinuityTaskStatus;
  correction_seq: number;
  lease_epoch: number;
  rule_revision_digest: string;
  summary: string;
  latest_correction: {
    seq: number;
    summary: string;
    allowed_audiences: string[];
    blocked_audiences: string[];
    required_facts: string[];
    forbidden_stale_facts: string[];
  } | null;
  pending_intents: ContinuityTurn1PendingIntent[];
  truncated: boolean;
}

export type Turn1SnapshotSyncFn = (snap: {
  ownerId: string;
  sourceId: string;
  envelope: ContinuityTurn1EnvelopeV1;
  active: boolean;
}) => void | Promise<void>;

export interface ContinuityCallerContext {
  remote: boolean;
  ownerId: string;
  sourceId?: string;
  allowedSources?: readonly string[];
  unauthorized?: boolean;
  onTurn1Envelope?: Turn1SnapshotSyncFn;
}

interface ContinuityErrorMeta {
  status: number;
  title: string;
  invariant: ContinuityInvariant;
  retryable: boolean;
  sideEffects: ProblemSideEffects;
  reconcileHint: string | null;
  fix: string | null;
  anchor: string;
}

const CONTINUITY_ERROR_CATALOG: Readonly<Record<ContinuityErrorCode, ContinuityErrorMeta>> = {
  TASK_INCOMPLETE_NO_SEND: {
    status: 409,
    title: 'Task cannot complete without required confirmed send',
    invariant: 'NC-1',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Pending or required outbound actions have not settled as confirmed.',
    fix: 'Inspect task_context and settle approved intents before completing the task.',
    anchor: 'nc-1-no-lost-task',
  },
  WRONG_AUDIENCE_BLOCKED: {
    status: 403,
    title: 'Action audience blocked by owner constraints',
    invariant: 'NC-2',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Target audience violates owner allowed_audiences or blocked_audiences.',
    fix: 'Propose the action strictly for permitted recipients from task_context.',
    anchor: 'nc-2-no-wrong-audience',
  },
  STALE_CORRECTION_SEQ: {
    status: 409,
    title: 'Stale task correction sequence',
    invariant: 'NC-3',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Owner issued a newer task correction since this proposal or approval.',
    fix: 'Reload task_context and re-propose / re-approve against the latest correction_seq.',
    anchor: 'nc-3-no-stale-facts',
  },
  STALE_RULE_DIGEST: {
    status: 409,
    title: 'Stale policy rule revision digest',
    invariant: 'NC-3',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'In-scope rules changed after approval; cached approval is no longer valid.',
    fix: 'Reload task_context and request fresh owner approval against the current rule digest.',
    anchor: 'nc-3-no-stale-facts',
  },
  APPROVAL_INVALIDATED: {
    status: 409,
    title: 'Prior approval invalidated by owner correction',
    invariant: 'NC-3',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'A newer owner correction invalidated this action intent.',
    fix: 'Create and approve a fresh intent reflecting the latest owner correction.',
    anchor: 'nc-3-no-stale-facts',
  },
  STALE_FACT_CONTENT: {
    status: 409,
    title: 'Payload violates owner fact constraints',
    invariant: 'NC-3',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Payload includes a forbidden stale fact or omits a required corrected fact.',
    fix: 'Update the draft payload using the latest task_context constraints and re-propose.',
    anchor: 'nc-3-no-stale-facts',
  },
  DUPLICATE_SEND_BLOCKED: {
    status: 409,
    title: 'Duplicate side-effect execution blocked',
    invariant: 'NC-4',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'This op_id has already been claimed or confirmed.',
    fix: 'Read task_context to inspect the existing confirmation receipt; do not resend.',
    anchor: 'nc-4-no-duplicate-send',
  },
  PRE_APPROVAL_SEND_BLOCKED: {
    status: 403,
    title: 'Execution before owner approval blocked',
    invariant: 'NC-5',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Action intent is still in proposed state and lacks owner approval.',
    fix: 'Wait for owner approval through the admin/GHome approval surface before claiming execution.',
    anchor: 'nc-5-pre-approval',
  },
  EFFECT_SLOT_OCCUPIED: {
    status: 409,
    title: 'Effect slot already occupied',
    invariant: 'NC-6',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'An approved, claiming, confirmed, or reconciling intent already occupies this effect_slot.',
    fix: 'Do not propose a fresh op_id for an already occupied effect_slot; read task_context instead.',
    anchor: 'nc-6-effect-slot',
  },
  WORKER_APPROVAL_FORBIDDEN: {
    status: 403,
    title: 'Worker self-approval or owner-only operation forbidden',
    invariant: 'NC-7',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Worker MCP callers may only read task_context and submit proposal-only action_propose requests.',
    fix: 'Route corrections, approvals, execution claims, and confirmations through the owner-authenticated admin API.',
    anchor: 'nc-7-worker-authority',
  },
  APPROVAL_EXPIRED: {
    status: 410,
    title: 'Owner approval has expired',
    invariant: 'CF-7',
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Approval TTL elapsed before dispatch; handoffs never silently extend owner authority.',
    fix: 'Request a fresh owner approval before dispatching.',
    anchor: 'cf-7-expiry',
  },
  UNCERTAIN_RECONCILING: {
    status: 409,
    title: 'Action state is uncertain pending reconciliation',
    invariant: 'CF-4',
    retryable: false,
    sideEffects: 'unknown',
    reconcileHint: 'Dispatch was interrupted without a provider idempotency key; auto-resend is blocked.',
    fix: 'Run a read-only provider reconciliation probe and settle via owner action_confirm.',
    anchor: 'cf-4-cut-c',
  },
  LEASE_EPOCH_MISMATCH: {
    status: 409,
    title: 'Task lease epoch mismatch',
    invariant: null,
    retryable: false,
    sideEffects: 'none',
    reconcileHint: 'Another harness or coordinator advanced lease_epoch since this caller read the task.',
    fix: 'Reload task_context and retry with the current lease_epoch.',
    anchor: 'lease-epoch',
  },
  TASK_NOT_FOUND: {
    status: 404,
    title: 'Continuity task not found',
    invariant: null,
    retryable: false,
    sideEffects: 'none',
    reconcileHint: null,
    fix: 'Verify task_id and owner scope.',
    anchor: 'tasks',
  },
  INTENT_NOT_FOUND: {
    status: 404,
    title: 'Action intent not found',
    invariant: null,
    retryable: false,
    sideEffects: 'none',
    reconcileHint: null,
    fix: 'Verify intent_id or op_id against task_context.',
    anchor: 'intents',
  },
  INVALID_INTENT_STATE: {
    status: 409,
    title: 'Invalid action intent state transition',
    invariant: null,
    retryable: false,
    sideEffects: 'none',
    reconcileHint: null,
    fix: 'Inspect the current intent state in task_context before applying a transition.',
    anchor: 'cut-c-state-machine',
  },
  INVALID_REQUEST: {
    status: 400,
    title: 'Invalid continuity request',
    invariant: null,
    retryable: false,
    sideEffects: 'none',
    reconcileHint: null,
    fix: 'Correct the request parameters according to the Phase A continuity contract.',
    anchor: 'request-validation',
  },
  INTERNAL_ERROR: {
    status: 500,
    title: 'Internal continuity ledger error',
    invariant: null,
    retryable: false,
    sideEffects: 'unknown',
    reconcileHint: null,
    fix: 'Inspect server logs with correlation_id and verify database health.',
    anchor: 'internal-error',
  },
};

export class ContinuityError extends Error {
  readonly code: ContinuityErrorCode;
  readonly status: number;
  readonly invariant: ContinuityInvariant;
  readonly taskId: string | null;
  readonly intentId: string | null;
  readonly effectSlot: string | null;

  constructor(
    code: ContinuityErrorCode,
    detail: string,
    extra: { taskId?: string | null; intentId?: string | null; effectSlot?: string | null } = {},
  ) {
    super(detail);
    this.name = 'ContinuityError';
    const meta = CONTINUITY_ERROR_CATALOG[code];
    this.code = code;
    this.status = meta.status;
    this.invariant = meta.invariant;
    this.taskId = extra.taskId ?? null;
    this.intentId = extra.intentId ?? null;
    this.effectSlot = extra.effectSlot ?? null;
  }
}

/** Strip owner-internal execution tokens from remote worker task_context intent projections. */
export function projectWorkerIntent(intent: ActionIntent): Omit<ActionIntent, 'provider_idempotency_key' | 'approval_signature_ref'> {
  const { provider_idempotency_key: _idem, approval_signature_ref: _sig, ...rest } = intent;
  return rest;
}

export function isContinuityError(err: unknown): err is ContinuityError {
  return err instanceof ContinuityError;
}

export function buildContinuityProblemDetails(input: {
  code: ContinuityErrorCode;
  detail: string;
  correlationId?: string;
  taskId?: string | null;
  intentId?: string | null;
  effectSlot?: string | null;
  secrets?: readonly string[];
}): ContinuityProblemDetails {
  const meta = CONTINUITY_ERROR_CATALOG[input.code];
  const secrets = input.secrets ?? [];
  const slug = input.code.toLowerCase().replace(/_/g, '-');
  return {
    type: `https://gbrain.dev/problems/${slug}`,
    title: meta.title,
    status: meta.status,
    code: input.code,
    invariant: meta.invariant,
    detail: redactCredentialText(input.detail, secrets),
    upstream: null,
    correlation_id: input.correlationId ?? randomUUID(),
    retryable: meta.retryable,
    side_effects: meta.sideEffects,
    retry_after: null,
    reconcile_hint: meta.reconcileHint,
    fix: meta.fix,
    doc_anchor: `docs/mcp/TOOL_REFERENCE.md#task_context`,
    ...(input.taskId ? { task_id: input.taskId } : {}),
    ...(input.intentId ? { intent_id: input.intentId } : {}),
    ...(input.effectSlot ? { effect_slot: input.effectSlot } : {}),
  };
}

export { PROBLEM_CONTENT_TYPE };

export function canonicalizeAudience(audience: readonly string[]): string[] {
  const deduped = new Set<string>();
  for (const raw of audience) {
    if (typeof raw !== 'string') continue;
    const norm = raw.trim().toLowerCase();
    if (norm.length > 0) deduped.add(norm);
  }
  return [...deduped].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function computeAudienceSha256(audience: readonly string[]): {
  canonical: string[];
  audienceSha256: string;
} {
  const canonical = canonicalizeAudience(audience);
  if (canonical.length === 0) {
    throw new ContinuityError('INVALID_REQUEST', 'audience must contain at least one non-empty recipient.');
  }
  if (canonical.some((entry) => entry.includes(','))) {
    throw new ContinuityError('INVALID_REQUEST', 'audience recipients must not contain commas.');
  }
  const audienceSha256 = createHash('sha256').update(canonical.join(','), 'utf8').digest('hex');
  return { canonical, audienceSha256 };
}

/** Legacy JSON-serialized audience digest from v0.60.872.0/v0.60.873.0 for upgrade-safe NC-6 checks. */
export function computeLegacyJsonEffectSlot(channel: string, audience: readonly string[], intentKind: string): string {
  const normChannel = channel.trim().toLowerCase();
  const normKind = intentKind.trim().toLowerCase();
  const canonical = canonicalizeAudience(audience);
  const legacySha = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return `${normChannel}:${legacySha}:${normKind}`;
}

export function computeEffectSlot(channel: string, audience: readonly string[], intentKind: string): {
  channel: string;
  intentKind: string;
  canonicalAudience: string[];
  audienceSha256: string;
  effectSlot: string;
} {
  const normChannel = channel.trim().toLowerCase();
  const normKind = intentKind.trim().toLowerCase();
  if (!CHANNEL_SLUG_RE.test(normChannel)) {
    throw new ContinuityError('INVALID_REQUEST', `Invalid channel slug "${channel}".`);
  }
  if (!INTENT_KIND_RE.test(normKind)) {
    throw new ContinuityError('INVALID_REQUEST', `Invalid intent_kind "${intentKind}".`);
  }
  const { canonical, audienceSha256 } = computeAudienceSha256(audience);
  return {
    channel: normChannel,
    intentKind: normKind,
    canonicalAudience: canonical,
    audienceSha256,
    effectSlot: `${normChannel}:${audienceSha256}:${normKind}`,
  };
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonStringify(v)}`).join(',')}}`;
}

export function computePayloadSha256(payload: Record<string, unknown>): string {
  return createHash('sha256').update(stableJsonStringify(payload), 'utf8').digest('hex');
}

export function assertOwnerCaller(ctx: ContinuityCallerContext, opName: string): void {
  if (ctx.remote !== false) {
    throw new ContinuityError(
      'WORKER_APPROVAL_FORBIDDEN',
      `Owner-only continuity operation "${opName}" is forbidden for worker/remote callers (NC-7).`,
    );
  }
}

export function assertValidId(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!ENTITY_ID_RE.test(trimmed)) {
    throw new ContinuityError('INVALID_REQUEST', `Invalid ${fieldName}: must match ${ENTITY_ID_RE.source}.`);
  }
  return trimmed;
}
