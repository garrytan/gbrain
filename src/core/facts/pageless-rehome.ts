/**
 * #13121: facts saved under a name or slug no page holds follow that name to its page once one exact record names it.
 *
 * `remember` keys a fact about "Kofi Example" as `kofi-example` until the page exists, and before this fix it keyed a
 * fact saved under a renamed page's old slug by that slug. Neither key is ever a page's slug again, so the fence step
 * (unfenced-facts.ts) never wrote those facts into a page or its file. Each maintenance run moves them first: the key is
 * replaced by the page `heldFactTarget` gives (the rename record for an old slug, `remember`'s own resolution for a bare
 * name), and the fence step of the same run writes the fact into that page. Ids, text, provenance and trust stay.
 *
 * What stays where it is, active and found by recall under its key: a key no page or more than one page answers, a fact
 * `readReusedSlugFacts` says may be about another page, a fact the target page may not carry (its origin's readers), and
 * a fact the page's table would refuse (it would hold the page out of reconciliation). A source whose pages this brain
 * never fences (a clone gbrain owns, a read-only mirror, no file here) is skipped.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { listPagelessKeys, readReusedSlugFacts, rekeyPagelessFacts } from '../engine-sql/old-slug-facts.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { coordinatedDatabaseWrite } from '../persistence/database-write.ts';
import { readOnlyCheckout } from '../persistence/mirror-read-only.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { readFacts } from '../persistence/prepared-maintenance.ts';
import { isRuleSlug } from '../rules/record.ts';
import { heldFactTarget } from './held-fact-move.ts';
import { RELINK_OPERATION } from './relink-publish.ts';
import { pageHasFile, planPageFence, type UnfencedFactRow } from './unfenced-facts.ts';

export interface PagelessRehomeOutcome {
  moved: Array<{ from: string; to: string; ids: number[] }>;
  /** Facts whose name has a page now, saved while the name was another page's old slug: which one they are about is unknown. */
  undecided: Array<{ key: string; page: string; ids: number[] }>;
  failed: Array<{ key: string; error: unknown }>;
}

/** The one page `key` names now, or null. */
async function pageFor(engine: BrainEngine, sourceId: string, key: string): Promise<string | null> {
  const found = await heldFactTarget(engine, sourceId, key);
  return found && 'slug' in found ? found.slug : null;
}

export async function rehomePagelessFacts(engine: BrainEngine, sourceId: string): Promise<PagelessRehomeOutcome> {
  const outcome: PagelessRehomeOutcome = { moved: [], undecided: [], failed: [] };
  if (await readOnlyCheckout(engine, sourceId)) return outcome;
  const managed = await managedPersistenceEnabled(engine);
  const ctx = { engine, config: { engine: engine.kind }, remote: false, sourceId } as OperationContext;
  for (const { key, pages, ids } of await listPagelessKeys(engine, sourceId)) {
    try {
      const target = await pageFor(engine, sourceId, key);
      if (!target || !pages.includes(target) || isRuleSlug(key) || isRuleSlug(target)) continue;
      if (!managed && !await pageHasFile(engine, sourceId, target, {})) continue;
      const reused = await readReusedSlugFacts(engine, sourceId, target, ids);
      if (reused.size) outcome.undecided.push({ key, page: target, ids: [...reused] });
      const allowed = await readFacts(engine, sourceId, ids.filter(id => !reused.has(id)), false, 'target', target);
      const rows = allowed.map(f => ({ ...f.value, id: String(f.id), trust_tier: f.trust_tier, flagged: f.flagged, page_exists: true }) as unknown as UnfencedFactRow);
      const plan = rows.length ? await planPageFence(engine, sourceId, target, rows) : null;
      if (!plan || 'warnings' in plan.fence || !plan.fence.assignments.length) continue;
      const movable = plan.fence.assignments.map(a => Number(a.id));
      const move = async (tx: BrainEngine) => {
        if (await pageFor(tx, sourceId, key) !== target) return [];
        const taken = await readReusedSlugFacts(tx, sourceId, target, movable);
        return withTrustKeep(tx, ['facts'], () => rekeyPagelessFacts(tx, sourceId, key, target, movable.filter(id => !taken.has(id))));
      };
      const written = await coordinatedDatabaseWrite(ctx, RELINK_OPERATION, target, [key, target], move);
      const moved = written ? written.value : await maintenanceTransaction(engine, move);
      if (moved.length) outcome.moved.push({ from: key, to: target, ids: moved });
    } catch (error) {
      outcome.failed.push({ key, error });
    }
  }
  return outcome;
}
