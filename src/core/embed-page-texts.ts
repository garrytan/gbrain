import { AITransientError, isProviderCreditRefusal } from './ai/errors.ts';
import type { PartialEmbedProgress } from './ai/embed-batch-plan.ts';
import { isEmbeddingWidthError } from './ai/embedding-answer-faults.ts';
import { isEmbeddingZeroNormError } from './ai/embedding-guard.ts';
import { isAIInvocationPolicyError } from './ai/invocation-guard.ts';
import { BudgetExhausted } from './budget/budget-tracker.ts';
import { isCostCapAbort } from './embed-cost-cap.ts';
import { isSingleInputOverLengthError } from './embed-overlength-classify.ts';
import { statusFromCause } from './embed-overlength-heal.ts';
import { embedBatchKeepingUsable, embedBatchWithBackoff, isEmbedRetriableError, isTransientNetworkEmbedError, type EmbedBatchWithBackoffOpts } from './embed-retry.ts';

export interface PageTextVectors {
  /** One per text, null where it has no vector. */
  embeddings: (Float32Array | null)[];
  /** Texts that failed; 0 when a spend cap stopped the page. */
  failed: number;
  firstError?: unknown;
  /** Set when only the vectors in it were paid for. */
  partial?: PartialEmbedProgress;
}

/**
 * Whether sending each text alone can save its siblings. Not for a rate limit or an outage (the texts are not the
 * problem, and one call per text would only hit the provider harder), a rejected key, an account out of credit (every
 * text gets the same refusal), or a wrong vector width (#12110: every text gets the same width).
 */
function isolatesPerText(e: unknown): boolean {
  if (isEmbeddingZeroNormError(e) || isEmbeddingWidthError(e) || isProviderCreditRefusal(e)) return false;
  if (!isSingleInputOverLengthError(e) && (isEmbedRetriableError(e) || isTransientNetworkEmbedError(e) || e instanceof AITransientError)) return false;
  const status = statusFromCause(e);
  return status !== 401 && status !== 403;
}

/**
 * #3037: embed one page's chunk texts so that one bad chunk costs one chunk, not its siblings. The whole page goes in one
 * batch; after a permanent-looking failure each text without a vector is sent once on its own. Texts the batch already
 * paid for are never sent again (#12110). Throws when no text got a vector.
 */
export async function embedPageTexts(texts: string[], opts: EmbedBatchWithBackoffOpts = {}): Promise<PageTextVectors> {
  let embeddings: (Float32Array | null)[] = new Array(texts.length).fill(null);
  const failedTexts = new Set<number>();
  let cause: unknown;
  let firstError: unknown;
  try {
    const { vectors, refused, partial, failure } = await embedBatchKeepingUsable(texts, opts);
    if (failure === undefined) return { embeddings: vectors, failed: refused?.failures.length ?? 0, firstError: refused, ...(partial ? { partial } : {}) };
    embeddings = vectors;
    refused?.failures.forEach(f => failedTexts.add(f.index));
    firstError = refused;
    cause = failure;
  } catch (e: unknown) {
    cause = e;
  }
  const paid = (): PartialEmbedProgress | undefined => {
    const completed = embeddings.filter(Boolean).length;
    return completed > 0 ? { vectors: embeddings, completed } : undefined;
  };
  const stopped = (e: unknown): PageTextVectors | undefined => {
    if (!(e instanceof BudgetExhausted) && !opts.abortSignal?.aborted && !isAIInvocationPolicyError(e)) return undefined;
    const partial = e instanceof BudgetExhausted || isCostCapAbort(opts.abortSignal) ? paid() : undefined;
    if (!partial) throw e;
    return { embeddings, failed: failedTexts.size, firstError, partial };
  };
  const done = stopped(cause);
  if (done) return done;
  if (texts.length <= 1 || !isolatesPerText(cause)) {
    const partial = paid();
    if (!partial) throw cause;
    return { embeddings, failed: texts.length - partial.completed, firstError: cause, partial };
  }
  for (let i = 0; i < texts.length; i++) {
    if (embeddings[i] || failedTexts.has(i)) continue;
    try {
      const [vector] = await embedBatchWithBackoff([texts[i]!], opts);
      if (vector) { embeddings[i] = vector; continue; }
      firstError ??= cause;
    } catch (e: unknown) {
      const done = stopped(e);
      if (done) return done;
      firstError ??= e;
    }
    failedTexts.add(i);
  }
  const partial = paid();
  if (!partial) throw firstError ?? cause;
  return { embeddings, failed: failedTexts.size, firstError };
}
