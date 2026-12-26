/**
 * #13100 / #13599: multi-host classic sync guard and read-only refused-pull
 * diagnostics, extracted from `preflight.ts` to keep incremental sync preflight
 * below the module-size ceiling.
 */
import type { currentCompanyBrainSync } from '../../core/company-brain/profile.ts';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { readRecordedSyncerHost } from '../../core/notifier/store.ts';
import { OperationError } from '../../core/ops/contract.ts';
import { existingHostIdFor } from '../../core/persistence/identity.ts';
import { abortOnCleanupPass } from '../../core/process-cleanup.ts';
import { DEFAULT_SOURCE_ID } from '../../core/sync.ts';
import { gitAsync } from '../../core/sync-git.ts';
import { buildPartialResult } from '../../core/sync-lock.ts';
import { composeAbortSignals } from '../../core/sync-reconcile.ts';
import {
  diagnoseRefusedPullDivergence,
  formatUpstreamNotice,
  type CheckoutUpstream,
} from '../../core/sync-upstream-rewrite.ts';
import { formatUrlClonePullBlock, urlClonePullBlock } from '../../core/url-clone.ts';
import type { SyncResult } from '../sync.ts';

function isGitAncestor(gitContextRoot: string, ancestor: string, head: string): Promise<boolean> {
  return gitAsync(gitContextRoot, ['merge-base', '--is-ancestor', ancestor, head], { silenceStderr: true })
    .then(() => true, () => false);
}

function isShallowGitRepo(gitContextRoot: string): Promise<boolean> {
  return gitAsync(gitContextRoot, ['rev-parse', '--is-shallow-repository'], { silenceStderr: true })
    .then((out) => out.trim() === 'true', () => false);
}

async function tryDeepenForBookmarkCheck(
  gitContextRoot: string,
  lastCommit: string,
  headCommit: string,
  signal: AbortSignal | undefined,
): Promise<'ancestor' | 'timeout' | 'not_ancestor'> {
  const { deepenShallowRepo, isStoppedGitPull } = await import('../../core/git-remote.ts');
  const shutdown = abortOnCleanupPass('sync-git-deepen');
  try {
    await deepenShallowRepo(gitContextRoot, { signal: composeAbortSignals(signal, shutdown.signal) });
    return (await isGitAncestor(gitContextRoot, lastCommit, headCommit)) ? 'ancestor' : 'not_ancestor';
  } catch (e: unknown) {
    if (isStoppedGitPull(e)) return 'timeout';
    const msg = e instanceof Error ? e.message : String(e);
    serr(`Warning: could not deepen shallow checkout to verify bookmark ${lastCommit.slice(0, 8)}: ${msg.slice(0, 200)}`);
    return 'not_ancestor';
  } finally {
    shutdown.release();
  }
}

/**
 * #13100 / #13599: fail-closed classic incremental sync guard when another host last
 * advanced the source's bookmark (for the current source incarnation) and this checkout's
 * HEAD does not contain that commit (either absent because the other host has not pushed,
 * fetched without merging, or because branch history was rewritten/reset). Runs before
 * `syncAccessPolicyAt`, full-sync fallback, and tree-to-tree diffing; uses
 * `existingHostIdFor` so `--dry-run` and refused runs never mint `host.json`.
 */
