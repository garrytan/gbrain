import { randomUUID } from 'node:crypto';
import type { SyncOpts } from '../../commands/sync.ts';
import type { BrainEngine } from '../engine.ts';
import { readCheckoutRebindState, type CheckoutRebindDbState } from '../engine-sql/checkout-rebind.ts';
import { recordAdoption } from '../engine-sql/checkout-copy.ts';
import { hardenedGitAsync, hardenedGitStream, operatorConfigHasHooksPathAsync } from '../hardened-git.ts';
import { serr } from '../console-prefix.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { gitDurabilityPolicy } from './git-durability-policy.ts';
import { currentVerifiedLocalWriter, hostIdFor } from './identity.ts';
import { acquireNativeLock } from './native-lock.ts';
import { assertPhysicalRoot, REPAIRED_BY_WRITE } from './physical-root-record.ts';
import { applyLocalCheckoutRebind, hasLegacyDurabilityHookSafe, inspectLivePhysicalRootForRebind, matchesExpectedCheckoutFile, resolveContainedCheckoutDir } from './physical-root-recovery.ts';
import type { SyncAuthority } from './sync-authority.ts';
import type { ManagedSyncContext } from './sync-discovery.ts';

const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/;
const VERIFY_BUDGET_MS = 30_000;

export interface LocalCheckoutRebindResult {
  rebound: boolean;
  mode?: 'code_auto' | 'explicit';
}

/**
 * Affirmative local-CLI provenance check: rejects remote callers, remote jobs,
 * verified remote writers, MCP callers, and non-CLI background drain holders
 * (such as `cycle`, `serve`, or `job`).
 */
function isTrustedLocalCliCaller(authority: SyncAuthority, opts: SyncOpts): boolean {
  const holderKind = opts.drainHolder?.kind;
  return opts.remote !== true
    && (holderKind === undefined || holderKind === 'cli')
    && authority.writer.remote === false
    && authority.writer.principal.kind === 'local_cli'
    && !authority.remoteJob
    && currentSubmissionAuthority() == null
    && currentVerifiedLocalWriter()?.remote !== true;
}

function persistedSourceStrategy(context: ManagedSyncContext): string {
  const stored = context.source.config?.strategy;
  return typeof stored === 'string' && stored.length > 0 ? stored : 'markdown';
}

/**
 * Collects every commit SHA that must remain an ancestor of live HEAD:
 * all gbrain-authored commits (git-first requests + committed git effects) and
 * every active bound source's recorded `last_commit` bookmark (proving repository
 * continuity so neither automatic nor explicit rebind can adopt an unrelated repo
 * or roll back past already-synced history).
 */
function collectRequiredCommitsByRepo(
  state: CheckoutRebindDbState,
  root: string,
): { ok: true; byRepo: Map<string, string[]> } | { ok: false; reason: 'invalid_bookmark' | 'invalid_subdir' } {
  const sets = new Map<string, Set<string>>();
  const add = (dir: string, sha: string) => {
    let bucket = sets.get(dir);
    if (!bucket) { bucket = new Set<string>(); sets.set(dir, bucket); }
    bucket.add(sha);
  };
  for (const sha of state.authoredGitCommits) add(root, sha);
  for (const source of state.boundSources) {
    if (source.last_commit !== null) {
      if (!COMMIT_SHA_RE.test(source.last_commit)) return { ok: false, reason: 'invalid_bookmark' };
      const repoDir = resolveContainedCheckoutDir(root, source.relative_path);
      if (!repoDir) return { ok: false, reason: 'invalid_subdir' };
      add(repoDir, source.last_commit);
    }
  }
  const byRepo = new Map<string, string[]>();
  for (const [dir, set] of sets) byRepo.set(dir, [...set].sort());
  return { ok: true, byRepo };
}

