import { assertAllowedScopes, hasAnyWorkScope, hasScope, isWorkOperation, parseScopeString, workIsolatedScopes } from '../scope.ts';
import { coerceLegacyPermissions, normalizeTokenScopes, parseLegacyOperationGrant, parseLegacyTokenScope, parseTakesHoldersAllowList } from '../legacy-token-scope.ts';
import { NO_SOURCES, isValidSourceId } from '../source-id.ts';
import { isMcpSurface } from '../mcp-surface-names.ts';
import { pgArray } from './encoding.ts';

export const GRANT_PROFILES = ['memory-reader', 'memory-writer', 'coding-agent', 'operator', 'delegating-agent', 'full'] as const;
export type GrantProfileId = typeof GRANT_PROFILES[number];
export type GrantSurface = 'verbs' | 'core' | 'starter' | 'full';
/**
 * GBRA-156: whether a remote caller reads `visibility: private` pages in the
 * sources its grant names explicitly (`granted_sources`) or in none (`none`,
 * the default). Stored in `private_pages` on access_tokens and oauth_clients,
 * not in the legacy `permissions` mirror, so older binaries keep hiding them.
 */
export type PrivatePagesGrant = 'none' | 'granted_sources';
export const PRIVATE_PAGES_GRANTS: readonly PrivatePagesGrant[] = ['none', 'granted_sources'];
/**
 * GBRA-575 (Discussion #8194): whether a remote caller reads facts stamped
 * `visibility = 'private'` in the sources its grant names explicitly
 * (`granted_sources`) or in none (`none`, the default). Stored in
 * `private_facts` on access_tokens and oauth_clients, set only by the local
 * `gbrain auth rescope`; no fact is rewritten.
 */
export type PrivateFactsGrant = PrivatePagesGrant;

/** Access-token lifetime bounds for every per-client override and the server default: 1 minute to 90 days. */
export const TOKEN_TTL_MIN_SECONDS = 60;
export const TOKEN_TTL_MAX_SECONDS = 7_776_000;

/** SQL NULL operation snapshots preserve legacy clients; [] grants no operations. */
export interface ClientGrant {
  clientId: string;
  clientName: string;
  scopes: string[];
  sourceId: string | null;
  federatedRead: string[];
  /** The explicit no-source grant: `sourceId` null, `federatedRead` empty, every read and write refused. */
  sourcesNone: boolean;
  /** Takes-holder allow-list; null = the default ['world'], [] = deny-all. */
  takesHolders: string[] | null;
  privatePages: PrivatePagesGrant;
  privateFacts: PrivateFactsGrant;
  /** GST-2898: also read every shared source, now and later (read_shared_revision equals grant_revision). */
  readShared?: boolean;
  boundSlugPrefixes: string[] | null;
  allowedOperations: string[] | null;
  boundTools: string[] | null;
  boundSourceId: string | null;
  boundBrainId: string | null;
  delegatedSlugPrefixes: string[] | null;
  delegatedNamespace: 'prefixes' | 'job';
  boundMaxConcurrent: number;
  budgetUsdPerDay: string | null;
  surface: GrantSurface | null;
  surfaceSetBy: string | null;
  tokenTtlSeconds: number | null;
  profile: GrantProfileId | null;
  revision: number;
  repairReasons: string[];
  revoked: boolean;
}

export type GrantPatch = Partial<Omit<ClientGrant, 'clientId' | 'clientName' | 'revision' | 'revoked'>>;
export interface GrantValidationContext {
  activeSourceIds: ReadonlySet<string>;
  operationNames: ReadonlySet<string>;
  delegateToolNames: ReadonlySet<string>;
  servingBrainId?: string;
  /** Historical operation names already stored on an existing grant snapshot (e.g. retired to localOnly). */
  retainedOperationNames?: ReadonlySet<string>;
}

type InactiveGrantSource = { id: string; status: 'missing' | 'archived' };
export interface InactiveGrantSources {
  write: InactiveGrantSource[];
  read: InactiveGrantSource[];
}

