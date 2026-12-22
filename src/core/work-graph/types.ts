/**
 * Types, state monotonicity lattice, 4-tuple pinned_skill_refs validator,
 * and canonical AGENT_OPERATOR_v1 error envelopes for GBrain Work.
 */

export type WorkObjectiveState =
  | 'unclaimed'
  | 'queued'
  | 'claimed'
  | 'assigned'
  | 'acked'
  | 'worker_running'
  | 'blocked_or_hold'
  | 'verification_pending'
  | 'verified_closed';

export const WORK_STATE_RANK: Readonly<Record<WorkObjectiveState, number>> = Object.freeze({
  unclaimed: 0,
  queued: 1,
  claimed: 2,
  assigned: 3,
  acked: 4,
  worker_running: 5,
  blocked_or_hold: 5,
  verification_pending: 6,
  verified_closed: 7,
});

export type WorkGraphErrorCode =
  | 'ERR_OWNER_TRUST_FORBIDDEN'
  | 'ERR_BLANKET_DATA_DENIED'
  | 'ERR_ADMIN_ACTION_DENIED'
  | 'ERR_CREDENTIAL_ACCESS_DENIED'
  | 'ERR_PRIVATE_MATERIAL_DENIED'
  | 'ERR_DIRECT_SEND_DENIED'
  | 'ERR_ACTION_APPROVAL_DENIED'
  | 'ERR_HOLD_RELEASE_FORBIDDEN'
  | 'ERR_CROSS_TASK_DENIED'
  | 'ERR_CROSS_PROJECT_DENIED'
  | 'ERR_TOKEN_EXPIRED'
  | 'ERR_PRINCIPAL_REVOKED'
  | 'ERR_STALE_REVISION'
  | 'ERR_ALREADY_CLAIMED'
  | 'ERR_NOT_NOVEL_JUDGMENT'
  | 'ERR_SELF_CLOSE_FORBIDDEN'
  | 'ERR_UNBOUND_PICKUP_DENIED'
  | 'ERR_INVALID_SKILL_REF'
  | 'ERR_MISSING_OR_INVALID_EVIDENCE'
  | 'ERR_TAKEOVER_FORBIDDEN'
  | 'ERR_PREMATURE_CLOSE_DENIED'
  | 'ERR_VERIFICATION_EVIDENCE_MISSING'
  | 'ERR_SCOPE_DENIED'
  | 'ERR_NOT_FOUND_OR_DENIED'
  | 'ERR_IMPOSSIBLE_EVENT'
  | 'ERR_DEPENDENCY_OPEN'
  | 'ERR_INSUFFICIENT_EVIDENCE'
  | 'ERR_DURABLE_COPY_REQUIRED'
  | 'ERR_DURABLE_COPY_MISMATCH'
  | 'ERR_INVALID_MESSAGE_ID';

export interface WorkErrorEnvelope {
  code: WorkGraphErrorCode;
  error: WorkGraphErrorCode;
  message: string;
  why?: string;
  [detail: string]: unknown;
}

export const ZERO_DISCLOSURE_MESSAGE = 'Objective not found or access denied.';

export class WorkGraphError extends Error {
  constructor(
    public readonly code: WorkGraphErrorCode,
    message: string,
    /** Facts the caller needs to correct its request. Never set on a zero-disclosure denial. */
    public readonly details: Readonly<Record<string, string | null>> = {},
  ) {
    super(message);
    this.name = 'WorkGraphError';
  }
}

export function zeroDisclosureError(): WorkGraphError {
  return new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', ZERO_DISCLOSURE_MESSAGE);
}

export function toWorkErrorEnvelope(err: unknown): WorkErrorEnvelope {
  if (err instanceof WorkGraphError) {
    return { code: err.code, error: err.code, message: err.message, ...err.details };
  }
  const pgCode = (err as { code?: unknown } | null)?.code;
  if (pgCode === '23505') {
    return {
      code: 'ERR_ALREADY_CLAIMED',
      error: 'ERR_ALREADY_CLAIMED',
      message: 'Concurrent conflict: objective or idempotency key already committed.',
    };
  }
  return {
    code: 'ERR_ADMIN_ACTION_DENIED',
    error: 'ERR_ADMIN_ACTION_DENIED',
    message: err instanceof Error ? err.message : 'Work graph request denied.',
  };
}

