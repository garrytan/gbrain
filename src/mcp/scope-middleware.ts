/**
 * Scoped MCP Capability Middleware (8-Tool Rescope) — Strictly read-only, DB-filtered,
 * source-scoped MCP capability middleware.
 *
 * Strict 8-tool allowlist (zero 9th tool):
 *   search, query, get_page, fetch, resolve_skills, list_skills, head-only get_skill, head-only get_skill_asset.
 *
 * Enforces:
 * - read_only: true ONLY (operationScopesAllowed(['read']) + mutating === false + strict 8-tool allowlist)
 * - Fail-closed 403 DENIED on all 18 removed secondary ops, historical get_skill revisions,
 *   read_only: false, allow_owner_only: true, any allowed_slug_prefixes, and v1/resident skill catalogs
 * - Fixed 5-step zero-oracle order with DB-first Step 4 live source & target eligibility verification
 *   (privacy, quarantine, needs_rederive, min_trust, head SKILL.md frontmatter) BEFORE Step 5 and BEFORE budget.consumeRead
 * - Exact tokenSha256 budget eviction on revocation/rotation (never wiping rotated active tokens)
 * - Clean HTTP 413/504 + Cache-Control: no-store + Connection: close streaming enforcement
 * - Zero behavioral regression to existing unscoped stdio/OAuth/legacy callers.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { decodeDeepResearchId } from '../core/deep-research-id.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { OperationMeta } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { operationScopesAllowed } from '../core/scope.ts';
import { requestSignal, withRequestSignal } from '../core/request-signal.ts';
import { withCallerAccess } from '../core/search/private-visibility.ts';
import { remoteCallerAccess } from '../core/access/caller.ts';
import {
  resolveEffectiveSkillAudience,
  type SharedSkillAudienceFilter,
} from '../core/shared-skills/model.ts';
import { computeExcerptSha256, computeSkillLockSha256, isRelayAuditToolName, type RelayAuditSink } from './audit-receipts.ts';
import type { DispatchOpts, ToolResult } from './dispatch.ts';
import {
  filterScopedEngineSources,
  formatQualifiedSkillId,
  matchesScopedSkillId,
  parseQualifiedSkillStrict,
  resolveScopedDbTarget,
  SKILL_NAME_RE,
} from './scope-db-targets.ts';
import { CACHE_CONTROL_NO_STORE, enforceNoStoreHeader, readBoundedStreamBody, sendClosedScopedHttpError } from './scope-http-helpers.ts';

export { CACHE_CONTROL_NO_STORE, filterScopedEngineSources, matchesScopedSkillId };

export const SCOPED_MAX_MCP_READS_PER_ATTEMPT = 20;
export const SCOPED_READ_TIMEOUT_MS = 5_000;
export const SCOPED_MAX_RESULT_BYTES = 64 * 1024;
export const SCOPED_MAX_HTTP_BODY_BYTES = 256 * 1024;

/**
 * Strict M1A 8-tool rescope allowlist (zero 9th tool):
 * 4 context read tools (search, query, get_page, fetch) + 4 v2 shared-skill read tools
 * (resolve_skills, list_skills, head-only get_skill, head-only get_skill_asset).
 * All other operations fail closed at Step 3 with 403 DENIED and 0 read budget consumed.
 */
