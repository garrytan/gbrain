/**
 * Typed OIDC mapped-client grant projection (GST-6451, PR 1).
 *
 * Maps a cryptographically verified external OIDC identity onto an existing
 * GBrain OAuth client grant via typed BrainEngine reads ONLY (+0 raw SQL),
 * enforcing strict template eligibility (read/write scopes only; no member,
 * impersonation, attestation, or DCR bindings), explicit non-undefined AuthInfo
 * security fields, and a single absolute expiry deadline.
 */
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { epochSeconds } from '../access/token-binding.ts';
import type { BrainEngine } from '../engine.ts';
import { requireOauthClientColumns, type OauthClientRow } from '../engine-sql/oauth-clients.ts';
import type { ReadSharedSourceRow } from '../engine-sql/read-shared-sources.ts';
import {
  projectOAuthClientGrant,
  resolveStoredClientGrantSources,
  type ClientReadSharedExpansion,
  type ProjectedClientAuthInfo,
} from '../grants/client-projection.ts';
import { readSharedFromColumns } from '../grants/model.ts';
import { sharedSetFromRows, type SharedRow } from '../grants/read-shared.ts';
import type { AuthInfo as CoreAuthInfo } from '../operations.ts';
import { isCapabilityMissing } from '../engine-capability-errors.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { parseScopeString } from '../scope.ts';
import { OIDC_TOKEN_REJECTED_MESSAGE, OidcProviderUnavailableError } from './errors.ts';

/** Dedicated pinned scope allowlist for OIDC-mapped template clients (Pick A1: read/write only). */
export const OIDC_ALLOWED_SCOPES: ReadonlySet<string> = new Set(['read', 'write']);

/** Every security-critical column required on oauth_clients for live OIDC grant projection. */
export const REQUIRED_OIDC_CLIENT_COLUMNS: readonly string[] = [
  'client_id',
  'deleted_at',
  'scope',
  'source_id',
  'federated_read',
  'source_grant',
  'bound_slug_prefixes',
  'allowed_operations',
  'grant_profile',
  'grant_revision',
  'read_shared_revision',
  'surface',
  'surface_set_by',
  'token_ttl',
  'takes_holders',
  'min_trust',
  'private_pages',
  'private_facts',
  'member_id',
  'may_act_for',
  'attest_actor',
  'reads_unscoped',
  'registered_via',
  'client_id_issued_at',
];

export interface ExternalOidcIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly subjectKey: string;
  readonly actorTag: string;
  readonly matchedGroup: string;
}

export type OidcProjectedAuth = ProjectedClientAuthInfo & {
  readonly externalIdentity: ExternalOidcIdentity;
};

