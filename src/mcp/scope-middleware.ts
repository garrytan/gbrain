/**
 * Scoped MCP Capability Middleware (4-Tool Level 1 Only) — Strictly read-only,
 * DB-filtered, source-scoped MCP capability middleware.
 *
 * Strict 4-tool allowlist (every other tool fails closed with 403 DENIED, 0 budget):
 *   search, query, get_page, fetch.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { decodeDeepResearchId } from '../core/deep-research-id.ts';
import type { BrainEngine } from '../core/engine.ts';
import { inspectSlugLineAnchor } from '../core/line-anchors.ts';
import type { Operation, OperationMeta } from '../core/ops/contract.ts';
import { normalizeOptionalParams } from './validate-params.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { operationScopesAllowed } from '../core/scope.ts';
import { requestSignal, withRequestSignal } from '../core/request-signal.ts';
import { readHonorAliases, withCallerAccess } from '../core/search/private-visibility.ts';
import { remoteCallerAccess } from '../core/access/caller.ts';
import { computeExcerptSha256, isRelayAuditToolName, type RelayAuditSink } from './audit-receipts.ts';
import type { DispatchOpts, ToolResult } from './dispatch.ts';
import {
  clampSurface,
  filterOpsForSurface,
  minSurface,
  nestedHiddenParamKeys,
  nestedParamCallable,
  paramCallable,
  paramCeiling,
  paramValueOffSurface,
  type McpSurface,
} from './surface.ts';
import { filterScopedEngineSources, resolveScopedDbTarget } from './scope-db-targets.ts';
import {
  cloneScopedGrant,
  createInMemoryScopedGrantStore,
  resolveStoreBudget,
  ScopedAttemptBudget,
  timingSafeEqualHex,
} from './scope-grant-store.ts';
import { CACHE_CONTROL_NO_STORE, enforceNoStoreHeader, readBoundedStreamBody, sendClosedScopedHttpError } from './scope-http-helpers.ts';

export {
  CACHE_CONTROL_NO_STORE,
  createInMemoryScopedGrantStore,
  filterScopedEngineSources,
  ScopedAttemptBudget,
  timingSafeEqualHex,
};

export const SCOPED_MAX_MCP_READS_PER_ATTEMPT = 20;
export const SCOPED_READ_TIMEOUT_MS = 5_000;
export const SCOPED_MAX_RESULT_BYTES = 64 * 1024;
export const SCOPED_MAX_HTTP_BODY_BYTES = 256 * 1024;

/** Strict Level 1 4-tool read-only allowlist (zero 5th tool). */
export const SCOPED_ALLOWED_READ_OPS: ReadonlySet<string> = new Set([
  'search',
  'query',
  'get_page',
  'fetch',
]);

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
  /** Optional server-bound Level 1 audit metadata (never sourced from worker args/headers). */
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  worker_id?: string;
  allowed_tools: readonly string[];
  source_id?: string;
  allowed_source_ids?: readonly string[];
  allowed_participants?: readonly string[];
  /** Deferred: any defined non-null value is rejected fail-closed with 403 DENIED. */
  allowed_slug_prefixes?: readonly string[] | null;
  /** Deferred: allow_owner_only: true fails closed with 403 DENIED. */
  allow_owner_only?: boolean;
  /** Strictly read_only: true ONLY; read_only: false fails closed with 403 DENIED. */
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
  budget?: ScopedAttemptBudget;
  attachBudget?: (budget: ScopedAttemptBudget) => void;
}

export interface ScopedResourceState {
  exists: boolean;
  namespace_id?: string;
  source_id?: string;
  slug?: string;
  resolved_slug?: string;
  owner_only?: boolean;
  participants?: readonly string[];
  revision?: string;
  sha256?: string;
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
  engine?: BrainEngine;
  config?: Record<string, unknown>;
  allowedOps?: ReadonlySet<string>;
  surface?: McpSurface;
  surfaceCeiling?: McpSurface;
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

export interface ScopedStep5Verified {
  revision: boolean;
  sha256: boolean;
}

export interface ScopedAuthzSuccess {
  ok: true;
  grant: ScopedCapabilityGrant;
  token_sha256: string;
  effectiveSources: ReadonlySet<string>;
  liveSources: readonly string[];
  targetSlug?: string;
  targetSourceId?: string;
  resolvedSlug?: string;
  step4Revision?: string;
  headers: Record<string, string>;
  step5Verified: ScopedStep5Verified;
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

let cachedManifestByName: ReadonlyMap<string, OperationMeta> | null = null;
function manifestByName(): ReadonlyMap<string, OperationMeta> {
  if (!cachedManifestByName) {
    cachedManifestByName = new Map(OPERATION_MANIFEST.map(op => [op.name, op]));
  }
  return cachedManifestByName;
}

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

export function currentScopedGrant(): ScopedCapabilityGrant | undefined {
  return scopedGrantStorage.getStore();
}

export function withScopedGrant<T>(grant: ScopedCapabilityGrant, fn: () => Promise<T>): Promise<T> {
  return scopedGrantStorage.run(grant, fn);
}

export function generateOpaqueId128(): string {
  return randomBytes(16).toString('hex');
}

export function isOpaqueId128(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID_128_RE.test(value);
}

export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sanitizedScopeError(code: ScopeErrorCode): SanitizedScopeError {
  const spec = ERROR_SPEC[code];
  return { error: code, code, http_status: spec.status, message: spec.message, side_effects: 'none' };
}

export function scopeErrorToToolResult(err: SanitizedScopeError): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(err) }], isError: true };
}

function isOptionalNonEmptyString(v: unknown): boolean {
  return v === undefined || (typeof v === 'string' && v.trim().length > 0);
}

