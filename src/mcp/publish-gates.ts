import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { AuthInfo, OperationMeta } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { ALL_SOURCES, NO_SOURCES, isValidSourceId } from '../core/source-id.ts';
import { operationScopesAllowed } from '../core/scope.ts';
import { wakeshiftPublished } from '../core/wakeshift/config.ts';

export type PublishGateKey = NonNullable<OperationMeta['publishGateKey']>;

export const EPISODE_QUERY_OP_NAME = 'episode_query' as const;
export const EPISODES_PUBLISH_GATE_KEY: PublishGateKey = 'mcp.publish_episodes';

const PRINCIPAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const PUBLISH_GATE_KEYS: ReadonlySet<PublishGateKey> = new Set(
  OPERATION_MANIFEST.flatMap(op => (op.publishGateKey && op.publishGateKey !== 'mcp.publish_wakeshift' ? [op.publishGateKey] : [])),
);

const STDIO_DEFAULT_ON: ReadonlySet<PublishGateKey> = new Set<PublishGateKey>(['mcp.publish_advisor']);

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

export async function readPublishGate(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  key: PublishGateKey,
  transport?: string,
): Promise<boolean> {
  if (key === 'mcp.publish_wakeshift') return wakeshiftPublished();
  let dbVal: string | null = null;
  let readFailed = false;
  try {
    dbVal = await engine.getConfig(key);
  } catch {
    readFailed = true;
  }
  if (readFailed && key === EPISODES_PUBLISH_GATE_KEY) return false;
  if (dbVal != null) return dbVal === 'true';
  const mcp = config?.mcp as Record<string, unknown> | undefined;
  const fileVal = mcp?.[key.slice('mcp.'.length)];
  if (typeof fileVal === 'boolean') return fileVal;
  return !readFailed && transport === 'stdio' && STDIO_DEFAULT_ON.has(key);
}

export async function disabledOpsForPublishGates(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  opts: { transport?: string; auth?: AuthInfo; attest?: AuthInfo['attest'] | null; checkCaller?: boolean } = {},
): Promise<ReadonlySet<string>> {
  const gated = OPERATION_MANIFEST.filter(op => op.publishGateKey);
  if (gated.length === 0) return new Set();
  const keys = [...new Set(gated.map(op => op.publishGateKey as PublishGateKey))];
  const resolved = new Map<PublishGateKey, boolean>();
  await Promise.all(keys.map(async (key) => {
    resolved.set(key, await readPublishGate(engine, config, key, opts.transport));
  }));
  const disabled = new Set<string>();
  const enforceEpisodeCaller = opts.transport === 'stdio' || opts.auth !== undefined || opts.checkCaller === true;
  for (const op of gated) {
    if (!resolved.get(op.publishGateKey as PublishGateKey)) {
      disabled.add(op.name);
      continue;
    }
    if (op.name === EPISODE_QUERY_OP_NAME && enforceEpisodeCaller && !episodesCallerEligible(opts.auth, opts)) {
      disabled.add(op.name);
    }
  }
  return disabled;
}
