/**
 * Incremental (git-diff) sync: `performSyncInner` (refactor wave 1, W4 sync).
 * The phases run in order — preflight, the un-syncable sweep, deletes,
 * renames, imports, finalize — sharing one `SyncRun`; each drain returns a
 * partial result when the run aborts, which ends the sync.
 */
import { readSwitch } from '../../core/config-switches.ts';
import { cliOptsToProgressOptions, getCliOptions } from '../../core/cli-options.ts';
import { serr, slog } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { recordCompleted } from '../../core/op-checkpoint.ts';
import { createProgress } from '../../core/progress.ts';
import { FACTS_PAGES_PER_RUN, openOwedFacts, settleOwedFacts } from '../../core/facts/owed.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { sweepUnsyncableModified, runDeletesPhase } from './deletes.ts';
import { finishWithoutChanges, finalizeIncrementalSync } from './finalize.ts';
import { legacyHoldFields, openLegacyHolds, type LegacyHolds } from './holds.ts';
import { runImportsPhase } from './imports.ts';
import { preflightIncrementalSync } from './preflight.ts';
import { runRenamesPhase } from './renames.ts';
import { skippedForSlug } from './slug-collisions.ts';
import type { SyncSlugCollision } from '../../core/persistence/sync-discovery.ts';
import { readUpstreamDivergence, type UpstreamResultField } from '../../core/sync-upstream-rewrite.ts';
import { createSyncRun, abortUnpersistedPin, registerCheckpointCleanup, type SyncPlan } from './sync-run.ts';
import { NOTHING_RAN, settleUncommittedImports } from './uncommitted-imports.ts';
import { scanClassicReasons, withReasonNotices } from './reasons.ts';

export async function performSyncInner(engine: BrainEngine, opts: SyncOpts): Promise<SyncResult & UpstreamResultField> {
  // #5988: content refusals are held, not failed; every exit reports the holds.
  const holds = await openLegacyHolds(engine, opts.sourceId);
  const result = await runSyncPhases(engine, opts, holds);
  const upstream = opts.sourceId ? await readUpstreamDivergence(engine, opts.sourceId) : null;
  // #12522: a skipped file is named by every sync until it is imported, also when Git has nothing new.
  const slugCollisions = result.status === 'partial' ? [] : await namedSkips(engine, holds);
  return { ...result, ...(holds ? await legacyHoldFields(engine, holds) : {}), ...(slugCollisions.length ? { slugCollisions } : {}), ...(upstream ? { upstream } : {}) };
}

/** The sync's work is already saved here, so a failed listing is reported and does not fail it. */
async function namedSkips(engine: BrainEngine, holds: LegacyHolds | null): Promise<SyncSlugCollision[]> {
  if (!holds?.pageFiles) return [];
  try {
    return await skippedForSlug(engine, holds.sourceId, await holds.pageFiles());
  } catch (error) {
    serr(`  [sync] could not list files that share a page name (${error instanceof Error ? error.message : String(error)}); check them with gbrain doctor.`);
    return [];
  }
}

const factsOwingRun = (opts: SyncOpts) => ({ sourceId: opts.sourceId ?? 'default', noExtract: opts.noExtract, remote: opts.remote });