/** Fail-closed Level 1 grant policy validation. */
export function validateScopedGrantPolicy(grant: ScopedCapabilityGrant): boolean {
  if (typeof grant.grant_id !== 'string' || grant.grant_id.length === 0) return false;
  if (typeof grant.namespace_id !== 'string' || grant.namespace_id.length === 0) return false;
  if (typeof grant.agent_id !== 'string' || grant.agent_id.length === 0) return false;
  if (
    !isOptionalNonEmptyString(grant.run_id) ||
    !isOptionalNonEmptyString(grant.assignment_id) ||
    !isOptionalNonEmptyString(grant.question_id) ||
    !isOptionalNonEmptyString(grant.worker_id)
  ) {
    return false;
  }
  if (grant.read_only !== undefined && grant.read_only !== true) return false;
  if (grant.allow_owner_only === true) return false;
  if (grant.allowed_slug_prefixes !== undefined && grant.allowed_slug_prefixes !== null) return false;
  if (!Array.isArray(grant.allowed_tools)) return false;
  if (grantAllowedSources(grant).size === 0) return false;
  return true;
}

function isGrantExpiredOrRevoked(grant: ScopedCapabilityGrant, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return true;
  if (typeof grant.expires_at_ms !== 'number' || !Number.isFinite(grant.expires_at_ms) || grant.expires_at_ms <= nowMs) {
    return true;
  }
  if (grant.revoked_at_ms != null) {
    if (typeof grant.revoked_at_ms !== 'number' || !Number.isFinite(grant.revoked_at_ms) || grant.revoked_at_ms <= nowMs) {
      return true;
    }
  }
  return false;
}

/** Resolve a numeric scoped cap; NaN or <= 0 fails closed to 0. */
export function resolveScopedCap(requested: number | undefined, hardMax: number, defaultVal = hardMax): number {
  const safeMax = Number.isFinite(hardMax) && hardMax > 0 ? Math.floor(hardMax) : 0;
  const safeDefault = Number.isFinite(defaultVal) && defaultVal > 0 ? Math.min(safeMax, Math.floor(defaultVal)) : safeMax;
  if (requested === undefined) return safeDefault;
  if (typeof requested !== 'number' || Number.isNaN(requested) || requested <= 0) return 0;
  if (!Number.isFinite(requested)) return safeMax;
  return Math.min(safeMax, Math.floor(requested));
}

