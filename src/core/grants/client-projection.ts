/**
 * Pure OAuth client grant projection into CoreAuthInfo.
 *
 * Shared by native GBrain OAuth token verification (src/core/oauth-provider.ts)
 * and external OIDC mapped-client verification (src/core/oidc/grant-projection.ts)
 * so both paths project identical live permissions without duplicating grant math
 * or adding raw SQL.
 *
 * IO (SQL / BrainEngine source reads, read-shared expansion, and member binding)
 * stays outside this module.
 */
import type { AttestRight } from '../access/actor-model.ts';
import type { AuthInfo as CoreAuthInfo } from '../operations.ts';
import { hasAnyWorkScope, parseScopeString } from '../scope.ts';
import { NO_SOURCES } from '../source-id.ts';
import { storedMinTrust } from '../trust/tier.ts';
import { grantFromClient, grantFromRow, privatePagesAuth } from './model.ts';

export interface StoredClientGrantSourcesInput {
  effectiveScopes: readonly string[];
  rowSourceId: string | undefined;
  federatedReadRaw: unknown;
  sourceActive: boolean | undefined;
  activeReadSources: readonly string[] | undefined;
  sourcesNone: boolean;
}

export interface ResolvedStoredClientGrantSources {
  effectiveScopes: string[];
  /** Stored active read sources (before any --read-shared expansion). */
  allowedSources: string[] | undefined;
  /** Stored source list passed into read-shared expansion when the switch is enabled. */
  readSharedStoredSources: string[];
  scopesAlive: boolean;
  sourcesNone: boolean;
}

/**
 * Filter a client's stored write/read source grant against live (non-archived)
 * sources BEFORE any `--read-shared` expansion.
 *
 * Preserves exact native OAuth invariants:
 * - Absent `federated_read` falls back to `[rowSourceId]` (pre-v61 safety);
 *   explicit `[]` does NOT fall back.
 * - Inactive write source or non-empty read list filtered to zero clears
 *   `effectiveScopes` so wholly inactive grants expose no operations.
 */
export function resolveStoredClientGrantSources(
  input: StoredClientGrantSourcesInput,
): ResolvedStoredClientGrantSources {
  const effectiveScopes = [...input.effectiveScopes];
  let allowedSources = Array.isArray(input.federatedReadRaw)
    ? (input.federatedReadRaw as string[]).slice()
    : undefined;
  if (allowedSources === undefined && input.rowSourceId !== undefined) {
    allowedSources = [input.rowSourceId];
  }
  if (input.rowSourceId !== undefined && input.sourceActive === false) {
    effectiveScopes.length = 0;
  }
  if (allowedSources?.length && Array.isArray(input.activeReadSources)) {
    const active = new Set(input.activeReadSources);
    allowedSources = allowedSources.filter((id) => active.has(id));
    if (allowedSources.length === 0) effectiveScopes.length = 0;
  }
  return {
    effectiveScopes,
    allowedSources,
    readSharedStoredSources: allowedSources ?? [input.rowSourceId ?? 'default'],
    scopesAlive: effectiveScopes.length > 0,
    sourcesNone: input.sourcesNone,
  };
}

export interface ClientGrantBindingFields {
  member: { id: string; groups: string[] } | null;
  mayActFor: string[] | null;
  readsUnscoped: boolean;
  createdAt: number | null;
  attest: AttestRight | null;
}

export interface ClientReadSharedExpansion {
  allowedSources: string[];
  flags: { readShared: true; readSharedUnresolved?: true };
}

export interface ProjectOAuthClientGrantInput {
  token: string;
  clientId: string;
  clientName: string | undefined;
  currentGrant: Record<string, unknown>;
  issuedScopes: string[];
  rowSourceId: string | undefined;
  sourceActive: boolean | undefined;
  hasBoundSlugPrefixesColumn: boolean;
  boundSlugPrefixesRaw: unknown;
  rowSurfaceRaw: unknown;
  rowSurfaceSetByRaw: unknown;
  allowedOperationsRaw: unknown;
  grantRevisionRaw: unknown;
  grantProfileRaw: unknown;
  grantRepairReasonsRaw: unknown;
  boundToolsRaw: unknown;
  boundSourceIdRaw: unknown;
  boundBrainIdRaw: unknown;
  delegatedSlugPrefixesRaw: unknown;
  delegatedNamespaceRaw: unknown;
  boundMaxConcurrentRaw: unknown;
  budgetUsdPerDayRaw: unknown;
  expiresAt: number;
  resource: URL | undefined;
  bindingFields: ClientGrantBindingFields;
  resolvedSources: ResolvedStoredClientGrantSources;
  readSharedExpansion: ClientReadSharedExpansion | null;
}