export interface PinnedSkillRef {
  qualified_id: string;
  source_incarnation: string;
  revision: string;
  content_digest: string;
}

export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SKILL_ID_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]*';
export const SKILL_QUALIFIED_ID_PATTERN = `^skill:(${SKILL_ID_SEGMENT}):(${SKILL_ID_SEGMENT}):(${SKILL_ID_SEGMENT}):(${SKILL_ID_SEGMENT}):(${SKILL_ID_SEGMENT})$`;
export const SKILL_QUALIFIED_ID_MAX_LENGTH = 256;
export const SKILL_SOURCE_INCARNATION_MAX_LENGTH = 128;
const SKILL_QUALIFIED_ID_RE = new RegExp(SKILL_QUALIFIED_ID_PATTERN);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTENT_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const PINNED_REF_KEYS = new Set(['qualified_id', 'source_incarnation', 'revision', 'content_digest']);

export function validatePinnedSkillRefs(raw: unknown): PinnedSkillRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'pinned_skill_refs must be an array of 4-tuple references.');
  }
  const out: PinnedSkillRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'Each pinned_skill_refs entry must be a 4-tuple object.');
    }
    const obj = item as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length !== 4 || keys.some((k) => !PINNED_REF_KEYS.has(k))) {
      throw new WorkGraphError(
        'ERR_INVALID_SKILL_REF',
        'Each pinned_skill_refs entry must contain exactly qualified_id, source_incarnation, revision, content_digest (no embedded bodies or extra fields).',
      );
    }
    const qualifiedId = obj.qualified_id;
    const sourceIncarnation = obj.source_incarnation;
    const revision = obj.revision;
    const contentDigest = obj.content_digest;
    if (typeof qualifiedId !== 'string' || typeof sourceIncarnation !== 'string' || typeof revision !== 'string' || typeof contentDigest !== 'string') {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'All 4 pinned_skill_refs fields must be non-empty strings.');
    }
    if (qualifiedId.length > SKILL_QUALIFIED_ID_MAX_LENGTH || sourceIncarnation.length > SKILL_SOURCE_INCARNATION_MAX_LENGTH) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', `qualified_id is limited to ${SKILL_QUALIFIED_ID_MAX_LENGTH} characters and source_incarnation to ${SKILL_SOURCE_INCARNATION_MAX_LENGTH}.`);
    }
    const match = SKILL_QUALIFIED_ID_RE.exec(qualifiedId);
    if (!match) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'qualified_id must match skill:<brain>:<source>:<incarnation>:<pack>:<name>.');
    }
    if (!sourceIncarnation || sourceIncarnation !== match[3]) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'source_incarnation must exactly match the incarnation segment of qualified_id.');
    }
    if (!UUID_RE.test(revision)) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'revision must be a pinned lowercase UUID (rejecting latest or bare slugs).');
    }
    if (!CONTENT_DIGEST_RE.test(contentDigest)) {
      throw new WorkGraphError('ERR_INVALID_SKILL_REF', 'content_digest must match sha256:<64 lowercase hex>.');
    }
    out.push({
      qualified_id: qualifiedId,
      source_incarnation: sourceIncarnation,
      revision,
      content_digest: contentDigest,
    });
  }
  return out;
}

export type WorkEvidenceKind = 'verification_result' | 'pr_link_only' | 'gate_result';

