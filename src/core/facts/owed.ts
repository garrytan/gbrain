/**
 * #13122: the facts a sync or connector run owes for the pages it saved, on a brain without managed persistence (a managed
 * one queues the extraction with each page write). A run offers its pages for extraction at its end, and one that stops
 * earlier leaves them for nobody: the next run finds them unchanged. So each page is recorded in the transaction that
 * stores it, the run's end drops what it offered, and the next run of the source offers the rest. The record is no offer:
 * no worker sees a page before the run's end, when an update has settled the page's old facts and the page count is known.
 * Another run that finds the record withdraws those old facts first, so what it reads from the new text is never among them.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { clearOwedFactsSql, listOwedFactsSql, recordOwedFactsSql, settleOwedRetirementSql, type OwedRetirement } from '../engine-sql/facts-owed.ts';
import type { FactsBackstopResult } from './backstop.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';

/** A sync or connector run offers at most this many pages for extraction, and none when it changed more. */
export const FACTS_PAGES_PER_RUN = 50;

export interface OwedFacts {
  /** An `importFromContent` `beforeCommit`: records the page as owed, unless its content was already stored. An update names the old facts it withdraws. */
  record(tx: BrainEngine, slug: string, unchanged?: boolean, retire?: OwedRetirement): Promise<void>;
  /** The update has settled the page's old facts, so a later run must not withdraw the ones it kept. */
  retired(slug: string): Promise<void>;
  /** The run offered these pages. */
  settled(slugs: readonly string[]): Promise<void>;
  /** The run changed more pages than it may offer: none of them is owed. */
  withdraw(): Promise<void>;
}

export interface FactsOwingRun { sourceId: string; noExtract?: boolean; remote?: boolean }

/** Null when the run wants no facts, or when that cannot be read: the record never stops a sync. */
export async function openOwedFacts(engine: BrainEngine, run: FactsOwingRun): Promise<OwedFacts | null> {
  const { isFactsExtractionEnabled } = await import('./extract.ts');
  if (run.noExtract || !await isFactsExtractionEnabled(engine).catch(error => { rethrowCapabilityRefusal(error); return false; })) return null;
  const { computeExtractableContentHash } = await import('./durable-coverage.ts');
  const id = randomUUID(), changed = new Set<string>();
  let withdrawn = false;
  const record = async (tx: BrainEngine, slug: string, retire?: OwedRetirement) => {
    changed.add(slug);
    if (withdrawn) return;
    if (changed.size > FACTS_PAGES_PER_RUN) {
      // Until a page finds nothing left: a page stored in parallel, or an import that rolled back, can leave a record behind.
      withdrawn = await clearOwedFactsSql(tx, id) === 0;
      return;
    }
    const snapshot = await tx.readPageSnapshot(slug, { sourceId: run.sourceId });
    if (!snapshot || snapshot.page.deleted_at || isSegmentedPage(snapshot.page)) return;
    const pageId = Number(snapshot.page.id);
    await recordOwedFactsSql(tx, { sourceId: run.sourceId, pageId, slug, run: id, remote: run.remote === true, retire,
      text: computeExtractableContentHash((await inlineRegions(tx, pageId)).truth) });
  };
  return {
    // The page matters more than its facts: a record that cannot be written never fails the import.
    record: async (tx, slug, unchanged, retire) => { if (!unchanged) await tx.transaction(savepoint => record(savepoint, slug, retire)).catch(rethrowCapabilityRefusal); },
    retired: slug => settleOwedRetirementSql(engine, id, slug),
    settled: async slugs => { if (slugs.length) await clearOwedFactsSql(engine, id, { slugs }); },
    withdraw: async () => { await clearOwedFactsSql(engine, id); },
  };
}

/** Whether a page's offer was taken or decided. A full or closing queue and a switch turned off meanwhile leave the page owed. */
export const offerTaken = ({ skipped }: FactsBackstopResult): boolean => skipped !== 'queue_overflow' && skipped !== 'extraction_disabled';

/** Offers what earlier runs of this source left owed, next to the pages `offered` by the run that ends here. */
export async function settleOwedFacts(engine: BrainEngine, run: FactsOwingRun & { offered: readonly string[]; session: (slug: string) => { sessionId: string; sourceSlug?: string } }): Promise<void> {
  const limit = FACTS_PAGES_PER_RUN - run.offered.length;
  if (run.noExtract || limit <= 0) return;
  const { isFactsExtractionEnabled } = await import('./extract.ts');
  if (!await isFactsExtractionEnabled(engine)) return;
  const rows = (await listOwedFactsSql(engine, run.sourceId, FACTS_PAGES_PER_RUN)).filter(row => row.slug === null || !run.offered.includes(row.slug)).slice(0, limit);
  if (!rows.length) return;
  const [{ runFactsBackstop }, { computeExtractableContentHash }, { retireFactsFromPage }, { readFactsFromChange }] = await Promise.all([import('./backstop.ts'), import('./durable-coverage.ts'), import('./retire.ts'), import('../extraction-watermark.ts')]);
  const failed: unknown[] = [];
  for (const { page_id, run: owner, text, remote, slug, retire } of rows) {
    try {
      const page = slug === null ? null : await engine.getPage(slug, { sourceId: run.sourceId });
      const compiled_truth = page && !isSegmentedPage(page) ? (await inlineRegions(engine, Number(page_id))).truth : null;
      // Text a later --no-extract run stored was never offered.
      if (page && compiled_truth !== null && computeExtractableContentHash(compiled_truth) === text) {
        if (retire) {
          await retireFactsFromPage(engine, { sourceId: run.sourceId, slug: page.slug, managed: false, ...retire });
          await readFactsFromChange(engine, run.sourceId, page.slug, { before: '', after: '' }, { cap: 0, whole: true });
        }
        const result = await runFactsBackstop({ slug: page.slug, type: page.type, compiled_truth, frontmatter: page.frontmatter ?? {} },
          { engine, sourceId: run.sourceId, source: 'sync:import', mode: 'queue', durable: true, notabilityFilter: 'high-only', ...(remote ? { remote: true } : {}), ...run.session(page.slug) });
        if (!offerTaken(result)) continue;
      }
      await clearOwedFactsSql(engine, owner, { pageId: page_id });
    } catch (error) {
      rethrowCapabilityRefusal(error);
      failed.push(error);
    }
  }
  if (failed.length) throw failed[0];
}