export function clampScopedBodyBytes(requested: number | undefined, hardMax = SCOPED_MAX_HTTP_BODY_BYTES): number {
  return Math.max(1, resolveScopedCap(requested, hardMax, hardMax));
}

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
  for (const key of new URLSearchParams(qs).keys()) {
    if (QUERY_TOKEN_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

export function extractHeaderBearerToken(
  req: ScopedHttpRequestLike,
): { ok: true; token: string; token_sha256: string; headers: Record<string, string> }
  | { ok: false; error: SanitizedScopeError; headers: Record<string, string> } {
  const headers = { ...NO_STORE_HEADERS };
  if (hasQueryTokenParam(req.url)) return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  const rawAuth = readHeader(req.headers, 'authorization');
  if (typeof rawAuth !== 'string') return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  const match = BEARER_HEADER_RE.exec(rawAuth.trim());
  if (!match || !match[1]) return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  return { ok: true, token: match[1], token_sha256: hashBearerToken(match[1]), headers };
}

export function checkScopedHttpBodyBytes(
  body: string | Uint8Array,
  maxBytes = SCOPED_MAX_HTTP_BODY_BYTES,
): { ok: true; bytes: number } | { ok: false; bytes: number; error: SanitizedScopeError } {
  const cap = resolveScopedCap(maxBytes, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);
  const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
  if (bytes > cap) return { ok: false, bytes, error: sanitizedScopeError('PAYLOAD_TOO_LARGE') };
  return { ok: true, bytes };
}

export function grantAllowedSources(grant: ScopedCapabilityGrant): ReadonlySet<string> {
  if (grant.allowed_source_ids !== undefined) {
    if (!Array.isArray(grant.allowed_source_ids)) return new Set();
    return new Set(grant.allowed_source_ids.filter(s => typeof s === 'string' && s.trim().length > 0 && s !== '__all__'));
  }
  if (typeof grant.source_id === 'string' && grant.source_id.trim().length > 0 && grant.source_id !== '__all__') return new Set([grant.source_id]);
  return new Set();
}

export function isToolAllowedByScopedGrant(
  toolName: string,
  grant: ScopedCapabilityGrant,
  opMeta: Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'requiredScopes' | 'agentCallable' | 'localOnly' | 'cliOnly'> | undefined = manifestByName().get(toolName),
): boolean {
  if (!validateScopedGrantPolicy(grant)) return false;
  if (isRelayAuditToolName(toolName)) return false;
  if (!SCOPED_ALLOWED_READ_OPS.has(toolName)) return false;
  if (!grant.allowed_tools.includes(toolName)) return false;
  if (!opMeta || opMeta.localOnly || opMeta.cliOnly || opMeta.mutating !== false) return false;
  return operationScopesAllowed(['read'], opMeta);
}

export function filterToolsForScopedGrant<
  T extends Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'requiredScopes' | 'agentCallable' | 'localOnly' | 'cliOnly'>,
>(ops: readonly T[], grant: ScopedCapabilityGrant): T[] {
  if (!validateScopedGrantPolicy(grant)) return [];
  return ops.filter(op => isToolAllowedByScopedGrant(op.name, grant, op));
}

function resolveEffectiveScopedSurface(ctx: Pick<ScopedGrantContext, 'surface' | 'surfaceCeiling'>): { surface: McpSurface; ceiling: McpSurface } {
  const ceiling = clampSurface(ctx.surfaceCeiling ?? ctx.surface ?? 'full');
  const surface = minSurface(clampSurface(ctx.surface ?? ceiling), ceiling);
  return { surface, ceiling };
}

/** Pre-budget Step 3 surface confinement check matching dispatch.ts normalizeOptionalParams + paramNotOnSurface semantics. */
function checkStep3SurfaceConfinement(toolName: string, params: Record<string, unknown>, surface: McpSurface): boolean {
  if (surface === 'full') return true;
  const opMeta = manifestByName().get(toolName);
  if (!opMeta || filterOpsForSurface([opMeta], surface).length === 0) return false;
  const normalized = normalizeOptionalParams(opMeta as unknown as Operation, params);
  for (const key of Object.keys(normalized)) {
    if (!paramCallable(opMeta, key, surface)) return false;
    const cap = paramCeiling(opMeta, key, surface);
    if (cap !== undefined && typeof normalized[key] === 'number' && (normalized[key] as number) > cap) return false;
  }
  if (nestedHiddenParamKeys(opMeta, normalized, surface).some(p => !nestedParamCallable(opMeta, p, surface))) return false;
  return paramValueOffSurface(opMeta, normalized, surface) === undefined;
}

function isNonFalseFlag(v: unknown): boolean {
  return v !== undefined && v !== false;
}

function checkStep4Params(
  toolName: string,
  params: Record<string, unknown>,
  grant: ScopedCapabilityGrant,
  effectiveSources: ReadonlySet<string>,
): boolean {
  if (params.namespace_id !== undefined) {
    if (typeof params.namespace_id !== 'string' || params.namespace_id !== grant.namespace_id) return false;
  }
  if (
    isNonFalseFlag(params.all_sources) ||
    isNonFalseFlag(params.include_quarantined) ||
    isNonFalseFlag(params.include_private) ||
    params.room !== undefined
  ) {
    return false;
  }
  if (toolName === 'get_page' || toolName === 'fetch') {
    if (
      isNonFalseFlag(params.include_deleted) ||
      isNonFalseFlag(params.deleted) ||
      params.version !== undefined ||
      params.as_of !== undefined ||
      params.known_as_of !== undefined
    ) {
      return false;
    }
  }
  if (toolName === 'query' || toolName === 'search') {
    if (
      params.explain_target !== undefined ||
      isNonFalseFlag(params.explain) ||
      isNonFalseFlag(params.expand) ||
      params.mode !== undefined
    ) {
      return false;
    }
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
  if (params.prefer_source_id !== undefined) {
    if (typeof params.prefer_source_id !== 'string' || params.prefer_source_id === '__all__' || !effectiveSources.has(params.prefer_source_id)) {
      return false;
    }
  }
  if (params.source_ids !== undefined) {
    if (!Array.isArray(params.source_ids) || params.source_ids.length === 0) return false;
    for (const s of params.source_ids) {
      if (typeof s !== 'string' || s === '__all__' || !effectiveSources.has(s)) return false;
    }
  }
  if (toolName === 'fetch' && params.id !== undefined) {
    if (typeof params.id !== 'string' || params.id.trim().length === 0) return false;
    try {
      const decoded = decodeDeepResearchId(params.id);
      if (decoded && !effectiveSources.has(decoded.sourceId)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function checkStep4Resource(
  resource: ScopedResourceState,
  grant: ScopedCapabilityGrant,
  effectiveSources: ReadonlySet<string>,
): boolean {
  if (!resource.exists) return false;
  if (resource.namespace_id !== undefined && resource.namespace_id !== grant.namespace_id) return false;
  if (resource.source_id !== undefined && !effectiveSources.has(resource.source_id)) return false;
  if (resource.owner_only === true && grant.allow_owner_only !== true) return false;
  if (resource.participants !== undefined && !resource.participants.includes(grant.agent_id)) return false;
  return true;
}

function checkStep5RevisionAndDrift(
  params: Record<string, unknown>,
  resource: ScopedResourceState | null,
): { error: ScopeErrorCode | null; verified: ScopedStep5Verified } {
  const verified: ScopedStep5Verified = { revision: false, sha256: false };
  if ('expected_revision' in params && params.expected_revision !== undefined) {
    if (typeof params.expected_revision !== 'string' || params.expected_revision.trim().length === 0) {
      return { error: 'REVISION_MISMATCH', verified };
    }
    if (resource?.revision !== undefined) {
      if (params.expected_revision !== resource.revision) return { error: 'REVISION_MISMATCH', verified };
      verified.revision = true;
    }
  }
  if ('expected_sha256' in params && params.expected_sha256 !== undefined) {
    if (typeof params.expected_sha256 !== 'string' || !SHA256_HEX_RE.test(params.expected_sha256.toLowerCase())) {
      return { error: 'DRIFT', verified };
    }
    if (resource?.sha256 !== undefined) {
      if (!timingSafeEqualHex(params.expected_sha256.toLowerCase(), resource.sha256.toLowerCase())) {
        return { error: 'DRIFT', verified };
      }
      verified.sha256 = true;
    }
  }
  return { error: null, verified };
}

/**
 * Fixed 5-step zero-oracle authorization pipeline:
 * 1. Header-only Bearer token -> SHA-256 + Cache-Control: no-store
 * 2. Live revocation / expiry check -> 401 REVOKED (exact tokenSha256 budget eviction)
 * 3. Grant policy + strict 4-tool allowlist + surface confinement -> 403 DENIED
 * 4. DB-first live source & target eligibility + Step-4 sha256 -> 403 DENIED
 * 5. REVISION_MISMATCH / DRIFT strictly AFTER Steps 1-4 and BEFORE budget.consumeRead -> 409
 */
export async function evaluateScopedAuthz(
  toolName: string,
  params: Record<string, unknown> | undefined,
  ctx: ScopedGrantContext,
): Promise<ScopedAuthzResult> {
  const headers = { ...NO_STORE_HEADERS };
  const safeParams = params ?? {};
  const nowMs = (ctx.now ?? Date.now)();

  let tokenSha256 = ctx.tokenSha256;
  if (ctx.request) {
    const extracted = extractHeaderBearerToken(ctx.request);
    if (!extracted.ok) return { ok: false, error: extracted.error, headers };
    tokenSha256 = extracted.token_sha256;
  }
  if (!tokenSha256 || !SHA256_HEX_RE.test(tokenSha256)) {
    return { ok: false, error: sanitizedScopeError('UNAUTHORIZED'), headers };
  }

  let grant: ScopedCapabilityGrant | null = null;
  if (ctx.grantStore) {
    grant = await ctx.grantStore.lookupByTokenSha256(tokenSha256);
  } else if (ctx.grant && timingSafeEqualHex(ctx.grant.token_sha256.toLowerCase(), tokenSha256.toLowerCase())) {
    grant = cloneScopedGrant(ctx.grant);
  }
  if (!grant || isGrantExpiredOrRevoked(grant, nowMs)) {
    if (grant && (ctx.budget || ctx.grantStore)) resolveStoreBudget(ctx.grantStore, ctx.budget).evictGrant(grant.grant_id, tokenSha256);
    return { ok: false, error: sanitizedScopeError('REVOKED'), headers, token_sha256: tokenSha256, ...(grant ? { grant } : {}) };
  }

  const { surface } = resolveEffectiveScopedSurface(ctx);
  if (
    !isToolAllowedByScopedGrant(toolName, grant) ||
    (ctx.allowedOps !== undefined && !ctx.allowedOps.has(toolName)) ||
    !checkStep3SurfaceConfinement(toolName, safeParams, surface)
  ) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  const declaredSources = grantAllowedSources(grant);
  let liveSources: string[] = [...declaredSources];
  let effectiveSources: ReadonlySet<string> = declaredSources;
  if (ctx.engine) {
    liveSources = await filterScopedEngineSources(ctx.engine, declaredSources, false);
    effectiveSources = new Set(liveSources);
  }
  if (liveSources.length === 0) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }
  if (!checkStep4Params(toolName, safeParams, grant, effectiveSources)) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  let resource: ScopedResourceState | null = null;
  if (ctx.engine) {
    const baseAccess = await remoteCallerAccess(ctx.engine, undefined, undefined, 'http', null, undefined, true);
    await readHonorAliases(ctx.engine, { onError: 'fail_closed' });
    const dbCheck = await withCallerAccess(
      { ...baseAccess, hidePrivate: true, owner: false, privateReadableSources: [], privateFactSources: [], strictScopedPrivacy: true, remotePolicy: { ...(baseAccess.remotePolicy ?? { restricted: true }), privacyRelaxed: false } },
      () => resolveScopedDbTarget(ctx.engine!, toolName, safeParams, grant, liveSources, effectiveSources, ctx.config),
    );
    if (dbCheck.checked) {
      if (!dbCheck.resource || !checkStep4Resource(dbCheck.resource, grant, effectiveSources)) {
        return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
      }
      resource = dbCheck.resource;
    }
  }
  if (ctx.resolveResource) {
    const custom = await ctx.resolveResource(toolName, safeParams, grant);
    if (custom !== null) {
      if (!checkStep4Resource(custom, grant, effectiveSources)) {
        return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
      }
      resource = resource ? { ...resource, ...custom } : custom;
    }
  }

  const step5 = checkStep5RevisionAndDrift(safeParams, resource);
  if (step5.error) {
    return { ok: false, error: sanitizedScopeError(step5.error), headers, grant, token_sha256: tokenSha256 };
  }

  return {
    ok: true,
    grant,
    token_sha256: tokenSha256,
    effectiveSources,
    liveSources,
    ...(resource?.slug ? { targetSlug: resource.slug } : {}),
    ...(resource?.source_id ? { targetSourceId: resource.source_id } : {}),
    ...(resource?.resolved_slug ? { resolvedSlug: resource.resolved_slug } : {}),
    ...(resource?.revision ? { step4Revision: resource.revision } : {}),
    headers,
    step5Verified: step5.verified,
  };
}

function statusForAuditCode(outcome: 'allow' | 'deny' | 'error', code: string): number {
  if (outcome === 'allow') return 200;
  return ERROR_SPEC[code as ScopeErrorCode]?.status ?? 403;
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
  target?: { slug?: string; lookupKey?: string; sourceId?: string },
): void {
  if (!sink) return;
  sink.record({
    namespace_id: grant?.namespace_id ?? 'unknown',
    agent_id: grant?.agent_id ?? 'unknown',
    worker_id: grant?.worker_id ?? grant?.agent_id ?? 'unknown',
    grant_id: grant?.grant_id ?? 'unknown',
    token_sha256: tokenSha256 ?? '0'.repeat(64),
    tool: String(tool ?? 'unknown').slice(0, 128),
    outcome,
    ok: outcome === 'allow',
    status: statusForAuditCode(outcome, code),
    code,
    latency_ms: Math.max(0, Date.now() - startedMs),
    ...(resultBytes !== undefined ? { result_bytes: resultBytes, byte_length: resultBytes } : {}),
    ...(grant?.run_id !== undefined ? { run_id: grant.run_id } : {}),
    ...(grant?.assignment_id !== undefined ? { assignment_id: grant.assignment_id } : {}),
    ...(grant?.question_id !== undefined ? { question_id: grant.question_id } : {}),
    ...(outcome === 'allow' && target?.slug ? { gbrain_slug: target.slug } : {}),
    ...(outcome === 'allow' && target?.lookupKey ? { gbrain_lookup_key: target.lookupKey } : {}),
    ...(outcome === 'allow' && target?.sourceId ? { gbrain_source_id: target.sourceId } : {}),
  });
}

export function recordScopedAuditEvent(
  scopedCtx: ScopedGrantContext | undefined,
  tool: string,
  outcome: 'allow' | 'deny' | 'error',
  code: string,
  resultBytes?: number,
  startedMs = Date.now(),
): void {
  if (!scopedCtx?.auditSink) return;
  recordAudit(scopedCtx.auditSink, scopedCtx.grant, scopedCtx.tokenSha256, tool, outcome, code, startedMs, resultBytes);
}

function extractAllowedAuditTarget(toolName: string, authz: ScopedAuthzSuccess, result: ToolResult): { slug?: string; lookupKey?: string; sourceId?: string } | undefined {
  const fallbackSource = authz.targetSourceId ?? (authz.liveSources.length === 1 ? authz.liveSources[0] : undefined);
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '');
    if (toolName === 'get_page' || toolName === 'fetch') {
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const slug = typeof parsed.slug === 'string' && parsed.slug.length > 0 ? parsed.slug : undefined;
        const id = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
        const meta = parsed.metadata && typeof parsed.metadata === 'object' && !Array.isArray(parsed.metadata)
          ? (parsed.metadata as Record<string, unknown>)
          : undefined;
        const parsedSource = typeof parsed.source_id === 'string' && parsed.source_id.length > 0
          ? parsed.source_id
          : typeof meta?.source_id === 'string' && meta.source_id.length > 0
            ? meta.source_id
            : fallbackSource;
        if (slug) return { slug, lookupKey: slug, ...(parsedSource ? { sourceId: parsedSource } : {}) };
        if (id) {
          try {
            const dec = decodeDeepResearchId(id);
            const canonical = dec?.slug ?? id;
            const src = dec?.sourceId ?? parsedSource;
            return { slug: canonical, lookupKey: canonical, ...(src ? { sourceId: src } : {}) };
          } catch {
            return { slug: id, lookupKey: id, ...(parsedSource ? { sourceId: parsedSource } : {}) };
          }
        }
      }
      return authz.targetSlug ? { slug: authz.targetSlug, lookupKey: authz.targetSlug, ...(fallbackSource ? { sourceId: fallbackSource } : {}) } : (fallbackSource ? { sourceId: fallbackSource } : undefined);
    }
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results) ? (parsed as { results: unknown[] }).results : null);
    if (rows && rows.length > 0) {
      const first = rows[0] as Record<string, unknown> | undefined;
      const firstSrc = first && typeof first.source_id === 'string' && first.source_id.length > 0 ? first.source_id : fallbackSource;
      if (first && typeof first.slug === 'string' && first.slug.length > 0) {
        return { slug: first.slug, lookupKey: first.slug, ...(firstSrc ? { sourceId: firstSrc } : {}) };
      }
      if (first && typeof first.id === 'string' && first.id.length > 0) {
        try {
          const dec = decodeDeepResearchId(first.id);
          const canonical = dec?.slug ?? first.id;
          const src = dec?.sourceId ?? firstSrc;
          return { slug: canonical, lookupKey: canonical, ...(src ? { sourceId: src } : {}) };
        } catch {
          return { slug: first.id, lookupKey: first.id, ...(firstSrc ? { sourceId: firstSrc } : {}) };
        }
      }
    }
  } catch {}
  return authz.targetSlug
    ? { slug: authz.targetSlug, lookupKey: authz.targetSlug, ...(fallbackSource ? { sourceId: fallbackSource } : {}) }
    : (fallbackSource ? { sourceId: fallbackSource } : undefined);
}

function sanitizeInnerErrorResult(result: ToolResult): SanitizedScopeError {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { code?: unknown; error?: unknown };
    const rawCode = String(parsed.code ?? parsed.error ?? '');
    if (rawCode === 'revision_changed') return sanitizedScopeError('REVISION_MISMATCH');
    if (rawCode === 'result_too_large' || rawCode === 'page_too_large_for_inline') return sanitizedScopeError('PAYLOAD_TOO_LARGE');
  } catch {}
  return sanitizedScopeError('DENIED');
}