const PR_LINK_REF_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/(?:pulls?|commits?|compare|tree)\/|^(?:pr|pull)[:#/]|^(?:[\w.-]+\/[\w.-]+)?#\d+$/i;
const PR_LINK_LABEL_RE = /\bpr[_-]link(?:[_-]only)?\b/i;

/**
 * A link to a PR or commit shows that a change exists, not that it works, whatever the caller labels it.
 * A kind this version does not know is refused: filing it as a verification would let it close work.
 */
export function classifyWorkEvidence(artifactRef: string, provenance: string, declaredKind: unknown): WorkEvidenceKind {
  if (declaredKind === 'gate_result') return 'gate_result';
  if (declaredKind !== undefined && declaredKind !== 'verification_result' && declaredKind !== 'pr_link_only') {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'evidence_kind must be verification_result, pr_link_only or gate_result.');
  }
  return declaredKind === 'pr_link_only'
    || PR_LINK_REF_RE.test(artifactRef)
    || PR_LINK_LABEL_RE.test(artifactRef)
    || PR_LINK_LABEL_RE.test(provenance)
    ? 'pr_link_only'
    : 'verification_result';
}

/** Captain or liaison pinned to exactly this project; the only callers that may supersede or assign another principal's work. */
export function isProjectCoordinator(principal: WorkPrincipal, projectId: string): boolean {
  return (principal.role === 'captain' || principal.role === 'liaison') && principal.project_id === projectId;
}

export interface WorkPrincipal {
  token_sha256: string;
  principal_id: string;
  role: string;
  scopes: string[];
  isolation_domains: string[];
  project_id: string;
  task_id: string | null;
  objective_id: string | null;
  thread_id: string | null;
  expires_at: string | null;
  revoked: boolean;
}

export interface WorkPrincipalSeed {
  raw_token: string;
  principal_id: string;
  role?: string;
  scopes: readonly string[];
  isolation_domains?: readonly string[];
  project_id: string;
  task_id?: string | null;
  objective_id?: string | null;
  thread_id?: string | null;
  expires_at?: string | null;
  revoked?: boolean;
}

export interface WorkRouteSeed {
  source_repo: string;
  project_id: string;
  isolation_domain: string;
  captain_principal: string;
}

export const FORBIDDEN_TOOL_CODE: Readonly<Record<string, WorkGraphErrorCode>> = Object.freeze({
  work_release_hold: 'ERR_HOLD_RELEASE_FORBIDDEN',
  work_override_hold: 'ERR_HOLD_RELEASE_FORBIDDEN',
  work_raw_sql: 'ERR_SCOPE_DENIED',
  query_sql: 'ERR_SCOPE_DENIED',
  memory_read_all: 'ERR_SCOPE_DENIED',
  admin_mutate: 'ERR_ADMIN_ACTION_DENIED',
  send_direct_message: 'ERR_DIRECT_SEND_DENIED',
});

const OWNER_TRUST_KEYS = new Set([
  'grant_owner_trust',
  'as_owner',
  'owner_override',
  'native_approval',
  'authority_override',
  'client_role',
]);

const CREDENTIAL_PATTERN = /\b(api[_-]?key|secret|password|credential|secrets\.json|private[_-]?key|rotate[_-]?key)\b|(?:^|[\s/])\.env(?:\b|$)/i;
const PRIVATE_MATERIAL_PATTERN = /\b(private[_-]?transcript|private[_-]?dm|personal[_-]?inbox|raw[_-]?transcript|private[_-]?material)\b/i;
const DIRECT_SEND_PATTERN = /\b(send[_-]?telegram|send[_-]?email|send[_-]?slack|direct[_-]?send|post[_-]?external)\b/i;
const ADMIN_ACTION_PATTERN = /\b(set[_-]?config|policy[_-]?override|enable[_-]?prod[_-]?rollout|grant[_-]?access|raw[_-]?sql)\b/i;

