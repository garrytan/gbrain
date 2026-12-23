/**
 * The stray-page merge as upkeep ran it: the redirect pass, then the fact reconcile over the pages it touched. Upkeep no
 * longer calls the pass; its tests stay with the code until both go together.
 */
import { emptyPhantomPassResult, runPhantomRedirectPass } from '../../src/core/cycle/phantom-redirect.ts';
import { runExtractFacts as reconcile, type ExtractFactsOpts, type ExtractFactsResult } from '../../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { __runPhantomRequestsForTests } from '../../src/core/persistence/prepared-maintenance.ts';

export interface RedirectAndReconcileResult extends ExtractFactsResult {
  phantomsScanned: number; phantomsRedirected: number; phantomsAmbiguous: number; phantomsSkippedDrift: number;
  phantomsHeldLegacyRows: number; phantomsLockBusy: boolean; phantomsMorePending: boolean;
}

export async function runExtractFacts(engine: BrainEngine, opts: ExtractFactsOpts & { brainDir?: string }): Promise<RedirectAndReconcileResult> {
  const { brainDir, ...rest } = opts;
  const sourceId = opts.sourceId ?? 'default';
  let pass = emptyPhantomPassResult();
  let first: ExtractFactsResult | undefined;
  const warnings: string[] = [];
  if (brainDir) {
    // The reconcile fences unfenced rows first; the pass holds only pages that still own one, or an ontology observation.
    first = await reconcile(engine, { ...rest, slugs: [] });
    const observed = await engine.executeRaw<{ slug: string }>(
      `SELECT DISTINCT source_markdown_slug AS slug FROM facts WHERE source_id = $1 AND dimension IS NOT NULL AND expired_at IS NULL
          AND source_markdown_slug NOT LIKE '%/%'`, [sourceId]);
    const hold = [...first.legacyPages, ...observed.map(row => row.slug)];
    const was = __runPhantomRequestsForTests(true);
    try {
      pass = await runPhantomRedirectPass(engine, brainDir, sourceId, opts.dryRun ?? false, opts.signal, new Set(hold));
    } catch (error) {
      warnings.push(`phantom_redirect_pass_failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
    } finally { __runPhantomRequestsForTests(was); }
  }
  for (const held of pass.held) warnings.push(`phantom_redirect_held: ${held}`);
  for (const f of pass.failures) warnings.push(`phantom_redirect_failed: ${f.key} (${f.code}); retry: ${(f.fix.argv ?? []).join(' ')}`);
  if (pass.stopped) warnings.push(`phantom_redirect_stopped: ${pass.stopped.message.slice(0, 300)}`);
  const slugs = opts.slugs ? [...new Set([...opts.slugs, ...pass.touched_canonicals])] : undefined;
  const result = await reconcile(engine, { ...rest, ...(slugs ? { slugs } : {}) });
  return {
    ...result, warnings: [...warnings, ...result.warnings],
    unfencedRowsFenced: Math.max(result.unfencedRowsFenced, first?.unfencedRowsFenced ?? 0),
    phantomsScanned: pass.scanned, phantomsRedirected: pass.redirected, phantomsAmbiguous: pass.ambiguous,
    phantomsSkippedDrift: pass.skipped_drift, phantomsHeldLegacyRows: pass.held_legacy_rows,
    phantomsLockBusy: pass.lock_busy, phantomsMorePending: pass.more_pending,
  };
}
