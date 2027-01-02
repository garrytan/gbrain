import { onOffWord, switchWord } from '../core/config-switches.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import { OPERATION_MANIFEST } from '../core/operation-manifest.generated.ts';
import { wakeshiftPublished } from '../core/wakeshift/config.ts';
import { xPublished } from '../core/x/key.ts';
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

/** Decided by what is set up on the host, never turned on by a config row. */
const HOST_GATES: ReadonlyMap<PublishGateKey, () => boolean> = new Map([['mcp.publish_wakeshift', wakeshiftPublished], ['mcp.publish_x', xPublished]]);

export const PUBLISH_GATE_KEYS: ReadonlySet<PublishGateKey> = new Set(
  OPERATION_MANIFEST.flatMap(op => (op.publishGateKey && !HOST_GATES.has(op.publishGateKey) ? [op.publishGateKey] : [])),
);

const STDIO_DEFAULT_ON: ReadonlySet<PublishGateKey> = new Set<PublishGateKey>(['mcp.publish_advisor']);

export async function readPublishGate(
  engine: BrainEngine,
  config: GBrainConfig | null | undefined,
  key: PublishGateKey,
  transport?: string,
): Promise<boolean> {
  const host = HOST_GATES.get(key);
  if (host) {
    if (!host() || key !== 'mcp.publish_x') return host();
    // Each search costs the owner money, so a row that can't be read counts as his "off".
    try { return onOffWord(await engine.getConfig('mcp.publish_x')) !== false; } catch { return false; } // silent-read-ok: off is the closed answer
  }
  let dbVal: string | null = null;
  let readFailed = false;
  try {
    dbVal = await engine.getConfig(key);
  } catch {
    readFailed = true;
  }
  if (readFailed && key === EPISODES_PUBLISH_GATE_KEY) return false;
  if (dbVal != null) return switchWord(key, dbVal) === true;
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