function isPartialBodyModeDiscriminator(parsed: Record<string, unknown>): boolean {
  if (typeof parsed.body !== 'string') return false;
  if (
    parsed.body !== 'window' &&
    parsed.body !== 'outline' &&
    parsed.body !== 'none' &&
    parsed.body !== 'section' &&
    parsed.body !== 'grep'
  ) {
    return false;
  }
  return 'window' in parsed || 'outline' in parsed || 'section' in parsed || 'grep' in parsed || 'size' in parsed || 'body_omitted' in parsed;
}

function derivePostResultSha256(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.sha256 === 'string' && parsed.sha256.length > 0) return parsed.sha256;
  if (typeof parsed.excerpt_sha256 === 'string' && parsed.excerpt_sha256.length > 0) return parsed.excerpt_sha256;
  if (parsed.window && typeof parsed.window === 'object' && !Array.isArray(parsed.window)) {
    const winText = (parsed.window as Record<string, unknown>).text;
    if (typeof winText === 'string') return computeExcerptSha256(winText);
  }
  if (parsed.section && typeof parsed.section === 'object' && !Array.isArray(parsed.section)) {
    const secText = (parsed.section as Record<string, unknown>).text;
    if (typeof secText === 'string') return computeExcerptSha256(secText);
  }
  if (parsed.grep && typeof parsed.grep === 'object' && !Array.isArray(parsed.grep)) {
    const blocks = (parsed.grep as Record<string, unknown>).blocks;
    if (Array.isArray(blocks)) {
      const texts = blocks.map(b => (b && typeof b === 'object' && typeof (b as Record<string, unknown>).text === 'string' ? (b as Record<string, unknown>).text as string : null)).filter((t): t is string => t !== null);
      if (texts.length === blocks.length && texts.length > 0) return computeExcerptSha256(texts.join('\n'));
    }
  }
  if (typeof parsed.content === 'string') return computeExcerptSha256(parsed.content);
  if (typeof parsed.compiled_truth === 'string') return computeExcerptSha256(parsed.compiled_truth);
  if (typeof parsed.body === 'string' && !isPartialBodyModeDiscriminator(parsed)) return computeExcerptSha256(parsed.body);
  if (typeof parsed.excerpt === 'string') return computeExcerptSha256(parsed.excerpt);
  if (typeof parsed.text === 'string') return computeExcerptSha256(parsed.text);
  if (typeof parsed.content_hash === 'string' && parsed.content_hash.length > 0) return parsed.content_hash;
  return undefined;
}

