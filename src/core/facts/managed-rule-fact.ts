/**
 * #13562: ends the fact saved with a scoped rule when it is a row of a page and writes are managed. The coordinator strikes
 * exactly that row in the page's file and expires it, whatever other facts say the same. A send rule the owner's enforcement holds
 * (policy/saved-rules.ts) stays held: only `gbrain policy release` lets it go.
 */
import type { BrainEngine, FactRow } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { retireConnectorFacts } from '../persistence/connector-fact-retirement.ts';
import { readForgetTarget } from '../persistence/forget-prepare.ts';

/** Whether the row ended now; null when the fact is no row of a page, so the owner's own transaction ends it. */
export async function endManagedRuleRow(engine: BrainEngine, sourceId: string, row: FactRow): Promise<boolean | null> {
  if (row.expired_at) return false;
  const target = await readForgetTarget(engine, row.id, sourceId, false, false);
  if (!target?.source_markdown_slug || target.row_num === null) return null;
  const done = await retireConnectorFacts(engine, sourceId, target.source_markdown_slug, { factSource: row.source, factIds: [row.id], note: 'rule retired' });
  if (typeof done.facts_retired !== 'number') throw new OperationError('write_pending', `The write that ends fact #${row.id} is accepted and is still pending.`, 'Run the same command again; it finishes once that write commits.');
  return done.facts_retired > 0;
}