export class GrantError extends Error {
  inactiveSources?: InactiveGrantSources;
  constructor(public readonly code: 'invalid_grant' | 'grant_conflict' | 'client_not_found' | 'grant_schema_required', message: string, public readonly reasons: string[] = []) {
    super(message);
    this.name = 'GrantError';
  }
}

export function intersectGrantedScopes(issued: readonly string[], current: readonly string[]): string[] {
  // Intersect capabilities, not spelling: issued admin ∩ current write = write/read.
  // Either side holding a work scope carries only its work scopes, so a stored mixed set never regains the rest.
  issued = workIsolatedScopes(issued);
  const effective = issued.filter(scope => hasScope(current, scope));
  for (const scope of workIsolatedScopes(current)) {
    if (hasScope(issued, scope) && !hasScope(effective, scope)) effective.push(scope);
  }
  return effective;
}

/**
 * The grant as stored. A work_* scope drops every other scope and everything that only a memory grant uses: sources,
 * private reads, path limits and delegation. An older server then finds nothing to grant, or to describe.
 * The path and delegation limits come back when the client moves to memory (MemoryLimits), and so do an operation
 * list, profile and takes holders that the move to work cleared (HeldLimits).
 */
export function storedClientGrant(grant: ClientGrant): ClientGrant {
  if (!hasAnyWorkScope(grant.scopes)) return grant;
  return { ...grant, scopes: workIsolatedScopes(grant.scopes), sourceId: null, federatedRead: [], sourcesNone: true, readShared: false,
    privatePages: 'none', privateFacts: 'none', boundSlugPrefixes: null, boundTools: null, boundSourceId: null, boundBrainId: null,
    delegatedSlugPrefixes: null, delegatedNamespace: 'job' };
}

export const MEMORY_LIMITS = ['boundSlugPrefixes', 'boundTools', 'boundSourceId', 'boundBrainId', 'delegatedSlugPrefixes', 'delegatedNamespace'] as const;
/** The limits a work grant is stored without. The audit record keeps them for the client's way back to memory. */
export type MemoryLimits = Pick<ClientGrant, typeof MEMORY_LIMITS[number]>;

export function memoryLimitsOf(grant: MemoryLimits): MemoryLimits {
  return Object.fromEntries(MEMORY_LIMITS.map(key => [key, grant[key] ?? null])) as unknown as MemoryLimits;
}

/** Cleared when a client moves from memory to work, so the record keeps what they were. */
export const MOVED_LIMITS = ['profile', 'allowedOperations', 'takesHolders'] as const;
export type HeldLimits = MemoryLimits & Pick<ClientGrant, typeof MOVED_LIMITS[number]>;

export function movedLimitsOf(grant: Pick<ClientGrant, typeof MOVED_LIMITS[number]>): Pick<ClientGrant, typeof MOVED_LIMITS[number]> {
  return { profile: grant.profile, allowedOperations: grant.allowedOperations, takesHolders: grant.takesHolders ?? null };
}

/** A recorded set of limits, or null unless every one of them is there and readable. */
export function parseMemoryLimits(value: unknown): HeldLimits | null {
  if (typeof value !== 'object' || value === null) return null;
  const limits = value as Record<string, unknown>;
  const lists = [limits.boundSlugPrefixes, limits.boundTools, limits.delegatedSlugPrefixes, limits.allowedOperations, limits.takesHolders].every(v => v === null || stringArray(v) !== null);
  const names = [limits.boundSourceId, limits.boundBrainId, limits.profile].every(v => v === null || typeof v === 'string');
  return lists && names && (limits.delegatedNamespace === 'job' || limits.delegatedNamespace === 'prefixes') ? { ...memoryLimitsOf(limits as unknown as HeldLimits), ...movedLimitsOf(limits as unknown as HeldLimits) } : null;
}

export function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(v => typeof v === 'string') ? [...value] : null;
}
export function normalizeGrantBrain(value: string | null): string | null {
  return value === 'host' || value === 'current' ? null : value;
}

