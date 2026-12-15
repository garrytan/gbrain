/**
 * The page embedding ledger read the Rust store answers on the paid path (engine-sql/page-embedding-budget.ts): the hold
 * and ledger read (readPageEmbeddingBudget). The ledger writes (recordPageEmbeddingHold, openPageEmbeddingHold,
 * reservePageEmbedding, settlePageEmbeddingReservation) stay held on this branch (members/content.ts).
 *
 * The ledger's spent and reserved amounts keep Infinity, -Infinity and NaN, as PGLite's DOUBLE PRECISION does: JSON has
 * none of them, so each crosses the addon as its name (`fromExact`).
 *
 * What the member answers and why: rust/docs/store/embeddings.md ("Page embedding ledger").
 */
import type { PageEmbeddingBudgetRow } from '../../engine-sql/page-embedding-budget.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The ledger amount the addon returned: a number, a non-finite one's name, or null. */
const fromExact = (value: unknown): number | null =>
  value === 'Infinity' ? Infinity : value === '-Infinity' ? -Infinity : value === 'NaN' ? NaN : value as number | null;

/** The page's hold marker and ledger row; all null for a missing page. */
export const readPageEmbeddingBudget: StoreMember<[pageId: number], PageEmbeddingBudgetRow> = async (brain, pageId) => {
  const row = await storeCall({ member: 'readPageEmbeddingBudget' }, () => brain.readPageEmbeddingBudget(pageId)) as PageEmbeddingBudgetRow;
  return { ...row, spent_usd: fromExact(row.spent_usd), reserved_usd: fromExact(row.reserved_usd) } as PageEmbeddingBudgetRow;
};
