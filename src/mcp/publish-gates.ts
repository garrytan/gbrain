import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { wakeshiftPublished } from '../core/wakeshift/config.ts';
import {
  EPISODE_QUERY_OP_NAME,
  EPISODES_PUBLISH_GATE_KEY,
  episodeGrantedPrivateSources,
  episodesCallerEligible,
  verifiedEpisodePrincipal,
  type PublishGateKey,
} from '../core/episodes/caller-policy.ts';

export {
  EPISODE_QUERY_OP_NAME,
  EPISODES_PUBLISH_GATE_KEY,
  episodeGrantedPrivateSources,
  episodesCallerEligible,
  verifiedEpisodePrincipal,
  type PublishGateKey,
};

export const PUBLISH_GATE_KEYS: ReadonlySet<PublishGateKey> = new Set(
  OPERATION_MANIFEST.flatMap(op => (op.publishGateKey && op.publishGateKey !== 'mcp.publish_wakeshift' && op.publishGateKey !== 'custody.policy' ? [op.publishGateKey] : [])),
);

const STDIO_DEFAULT_ON: ReadonlySet<PublishGateKey> = new Set<PublishGateKey>(['mcp.publish_advisor']);

export async function readPublishGate(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  key: PublishGateKey,
  transport?: string,
): Promise<boolean> {
  if (key === 'mcp.publish_wakeshift') return wakeshiftPublished();
  if (key === 'custody.policy') return false;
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

/** The credential operations have no switch: they are listed for the one caller that could use them. Unknown callers see none. */
async function credentialsListed(engine: BrainEngine, { transport, auth, stdioMember }: { transport?: string; auth?: AuthInfo; stdioMember?: string }): Promise<boolean> {
  try {
    if (auth ? !auth.allowedOperations?.some(name => name.startsWith('credentials_')) : transport !== 'stdio') return false;
    const { mcpCaller } = await import('../core/custody/caller.ts');
    const caller = await mcpCaller(engine, { auth, transport, stdioMember });
    if (!caller.allowed || auth) return caller.allowed;
    const { grantedTo, readPolicy } = await import('../core/custody/policy.ts');
    return grantedTo(readPolicy(), caller.principal, 'metadata').length > 0;
  } catch { return false; } // silent-read-ok: without a readable policy or caller nobody is granted anything, so the two operations aren't shown
}

export async function disabledOpsForPublishGates(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  opts: { transport?: string; auth?: AuthInfo; attest?: AuthInfo['attest'] | null; checkCaller?: boolean; stdioMember?: string } = {},
): Promise<ReadonlySet<string>> {
  const gated = OPERATION_MANIFEST.filter(op => op.publishGateKey);
  if (gated.length === 0) return new Set();
  const keys = [...new Set(gated.map(op => op.publishGateKey as PublishGateKey))];
  const resolved = new Map<PublishGateKey, boolean>();
  await Promise.all(keys.map(async (key) => {
    resolved.set(key, key === 'custody.policy' ? await credentialsListed(engine, opts) : await readPublishGate(engine, config, key, opts.transport));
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