export function grantFromRow(row: Record<string, unknown>): ClientGrant {
  const nullable = (v: unknown): string | null => typeof v === 'string' ? v : null;
  const legacyPrefixes = stringArray(row.bound_slug_prefixes);
  return {
    clientId: String(row.client_id), clientName: String(row.client_name ?? ''),
    scopes: parseScopeString(nullable(row.scope) ?? ''),
    sourceId: nullable(row.source_id), federatedRead: stringArray(row.federated_read) ?? [],
    sourcesNone: row.source_grant === 'none', takesHolders: stringArray(row.takes_holders),
    privatePages: privatePagesFromColumn(row.private_pages), privateFacts: privatePagesFromColumn(row.private_facts),
    readShared: readSharedFromColumns(row.read_shared_revision, row.grant_revision),
    boundSlugPrefixes: legacyPrefixes, allowedOperations: stringArray(row.allowed_operations),
    boundTools: stringArray(row.bound_tools), boundSourceId: nullable(row.bound_source_id),
    boundBrainId: normalizeGrantBrain(nullable(row.bound_brain_id)),
    // Only a missing COLUMN denotes the pre-split schema. Explicit NULL never
    // reactivates a direct fence as a delegated grant.
    delegatedSlugPrefixes: 'delegated_slug_prefixes' in row ? stringArray(row.delegated_slug_prefixes) : legacyPrefixes,
    delegatedNamespace: row.delegated_namespace === 'job' || (!('delegated_namespace' in row) && legacyPrefixes === null) ? 'job' : 'prefixes',
    boundMaxConcurrent: Number(row.bound_max_concurrent ?? 1),
    budgetUsdPerDay: row.budget_usd_per_day == null ? null : String(row.budget_usd_per_day),
    surface: nullable(row.surface) as GrantSurface | null, surfaceSetBy: nullable(row.surface_set_by),
    tokenTtlSeconds: row.token_ttl == null ? null : Number(row.token_ttl),
    profile: nullable(row.grant_profile) as GrantProfileId | null,
    revision: Number(row.grant_revision ?? 0), repairReasons: stringArray(row.grant_repair_reasons) ?? [],
    revoked: row.deleted_at != null,
  };
}

/**
 * GST-2898: the read-shared switch is on only while `read_shared_revision` equals the row's `grant_revision`. Every
 * grant write by this build re-stamps it; an older build's grant write bumps the revision alone, so the switch turns
 * off instead of re-widening a key that build narrowed. NULL, a missing column or anything unreadable reads as off.
 */
export function readSharedFromColumns(stamp: unknown, revision: unknown): boolean {
  if (stamp == null || revision == null) return false;
  const s = Number(stamp);
  return Number.isSafeInteger(s) && s === Number(revision);
}

/** A `private_pages` or `private_facts` column value; anything but `granted_sources` reads as `none` (fail closed). */
export function privatePagesFromColumn(value: unknown): PrivatePagesGrant {
  return value === 'granted_sources' ? 'granted_sources' : 'none';
}

export function validGrantPrefixes(prefixes: readonly string[] | null): boolean {
  return prefixes !== null && prefixes.length > 0 && prefixes.every(p =>
    typeof p === 'string' && p.trim() === p && !/\s/.test(p) && p === p.toLowerCase()
    && p !== '/' && p !== '/*' && !p.includes('..')
    && (p.endsWith('/') || p.endsWith('/*')));
}

export function delegationReasons(grant: ClientGrant, ctx: GrantValidationContext): string[] {
  const reasons: string[] = [];
  if (grant.revoked) reasons.push('client_revoked');
  if (!hasScope(grant.scopes, 'agent')) reasons.push('agent_scope_missing');
  if (!grant.boundTools?.length) reasons.push('delegated_tools_missing');
  else if (grant.boundTools.some(name => !ctx.delegateToolNames.has(name))) reasons.push('delegated_tools_unavailable');
  if (!grant.sourceId || !ctx.activeSourceIds.has(grant.sourceId)) reasons.push('source_inactive');
  if (!grant.boundSourceId || grant.boundSourceId !== grant.sourceId) reasons.push('delegated_source_mismatch');
  if (!grant.sourceId || !grant.federatedRead.includes(grant.sourceId)) reasons.push('delegated_read_source_missing');
  if (grant.boundBrainId !== null && grant.boundBrainId !== ctx.servingBrainId) reasons.push('delegated_brain_unavailable');
  if (grant.delegatedNamespace === 'prefixes' && !validGrantPrefixes(grant.delegatedSlugPrefixes)) reasons.push('delegated_prefixes_missing');
  if (grant.delegatedNamespace === 'job' && grant.delegatedSlugPrefixes !== null) reasons.push('delegated_namespace_ambiguous');
  if (!['prefixes', 'job'].includes(grant.delegatedNamespace)) reasons.push('delegated_namespace_invalid');
  if (!Number.isSafeInteger(grant.boundMaxConcurrent) || grant.boundMaxConcurrent < 1) reasons.push('concurrency_invalid');
  return reasons;
}

