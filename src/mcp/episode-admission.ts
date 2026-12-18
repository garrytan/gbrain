import type { BrainEngine } from '../core/engine.ts';
import { loadConfig } from '../core/config.ts';
import { opAllowedForBoundClient } from '../core/ops/context.ts';
import type { Operation } from '../core/ops/contract.ts';
import { episodeDisabledError, episodeUnavailableError } from '../core/ops/episodes.ts';
import { EPISODES_PUBLISH_GATE_KEY, episodesCallerEligible, readPublishGate } from './publish-gates.ts';
import type { DispatchOpts } from './dispatch.ts';

export async function episodeRefusal(engine: BrainEngine, opts: DispatchOpts, op?: Operation, shared = false) {
  const ctx = { remote: true, transport: opts.transport };
  const published = await readPublishGate(engine, opts.config ?? loadConfig(), EPISODES_PUBLISH_GATE_KEY, opts.transport);
  if (!published) return episodeDisabledError(ctx, { gateOff: true });
  if (!op || shared || opts.enforcedMember || opts.actor?.header != null || opts.actor?.audience != null ||
      opts.onBehalfOf?.header != null || opts.onBehalfOf?.requestMeta != null || !opts.sourceId || !opAllowedForBoundClient(opts.auth, op) ||
      !episodesCallerEligible(opts.auth, { transport: opts.transport, attest: opts.auth?.attest })) {
    return episodeUnavailableError(ctx);
  }
}
