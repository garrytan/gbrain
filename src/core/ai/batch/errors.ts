/**
 * Signals of the batch lane (lane.ts). Thrown from the lane's local fetch and
 * read back by the lane after chat() returns; never seen by a phase.
 */

/** The request was captured for a batch (or is already in one): the call has no answer yet. */
export class BatchQueued extends Error {
  constructor(readonly requestHash: string) {
    super('model_batch_queued: the request was queued for a batch and has no answer yet');
    this.name = 'BatchQueued';
  }
}

/** The call cannot ride the batch lane (provider, endpoint, option or item state); the caller uses the normal route. */
export class BatchLaneUnsupported extends Error {
  constructor(readonly reason: string) {
    super(`model_batch_route_unavailable: ${reason}`);
    this.name = 'BatchLaneUnsupported';
  }
}

/** The first BatchQueued or BatchLaneUnsupported in an error's wrapper chain, if any. */
export function batchSignalOf(err: unknown): BatchQueued | BatchLaneUnsupported | null {
  let layer: unknown = err;
  for (let depth = 0; depth < 6 && layer && typeof layer === 'object'; depth++) {
    if (layer instanceof BatchQueued || layer instanceof BatchLaneUnsupported) return layer;
    layer = (layer as { cause?: unknown }).cause ?? (layer as { lastError?: unknown }).lastError;
  }
  return null;
}