export interface VerifiedOidcGrantInput {
  readonly issuer: string;
  readonly subject: string;
  readonly subjectKey: string;
  readonly actorTag: string;
  readonly matchedGroup: string;
  readonly clientId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type OidcGrantEngine = Pick<BrainEngine, 'readOauthClient' | 'listAllSources' | 'readSharedSourceRows'> &
  Partial<Pick<BrainEngine, 'readOauthClientForUpdate'>>;

export type OidcClientEligibilityResult =
  | { readonly eligible: true; readonly scopes: string[] }
  | { readonly eligible: false; readonly reason: string };

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isUndefinedColumnSqlError(err: unknown): boolean {
  return isMissingSchemaObject(err, 'column', REQUIRED_OIDC_CLIENT_COLUMNS);
}

function validateOauthClientRowShapes(row: OauthClientRow, expectedClientId?: string): string | null {
  try {
    requireOauthClientColumns(row, REQUIRED_OIDC_CLIENT_COLUMNS);
  } catch {
    return 'schema_columns_missing';
  }
  if (typeof row.client_id !== 'string' || row.client_id.length === 0) return 'invalid_client_id';
  if (expectedClientId !== undefined && row.client_id !== expectedClientId) return 'client_id_mismatch';
  if (row.scope !== null && typeof row.scope !== 'string') return 'invalid_scope_type';
  if (row.source_id !== null && typeof row.source_id !== 'string') return 'invalid_source_id_type';
  if (row.federated_read !== null && !isStringArray(row.federated_read)) return 'invalid_federated_read_type';
  if (row.source_grant !== null && row.source_grant !== 'none') return 'invalid_source_grant_value';
  if (row.bound_slug_prefixes !== null && !isStringArray(row.bound_slug_prefixes)) return 'invalid_bound_slug_prefixes_type';
  if (row.allowed_operations !== null && !isStringArray(row.allowed_operations)) return 'invalid_allowed_operations_type';
  if (row.grant_profile !== null && typeof row.grant_profile !== 'string') return 'invalid_grant_profile_type';
  if (typeof row.grant_revision !== 'number' || !Number.isSafeInteger(row.grant_revision)) return 'invalid_grant_revision_type';
  if (row.read_shared_revision !== null && (typeof row.read_shared_revision !== 'number' || !Number.isSafeInteger(row.read_shared_revision))) {
    return 'invalid_read_shared_revision_type';
  }
  if (row.surface !== null && typeof row.surface !== 'string') return 'invalid_surface_type';
  if (row.surface_set_by !== null && typeof row.surface_set_by !== 'string') return 'invalid_surface_set_by_type';
  if (row.token_ttl !== null && (typeof row.token_ttl !== 'number' || !Number.isFinite(row.token_ttl) || row.token_ttl <= 0)) {
    return 'invalid_token_ttl';
  }
  if (row.takes_holders !== null && !isStringArray(row.takes_holders)) return 'invalid_takes_holders_type';
  if (row.min_trust !== null && typeof row.min_trust !== 'string') return 'invalid_min_trust_type';
  if (row.private_pages !== 'none' && row.private_pages !== 'granted_sources') return 'invalid_private_pages_value';
  if (row.private_facts !== 'none' && row.private_facts !== 'granted_sources') return 'invalid_private_facts_value';
  if (row.registered_via !== null && typeof row.registered_via !== 'string') return 'invalid_registered_via_type';
  if (row.client_id_issued_at !== null && epochSeconds(row.client_id_issued_at) === null) return 'invalid_client_id_issued_at';
  return null;
}

/**
 * Shared template eligibility check enforced identically at startup and on every
 * live request. Allows ONLY non-empty subsets of {read, write} on live,
 * operator-registered, unbound, non-impersonating, non-attesting templates.
 */
export function evaluateOidcClientTemplateEligibility(
  row: OauthClientRow | null | undefined,
  expectedClientId?: string,
): OidcClientEligibilityResult {
  if (!row) return { eligible: false, reason: 'client_missing' };
  const shapeErr = validateOauthClientRowShapes(row, expectedClientId);
  if (shapeErr) return { eligible: false, reason: shapeErr };
  if (row.deleted_at != null) return { eligible: false, reason: 'client_revoked' };
  if (row.scope == null) return { eligible: false, reason: 'scope_missing' };
  if (row.member_id != null) return { eligible: false, reason: 'member_bound_forbidden' };
  if (row.may_act_for != null) return { eligible: false, reason: 'may_act_for_forbidden' };
  if (row.attest_actor != null) return { eligible: false, reason: 'attest_actor_forbidden' };
  if (row.registered_via === 'dcr') return { eligible: false, reason: 'dcr_client_forbidden' };
  if (row.grant_profile != null && !Array.isArray(row.allowed_operations)) {
    return { eligible: false, reason: 'grant_projection_incomplete' };
  }

  const rawTokens = row.scope.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return { eligible: false, reason: 'scope_empty' };
  for (const tok of rawTokens) {
    if (!OIDC_ALLOWED_SCOPES.has(tok)) {
      return { eligible: false, reason: 'scope_disallowed:' + tok };
    }
  }
  const scopes = parseScopeString(row.scope);
  if (scopes.length === 0 || scopes.some((s) => !OIDC_ALLOWED_SCOPES.has(s))) {
    return { eligible: false, reason: 'scope_disallowed' };
  }
  return { eligible: true, scopes };
}

/** Non-fatal operator startup warnings for an otherwise-eligible OIDC template client. */
export function inspectOidcClientStartupWarnings(
  row: OauthClientRow,
  opts: { servesSeveral: boolean },
): string[] {
  const warnings: string[] = [];
  if (opts.servesSeveral && row.reads_unscoped == null) {
    warnings.push(
      'OIDC mapped client "' + row.client_id + '" is not marked --reads-unscoped on a multi-member brain; '
        + 'reads will fail requester_scope_required until you run: gbrain auth rescope-client '
        + row.client_id + ' --reads-unscoped --yes',
    );
  }
  if (row.private_pages !== 'none' || row.private_facts !== 'none') {
    warnings.push(
      'OIDC mapped client "' + row.client_id + '" grants private_pages=' + row.private_pages
        + ', private_facts=' + row.private_facts
        + '; every caller in the mapped IdP group will share visibility of private items in its granted sources.',
    );
  }
  return warnings;
}

/**
 * Read one oauth_clients row through typed BrainEngine members across all three
 * engines (Postgres, PGLite, and RustEngine) with zero raw SQL.
 */
export async function readOauthClientTyped(
  engine: OidcGrantEngine,
  clientId: string,
): Promise<OauthClientRow | null> {
  try {
    return await engine.readOauthClient(clientId);
  } catch (err) {
    if (isCapabilityMissing(err) && typeof engine.readOauthClientForUpdate === 'function') {
      return await engine.readOauthClientForUpdate(clientId);
    }
    throw err;
  }
}

function toSharedRows(rows: readonly ReadSharedSourceRow[]): SharedRow[] {
  return rows.map((r) => ({
    id: String(r.id),
    config: r.config,
    guest: r.guest === true,
    owners: Array.isArray(r.owners) ? (r.owners as unknown[]).map(String) : [],
    owner_member: typeof r.owner_member === 'string' && r.owner_member ? r.owner_member : null,
  }));
}

async function resolveOidcReadSharedExpansion(
  engine: OidcGrantEngine,
  row: OauthClientRow,
  stored: readonly string[],
  scopesAlive: boolean,
): Promise<ClientReadSharedExpansion | null> {
  if (row.source_grant === 'none' || !scopesAlive || !readSharedFromColumns(row.read_shared_revision, row.grant_revision)) {
    return null;
  }
  try {
    const rawRows = await engine.readSharedSourceRows();
    const shared = sharedSetFromRows(toSharedRows(rawRows), null);
    return {
      allowedSources: [...new Set([...stored, ...shared])],
      flags: { readShared: true },
    };
  } catch {
    return {
      allowedSources: [...stored],
      flags: { readShared: true, readSharedUnresolved: true },
    };
  }
}

export interface VerifyMappedClientOptions {
  engine: OidcGrantEngine;
  serverTokenTtlSeconds: number;
  mcpResourceUrl: URL;
  token: string;
  identity: VerifiedOidcGrantInput;
  clockSkewSeconds: number;
  now?: () => number;
}

/**
 * Project a verified external OIDC identity onto its mapped GBrain OAuth client
 * grant. Never falls back to another group on an ineligible or revoked client.
 */
export async function verifyMappedClient(opts: VerifyMappedClientOptions): Promise<OidcProjectedAuth> {
  if (!Number.isFinite(opts.serverTokenTtlSeconds) || opts.serverTokenTtlSeconds <= 0) {
    throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
  }
  if (!Number.isFinite(opts.clockSkewSeconds) || opts.clockSkewSeconds < 0) {
    throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
  }
  if (!Number.isFinite(opts.identity.issuedAt) || !Number.isFinite(opts.identity.expiresAt) || opts.identity.issuedAt > opts.identity.expiresAt) {
    throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
  }

  let row: OauthClientRow | null;
  try {
    row = await readOauthClientTyped(opts.engine, opts.identity.clientId);
  } catch (err) {
    if (isUndefinedColumnSqlError(err)) {
      throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
    }
    throw new OidcProviderUnavailableError();
  }

  const eligibility = evaluateOidcClientTemplateEligibility(row, opts.identity.clientId);
  if (!eligibility.eligible || !row) {
    throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
  }

  // Single clock sample and single absolute expiry deadline (skew applied once).
  const nowSec = (opts.now ? opts.now() : Date.now()) / 1000;
  const effectiveTtl = row.token_ttl != null ? Number(row.token_ttl) : opts.serverTokenTtlSeconds;
  const trueExp = Math.min(opts.identity.expiresAt, opts.identity.issuedAt + effectiveTtl);
  if (!(nowSec < trueExp + opts.clockSkewSeconds)) {
    throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
  }
  const expiresAt = trueExp > nowSec ? Math.floor(trueExp) : Math.ceil(nowSec) + 1;

  let activeSourceIds: string[];
  try {
    const activeSources = await opts.engine.listAllSources();
    activeSourceIds = activeSources.map((s) => s.id);
  } catch (err) {
    if (isUndefinedColumnSqlError(err)) {
      throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
    }
    throw new OidcProviderUnavailableError();
  }

  const activeSet = new Set(activeSourceIds);
  const rowSourceId = row.source_id ?? undefined;
  const sourceActive = rowSourceId === undefined ? undefined : activeSet.has(rowSourceId);
  const resolvedSources = resolveStoredClientGrantSources({
    effectiveScopes: eligibility.scopes,
    rowSourceId,
    federatedReadRaw: row.federated_read,
    sourceActive,
    activeReadSources: activeSourceIds,
    sourcesNone: row.source_grant === 'none',
  });
  const readSharedExpansion = await resolveOidcReadSharedExpansion(
    opts.engine,
    row,
    resolvedSources.readSharedStoredSources,
    resolvedSources.scopesAlive,
  );

  const currentGrant = row as unknown as Record<string, unknown>;
  const projected = projectOAuthClientGrant({
    token: opts.token,
    clientId: row.client_id,
    clientName: row.client_name || undefined,
    currentGrant,
    issuedScopes: [...eligibility.scopes],
    rowSourceId,
    sourceActive,
    hasBoundSlugPrefixesColumn: 'bound_slug_prefixes' in row,
    boundSlugPrefixesRaw: row.bound_slug_prefixes,
    rowSurfaceRaw: row.surface,
    rowSurfaceSetByRaw: row.surface_set_by,
    allowedOperationsRaw: row.allowed_operations,
    grantRevisionRaw: row.grant_revision,
    grantProfileRaw: row.grant_profile,
    grantRepairReasonsRaw: row.grant_repair_reasons,
    boundToolsRaw: row.bound_tools,
    boundSourceIdRaw: row.bound_source_id,
    boundBrainIdRaw: row.bound_brain_id,
    delegatedSlugPrefixesRaw: row.delegated_slug_prefixes,
    delegatedNamespaceRaw: row.delegated_namespace,
    boundMaxConcurrentRaw: row.bound_max_concurrent,
    budgetUsdPerDayRaw: row.budget_usd_per_day,
    expiresAt,
    resource: opts.mcpResourceUrl,
    bindingFields: {
      member: null,
      mayActFor: null,
      attest: null,
      readsUnscoped: row.reads_unscoped != null,
      createdAt: epochSeconds(row.client_id_issued_at),
    },
    resolvedSources,
    readSharedExpansion,
  });

  return {
    ...projected,
    externalIdentity: {
      issuer: opts.identity.issuer,
      subject: opts.identity.subject,
      subjectKey: opts.identity.subjectKey,
      actorTag: opts.identity.actorTag,
      matchedGroup: opts.identity.matchedGroup,
    },
  };
}