function callerRequestedPartialBody(params: Record<string, unknown>, targetSlug?: string): boolean {
  const b = params.body;
  if (b === 'none' || b === 'outline' || b === 'window' || b === 'section' || b === 'grep') return true;
  if (params.lines !== undefined || params.around_chunk_id !== undefined || params.section !== undefined || params.grep !== undefined) return true;
  return typeof params.slug === 'string' && params.slug !== targetSlug && inspectSlugLineAnchor(params.slug).kind === 'anchor';
}

function checkPostResultRevisionAndDrift(
  params: Record<string, unknown>,
  result: ToolResult,
  verified: ScopedStep5Verified,
  step4Revision?: string,
  targetSlug?: string,
): ScopeErrorCode | null {
  const wantsRev = 'expected_revision' in params && params.expected_revision !== undefined;
  const wantsSha = 'expected_sha256' in params && params.expected_sha256 !== undefined;
  if (!wantsRev && !wantsSha) return null;
  if (wantsRev && (typeof params.expected_revision !== 'string' || params.expected_revision.trim().length === 0)) return 'REVISION_MISMATCH';
  if (wantsSha && (typeof params.expected_sha256 !== 'string' || !SHA256_HEX_RE.test(params.expected_sha256.toLowerCase()))) return 'DRIFT';

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(result.content[0]?.text ?? '');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (wantsRev && !verified.revision) return 'REVISION_MISMATCH';
      if (wantsSha && !verified.sha256) return 'DRIFT';
      return null;
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    if (wantsRev && !verified.revision) return 'REVISION_MISMATCH';
    if (wantsSha && !verified.sha256) return 'DRIFT';
    return null;
  }

  const meta = parsed.metadata && typeof parsed.metadata === 'object' && !Array.isArray(parsed.metadata)
    ? (parsed.metadata as Record<string, unknown>) : null;
  const actualRev = typeof parsed.revision === 'string' ? parsed.revision : (typeof meta?.revision === 'string' ? meta.revision : undefined);
  if (wantsRev) {
    if (actualRev !== undefined) {
      if (actualRev !== params.expected_revision) return 'REVISION_MISMATCH';
    } else if (!verified.revision) return 'REVISION_MISMATCH';
  }
  if (wantsSha) {
    if (verified.sha256 && step4Revision && actualRev !== undefined && actualRev !== step4Revision) return 'DRIFT';
    const explicitSha = typeof parsed.sha256 === 'string' && parsed.sha256.length > 0
      ? parsed.sha256
      : (typeof parsed.excerpt_sha256 === 'string' && parsed.excerpt_sha256.length > 0 ? parsed.excerpt_sha256 : undefined);
    const allowPartialSkip = verified.sha256 && isPartialBodyModeDiscriminator(parsed) && callerRequestedPartialBody(params, targetSlug) && !('auto_reason' in parsed && parsed.auto_reason != null);
    const actualSha = explicitSha ?? (allowPartialSkip ? undefined : derivePostResultSha256(parsed));
    if (actualSha !== undefined) {
      if (!timingSafeEqualHex(actualSha.toLowerCase(), (params.expected_sha256 as string).toLowerCase())) return 'DRIFT';
    } else if (!verified.sha256 || (isPartialBodyModeDiscriminator(parsed) && !allowPartialSkip)) return 'DRIFT';
  }
  return null;
}

