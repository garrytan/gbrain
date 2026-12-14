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
import { isOwnerOnlySourceConfig } from '../core/access/owner-only.ts';
import type { BrainEngine } from '../core/engine.ts';
import { slugUnderBoundPrefixes } from '../core/ops/context.ts';
import type { OperationMeta } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { computeExcerptSha256, computeSkillLockSha256, isRelayAuditToolName, type RelayAuditSink } from './audit-receipts.ts';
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
  const resolved = resolveScopedCap(requested, hardMax, hardMax);
  return Math.max(1, resolved);
}

function cloneScopedGrant(grant: ScopedCapabilityGrant): ScopedCapabilityGrant {
  return {
    ...grant,
    token_sha256: grant.token_sha256.toLowerCase(),
    allowed_tools: [...grant.allowed_tools],
    ...(grant.allowed_source_ids !== undefined ? { allowed_source_ids: [...grant.allowed_source_ids] } : {}),
    ...(grant.allowed_skill_ids !== undefined ? { allowed_skill_ids: [...grant.allowed_skill_ids] } : {}),
    ...(grant.allowed_participants !== undefined ? { allowed_participants: [...grant.allowed_participants] } : {}),
    ...(grant.allowed_slug_prefixes !== undefined ? { allowed_slug_prefixes: [...grant.allowed_slug_prefixes] } : {}),
  };
}