/** The work tools aren't in the memory catalog, but a work grant's list may name them. */
function namesUnavailableOperation(scopes: readonly string[], list: readonly string[] | null, ctx: { operationNames: ReadonlySet<string>; retainedOperationNames?: ReadonlySet<string> }): boolean {
  const work = hasAnyWorkScope(scopes);
  return !!list?.some(name => !ctx.operationNames.has(name) && !ctx.retainedOperationNames?.has(name) && !(work && isWorkOperation(name)));
}

/** A client's own list as far as it says something about memory: a list of work tools alone does not. */
export function memoryOperationsOf(list: readonly string[] | null): string[] | null {
  const memory = list?.filter(name => !isWorkOperation(name)) ?? null;
  return memory?.length || list?.length === 0 ? memory : null;
}

export function validateClientGrant(grant: ClientGrant, ctx: GrantValidationContext): void {
  assertAllowedScopes(grant.scopes);
  const reasons: string[] = [];
  if (grant.revoked) reasons.push('client_revoked');
  if (grant.sourcesNone !== undefined && typeof grant.sourcesNone !== 'boolean') reasons.push('sources_none_invalid');
  if (grant.readShared !== undefined && typeof grant.readShared !== 'boolean') reasons.push('read_shared_invalid');
  if (grant.sourcesNone === true) {
    if (grant.sourceId !== null || grant.federatedRead.length > 0) reasons.push('sources_none_inconsistent');
    if (grant.readShared === true) reasons.push('read_shared_needs_source');
  } else {
    if (!grant.sourceId || !ctx.activeSourceIds.has(grant.sourceId)) reasons.push('source_inactive');
    if (grant.federatedRead.length === 0 || grant.federatedRead.some(id => !ctx.activeSourceIds.has(id))) reasons.push('read_source_inactive');
  }
  if (grant.takesHolders != null && grant.takesHolders.some(h => typeof h !== 'string' || !h || /[\s,{}"]/.test(h))) reasons.push('takes_holders_invalid');
  if (grant.boundSlugPrefixes !== null && !validGrantPrefixes(grant.boundSlugPrefixes)) reasons.push('direct_prefixes_invalid');
  if (namesUnavailableOperation(grant.scopes, grant.allowedOperations, ctx)) reasons.push('operations_unavailable');
  if (grant.profile !== null && grant.allowedOperations === null) reasons.push('operations_snapshot_missing');
  if (grant.budgetUsdPerDay !== null && (!/^\d+(?:\.\d{1,2})?$/.test(grant.budgetUsdPerDay) || Number(grant.budgetUsdPerDay) > 99999999.99)) reasons.push('budget_invalid');
  if (grant.tokenTtlSeconds !== null && (!Number.isSafeInteger(grant.tokenTtlSeconds) || grant.tokenTtlSeconds < TOKEN_TTL_MIN_SECONDS || grant.tokenTtlSeconds > TOKEN_TTL_MAX_SECONDS)) reasons.push('token_ttl_invalid');
  if (grant.surface !== null && !isMcpSurface(grant.surface)) reasons.push('surface_invalid');
  if (grant.profile !== null && !(GRANT_PROFILES as readonly string[]).includes(grant.profile)) reasons.push('profile_invalid');
  if (grant.privatePages !== undefined && !PRIVATE_PAGES_GRANTS.includes(grant.privatePages)) reasons.push('private_pages_invalid');
  if (grant.privateFacts !== undefined && !PRIVATE_PAGES_GRANTS.includes(grant.privateFacts)) reasons.push('private_facts_invalid');
  if (!Number.isSafeInteger(grant.boundMaxConcurrent) || grant.boundMaxConcurrent < 1) reasons.push('concurrency_invalid');
  if (hasScope(grant.scopes, 'agent')) reasons.push(...delegationReasons(grant, ctx));
  if (reasons.length) throw new GrantError('invalid_grant', `Invalid client grant: ${[...new Set(reasons)].join(', ')}`, [...new Set(reasons)]);
}

// ---------------------------------------------------------------------------
// F3: one grant shape for legacy bearer tokens and OAuth clients.
// ---------------------------------------------------------------------------

export type LegacyGrantAxis = 'sources' | 'takes-holders' | 'operations';
export const LEGACY_GRANT_AXES: readonly LegacyGrantAxis[] = ['sources', 'takes-holders', 'operations'];

/** For tokens `readSources[0] === writeSource`; a client's read set may differ from its write source. */
export type GrantSources =
  | { kind: 'default' }
  | { kind: 'scalar'; writeSource: string }
  | { kind: 'federated'; writeSource: string; readSources: string[] }
  | { kind: 'none' };

export interface PrincipalGrant {
  principal: { kind: 'oauth_client' | 'legacy_token'; id: string };
  /** Tokens: `normalizeTokenScopes`, NULL grandfathered to read/write/admin. */
  scopes: string[];
  sources: GrantSources;
  /** null = every operation the scopes allow; [] = none. */
  allowedOperations: string[] | null;
  /** null = the default ['world']; [] = deny-all. */
  takesHolders: string[] | null;
  privatePages: PrivatePagesGrant;
  privateFacts: PrivateFactsGrant;
  /**
   * GST-2898: also read every shared source, now and later. Stored apart from `sources` and the `permissions`
   * mirror (read_shared_revision), so the drift check never sees it and older binaries read less.
   * credentialReadSources (shared-exposure.ts) is the one place that turns it into a read set.
   */
  readShared?: boolean;
  revision: number;
  shape: 'unified' | 'legacy_permissions';
  /**
   * Unified rows only: axes whose `permissions` mirror disagrees with the
   * columns (an older gbrain edited the JSONB). Each listed axis is already
   * deny-all in this grant until `auth rescope --adopt-permissions` or
   * `--adopt-columns` resolves it.
   */
  drift: LegacyGrantAxis[];
  /**
   * Legacy rows only: `permissions` is present but not a JSON object. It has
   * no column equivalent, so every axis of the grant is deny-all until an
   * operator gives the token an explicit grant (`auth rescope --id`).
   */
  permissionsMalformed: boolean;
}

/**
 * Tokens keep a `permissions` JSONB mirror of their grant columns so gbrain
 * binaries older than the unified grant shape enforce the same grant. Until
 * this date (30 days after the release that converted every legacy grant in
 * bulk) the mirror is written on every grant write and drift between it and
 * the columns denies the drifted axis; doctor reports the date. Authorization
 * reads the columns; the mirror is only compared, never granted from.
 */
export const GRANT_MIRROR_WINDOW_ENDS = '2026-11-04';

type TokenGrantAxes = Pick<PrincipalGrant, 'sources' | 'allowedOperations' | 'takesHolders'>;

/** The grant a `permissions` JSONB value carries, read with lane F's parsers. */
export function tokenGrantFromPermissions(raw: unknown): TokenGrantAxes & { malformed: boolean } {
  const permissions = coerceLegacyPermissions(raw);
  let sources: GrantSources = { kind: 'default' };
  if (permissions?.source_id != null) {
    // Non-null garbage keeps lane F's `default` floor WITH a source grant
    // (hasSourceGrant=true), which is exactly a scalar 'default' grant.
    const parsed = parseLegacyTokenScope(permissions.source_id);
    sources = parsed.allowedSources?.length === 0 ? { kind: 'none' }
      : parsed.allowedSources ? { kind: 'federated', writeSource: parsed.sourceId, readSources: parsed.allowedSources }
      : { kind: 'scalar', writeSource: parsed.sourceId };
  }
  return {
    sources,
    allowedOperations: parseLegacyOperationGrant(permissions?.allowed_operations) ?? null,
    takesHolders: parseTakesHoldersAllowList(permissions?.takes_holders) ?? null,
    malformed: raw != null && permissions === undefined,
  };
}

/** A TEXT[] column value; anything but NULL or a string array denies (fail-closed). */
function columnList(value: unknown): string[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) return value.every(v => typeof v === 'string') ? [...value] : [];
  if (typeof value === 'string' && /^\{.*\}$/.test(value.trim())) {
    const inner = value.trim().slice(1, -1);
    return inner === '' ? [] : inner.split(',').map(s => s.trim().replace(/^"|"$/g, ''));
  }
  return [];
}

/** The grant the unified columns carry; an inconsistent source state reads as `none`. */
export function tokenGrantFromColumns(row: TokenGrantRow): TokenGrantAxes {
  const write = typeof row.source_id === 'string' && row.source_id.length > 0 ? row.source_id : null;
  const reads = columnList(row.federated_read);
  let sources: GrantSources = { kind: 'none' };
  if (row.source_grant === 'default') sources = { kind: 'default' };
  else if (row.source_grant === 'scalar' && write) sources = { kind: 'scalar', writeSource: write };
  else if (row.source_grant === 'federated' && write && reads?.length && reads[0] === write) {
    sources = { kind: 'federated', writeSource: write, readSources: reads };
  }
  return { sources, allowedOperations: columnList(row.allowed_operations), takesHolders: columnList(row.takes_holders) };
}

const sortedSet = (list: readonly string[]): string => JSON.stringify([...new Set(list)].sort());

function sameAxis(axis: LegacyGrantAxis, a: TokenGrantAxes, b: TokenGrantAxes): boolean {
  if (axis === 'sources') return JSON.stringify(a.sources) === JSON.stringify(b.sources);
  if (axis === 'takes-holders') return sortedSet(a.takesHolders ?? ['world']) === sortedSet(b.takesHolders ?? ['world']);
  return a.allowedOperations === null || b.allowedOperations === null
    ? a.allowedOperations === b.allowedOperations
    : sortedSet(a.allowedOperations) === sortedSet(b.allowedOperations);
}

/**
 * The effective grant of an `access_tokens` row (SELECT * keeps this working
 * on brains that predate the columns; a reader inside a transaction selects
 * `TOKEN_GRANT_ROW_COLUMNS` instead). Unified rows read the columns, and any
 * axis whose JSONB mirror disagrees evaluates deny-all. A `source_grant IS
 * NULL` row has not been converted yet (the bulk migration converts every
 * active one; an older binary's `auth create` can still add one): it reads as
 * the conversion `migrateLegacyTokens` would write, and a malformed
 * `permissions` value denies every axis.
 */
export function grantFromTokenRow(row: TokenGrantRow): PrincipalGrant {
  const base = {
    principal: { kind: 'legacy_token' as const, id: String(row.id) },
    scopes: normalizeTokenScopes(row.scopes) ?? ['read', 'write', 'admin'],
    privatePages: privatePagesFromColumn(row.private_pages),
    privateFacts: privatePagesFromColumn(row.private_facts),
    revision: Number(row.grant_revision ?? 0),
    readShared: row.source_grant != null && readSharedFromColumns(row.read_shared_revision, row.grant_revision),
  };
  const { malformed, ...legacy } = tokenGrantFromPermissions(row.permissions);
  if (row.source_grant == null) {
    const axes: TokenGrantAxes = malformed ? { sources: { kind: 'none' }, allowedOperations: [], takesHolders: [] } : legacy;
    return { ...base, ...axes, shape: 'legacy_permissions', drift: [], permissionsMalformed: malformed };
  }
  const columns = tokenGrantFromColumns(row);
  const drift = LEGACY_GRANT_AXES.filter(axis => malformed || !sameAxis(axis, columns, legacy));
  return {
    ...base, shape: 'unified', drift, permissionsMalformed: false,
    sources: drift.includes('sources') ? { kind: 'none' } : columns.sources,
    allowedOperations: drift.includes('operations') ? [] : columns.allowedOperations,
    takesHolders: drift.includes('takes-holders') ? [] : columns.takesHolders,
  };
}

export function grantFromClient(grant: ClientGrant): PrincipalGrant {
  const sources: GrantSources = grant.sourcesNone === true ? { kind: 'none' }
    : grant.sourceId === null ? { kind: 'default' }
    : grant.federatedRead.length === 0 ? { kind: 'scalar', writeSource: grant.sourceId }
    : { kind: 'federated', writeSource: grant.sourceId, readSources: [...grant.federatedRead] };
  return {
    principal: { kind: 'oauth_client', id: grant.clientId }, scopes: [...grant.scopes], sources,
    allowedOperations: grant.allowedOperations, takesHolders: grant.takesHolders ?? null,
    privatePages: privatePagesFromColumn(grant.privatePages), privateFacts: privatePagesFromColumn(grant.privateFacts), revision: grant.revision, readShared: grant.readShared === true,
    shape: 'unified', drift: [], permissionsMalformed: false,
  };
}

/** The AuthInfo source fields, exactly as lane F derived them from `permissions.source_id`. */
export function authSourcesFromGrant(g: PrincipalGrant): { sourceId: string; allowedSources?: string[]; hasSourceGrant: boolean } {
  switch (g.sources.kind) {
    case 'default': return { sourceId: 'default', hasSourceGrant: false };
    case 'scalar': return { sourceId: g.sources.writeSource, hasSourceGrant: true };
    case 'federated': return { sourceId: g.sources.writeSource, allowedSources: [...g.sources.readSources], hasSourceGrant: true };
    case 'none': return { sourceId: NO_SOURCES, allowedSources: [], hasSourceGrant: true };
  }
}

/**
 * GBRA-156: the sources whose private pages this grant's principal may read
 * remotely. Only sources the grant names explicitly count: a scalar grant's
 * write source, a federated grant's write and read sources. The no-grant
 * floor (`default`), `none` and the `none` axis yield nothing.
 */
export function privatePagesSources(g: Pick<PrincipalGrant, 'sources' | 'privatePages'>): string[] {
  return g.privatePages === 'granted_sources' ? namedSources(g.sources) : [];
}

/** GBRA-575: the sources whose private facts this grant's principal may read remotely; the same named sources as privatePagesSources. */
export function privateFactsSources(g: Pick<PrincipalGrant, 'sources' | 'privateFacts'>): string[] {
  return g.privateFacts === 'granted_sources' ? namedSources(g.sources) : [];
}

function namedSources(s: GrantSources): string[] {
  if (s.kind === 'scalar') return [s.writeSource];
  if (s.kind === 'federated') return [...new Set([s.writeSource, ...s.readSources])];
  return [];
}

/** The AuthInfo `privatePages` and (GBRA-575) `privateFacts` fields for this grant; each absent when it opens nothing. Both verifiers spread it. */
export function privatePagesAuth(g: Pick<PrincipalGrant, 'sources' | 'privatePages' | 'privateFacts'>): { privatePages?: { mode: 'granted_sources'; sources: string[] }; privateFacts?: { mode: 'granted_sources'; sources: string[] } } {
  const pages = privatePagesSources(g);
  const facts = privateFactsSources(g);
  return { ...(pages.length ? { privatePages: { mode: 'granted_sources', sources: pages } } : {}), ...(facts.length ? { privateFacts: { mode: 'granted_sources', sources: facts } } : {}) };
}

/**
 * Shape rules for a grant about to be written. Whether named sources are
 * active is the caller's database check. Tokens and OAuth clients may both
 * hold the explicit deny-all `none`.
 */
export function validatePrincipalGrant(g: PrincipalGrant, ctx: { operationNames: ReadonlySet<string>; retainedOperationNames?: ReadonlySet<string> }): void {
  const reasons: string[] = [];
  const client = g.principal.kind === 'oauth_client';
  if (g.sources.kind === 'scalar' || g.sources.kind === 'federated') {
    const ids = g.sources.kind === 'scalar' ? [g.sources.writeSource] : [g.sources.writeSource, ...g.sources.readSources];
    if (ids.some(id => !isValidSourceId(id))) reasons.push('source_invalid');
    if (g.sources.kind === 'federated' && (g.sources.readSources.length === 0 || (!client && g.sources.readSources[0] !== g.sources.writeSource))) reasons.push('read_sources_invalid');
  }
  if (namesUnavailableOperation(g.scopes, g.allowedOperations, ctx)) reasons.push('operations_unavailable');
  if (!reasons.length) return;
  throw new GrantError('invalid_grant', `Invalid ${client ? 'client' : 'token'} grant: ${reasons.join(', ')}.`, reasons);
}

/**
 * The `permissions` JSONB written beside the columns so older binaries, which
 * read only JSONB, enforce the same grant. Unrelated keys are preserved; a
 * malformed value is replaced by an object.
 */
export function permissionsMirror(g: Pick<PrincipalGrant, 'sources' | 'allowedOperations' | 'takesHolders'>, existing: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(coerceLegacyPermissions(existing) ?? {}) };
  if (g.sources.kind === 'default') delete out.source_id;
  else out.source_id = g.sources.kind === 'none' ? [] : g.sources.kind === 'scalar' ? g.sources.writeSource : [...g.sources.readSources];
  if (g.takesHolders === null) delete out.takes_holders;
  else out.takes_holders = [...g.takesHolders];
  if (g.allowedOperations === null) delete out.allowed_operations;
  else out.allowed_operations = [...g.allowedOperations];
  return out;
}

/**
 * Bind values for the unified columns, in order: source_grant, source_id,
 * federated_read, allowed_operations, takes_holders (arrays as text[]
 * literals, NULL as null). Pair with `TOKEN_GRANT_COLUMNS`.
 */
export function tokenGrantColumnValues(g: Pick<PrincipalGrant, 'sources' | 'allowedOperations' | 'takesHolders'>): [string, string | null, string | null, string | null, string | null] {
  const s = g.sources;
  return [
    s.kind,
    s.kind === 'scalar' || s.kind === 'federated' ? s.writeSource : null,
    s.kind === 'federated' ? pgArray(s.readSources) : s.kind === 'none' ? '{}' : null,
    g.allowedOperations === null ? null : pgArray(g.allowedOperations),
    g.takesHolders === null ? null : pgArray(g.takesHolders),
  ];
}
export const TOKEN_GRANT_COLUMNS = ['source_grant', 'source_id', 'federated_read', 'allowed_operations', 'takes_holders'] as const;
/**
 * GST-2314: every access_tokens column `grantFromTokenRow` reads (its row type allows no other). A reader inside a
 * transaction selects these by name: a prepared SELECT * whose plan was cached before a migration added a column
 * fails there with 0A000 ("cached plan must not change result type") until the connection re-prepares it.
 */
export const TOKEN_GRANT_ROW_COLUMNS = ['id', 'scopes', 'permissions', 'private_pages', 'private_facts', 'grant_revision', 'read_shared_revision', ...TOKEN_GRANT_COLUMNS] as const;
/**
 * The select list of `TOKEN_GRANT_ROW_COLUMNS` that this brain's access_tokens has. Admission authorizes before it
 * replays an accepted request or refuses a schema behind this build, and membership has no schema admission, so a
 * column a pending migration adds reads as absent, as it did under SELECT *.
 */
export async function tokenGrantRowSelect(engine: { executeRaw<T>(sql: string, params?: unknown[]): Promise<T[]> }): Promise<string> {
  const present = new Set((await engine.executeRaw<{ attname: string }>(
    "SELECT attname FROM pg_attribute WHERE attrelid=to_regclass('access_tokens') AND attnum>0 AND NOT attisdropped")).map(c => c.attname));
  return TOKEN_GRANT_ROW_COLUMNS.filter(c => present.has(c)).join(',');
}
export type TokenGrantRow = Partial<Record<(typeof TOKEN_GRANT_ROW_COLUMNS)[number], unknown>>;