export async function runScopedWithTimeout<T>(
  workFactory: () => Promise<T>,
  timeoutMs: number,
): Promise<{ status: 'ok'; value: T } | { status: 'timeout' } | { status: 'error'; error: unknown }> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { status: 'timeout' };
  const controller = new AbortController();
  const outer = requestSignal();
  const onOuterAbort = () => controller.abort(outer?.reason ?? new Error('scoped_aborted'));
  if (outer) {
    if (outer.aborted) onOuterAbort();
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const work = withRequestSignal(controller.signal, () => Promise.resolve().then(workFactory));
  work.catch(() => {});
  const timeoutPromise = new Promise<{ status: 'timeout' }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('scoped_timeout'));
      resolve({ status: 'timeout' });
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([
      work.then((value): { status: 'ok'; value: T } => ({ status: 'ok', value })),
      timeoutPromise,
    ]);
    return timedOut ? { status: 'timeout' } : outcome;
  } catch (error) {
    return timedOut ? { status: 'timeout' } : { status: 'error', error };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onOuterAbort);
  }
}

export async function enforceScopedToolCall(
  toolName: string,
  params: Record<string, unknown> | undefined,
  scopedCtx: ScopedGrantContext,
  executeInner: (authz: ScopedAuthzSuccess) => Promise<ToolResult>,
): Promise<ToolResult> {
  const startedMs = Date.now();
  const safeParams = params ?? {};
  const fail = (
    code: ScopeErrorCode,
    outcome: 'deny' | 'error',
    grant = scopedCtx.grant,
    tokSha = scopedCtx.tokenSha256,
    bytes?: number,
  ): ToolResult => {
    const err = sanitizedScopeError(code);
    recordAudit(scopedCtx.auditSink, grant, tokSha, toolName, outcome, err.code, startedMs, bytes);
    return scopeErrorToToolResult(err);
  };

  const preTimeoutMs = resolveScopedCap(scopedCtx.grant?.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
  if (preTimeoutMs <= 0) return fail('TIMEOUT', 'error');

  const authzOutcome = await runScopedWithTimeout(() => evaluateScopedAuthz(toolName, safeParams, scopedCtx), preTimeoutMs);
  if (authzOutcome.status !== 'ok') return fail(authzOutcome.status === 'timeout' ? 'TIMEOUT' : 'DENIED', 'error');
  const authz = authzOutcome.value;
  if (!authz.ok) return fail(authz.error.code, 'deny', authz.grant, authz.token_sha256);

  const { grant } = authz;
  const totalTimeoutMs = resolveScopedCap(grant.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
  const remainingTimeoutMs = totalTimeoutMs - (Date.now() - startedMs);
  if (totalTimeoutMs <= 0 || remainingTimeoutMs <= 0) return fail('TIMEOUT', 'error', grant, authz.token_sha256);

  const maxResultBytes = resolveScopedCap(grant.max_result_bytes, SCOPED_MAX_RESULT_BYTES, SCOPED_MAX_RESULT_BYTES);
  if (maxResultBytes <= 0) return fail('PAYLOAD_TOO_LARGE', 'deny', grant, authz.token_sha256, 0);

  const budget = resolveStoreBudget(scopedCtx.grantStore, scopedCtx.budget);
  const budgetKey = `${authz.token_sha256}:${scopedCtx.attemptId ?? grant.grant_id}`;
  const maxReads = resolveScopedCap(grant.max_reads, SCOPED_MAX_MCP_READS_PER_ATTEMPT, SCOPED_MAX_MCP_READS_PER_ATTEMPT);
  const nowMs = (scopedCtx.now ?? Date.now)();
  if (maxReads <= 0 || !budget.consumeRead(budgetKey, maxReads, {
    expiresAtMs: grant.expires_at_ms, nowMs, namespaceId: grant.namespace_id, grantId: grant.grant_id, tokenSha256: authz.token_sha256,
  })) {
    return fail('BUDGET_EXCEEDED', 'deny', grant, authz.token_sha256);
  }

  const execOutcome = await runScopedWithTimeout(() => withScopedGrant(grant, () => executeInner(authz)), remainingTimeoutMs);
  if (execOutcome.status !== 'ok') return fail(execOutcome.status === 'timeout' ? 'TIMEOUT' : 'DENIED', 'error', grant, authz.token_sha256);
  const innerResult = execOutcome.value;
  if (innerResult.isError) return fail(sanitizeInnerErrorResult(innerResult).code, 'deny', grant, authz.token_sha256);

  const cleanResult: ToolResult = { content: innerResult.content.slice(0, 1) };
  if (toolName === 'get_page' || toolName === 'fetch') {
    try {
      const parsed = JSON.parse(cleanResult.content[0]?.text ?? '');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const meta = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? (obj.metadata as Record<string, unknown>) : null;
        if (
          (toolName === 'get_page' && obj.error === 'ambiguous_slug') ||
          Boolean(obj.quarantined) || Boolean(meta?.quarantined) ||
          Boolean(obj.deleted_at) || Boolean(meta?.deleted_at)
        ) {
          return fail('DENIED', 'deny', grant, authz.token_sha256);
        }
      }
    } catch {}
  }

  const postStep5 = checkPostResultRevisionAndDrift(safeParams, cleanResult, authz.step5Verified, authz.step4Revision, authz.targetSlug);
  if (postStep5) return fail(postStep5, 'deny', grant, authz.token_sha256);

  const resultBytes = Buffer.byteLength(JSON.stringify(cleanResult), 'utf8');
  if (resultBytes > maxResultBytes) {
    return fail('PAYLOAD_TOO_LARGE', 'deny', grant, authz.token_sha256, resultBytes);
  }

  const target = extractAllowedAuditTarget(toolName, authz, cleanResult);
  recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'allow', 'OK', startedMs, resultBytes, target);
  return cleanResult;
}

