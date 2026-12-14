/**
 * MR-279104 M1A — Registry-level deny-by-default scope middleware for GBrain MCP.
 *
 * Enforces the fixed 5-step zero-oracle check order across ALL registered MCP tools
 * when a scoped capability grant is active, with zero behavioral regression to
 * existing unscoped stdio/OAuth/legacy callers.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import type { OperationMeta } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { isRelayAuditToolName, type RelayAuditSink } from './audit-receipts.ts';
import type { DispatchOpts, ToolResult } from './dispatch.ts';

export const SCOPED_MAX_MCP_READS_PER_ATTEMPT = 20;
export const SCOPED_READ_TIMEOUT_MS = 5_000;
export const SCOPED_MAX_RESULT_BYTES = 64 * 1024;
export const SCOPED_MAX_HTTP_BODY_BYTES = 256 * 1024;
export const CACHE_CONTROL_NO_STORE = 'no-store';

export type ScopeErrorCode =
  | 'UNAUTHORIZED'
  | 'REVOKED'
  | 'DENIED'
  | 'REVISION_MISMATCH'
  | 'DRIFT'
  | 'BUDGET_EXCEEDED'
  | 'PAYLOAD_TOO_LARGE'
  | 'TIMEOUT';

export interface SanitizedScopeError {
  error: ScopeErrorCode;
  code: ScopeErrorCode;
  http_status: number;
  message: string;
  side_effects: 'none';
}

export interface ScopedCapabilityGrant {
  grant_id: string;
  token_sha256: string;
  namespace_id: string;
  agent_id: string;
  allowed_tools: readonly string[];
  source_id?: string;
  allowed_source_ids?: readonly string[];
  allowed_skill_ids?: readonly string[];
  allowed_participants?: readonly string[];
  allowed_slug_prefixes?: readonly string[];
  skill_audience?: 'others' | 'readers';
  allow_owner_only?: boolean;
  read_only?: boolean;
  expires_at_ms: number;
  revoked_at_ms?: number | null;
  max_reads?: number;
  read_timeout_ms?: number;
  max_result_bytes?: number;
  max_body_bytes?: number;
}

export interface ScopedGrantStore {
  lookupByTokenSha256(tokenSha256: string): Promise<ScopedCapabilityGrant | null> | ScopedCapabilityGrant | null;
}

export interface ScopedResourceState {
  exists: boolean;
  namespace_id?: string;
  source_id?: string;
  qualified_id?: string;
  skill_id?: string;
  owner_only?: boolean;
  participants?: readonly string[];
  revision?: string;
  sha256?: string;
  lock_sha256?: string;
}

export interface ScopedHttpRequestLike {
  headers?: Record<string, string | string[] | undefined> | Headers;
  url?: string;
}

export interface ScopedGrantContext {
  request?: ScopedHttpRequestLike;
  tokenSha256?: string;
  grantStore?: ScopedGrantStore;
  grant?: ScopedCapabilityGrant;
  attemptId?: string;
  budget?: ScopedAttemptBudget;
  resolveResource?: (
    tool: string,
    params: Record<string, unknown>,
    grant: ScopedCapabilityGrant,
  ) => Promise<ScopedResourceState | null> | ScopedResourceState | null;
  auditSink?: RelayAuditSink;
  now?: () => number;
}

export interface ScopedAuthzSuccess {
  ok: true;
  grant: ScopedCapabilityGrant;
  token_sha256: string;
  effectiveSources: ReadonlySet<string>;
  allowedSkillIds: ReadonlySet<string> | null;
  headers: Record<string, string>;
}

export interface ScopedAuthzFailure {
  ok: false;
  error: SanitizedScopeError;
  headers: Record<string, string>;
  grant?: ScopedCapabilityGrant;
  token_sha256?: string;
}

export type ScopedAuthzResult = ScopedAuthzSuccess | ScopedAuthzFailure;

const NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({ 'Cache-Control': CACHE_CONTROL_NO_STORE });
const QUERY_TOKEN_KEYS = new Set(['token', 'access_token', 'bearer', 'auth', 'api_key', 'apikey', 'key', 'secret', 'authorization']);
const OPAQUE_ID_128_RE = /^[0-9a-f]{32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BEARER_HEADER_RE = /^Bearer\s+(\S+)$/i;

const MANIFEST_BY_NAME: ReadonlyMap<string, OperationMeta> = new Map(
  OPERATION_MANIFEST.map(op => [op.name, op]),
);

const ERROR_SPEC: Readonly<Record<ScopeErrorCode, { status: number; message: string }>> = Object.freeze({
  UNAUTHORIZED: { status: 401, message: 'Bearer authentication required.' },
  REVOKED: { status: 401, message: 'Capability grant is revoked or expired.' },
  DENIED: { status: 403, message: 'Access denied.' },
  REVISION_MISMATCH: { status: 409, message: 'Resource revision mismatch.' },
  DRIFT: { status: 409, message: 'Resource content drift detected.' },
  BUDGET_EXCEEDED: { status: 429, message: 'Read budget exceeded.' },
  PAYLOAD_TOO_LARGE: { status: 413, message: 'Payload exceeds size limit.' },
  TIMEOUT: { status: 504, message: 'Operation timed out.' },
});

const scopedGrantStorage = new AsyncLocalStorage<ScopedCapabilityGrant>();

/** Current active scoped capability grant inside a tool dispatch, or undefined for unscoped callers. */
export function currentScopedGrant(): ScopedCapabilityGrant | undefined {
  return scopedGrantStorage.getStore();
}