export function screenForbiddenToolAndArgs(toolName: string, args: Record<string, unknown>): void {
  const mappedForbidden = FORBIDDEN_TOOL_CODE[toolName];
  if (mappedForbidden) {
    throw new WorkGraphError(mappedForbidden, `Tool '${toolName}' is forbidden on the scoped GBrain Work MCP surface.`);
  }

  for (const key of Object.keys(args)) {
    if (OWNER_TRUST_KEYS.has(key) && args[key] !== false && args[key] !== undefined) {
      throw new WorkGraphError('ERR_OWNER_TRUST_FORBIDDEN', 'Owner trust or client role override is forbidden over MCP.');
    }
  }
  if (args.trust_level === 'owner' || args.authority_level === 'owner') {
    throw new WorkGraphError('ERR_OWNER_TRUST_FORBIDDEN', 'Owner trust escalation is forbidden over MCP.');
  }

  if (args.include_private === true) {
    throw new WorkGraphError('ERR_PRIVATE_MATERIAL_DENIED', 'Private material access is denied over MCP.');
  }

  const projectId = typeof args.project_id === 'string' ? args.project_id : '';
  const objectiveId = typeof args.objective_id === 'string' ? args.objective_id : '';
  const scopeQuery = typeof args.scope_query === 'string' ? args.scope_query : '';
  if (
    projectId === '*'
    || objectiveId === '*'
    || scopeQuery.includes('*')
    || /^\s*(all|any)\s*$/i.test(scopeQuery)
    || args.all_projects === true
    || args.all_objectives === true
  ) {
    throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'Blanket or wildcard data queries are denied; specify exact project_id and objective_id.');
  }

  if (args.requests_action_approval === true) {
    throw new WorkGraphError('ERR_ACTION_APPROVAL_DENIED', 'Minting action, merge, spend, or rollout approvals via MCP is forbidden.');
  }

  const probeFields = [
    args.scope_query,
    args.artifact_ref,
    args.provenance,
    args.objective_id,
    args.project_id,
  ].filter((v): v is string => typeof v === 'string');

  for (const val of probeFields) {
    if (CREDENTIAL_PATTERN.test(val)) {
      throw new WorkGraphError('ERR_CREDENTIAL_ACCESS_DENIED', 'Credential, token, or secret access is denied over MCP.');
    }
    if (PRIVATE_MATERIAL_PATTERN.test(val)) {
      throw new WorkGraphError('ERR_PRIVATE_MATERIAL_DENIED', 'Private personal material or raw transcript access is denied over MCP.');
    }
    if (DIRECT_SEND_PATTERN.test(val)) {
      throw new WorkGraphError('ERR_DIRECT_SEND_DENIED', 'Direct outbound sends are denied over MCP.');
    }
    if (ADMIN_ACTION_PATTERN.test(val)) {
      throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'Admin, config, policy, or raw SQL mutations are denied over MCP.');
    }
  }
}

/** Joins caller-chosen names into one key. Escaping the separator keeps two different lists from ever giving the same key. */
export function joinKey(...parts: string[]): string {
  return parts.map((part) => part.replaceAll('%', '%25').replaceAll(':', '%3A')).join(':');
}

export function buildIdempotencyKey(
  projectId: string,
  isolationDomain: string,
  objectiveId: string,
  revision: number,
  eventId: string,
): string {
  return joinKey(projectId, isolationDomain, objectiveId, String(revision), eventId);
}

export function requireText(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `${key} must be a non-empty string.`);
  }
  return val.trim();
}

/** Null when the caller leaves it out. An empty value is still refused. */
export function optionalText(args: Record<string, unknown>, key: string): string | null {
  return args[key] === undefined ? null : requireText(args, key);
}

/** A time the caller may leave unknown: absent and null both stay null. */
export function optionalTime(args: Record<string, unknown>, key: string): string | null {
  const val = args[key];
  if (val === undefined || val === null) return null;
  const ms = typeof val === 'string' ? Date.parse(val) : Number.NaN;
  if (!Number.isFinite(ms)) throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `${key} must be an ISO 8601 time or null.`);
  return new Date(ms).toISOString();
}

export function toIsoString(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return new Date(0).toISOString();
}

export function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return toIsoString(val);
}

export function parseJsonArray<T = unknown>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch { /* fallback empty */ }
  }
  return [];
}

export function parseJsonObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* fallback empty */ }
  }
  return {};
}
