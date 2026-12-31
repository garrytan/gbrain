/**
 * An answer too long for one message goes out in parts (`cursor: "rows:<n>"`), and each part runs the search again. A reranker can sort the same
 * passages in another way a moment later, so a result would come twice or not at all, and every part would be paid for. What it said for the first
 * part therefore counts for the others too, a failure included. A question that is asked anew asks the reranker anew.
 *
 * It is kept in memory for ten minutes, under a hash of the caller, the model, the question and every passage it was given: only a caller whose own
 * search has just found the same passages gets it, and it holds scores, no text.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { RerankInput, RerankMeta, RerankResult } from '../ai/gateway.ts';

export interface AnswerPart { caller: string; /** The first part has been sent. */ isNext: boolean }
type Said = { until: number; meta?: RerankMeta } & ({ results: RerankResult[] } | { failed: unknown });

const MOST = 512;
const KEPT_MS = 10 * 60_000;
const part = new AsyncLocalStorage<AnswerPart>();
const said = new Map<string, Said>();

/** Runs the search for one part of an answer. */
export const forPart = <T>(which: AnswerPart, run: () => Promise<T>): Promise<T> => part.run(which, run);

export async function rerankOnce(input: RerankInput, rerank: (input: RerankInput) => Promise<RerankResult[]>): Promise<RerankResult[]> {
  const now = part.getStore();
  if (!now) return rerank(input);
  const key = createHash('sha256').update(JSON.stringify([now.caller, input.model ?? null, input.query, input.documents])).digest('hex');
  const known = now.isNext ? said.get(key) : undefined;
  if (known && known.until > Date.now()) {
    if ('failed' in known) throw known.failed;
    if (known.meta) input.onMeta?.(known.meta);
    return known.results;
  }
  let meta: RerankMeta | undefined;
  const keep = (what: { results: RerankResult[] } | { failed: unknown }) => {
    said.delete(key);
    said.set(key, { ...what, ...(meta ? { meta } : {}), until: Date.now() + KEPT_MS });
    if (said.size > MOST) said.delete(said.keys().next().value!);
  };
  try {
    const results = await rerank({ ...input, onMeta: m => { meta = m; input.onMeta?.(m); } });
    keep({ results });
    return results;
  } catch (failed) {
    keep({ failed });
    throw failed;
  }
}