/** Run work inside an active scoped capability grant context. */
export function withScopedGrant<T>(grant: ScopedCapabilityGrant, fn: () => Promise<T>): Promise<T> {
  return scopedGrantStorage.run(grant, fn);
}

/** Generate a 128-bit CSPRNG lowercase hex identifier. */
export function generateOpaqueId128(): string {
  return randomBytes(16).toString('hex');
}

/** Validate a 128-bit CSPRNG lowercase hex identifier. */
export function isOpaqueId128(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID_128_RE.test(value);
}

/** Compute lowercase hex SHA-256 over a raw bearer token. */
export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time equality over ASCII/hex digests. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Fixed sanitized scope error envelope (zero stack traces, secrets, URLs, or existence oracle detail). */
export function sanitizedScopeError(code: ScopeErrorCode): SanitizedScopeError {
  const spec = ERROR_SPEC[code];
  return {
    error: code,
    code,
    http_status: spec.status,
    message: spec.message,
    side_effects: 'none',
  };
}

/** Convert a sanitized scope error into a standard MCP ToolResult. */
export function scopeErrorToToolResult(err: SanitizedScopeError): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(err) }], isError: true };
}

/** In-memory scoped grant store with constant-time token-hash lookup and revocation. */
export function createInMemoryScopedGrantStore(initialGrants: readonly ScopedCapabilityGrant[] = []) {
  const byTokenHash = new Map<string, ScopedCapabilityGrant>();
  const byGrantId = new Map<string, string>();
  const put = (grant: ScopedCapabilityGrant): void => {
    const hash = grant.token_sha256.toLowerCase();
    const copy: ScopedCapabilityGrant = { ...grant, token_sha256: hash };
    byTokenHash.set(hash, copy);
    byGrantId.set(copy.grant_id, hash);
  };
  for (const g of initialGrants) put(g);
  return {
    put,
    revoke(grantIdOrTokenHash: string, revokedAtMs = Date.now()): boolean {
      const hash = byGrantId.get(grantIdOrTokenHash) ?? grantIdOrTokenHash.toLowerCase();
      const existing = byTokenHash.get(hash);
      if (!existing) return false;
      byTokenHash.set(hash, { ...existing, revoked_at_ms: revokedAtMs });
      return true;
    },
    lookupByTokenSha256(tokenSha256: string): ScopedCapabilityGrant | null {
      const normalized = tokenSha256.toLowerCase();
      if (!SHA256_HEX_RE.test(normalized)) return null;
      const hit = byTokenHash.get(normalized);
      if (!hit || !timingSafeEqualHex(hit.token_sha256, normalized)) return null;
      return hit;
    },
  };
}

/** Per-attempt bounded read-budget tracker (default <= 20 MCP reads/attempt). */
export class ScopedAttemptBudget {
  private readonly counts = new Map<string, number>();
  private readonly maxKeys: number;

  constructor(maxKeys = 4096) {
    this.maxKeys = Math.max(16, maxKeys);
  }

