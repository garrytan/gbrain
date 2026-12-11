import type { SyncOpts } from '../../commands/sync.ts';
import type { BrainEngine } from '../engine.ts';
import { readCheckoutRebindState, type CheckoutRebindDbState } from '../engine-sql/checkout-rebind.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { serr } from '../console-prefix.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { currentVerifiedLocalWriter, hostIdFor } from './identity.ts';
import { acquireNativeLock } from './native-lock.ts';
import { assertPhysicalRoot } from './physical-root-record.ts';
import { applyLocalCheckoutRebind, inspectLivePhysicalRootForRebind, matchesExpectedCheckoutFile } from './physical-root-recovery.ts';
import type { SyncAuthority } from './sync-authority.ts';
import type { ManagedSyncContext } from './sync-discovery.ts';

const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/;

export interface LocalCheckoutRebindResult {
  rebound: boolean;
  mode?: 'code_auto' | 'explicit';
}

function isTrustedLocalCliCaller(authority: SyncAuthority, opts: SyncOpts): boolean {
  return opts.remote !== true
    && opts.drainHolder?.kind !== 'mcp'
    && authority.writer.remote === false
    && authority.writer.principal.kind === 'local_cli'
    && !authority.remoteJob
    && currentSubmissionAuthority() == null
    && currentVerifiedLocalWriter()?.remote !== true;
}

function effectiveSyncStrategy(context: ManagedSyncContext, opts: SyncOpts): string {
  if (opts.strategy) return opts.strategy;
  const stored = context.source.config?.strategy;
  return typeof stored === 'string' && stored.length > 0 ? stored : 'markdown';
}

function collectRequiredCommits(state: CheckoutRebindDbState): string[] {
  const commits = new Set<string>(state.authoredGitCommits);
  for (const source of state.boundSources) {
    if (source.canonical_git && source.last_commit && COMMIT_SHA_RE.test(source.last_commit)) {
      commits.add(source.last_commit);
    }
  }
  return [...commits].sort();
}

function validateRebindDbState(
  state: CheckoutRebindDbState,
  input: {
    brainId: string;
    hostId: string;
    root: string;
    coordinationPath: string;
    sourceId: string;
    effectiveStrategy: string;
    explicit: boolean;
  },
): { ok: true } | { ok: false; refusal: OperationError; autoDecline?: boolean } {
  if (state.brainId !== input.brainId || !state.worktree || state.worktree.owner_host_id !== input.hostId) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'This host does not own the worktree for checkout identity rebind.',
        'Inspect gbrain sources writer status --json on the owning host before rebinding checkout identity.',
        { detail: 'checkout_rebind_owner_mismatch' },
      ),
    };
  }
  if (state.worktree.state !== 'active') {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        `Worktree state is '${state.worktree.state}'; checkout identity rebind requires an active worktree.`,
        'Finish or recover the active worktree transition shown in gbrain sources writer status --json first.',
        { detail: 'checkout_rebind_worktree_not_active' },
      ),
    };
  }
  if (!state.hostBinding || state.hostBinding.local_path !== input.root || state.hostBinding.coordination_path !== input.coordinationPath) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'The registered host binding for this worktree no longer matches this checkout path.',
        'Inspect gbrain sources writer status --json before rebinding checkout identity.',
        { detail: 'checkout_rebind_binding_mismatch' },
      ),
    };
  }
  if (state.activeRefresh) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'Refusing to rebind checkout identity while a worktree refresh is in progress or requires recovery.',
        'Complete or recover the worktree refresh shown in gbrain sources writer status --json first.',
        { detail: 'checkout_rebind_refresh_active' },
      ),
    };
  }
  if (state.recoveringTopology) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'Refusing to rebind checkout identity while a topology change is recovering on this worktree.',
        'Finish the recovering topology change shown in gbrain sources writer status --json first.',
        { detail: 'checkout_rebind_topology_recovering' },
      ),
    };
  }
  if (state.pendingRequest) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        `Refusing to rebind checkout identity while persistence request ${state.pendingRequest.request_id} (${state.pendingRequest.operation}, ${state.pendingRequest.state}) is unfinished.`,
        'Drain or resolve pending writes shown in gbrain sources writer status --json before rebinding checkout identity.',
        { detail: 'pending_writes_exist' },
      ),
    };
  }
  if (state.pendingEffect) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        `Refusing to rebind checkout identity while ${state.pendingEffect.kind} effect ${state.pendingEffect.id} (${state.pendingEffect.state}) is unfinished or unsettled.`,
        'Resolve pending or failed effects shown in gbrain sources writer status --json before rebinding checkout identity.',
        { detail: 'pending_git_effects_exist' },
      ),
    };
  }
  if (!input.explicit) {
    const allBoundReadOnlyCode = state.boundSources.length > 0 && state.boundSources.every(
      source => !source.canonical_git && (source.id === input.sourceId || source.strategy === 'code' || source.mirror_read_only),
    );
    const eligible = input.effectiveStrategy === 'code'
      && state.hostBinding.git_durability !== 'enabled'
      && allBoundReadOnlyCode
      && !state.hasHistoricalFileOrGitWrite;
    if (!eligible) {
      return {
        ok: false,
        autoDecline: true,
        refusal: opError(
          'recovery_required',
          'Automatic checkout identity rebind applies only to read-only --strategy code indexing sources without git-first or local file writes.',
          'Verify the live checkout holds all expected commits and files, then re-run locally with gbrain sync --rebind-checkout.',
          { detail: 'checkout_rebind_requires_explicit_flag' },
        ),
      };
    }
  }
  return { ok: true };
}

