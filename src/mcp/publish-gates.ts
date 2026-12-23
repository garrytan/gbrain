import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { SKILLS_READ_OPERATIONS, skillsReadOnly } from '../core/scope.ts';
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
  OPERATION_MANIFEST.flatMap(op => (op.publishGateKey && op.publishGateKey !== 'mcp.publish_wakeshift' ? [op.publishGateKey] : [])),
);

/**
 * Lets connections granted only `skills_read` list and read published skills. Off unless the owner set it to exactly
 * `true`; `mcp.publish_skills` must be on too. No install, upgrade or restore turns it on.
 */
export const SKILLS_ONLY_ACCESS_KEY = 'mcp.skills_only_access';

const STDIO_DEFAULT_ON: ReadonlySet<PublishGateKey> = new Set<PublishGateKey>(['mcp.publish_advisor']);

export async function readPublishGate(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  key: PublishGateKey | typeof SKILLS_ONLY_ACCESS_KEY,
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
  if (readFailed && (key === EPISODES_PUBLISH_GATE_KEY || key === SKILLS_ONLY_ACCESS_KEY)) return false;
  if (dbVal != null) return dbVal === 'true';
  const mcp = config?.mcp as Record<string, unknown> | undefined;
  const fileVal = mcp?.[key.slice('mcp.'.length)];
  if (typeof fileVal === 'boolean') return fileVal;
  return !readFailed && transport === 'stdio' && (STDIO_DEFAULT_ON as ReadonlySet<string>).has(key);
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
  if (skillsReadOnly(opts.auth?.scopes) && !await readPublishGate(engine, config, SKILLS_ONLY_ACCESS_KEY)) {
    for (const name of SKILLS_READ_OPERATIONS) disabled.add(name);
  }
  return disabled;
}