export const SCOPED_ALLOWED_READ_OPS: ReadonlySet<string> = new Set([
  'search',
  'query',
  'get_page',
  'fetch',
  'resolve_skills',
  'list_skills',
  'get_skill',
  'get_skill_asset',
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
  allowed_tools: readonly string[];
  source_id?: string;
  allowed_source_ids?: readonly string[];
  allowed_skill_ids?: readonly string[];
  allowed_participants?: readonly string[];
  /** Deferred in M1A: any defined non-null value is rejected fail-closed with 403 DENIED. */
  allowed_slug_prefixes?: readonly string[] | null;
  skill_audience?: 'others' | 'readers';
  /** Deferred in M1A: allow_owner_only: true fails closed with 403 DENIED. */
  allow_owner_only?: boolean;
  /** M1A enforces read_only: true ONLY; read_only: false fails closed with 403 DENIED. */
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
  /** Optional shared attempt budget associated with this store. */
  budget?: ScopedAttemptBudget;
  /** Optional subscription hook so HTTP middleware budgets receive live revocation/rotation evictions. */
  attachBudget?: (budget: ScopedAttemptBudget) => void;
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
  engine?: BrainEngine;
  config?: { mcp?: { publish_skills?: boolean } };
  allowedOps?: ReadonlySet<string>;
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
  lockSha256: boolean;
}

export interface ScopedAuthzSuccess {
  ok: true;
  grant: ScopedCapabilityGrant;
  token_sha256: string;
  effectiveSources: ReadonlySet<string>;
  liveSources: readonly string[];
  allowedSkillIds: ReadonlySet<string> | null;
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

/**
 * Validate M1A 8-Tool Rescope grant invariants (fail-closed):
 * - grant_id, namespace_id, and agent_id must be non-empty strings
 * - read_only must be true or omitted (read_only: false is rejected)
 * - allow_owner_only: true is rejected
 * - allowed_slug_prefixes is deferred in M1A (any defined non-null value is rejected)
 * - allowed_skill_ids must not reference deferred v1 host: entries
 * - skill_audience, when provided, must be 'others' or 'readers'
 */
export function validateScopedGrantPolicy(grant: ScopedCapabilityGrant): boolean {
  if (typeof grant.grant_id !== 'string' || grant.grant_id.length === 0) return false;
  if (typeof grant.namespace_id !== 'string' || grant.namespace_id.length === 0) return false;
  if (typeof grant.agent_id !== 'string' || grant.agent_id.length === 0) return false;
  if (grant.read_only !== undefined && grant.read_only !== true) return false;
  if (grant.allow_owner_only === true) return false;
  if (grant.allowed_slug_prefixes !== undefined && grant.allowed_slug_prefixes !== null) return false;
  if (grant.skill_audience !== undefined && grant.skill_audience !== 'others' && grant.skill_audience !== 'readers') {
    return false;
  }
  if (!Array.isArray(grant.allowed_tools)) return false;
  if (grant.allowed_skill_ids !== undefined) {
    if (!Array.isArray(grant.allowed_skill_ids)) return false;
    for (const id of grant.allowed_skill_ids) {
      if (typeof id !== 'string' || id.length === 0 || id.startsWith('host:')) return false;
    }
  }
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

function resolveScopedCap(requested: number | undefined, hardMax: number, defaultVal = hardMax): number {
  const safeMax = Number.isFinite(hardMax) && hardMax > 0 ? Math.floor(hardMax) : 0;
  const safeDefault = Number.isFinite(defaultVal) && defaultVal > 0 ? Math.min(safeMax, Math.floor(defaultVal)) : safeMax;
  if (requested === undefined) return safeDefault;
  if (typeof requested !== 'number' || Number.isNaN(requested) || requested <= 0) return 0;
  if (!Number.isFinite(requested)) return safeMax;
  return Math.min(safeMax, Math.floor(requested));
}

/** Clamp a scoped HTTP request body cap to [1, hardMax] so transports never throw RangeError on <= 0 / NaN. */
export function clampScopedBodyBytes(requested: number | undefined, hardMax = SCOPED_MAX_HTTP_BODY_BYTES): number {
  return Math.max(1, resolveScopedCap(requested, hardMax, hardMax));
}

function cloneScopedGrant(grant: ScopedCapabilityGrant): ScopedCapabilityGrant {
  return {
    ...grant,
    token_sha256: grant.token_sha256.toLowerCase(),
    allowed_tools: Array.isArray(grant.allowed_tools) ? [...grant.allowed_tools] : [],
    ...(grant.allowed_source_ids !== undefined ? { allowed_source_ids: [...grant.allowed_source_ids] } : {}),
    ...(grant.allowed_skill_ids !== undefined ? { allowed_skill_ids: [...grant.allowed_skill_ids] } : {}),
    ...(grant.allowed_participants !== undefined ? { allowed_participants: [...grant.allowed_participants] } : {}),
    ...(Array.isArray(grant.allowed_slug_prefixes) ? { allowed_slug_prefixes: [...grant.allowed_slug_prefixes] } : {}),
  };
}

/** In-memory scoped grant store with constant-time token-hash lookup, rotation revocation, exact-token budget eviction, and defensive cloning. */
export function createInMemoryScopedGrantStore(
  initialGrants: readonly ScopedCapabilityGrant[] = [],
  opts?: { budget?: ScopedAttemptBudget; onRevoke?: (grantId: string, tokenSha256: string) => void; now?: () => number },
) {
  const byTokenHash = new Map<string, ScopedCapabilityGrant>();
  const byGrantId = new Map<string, Set<string>>();
  const attachedBudgets = new Set<ScopedAttemptBudget>();
  if (opts?.budget) attachedBudgets.add(opts.budget);
  const nowFn = () => (opts?.now ?? Date.now)();
  const notifyRevoke = (grantId: string, tokenHash: string) => {
    for (const b of attachedBudgets) {
      b.evictGrant(grantId, tokenHash);
    }
    opts?.onRevoke?.(grantId, tokenHash);
  };
  const sweepExpiredGrants = (now: number) => {
    for (const [h, g] of byTokenHash) {
      if (Number.isFinite(g.expires_at_ms) && g.expires_at_ms <= now) {
        byTokenHash.delete(h);
        const set = byGrantId.get(g.grant_id);
        if (set) {
          set.delete(h);
          if (set.size === 0) byGrantId.delete(g.grant_id);
        }
      }
    }
  };
  const put = (grant: ScopedCapabilityGrant): void => {
    const copy = cloneScopedGrant(grant);
    const hash = copy.token_sha256;
    const now = nowFn();
    if (byTokenHash.size >= 1024) sweepExpiredGrants(now);
    const prevBound = byTokenHash.get(hash);
    if (prevBound && prevBound.grant_id !== copy.grant_id) {
      const prevSet = byGrantId.get(prevBound.grant_id);
      if (prevSet) {
        prevSet.delete(hash);
        if (prevSet.size === 0) byGrantId.delete(prevBound.grant_id);
      }
    }
    const priorHashes = byGrantId.get(copy.grant_id) ?? new Set<string>();
    for (const oldHash of priorHashes) {
      if (oldHash === hash) continue;
      const oldGrant = byTokenHash.get(oldHash);
      if (oldGrant) {
        const revokedAt = oldGrant.revoked_at_ms != null && Number.isFinite(oldGrant.revoked_at_ms)
          ? Math.min(oldGrant.revoked_at_ms, now)
          : now;
        byTokenHash.set(oldHash, { ...oldGrant, revoked_at_ms: revokedAt });
        if (revokedAt <= now) notifyRevoke(oldGrant.grant_id, oldHash);
      }
    }
    priorHashes.add(hash);
    byGrantId.set(copy.grant_id, priorHashes);
    byTokenHash.set(hash, copy);
    if (copy.revoked_at_ms != null && Number.isFinite(copy.revoked_at_ms) && copy.revoked_at_ms <= now) {
      notifyRevoke(copy.grant_id, hash);
    }
  };
  for (const g of initialGrants) put(g);
  const monotonicRevoke = (existing: ScopedCapabilityGrant, h: string, effectiveRevokedAt: number, now: number) => {
    const nextRevokedAt = existing.revoked_at_ms != null && Number.isFinite(existing.revoked_at_ms)
      ? Math.min(existing.revoked_at_ms, effectiveRevokedAt)
      : effectiveRevokedAt;
    byTokenHash.set(h, { ...existing, revoked_at_ms: nextRevokedAt });
    if (nextRevokedAt <= now) notifyRevoke(existing.grant_id, h);
  };
  return {
    budget: opts?.budget,
    attachBudget(budget: ScopedAttemptBudget): void {
      attachedBudgets.add(budget);
    },
    put,
    revoke(grantIdOrTokenHash: string, revokedAtMs?: number): boolean {
      const now = nowFn();
      const effectiveRevokedAt = revokedAtMs !== undefined && Number.isFinite(revokedAtMs) ? revokedAtMs : now;
      const hashes = byGrantId.get(grantIdOrTokenHash);
      if (hashes && hashes.size > 0) {
        let updated = false;
        for (const h of hashes) {
          const existing = byTokenHash.get(h);
          if (!existing) continue;
          monotonicRevoke(existing, h, effectiveRevokedAt, now);
          updated = true;
        }
        return updated;
      }
      const normalized = grantIdOrTokenHash.toLowerCase();
      const existing = byTokenHash.get(normalized);
      if (!existing) return false;
      monotonicRevoke(existing, normalized, effectiveRevokedAt, now);
      return true;
    },
    lookupByTokenSha256(tokenSha256: string): ScopedCapabilityGrant | null {
      const normalized = tokenSha256.toLowerCase();
      if (!SHA256_HEX_RE.test(normalized)) return null;
      const hit = byTokenHash.get(normalized);
      if (!hit || !timingSafeEqualHex(hit.token_sha256, normalized)) return null;
      return cloneScopedGrant(hit);
    },
  };
}

interface BudgetEntry {
  count: number;
  expiresAtMs: number;
  namespaceId: string;
  grantId: string;
  tokenSha256?: string;
}

/** Per-attempt bounded read-budget tracker with per-namespace caps, exact-token revocation eviction, and expiry sweep. */
export class ScopedAttemptBudget {
  private readonly entries = new Map<string, BudgetEntry>();
  private readonly namespaceCounts = new Map<string, number>();
  private readonly maxKeys: number;
  private readonly maxKeysPerNamespace: number;

  constructor(maxKeys = 16_384, maxKeysPerNamespace?: number) {
    this.maxKeys = Math.max(16, Math.floor(maxKeys));
    this.maxKeysPerNamespace = Math.max(8, Math.min(this.maxKeys, Math.floor(maxKeysPerNamespace ?? Math.max(16, Math.floor(this.maxKeys / 8)))));
  }

  private removeKey(k: string): void {
    const prev = this.entries.get(k);
    if (!prev) return;
    this.entries.delete(k);
    const n = (this.namespaceCounts.get(prev.namespaceId) ?? 1) - 1;
    if (n <= 0) this.namespaceCounts.delete(prev.namespaceId);
    else this.namespaceCounts.set(prev.namespaceId, n);
  }

  private sweepExpired(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.removeKey(k);
    }
  }

  /**
   * Evict budget entries for a revoked token or grant.
   * When `tokenSha256` is provided, evicts ONLY entries bound to that exact `tokenSha256`
   * so replaying or rotating out an older token NEVER resets an active rotated token's budget.
   * When `tokenSha256` is omitted, evicts all entries for `grantId`.
   */
  evictGrant(grantId: string, tokenSha256?: string): number {
    let removed = 0;
    const normHash = tokenSha256?.toLowerCase();
    for (const [k, entry] of this.entries) {
      const matches = normHash !== undefined
        ? entry.tokenSha256 === normHash
        : entry.grantId === grantId;
      if (matches) {
        this.removeKey(k);
        removed++;
      }
    }
    return removed;
  }

  consumeRead(
    key: string,
    maxReads = SCOPED_MAX_MCP_READS_PER_ATTEMPT,
    opts?: { expiresAtMs?: number; nowMs?: number; namespaceId?: string; grantId?: string; tokenSha256?: string },
  ): boolean {
    if (typeof maxReads !== 'number' || !Number.isFinite(maxReads) || maxReads <= 0) return false;
    const cap = Math.floor(maxReads);
    const nowMs = opts?.nowMs !== undefined && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const expiresAtMs = opts?.expiresAtMs !== undefined && Number.isFinite(opts.expiresAtMs)
      ? opts.expiresAtMs
      : nowMs + 3_600_000;
    const existing = this.entries.get(key);
    if (existing && existing.expiresAtMs <= nowMs) this.removeKey(key);
    const active = this.entries.get(key);
    const used = active?.count ?? 0;
    if (used >= cap) return false;
    const ns = active?.namespaceId ?? opts?.namespaceId ?? 'default';
    if (!active) {
      const nsCount = this.namespaceCounts.get(ns) ?? 0;
      if (nsCount >= this.maxKeysPerNamespace || this.entries.size >= this.maxKeys) {
        this.sweepExpired(nowMs);
        if ((this.namespaceCounts.get(ns) ?? 0) >= this.maxKeysPerNamespace || this.entries.size >= this.maxKeys) {
          return false;
        }
      }
      this.namespaceCounts.set(ns, (this.namespaceCounts.get(ns) ?? 0) + 1);
    }
    this.entries.set(key, {
      count: used + 1,
      expiresAtMs: Math.max(active?.expiresAtMs ?? 0, expiresAtMs),
      namespaceId: ns,
      grantId: active?.grantId ?? opts?.grantId ?? key,
      tokenSha256: active?.tokenSha256 ?? opts?.tokenSha256?.toLowerCase(),
    });
    return true;
  }

  readsUsed(key: string, nowMs = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    if (entry.expiresAtMs <= nowMs) {
      this.removeKey(key);
      return 0;
    }
    return entry.count;
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.entries.clear();
      this.namespaceCounts.clear();
    } else {
      this.removeKey(key);
    }
  }
}

const defaultAttemptBudget = new ScopedAttemptBudget();
const storeAttemptBudgets = new WeakMap<ScopedGrantStore, ScopedAttemptBudget>();

function resolveStoreBudget(store: ScopedGrantStore | undefined, explicit?: ScopedAttemptBudget): ScopedAttemptBudget {
  if (explicit) {
    store?.attachBudget?.(explicit);
    return explicit;
  }
  if (!store) return defaultAttemptBudget;
  if (store.budget) return store.budget;
  let shared = storeAttemptBudgets.get(store);
  if (!shared) {
    shared = new ScopedAttemptBudget();
    storeAttemptBudgets.set(store, shared);
  }
  store.attachBudget?.(shared);
  return shared;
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
  const cap = resolveScopedCap(maxBytes, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);
  const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
  if (bytes > cap) {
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

/** Check whether a tool name is permitted by a scoped capability grant (Step 3, strictly 8-tool read-only M1A). */
export function isToolAllowedByScopedGrant(
  toolName: string,
  grant: ScopedCapabilityGrant,
  opMeta: Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'requiredScopes' | 'agentCallable' | 'localOnly' | 'cliOnly'> | undefined = MANIFEST_BY_NAME.get(toolName),
): boolean {
  if (!validateScopedGrantPolicy(grant)) return false;
  if (isRelayAuditToolName(toolName)) return false;
  if (!SCOPED_ALLOWED_READ_OPS.has(toolName)) return false;
  if (!grant.allowed_tools.includes(toolName)) return false;
  if (!opMeta || opMeta.localOnly || opMeta.cliOnly) return false;
  if (opMeta.mutating !== false) return false;
  if (!operationScopesAllowed(['read'], opMeta)) return false;
  return true;
}

/** Filter tools/list definitions strictly to what the scoped grant allows. */
export function filterToolsForScopedGrant<
  T extends Pick<OperationMeta, 'name' | 'mutating' | 'scope' | 'requiredScopes' | 'agentCallable' | 'localOnly' | 'cliOnly'>,
>(ops: readonly T[], grant: ScopedCapabilityGrant): T[] {
  if (!validateScopedGrantPolicy(grant)) return [];
  return ops.filter(op => isToolAllowedByScopedGrant(op.name, grant, op));
}

function checkV2SkillCatalogGate(toolName: string, params: Record<string, unknown>): boolean {
  if (toolName === 'list_skills') {
    return params.schema_version === 2;
  }
  if (toolName === 'get_skill') {
    if (params.schema_version !== 2) return false;
    // Head-only in M1A 8-tool rescope: reject any supplied revision parameter fail-closed (403 DENIED).
    if ('revision' in params && params.revision !== undefined) return false;
    return true;
  }
  if (toolName === 'resolve_skills') {
    if (params.schema_version !== undefined && params.schema_version !== 2) return false;
    if ('catalog' in params && params.catalog !== undefined) return false;
  }
  return true;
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
  if (params.all_sources === true || params.include_quarantined === true || params.include_private === true || params.room !== undefined) {
    return false;
  }
  if (toolName === 'get_page' || toolName === 'fetch') {
    if (
      params.include_deleted === true ||
      params.deleted === true ||
      params.version !== undefined ||
      params.as_of !== undefined ||
      params.known_as_of !== undefined
    ) {
      return false;
    }
  }
  if (toolName === 'query' || toolName === 'search') {
    if (params.explain_target !== undefined || params.expand === true || params.mode !== undefined) {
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
  if (toolName === 'resolve_skills' && params.audience !== undefined) {
    if (params.audience !== 'readers' && params.audience !== 'others' && params.audience !== 'all') return false;
    if (resolveEffectiveSkillAudience(grant.skill_audience, params.audience) === null) return false;
  }
  if (params.qualified_id !== undefined) {
    if (typeof params.qualified_id !== 'string') return false;
    const parsed = parseQualifiedSkillStrict(params.qualified_id);
    if (!parsed || !effectiveSources.has(parsed.sourceId)) return false;
    if (params.source_id !== undefined && params.source_id !== parsed.sourceId) return false;
    if (params.source_incarnation !== undefined && params.source_incarnation !== parsed.sourceIncarnation) return false;
    if (params.pack_id !== undefined && params.pack_id !== parsed.packId) return false;
    if (params.name !== undefined && params.name !== parsed.name) return false;
    if (allowedSkillIds && !matchesScopedSkillId(
      { qualified_id: params.qualified_id, source_id: parsed.sourceId, pack_id: parsed.packId, name: parsed.name },
      allowedSkillIds,
    )) {
      return false;
    }
  }
  if (params.skill_id !== undefined) {
    if (typeof params.skill_id !== 'string') return false;
    const parsed = parseQualifiedSkillStrict(params.skill_id);
    if (!parsed || !effectiveSources.has(parsed.sourceId)) return false;
    if (allowedSkillIds && !matchesScopedSkillId(
      { qualified_id: params.skill_id, source_id: parsed.sourceId, pack_id: parsed.packId, name: parsed.name },
      allowedSkillIds,
    )) {
      return false;
    }
  }
  if (params.skill_ids !== undefined) {
    if (!Array.isArray(params.skill_ids)) return false;
    for (const sid of params.skill_ids) {
      if (typeof sid !== 'string') return false;
      const parsed = parseQualifiedSkillStrict(sid);
      if (!parsed || !effectiveSources.has(parsed.sourceId)) return false;
      if (allowedSkillIds && !matchesScopedSkillId(
        { qualified_id: sid, source_id: parsed.sourceId, pack_id: parsed.packId, name: parsed.name },
        allowedSkillIds,
      )) {
        return false;
      }
    }
  }
  if ((toolName === 'get_skill' || toolName === 'get_skill_asset') && params.qualified_id === undefined && params.name !== undefined) {
    if (typeof params.name !== 'string' || !SKILL_NAME_RE.test(params.name)) return false;
    if (allowedSkillIds && typeof params.source_id === 'string' && typeof params.pack_id === 'string') {
      if (!matchesScopedSkillId({ source_id: params.source_id, pack_id: params.pack_id, name: params.name }, allowedSkillIds)) {
        return false;
      }
    }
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
    if (id !== undefined) {
      const parsed = parseQualifiedSkillStrict(id);
      if (!parsed || !matchesScopedSkillId(
        { qualified_id: id, source_id: parsed.sourceId, pack_id: parsed.packId, name: parsed.name },
        allowedSkillIds,
      )) {
        return false;
      }
    }
  }
  return true;
}

function checkStep5RevisionAndDrift(
  params: Record<string, unknown>,
  resource: ScopedResourceState | null,
): { error: ScopeErrorCode | null; verified: ScopedStep5Verified } {
  const verified: ScopedStep5Verified = { revision: false, sha256: false, lockSha256: false };

  // Reject any non-string or empty/malformed Step 5 pinning parameters fail-closed (never silently strip).
  if ('expected_revision' in params && params.expected_revision !== undefined) {
    if (typeof params.expected_revision !== 'string' || params.expected_revision.trim().length === 0) {
      return { error: 'REVISION_MISMATCH', verified };
    }
    if (resource?.revision !== undefined) {
      if (params.expected_revision !== resource.revision) return { error: 'REVISION_MISMATCH', verified };
      verified.revision = true;
    }
  }
  if ('revision' in params && params.revision !== undefined) {
    if (typeof params.revision !== 'string' || params.revision.trim().length === 0) {
      return { error: 'REVISION_MISMATCH', verified };
    }
    if (resource?.revision !== undefined) {
      if (params.revision !== resource.revision) return { error: 'REVISION_MISMATCH', verified };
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
  if ('expected_lock_sha256' in params && params.expected_lock_sha256 !== undefined) {
    if (typeof params.expected_lock_sha256 !== 'string' || !SHA256_HEX_RE.test(params.expected_lock_sha256.toLowerCase())) {
      return { error: 'DRIFT', verified };
    }
    if (resource?.lock_sha256 !== undefined) {
      if (!timingSafeEqualHex(params.expected_lock_sha256.toLowerCase(), resource.lock_sha256.toLowerCase())) {
        return { error: 'DRIFT', verified };
      }
      verified.lockSha256 = true;
    }
  }
  return { error: null, verified };
}

/**
 * Execute the fixed 5-step zero-oracle authorization pipeline:
 * 1. Header-only Bearer token -> SHA-256 + Cache-Control: no-store
 * 2. Live revocation / expiry check -> REVOKED (evicting ONLY that exact tokenSha256)
 * 3. Grant policy validation + strict 8-tool allowlist + v2/head-only skill gate -> DENIED
 * 4. DB-first live source resolution + full target eligibility (privacy, quarantine, needs_rederive, min_trust, SKILL.md frontmatter) -> identical 403 DENIED
 * 5. Strict Step 5 REVISION_MISMATCH / DRIFT ONLY after Steps 1-4 pass -> 409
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
    grant = cloneScopedGrant(ctx.grant);
  }
  if (!grant || isGrantExpiredOrRevoked(grant, nowMs)) {
    if (grant && (ctx.budget || ctx.grantStore)) resolveStoreBudget(ctx.grantStore, ctx.budget).evictGrant(grant.grant_id, tokenSha256);
    return { ok: false, error: sanitizedScopeError('REVOKED'), headers, token_sha256: tokenSha256, ...(grant ? { grant } : {}) };
  }

  // Step 3: Strict read-only grant policy + 8-tool allowlist + server surface ceiling + v2/head-only skill catalog gate.
  if (
    !isToolAllowedByScopedGrant(toolName, grant) ||
    (ctx.allowedOps !== undefined && !ctx.allowedOps.has(toolName)) ||
    !checkV2SkillCatalogGate(toolName, safeParams)
  ) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  // Step 4: DB-first live source resolution + parameter & target membership verification.
  const declaredSources = grantAllowedSources(grant);
  let liveSources: string[] = [...declaredSources];
  let effectiveSources: ReadonlySet<string> = declaredSources;
  if (ctx.engine) {
    liveSources = await filterScopedEngineSources(ctx.engine, declaredSources, false);
    effectiveSources = new Set(liveSources);
    if (liveSources.length === 0) {
      return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
    }
  }
  const allowedSkillIds = grant.allowed_skill_ids !== undefined ? new Set(grant.allowed_skill_ids) : null;
  if (!checkStep4Params(toolName, safeParams, grant, effectiveSources, allowedSkillIds)) {
    return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
  }

  let resource: ScopedResourceState | null = null;
  if (ctx.engine) {
    const baseAccess = await remoteCallerAccess(ctx.engine, undefined, undefined, 'http', null, undefined, true);
    const dbCheck = await withCallerAccess(
      { ...baseAccess, hidePrivate: true, owner: false, privateReadableSources: [], privateFactSources: [], remotePolicy: { ...(baseAccess.remotePolicy ?? { restricted: true }), privacyRelaxed: false } },
      () => resolveScopedDbTarget(
        ctx.engine!, toolName, safeParams, grant, liveSources, effectiveSources, allowedSkillIds, ctx.config,
      ),
    );
    if (dbCheck.checked) {
      if (!dbCheck.resource || !checkStep4Resource(dbCheck.resource, grant, effectiveSources, allowedSkillIds)) {
        return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
      }
      resource = dbCheck.resource;
    }
  }
  if (ctx.resolveResource) {
    const custom = await ctx.resolveResource(toolName, safeParams, grant);
    if (custom !== null) {
      if (!checkStep4Resource(custom, grant, effectiveSources, allowedSkillIds)) {
        return { ok: false, error: sanitizedScopeError('DENIED'), headers, grant, token_sha256: tokenSha256 };
      }
      resource = resource ? { ...resource, ...custom } : custom;
    }
  }

  // Step 5: REVISION_MISMATCH / DRIFT strictly AFTER Steps 1-4 pass and BEFORE budget.consumeRead.
  const step5 = checkStep5RevisionAndDrift(safeParams, resource);
  if (step5.error) {
    return { ok: false, error: sanitizedScopeError(step5.error), headers, grant, token_sha256: tokenSha256 };
  }

  return { ok: true, grant, token_sha256: tokenSha256, effectiveSources, liveSources, allowedSkillIds, headers, step5Verified: step5.verified };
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
  const boundedTool = String(tool ?? 'unknown').slice(0, 128);
  sink.record({
    namespace_id: grant?.namespace_id ?? 'unknown',
    agent_id: grant?.agent_id ?? 'unknown',
    grant_id: grant?.grant_id ?? 'unknown',
    token_sha256: tokenSha256 ?? '0'.repeat(64),
    tool: boundedTool,
    outcome,
    code,
    latency_ms: Math.max(0, Date.now() - startedMs),
    ...(resultBytes !== undefined ? { result_bytes: resultBytes } : {}),
  });
}

/** Record an external scoped audit event (e.g. HTTP transport or denied MCP resource call). */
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

function sanitizeInnerErrorResult(result: ToolResult): SanitizedScopeError {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { code?: unknown; error?: unknown };
    const rawCode = String(parsed.code ?? parsed.error ?? '');
    if (rawCode === 'revision_changed') return sanitizedScopeError('REVISION_MISMATCH');
    if (rawCode === 'result_too_large' || rawCode === 'page_too_large_for_inline') return sanitizedScopeError('PAYLOAD_TOO_LARGE');
  } catch { /* fall through to DENIED */ }
  return sanitizedScopeError('DENIED');
}

function isPartialBodyModeDiscriminator(parsed: Record<string, unknown>): boolean {
  if (typeof parsed.body !== 'string') return false;
  if (parsed.body !== 'window' && parsed.body !== 'outline' && parsed.body !== 'none') return false;
  return 'window' in parsed || 'outline' in parsed || 'size' in parsed || 'body_omitted' in parsed;
}

/**
 * Derive post-result content SHA-256 with explicit read-op semantics:
 * checks explicit sha256/excerpt_sha256, then window.text BEFORE body,
 * never hashing get_page partial-read mode literals ('window' / 'outline' / 'none').
 */
function derivePostResultSha256(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.sha256 === 'string' && parsed.sha256.length > 0) return parsed.sha256;
  if (typeof parsed.excerpt_sha256 === 'string' && parsed.excerpt_sha256.length > 0) return parsed.excerpt_sha256;
  if (parsed.window && typeof parsed.window === 'object' && !Array.isArray(parsed.window)) {
    const winText = (parsed.window as Record<string, unknown>).text;
    if (typeof winText === 'string') return computeExcerptSha256(winText);
  }
  if (typeof parsed.content === 'string') return computeExcerptSha256(parsed.content);
  if (typeof parsed.body === 'string' && !isPartialBodyModeDiscriminator(parsed)) {
    return computeExcerptSha256(parsed.body);
  }
  if (typeof parsed.excerpt === 'string') return computeExcerptSha256(parsed.excerpt);
  if (typeof parsed.text === 'string') return computeExcerptSha256(parsed.text);
  if (typeof parsed.content_hash === 'string' && parsed.content_hash.length > 0) return parsed.content_hash;
  return undefined;
}

function derivePostResultLockSha256(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.lock_sha256 === 'string') return parsed.lock_sha256;
  if (typeof parsed.body !== 'string' || isPartialBodyModeDiscriminator(parsed) || typeof parsed.name !== 'string') {
    return undefined;
  }
  let qualifiedId: string | undefined;
  if (typeof parsed.qualified_id === 'string' && parsed.qualified_id.startsWith('skill:')) {
    qualifiedId = parsed.qualified_id;
  } else if (
    parsed.schema_version === 2 &&
    typeof parsed.brain_id === 'string' &&
    typeof parsed.source_id === 'string' &&
    typeof parsed.source_incarnation === 'string' &&
    typeof parsed.pack_id === 'string'
  ) {
    qualifiedId = formatQualifiedSkillId({
      brain_id: parsed.brain_id,
      source_id: parsed.source_id,
      source_incarnation: parsed.source_incarnation,
      pack_id: parsed.pack_id,
      name: parsed.name,
    });
  }
  if (!qualifiedId) return undefined;
  const description = typeof parsed.description === 'string' ? parsed.description : '';
  const rawTriggers = Array.isArray(parsed.triggers) ? parsed.triggers : [];
  const triggers = rawTriggers.filter((t): t is string => typeof t === 'string');
  const revision = typeof parsed.revision === 'string' ? parsed.revision : undefined;
  return computeSkillLockSha256({ qualified_id: qualifiedId, name: parsed.name, revision, description, triggers, body: parsed.body });
}

function checkPostResultRevisionAndDrift(
  params: Record<string, unknown>,
  result: ToolResult,
  verified: ScopedStep5Verified,
): ScopeErrorCode | null {
  const wantsRev = 'expected_revision' in params && params.expected_revision !== undefined;
  const wantsSha = 'expected_sha256' in params && params.expected_sha256 !== undefined;
  const wantsLock = 'expected_lock_sha256' in params && params.expected_lock_sha256 !== undefined;
  if (!wantsRev && !wantsSha && !wantsLock) return null;

  if (wantsRev && (typeof params.expected_revision !== 'string' || params.expected_revision.trim().length === 0)) {
    return 'REVISION_MISMATCH';
  }
  if (wantsSha && (typeof params.expected_sha256 !== 'string' || !SHA256_HEX_RE.test(params.expected_sha256.toLowerCase()))) {
    return 'DRIFT';
  }
  if (wantsLock && (typeof params.expected_lock_sha256 !== 'string' || !SHA256_HEX_RE.test(params.expected_lock_sha256.toLowerCase()))) {
    return 'DRIFT';
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(result.content[0]?.text ?? '');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (wantsRev && !verified.revision) return 'REVISION_MISMATCH';
      if ((wantsSha && !verified.sha256) || (wantsLock && !verified.lockSha256)) return 'DRIFT';
      return null;
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    if (wantsRev && !verified.revision) return 'REVISION_MISMATCH';
    if ((wantsSha && !verified.sha256) || (wantsLock && !verified.lockSha256)) return 'DRIFT';
    return null;
  }

  if (wantsRev) {
    const meta = parsed.metadata && typeof parsed.metadata === 'object' && !Array.isArray(parsed.metadata)
      ? (parsed.metadata as Record<string, unknown>)
      : null;
    const actualRev = typeof parsed.revision === 'string'
      ? parsed.revision
      : (typeof meta?.revision === 'string' ? meta.revision : undefined);
    if (actualRev !== undefined) {
      if (actualRev !== params.expected_revision) return 'REVISION_MISMATCH';
    } else if (!verified.revision) {
      return 'REVISION_MISMATCH';
    }
  }
  if (wantsSha) {
    const actualSha = derivePostResultSha256(parsed);
    if (actualSha !== undefined) {
      if (!timingSafeEqualHex(actualSha.toLowerCase(), (params.expected_sha256 as string).toLowerCase())) return 'DRIFT';
    } else if (!verified.sha256) {
      return 'DRIFT';
    }
  }
  if (wantsLock) {
    const actualLock = derivePostResultLockSha256(parsed);
    if (actualLock !== undefined) {
      if (!timingSafeEqualHex(actualLock.toLowerCase(), (params.expected_lock_sha256 as string).toLowerCase())) return 'DRIFT';
    } else if (!verified.lockSha256) {
      return 'DRIFT';
    }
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
const runWithTimeout = runScopedWithTimeout;

/**
 * Full registry-level scoped execution wrapper:
 * Steps 1-5 (with DB-first Step 4) -> read budget (<=20) -> timeout (5000ms) ->
 * inner execution -> strip notices/_meta -> post-result Step 5 -> UTF-8 result cap (<=64 KiB) -> async relay_audit.
 */
export async function enforceScopedToolCall(
  toolName: string,
  params: Record<string, unknown> | undefined,
  scopedCtx: ScopedGrantContext,
  executeInner: (authz: ScopedAuthzSuccess) => Promise<ToolResult>,
): Promise<ToolResult> {
  const startedMs = Date.now();
  const safeParams = params ?? {};
  const preTimeoutMs = resolveScopedCap(scopedCtx.grant?.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
  if (preTimeoutMs <= 0) {
    const err = sanitizedScopeError('TIMEOUT');
    recordAudit(scopedCtx.auditSink, scopedCtx.grant, scopedCtx.tokenSha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const authzOutcome = await runWithTimeout(() => evaluateScopedAuthz(toolName, safeParams, scopedCtx), preTimeoutMs);
  if (authzOutcome.status === 'timeout') {
    const err = sanitizedScopeError('TIMEOUT');
    recordAudit(scopedCtx.auditSink, scopedCtx.grant, scopedCtx.tokenSha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }
  if (authzOutcome.status === 'error') {
    const err = sanitizedScopeError('DENIED');
    recordAudit(scopedCtx.auditSink, scopedCtx.grant, scopedCtx.tokenSha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }
  const authz = authzOutcome.value;
  if (!authz.ok) {
    recordAudit(scopedCtx.auditSink, authz.grant, authz.token_sha256, toolName, 'deny', authz.error.code, startedMs);
    return scopeErrorToToolResult(authz.error);
  }

  const { grant } = authz;
  const budget = resolveStoreBudget(scopedCtx.grantStore, scopedCtx.budget);
  const budgetKey = `${authz.token_sha256}:${scopedCtx.attemptId ?? grant.grant_id}`;
  const maxReads = resolveScopedCap(grant.max_reads, SCOPED_MAX_MCP_READS_PER_ATTEMPT, SCOPED_MAX_MCP_READS_PER_ATTEMPT);
  const nowMs = (scopedCtx.now ?? Date.now)();
  if (maxReads <= 0 || !budget.consumeRead(budgetKey, maxReads, {
    expiresAtMs: grant.expires_at_ms, nowMs, namespaceId: grant.namespace_id, grantId: grant.grant_id, tokenSha256: authz.token_sha256,
  })) {
    const err = sanitizedScopeError('BUDGET_EXCEEDED');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const totalTimeoutMs = resolveScopedCap(grant.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
  const remainingTimeoutMs = totalTimeoutMs - (Date.now() - startedMs);
  if (totalTimeoutMs <= 0 || remainingTimeoutMs <= 0) {
    const err = sanitizedScopeError('TIMEOUT');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const execOutcome = await runWithTimeout(() => withScopedGrant(grant, () => executeInner(authz)), remainingTimeoutMs);
  if (execOutcome.status === 'timeout') {
    const err = sanitizedScopeError('TIMEOUT');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }
  if (execOutcome.status === 'error') {
    const err = sanitizedScopeError('DENIED');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'error', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }
  const innerResult = execOutcome.value;

  if (innerResult.isError) {
    const sanitized = sanitizeInnerErrorResult(innerResult);
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', sanitized.code, startedMs);
    return scopeErrorToToolResult(sanitized);
  }

  const cleanResult: ToolResult = { content: innerResult.content.slice(0, 1) };
  const postStep5 = checkPostResultRevisionAndDrift(safeParams, cleanResult, authz.step5Verified);
  if (postStep5) {
    const err = sanitizedScopeError(postStep5);
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs);
    return scopeErrorToToolResult(err);
  }

  const maxResultBytes = resolveScopedCap(grant.max_result_bytes, SCOPED_MAX_RESULT_BYTES, SCOPED_MAX_RESULT_BYTES);
  const resultBytes = Buffer.byteLength(JSON.stringify(cleanResult), 'utf8');
  if (maxResultBytes <= 0 || resultBytes > maxResultBytes) {
    const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
    recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs, resultBytes);
    return scopeErrorToToolResult(err);
  }

  recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'allow', 'OK', startedMs, resultBytes);
  return cleanResult;
}

/** Sanitized engine access-control refusal for scoped grants (never leaks host capability internals). */
export function scopeRefusalForEngine(scopedCtx: ScopedGrantContext, toolName: string): ToolResult {
  const err = sanitizedScopeError('DENIED');
  recordScopedAuditEvent(scopedCtx, toolName, 'deny', err.code);
  return scopeErrorToToolResult(err);
}

/**
 * Dispatch bridge invoked from dispatchToolCall when opts.scopedGrant is set.
 * Supplies live engine to evaluateScopedAuthz so DB-first Step 4 runs BEFORE Step 5 and BEFORE budget.consumeRead.
 * Explicitly allowlists inner DispatchOpts (stripping ambient actor/onBehalfOf/room/enforcedMember/metaHook).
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
  const mergedAllowedOps = opts.scopedGrant!.allowedOps && opts.allowedOps
    ? new Set([...opts.scopedGrant!.allowedOps].filter(op => opts.allowedOps!.has(op)))
    : (opts.scopedGrant!.allowedOps ?? opts.allowedOps);
  const scopedCtx: ScopedGrantContext = {
    ...opts.scopedGrant!,
    ...(mergedAllowedOps !== undefined ? { allowedOps: mergedAllowedOps } : {}),
    engine,
    config: opts.scopedGrant!.config ?? opts.config,
  };
  return enforceScopedToolCall(name, params, scopedCtx, async (authz) => {
    const liveSources = [...authz.liveSources];
    const safeOps = authz.grant.allowed_tools.filter(
      t => SCOPED_ALLOWED_READ_OPS.has(t) && (mergedAllowedOps === undefined || mergedAllowedOps.has(t)),
    );
    const requestedSource = typeof params?.source_id === 'string' ? params.source_id : undefined;
    const cleanedParams = stripScopedMetaParams(name, params);
    const confinedOpts: DispatchOpts = {
      config: opts.config,
      remote: true,
      transport: opts.transport ?? 'http',
      sourceId: requestedSource ?? liveSources[0] ?? '__denied__',
      allowedOps: new Set(safeOps),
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
      },
    };
    return innerDispatch(engine, name, cleanedParams, confinedOpts);
  });
}

/**
 * Strip middleware-level pre-check params (namespace_id, expected_revision, expected_sha256, expected_lock_sha256)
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
 * live Step 2 revocation/expiry, Step 3 grant policy validation (read_only:true & deferred refusals),
 * and 256 KiB UTF-8 HTTP body cap before MCP transport runs.
 */
export function createScopedHttpPreAuthMiddleware(opts: {
  grantStore: ScopedGrantStore;
  auditSink?: RelayAuditSink;
  budget?: ScopedAttemptBudget;
  maxBodyBytes?: number;
  strictScopedOnly?: boolean;
  now?: () => number;
}) {
  const budget = resolveStoreBudget(opts.grantStore, opts.budget);
  const baseMaxBodyBytes = resolveScopedCap(opts.maxBodyBytes, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const startedMs = Date.now();
    let tokenSha256: string | undefined;
    let grant: ScopedCapabilityGrant | null = null;
    try {
      const rawUrl = req.originalUrl || req.url;
      if (hasQueryTokenParam(rawUrl)) {
        enforceNoStoreHeader(res);
        const err = sanitizedScopeError('UNAUTHORIZED');
        recordAudit(opts.auditSink, undefined, undefined, 'http/preauth', 'deny', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      const extracted = extractHeaderBearerToken({ headers: req.headers, url: rawUrl });
      if (!extracted.ok) {
        if (opts.strictScopedOnly) {
          enforceNoStoreHeader(res);
          recordAudit(opts.auditSink, undefined, undefined, 'http/preauth', 'deny', extracted.error.code, startedMs);
          res.status(extracted.error.http_status).json(extracted.error);
          return;
        }
        next();
        return;
      }
      tokenSha256 = extracted.token_sha256;
      if (opts.strictScopedOnly) enforceNoStoreHeader(res);
      const lookupOutcome = await runWithTimeout(
        () => Promise.resolve(opts.grantStore.lookupByTokenSha256(extracted.token_sha256)),
        SCOPED_READ_TIMEOUT_MS,
      );
      if (lookupOutcome.status === 'timeout') {
        enforceNoStoreHeader(res);
        const err = sanitizedScopeError('TIMEOUT');
        recordAudit(opts.auditSink, undefined, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      if (lookupOutcome.status === 'error') {
        enforceNoStoreHeader(res);
        const err = sanitizedScopeError('DENIED');
        recordAudit(opts.auditSink, undefined, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      grant = lookupOutcome.value;
      if (!grant) {
        if (opts.strictScopedOnly) {
          enforceNoStoreHeader(res);
          const err = sanitizedScopeError('REVOKED');
          recordAudit(opts.auditSink, undefined, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
          res.status(err.http_status).json(err);
          return;
        }
        next();
        return;
      }
      enforceNoStoreHeader(res);
      const nowMs = (opts.now ?? Date.now)();
      if (isGrantExpiredOrRevoked(grant, nowMs)) {
        budget.evictGrant(grant.grant_id, tokenSha256);
        const err = sanitizedScopeError('REVOKED');
        recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      if (!validateScopedGrantPolicy(grant)) {
        const err = sanitizedScopeError('DENIED');
        recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      const bodyCap = resolveScopedCap(grant.max_body_bytes, baseMaxBodyBytes, baseMaxBodyBytes);
      if (bodyCap <= 0) {
        const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
        recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
        sendClosedScopedHttpError(req, res, err);
        return;
      }
      const cl = req.headers['content-length'];
      if (cl !== undefined) {
        const declared = Number.parseInt(Array.isArray(cl) ? cl[0]! : cl, 10);
        if (Number.isFinite(declared) && declared > bodyCap) {
          const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, declared);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
      }
      const isPlainJsonObject = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v);
      if (req.body !== undefined) {
        const serialized = typeof req.body === 'string' || req.body instanceof Uint8Array
          ? req.body
          : JSON.stringify(req.body);
        const check = checkScopedHttpBodyBytes(serialized, bodyCap);
        if (!check.ok) {
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', check.error.code, startedMs, check.bytes);
          sendClosedScopedHttpError(req, res, check.error);
          return;
        }
        let parsedBody: unknown = req.body;
        if (typeof req.body === 'string' || req.body instanceof Uint8Array) {
          try {
            parsedBody = JSON.parse(typeof req.body === 'string' ? req.body : Buffer.from(req.body).toString('utf8'));
          } catch {
            const err = sanitizedScopeError('DENIED');
            recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, check.bytes);
            sendClosedScopedHttpError(req, res, err);
            return;
          }
        }
        if (!isPlainJsonObject(parsedBody)) {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, check.bytes);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
        (req as unknown as { body: unknown }).body = parsedBody;
      } else if (req.method === 'POST' && !req.readableEnded) {
        const readTimeout = resolveScopedCap(grant.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
        if (readTimeout <= 0) {
          const err = sanitizedScopeError('TIMEOUT');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
        const streamed = await readBoundedStreamBody(req, bodyCap, readTimeout);
        if (streamed.status === 'too_large') {
          const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, streamed.bytes);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
        if (streamed.status === 'timeout') {
          const err = sanitizedScopeError('TIMEOUT');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
        if (streamed.status === 'error') {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
        const bodyCheck = checkScopedHttpBodyBytes(streamed.buffer, bodyCap);
        if (!bodyCheck.ok) {
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', bodyCheck.error.code, startedMs, bodyCheck.bytes);
          sendClosedScopedHttpError(req, res, bodyCheck.error);
          return;
        }
        if (streamed.buffer.byteLength === 0) {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, 0);
          res.status(err.http_status).json(err);
          return;
        }
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(streamed.buffer.toString('utf8'));
        } catch {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, streamed.buffer.byteLength);
          res.status(err.http_status).json(err);
          return;
        }
        if (!isPlainJsonObject(parsedBody)) {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, streamed.buffer.byteLength);
          sendClosedScopedHttpError(req, res, err);
          return;
        }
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
