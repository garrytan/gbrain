/**
 * #13122: the facts a sync or connector run owes for the pages it saved, on a brain without managed persistence (a managed
 * one queues the extraction with each page write). A run offers its pages for extraction at its end, and one that stops
 * earlier leaves them for nobody: the next run finds them unchanged. So each page is recorded as pending in the transaction
 * that stores it, and the end of the next run queues what an earlier one left. Only a run that would have read a page
 * records it: never `--no-extract`, never more than one run's pages, never a page that did not change.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { isFactsBackstopEligible } from './eligibility.ts';

/** A sync or connector run offers at most this many pages for extraction, and none when it changed more. */
export const FACTS_PAGES_PER_RUN = 50;

export interface OwedFacts {
  /** An `importFromContent` `beforeCommit`: records the page as owed, unless its content was already stored. */
  record(tx: BrainEngine, slug: string, unchanged?: boolean): Promise<void>;
  /** The run changed more pages than it may offer: none of them is owed. */
  withdraw(): Promise<void>;
}

export interface FactsOwingRun { sourceId: string; sessionId: (slug: string) => string; noExtract?: boolean; remote?: boolean }

/** Null when the run wants no facts, or when what it needs to record them cannot be read: that never stops a sync. */
export async function openOwedFacts(engine: BrainEngine, run: FactsOwingRun): Promise<OwedFacts | null> {
  return prepareOwedFacts(engine, run).catch(error => { rethrowCapabilityRefusal(error); return null; });
}

async function prepareOwedFacts(engine: BrainEngine, run: FactsOwingRun): Promise<OwedFacts | null> {
  const { isFactsExtractionEnabled } = await import('./extract.ts');
  if (run.noExtract || !await isFactsExtractionEnabled(engine)) return null;
  const [{ resolveDefaultVisibility, tightenToStoredPage }, { computeFactsPolicyHash, markFactsPending }] = await Promise.all([import('./visibility.ts'), import('./durable-coverage.ts')]);
  const { sourceId } = run, defaultVisibility = await resolveDefaultVisibility(engine);
  const owed: string[] = [];
  const mark = async (tx: BrainEngine, slug: string) => {
    const snapshot = await tx.readPageSnapshot(slug, { sourceId });
    if (!snapshot || snapshot.page.deleted_at || isSegmentedPage(snapshot.page) || !isFactsBackstopEligible(slug, snapshot.page).ok) return;
    const { page, revision } = snapshot;
    const visibility = await tightenToStoredPage(tx, sourceId, defaultVisibility, page);
    await markFactsPending(tx, { pageId: Number(page.id), revision, compiledTruth: (await inlineRegions(tx, Number(page.id))).truth, inTransaction: true,
      policyHash: computeFactsPolicyHash({ notabilityFilter: 'high-only', visibility, originKind: 'sync:import' }),
      writePolicy: { origin_kind: 'sync:import', notability_filter: 'high-only', visibility, remote_write: run.remote === true, session_key: run.sessionId(slug) },
      lockedPage: { id: Number(page.id), knowledgeRevision: revision, deletedAt: null } });
    owed.push(slug);
  };
  return {
    record: async (tx, slug, unchanged) => {
      if (unchanged || owed.length >= FACTS_PAGES_PER_RUN) return;
      // The page matters more than its facts: a record that cannot be written never fails the import.
      await tx.transaction(savepoint => mark(savepoint, slug)).catch(rethrowCapabilityRefusal);
    },
    withdraw: async () => {
      const { clearStaleFactsAuthorityOnSkipSql } = await import('../engine-sql/derived-coverage.ts');
      for (const slug of owed.splice(0)) {
        const snapshot = await engine.readPageSnapshot(slug, { sourceId });
        if (snapshot) await clearStaleFactsAuthorityOnSkipSql(engine, { pageId: Number(snapshot.page.id), revision: snapshot.revision, reason: 'over_page_limit' });
      }
    },
  };
}

/** Queues what earlier runs of this source left owed, next to the `offered` pages of the run that ends here. */
export async function settleOwedFacts(engine: BrainEngine, run: FactsOwingRun & { offered: readonly string[] }): Promise<void> {
  const limit = FACTS_PAGES_PER_RUN - run.offered.length;
  if (run.noExtract || limit <= 0) return;
  const [{ isShortLivedCliProcess }, { factsJobWillRun, signalFactsJobQueued }] = await Promise.all([import('./cli-process-mode.ts'), import('./drain-signal.ts')]);
  const shortLived = isShortLivedCliProcess();
  if (shortLived || factsJobWillRun(engine)) {
    const { reconcileDueFactsPages } = await import('./durable-coverage.ts');
    if ((await reconcileDueFactsPages(engine, { owedInSource: run.sourceId, limit })).enqueued && !shortLived) signalFactsJobQueued(engine);
    return;
  }
  // Nothing would run a job here, so this process extracts them itself, as it does the run's own pages (backstop.ts).
  const [{ discoverDueDerivedPagesSql, offerCoversBody }, { runFactsBackstop }, { computeExtractableContentHash }, { connectorFactsSession }] = await Promise.all([
    import('../engine-sql/derived-coverage.ts'), import('./backstop.ts'), import('./durable-coverage.ts'), import('./retire.ts')]);
  const offered = new Set(run.offered);
  const due = await discoverDueDerivedPagesSql(engine, { owedInSource: run.sourceId, limit: limit + offered.size });
  for (const { slug, write_policy: policy } of due.filter(row => !offered.has(row.slug)).slice(0, limit)) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: run.sourceId });
    if (!policy || !snapshot || snapshot.page.deleted_at || isSegmentedPage(snapshot.page)) continue;
    const { page, revision } = snapshot, compiled_truth = (await inlineRegions(engine, Number(page.id))).truth;
    // Text a later --no-extract run stored was never offered.
    if (!offerCoversBody(policy, { revision, extractableHash: computeExtractableContentHash(compiled_truth) })) continue;
    const sessionId = policy.session_key ?? run.sessionId(slug);
    await runFactsBackstop({ slug, type: page.type, compiled_truth, frontmatter: page.frontmatter ?? {} },
      { engine, sourceId: run.sourceId, sessionId, source: 'sync:import', mode: 'queue', durable: true, notabilityFilter: 'high-only',
        visibility: policy.visibility === 'world' ? 'world' : 'private', ...(policy.remote_write ? { remote: true } : {}),
        ...(sessionId === connectorFactsSession(run.sourceId, slug) ? { sourceSlug: slug } : {}) });
  }
}
