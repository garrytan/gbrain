/**
 * Rerank riders: texts scored in the rerank request a search already makes,
 * beside its page rows and never ranked among them. The facts arm sends its
 * nearest saved facts this way (facts-arm.ts), so ordering them costs no
 * second call. The page rows get exactly the scores they would get alone:
 * a cross-encoder scores each document by itself.
 */
import type { RerankInput, RerankResult } from '../ai/gateway.ts';
import { capRerankDoc } from './rerank.ts';

export interface RerankRiders {
  /** The texts to score, best guess first; empty for none. Never rejects. */
  documents(): Promise<string[]>;
  /** One score per text of `documents()`, by index, when the reranker answered. */
  onScores(scores: ReadonlyMap<number, number>): void;
}

/**
 * Providers that get no riders: a local server caps its batch (TEI refuses more than 32 documents) and takes seconds
 * on CPU, and Typesafe scores documents by packed questions, billed one by one.
 */
const NO_RIDER_PROVIDERS = new Set(['llama-server-reranker', 'typesafe']);

export function rerankerTakesRiders(model: string): boolean {
  return !NO_RIDER_PROVIDERS.has(model.split(':', 1)[0]!.toLowerCase());
}

type RerankFn = (input: RerankInput) => Promise<RerankResult[]>;

/** `base` with the riders' texts appended to its documents; it returns the page rows' results only. */
export function withRiders(base: RerankFn, riders: RerankRiders): RerankFn {
  return async input => {
    const texts = await riders.documents();
    if (!texts.length) return base(input);
    const pages = input.documents.length;
    const scored = await base({ ...input, documents: [...input.documents, ...texts.map(capRerankDoc)] });
    if (!Array.isArray(scored)) return scored;
    const scores = new Map(scored.filter(r => r.index >= pages && Number.isFinite(r.relevanceScore)).map(r => [r.index - pages, r.relevanceScore] as const));
    if (scores.size) riders.onScores(scores);
    return scored.filter(r => r.index < pages);
  };
}