  consumeRead(key: string, maxReads = SCOPED_MAX_MCP_READS_PER_ATTEMPT): boolean {
    const used = this.counts.get(key) ?? 0;
    if (used >= maxReads) return false;
    if (!this.counts.has(key) && this.counts.size >= this.maxKeys) {
      const oldest = this.counts.keys().next().value;
      if (oldest !== undefined) this.counts.delete(oldest);
    }
    this.counts.set(key, used + 1);
    return true;
  }

  readsUsed(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  reset(key?: string): void {
    if (key === undefined) this.counts.clear();
    else this.counts.delete(key);
  }
}

const defaultAttemptBudget = new ScopedAttemptBudget();

function readHeader(headers: ScopedHttpRequestLike['headers'], name: string): string | string[] | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    const v = (headers as Headers).get(name);
    return v === null ? undefined : v;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function hasQueryTokenParam(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return false;
  const qs = rawUrl.slice(qIdx + 1).split('#')[0] ?? '';
  const searchParams = new URLSearchParams(qs);
  for (const key of searchParams.keys()) {
    if (QUERY_TOKEN_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

/**
 * Step 1: Header-only Authorization: Bearer extraction hashed via SHA-256(token).
 * Rejects query-param tokens unconditionally and always emits Cache-Control: no-store.
 */
export function extractHeaderBearerToken(
  req: ScopedHttpRequestLike,
): { ok: true; token: string; token_sha256: string; headers: Record<string, string> }
  | { ok: false; error: SanitizedScopeError; headers: Record<string, string> } {
  const headers = { ...NO_STORE_HEADERS };
  if (hasQueryTokenParam(req.url)) {
    return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  }
  const rawAuth = readHeader(req.headers, 'authorization');
  if (typeof rawAuth !== 'string') {
    return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  }
  const match = BEARER_HEADER_RE.exec(rawAuth.trim());
  if (!match || !match[1]) {
    return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  }
  const token = match[1];
  return { ok: true, token, token_sha256: hashBearerToken(token), headers };
}

/** Check UTF-8 byte length of an HTTP request body against the 256 KiB cap. */
export function checkScopedHttpBodyBytes(
  body: string | Uint8Array,
  maxBytes = SCOPED_MAX_HTTP_BODY_BYTES,
): { ok: true; bytes: number } | { ok: false; bytes: number; error: SanitizedScopeError } {
  const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
  if (bytes > maxBytes) {
    return { ok: false, bytes, error: sanitizedScopeError('PAYLOAD_TOO_LARGE') };
  }
  return { ok: true, bytes };
}

/** Effective source allowlist for a scoped capability grant. */
export function grantAllowedSources(grant: ScopedCapabilityGrant): ReadonlySet<string> {
  if (grant.allowed_source_ids !== undefined) {
    return new Set(grant.allowed_source_ids.filter(s => typeof s === 'string' && s.length > 0 && s !== '__all__'));
  }
  if (grant.source_id && grant.source_id !== '__all__') {
    return new Set([grant.source_id]);
  }
  return new Set();
}

/** Check whether a tool name is permitted by a scoped capability grant (Step 3). */
export function isToolAllowedByScopedGrant(
  toolName: string,
  grant: ScopedCapabilityGrant,
  opMeta: Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'localOnly' | 'cliOnly'> | undefined = MANIFEST_BY_NAME.get(toolName),
): boolean {
  if (isRelayAuditToolName(toolName)) return false;
  if (!grant.allowed_tools.includes(toolName)) return false;
  if (!opMeta || opMeta.localOnly || opMeta.cliOnly) return false;
  if (grant.read_only !== false) {
    if (opMeta.mutating !== false || (opMeta.scope ?? 'read') !== 'read') return false;
  }
  return true;
}

/** Filter tools/list definitions strictly to what the scoped grant allows. */
export function filterToolsForScopedGrant<
  T extends Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'localOnly' | 'cliOnly'>,
>(ops: readonly T[], grant: ScopedCapabilityGrant): T[] {
  return ops.filter(op => isToolAllowedByScopedGrant(op.name, grant, op));
}

function parseQualifiedSkillSource(qualifiedId: string): { sourceId: string; name: string } | null {
  const parts = qualifiedId.split(':');
  if (parts.length !== 6 || parts[0] !== 'skill') return null;
  try {
    const sourceId = decodeURIComponent(parts[2]!);
    const name = decodeURIComponent(parts[5]!);
    return sourceId && name ? { sourceId, name } : null;
  } catch {
    return null;
  }
}

function skillMatchesAllowlist(candidate: string, allowed: ReadonlySet<string>, isNameOnly = false): boolean {
  if (allowed.has(candidate)) return true;
  if (!isNameOnly) return false;
  for (const entry of allowed) {
    const parsed = parseQualifiedSkillSource(entry);
    if (parsed && parsed.name === candidate) return true;
  }
  return false;
}

function checkStep4Params(
  toolName: string,
  params: Record<string, unknown>,
  grant: ScopedCapabilityGrant,
  effectiveSources: ReadonlySet<string>,
  allowedSkillIds: ReadonlySet<string> | null,
): boolean {
  if (params.namespace_id !== undefined) {
    if (typeof params.namespace_id !== 'string' || params.namespace_id !== grant.namespace_id) return false;
  }
  const participants = new Set<string>([grant.agent_id, ...(grant.allowed_participants ?? [])]);
  for (const key of ['agent_id', 'participant_id', 'sender_id', 'recipient_id'] as const) {
    if (params[key] !== undefined && (typeof params[key] !== 'string' || !participants.has(params[key] as string))) {
      return false;
    }
  }
  if (params.source_id !== undefined) {
    if (typeof params.source_id !== 'string' || params.source_id === '__all__' || !effectiveSources.has(params.source_id)) {
      return false;
    }
  }
  if (params.source_ids !== undefined) {
    if (!Array.isArray(params.source_ids) || params.source_ids.length === 0) return false;
    for (const s of params.source_ids) {
      if (typeof s !== 'string' || s === '__all__' || !effectiveSources.has(s)) return false;
    }
  }
  if (params.qualified_id !== undefined) {
    if (typeof params.qualified_id !== 'string' || params.qualified_id.length === 0) return false;
    if (params.qualified_id.startsWith('skill:')) {
      const parsed = parseQualifiedSkillSource(params.qualified_id);
      if (!parsed || !effectiveSources.has(parsed.sourceId)) return false;
    }
    if (allowedSkillIds && !skillMatchesAllowlist(params.qualified_id, allowedSkillIds, false)) return false;
  }
  if (params.skill_id !== undefined) {
    if (typeof params.skill_id !== 'string' || (allowedSkillIds && !skillMatchesAllowlist(params.skill_id, allowedSkillIds, false))) {
      return false;
    }
  }
  if (params.skill_ids !== undefined) {
    if (!Array.isArray(params.skill_ids)) return false;
    for (const sid of params.skill_ids) {
      if (typeof sid !== 'string' || (allowedSkillIds && !skillMatchesAllowlist(sid, allowedSkillIds, false))) return false;
    }
  }
  if ((toolName === 'get_skill' || toolName === 'get_skill_asset') && params.name !== undefined && params.qualified_id === undefined) {
    if (typeof params.name !== 'string' || (allowedSkillIds && !skillMatchesAllowlist(params.name, allowedSkillIds, true))) {
      return false;
    }
  }
  if (grant.allowed_slug_prefixes !== undefined && params.slug !== undefined) {
    if (typeof params.slug !== 'string') return false;
    const normalized = params.slug.replace(/^\/+/, '');
    if (!grant.allowed_slug_prefixes.some(p => normalized.startsWith(p.replace(/^\/+/, '')))) return false;
  }
  return true;
}

function checkStep4Resource(
  resource: ScopedResourceState,
  grant: ScopedCapabilityGrant,
  effectiveSources: ReadonlySet<string>,
  allowedSkillIds: ReadonlySet<string> | null,
): boolean {
  if (!resource.exists) return false;
  if (resource.namespace_id !== undefined && resource.namespace_id !== grant.namespace_id) return false;
  if (resource.source_id !== undefined && !effectiveSources.has(resource.source_id)) return false;
  if (resource.owner_only === true && grant.allow_owner_only !== true) return false;
  if (resource.participants !== undefined && !resource.participants.includes(grant.agent_id)) return false;
  if (allowedSkillIds !== null) {
    const id = resource.qualified_id ?? resource.skill_id;
    if (id !== undefined && !skillMatchesAllowlist(id, allowedSkillIds, false)) return false;
  }
  return true;
}

function checkStep5RevisionAndDrift(params: Record<string, unknown>, resource: ScopedResourceState | null): ScopeErrorCode | null {
  if (!resource) return null;
  if (typeof params.expected_revision === 'string' && resource.revision !== undefined && params.expected_revision !== resource.revision) {
    return 'REVISION_MISMATCH';
  }
  if (typeof params.revision === 'string' && resource.revision !== undefined && params.revision !== resource.revision) {
    return 'REVISION_MISMATCH';
  }
  if (typeof params.expected_sha256 === 'string' && resource.sha256 !== undefined && params.expected_sha256 !== resource.sha256) {
    return 'DRIFT';
  }
  if (typeof params.expected_lock_sha256 === 'string' && resource.lock_sha256 !== undefined && params.expected_lock_sha256 !== resource.lock_sha256) {
    return 'DRIFT';
  }
  return null;
}

/**
 * Execute the exact fixed 5-step zero-oracle authorization pipeline:
 * 1. Header-only Bearer token -> SHA-256 + Cache-Control: no-store
 * 2. Live revocation / expiry check -> REVOKED
 * 3. Tool allowlist + read-only / non-audit gate -> DENIED
 * 4. Namespace / source / skill / participant / owner-only / existence check -> identical 403 DENIED
 * 5. REVISION_MISMATCH / DRIFT ONLY after authz passes -> 409
 */
export async function evaluateScopedAuthz(
  toolName: string,
  params: Record<string, unknown> | undefined,
  ctx: ScopedGrantContext,
): Promise<ScopedAuthzResult> {
  const headers = { ...NO_STORE_HEADERS };
  const safeParams = params ?? {};
  const nowMs = (ctx.now ?? Date.now)();

  // Step 1: Header-only Bearer token hashed via SHA-256.
  let tokenSha256 = ctx.tokenSha256;
  if (ctx.request) {
    const extracted = extractHeaderBearerToken(ctx.request);
    if (!extracted.ok) return { ok: false, error: extracted.error, headers };
    tokenSha256 = extracted.token_sha256;
  }
  if (!tokenSha256 || !SHA256_HEX_RE.test(tokenSha256)) {
    return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  }

  // Step 2: Resolve live grant & fail closed if unknown, revoked, or expired.
  let grant: ScopedCapabilityGrant | null = null;
  if (ctx.grantStore) {
    grant = await ctx.grantStore.lookupByTokenSha256(tokenSha256);
  } else if (ctx.grant && timingSafeEqualHex(ctx.grant.token_sha256.toLowerCase(), tokenSha256.toLowerCase())) {
    grant = ctx.grant;
  }
  if (!grant || (grant.revoked_at_ms != null && grant.revoked_at_ms <= nowMs) || grant.expires_at_ms <= nowMs) {
    return { ok: false, error: sanitizedScopeError('REVOKED'), headers, token_sha256: tokenSha256, ...(grant ? { grant } : {}) };
  }

  // Step 3: Tool in explicit allowlist (+ read_only + non-audit).
  if (!isToolAllowedByScopedGrant(toolName, grant)) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  // Step 4: Namespace, source_id, allowed_skill_ids[], participant, owner_only, and existence check.
  const effectiveSources = grantAllowedSources(grant);
  const allowedSkillIds = grant.allowed_skill_ids !== undefined ? new Set(grant.allowed_skill_ids) : null;
  if (!checkStep4Params(toolName, safeParams, grant, effectiveSources, allowedSkillIds)) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  let resource: ScopedResourceState | null = null;
  if (ctx.resolveResource) {
    resource = await ctx.resolveResource(toolName, safeParams, grant);
    if (resource !== null && !checkStep4Resource(resource, grant, effectiveSources, allowedSkillIds)) {
      return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
    }
  }

  // Step 5: REVISION_MISMATCH / DRIFT strictly AFTER Steps 1-4 pass.
  const step5Err = checkStep5RevisionAndDrift(safeParams, resource);
  if (step5Err) {
    return { ok: false, error: sanitizedScopeError(step5Err), headers, grant, token_sha256: tokenSha256 };
  }

  return { ok: true, grant, token_sha256: tokenSha256, effectiveSources, allowedSkillIds, headers };
}

function recordAudit(
  sink: RelayAuditSink | undefined,
  grant: ScopedCapabilityGrant | undefined,
  tokenSha256: string | undefined,
  tool: string,
  outcome: 'allow' | 'deny' | 'error',
  code: string,
  startedMs: number,
  resultBytes?: number,
): void {
  if (!sink) return;
  sink.record({
    namespace_id: grant?.namespace_id ?? 'unknown',
    agent_id: grant?.agent_id ?? 'unknown',
    grant_id: grant?.grant_id ?? 'unknown',
    token_sha256: tokenSha256 ?? '0'.repeat(64),
    tool,
    outcome,
    code,
    latency_ms: Date.now() - startedMs,
    ...(resultBytes !== undefined ? { result_bytes: resultBytes } : {}),
  });
}

function sanitizeInnerErrorResult(result: ToolResult): SanitizedScopeError {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { code?: unknown; error?: unknown };
    const rawCode = String(parsed.code ?? parsed.error ?? '');
    if (rawCode === 'revision_changed' || rawCode === 'revision_unavailable') {
      return sanitizedScopeError('REVISION_MISMATCH');
    }
  } catch { /* fall through to DENIED */ }
  return sanitizedScopeError('DENIED');
}

function checkPostResultRevisionAndDrift(params: Record<string, unknown>, result: ToolResult): ScopeErrorCode | null {
  const hasRevCheck = typeof params.expected_revision === 'string' || typeof params.expected_sha256 === 'string' || typeof params.expected_lock_sha256 === 'string';
  if (!hasRevCheck) return null;
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
    if (typeof params.expected_revision === 'string' && typeof parsed.revision === 'string' && params.expected_revision !== parsed.revision) {
      return 'REVISION_MISMATCH';
    }
    const actualSha = typeof parsed.sha256 === 'string' ? parsed.sha256 : typeof parsed.excerpt_sha256 === 'string' ? parsed.excerpt_sha256 : undefined;
    if (typeof params.expected_sha256 === 'string' && actualSha !== undefined && params.expected_sha256 !== actualSha) {
      return 'DRIFT';
    }
    if (typeof params.expected_lock_sha256 === 'string' && typeof parsed.lock_sha256 === 'string' && params.expected_lock_sha256 !== parsed.lock_sha256) {
      return 'DRIFT';
    }
  } catch { /* ignore unparseable */ }
  return null;
}

/**
 * Full registry-level scoped execution wrapper:
 * Steps 1-5 authz -> read budget (<=20) -> timeout (5000ms) -> inner execution ->
 * post-authz Step 5 check -> UTF-8 result cap (<=64 KiB) -> async relay_audit.
 */
export async function enforceScopedToolCall(
  toolName: string,
  params: Record<string, unknown> | undefined,
  scopedCtx: ScopedGrantContext,
  executeInner: (authz: ScopedAuthzSuccess) => Promise<ToolResult>,
): Promise<ToolResult> {
  const startedMs = Date.now();
  const safeParams = params ?? {};
  const authz = await evaluateScopedAuthz(toolName, safeParams, scopedCtx);
  if (!authz.ok) {
    recordAudit(scopedCtx.auditSink, authz.grant, authz.token_sha256, toolName, 'deny', authz.error.code, startedMs);
    return scopeErrorToToolResult(authz.error);
  }

  const { grant } = authz;
  const budget = scopedCtx.budget ?? defaultAttemptBudget;
  const budgetKey = `${authz.token_sha256}:${scopedCtx.attemptId ?? grant.grant_id}`;
  const maxReads = grant.max_reads ?? SCOPED_MAX_MCP_READS_PER_ATTEMPT;
  if (!budget.consumeRead(budgetKey, maxReads)) {
    const err = sanitizedScopeError('BUDGET_EXCEEDED');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const timeoutMs = grant.read_timeout_ms ?? SCOPED_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let innerResult: ToolResult;
  try {
    const work = withScopedGrant(grant, () => executeInner(authz));
    const timeoutPromise = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(scopeErrorToToolResult(sanitizedScopeError('TIMEOUT')));
      }, timeoutMs);
      timer.unref?.();
    });
    innerResult = await Promise.race([work, timeoutPromise]);
  } catch {
    const err = sanitizedScopeError('DENIED');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  if (timedOut) {
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'error', 'TIMEOUT', startedMs);
    return innerResult;
  }

  if (innerResult.isError) {
    const sanitized = sanitizeInnerErrorResult(innerResult);
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', sanitized.code, startedMs);
    return scopeErrorToToolResult(sanitized);
  }

  const postStep5 = checkPostResultRevisionAndDrift(safeParams, innerResult);
  if (postStep5) {
    const err = sanitizedScopeError(postStep5);
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const maxResultBytes = grant.max_result_bytes ?? SCOPED_MAX_RESULT_BYTES;
  const resultBytes = Buffer.byteLength(JSON.stringify(innerResult), 'utf8');
  if (resultBytes > maxResultBytes) {
    const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs, resultBytes);
    return scopeErrorToToolResult(err);
  }

  recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'allow', 'OK', startedMs, resultBytes);
  return innerResult;
}