/** In-memory scoped grant store with constant-time token-hash lookup, rotation revocation, and defensive cloning. */
export function createInMemoryScopedGrantStore(initialGrants: readonly ScopedCapabilityGrant[] = []) {
  const byTokenHash = new Map<string, ScopedCapabilityGrant>();
  const byGrantId = new Map<string, Set<string>>();
  const put = (grant: ScopedCapabilityGrant): void => {
    const copy = cloneScopedGrant(grant);
    const hash = copy.token_sha256;
    const priorHashes = byGrantId.get(copy.grant_id) ?? new Set<string>();
    const now = Date.now();
    for (const oldHash of priorHashes) {
      if (oldHash === hash) continue;
      const oldGrant = byTokenHash.get(oldHash);
      if (oldGrant) {
        const revokedAt = oldGrant.revoked_at_ms != null && Number.isFinite(oldGrant.revoked_at_ms)
          ? Math.min(oldGrant.revoked_at_ms, now)
          : now;
        byTokenHash.set(oldHash, { ...oldGrant, revoked_at_ms: revokedAt });
      }
    }
    priorHashes.add(hash);
    byGrantId.set(copy.grant_id, priorHashes);
    byTokenHash.set(hash, copy);
  };
  for (const g of initialGrants) put(g);
  return {
    put,
    revoke(grantIdOrTokenHash: string, revokedAtMs = Date.now()): boolean {
      const hashes = byGrantId.get(grantIdOrTokenHash);
      if (hashes && hashes.size > 0) {
        let updated = false;
        for (const h of hashes) {
          const existing = byTokenHash.get(h);
          if (!existing) continue;
          byTokenHash.set(h, { ...existing, revoked_at_ms: revokedAtMs });
          updated = true;
        }
        return updated;
      }
      const normalized = grantIdOrTokenHash.toLowerCase();
      const existing = byTokenHash.get(normalized);
      if (!existing) return false;
      byTokenHash.set(normalized, { ...existing, revoked_at_ms: revokedAtMs });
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
}

/** Per-attempt bounded read-budget tracker (default <= 20 MCP reads/attempt) with expiry sweep and fail-closed saturation. */
export class ScopedAttemptBudget {
  private readonly entries = new Map<string, BudgetEntry>();
  private readonly maxKeys: number;

  constructor(maxKeys = 4096) {
    this.maxKeys = Math.max(16, Math.floor(maxKeys));
  }

  private sweepExpired(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(k);
    }
  }

  consumeRead(
    key: string,
    maxReads = SCOPED_MAX_MCP_READS_PER_ATTEMPT,
    opts?: { expiresAtMs?: number; nowMs?: number },
  ): boolean {
    if (typeof maxReads !== 'number' || !Number.isFinite(maxReads) || maxReads <= 0) return false;
    const cap = Math.floor(maxReads);
    const nowMs = opts?.nowMs !== undefined && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const expiresAtMs = opts?.expiresAtMs !== undefined && Number.isFinite(opts.expiresAtMs)
      ? opts.expiresAtMs
      : nowMs + 3_600_000;
    const existing = this.entries.get(key);
    if (existing && existing.expiresAtMs <= nowMs) {
      this.entries.delete(key);
    }
    const active = this.entries.get(key);
    const used = active?.count ?? 0;
    if (used >= cap) return false;
    if (!active && this.entries.size >= this.maxKeys) {
      this.sweepExpired(nowMs);
      if (this.entries.size >= this.maxKeys) {
        return false;
      }
    }
    this.entries.set(key, { count: used + 1, expiresAtMs: Math.max(active?.expiresAtMs ?? 0, expiresAtMs) });
    return true;
  }

  readsUsed(key: string, nowMs = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return 0;
    }
    return entry.count;
  }

  reset(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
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

interface ParsedQualifiedSkill {
  brainId: string;
  sourceId: string;
  sourceIncarnation: string;
  packId: string;
  name: string;
}

function parseQualifiedSkillSource(qualifiedId: string): ParsedQualifiedSkill | null {
  const parts = qualifiedId.split(':');
  if (parts.length !== 6 || parts[0] !== 'skill') return null;
  try {
    const brainId = decodeURIComponent(parts[1]!);
    const sourceId = decodeURIComponent(parts[2]!);
    const sourceIncarnation = decodeURIComponent(parts[3]!);
    const packId = decodeURIComponent(parts[4]!);
    const name = decodeURIComponent(parts[5]!);
    return brainId && sourceId && sourceIncarnation && packId && name
      ? { brainId, sourceId, sourceIncarnation, packId, name }
      : null;
  } catch {
    return null;
  }
}

/** Canonical scoped skill allowlist check across v1 host, resident, and v2 shared catalogs. */
export function matchesScopedSkillId(
  skill: { qualified_id?: string; source_id?: string; pack_id?: string; name: string },
  allowedSkillIds: Iterable<string>,
): boolean {
  const allowed = allowedSkillIds instanceof Set ? allowedSkillIds : new Set(allowedSkillIds);
  if (allowed.size === 0) return false;
  if (skill.qualified_id && allowed.has(skill.qualified_id)) return true;
  if (allowed.has(skill.name)) return true;
  for (const entry of allowed) {
    if (entry.startsWith('host:')) {
      const hostName = entry.slice(5);
      if (hostName === skill.name && (!skill.pack_id) && (!skill.qualified_id || skill.qualified_id === entry)) {
        return true;
      }
      continue;
    }
    const parsed = parseQualifiedSkillSource(entry);
    if (!parsed || parsed.name !== skill.name) continue;
    if (skill.source_id !== undefined && parsed.sourceId !== skill.source_id) continue;
    if (skill.pack_id !== undefined && parsed.packId !== skill.pack_id) continue;
    if (skill.qualified_id !== undefined && skill.qualified_id.startsWith('skill:') && skill.qualified_id !== entry) continue;
    return true;
  }
  return false;
}

function skillMatchesAllowlist(
  candidate: string,
  allowed: ReadonlySet<string>,
  opts: { sourceId?: string; packId?: string; effectiveSources?: ReadonlySet<string>; isNameOnly?: boolean } = {},
): boolean {
  if (allowed.has(candidate)) return true;
  if (candidate.startsWith('skill:')) {
    const parsed = parseQualifiedSkillSource(candidate);
    if (!parsed) return false;
    return matchesScopedSkillId(
      { qualified_id: candidate, source_id: parsed.sourceId, pack_id: parsed.packId, name: parsed.name },
      allowed,
    );
  }
  if (candidate.startsWith('host:')) {
    const hostName = candidate.slice(5);
    return hostName.length > 0 && matchesScopedSkillId({ qualified_id: candidate, source_id: opts.sourceId, name: hostName }, allowed);
  }
  if (!opts.isNameOnly) return false;
  if (opts.sourceId !== undefined) {
    return matchesScopedSkillId({ source_id: opts.sourceId, pack_id: opts.packId, name: candidate }, allowed);
  }
  if (opts.effectiveSources && opts.effectiveSources.size > 0) {
    for (const src of opts.effectiveSources) {
      if (matchesScopedSkillId({ source_id: src, pack_id: opts.packId, name: candidate }, allowed)) return true;
    }
    return false;
  }
  return matchesScopedSkillId({ pack_id: opts.packId, name: candidate }, allowed);
}

const SLUG_PARAM_KEYS = ['slug', 'entity_slug', 'from_slug', 'to_slug', 'target_slug'] as const;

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
    let parsedName: string | null = null;
    if (params.qualified_id.startsWith('skill:')) {
      const parsed = parseQualifiedSkillSource(params.qualified_id);
      if (!parsed || !effectiveSources.has(parsed.sourceId)) return false;
      if (params.source_id !== undefined && params.source_id !== parsed.sourceId) return false;
      if (params.pack_id !== undefined && params.pack_id !== parsed.packId) return false;
      parsedName = parsed.name;
    } else if (params.qualified_id.startsWith('host:')) {
      const hostName = params.qualified_id.slice(5);
      if (!hostName) return false;
      parsedName = hostName;
    }
    if (params.name !== undefined) {
      if (typeof params.name !== 'string' || (parsedName !== null && params.name !== parsedName)) return false;
    }
    if (allowedSkillIds && !skillMatchesAllowlist(params.qualified_id, allowedSkillIds, {
      sourceId: typeof params.source_id === 'string' ? params.source_id : undefined,
      packId: typeof params.pack_id === 'string' ? params.pack_id : undefined,
      effectiveSources,
      isNameOnly: false,
    })) {
      return false;
    }
  }
  if (params.skill_id !== undefined) {
    if (typeof params.skill_id !== 'string' || (allowedSkillIds && !skillMatchesAllowlist(params.skill_id, allowedSkillIds, { effectiveSources, isNameOnly: false }))) {
      return false;
    }
  }
  if (params.skill_ids !== undefined) {
    if (!Array.isArray(params.skill_ids)) return false;
    for (const sid of params.skill_ids) {
      if (typeof sid !== 'string' || (allowedSkillIds && !skillMatchesAllowlist(sid, allowedSkillIds, { effectiveSources, isNameOnly: false }))) return false;
    }
  }
  if ((toolName === 'get_skill' || toolName === 'get_skill_asset') && params.name !== undefined) {
    if (typeof params.name !== 'string' || params.name.length === 0) return false;
    if (allowedSkillIds && !skillMatchesAllowlist(params.name, allowedSkillIds, {
      sourceId: typeof params.source_id === 'string' ? params.source_id : undefined,
      packId: typeof params.pack_id === 'string' ? params.pack_id : undefined,
      effectiveSources,
      isNameOnly: true,
    })) {
      return false;
    }
  }
  if (grant.allowed_slug_prefixes !== undefined) {
    const prefixes = grant.allowed_slug_prefixes;
    for (const key of SLUG_PARAM_KEYS) {
      if (params[key] !== undefined) {
        if (typeof params[key] !== 'string' || !slugUnderBoundPrefixes(prefixes, params[key] as string)) return false;
      }
    }
    if (toolName === 'fetch' && params.id !== undefined) {
      if (typeof params.id !== 'string' || !slugUnderBoundPrefixes(prefixes, params.id)) return false;
    }
    if (params.slugs !== undefined) {
      if (!Array.isArray(params.slugs)) return false;
      for (const s of params.slugs) {
        if (typeof s !== 'string' || !slugUnderBoundPrefixes(prefixes, s)) return false;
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
    if (id !== undefined && !skillMatchesAllowlist(id, allowedSkillIds, { sourceId: resource.source_id, effectiveSources, isNameOnly: false })) return false;
  }
  return true;
}

function checkStep5RevisionAndDrift(
  params: Record<string, unknown>,
  resource: ScopedResourceState | null,
): { error: ScopeErrorCode | null; verified: ScopedStep5Verified } {
  const verified: ScopedStep5Verified = { revision: false, sha256: false, lockSha256: false };
  if (!resource) return { error: null, verified };
  if (typeof params.expected_revision === 'string' && resource.revision !== undefined) {
    if (params.expected_revision !== resource.revision) return { error: 'REVISION_MISMATCH', verified };
    verified.revision = true;
  }
  if (typeof params.revision === 'string' && resource.revision !== undefined) {
    if (params.revision !== resource.revision) return { error: 'REVISION_MISMATCH', verified };
    verified.revision = true;
  }
  if (typeof params.expected_sha256 === 'string' && resource.sha256 !== undefined) {
    if (!timingSafeEqualHex(params.expected_sha256.toLowerCase(), resource.sha256.toLowerCase())) return { error: 'DRIFT', verified };
    verified.sha256 = true;
  }
  if (typeof params.expected_lock_sha256 === 'string' && resource.lock_sha256 !== undefined) {
    if (!timingSafeEqualHex(params.expected_lock_sha256.toLowerCase(), resource.lock_sha256.toLowerCase())) return { error: 'DRIFT', verified };
    verified.lockSha256 = true;
  }
  return { error: null, verified };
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
    grant = cloneScopedGrant(ctx.grant);
  }
  if (!grant || isGrantExpiredOrRevoked(grant, nowMs)) {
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
  const step5 = checkStep5RevisionAndDrift(safeParams, resource);
  if (step5.error) {
    return { ok: false, error: sanitizedScopeError(step5.error), headers, grant, token_sha256: tokenSha256 };
  }

  return { ok: true, grant, token_sha256: tokenSha256, effectiveSources, allowedSkillIds, headers, step5Verified: step5.verified };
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
): void {
  if (!scopedCtx?.auditSink) return;
  recordAudit(scopedCtx.auditSink, scopedCtx.grant, scopedCtx.tokenSha256, tool, outcome, code, Date.now(), resultBytes);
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

function derivePostResultSha256(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.sha256 === 'string') return parsed.sha256;
  if (typeof parsed.excerpt_sha256 === 'string') return parsed.excerpt_sha256;
  if (typeof parsed.content === 'string') return computeExcerptSha256(parsed.content);
  if (typeof parsed.body === 'string') return computeExcerptSha256(parsed.body);
  if (typeof parsed.excerpt === 'string') return computeExcerptSha256(parsed.excerpt);
  if (typeof parsed.text === 'string') return computeExcerptSha256(parsed.text);
  if (parsed.window && typeof parsed.window === 'object' && typeof (parsed.window as Record<string, unknown>).text === 'string') {
    return computeExcerptSha256((parsed.window as Record<string, unknown>).text as string);
  }
  if (typeof parsed.content_hash === 'string' && parsed.content_hash.length > 0) return parsed.content_hash;
  return undefined;
}

function derivePostResultLockSha256(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.lock_sha256 === 'string') return parsed.lock_sha256;
  if (typeof parsed.body !== 'string' || typeof parsed.name !== 'string') return undefined;
  let qualifiedId: string;
  if (typeof parsed.qualified_id === 'string') {
    qualifiedId = parsed.qualified_id;
  } else if (
    parsed.schema_version === 2 &&
    typeof parsed.brain_id === 'string' &&
    typeof parsed.source_id === 'string' &&
    typeof parsed.source_incarnation === 'string' &&
    typeof parsed.pack_id === 'string'
  ) {
    qualifiedId = `skill:${encodeURIComponent(parsed.brain_id)}:${encodeURIComponent(parsed.source_id)}:${encodeURIComponent(parsed.source_incarnation)}:${encodeURIComponent(parsed.pack_id)}:${encodeURIComponent(parsed.name)}`;
  } else {
    qualifiedId = `host:${parsed.name}`;
  }
  const fm = parsed.frontmatter && typeof parsed.frontmatter === 'object' ? parsed.frontmatter as Record<string, unknown> : null;
  const description = typeof parsed.description === 'string'
    ? parsed.description
    : (typeof fm?.description === 'string' ? fm.description : '');
  const rawTriggers = Array.isArray(parsed.triggers) ? parsed.triggers : (Array.isArray(fm?.triggers) ? fm.triggers : []);
  const triggers = rawTriggers.filter((t): t is string => typeof t === 'string');
  const revision = typeof parsed.revision === 'string' ? parsed.revision : undefined;
  return computeSkillLockSha256({ qualified_id: qualifiedId, name: parsed.name, revision, description, triggers, body: parsed.body });
}

function checkPostResultRevisionAndDrift(
  params: Record<string, unknown>,
  result: ToolResult,
  verified: ScopedStep5Verified,
): ScopeErrorCode | null {
  const wantsRev = typeof params.expected_revision === 'string';
  const wantsSha = typeof params.expected_sha256 === 'string';
  const wantsLock = typeof params.expected_lock_sha256 === 'string';
  if (!wantsRev && !wantsSha && !wantsLock) return null;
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
    const actualRev = typeof parsed.revision === 'string' ? parsed.revision : undefined;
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

const SLUG_ARRAY_KEYS = ['results', 'pages', 'items', 'hits', 'matches', 'backlinks', 'links', 'entries', 'facts', 'candidates', 'citations', 'sources', 'entities'] as const;
const ITEM_SLUG_FIELDS = ['slug', 'page_slug', 'entity_slug', 'from_slug', 'to_slug', 'source_slug', 'target_slug', 'source_markdown_slug', 'resolved_slug'] as const;

function itemAllowedBySlugPrefixes(item: unknown, prefixes: readonly string[]): boolean {
  if (typeof item === 'string') return slugUnderBoundPrefixes(prefixes, item);
  if (!item || typeof item !== 'object') return true;
  const rec = item as Record<string, unknown>;
  let sawSlug = false;
  for (const field of ITEM_SLUG_FIELDS) {
    const val = rec[field];
    if (typeof val === 'string' && val.length > 0) {
      sawSlug = true;
      if (!slugUnderBoundPrefixes(prefixes, val)) return false;
    }
  }
  if (rec.page && typeof rec.page === 'object' && typeof (rec.page as Record<string, unknown>).slug === 'string') {
    sawSlug = true;
    if (!slugUnderBoundPrefixes(prefixes, (rec.page as Record<string, unknown>).slug as string)) return false;
  }
  return sawSlug || true;
}

function enforceScopedSlugPrefixResult(
  toolName: string,
  prefixes: readonly string[],
  result: ToolResult,
): { ok: true; result: ToolResult } | { ok: false } {
  const rawText = result.content[0]?.text;
  if (typeof rawText !== 'string') return { ok: true, result };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false };
  }
  if (Array.isArray(parsed)) {
    const filtered = parsed.filter(item => itemAllowedBySlugPrefixes(item, prefixes));
    return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(filtered) }] } };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: true, result };
  const obj = parsed as Record<string, unknown>;
  if (obj.error === 'ambiguous_slug') return { ok: false };
  for (const field of ['slug', 'resolved_slug', 'entity_slug'] as const) {
    if (typeof obj[field] === 'string' && !slugUnderBoundPrefixes(prefixes, obj[field] as string)) {
      return { ok: false };
    }
  }
  if (toolName === 'fetch' && typeof obj.id === 'string' && !slugUnderBoundPrefixes(prefixes, obj.id)) {
    return { ok: false };
  }
  if (obj.page && typeof obj.page === 'object' && typeof (obj.page as Record<string, unknown>).slug === 'string') {
    if (!slugUnderBoundPrefixes(prefixes, (obj.page as Record<string, unknown>).slug as string)) {
      return { ok: false };
    }
  }
  if (obj.entity && typeof obj.entity === 'object' && typeof (obj.entity as Record<string, unknown>).slug === 'string') {
    if (!slugUnderBoundPrefixes(prefixes, (obj.entity as Record<string, unknown>).slug as string)) {
      return { ok: false };
    }
  }
  let mutated = false;
  let droppedAny = false;
  const copy: Record<string, unknown> = { ...obj };
  for (const key of SLUG_ARRAY_KEYS) {
    const arr = copy[key];
    if (!Array.isArray(arr)) continue;
    const filtered = arr.filter(item => itemAllowedBySlugPrefixes(item, prefixes));
    if (filtered.length !== arr.length) {
      droppedAny = true;
      mutated = true;
      copy[key] = filtered;
    }
  }
  if (toolName === 'query' && droppedAny && typeof copy.answer === 'string') {
    return { ok: false };
  }
  if (mutated) {
    const primary = Array.isArray(copy.results) ? copy.results : Array.isArray(copy.pages) ? copy.pages : Array.isArray(copy.items) ? copy.items : null;
    if (primary) {
      if (typeof copy.count === 'number') copy.count = primary.length;
      if (typeof copy.returned === 'number') copy.returned = primary.length;
      if (typeof copy.total === 'number' && copy.total > primary.length) copy.total = primary.length;
    }
    return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(copy) }] } };
  }
  return { ok: true, result };
}