export function scopeRefusalForEngine(scopedCtx: ScopedGrantContext, toolName: string): ToolResult {
  const err = sanitizedScopeError('DENIED');
  recordScopedAuditEvent(scopedCtx, toolName, 'deny', err.code);
  return scopeErrorToToolResult(err);
}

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
  const mergedAllowedOps = opts.scopedGrant!.allowedOps && opts.allowedOps
    ? new Set([...opts.scopedGrant!.allowedOps].filter(op => opts.allowedOps!.has(op)))
    : (opts.scopedGrant!.allowedOps ?? opts.allowedOps);
  const combinedCeiling = opts.surfaceCeiling && opts.scopedGrant!.surfaceCeiling
    ? minSurface(clampSurface(opts.surfaceCeiling), clampSurface(opts.scopedGrant!.surfaceCeiling))
    : (opts.surfaceCeiling ?? opts.scopedGrant!.surfaceCeiling);
  const combinedSurface = opts.surface && opts.scopedGrant!.surface
    ? minSurface(clampSurface(opts.surface), clampSurface(opts.scopedGrant!.surface))
    : (opts.surface ?? opts.scopedGrant!.surface);
  const { surface: effectiveSurface, ceiling: effectiveCeiling } = resolveEffectiveScopedSurface({
    surface: combinedSurface,
    surfaceCeiling: combinedCeiling,
  });
  const scopedCtx: ScopedGrantContext = {
    ...opts.scopedGrant!,
    ...(mergedAllowedOps !== undefined ? { allowedOps: mergedAllowedOps } : {}),
    surface: effectiveSurface,
    surfaceCeiling: effectiveCeiling,
    engine,
    config: (opts.scopedGrant!.config ?? opts.config) as Record<string, unknown> | undefined,
  };
  return enforceScopedToolCall(name, params, scopedCtx, async (authz) => {
    const liveSources = [...authz.liveSources];
    const safeOps = authz.grant.allowed_tools.filter(
      t => SCOPED_ALLOWED_READ_OPS.has(t) && (mergedAllowedOps === undefined || mergedAllowedOps.has(t)),
    );
    const requestedSource = typeof params?.source_id === 'string' ? params.source_id : undefined;
    let cleanedParams = stripScopedMetaParams(name, params);
    if (name === 'get_page' && authz.resolvedSlug && cleanedParams) {
      const rawSlug = typeof cleanedParams.slug === 'string' ? cleanedParams.slug : '';
      const anchor = inspectSlugLineAnchor(rawSlug);
      const suffix = anchor.kind === 'anchor' ? rawSlug.slice(anchor.anchor.baseSlug.length) : '';
      cleanedParams = { ...cleanedParams, slug: `${authz.resolvedSlug}${suffix}` };
      delete cleanedParams.fuzzy;
    }
    const confinedOpts: DispatchOpts = {
      config: opts.config,
      remote: true,
      transport: opts.transport ?? 'http',
      sourceId: requestedSource ?? liveSources[0] ?? '__denied__',
      allowedOps: new Set(safeOps),
      surface: effectiveSurface,
      surfaceCeiling: effectiveCeiling,
      takesHoldersAllowList: ['world'],
      readLog: opts.readLog,
      auth: {
        token: '',
        clientId: authz.grant.grant_id,
        clientName: authz.grant.agent_id,
        scopes: ['read'],
        sourceId: requestedSource ?? liveSources[0] ?? '__denied__',
        allowedSources: liveSources,
        allowedOperations: safeOps,
        readsUnscoped: true,
        effectiveSurface,
      },
    };
    return innerDispatch(engine, name, cleanedParams, confinedOpts);
  });
}

export function stripScopedMetaParams(toolName: string, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!params) return params;
  const op = manifestByName().get(toolName);
  if (!op) return params;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if ((k === 'namespace_id' || k === 'expected_revision' || k === 'expected_sha256') && !(k in op.params)) continue;
    out[k] = v;
  }
  return out;
}

