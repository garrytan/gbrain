import type { AuthInfo, OperationMeta } from '../ops/contract.ts';
import { ALL_SOURCES, NO_SOURCES, isValidSourceId } from '../source-id.ts';
import { operationScopesAllowed } from '../scope.ts';

export type PublishGateKey = NonNullable<OperationMeta['publishGateKey']>;

export const EPISODE_QUERY_OP_NAME = 'episode_query' as const;
export const EPISODES_PUBLISH_GATE_KEY: PublishGateKey = 'mcp.publish_episodes';

const PRINCIPAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function verifiedEpisodePrincipal(auth: Pick<AuthInfo, 'principal'> | undefined): string | null {
  const principal = auth?.principal;
  if (!principal) return null;
  if (principal.kind !== 'oauth_client' && principal.kind !== 'legacy_token') return null;
  if (typeof principal.id !== 'string' || !PRINCIPAL_ID_RE.test(principal.id)) return null;
  return `${principal.kind}:${principal.id}`;
}

export function episodeGrantedPrivateSources(auth: AuthInfo | undefined): string[] {
  if (!auth) return [];
  if (auth.grantProjectionDegraded === true || auth.sourceActive === false) return [];
  if (auth.hasSourceGrant === false) return [];
  if (auth.sourceId === NO_SOURCES || auth.sourceId === ALL_SOURCES) return [];
  if (auth.privatePages?.mode !== 'granted_sources' || !Array.isArray(auth.privatePages.sources) || auth.privatePages.sources.length === 0) {
    return [];
  }
  const archived = new Set(auth.archivedSources ?? []);
  const liveGrantSources = Array.isArray(auth.allowedSources)
    ? auth.allowedSources
    : (typeof auth.sourceId === 'string' && isValidSourceId(auth.sourceId) ? [auth.sourceId] : []);
  if (liveGrantSources.length === 0) return [];
  const grantSet = new Set(liveGrantSources.filter(s => isValidSourceId(s) && s !== ALL_SOURCES && s !== NO_SOURCES && !archived.has(s)));
  return auth.privatePages.sources.filter(s => isValidSourceId(s) && grantSet.has(s));
}

export function episodesCallerEligible(
  auth: AuthInfo | undefined,
  opts: { transport?: string; attest?: AuthInfo['attest'] | null; nowSeconds?: number } = {},
): boolean {
  if (!auth) return false;
  if (opts.attest || auth.attest) return false;
  if (!verifiedEpisodePrincipal(auth)) return false;
  if (auth.minTrust) return false;
  if (typeof auth.expiresAt === 'number' && auth.expiresAt <= (opts.nowSeconds ?? Math.floor(Date.now() / 1000))) return false;
  if (!Array.isArray(auth.allowedOperations) || !auth.allowedOperations.includes(EPISODE_QUERY_OP_NAME)) return false;
  if (!operationScopesAllowed(auth.scopes ?? [], { scope: 'read' })) return false;
  return episodeGrantedPrivateSources(auth).length > 0;
}