export async function guardAgainstOtherHostBookmark(
  engine: BrainEngine,
  input: {
    sourceId: string;
    gitContextRoot: string;
    lastCommit: string | null;
    headCommit: string;
    company: ReturnType<typeof currentCompanyBrainSync>;
    dryRun: boolean;
    noPull: boolean;
    pullAttempted: boolean;
    pullFailed: boolean;
    originRemotePresent: boolean;
    signal?: AbortSignal;
  },
): Promise<SyncResult | null> {
  const {
    sourceId, gitContextRoot, lastCommit, headCommit, company, dryRun, noPull,
    pullAttempted, pullFailed, originRemotePresent, signal,
  } = input;
  if (!lastCommit || lastCommit === headCommit || company) return null;
  const recordedSyncer = await readRecordedSyncerHost(engine, sourceId);
  if (!recordedSyncer) return null;
  let localHost: string | null = null;
  try {
    localHost = existingHostIdFor(engine);
  } catch (error) {
    if (!(error instanceof OperationError && error.code === 'engine_host_missing')) throw error;
  }
  if (recordedSyncer === localHost) return null;
  if (await isGitAncestor(gitContextRoot, lastCommit, headCommit)) return null;
  let shallow = await isShallowGitRepo(gitContextRoot);
  if (shallow && !dryRun && !noPull && originRemotePresent) {
    const deepened = await tryDeepenForBookmarkCheck(gitContextRoot, lastCommit, headCommit, signal);
    if (deepened === 'ancestor') return null;
    if (deepened === 'timeout') {
      return buildPartialResult({
        fromCommit: lastCommit,
        toCommit: lastCommit,
        filesImported: 0,
        pagesAffected: [],
        chunksCreated: 0,
        added: 0, modified: 0, deleted: 0, renamed: 0,
        reason: 'pull_timeout',
      });
    }
    shallow = await isShallowGitRepo(gitContextRoot);
  }
  const fullCmd = sourceId === DEFAULT_SOURCE_ID ? 'gbrain sync --full' : `gbrain sync --full --source ${sourceId}`;
  const failedPull = pullAttempted && pullFailed;
  serr(
    failedPull
      ? `[sync] Another host (${recordedSyncer.slice(0, 8)}) synced this source up to ${lastCommit.slice(0, 8)}, ` +
        `which this checkout does not contain, and git pull failed — see the diagnosis below to update this checkout before syncing again. Nothing was changed.`
      : shallow
        ? `[sync] Another host (${recordedSyncer.slice(0, 8)}) synced this source up to ${lastCommit.slice(0, 8)}, ` +
          `which this shallow checkout cannot verify without deepening history. Run 'git fetch --unshallow' and sync again ` +
          `(or if branch history was intentionally rewritten or reset, run '${fullCmd}' once — only on the checkout that already has the new history — to make it win). Nothing was changed.`
        : `[sync] Another host (${recordedSyncer.slice(0, 8)}) synced this source up to ${lastCommit.slice(0, 8)}, ` +
          `which this checkout does not contain (that host has unpulled commits, or branch history was rewritten). ` +
          `Pull that host's commits, then sync again — or if branch history was intentionally rewritten or reset, ` +
          `run '${fullCmd}' once — only on the checkout that already has the new history — to make it win. Nothing was changed.`,
  );
  return buildPartialResult({
    fromCommit: lastCommit,
    toCommit: lastCommit,
    filesImported: 0,
    pagesAffected: [],
    chunksCreated: 0,
    added: 0, modified: 0, deleted: 0, renamed: 0,
    reason: 'behind_other_host',
    ...(pullAttempted && pullFailed ? { pullFailed: true } : {}),
  });
}

/**
 * #13599: when `behind_other_host` refuses a run whose own pull failed, still
 * print the local pull-failure diagnosis (read-only: never reads or writes the
 * source's shared upstream_baseline / upstream_divergence in the DB).
 */
export async function reportRefusedPullFailure(
  engine: BrainEngine,
  input: {
    sourceId: string | undefined;
    gitContextRoot: string;
    pullAttempted: boolean;
    pullFailed: boolean;
    preFetchUpstream: CheckoutUpstream | null;
  },
): Promise<void> {
  const { sourceId, gitContextRoot, pullAttempted, pullFailed, preFetchUpstream } = input;
  if (!pullAttempted || !pullFailed || !sourceId) return;
  const upstream = diagnoseRefusedPullDivergence(sourceId, gitContextRoot, preFetchUpstream);
  if (upstream) serr(formatUpstreamNotice(upstream));
  const block = await urlClonePullBlock(engine, sourceId);
  if (block) serr(formatUrlClonePullBlock(block, { human: (await import('../../core/interaction.ts')).isHumanStderr() }));
}
