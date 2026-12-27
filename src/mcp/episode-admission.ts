import type { BrainEngine } from '../core/engine.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { opAllowedForBoundClient } from '../core/ops/context.ts';
import type { Operation } from '../core/ops/contract.ts';
import { episodeDisabledError, episodeUnavailableError } from '../core/ops/episodes.ts';
import { EPISODES_PUBLISH_GATE_KEY, episodesCallerEligible, readPublishGate } from './publish-gates.ts';
import type { DispatchOpts } from './dispatch.ts';

function hasOnBehalfOfMeta(meta: unknown): boolean {
  return meta != null && (typeof meta !== 'object' || Array.isArray(meta) || Object.prototype.hasOwnProperty.call(meta, 'on_behalf_of'));
}

export async function episodeRefusal(engine: BrainEngine, opts: DispatchOpts, op?: Operation, shared = false) {
  const ctx = { remote: true, transport: opts.transport };
  const published = await readPublishGate(engine, opts.config ?? tryLoadConfig(), EPISODES_PUBLISH_GATE_KEY, opts.transport);
  if (!published) return episodeDisabledError(ctx, { gateOff: true });
  if (!op || shared || opts.enforcedMember || opts.actor?.header != null || opts.actor?.audience != null ||
      opts.onBehalfOf?.header != null || hasOnBehalfOfMeta(opts.onBehalfOf?.requestMeta) || !opts.sourceId || !opAllowedForBoundClient(opts.auth, op) ||
      !episodesCallerEligible(opts.auth, { transport: opts.transport, attest: opts.auth?.attest })) {
    return episodeUnavailableError(ctx);
  }
}