/** #13122: a sync that got to its end, also one that found nothing new, offers the pages an earlier one left owed. */
async function settleEarlierRuns(engine: BrainEngine, opts: SyncOpts, result: SyncResult): Promise<SyncResult> {
  if (['synced', 'up_to_date', 'blocked_by_failures'].includes(result.status) && !opts.dryRun && !opts.signal?.aborted) {
    await settleOwedFacts(engine, { ...factsOwingRun(opts), offered: result.pagesAffected, session: slug => ({ sessionId: `sync:${slug}` }) }).catch((err: unknown) => {
      serr(`  Pages an earlier, stopped sync saved were not queued for fact extraction: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  return result;
}

async function runSyncPhases(engine: BrainEngine, opts: SyncOpts, holds: LegacyHolds | null): Promise<SyncResult> {
  const pre = await preflightIncrementalSync(engine, opts, holds);
  // A connector run settles its own.
  if ('done' in pre) return pre.connector ? pre.done : settleEarlierRuns(engine, opts, pre.done);
  const plan = await withPassReasons(engine, pre.plan);
  return withReasonNotices(await settleEarlierRuns(engine, opts, await runPlannedPhases(engine, plan)), plan.reasons, plan.opts.sourceId);
}

/** GBRA-217: the pass's one reason-trailer scan over `last_commit..pin`, when it imports or renames files. */
async function withPassReasons(engine: BrainEngine, plan: SyncPlan): Promise<SyncPlan> {
  const { filtered } = plan;
  const reasons = await scanClassicReasons(engine, { sourceId: plan.opts.sourceId, company: plan.company, anchorPath: plan.anchorPath, gitRoot: plan.gitContextRoot,
    from: plan.lastCommit, to: plan.pin, imports: filtered.added.length + filtered.modified.length + filtered.renamed.length });
  return { ...plan, reasons };
}

async function runPlannedPhases(engine: BrainEngine, plan: SyncPlan): Promise<SyncResult> {
  const { opts, totalChanges, ckpt, pin } = plan;

  const swept = await sweepUnsyncableModified(engine, plan);

  const unchanged = await finishWithoutChanges(engine, plan, swept);
  if (unchanged) {
    await settleUncommittedImports(plan.uncommitted, NOTHING_RAN);
    return unchanged;
  }

  const combinedChanges = totalChanges + (plan.upgradeRechunk?.pagesAffected.length ?? 0);
  const noEmbed = opts.noEmbed || opts.embedDeferred === true || combinedChanges > 100;
  if (combinedChanges > 100) {
    slog(`Large sync (${combinedChanges} files). Importing text, deferring embeddings.`);
  }

  // v0.42.x (#1794): we have real work — persist the PIN now so a crash before
  // the first path-flush still resumes to THIS target (not re-pin to a newer
  // HEAD). recordCompleted is durable (executeRawDirect + retry); a false return
  // means the pool is genuinely dead. Nothing is imported yet, so we abort
  // cleanly (zero loss) rather than draining work we could never anchor — see
  // the !pinPersisted gate just after the partial() closure below.
  const pinPersisted = await recordCompleted(engine, ckpt.target, [pin]);

  const run = createSyncRun(engine, {
    ckptPaths: ckpt.paths, onProgress: opts.onProgress, completedPaths: plan.completedPaths, checkpointEvery: plan.checkpointEvery, swept,
  });
  const start = Date.now();

  if (!pinPersisted) return await abortUnpersistedPin(run, plan);

  registerCheckpointCleanup(run);

  // Whether a larger range changed few enough pages to read them for facts is known only at its end, so it records none.
  const { added, modified, renamed } = plan.filtered;
  if (added.length + modified.length + renamed.length <= FACTS_PAGES_PER_RUN) run.owed = await openOwedFacts(engine, factsOwingRun(opts));

  // Per-file progress on stderr so agents see each step of a big sync.
  // Phases: sync.deletes, sync.renames, sync.imports.
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));

  const typeWarningsEnabled = await readTypeWarningsEnabled(engine);

  // NOTE: none of the phase calls below may run inside engine.transaction().
  // importFromContent opens its own per-file transaction and PGLite
  // transactions are not reentrant (#132 — see imports.ts).
  await plan.uncommitted?.begin();
  try {
    return (await runDeletesPhase(run, plan, progress))
      ?? (await runRenamesPhase(run, plan, progress, noEmbed))
      ?? (await runImportsPhase(run, plan, progress, noEmbed))
      ?? (await finalizeIncrementalSync(run, plan, { noEmbed, typeWarningsEnabled, start }));
  } finally {
    const changed = new Set(run.pagesAffected);
    await settleUncommittedImports(plan.uncommitted, { processed: path => run.completed.has(path), imported: (_path, slug) => changed.has(slug) });
  }
}

async function readTypeWarningsEnabled(engine: BrainEngine): Promise<boolean> {
  let typeWarningsEnabled = true;
  try {
    typeWarningsEnabled = await readSwitch(engine, 'schema.type_warnings', true);
  } catch { /* config unavailable → default on */ }
  return typeWarningsEnabled;
}