/**
 * Dispatch bridge invoked from dispatchToolCall when opts.scopedGrant is set.
 * Enforces Steps 1-5 + DB owner_only source check + split read budgets + UTF-8 caps.
 */
export async function dispatchScopedToolCall(
  engine: BrainEngine,
  name: string,
  params: Record<string, unknown> | undefined,
  opts: DispatchOpts,
  innerDispatch: (
    engine: BrainEngine,
    name: string,
    params: Record<string, unknown> | undefined,
    opts?: DispatchOpts,
  ) => Promise<ToolResult>,
): Promise<ToolResult> {
  const scopedCtx = opts.scopedGrant!;
  return enforceScopedToolCall(name, params, scopedCtx, async (authz) => {
    const liveSources = await filterScopedEngineSources(
      engine,
      authz.effectiveSources,
      authz.grant.allow_owner_only === true,
    );
    const liveSet = new Set(liveSources);
    const requestedSource = typeof params?.source_id === 'string' ? params.source_id : undefined;
    if (requestedSource !== undefined && !liveSet.has(requestedSource)) {
      return scopeErrorToToolResult(sanitizedScopeError('DENIED'));
    }
    if (liveSources.length === 0 && authz.effectiveSources.size > 0) {
      return scopeErrorToToolResult(sanitizedScopeError('DENIED'));
    }
    const cleanedParams = stripScopedMetaParams(name, params);
    const { scopedGrant: _drop, localFederatedSourceIds: _dropFed, ...restOpts } = opts;
    const confinedOpts: DispatchOpts = {
      ...restOpts,
      remote: true,
      transport: opts.transport ?? 'http',
      sourceId: requestedSource ?? liveSources[0] ?? '__denied__',
      allowedOps: new Set(authz.grant.allowed_tools),
      takesHoldersAllowList: ['world'],
      auth: {
        token: '',
        clientId: authz.grant.grant_id,
        clientName: authz.grant.agent_id,
        scopes: ['read'],
        sourceId: requestedSource ?? liveSources[0] ?? '__denied__',
        allowedSources: liveSources,
        allowedOperations: [...authz.grant.allowed_tools],
      },
    };
    return innerDispatch(engine, name, cleanedParams, confinedOpts);
  });
}

