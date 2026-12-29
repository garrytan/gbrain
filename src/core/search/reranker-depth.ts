/** How many passages the reranker reads. A small file, so an engine without the hybrid pipeline follows the same rule. */
import type { ResolveSearchModeInput, ResolvedSearchKnobs } from './mode.ts';
import type { RerankerOpts } from './rerank.ts';

const RERANKER_LIMIT_TRACK_CAP = 50;

/**
 * Resolve effective reranker options for a hybrid request (GST-6233 B1):
 * when the caller did not pin an explicit `opts.reranker.topNIn`, expand
 * `topNIn` to track `req.limit` up to 50 so larger limit calls rerank their
 * full return window instead of hard-clipping at balanced's default 25.
 */
export function resolveEffectiveRerankerOpts(
  req: {
    opts: { reranker?: RerankerOpts } | undefined; resolvedMode: ResolvedSearchKnobs; limit: number;
    modeInput?: Pick<ResolveSearchModeInput, 'overrides' | 'perCall'>;
  },
) {
  const { opts, resolvedMode, modeInput } = req;
  const baseRerankerOpts = opts?.reranker ?? {
    enabled: resolvedMode.reranker_enabled,
    topNIn: resolvedMode.reranker_top_n_in,
    topNOut: resolvedMode.reranker_top_n_out,
    model: resolvedMode.reranker_model,
    timeoutMs: resolvedMode.reranker_timeout_ms,
  };
  const baseTopNIn = baseRerankerOpts.topNIn ?? resolvedMode.reranker_top_n_in;
  const hasExplicitTopNIn =
    opts?.reranker?.topNIn !== undefined ||
    modeInput?.overrides?.reranker_top_n_in !== undefined ||
    modeInput?.perCall?.reranker_top_n_in !== undefined;
  const limitTrackedTopNIn = !hasExplicitTopNIn
    ? Math.max(baseTopNIn, Math.min(Math.max(0, req.limit), RERANKER_LIMIT_TRACK_CAP))
    : baseTopNIn;
  const effectiveTopNIn = Math.max(limitTrackedTopNIn, resolvedMode.diverse_pool_depth);
  return effectiveTopNIn !== baseRerankerOpts.topNIn
    ? { ...baseRerankerOpts, topNIn: effectiveTopNIn }
    : baseRerankerOpts;
}
