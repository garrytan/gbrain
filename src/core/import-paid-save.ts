import type { BrainEngine } from './engine.ts';
import { opError } from './ops/contract.ts';
import { isLostConnection, settledTransaction } from './settled-transaction.ts';

/**
 * How a page save runs once its embeddings or image text were paid for: they exist only in memory, so a lost connection
 * repeats the save and never the provider call. When the database stays away, the error says so, and nothing pays again by itself.
 */
export function settledPaidSave(engine: BrainEngine, slug: string) {
  return <T>(write: (tx: BrainEngine) => Promise<T>): Promise<T> =>
    settledTransaction(engine, write, { unknown: (_, error) => error as Error }).catch(error => { throw paidSaveLost(slug, error); });
}

export function paidSaveLost(slug: string, error: unknown): unknown {
  if (!isLostConnection(error)) return error;
  return opError('write_outcome_unknown', `The database stayed unreachable after the provider was paid for ${slug}'s embeddings or image text, so whether the page was saved is unknown.`,
    'Importing the file again reads the saved page first and pays the provider again only if that page is missing. If the user agrees to that small cost, run the same import again.',
    { reason: 'paid_call_unanswered', retryable: false });
}
