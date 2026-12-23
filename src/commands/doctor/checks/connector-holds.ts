import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { countPrivateFactsStillStated, countWithheldPages } from '../../../core/connectors/private-facts.ts';
import { readAllSourceHolds } from '../../../core/connectors/item-holds-store.ts';

/**
 * Fix wave 4 (#5752, #5740): connector items held after repeated item-scoped
 * failures, per source. A held item does not block freshness, so this is the
 * doctor surface that keeps it from being skipped silently. Counts and keys
 * only; `gbrain sources status <id>` lists sender, subject or title.
 * `details.private_facts_waiting` counts facts from a source that is private now which another page still states, because
 * that page's file has an edit of its own; `details.withheld_pages` counts those pages, which only the owner reads until
 * then. Every sync of the source tries again (connectors/private-facts.ts).
 */
export async function connectorHeldItemsCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const holds = await readAllSourceHolds(engine, sourceIds ? { sourceIds } : {});
    const sources = holds.map(entry => ({ source_id: entry.sourceId, kind: entry.kind, held: entry.held.length,
      retry: `gbrain sources retry-held ${entry.sourceId}`, status: `gbrain sources status ${entry.sourceId}` }));
    const held = sources.reduce((sum, source) => sum + source.held, 0);
    const waiting = await countPrivateFactsStillStated(engine, sourceIds);
    const facts = waiting.reduce((sum, source) => sum + source.waiting, 0);
    const withheld = await countWithheldPages(engine, sourceIds);
    const pages = withheld.reduce((sum, source) => sum + source.pages, 0);
    const waits = [...new Set([...waiting, ...withheld].map(source => source.source_id))];
    const factsNote = waits.length ? `${facts} fact(s) from a source that is private now still stand on other pages: ${waits.map(id => `${id} ${waiting.find(s => s.source_id === id)?.waiting ?? 0}`).join(', ')}. `
      + (pages ? `Only the owner can read ${pages} page(s) until that is settled. ` : '')
      + `${waits.map(id => `gbrain sync --source ${id}`).join('; ')} names the pages and tries again; a page whose file has an edit is done once that edit is in the brain, or undone in the file, and the source has synced again.` : '';
    const details = { held, sources, ...(facts ? { private_facts_waiting: facts } : {}), ...(pages ? { withheld_pages: pages } : {}), docs: 'docs/guides/repair.md#connector-held-items' };
    if (!held && factsNote) return { name: 'connector_held_items', status: 'warn', details, message: `No connector items are held. ${factsNote}` };
    if (!held) return { name: 'connector_held_items', status: 'ok', message: 'No connector items are held.', details };
    return { name: 'connector_held_items', status: 'warn', details,
      message: `${held} connector item(s) held after repeated failures: ${sources.map(s => `${s.source_id} ${s.held}`).join(', ')}. `
        + `Inspect with ${sources.map(s => s.status).join('; ')}; after fixing the cause re-attempt with ${sources.map(s => s.retry).join('; ')}.${factsNote ? ` ${factsNote}` : ''}` };
  } catch (error) {
    return { name: 'connector_held_items', status: 'warn',
      message: `Connector holds could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { held: 0, health: 'unknown' } };
  }
}