export function createScopedHttpPreAuthMiddleware(opts: {
  grantStore: ScopedGrantStore;
  auditSink?: RelayAuditSink;
  budget?: ScopedAttemptBudget;
  maxBodyBytes?: number;
  strictScopedOnly?: boolean;
  disallowedTokenSha256?: string;
  now?: () => number;
}) {
  const budget = resolveStoreBudget(opts.grantStore, opts.budget);
  const baseMaxBodyBytes = resolveScopedCap(opts.maxBodyBytes, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);
  const isPlainJsonObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const startedMs = Date.now();
    let tokenSha256: string | undefined;
    let grant: ScopedCapabilityGrant | null = null;
    const fail = (code: ScopeErrorCode, outcome: 'deny' | 'error' = 'deny', close = false, bytes?: number) => {
      const err = sanitizedScopeError(code);
      recordAudit(opts.auditSink, grant ?? undefined, tokenSha256, 'http/preauth', outcome, err.code, startedMs, bytes);
      if (close) { sendClosedScopedHttpError(req, res, err); return; }
      enforceNoStoreHeader(res);
      res.status(err.http_status).json(err);
    };
    try {
      const rawUrl = req.originalUrl || req.url;
      if (hasQueryTokenParam(rawUrl)) { fail('UNAUTHORIZED'); return; }
      const extracted = extractHeaderBearerToken({ headers: req.headers, url: rawUrl });
      if (!extracted.ok) {
        if (opts.strictScopedOnly) { fail(extracted.error.code); return; }
        next();
        return;
      }
      tokenSha256 = extracted.token_sha256;
      if (opts.disallowedTokenSha256 && timingSafeEqualHex(tokenSha256, opts.disallowedTokenSha256.toLowerCase())) {
        fail('UNAUTHORIZED');
        return;
      }
      if (opts.strictScopedOnly) enforceNoStoreHeader(res);
      const lookupOutcome = await runScopedWithTimeout(
        () => Promise.resolve(opts.grantStore.lookupByTokenSha256(extracted.token_sha256)),
        SCOPED_READ_TIMEOUT_MS,
      );
      if (lookupOutcome.status !== 'ok') { fail(lookupOutcome.status === 'timeout' ? 'TIMEOUT' : 'DENIED', 'error'); return; }
      grant = lookupOutcome.value;
      if (!grant) {
        if (opts.strictScopedOnly) { fail('REVOKED'); return; }
        next();
        return;
      }
      enforceNoStoreHeader(res);
      const nowMs = (opts.now ?? Date.now)();
      if (isGrantExpiredOrRevoked(grant, nowMs)) {
        budget.evictGrant(grant.grant_id, tokenSha256);
        fail('REVOKED');
        return;
      }
      if (!validateScopedGrantPolicy(grant)) { fail('DENIED'); return; }
      const bodyCap = resolveScopedCap(grant.max_body_bytes, baseMaxBodyBytes, baseMaxBodyBytes);
      if (bodyCap <= 0) { fail('PAYLOAD_TOO_LARGE', 'deny', true); return; }
      const cl = req.headers['content-length'];
      if (cl !== undefined) {
        const declared = Number.parseInt(Array.isArray(cl) ? cl[0]! : cl, 10);
        if (Number.isFinite(declared) && declared > bodyCap) { fail('PAYLOAD_TOO_LARGE', 'deny', true, declared); return; }
      }
      if (req.body !== undefined) {
        const serialized = typeof req.body === 'string' || req.body instanceof Uint8Array ? req.body : JSON.stringify(req.body);
        const check = checkScopedHttpBodyBytes(serialized, bodyCap);
        if (!check.ok) { fail(check.error.code, 'deny', true, check.bytes); return; }
        let parsedBody: unknown = req.body;
        if (typeof req.body === 'string' || req.body instanceof Uint8Array) {
          try { parsedBody = JSON.parse(typeof req.body === 'string' ? req.body : Buffer.from(req.body).toString('utf8')); }
          catch { fail('DENIED', 'deny', true, check.bytes); return; }
        }
        if (!isPlainJsonObject(parsedBody)) { fail('DENIED', 'deny', true, check.bytes); return; }
        (req as unknown as { body: unknown }).body = parsedBody;
      } else if (req.method === 'POST') {
        if (req.readableEnded) { fail('DENIED', 'deny', true, 0); return; }
        const readTimeout = resolveScopedCap(grant.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
        if (readTimeout <= 0) { fail('TIMEOUT', 'error', true); return; }
        const streamed = await readBoundedStreamBody(req, bodyCap, readTimeout);
        if (streamed.status !== 'ok') {
          const code: ScopeErrorCode = streamed.status === 'too_large' ? 'PAYLOAD_TOO_LARGE' : streamed.status === 'timeout' ? 'TIMEOUT' : 'DENIED';
          fail(code, streamed.status === 'too_large' ? 'deny' : 'error', true, streamed.status === 'too_large' ? streamed.bytes : undefined);
          return;
        }
        const bodyCheck = checkScopedHttpBodyBytes(streamed.buffer, bodyCap);
        if (!bodyCheck.ok) { fail(bodyCheck.error.code, 'deny', true, bodyCheck.bytes); return; }
        if (streamed.buffer.byteLength === 0) { fail('DENIED', 'deny', true, 0); return; }
        let parsedBody: unknown;
        try { parsedBody = JSON.parse(streamed.buffer.toString('utf8')); }
        catch { fail('DENIED', 'deny', true, streamed.buffer.byteLength); return; }
        if (!isPlainJsonObject(parsedBody)) { fail('DENIED', 'deny', true, streamed.buffer.byteLength); return; }
        (req as unknown as { body: unknown }).body = parsedBody;
      }
      const allowedSources = [...grantAllowedSources(grant)];
      const safeOps = grant.allowed_tools.filter(t => SCOPED_ALLOWED_READ_OPS.has(t));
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
        allowedOperations: safeOps,
        readsUnscoped: true,
      };
      next();
    } catch {
      if (!res.headersSent) {
        enforceNoStoreHeader(res);
        const err = sanitizedScopeError('DENIED');
        recordAudit(opts.auditSink, grant ?? undefined, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
        res.status(err.http_status).json(err);
      }
    }
  };
}
