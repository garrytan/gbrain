/**
 * #13562: ends the fact saved with a scoped rule on a brain with managed writes. The coordinator strikes exactly that row in
 * the page's file and expires it, whatever other facts say the same. A send rule the owner's enforcement holds
 * (policy/saved-rules.ts) stays held: only `gbrain policy release` lets it go.
 */
import type { BrainEngine, FactRow } from '../engine.ts';
import { UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { OperationError } from '../ops/contract.ts';
import { retireConnectorFacts } from '../persistence/connector-fact-retirement.ts';
import { readForgetTarget } from '../persistence/forget-prepare.ts';

export async function endManagedRuleFact(engine: BrainEngine, sourceId: string, row: FactRow): Promise<boolean> {
  const target = row.expired_at ? null : await readForgetTarget(engine, row.id, sourceId, false, false);
  if (!target) return false;
  const page = target.source_markdown_slug ?? (target.row_num === null ? target.entity_slug : null) ?? UNATTRIBUTED_MEMORY_SLUG;
  const done = await retireConnectorFacts(engine, sourceId, page, { factSource: row.source, factIds: [row.id], note: 'rule retired' });
  if (typeof done.facts_retired !== 'number') throw new OperationError('write_pending', `The write that ends fact #${row.id} is accepted and is still pending.`, 'Run the same command again; it finishes once that write commits.');
  return done.facts_retired > 0;
}