function validateRebindDbState(
  state: CheckoutRebindDbState,
  input: {
    brainId: string;
    hostId: string;
    root: string;
    coordinationPath: string;
    durableGit: boolean;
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
  if (state.hasUnverifiableLocalWrites) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'Refusing to rebind checkout identity because this worktree has local-only writes (multi-page, withdrawal-mirror, skill bundle, or settled failed Git effects) whose disk parity cannot be automatically verified.',
        `Inspect the checkout contents, then confirm the folder with gbrain sources set-path ${state.boundSources[0]?.id ?? '<source>'}.`,
        { detail: 'checkout_unverifiable_local_writes' },
      ),
    };
  }
  const requiredCheck = collectRequiredCommitsByRepo(state, input.root);
  if (!requiredCheck.ok) {
    return {
      ok: false,
      refusal: opError(
        'recovery_required',
        'Refusing to rebind checkout identity because a bound source has a malformed Git bookmark.',
        'Inspect gbrain sources writer status --json and repair the source bookmark before rebinding checkout identity.',
        { detail: 'checkout_invalid_bookmark' },
      ),
    };
  }
  if (!input.explicit) {
    const allBoundReadOnlyCode = state.boundSources.length > 0 && state.boundSources.every(
      source => !source.canonical_git && (source.strategy === 'code' || source.mirror_read_only),
    );
    const hasSyncedBookmark = state.boundSources.some(
      source => source.last_commit !== null && COMMIT_SHA_RE.test(source.last_commit),
    );
    const eligible = !input.durableGit
      && allBoundReadOnlyCode
      && hasSyncedBookmark
      && !state.hasHistoricalFileOrGitWrite;
    if (!eligible) {
      return {
        ok: false,
        autoDecline: true,
        refusal: opError(
          'recovery_required',
          'Automatic checkout identity rebind applies only to read-only persisted code indexing sources without git-first or local file writes.',
          'Verify the live checkout holds all expected commits and files, then re-run locally with gbrain sync --rebind-checkout.',
          { detail: 'checkout_rebind_requires_explicit_flag' },
        ),
      };
    }
  }
  return { ok: true };
}

async function readPinnedHead(root: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
  const result = await hardenedGitAsync(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    timeoutMs: Math.min(timeoutMs, 10_000),
    maxBytes: 4096,
    stderr: true,
    signal,
  });
  if (!result.ok) return null;
  const sha = result.stdout.toString('utf8').trim();
  return COMMIT_SHA_RE.test(sha) ? sha : null;
}

type CommitAncestryVerdict =
  | { ok: true }
  | { ok: false; kind: 'missing'; commit?: string }
  | { ok: false; kind: 'timeout' };

async function verifyAllCommitsAncestorsOf(
  root: string,
  commits: readonly string[],
  targetHead: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommitAncestryVerdict> {
  if (commits.length === 0) return { ok: true };
  if (signal?.aborted || timeoutMs <= 0) return { ok: false, kind: 'timeout' };
  const chunks: Buffer[] = [];
  let bytesSeen = 0;
  try {
    const stdin = [`^${targetHead}`, ...commits].join('\n') + '\n';
    const result = await hardenedGitStream(root, ['rev-list', '-1', '--stdin'], {
      stdin,
      timeoutMs,
      maxBytes: 4096,
      signal,
      onChunk: (chunk) => {
        if (bytesSeen < 256) {
          chunks.push(Buffer.from(chunk.subarray(0, 256 - bytesSeen)));
          bytesSeen += chunk.length;
        }
      },
    });
    if (!result.ok) {
      if (result.reason === 'timeout' || result.reason === 'stalled' || result.reason === 'signal') {
        return { ok: false, kind: 'timeout' };
      }
      return { ok: false, kind: 'missing' };
    }
    if (result.bytes === 0) return { ok: true };
    const first = Buffer.concat(chunks).toString('utf8').trim().split(/\s+/)[0];
    return { ok: false, kind: 'missing', commit: COMMIT_SHA_RE.test(first ?? '') ? first : undefined };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return { ok: false, kind: 'timeout' };
    return { ok: false, kind: 'missing' };
  }
}

async function probeLegacyDurabilityBounded(root: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || timeoutMs <= 0) return true;
  const [commonDir, operatorHooksPath] = await Promise.all([
    hardenedGitAsync(root, ['rev-parse', '--git-common-dir'], {
      timeoutMs: Math.min(timeoutMs, 5_000),
      maxBytes: 4096,
      stderr: true,
      signal,
    }),
    operatorConfigHasHooksPathAsync(timeoutMs, signal),
  ]);
  if (!commonDir.ok) {
    const stderr = (commonDir.reason === 'exit' ? commonDir.stderr : '') ?? '';
    if (commonDir.reason === 'exit' && /not a git repository/i.test(stderr)) return false;
    return true;
  }
  if (operatorHooksPath) return true;
  const dir = commonDir.stdout.toString('utf8').trim();
  if (!dir) return true;
  return hasLegacyDurabilityHookSafe(root, dir);
}