async function runWithTimeout<T>(
  workFactory: () => Promise<T>,
  timeoutMs: number,
): Promise<{ status: 'ok'; value: T } | { status: 'timeout' } | { status: 'error'; error: unknown }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const work = Promise.resolve().then(workFactory);
  // Prevent unhandledRejection if the inner work rejects after timeout wins the race.
  work.catch(() => {});
  const timeoutPromise = new Promise<{ status: 'timeout' }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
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
  }
}

/**
 * Full registry-level scoped execution wrapper:
 * Steps 1-5 authz -> read budget (<=20) -> timeout (5000ms) -> inner execution ->
 * post-authz Step 5 + slug-prefix enforcement -> strip notices/_meta -> UTF-8 result cap (<=64 KiB) -> async relay_audit.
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
  const budget = scopedCtx.budget ?? defaultAttemptBudget;
  const budgetKey = `${authz.token_sha256}:${scopedCtx.attemptId ?? grant.grant_id}`;
  const maxReads = resolveScopedCap(grant.max_reads, SCOPED_MAX_MCP_READS_PER_ATTEMPT, SCOPED_MAX_MCP_READS_PER_ATTEMPT);
  const nowMs = (scopedCtx.now ?? Date.now)();
  if (maxReads <= 0 || !budget.consumeRead(budgetKey, maxReads, { expiresAtMs: grant.expires_at_ms, nowMs })) {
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

  // Strip host coaching notices and internal _meta before Step 5 checks and size measurement.
  let cleanResult: ToolResult = { content: innerResult.content.slice(0, 1) };

  if (grant.allowed_slug_prefixes !== undefined) {
    const fenced = enforceScopedSlugPrefixResult(toolName, grant.allowed_slug_prefixes, cleanResult);
    if (!fenced.ok) {
      const err = sanitizedScopeError('DENIED');
      recordAudit(scopedCtx.auditSink, grant, authz.token_sha256, toolName, 'deny', err.code, startedMs);
      return scopeErrorToToolResult(err);
    }
    cleanResult = fenced.result;
  }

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

/**
 * Dispatch bridge invoked from dispatchToolCall when opts.scopedGrant is set.
 * Enforces Steps 1-5 + DB owner_only/archived source check + split read budgets + UTF-8 caps.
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
    if (Array.isArray(params?.source_ids)) {
      for (const s of params.source_ids) {
        if (typeof s !== 'string' || !liveSet.has(s)) {
          return scopeErrorToToolResult(sanitizedScopeError('DENIED'));
        }
      }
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
        readsUnscoped: true,
      },
    };
    return innerDispatch(engine, name, cleanedParams, confinedOpts);
  });
}

/** Resolve active non-archived DB sources for a scoped grant, enforcing isOwnerOnlySourceConfig unless allowOwnerOnly. */
export async function filterScopedEngineSources(
  engine: BrainEngine,
  sources: ReadonlySet<string>,
  allowOwnerOnly: boolean,
): Promise<string[]> {
  const list = [...sources];
  if (list.length === 0) return [];
  const rows = await engine.listActiveSourceConfigs();
  const active = new Map<string, boolean>();
  for (const row of rows) {
    if (row.archived) continue;
    active.set(row.id, isOwnerOnlySourceConfig(row.config));
  }
  return list.filter(id => active.has(id) && (allowOwnerOnly || active.get(id) === false));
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
 * 256 KiB UTF-8 HTTP body cap (both Content-Length and chunked streams), live Step 2 revocation/expiry,
 * and sanitized no-store error + relay_audit logging before MCP transport runs.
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

async function readBoundedStreamBody(
  req: Request,
  bodyCap: number,
  timeoutMs: number,
): Promise<{ status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (outcome: { status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(1, timeoutMs));
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > bodyCap) {
        req.pause();
        req.resume();
        finish({ status: 'too_large', bytes: total });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish({ status: 'ok', buffer: Buffer.concat(chunks, total) });
    const onError = () => finish({ status: 'error' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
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
        const err = sanitizedScopeError('REVOKED');
        recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      const bodyCap = resolveScopedCap(grant.max_body_bytes, baseMaxBodyBytes, baseMaxBodyBytes);
      if (bodyCap <= 0) {
        const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
        recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs);
        res.status(err.http_status).json(err);
        return;
      }
      const cl = req.headers['content-length'];
      if (cl !== undefined) {
        const declared = Number.parseInt(Array.isArray(cl) ? cl[0]! : cl, 10);
        if (Number.isFinite(declared) && declared > bodyCap) {
          const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, declared);
          res.status(err.http_status).json(err);
          return;
        }
      }
      if (req.body !== undefined) {
        const serialized = typeof req.body === 'string' || req.body instanceof Uint8Array
          ? req.body
          : JSON.stringify(req.body);
        const check = checkScopedHttpBodyBytes(serialized, bodyCap);
        if (!check.ok) {
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', check.error.code, startedMs, check.bytes);
          res.status(check.error.http_status).json(check.error);
          return;
        }
      } else if (req.method === 'POST' && !req.readableEnded) {
        const readTimeout = resolveScopedCap(grant.read_timeout_ms, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
        const streamed = await readBoundedStreamBody(req, bodyCap, Math.max(1, readTimeout));
        if (streamed.status === 'too_large') {
          const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, streamed.bytes);
          res.status(err.http_status).json(err);
          return;
        }
        if (streamed.status === 'timeout') {
          const err = sanitizedScopeError('TIMEOUT');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
          res.status(err.http_status).json(err);
          return;
        }
        if (streamed.status === 'error') {
          const err = sanitizedScopeError('DENIED');
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'error', err.code, startedMs);
          res.status(err.http_status).json(err);
          return;
        }
        const bodyCheck = checkScopedHttpBodyBytes(streamed.buffer, bodyCap);
        if (!bodyCheck.ok) {
          recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', bodyCheck.error.code, startedMs, bodyCheck.bytes);
          res.status(bodyCheck.error.http_status).json(bodyCheck.error);
          return;
        }
        if (streamed.buffer.byteLength > 0) {
          try {
            (req as unknown as { body: unknown }).body = JSON.parse(streamed.buffer.toString('utf8'));
          } catch {
            const err = sanitizedScopeError('DENIED');
            recordAudit(opts.auditSink, grant, tokenSha256, 'http/preauth', 'deny', err.code, startedMs, streamed.buffer.byteLength);
            res.status(err.http_status).json(err);
            return;
          }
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