/**
 * Pure projection of an OAuth client row + pre-resolved source/member/shared
 * state into CoreAuthInfo. Private pages and private facts are ALWAYS computed
 * strictly from stored active sources, never from `--read-shared` expansion.
 */
export type ProjectedClientAuthInfo = CoreAuthInfo & { resource?: URL };

export function projectOAuthClientGrant(input: ProjectOAuthClientGrantInput): ProjectedClientAuthInfo {
  const { currentGrant, resolvedSources, readSharedExpansion } = input;
  const boundSlugPrefixes = Array.isArray(input.boundSlugPrefixesRaw)
    ? (input.boundSlugPrefixesRaw as string[])
    : undefined;
  const fenceProjectionDegraded = !input.hasBoundSlugPrefixesColumn;
  const rowSurface = typeof input.rowSurfaceRaw === 'string' ? input.rowSurfaceRaw : undefined;
  const rowSurfaceSetBy = typeof input.rowSurfaceSetByRaw === 'string' ? input.rowSurfaceSetByRaw : undefined;
  const sourcesNone = resolvedSources.sourcesNone;
  const clientHolders = Array.isArray(currentGrant.takes_holders)
    ? (currentGrant.takes_holders as unknown[]).filter((h): h is string => typeof h === 'string')
    : undefined;

  return {
    token: input.token,
    clientId: input.clientId,
    principal: { kind: 'oauth_client', id: input.clientId },
    ...input.bindingFields,
    ...readSharedExpansion?.flags,
    clientName: input.clientName,
    scopes: resolvedSources.effectiveScopes,
    issuedScopes: input.issuedScopes,
    ...(hasAnyWorkScope(input.issuedScopes) || hasAnyWorkScope(parseScopeString(String(currentGrant.scope ?? ''))) ? { workOnly: true } : {}),
    sourceActive: input.rowSourceId === undefined ? undefined : input.sourceActive === true,
    allowedOperations: Array.isArray(input.allowedOperationsRaw) ? (input.allowedOperationsRaw as string[]) : null,
    grantRevision: Number(input.grantRevisionRaw ?? 0),
    grantProfile: typeof input.grantProfileRaw === 'string' ? input.grantProfileRaw : null,
    grantRepairReasons: Array.isArray(input.grantRepairReasonsRaw) ? (input.grantRepairReasonsRaw as string[]) : [],
    tokenTtlSeconds: currentGrant.token_ttl == null ? null : Number(currentGrant.token_ttl),
    boundTools: Array.isArray(input.boundToolsRaw) ? (input.boundToolsRaw as string[]) : null,
    boundSourceId: typeof input.boundSourceIdRaw === 'string' ? input.boundSourceIdRaw : null,
    boundBrainId: typeof input.boundBrainIdRaw === 'string' ? input.boundBrainIdRaw : null,
    delegatedSlugPrefixes: Array.isArray(input.delegatedSlugPrefixesRaw) ? (input.delegatedSlugPrefixesRaw as string[]) : null,
    delegatedNamespace: input.delegatedNamespaceRaw === 'job' ? 'job' : 'prefixes',
    boundMaxConcurrent: Number(input.boundMaxConcurrentRaw ?? 1),
    budgetUsdPerDay: input.budgetUsdPerDayRaw == null ? null : String(input.budgetUsdPerDayRaw),
    expiresAt: input.expiresAt,
    resource: input.resource,
    sourceId: sourcesNone ? NO_SOURCES : input.rowSourceId,
    allowedSources: sourcesNone ? [] : readSharedExpansion?.allowedSources ?? resolvedSources.allowedSources,
    ...(sourcesNone ? { hasSourceGrant: true } : {}),
    ...(clientHolders ? { takesHoldersAllowList: clientHolders } : {}),
    boundSlugPrefixes,
    ...(fenceProjectionDegraded ? { fenceProjectionDegraded: true } : {}),
    ...(rowSurface !== undefined ? { surface: rowSurface } : {}),
    ...(rowSurfaceSetBy !== undefined ? { surfaceSetBy: rowSurfaceSetBy } : {}),
    ...(storedMinTrust(currentGrant.min_trust) ? { minTrust: storedMinTrust(currentGrant.min_trust) } : {}),
    ...(sourcesNone || input.rowSourceId === undefined
      ? {}
      : privatePagesAuth(grantFromClient(grantFromRow({
          ...currentGrant,
          source_id: input.rowSourceId,
          federated_read: resolvedSources.allowedSources ?? [],
        })))),
  };
}
