/**
 * How the fact saved with a scoped rule ends (scoped-correction-capture.ts picks the facts and holds their lease).
 *
 * A claim only that fact makes is withdrawn. One another active fact makes too ends in its own row only, and its id is
 * kept in `facts.scoped_withdrawn_ids`, so the rule stops and the other fact stays. On a brain with managed writes both
 * go through the coordinator (#13562), which strikes the row in the page's file first.
 */
import { withReservedConfigWrite } from '../config-snapshot.ts';
import type { BrainEngine, FactRow } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { retireConnectorFacts } from '../persistence/connector-fact-retirement.ts';
import { readForgetTarget } from '../persistence/forget-prepare.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { planFactWithdrawal, recordFactWithdrawal } from './withdrawal.ts';

export const SCOPED_WITHDRAWN_IDS_CONFIG_KEY = 'facts.scoped_withdrawn_ids';

async function recordScopedWithdrawnId(engine: BrainEngine, sourceId: string, factId: number): Promise<boolean> {
  const raw = await engine.getConfig(SCOPED_WITHDRAWN_IDS_CONFIG_KEY);
  let map: Record<string, number[]> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed as Record<string, number[]>;
      }
    } catch {
      map = {};
    }
  }
  const existing = Array.isArray(map[sourceId]) ? map[sourceId]! : [];
  if (existing.includes(factId)) return false;
  map[sourceId] = [...existing, factId];
  await withReservedConfigWrite(
    () => engine.setConfig(SCOPED_WITHDRAWN_IDS_CONFIG_KEY, JSON.stringify(map)),
    [SCOPED_WITHDRAWN_IDS_CONFIG_KEY],
  );
  return true;
}

const pending = (id: number) => new OperationError('write_pending', `The write that ends fact #${id} is accepted and is still pending.`,
  'Run the same command again; it finishes once that write commits.');

/** Ends `row`, the fact of a scoped rule; `sharedClaim` says another active fact makes the same claim. Whether anything changed. */
export async function endScopedFact(engine: BrainEngine, sourceId: string, row: FactRow, sharedClaim: boolean): Promise<boolean> {
  const managed = await managedPersistenceEnabled(engine);
  if (sharedClaim) {
    const marked = await recordScopedWithdrawnId(engine, sourceId, row.id);
    if (row.expired_at) return marked;
    if (!managed) return (await engine.expireFactsByIds(sourceId, [row.id])).length > 0 || marked;
    // A fact on no page has no file to come back from: the id kept above ends its rule.
    const page = (await readForgetTarget(engine, row.id, sourceId, false, false))?.source_markdown_slug;
    if (!page) return marked;
    const done = await retireConnectorFacts(engine, sourceId, page, { factSource: row.source, factIds: [row.id], note: 'rule retired' });
    if (done.facts_retired !== 1) throw pending(row.id);
    return true;
  }
  if (!managed) return (await recordFactWithdrawal(engine, row.id, sourceId, false)).withdrawn;
  const plan = await planFactWithdrawal(engine, row.id, sourceId, false);
  if (!plan || (plan.existing && plan.expired)) return false;
  const [{ verbOperations }, { ownerCliRulesCtx }] = await Promise.all([import('../verbs.ts'), import('../rules/correct.ts')]);
  const out = await verbOperations.find(o => o.name === 'forget')!.handler(ownerCliRulesCtx(engine, sourceId), { id: String(row.id), source_id: sourceId }) as Record<string, unknown>;
  if (out?.status === 'pending' || out?.state === 'pending') throw pending(row.id);
  return true;
}