function isCommitAncestorOfHead(root: string, sha: string): boolean {
  const result = hardenedGitSync(root, ['merge-base', '--is-ancestor', sha, 'HEAD'], {
    timeoutMs: 15_000,
    maxBytes: 4096,
    stderr: true,
  });
  return result.ok;
}

/**
 * Safely rebinds local physical checkout ownership markers at an already-registered
 * `local_path` after a container/worktree rebuild changed the directory's inode/device/birth.
 *
 * Trust boundary: strictly local CLI (`remote === false`, `principal.kind === 'local_cli'`,
 * no remote job or MCP caller). Runs automatically only for read-only `--strategy code`
 * indexing sources with zero file/git write history; writable or git-first sources require
 * explicit local `--rebind-checkout` and verify git ancestry plus uncommitted local file
 * hashes before atomically re-stamping under the outside-root native lock.
 */
export async function maybeRebindLocalCheckout(
  engine: BrainEngine,
  input: { context: ManagedSyncContext; authority: SyncAuthority; opts: SyncOpts; brainId: string },
): Promise<LocalCheckoutRebindResult> {
  const explicit = input.opts.rebindCheckout === true;
  const trustedLocalCli = isTrustedLocalCliCaller(input.authority, input.opts);
  if (explicit && !trustedLocalCli) {
    throw trustedCliRequired('Rebinding a local checkout identity (--rebind-checkout) requires the trusted local CLI.');
  }
  if (input.opts.dryRun === true || !trustedLocalCli) return { rebound: false };

  const root = input.context.binding.local_path;
  const worktreeId = input.context.binding.worktree_id;
  const coordinationPath = input.context.binding.coordination_path;
  if (!root || !coordinationPath) {
    if (explicit) {
      throw opError(
        'recovery_required',
        'This host has no registered local checkout binding for checkout identity rebind.',
        'Inspect gbrain sources writer status --json on the owning host before rebinding checkout identity.',
        { detail: 'checkout_rebind_binding_mismatch' },
      );
    }
    return { rebound: false };
  }
  const hostId = hostIdFor(engine);
  const strategy = effectiveSyncStrategy(input.context, input.opts);

  // Fast path: if physical checkout identity already matches, do zero locking or DB work.
  try {
    assertPhysicalRoot(root, { worktreeId, coordinationPath });
    return { rebound: false };
  } catch (error) {
    if (error instanceof OperationError && error.detail === 'ownership_record_not_private') throw error;
    if (!explicit && error instanceof OperationError && error.detail === 'physical_root_device_changed') return { rebound: false };
    if (!explicit && strategy !== 'code') return { rebound: false };
  }

  const lock = await acquireNativeLock(coordinationPath, { timeoutMs: 5_000, signal: input.opts.signal });
  if (!lock) {
    if (explicit) {
      throw opError(
        'recovery_required',
        'Could not acquire the checkout coordination lock to rebind checkout identity.',
        'Wait for the active local writer on this checkout to finish, then re-run with --rebind-checkout.',
        { detail: 'checkout_rebind_lock_busy' },
      );
    }
    return { rebound: false };
  }

  try {
    try {
      assertPhysicalRoot(root, { worktreeId, coordinationPath });
      return { rebound: false };
    } catch (error) {
      if (error instanceof OperationError && error.detail === 'ownership_record_not_private') throw error;
      if (!explicit && error instanceof OperationError && error.detail === 'physical_root_device_changed') return { rebound: false };
    }

    let snapshot;
    try {
      snapshot = inspectLivePhysicalRootForRebind(root, {
        brainId: input.brainId,
        worktreeId,
        hostId,
        coordinationPath,
      });
    } catch (error) {
      if (explicit) throw error;
      if (error instanceof OperationError && (error.detail === 'ownership_record_not_private' || error.detail === 'foreign_ownership_marker')) {
        throw error;
      }
      return { rebound: false };
    }

    const firstState = await engine.transaction(tx => readCheckoutRebindState(tx, worktreeId, hostId));
    const firstCheck = validateRebindDbState(firstState, {
      brainId: input.brainId,
      hostId,
      root,
      coordinationPath,
      sourceId: input.context.sourceId,
      effectiveStrategy: strategy,
      explicit,
    });
    if (!firstCheck.ok) {
      if (explicit) throw firstCheck.refusal;
      return { rebound: false };
    }

    // Verify all gbrain-authored git commits and canonical_git bookmarks remain ancestors of HEAD.
    const requiredCommits = collectRequiredCommits(firstState);
    const verifiedCommits = new Set<string>();
    for (const sha of requiredCommits) {
      if (!isCommitAncestorOfHead(root, sha)) {
        const refusal = opError(
          'recovery_required',
          `Refusing to rebind checkout identity because commit ${sha.slice(0, 12)} is not an ancestor of live HEAD.`,
          'Restore the checkout that includes all previously authored commits, or inspect gbrain sources writer status --json before retrying.',
          { detail: 'checkout_missing_authored_commits' },
        );
        if (explicit) throw refusal;
        return { rebound: false };
      }
      verifiedCommits.add(sha);
    }

    // Verify uncommitted durability_not_enabled file writes still match live revisions on disk.
    const verifiedFiles = new Map<string, string | null>();
    for (const row of firstState.uncommittedDiskWrites) {
      if (!matchesExpectedCheckoutFile(root, row.relative_path, row.expected_hash)) {
        const refusal = opError(
          'recovery_required',
          `Refusing to rebind checkout identity because uncommitted local write '${row.relative_path}' (page ${row.slug}) no longer matches the recorded page revision.`,
          'Restore the missing local edit or reconcile the source before rebinding checkout identity.',
          { detail: 'checkout_missing_uncommitted_writes' },
        );
        if (explicit) throw refusal;
        return { rebound: false };
      }
      verifiedFiles.set(row.relative_path, row.expected_hash);
    }

    // Phase 2 DB verification under FOR UPDATE to reject concurrent write admission while Git ran.
    const secondState = await engine.transaction(tx => readCheckoutRebindState(tx, worktreeId, hostId));
    const secondCheck = validateRebindDbState(secondState, {
      brainId: input.brainId,
      hostId,
      root,
      coordinationPath,
      sourceId: input.context.sourceId,
      effectiveStrategy: strategy,
      explicit,
    });
    if (!secondCheck.ok) {
      if (explicit) throw secondCheck.refusal;
      return { rebound: false };
    }
    const secondCommits = collectRequiredCommits(secondState);
    const commitsStillVerified = secondCommits.every(sha => verifiedCommits.has(sha));
    const filesStillVerified = secondState.uncommittedDiskWrites.every(
      row => verifiedFiles.has(row.relative_path) && verifiedFiles.get(row.relative_path) === row.expected_hash,
    );
    if (!commitsStillVerified || !filesStillVerified) {
      const refusal = opError(
        'recovery_required',
        'Worktree write state changed while verifying checkout identity rebind; nothing was modified.',
        'Wait for concurrent writes to settle, then retry gbrain sync --rebind-checkout.',
        { detail: 'rebind_state_changed' },
      );
      if (explicit) throw refusal;
      return { rebound: false };
    }

    applyLocalCheckoutRebind(snapshot);
    serr(`[sync] rebound local checkout identity for source ${input.context.sourceId} (${explicit ? '--rebind-checkout' : 'read-only code source'}): ${root}`);
    return { rebound: true, mode: explicit ? 'explicit' : 'code_auto' };
  } finally {
    lock.release();
  }
}