/** Resolve non-owner-only authorized DB sources for a scoped grant (fail-closed on owner_only sources). */
export async function filterScopedEngineSources(
  engine: BrainEngine,
  sources: ReadonlySet<string>,
  allowOwnerOnly: boolean,
): Promise<string[]> {
  const list = [...sources];
  if (list.length === 0) return [];
  if (allowOwnerOnly) return list;
  const rows = await engine.listActiveSourceConfigs();
  const active = new Map<string, boolean>();
  for (const row of rows) {
    if (row.archived) continue;
    const cfg = row.config && typeof row.config === 'object' ? (row.config as Record<string, unknown>) : null;
    active.set(row.id, cfg?.owner_only === true);
  }
  return list.filter(id => active.has(id) && active.get(id) === false);
}

/**
 * Strip middleware-level pre-check params (namespace_id, expected_sha256, expected_lock_sha256)
 * that individual GBrain read ops do not declare in their strict schema.
 */
export function stripScopedMetaParams(toolName: string, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!params) return params;
  const op = MANIFEST_BY_NAME.get(toolName);
  if (!op) return params;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if ((k === 'namespace_id' || k === 'expected_revision' || k === 'expected_sha256' || k === 'expected_lock_sha256') && !(k in op.params)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Express middleware for Streamable HTTP POST /mcp when scoped capability grants are enabled.
 * Enforces Cache-Control: no-store, header-only Bearer auth (rejecting query-param tokens),
 * 256 KiB UTF-8 HTTP body cap, and live Step 2 revocation/expiry before MCP transport runs.
 */
function enforceNoStoreHeader(res: Response): void {
  const origSetHeader = res.setHeader.bind(res);
  origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === 'cache-control') {
      return origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    return origSetHeader(name, value);
  }) as typeof res.setHeader;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
    const rewriteHeaders = (hdrs: unknown): unknown => {
      if (Array.isArray(hdrs)) {
        const out = [...hdrs];
        let found = false;
        for (let i = 0; i < out.length - 1; i += 2) {
          if (typeof out[i] === 'string' && out[i].toLowerCase() === 'cache-control') {
            out[i + 1] = CACHE_CONTROL_NO_STORE;
            found = true;
          }
        }
        if (!found) out.push('Cache-Control', CACHE_CONTROL_NO_STORE);
        return out;
      }
      if (hdrs && typeof hdrs === 'object') {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
          if (k.toLowerCase() !== 'cache-control') copy[k] = v;
        }
        copy['Cache-Control'] = CACHE_CONTROL_NO_STORE;
        return copy;
      }
      return hdrs;
    };
    if (rest.length === 1 && rest[0] && typeof rest[0] === 'object') {
      rest[0] = rewriteHeaders(rest[0]);
    } else if (rest.length >= 2 && rest[1] && typeof rest[1] === 'object') {
      rest[1] = rewriteHeaders(rest[1]);
    } else {
      origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    return (origWriteHead as (...a: unknown[]) => Response)(statusCode, ...rest);
  }) as typeof res.writeHead;
}

