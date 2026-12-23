/**
 * Incremental (git-diff) sync: `performSyncInner` (refactor wave 1, W4 sync).
 * The phases run in order — preflight, the un-syncable sweep, deletes,
 * renames, imports, finalize — sharing one `SyncRun`; each drain returns a
 * partial result when the run aborts, which ends the sync.
 */
import { cliOptsToProgressOptions, getCliOptions } from '../../core/cli-options.ts';
import { slog } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { recordCompleted } from '../../core/op-checkpoint.ts';
import { createProgress } from '../../core/progress.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { sweepUnsyncableModified, runDeletesPhase } from './deletes.ts';
import { finishWithoutChanges, finalizeIncrementalSync } from './finalize.ts';
import { legacyHoldFields, openLegacyHolds, type LegacyHolds } from './holds.ts';
import { runImportsPhase } from './imports.ts';
import { preflightIncrementalSync } from './preflight.ts';
import { runRenamesPhase } from './renames.ts';
import { readUpstreamDivergence, type UpstreamResultField } from '../../core/sync-upstream-rewrite.ts';
import { createSyncRun, abortUnpersistedPin, registerCheckpointCleanup, type SyncPlan } from './sync-run.ts';
import { scanClassicReasons, withReasonNotices } from './reasons.ts';
import { saveReceipts, trackWorkingTreePaths } from './working-tree-paths.ts';

export async function performSyncInner(engine: BrainEngine, opts: SyncOpts): Promise<SyncResult & UpstreamResultField> {
  // #5988: content refusals are held, not failed; every exit reports the holds.
  const holds = await openLegacyHolds(engine, opts.sourceId);
  const result = await runSyncPhases(engine, opts, holds);
  const upstream = opts.sourceId ? await readUpstreamDivergence(engine, opts.sourceId) : null;
  return { ...result, ...(holds ? await legacyHoldFields(engine, holds) : {}), ...(upstream ? { upstream } : {}) };
}

async function runSyncPhases(engine: BrainEngine, opts: SyncOpts, holds: LegacyHolds | null): Promise<SyncResult> {
  const pre = await preflightIncrementalSync(engine, opts, holds);
  if ('done' in pre) return pre.done;
  const plan = await withPassReasons(engine, pre.plan);
  return withReasonNotices(await runPlannedPhases(engine, plan), plan.reasons, plan.opts.sourceId);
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
  if (unchanged) return unchanged;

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

  if (plan.workingTreePaths) {
    const { filtered, holds, workingTreePaths } = plan;
    const renamed = new Set(filtered.renamed.flatMap(r => [r.from, r.to]));
    const drains = new Set([...filtered.added, ...filtered.modified, ...filtered.deleted, ...renamed, ...(holds?.rescreen ?? [])]);
    await trackWorkingTreePaths(workingTreePaths, workingTreePaths.uncommitted.filter(path => drains.has(plan.modePath(path)) && !workingTreePaths.renamed.has(path)),
      [...workingTreePaths.renamed].filter(path => renamed.has(plan.modePath(path))));
  }

  registerCheckpointCleanup(run);

  // Per-file progress on stderr so agents see each step of a big sync.
  // Phases: sync.deletes, sync.renames, sync.imports.
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));

  const typeWarningsEnabled = await readTypeWarningsEnabled(engine);

  // NOTE: none of the phase calls below may run inside engine.transaction().
  // importFromContent opens its own per-file transaction and PGLite
  // transactions are not reentrant (#132 — see imports.ts).
  let ended: SyncResult | undefined;
  try {
    ended = (await runDeletesPhase(run, plan, progress))
      ?? (await runRenamesPhase(run, plan, progress, noEmbed))
      ?? (await runImportsPhase(run, plan, progress, noEmbed));
  } finally {
    if (plan.workingTreePaths) await saveReceipts(engine, plan.workingTreePaths);
  }
  return ended
    ?? (await finalizeIncrementalSync(run, plan, { noEmbed, typeWarningsEnabled, start }));
}

async function readTypeWarningsEnabled(engine: BrainEngine): Promise<boolean> {
  let typeWarningsEnabled = true;
  try {
    const v = await engine.getConfig('schema.type_warnings');
    typeWarningsEnabled = !(v === 'false' || v === '0' || v === 'off');
  } catch { /* config unavailable → default on */ }
  return typeWarningsEnabled;
}