/**
 * Safely rebinds local physical checkout ownership markers at an already-registered
 * `local_path` after a container/worktree rebuild changed the directory's inode/device/birth.
 *
 * Trust boundary: strictly local CLI (`remote === false`, `principal.kind === 'local_cli'`,
 * no remote job, MCP, cycle, or serve drain holder). Runs automatically only for persisted
 * read-only `strategy: 'code'` sources with effective git durability disabled and zero
 * file/git write history; writable or git-first sources require explicit local
 * `--rebind-checkout`. Verifies pinned HEAD ancestry of all authored commits and source
 * bookmarks plus bounded SHA-256 hashes of uncommitted local writes, then holds the
 * `FOR UPDATE` worktree lock through final HEAD/file re-verification and atomic re-stamp.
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
  const storedStrategy = persistedSourceStrategy(input.context);

  // Fast path: if physical checkout identity already matches, do zero locking or DB work.
  try {
    assertPhysicalRoot(root, { worktreeId, coordinationPath });
    return { rebound: false };
  } catch (error) {
    if (error instanceof OperationError && error.detail === 'ownership_record_not_private') throw error;
    if (!explicit && error instanceof OperationError && REPAIRED_BY_WRITE.includes(error.detail ?? '')) return { rebound: false };
    if (!explicit && storedStrategy !== 'code') return { rebound: false };
  }

  let lock: Awaited<ReturnType<typeof acquireNativeLock>>;
  try {
    lock = await acquireNativeLock(coordinationPath, { timeoutMs: 5_000, signal: input.opts.signal });
  } catch (error) {
    if (explicit) throw error;
    return { rebound: false };
  }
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
      if (!explicit && error instanceof OperationError && REPAIRED_BY_WRITE.includes(error.detail ?? '')) return { rebound: false };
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

    const deadlineAt = Date.now() + VERIFY_BUDGET_MS;
    const remainingMs = () => deadlineAt - Date.now();
    const firstState = await engine.transaction(tx => readCheckoutRebindState(tx, worktreeId, hostId));
    let durableGit = true;
    if (!explicit) {
      try {
        durableGit = firstState.hostBinding
          ? (await gitDurabilityPolicy(firstState.hostBinding, root, candidate => probeLegacyDurabilityBounded(candidate, remainingMs(), input.opts.signal))).durable
          : true;
      } catch (error) {
        serr(`[sync] skipping automatic checkout rebind: could not read git durability policy (${error instanceof Error ? error.message : String(error)})`);
        durableGit = true;
      }
    }
    const firstCheck = validateRebindDbState(firstState, {
      brainId: input.brainId,
      hostId,
      root,
      coordinationPath,
      durableGit,
      explicit,
    });
    if (!firstCheck.ok) {
      if (explicit) throw firstCheck.refusal;
      return { rebound: false };
    }

    const firstCommits = collectRequiredCommitsByRepo(firstState, root);
    if (!firstCommits.ok) {
      if (explicit) {
        throw opError(
          'recovery_required',
          'Refusing to rebind checkout identity because a bound source subdirectory or bookmark could not be verified.',
          'Ensure every bound source subdirectory exists inside the registered checkout before retrying.',
          { detail: 'checkout_missing_authored_commits' },
        );
      }
      return { rebound: false };
    }
    const pinnedHeads = new Map<string, string>();
    const verifiedCommitsByRepo = new Map<string, Set<string>>();
    for (const [repoDir, requiredCommits] of firstCommits.byRepo) {
      if (requiredCommits.length === 0) continue;
      const head = await readPinnedHead(repoDir, remainingMs(), input.opts.signal);
      if (!head) {
        const refusal = opError(
          'recovery_required',
          'Refusing to rebind checkout identity because live HEAD could not be verified.',
          'Ensure the registered checkout is a healthy Git repository with all previously synced and authored commits before retrying.',
          { detail: 'checkout_missing_authored_commits' },
        );
        if (explicit) throw refusal;
        return { rebound: false };
      }
      const ancestry = await verifyAllCommitsAncestorsOf(repoDir, requiredCommits, head, remainingMs(), input.opts.signal);
      if (!ancestry.ok) {
        if (ancestry.kind === 'timeout') {
          const refusal = opError(
            'recovery_required',
            'Checkout identity rebind verification timed out or was cancelled before all commits were checked.',
            'Retry gbrain sync --rebind-checkout once the host is less busy.',
            { detail: 'checkout_rebind_verify_timeout' },
          );
          if (explicit) throw refusal;
          return { rebound: false };
        }
        const subject = ancestry.commit ? `commit ${ancestry.commit.slice(0, 12)}` : 'a previously synced or authored commit';
        const refusal = opError(
          'recovery_required',
          `Refusing to rebind checkout identity because ${subject} is not an ancestor of live HEAD (${head.slice(0, 12)}).`,
          'Restore the checkout that includes all previously synced and authored commits, or inspect gbrain sources writer status --json before retrying.',
          { detail: 'checkout_missing_authored_commits' },
        );
        if (explicit) throw refusal;
        return { rebound: false };
      }
      pinnedHeads.set(repoDir, head);
      verifiedCommitsByRepo.set(repoDir, new Set(requiredCommits));
    }

    const verifiedFiles = new Map<string, string | null>();
    for (const row of firstState.uncommittedDiskWrites) {
      if (input.opts.signal?.aborted || remainingMs() <= 0) {
        const refusal = opError(
          'recovery_required',
          'Checkout identity rebind verification timed out or was cancelled before all local writes were checked.',
          'Retry gbrain sync --rebind-checkout once the host is less busy.',
          { detail: 'checkout_rebind_verify_timeout' },
        );
        if (explicit) throw refusal;
        return { rebound: false };
      }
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

    // Hold FOR UPDATE on persistence_worktrees through final DB re-check, pinned HEAD / file
    // re-verification, and atomic marker publication so concurrent FOR SHARE write admissions
    // cannot enqueue against the old binding in the window before re-stamping finishes.
    const committed = await engine.transaction(async (tx) => {
      const secondState = await readCheckoutRebindState(tx, worktreeId, hostId);
      const secondDurableGit = explicit
        ? true
        : (secondState.hostBinding?.git_durability === 'enabled'
            || secondState.hostBinding?.git_durability !== firstState.hostBinding?.git_durability
            || durableGit);
      const secondCheck = validateRebindDbState(secondState, {
        brainId: input.brainId,
        hostId,
        root,
        coordinationPath,
        durableGit: secondDurableGit,
        explicit,
      });
      if (!secondCheck.ok) {
        if (explicit) throw secondCheck.refusal;
        return false;
      }
      const secondCommitsCheck = collectRequiredCommitsByRepo(secondState, root);
      if (!secondCommitsCheck.ok) return false;
      let commitsStillVerified = true;
      for (const [repoDir, shas] of secondCommitsCheck.byRepo) {
        const verifiedSet = verifiedCommitsByRepo.get(repoDir);
        if (!verifiedSet || !shas.every(sha => verifiedSet.has(sha))) { commitsStillVerified = false; break; }
      }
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
        return false;
      }
      for (const [relPath, expectedHash] of verifiedFiles) {
        if (input.opts.signal?.aborted || remainingMs() <= 0) {
          const refusal = opError(
            'recovery_required',
            'Checkout identity rebind verification timed out or was cancelled before publication.',
            'Retry gbrain sync --rebind-checkout once the host is less busy.',
            { detail: 'checkout_rebind_verify_timeout' },
          );
          if (explicit) throw refusal;
          return false;
        }
        if (!matchesExpectedCheckoutFile(root, relPath, expectedHash)) {
          const refusal = opError(
            'recovery_required',
            `Uncommitted local write '${relPath}' changed during checkout identity rebind; nothing was modified.`,
            'Ensure no concurrent edit is modifying the checkout, then retry.',
            { detail: 'rebind_state_changed' },
          );
          if (explicit) throw refusal;
          return false;
        }
      }
      for (const [repoDir, expectedHead] of pinnedHeads) {
        const left = remainingMs();
        if (input.opts.signal?.aborted || left <= 0) {
          const refusal = opError(
            'recovery_required',
            'Checkout identity rebind verification timed out or was cancelled before publication.',
            'Retry gbrain sync --rebind-checkout once the host is less busy.',
            { detail: 'checkout_rebind_verify_timeout' },
          );
          if (explicit) throw refusal;
          return false;
        }
        const currentHead = await readPinnedHead(repoDir, left, input.opts.signal);
        if (currentHead !== expectedHead) {
          const refusal = opError(
            'recovery_required',
            'Checkout HEAD changed while verifying checkout identity rebind; nothing was modified.',
            'Ensure no concurrent Git operation is modifying the checkout, then retry.',
            { detail: 'rebind_state_changed' },
          );
          if (explicit) throw refusal;
          return false;
        }
      }
      // #7671: the person confirmed this folder, so any other copy of the checkout is refused from now on, as after `sources set-path`.
      const adoption = `${secondState.worktree!.owner_epoch}:${randomUUID()}`;
      if (explicit) await recordAdoption(tx, worktreeId, adoption);
      applyLocalCheckoutRebind(explicit ? { ...snapshot, target: { ...snapshot.target, adoption } } : snapshot);
      return true;
    });
    if (!committed) return { rebound: false };

    serr(`[sync] rebound local checkout identity for source ${input.context.sourceId} (${explicit ? '--rebind-checkout' : 'read-only code source'}): ${root}`);
    return { rebound: true, mode: explicit ? 'explicit' : 'code_auto' };
  } finally {
    await lock.release();
  }
}