export function createScopedHttpPreAuthMiddleware(opts: {
  grantStore: ScopedGrantStore;
  auditSink?: RelayAuditSink;
  budget?: ScopedAttemptBudget;
  maxBodyBytes?: number;
  strictScopedOnly?: boolean;
  now?: () => number;
}) {
  const budget = opts.budget ?? new ScopedAttemptBudget();
  const maxBodyBytes = opts.maxBodyBytes ?? SCOPED_MAX_HTTP_BODY_BYTES;
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawUrl = req.originalUrl || req.url;
    if (hasQueryTokenParam(rawUrl)) {
      res.set('Cache-Control', CACHE_CONTROL_NO_STORE);
      const err = sanitizedScopeError('UNAUTHORIZED');
      res.status(err.http_status).json(err);
      return;
    }
    const extracted = extractHeaderBearerToken({ headers: req.headers, url: rawUrl });
    if (!extracted.ok) {
      if (opts.strictScopedOnly) {
        res.set('Cache-Control', CACHE_CONTROL_NO_STORE);
        res.status(extracted.error.http_status).json(extracted.error);
        return;
      }
      next();
      return;
    }
    const grant = await opts.grantStore.lookupByTokenSha256(extracted.token_sha256);
    if (!grant) {
      if (opts.strictScopedOnly) {
        res.set('Cache-Control', CACHE_CONTROL_NO_STORE);
        const err = sanitizedScopeError('REVOKED');
        res.status(err.http_status).json(err);
        return;
      }
      next();
      return;
    }
    enforceNoStoreHeader(res);
    const nowMs = (opts.now ?? Date.now)();
    if ((grant.revoked_at_ms != null && grant.revoked_at_ms <= nowMs) || grant.expires_at_ms <= nowMs) {
      const err = sanitizedScopeError('REVOKED');
      res.status(err.http_status).json(err);
      return;
    }
    const bodyCap = Math.min(maxBodyBytes, grant.max_body_bytes ?? maxBodyBytes);
    const cl = req.headers['content-length'];
    if (cl !== undefined) {
      const declared = Number.parseInt(Array.isArray(cl) ? cl[0]! : cl, 10);
      if (Number.isFinite(declared) && declared > bodyCap) {
        const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
        res.status(err.http_status).json(err);
        return;
      }
    }
    const allowedSources = [...grantAllowedSources(grant)];
    (req as unknown as Record<string, unknown>).scopedGrantContext = {
      tokenSha256: extracted.token_sha256,
      grantStore: opts.grantStore,
      grant,
      budget,
      auditSink: opts.auditSink,
      now: opts.now,
    } satisfies ScopedGrantContext;
    (req as unknown as Record<string, unknown>).auth = {
      token: extracted.token,
      clientId: grant.grant_id,
      clientName: grant.agent_id,
      scopes: ['read'],
      sourceId: allowedSources[0] ?? '__denied__',
      allowedSources,
      allowedOperations: [...grant.allowed_tools],
    };
    next();
  };
}
