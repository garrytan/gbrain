/**
 * F0 `gbrain sources refresh`: the one sanctioned Git writer for a managed
 * checkout. A worktree-wide, drained, fast-forward-only refresh with a
 * durable checkpoint (`persistence_worktree_refreshes`):
 *
 *   precheck (no DB state) -> draining -> fenced -> merged -> syncing -> completed
 *
 * `draining` refuses new checkout writes for every member source at admission
 * while queued work drains; `fenced` (worktree native lock held) stops claims
 * and runs `git merge --ff-only`; `merged` writes the upstream observation;
 * `syncing` runs the managed `--no-pull` sync per member and admits only those
 * sync writes. A crash converges through `resumeWorktreeRefreshes`, which only
 * adopts a HEAD it can verify. Git and network waits never run inside a
 * database transaction; fetch also runs outside the native locks.
 *
 * A per-worktree refresh lock (`locks/refresh-<worktree>.lock`) is held by the
 * refreshing process for its whole run, so recovery never touches the row of a
 * live refresh: holding that native lock proves the previous process exited.
 * #7679: the row records its holder (`outcome.holder`: host, pid, process start),
 * so status can say who holds it, and a row whose lock is free is orphaned: the
 * next plain refresh finishes it through the `--resume` path before refreshing.
 */
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { SyncResult } from '../../commands/sync.ts';
import { execFileBounded } from '../brain-repo-durability.ts';
import { loadConfig } from '../config.ts';
import { catalogueError, type CatalogueName } from '../error-catalogue.ts';
import { classifyGitCheckout } from '../git-checkout.ts';
import type { Action } from '../agent-output.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { recordUpstreamObservation } from '../sync-upstream.ts';
import { checkpointRetryCommand } from './checkpoint-validation.ts';
import { persistenceHome, hostIdFor, existingHostIdFor } from './identity.ts';
import { clearCheckoutLocks } from './effect-git.ts';
import { retryIndexLockParks } from './effect-retry.ts';
import { acquireNativeLock, tryAcquireNativeLock, type NativeLockHandle } from './native-lock.ts';
import { getWorktreeBinding, managedPersistenceEnabled, WORKTREE_BINDING_SQL, type WorktreeBinding } from './ownership.ts';
import { isPhysicalRootMetadata } from './physical-root-record.ts';
import { startPersistenceConsumer } from './service.ts';
import { lockTopologyPrincipal, lockTopologyRows, topologyPrincipal, withTopologyLocks } from './topology-locks.ts';
import { ACTIVE_REFRESH_STATES_SQL, CHECKOUT_EFFECT_KINDS_SQL, RELEASED_DEFERRED, type WorktreeRefreshState } from './worktree-refresh-schema.ts';
import { gitChildEnv } from '../git-env.ts';
import type { QuarantineEntry } from '../git/commit-push.ts';
import { noteBacklog, notePhase, timedLock, timedPhase, withRefreshRun, type RefreshRun, type RefreshRunReport } from './refresh-run.ts';
import { isTruthy } from '../connectors/config-keys.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { redactUrlsInText } from '../url-redact.ts';
import { classifyPgAccessError } from '../pg-access-classify.ts';
import { classifyOriginUniqueViolation } from './origin-guard.ts';
import { refreshProgress, refreshRetryHint, seconds } from './refresh-retry-hint.ts';
import { ledgerLocation, readLedger } from '../git/commit-ledger.ts';
import { adoptSameContent, blockedFiles, FAST_FORWARD, holdMovedPages, localOnlyAt, withIncomingContent } from '../git/fast-forward.ts';
import { clearUnfinished, hasUnfinishedMove, startMove, type Unfinished } from '../git/unfinished-move.ts';
import { inTurns } from '../replace-file.ts';
import { upstreamBeforeFetch, upstreamRewrite } from '../git/upstream-history.ts';
import { upstreamInDatabase } from '../sync-upstream-rewrite.ts';
import { gitDurabilityPolicy, isOwnGitCheckoutRoot } from './git-durability-policy.ts';

export interface WorktreeRefreshRow {
  id: string; worktree_id: string; source_ids: string[]; principal_id: string; owner_epoch: string | number;
  topology_generation: string | number; state: WorktreeRefreshState; old_head: string; target_head: string; upstream_ref: string;
  preserved_uncommitted: string[]; outcome: Record<string, unknown>; created_at: string | Date; updated_at: string | Date; completed_at: string | Date | null;
  /** The newest write request sequence when the row was inserted: a managed-sync request past it was admitted after the refresh began. */
  barrier_sequence?: string | number | null;
}
export type RefreshBoundary = 'drained' | 'fenced' | 'merged' | 'syncing' | 'synced';
export interface RefreshHooks { boundary?: (point: RefreshBoundary, row: WorktreeRefreshRow) => Promise<void> | void; backlog?: (sourceId: string) => Promise<void> | void }
export interface RefreshOptions {
  dryRun?: boolean; resume?: boolean; abandon?: boolean;
  /** Flag value; falls back to GBRAIN_REFRESH_DRAIN_WAIT_MS, then `sources.refresh_drain_wait_ms`, then 60 s. */
  waitDrainMs?: number;
  /** Flag value; falls back to GBRAIN_REFRESH_FETCH_TIMEOUT_MS, then `sources.refresh_fetch_timeout_ms`, then 120 s. */
  fetchTimeoutMs?: number;
  /** #8072: how long the member syncs of one run may take; falls back to GBRAIN_REFRESH_SYNC_BUDGET_MS, then `sources.refresh_sync_budget_ms`, then 5 min. */
  syncBudgetMs?: number;
  hooks?: RefreshHooks;
}
export interface RefreshMemberSync { source_id: string; status: string; last_commit: string | null }
export interface RefreshSyncBlocked { source_id: string; code: string; message: string; resume: string }
export interface WorktreeRefreshResult extends RefreshRunReport {
  status: 'already_current' | 'completed' | 'sync_blocked' | 'sync_deferred' | 'dry_run' | 'syncing' | 'abandoned' | 'nothing_to_resume';
  refresh_id: string | null; worktree_id: string; source_ids: string[]; old_head: string | null; target_head: string | null;
  upstream_ref: string | null; preserved_uncommitted: string[]; incoming_files?: number;
  synced: RefreshMemberSync[]; sync_blocked?: RefreshSyncBlocked[]; next?: string; /** How the refresh itself ended, when the sync it still owed gave `status` another value. */ refresh_status?: WorktreeRefreshResult['status'];
  /** #7679: an orphaned refresh this run finished (or rolled back) through the `--resume` path before its own refresh. */
  recovered?: { refresh_id: string; state: WorktreeRefreshState; status: WorktreeRefreshResult['status']; previous_holder: RefreshHolder | null };
  /** #7686: the diverged checkout's local commits this run published, merged with the upstream, before fast-forwarding (`sources.refresh_publish_diverged`). */
  published?: { sha: string; local_commits: number; integrated: number; quarantined?: QuarantineEntry; superseded_remote_paths?: string[] };
}
/** #7679: the process that holds a refresh's lock, recorded on the row so status can name it. */
export interface RefreshHolder { host_id: string | null; hostname: string; pid: number; started_at: string }
/** `live`: a process holds the refresh lock; `orphaned`: none does; `unknown`: the lock is on another host, or unreadable. */
export type RefreshLiveness = 'live' | 'orphaned' | 'unknown';
const refreshHolder = (engine: object): RefreshHolder => ({ host_id: existingHostIdFor(engine), hostname: hostname(), pid: process.pid,
  started_at: new Date(Date.now() - process.uptime() * 1000).toISOString() });
export const holderOf = (row: Pick<WorktreeRefreshRow, 'outcome'>): RefreshHolder | null => (row.outcome?.holder as RefreshHolder | undefined) ?? null;
export const describeHolder = (holder: RefreshHolder | null) => holder ? `pid ${holder.pid} on ${holder.hostname} (host ${holder.host_id ?? 'unknown'}), started ${holder.started_at}` : 'a process that recorded no holder';

const DRAIN_POLL_MS = 250;
const IN_FLIGHT_WAIT_MS = 30_000;
const SYNC_BUDGET_MS = 300_000;
const MAX_MEMBER_SYNC_PASSES = 20;
const INDEX_LOCKED = /index\.lock': File exists|Unable to create '.*index\.lock'/;
const INDEX_LOCK_ATTEMPTS = 4;
const INDEX_LOCK_RETRY_MS = 250;
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };

function refusal(name: CatalogueName, cause: string, fix: string, refreshId?: string): OperationError {
  const error = catalogueError(name, cause, fix);
  if (refreshId) error.detail = `refresh_id=${refreshId}`;
  return error;
}
/** #8617: refusals a tick retries once from a fresh precheck: HEAD moved, or work reached the worktree after the drain check. */
const RETRY_IN_TICK = Symbol('retry_in_tick');
const retryInTick = (error: OperationError) => Object.assign(error, { [RETRY_IN_TICK]: true });
type SavedSince = Pick<WorktreeRefreshRow, 'old_head' | 'target_head' | 'created_at'>;
/** The save commits one check looks at, newest first, and how far before the refresh's start they may be dated (two hosts' clocks). */
const SAVE_COMMITS_MAX = 5_000, SAVE_COMMITS_SLACK_MS = 60 * 60_000;
/**
 * GBRA-2454: the newest commits gbrain made for saves on top of the refresh's target. Saves run beside the import, so a checkout moved off
 * them lacks files the database has, as it would for a member that synced past the start. One git cannot place counts.
 */
async function savesOnTarget(git: Git, root: string, row: SavedSince): Promise<string[]> {
  const unknown = (what: string) => opError('git_unavailable', `${what}, so whether pages were saved on top of this refresh's target is unknown. Nothing changed.`,
    `Check that git works in the checkout (git -C ${q(root)} status) and that this user can read its gbrain/commit-ledger.jsonl under the git directory, then retry.`,
    { fix: readFix('Git prints why it cannot read this checkout; read-only.', { argv: ['git', '-C', root, 'status'] }) });
  const read = async (args: string[]) => {
    const out = await git(['-C', root, ...args]);
    if (out.timedOut) throw unknown(`git ${args[0]} did not finish within its bound or could not start`);
    return out.code === 0 ? out.stdout.split('\n').filter(Boolean) : null;
  };
  const location = ledgerLocation(root);
  if (!location) throw unknown('git could not name the checkout\'s git directory');
  let records: ReturnType<typeof readLedger>;
  try { records = readLedger(location.common); } catch (error) { throw unknown(`gbrain's record of its own commits could not be read (${error instanceof Error ? error.message : String(error)})`); }
  const since = new Date(row.created_at).getTime() - SAVE_COMMITS_SLACK_MS, replaced = new Set<string>(), saves = new Set<string>();
  // A commit is recorded before its branch moves, so one that lost that race is in the record but HEAD never held it.
  const heads = [...new Set(await read(['reflog', 'show', '-n', String(SAVE_COMMITS_MAX), '--format=%H', 'HEAD']) ?? [])];
  const held = heads.length ? await read(['rev-list', '--ignore-missing', ...heads, '--not', row.target_head, row.old_head]) : null, line = held && new Set(held);
  for (const record of records) {
    if (record.e !== 'commit' || !['effect', 'door', 'redact_rebuild'].includes(record.writer) || Date.parse(record.t) < since || line && !line.has(record.sha)) continue;
    saves.add(record.sha);
    if (record.writer === 'redact_rebuild') for (const sha of record.supersedes ?? []) replaced.add(sha);
  }
  const shas = [...saves].filter(sha => !replaced.has(sha)).slice(-SAVE_COMMITS_MAX);
  if (!shas.length) return [];
  const listed = await git(['-C', root, 'rev-list', '--ignore-missing', '--parents', ...shas, '--not', row.target_head, row.old_head]);
  if (listed.code !== 0) return shas.slice(-1);
  const lines = listed.stdout.split('\n').filter(Boolean).map(line => line.split(' '));
  const parents = new Set(lines.flatMap(([, ...rest]) => rest));
  const tips: string[] = [];
  for (const [sha] of lines) if (!parents.has(sha!) && await ancestry(git, root, row.target_head, sha!) !== false) tips.push(sha!);
  return tips;
}
/**
 * GST-1457: members whose database is past the refresh's start commit: a last_commit that is set (null means never synced) and neither
 * old_head nor an ancestor of it, or (GST-1465) a managed-sync import or delete admitted after the refresh began, which a sliced pass leaves
 * behind with last_commit still at old_head. With HEAD back at old_head, lifting the fence would leave those pages ahead of git or let the
 * member's next sync soft-delete what it added, so --abandon refuses them. GBRA-2454: so does a page saved on top of the target (savesOnTarget). A commit git cannot place (GST-1472: any answer but exit 0 or 1
 * of merge-base --is-ancestor) counts as past.
 */
async function membersPastStart(engine: BrainEngine, row: SavedSince & Pick<WorktreeRefreshRow, 'source_ids' | 'barrier_sequence'>, root: string): Promise<string[]> {
  const members = await engine.executeRaw<{ id: string; last_commit: string | null; imported: boolean; saved: boolean }>(`SELECT s.id,s.last_commit,
    EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id=s.id AND $2::bigint IS NOT NULL AND r.sequence > $2::bigint
      AND r.intent->>'kind' IN ('managed_sync_import','managed_sync_delete') AND r.state NOT IN ('failed','conflict','cancelled')) AS imported,
    EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_id=s.id AND $2::bigint IS NOT NULL AND r.sequence > $2::bigint
      AND COALESCE(r.intent->>'kind','') NOT LIKE 'managed_sync_%' AND r.state='committed') AS saved
    FROM sources s WHERE s.id = ANY($1::text[]) ORDER BY s.id`, [row.source_ids, row.barrier_sequence == null ? null : String(row.barrier_sequence)]);
  const moved = members.filter(member => member.imported || (member.last_commit !== null && member.last_commit !== row.old_head));
  return withGit(async git => {
    const past: string[] = [];
    for (const member of moved) if (member.imported || await ancestry(git, root, member.last_commit!, row.old_head) !== true) past.push(member.id);
    if (!(await savesOnTarget(git, root, row)).length) return past;
    const saved = members.filter(member => member.saved || past.includes(member.id)).map(member => member.id);
    return saved.length ? saved : members.map(member => member.id);
  }).catch(() => members.filter(member => member.saved || moved.includes(member)).map(member => member.id));
}
/**
 * GST-1457, GST-1472: where the way out moves HEAD so no member's next sync rolls it back. `forward`: the refresh target, or the newest
 * member commit on the target's line (a cycle sync carried a member past it while syncing, #6712). `diverged`: member commits on this
 * refresh's line that do not form one line, each tip listed; no single commit keeps every member's pages. `unplaced`: a member commit git
 * cannot place (a missing object, an unreadable checkout, a git timeout), so no commit can be named until git reads it. A member already off
 * old_head's line before the refresh (rewritten history) is the state an uninterrupted refresh completes on, so it names nothing.
 */
type WayOut = { kind: 'forward'; head: string } | { kind: 'diverged'; tips: string[] } | { kind: 'unplaced'; members: Array<{ source_id: string; commit: string }> };
async function keepPagesWayOut(engine: BrainEngine, row: SavedSince & Pick<WorktreeRefreshRow, 'source_ids'>, root: string): Promise<WayOut> {
  const members = (await engine.executeRaw<{ id: string; last_commit: string | null }>('SELECT id,last_commit FROM sources WHERE id = ANY($1::text[]) ORDER BY id', [row.source_ids]))
    .filter((member): member is { id: string; last_commit: string } => !!member.last_commit);
  const unplaced = (commits: string[]): WayOut => ({ kind: 'unplaced', members: members.filter(member => commits.includes(member.last_commit)).map(member => ({ source_id: member.id, commit: member.last_commit })) });
  return withGit(async git => {
    const line = [row.target_head, ...await savesOnTarget(git, root, row)], lost: string[] = [];
    for (const { last_commit: commit } of members) {
      if (line.includes(commit)) continue;
      const contained = await ancestry(git, root, commit, row.target_head);
      const onLine = contained === false ? await ancestry(git, root, row.old_head, commit) : contained === null ? null : false;
      if (onLine === null) lost.push(commit); else if (onLine) line.push(commit);
    }
    if (lost.length) return unplaced(lost);
    const tips: string[] = [];
    for (const commit of line) {
      let covered = false;
      for (const other of line) {
        if (other === commit || covered) continue;
        const ancestor = await ancestry(git, root, commit, other);
        if (ancestor === null) return unplaced([commit, other]);
        covered = ancestor;
      }
      if (!covered) tips.push(commit);
    }
    return tips.length === 1 ? { kind: 'forward', head: tips[0]! } as const : { kind: 'diverged', tips } as const;
  }).catch(() => unplaced(members.map(member => member.last_commit)));
}
/** `git merge-base --is-ancestor`: true or false, or null when git cannot tell (a missing object, an unreadable checkout). */
async function ancestry(git: Git, root: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const out = await git(['-C', root, 'merge-base', '--is-ancestor', ancestor, descendant]);
  return out.code === 0 ? true : out.code === 1 ? false : null;
}
/** GBRA-2454: whether `holder` has a save: its commit, or after a rebase or an amended message the same change under another commit id, still there (merging the save would change nothing). Doubt counts as no. */
async function holdsSave(git: Git, root: string, save: string, holder: string): Promise<boolean> {
  if (await ancestry(git, root, save, holder) === true) return true;
  const own = await git(['-C', root, 'cherry', holder, save]);
  if (own.code !== 0 || !own.stdout.startsWith('-') || /^\+/m.test(own.stdout)) return false;
  const merged = await git(['-C', root, 'merge-tree', holder, save]), tree = await git(['-C', root, 'rev-parse', `${holder}^{tree}`]);
  return merged.code === 0 && tree.code === 0 && tree.stdout.trim() !== '' && merged.stdout.trim() === tree.stdout.trim();
}
/**
 * GST-1457: a member that synced on this refresh's line (its last_commit descends from old_head) to a commit HEAD does not contain (ahead
 * of HEAD or on a sibling line), or whose commit git cannot place; finishing the refresh there would let that member's next sync diff its
 * commit to HEAD and soft-delete what HEAD lacks. A member already off old_head's line before the refresh (rewritten history) is the state
 * an uninterrupted refresh completes on, so it does not hold the row. GBRA-2454: a page saved on top of the target and not in HEAD holds it too.
 */
async function memberOutsideHead(engine: BrainEngine, git: Git, root: string, row: SavedSince & Pick<WorktreeRefreshRow, 'source_ids' | 'state'>, head: string): Promise<boolean> {
  // A `fenced` refresh has held every save since before its merge, so none is on top of its target.
  for (const save of row.state === 'fenced' ? [] : await savesOnTarget(git, root, row)) if (!await holdsSave(git, root, save, head)) return true;
  for (const member of await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id = ANY($1::text[])', [row.source_ids])) {
    if (!member.last_commit || member.last_commit === head || await ancestry(git, root, member.last_commit, head) === true) continue;
    if (await ancestry(git, root, row.old_head, member.last_commit) !== false) return true;
  }
  return false;
}
/**
 * GBRA-2454: whether ending a `syncing` refresh at `head` leaves a saved page without its file: a save on top of the target that
 * neither HEAD nor the upstream branch holds (from there the next refresh brings it back).
 */
async function leavesSaveBehind(git: Git, root: string, row: SavedSince & Pick<WorktreeRefreshRow, 'upstream_ref'>, head: string): Promise<boolean> {
  for (const save of await savesOnTarget(git, root, row)) {
    if (!await holdsSave(git, root, save, head) && !await holdsSave(git, root, save, `refs/remotes/${row.upstream_ref}`)) return true;
  }
  return false;
}
/** The members with a write other than managed sync's committed since the refresh began. */
const savedMembers = async (engine: BrainEngine, row: Pick<WorktreeRefreshRow, 'source_ids' | 'barrier_sequence'>): Promise<string[]> =>
  row.barrier_sequence == null ? [] : (await engine.executeRaw<{ source_id: string }>(`SELECT DISTINCT source_id FROM persistence_requests WHERE source_id=ANY($1::text[]) AND sequence>$2::bigint
    AND COALESCE(intent->>'kind','') NOT LIKE 'managed_sync_%' AND state='committed' ORDER BY source_id`, [row.source_ids, String(row.barrier_sequence)])).map(saved => saved.source_id);
/**
 * Whether recovery records the merge at `head`: HEAD is the refresh target or descends from it, and holds every member commit synced on this
 * refresh's line. A fenced or merged row at exactly the target skips the member check (no member synced while it held the fence). GST-1472:
 * --abandon at such a HEAD names --resume instead of a reset.
 */
async function adoptsHead(engine: BrainEngine, git: Git, root: string, row: WorktreeRefreshRow, head: string | null): Promise<boolean> {
  return head !== null && (head === row.target_head || await isAncestor(git, root, row.target_head, head)) && await isAncestor(git, root, row.old_head, row.target_head)
    && ((row.state !== 'recovery_required' && head === row.target_head) || !await memberOutsideHead(engine, git, root, row, head));
}
/**
 * GBEV-44: true when gbrain's commit ledger names every commit in from..to (writes admitted before the fence that landed while the refresh drained).
 * Only the wording of a refusal depends on it, so a ledger that cannot be read proves nothing and the commits read as not gbrain's own.
 */
async function ownCommits(git: Git, root: string, from: string, to: string): Promise<boolean> {
  const location = ledgerLocation(root);
  const listed = await git(['-C', root, 'rev-list', `${from}..${to}`]);
  const shas = listed.code === 0 ? listed.stdout.split('\n').map(sha => sha.trim()).filter(Boolean) : [];
  if (!location || !shas.length) return false;
  let records: ReturnType<typeof readLedger>;
  try { records = readLedger(location.common); } catch { return false; }
  const ledgered = new Set(records.flatMap(record => record.e === 'commit' ? [record.sha] : []));
  return shas.every(sha => ledgered.has(sha));
}
const OWN_COMMITS = "gbrain's own commits: writes admitted before the fence that landed while the refresh drained";
/**
 * #8828: the drain waits for the writes admitted before the fence, and their commits move HEAD past the precheck's old_head. When
 * HEAD descends from old_head, every commit in old_head..HEAD is in gbrain's commit ledger, and the upstream ref (which the writer's
 * push moves, and which must still be the upstream_ref the precheck recorded) holds HEAD and the verified target, the fenced refresh
 * takes HEAD as its start and that upstream as its target instead
 * of refusing: the fence defers new writes and the caller's commit lock keeps gbrain's commits out. The row changes only while it is
 * fenced with no merge started. Null otherwise, and the caller refuses refresh_source_changed as before.
 */
async function replanOnOwnCommits(engine: BrainEngine, git: Git, root: string, row: WorktreeRefreshRow, head: string): Promise<WorktreeRefreshRow | null> {
  if (await ancestry(git, root, row.old_head, head) !== true || !await ownCommits(git, root, row.old_head, head)) return null;
  const upstream = await git(['-C', root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.code !== 0 || upstream.stdout.trim() !== row.upstream_ref) return null;
  const target = await revParse(git, root, '@{upstream}');
  if (!target || (target !== head && !await isAncestor(git, root, head, target)) || !await isAncestor(git, root, row.target_head, target)) return null;
  const [replanned] = await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
    return tx.executeRaw<WorktreeRefreshRow>(`UPDATE persistence_worktree_refreshes SET old_head=$2,target_head=$3,updated_at=now()
      WHERE id=$1::uuid AND state='fenced' AND (outcome->>'merge_started') IS DISTINCT FROM 'true' RETURNING *`, [row.id, head, target]);
  });
  return replanned ?? null;
}
/**
 * GBEV-44, GST-1674: a `fenced` row whose merge never started (`outcome.merge_started` is still false; it turns true, durably, just before
 * `git merge --ff-only`) and whose HEAD moved past old_head on its own line, by gbrain's commits or anyone's, with no member synced off it.
 * The live refresh aborts this case before merging, so recovery aborts it too instead of holding the fence. A row whose merge started
 * (a reset and an unrelated commit after the merge) is not this case and still needs the operator.
 */
async function movedBeforeMerge(engine: BrainEngine, git: Git, root: string, row: WorktreeRefreshRow, head: string | null): Promise<boolean> {
  return row.state === 'fenced' && row.outcome.merge_started === false && head !== null && head !== row.old_head
    && await ancestry(git, root, row.old_head, head) === true && await ancestry(git, root, row.target_head, head) === false
    && !await memberOutsideHead(engine, git, root, row, head);
}
/** Reflog timestamps have one-second resolution, so an entry written just after merge_started_at can read up to a second before it. */
const REFLOG_SLACK_MS = 5_000;
/** The most of each reflog file recovery reads: its newest entries, which a recent merge start falls inside. */
const REFLOG_TAIL_BYTES = 1024 ** 2;
/**
 * GST-1674: whether the reflogs of HEAD and the branch it names record a move to the target at or after `sinceMs` (less REFLOG_SLACK_MS).
 * Each reflog file's last REFLOG_TAIL_BYTES are read raw. Any entry in that tail that moved the ref to the target inside the window answers
 * true, wherever it sits (a later entry may carry an older date). Otherwise the tail is walked newest first; every entry's new value must
 * equal the next entry's old value, back to an entry older than the window or to the log's first entry (a creation from zeros). It answers false only then,
 * and null on any doubt: no readable log (core.logAllRefUpdates off, a deleted log, reftable), a log that does not end at `head`, a gap in
 * the chain (entries expired out of the middle), or a tail that ends inside the window. A git call that does not finish within its bound or
 * cannot start throws git_unavailable instead, so the row stays and a later run retries it.
 */
async function reachedTargetSince(git: Git, root: string, row: WorktreeRefreshRow, head: string, sinceMs: number): Promise<boolean | null> {
  const read = async (args: string[]) => {
    const out = await git(['-C', root, ...args]);
    if (out.timedOut) throw opError('git_unavailable', `git ${args.join(' ')} did not finish within its bound or could not start, so whether refresh ${row.id} merged is unknown; it stays ${row.state} and nothing changed.`,
      `Check that git works in the checkout (git -C ${q(root)} status), then retry gbrain sources refresh ${row.source_ids[0]} --resume.`,
      { fix: readFix('Git prints why it cannot read this checkout; read-only.', { argv: ['git', '-C', root, 'status'] }) });
    return out;
  };
  const branch = await read(['symbolic-ref', '-q', 'HEAD']);
  if (branch.code !== 0 && branch.code !== 1) return null;
  for (const ref of ['HEAD', ...(branch.code === 0 ? [branch.stdout.trim()] : [])]) {
    const path = await read(['rev-parse', '--path-format=absolute', '--git-path', `logs/${ref}`]);
    if (path.code !== 0) return null;
    let text: string, whole: boolean;
    try {
      const fd = openSync(path.stdout.trim(), 'r');
      try {
        const size = fstatSync(fd).size, tail = Buffer.alloc(Math.min(size, REFLOG_TAIL_BYTES));
        readSync(fd, tail, 0, tail.length, size - tail.length);
        text = tail.toString('utf8'); whole = tail.length === size;
      } finally { closeSync(fd); }
    } catch { return null; }
    const lines = text.split('\n');
    if (!whole) lines.shift();
    const entries = lines.filter(Boolean).map(line => /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [^\t]*> (\d+) [+-]\d{4}(?:\t|$)/.exec(line));
    if (!entries.length || entries.some(entry => !entry) || entries.at(-1)![2] !== head) return null;
    if (entries.some(entry => entry![2] === row.target_head && Number(entry![3]) * 1000 >= sinceMs - REFLOG_SLACK_MS)) return true;
    let complete = false;
    for (let i = entries.length - 1; i >= 0 && !complete; i--) {
      const [, old, now, at] = entries[i]!;
      if (i < entries.length - 1 && now !== entries[i + 1]![1]) return null;
      if (Number(at) * 1000 < sinceMs - REFLOG_SLACK_MS) complete = true;
      else if (i === 0 && whole && /^0+$/.test(old!)) complete = true;
    }
    if (!complete) return null;
  }
  return false;
}
/**
 * GST-1674: a `fenced` row whose merge started (`outcome.merge_started_at`) but never moved HEAD to the target: a plain-git commit landed on
 * old_head right before the merge, git refused the fast-forward, and the process was killed before the live refresh aborted. HEAD descends
 * from old_head without the target, no member synced off it, and the reflogs show HEAD never reached the target since the merge started.
 * Any doubt (no merge_started_at on an older row, no readable reflog) leaves the row to markRecoveryRequired, as does a merge that ran and
 * was then reset (the reflog shows the target).
 */
async function refusedBeforeAbort(engine: BrainEngine, git: Git, root: string, row: WorktreeRefreshRow, head: string | null): Promise<boolean> {
  const startedAt = row.outcome.merge_started_at;
  return row.state === 'fenced' && row.outcome.merge_started === true && typeof startedAt === 'number' && head !== null && head !== row.old_head
    && await ancestry(git, root, row.old_head, head) === true && await ancestry(git, root, row.target_head, head) === false
    && !await memberOutsideHead(engine, git, root, row, head) && await reachedTargetSince(git, root, row, head, startedAt) === false;
}
/** GST-1477: the way out for an operator who reset to the start commit on purpose to reject an upstream change; git stays the parent. */
const revertRoute = (root: string, sourceId: string) =>
  `If the user reset the checkout on purpose to reject an upstream change, keep git the parent instead: after that move, commit git -C ${q(root)} revert --no-edit <the unwanted commits> on top, then gbrain sources refresh ${sourceId} --resume; the next sync removes those pages through history.`;
const keepSyncedWayOut = (row: Pick<WorktreeRefreshRow, 'source_ids'>, root: string, head: string) =>
  `Ask the user first: git -C ${q(root)} merge --ff-only --no-overwrite-ignore ${head} moves the checkout to the commit its members already synced (it keeps uncommitted edits git can carry; git -C ${q(root)} status --short lists them), then gbrain sources refresh ${row.source_ids[0]} --resume finishes the refresh and keeps the pages its members synced. If HEAD is not an ancestor of ${head}, git refuses that, and a plain merge keeps both lines. It silently replaces files Git ignores, which status doesn't list, so first have the user copy away every file that git -C ${q(root)} diff --name-only HEAD...${head} | git -C ${q(root)} check-ignore --stdin prints; then git -C ${q(root)} merge --no-edit ${head} (on a conflict, resolve and commit it, or git -C ${q(root)} merge --abort), then --resume. Only if an uncommitted edit overlaps an incoming file, ask the user before git -C ${q(root)} reset --hard ${head}, which discards local commits and uncommitted edits not in it, then --resume. ${revertRoute(root, row.source_ids[0])}`;
const unplacedText = (way: Extract<WayOut, { kind: 'unplaced' }>) => way.members.map(member => `${member.commit} (${member.source_id}'s last synced commit)`).join(', ');
/** GST-1472: why the way out names no single fast-forward, appended to the refusal's cause. */
const wayOutCause = (way: WayOut, root: string) => way.kind === 'unplaced' ? ` Git cannot place ${unplacedText(way)} in ${root}, so recovery cannot tell which commit keeps those pages.`
  : way.kind === 'diverged' ? ` Their commits do not form one line: ${way.tips.join(', ')}.` : '';
function wayOutText(row: Pick<WorktreeRefreshRow, 'source_ids'>, root: string, way: WayOut): string {
  const source = row.source_ids[0];
  if (way.kind === 'forward') return keepSyncedWayOut(row, root, way.head);
  if (way.kind === 'unplaced') return `Git cannot place ${unplacedText(way)} (a missing object, an unreadable checkout or a git timeout), so nothing was changed. Fetch it with git -C ${q(root)} fetch --all --no-tags (git -C ${q(root)} cat-file -e <commit>^{commit} confirms git has it), then gbrain sources refresh ${source} --resume names the commit to move the checkout to with git merge --ff-only. If no remote holds the commit any more, ask the user: gbrain never guesses which pages it held.`;
  return `The members synced commits on lines that do not meet (${way.tips.join(', ')}), so no single commit keeps every member's pages, and which win is the user's call. Ask the user first: git -C ${q(root)} merge --no-edit ${way.tips.join(' ')} joins those lines in one commit that keeps them all (on a conflict git stops with the conflicts in the checkout: resolve and commit them, or git -C ${q(root)} merge --abort), then gbrain sources refresh ${source} --resume finishes the refresh. To drop one line's changes instead, commit git -C ${q(root)} revert --no-edit <those commits> on top of that merge before --resume; the next sync removes those pages through history.`;
}
function wayOutFix(row: Pick<WorktreeRefreshRow, 'id' | 'source_ids' | 'old_head'>, root: string, way: WayOut, moved: string[]): Action {
  const source = row.source_ids[0];
  const verify = { argv: ['gbrain', 'sources', 'writer', 'status', '--source', source, '--json'] };
  const resume = (why: string): Action => ({ argv: ['gbrain', 'sources', 'refresh', source, '--resume'], consent: [], actor: 'agent', requires_exclusive: false, why });
  if (way.kind === 'unplaced') return { argv: ['git', '-C', root, 'fetch', '--all', '--no-tags', '--quiet'], consent: [], actor: 'agent', requires_exclusive: false,
    why: `Git cannot place ${unplacedText(way)} in ${root}, so recovery cannot name the commit that keeps those pages. A fetch moves only remote-tracking refs and brings back a commit a remote still holds; then --resume names the way out. If no remote holds it, ask the user.`,
    ...(way.members[0] ? { verify: { argv: ['git', '-C', root, 'cat-file', '-e', `${way.members[0].commit}^{commit}`] } } : {}),
    then: resume(`With git able to place every member commit, names the way out that keeps their pages, or finishes refresh ${row.id}.`) };
  const head = way.kind === 'forward' ? way.head : null;
  return { ask_user: true, argv: head ? ['git', '-C', root, ...FAST_FORWARD, head] : ['git', '-C', root, 'merge', '--no-edit', ...(way as { tips: string[] }).tips],
    preview_argv: ['git', '-C', root, 'status', '--short'], consent: [], actor: 'agent', requires_exclusive: false, verify,
    why: head ? `Fast-forwards the checkout to ${head}, the commit ${moved.join(', ')} already synced toward; git keeps uncommitted edits it can carry and refuses, changing nothing, when one overlaps an incoming file. Then --resume finishes refresh ${row.id} without rolling a member back.`
      : `Merges the lines ${moved.join(', ')} synced (${(way as { tips: string[] }).tips.join(', ')}) into one commit that holds them all; git stops on a conflict. Then --resume finishes refresh ${row.id} without rolling a member back.`,
    user_message: head ? `Refresh ${row.id} of ${row.source_ids.join(', ')} stopped with the checkout ${root} away from ${head}, after ${moved.join(', ')} had already synced past the pre-refresh commit ${row.old_head}. Abandoning it would let the next sync delete the pages those sources synced. To keep them, fast-forward the checkout to ${head} (git merge --ff-only keeps uncommitted edits and refuses if one overlaps an incoming file; git status --short lists them) and then run gbrain sources refresh ${source} --resume. If you reset the checkout on purpose to reject an upstream change, say so: then fast-forward, commit a git revert of that change on top, and run --resume, so the next sync removes those pages through history. Go ahead with the fast-forward?`
      : `Refresh ${row.id} of ${row.source_ids.join(', ')} stopped after ${moved.join(', ')} synced commits on lines that do not meet: ${(way as { tips: string[] }).tips.join(', ')}. No single commit keeps every source's pages, so which win is your call. To keep them all, merge those lines in ${root} (git merge --no-edit; on a conflict git stops so it can be resolved) and then run gbrain sources refresh ${source} --resume. To drop one line's changes, merge and then commit a git revert of them on top before --resume. Merge them all?`,
    then: resume(`With HEAD holding every member's commit, which contains the refresh target, records the merge and runs the member syncs, so refresh ${row.id} completes.`) };
}
/** GST-1457: the refusal when a member is past old_head; its fix moves HEAD to the commit that keeps every member's pages (ask_user, preview first), then --resume. */
async function membersSyncedRefusal(engine: BrainEngine, row: WorktreeRefreshRow, root: string, moved: string[], cause: string): Promise<OperationError> {
  const way = await keepPagesWayOut(engine, row, root);
  const error = refusal('refresh_recovery_required', `${cause}${wayOutCause(way, root)}`, wayOutText(row, root, way), row.id);
  error.fix = wayOutFix(row, root, way, moved);
  return error;
}
/**
 * GBRA-133: the owner check reads this process's host identity without minting one (a cron job with another HOME would
 * otherwise become a new host silently), and its refusal names the identity file it read and the HOME it resolved from.
 */
function assertRefreshOwner<B extends { owner_host_id: string | null; local_path: string | null }>(engine: object, binding: B, sourceId: string, action: string): asserts binding is B & { local_path: string } {
  const hostId = existingHostIdFor(engine);
  if (binding.owner_host_id === hostId && binding.local_path) return;
  const path = join(persistenceHome(), 'host.json');
  const self = hostId ? `host identity ${hostId} from ${path}` : `no host identity at ${path} (none was created)`;
  throw refusal('refresh_not_owner',
    `Only the registered owner host (${binding.owner_host_id}) of source ${sourceId} may ${action}; this process has ${self}, resolved from HOME=${process.env.HOME ?? '(unset)'} and GBRAIN_HOME=${process.env.GBRAIN_HOME?.trim() || '(unset)'}.`,
    `Run it on the owner host with the HOME or GBRAIN_HOME its writer uses (a cron job often runs with a different HOME, so set GBRAIN_HOME explicitly); check the owner with gbrain sources writer status ${sourceId}`);
}
const writerStatusFix = (why: string, sourceId?: string): Action => readFix(why,
  { argv: ['gbrain', 'sources', 'writer', 'status', ...(sourceId ? ['--source', sourceId] : []), '--json'] });
/** #7685: `refresh_in_progress` carries a structured fix: the writer status read that says whether the holder is alive and, for an orphan, names `--resume`. */
function inProgress(cause: string, sourceId: string, refreshId?: string): OperationError {
  const error = refusal('refresh_in_progress', cause, `Wait for a live refresh to finish; gbrain sources writer status --source ${sourceId} --json says whether its holder is alive, and for an orphaned one names gbrain sources refresh ${sourceId} --resume.`, refreshId);
  error.fix = writerStatusFix(`Shows the active refresh's holder and liveness, read-only: a live one finishes on its own; an orphaned one names gbrain sources refresh ${sourceId} --resume, which the next plain refresh also runs by itself.`, sourceId);
  return error;
}
const q = (value: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Hardened git: no prompts, no user hooks, untranslated output, bounded. GST-1674: no inherited GIT_COMMITTER_DATE, so the reflog entries
 * the refresh writes carry the clock recovery compares merge_started_at with.
 */
async function withGit<T>(run: (git: (args: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }>) => Promise<T>): Promise<T> {
  const base = join(persistenceHome(), 'empty-hooks');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const hooks = mkdtempSync(join(base, 'refresh-'));
  try {
    return await run(async (args, timeoutMs = 30_000) => {
      const { error, stdout, stderr } = await execFileBounded('git', ['-c', 'core.quotepath=false', '-c', `core.hooksPath=${hooks}`, ...args],
        { timeout: timeoutMs, maxBuffer: 32 * 1024 ** 2, env: { ...gitChildEnv(GIT_ENV), GIT_COMMITTER_DATE: undefined } });
      const timedOut = !!error && (error.killed || typeof error.code !== 'number');
      return { stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, timedOut };
    });
  } finally { rmSync(hooks, { recursive: true, force: true }); }
}
type Git = Parameters<Parameters<typeof withGit>[0]>[0];

async function revParse(git: Git, root: string, rev: string): Promise<string | null> {
  const out = await git(['-C', root, 'rev-parse', '--verify', '-q', `${rev}^{commit}`]);
  return out.code === 0 ? out.stdout.trim() : null;
}
async function isAncestor(git: Git, root: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await git(['-C', root, 'merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
}

/** The same once what a stopped update left in the way is put back (#14140). */
async function overlapOnceCleared(git: Git, root: string, from: string, to: string): ReturnType<typeof dirtyOverlap> {
  const dirt = await dirtyOverlap(git, root, from, to);
  if (!dirt.overlap.length || !hasUnfinishedMove(root)) return dirt;
  const lock = await (await import('../git/commit-push.ts')).acquireCommitLockAsync(root);
  try { clearUnfinished(root); } finally { await lock.release(); }
  return dirtyOverlap(git, root, from, to);
}

/** Uncommitted paths split into those the incoming diff touches and the rest; a file that already holds the incoming content is in neither, and an ignored file counts only where an added file with other content comes in. */
async function dirtyOverlap(git: Git, root: string, from: string, to: string): Promise<{ overlap: string[]; preserved: string[]; incoming: number }> {
  const status = await git(['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  if (status.code !== 0) {
    throw opError('storage_error', `git status failed in ${root}: ${status.stderr.trim().split('\n')[0]}`,
      `Git could not read the checkout at ${root}, so the refresh stopped before merging and the checkout was not changed. Fix what git status reports there, check the refresh state, then rerun gbrain sources refresh for that source with --resume or --abandon.`,
      { fix: writerStatusFix('Shows any refresh holding these sources in draining or fenced state, read-only.') });
  }
  const dirty: string[] = [], untracked = new Set<string>();
  const fields = status.stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    dirty.push(entry.slice(3));
    if (entry.startsWith('??')) untracked.add(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') dirty.push(fields[++i]);
  }
  const diff = await git(['-C', root, 'diff', '--name-only', '-z', '--no-renames', from, to]);
  const added = await git(['-C', root, 'diff', '--name-only', '--diff-filter=A', '-z', '--no-renames', from, to]);
  if (diff.code !== 0 || added.code !== 0) {
    throw opError('storage_error', `git diff failed in ${root}: ${(diff.stderr || added.stderr).trim().split('\n')[0]}`,
      `Git could not compare ${from} with ${to} in ${root}, so the refresh stopped before merging and the checkout was not changed. Make sure both commits exist locally (fetch again if needed), check the refresh state, then rerun gbrain sources refresh for that source with --resume or --abandon.`,
      { fix: writerStatusFix('Shows any refresh holding these sources in draining or fenced state, read-only.') });
  }
  const incoming = diff.stdout.split('\0').filter(Boolean);
  const local = localOnlyAt(root, added.stdout.split('\0').filter(Boolean), to);
  const ignored = local.filter(path => !dirty.some(entry => entry === path || (entry.endsWith('/') && path.startsWith(entry))));
  const same = withIncomingContent(root, dirty.filter(path => !untracked.has(path)), to);
  const inTheWay = (path: string) => untracked.has(path) ? local.some(file => file === path || (path.endsWith('/') && file.startsWith(path)) || path.startsWith(`${file}/`)) : !same.has(path);
  const touches = (path: string) => incoming.some(file => file === path || (path.endsWith('/') && file.startsWith(path)) || path.startsWith(`${file}/`));
  const ours = (path: string) => isPhysicalRootMetadata(path.replace(/\/$/, '')) || path === '.gbrain-managed' || path.startsWith('.gbrain-managed/');
  const unique = [...new Set(dirty)].filter(path => !ours(path)).sort();
  return { overlap: [...new Set([...unique.filter(path => touches(path) && inTheWay(path)), ...ignored])].sort(), preserved: unique.filter(path => !touches(path)), incoming: incoming.length };
}

export async function configuredMs(engine: BrainEngine, flag: number | undefined, env: string, key: string, fallback: number, max = Infinity): Promise<number> {
  const raw = flag ?? (process.env[env] !== undefined && process.env[env] !== '' ? Number(process.env[env]) : undefined) ?? await engine.getConfig(key).then(v => v == null ? undefined : Number(v));
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw) || raw < 0 || raw > max) throw new OperationError('invalid_params', `${key} (or ${env}) must be a whole number of milliseconds${max < Infinity ? ` no greater than ${max} (the timer limit)` : ''}; got ${raw}.`,
    `Run gbrain config set ${key} ${fallback} (or unset ${env}), then retry.`);
  return Math.floor(raw);
}

export function refreshLockPath(worktreeId: string): string { return join(persistenceHome(), 'locks', `refresh-${worktreeId}.lock`); }

export async function readActiveRefresh(engine: BrainEngine, worktreeId: string): Promise<WorktreeRefreshRow | null> {
  const [row] = await engine.executeRaw<WorktreeRefreshRow>(`SELECT * FROM persistence_worktree_refreshes
    WHERE worktree_id=$1::uuid AND state IN ${ACTIVE_REFRESH_STATES_SQL}`, [worktreeId]);
  return row ?? null;
}
async function readRefresh(engine: BrainEngine, id: string): Promise<WorktreeRefreshRow> {
  const [row] = await engine.executeRaw<WorktreeRefreshRow>('SELECT * FROM persistence_worktree_refreshes WHERE id=$1::uuid', [id]);
  if (!row) {
    throw opError('not_found', 'The worktree refresh record disappeared.',
      `Refresh ${id}'s record is gone, so another process finished or removed it. Check the writer status before refreshing again.`,
      { fix: writerStatusFix('Shows the current refresh and drain state of every managed source, read-only.') });
  }
  return row;
}
/**
 * Conditional transition: returns false when another process already moved the row. The refresh lifts its write barrier
 * (`released_at`) as it enters `syncing`: the merge is recorded, so writes are safe beside the import; `recovery_required` holds them again.
 */
async function transition(tx: BrainEngine, row: WorktreeRefreshRow, from: WorktreeRefreshState[], to: WorktreeRefreshState, outcome: Record<string, unknown> = {}): Promise<boolean> {
  const terminal = to === 'completed' || to === 'aborted';
  const changed = await tx.executeRaw(`UPDATE persistence_worktree_refreshes SET state=$3,outcome=outcome||$4::text::jsonb,updated_at=now(),
    completed_at=CASE WHEN $5::boolean THEN now() ELSE completed_at END,
    released_at=CASE $3::text WHEN 'syncing' THEN now() WHEN 'recovery_required' THEN NULL ELSE released_at END WHERE id=$1::uuid AND state=ANY($2::text[]) RETURNING id`,
  [row.id, from, to, JSON.stringify(outcome), terminal]);
  return changed.length === 1;
}
function refusalOutcome(error: OperationError): Record<string, unknown> {
  return { refusal: { code: error.code, cause: error.message, fix: error.suggestion, docs: error.docs } };
}
async function abort(engine: BrainEngine, row: WorktreeRefreshRow, from: WorktreeRefreshState[], error: OperationError, extra: Record<string, unknown> = {}): Promise<never> {
  await engine.transaction(tx => transition(tx, row, from, 'aborted', { ...refusalOutcome(error), ...extra }));
  error.detail = `refresh_id=${row.id}`;
  throw error;
}
/** A `syncing` row keeps its state while admitted work may still reach the checkout; resumeHeld waits for it. */
class WorkInFlight extends Error {}
/**
 * Moves the row to `recovery_required`, which holds writes again. Saves run beside a `syncing` refresh, so from there the
 * worktree must be quiet as at the fence, with the brain row FOR UPDATE keeping new claims out while the work is counted.
 */
async function markRecoveryRequired(engine: BrainEngine, row: WorktreeRefreshRow, head: string | null, root: string): Promise<OperationError> {
  const source = row.source_ids[0];
  const moved = await membersPastStart(engine, row, root), saved = moved.length ? [] : await savedMembers(engine, row);
  const error = refusal('refresh_recovery_required',
    `The checkout HEAD (${head ?? 'unreadable'}) is not the verified upstream commit ${row.target_head}${moved.length ? `, and ${moved.join(', ')} already synced past the pre-refresh commit ${row.old_head}` : ` nor the pre-refresh commit ${row.old_head}`}; writes to this worktree stay fenced.`,
    moved.length ? `Inspect with gbrain sources writer status ${source}. ${wayOutText(row, root, await keepPagesWayOut(engine, row, root))}`
      : saved.length ? `${saved.join(', ')} saved pages after this refresh began, and a hard reset can discard their files, so do not reset the checkout. Ask the user first: git -C ${q(root)} merge --no-edit ${row.target_head} keeps those pages and brings in the upstream commit (git -C ${q(root)} status --short lists uncommitted edits; on a conflict git stops with the conflicts in the checkout: resolve and commit them, or git -C ${q(root)} merge --abort), then gbrain sources refresh ${source} --resume finishes the refresh. To reject an upstream change, commit a git revert of it on top before --resume.`
      : `Inspect with gbrain sources writer status ${source}. Ask the user before resetting the checkout (destructive): git -C ${q(root)} reset --hard ${row.old_head} then gbrain sources refresh ${source} --abandon, or git -C ${q(root)} reset --hard ${row.target_head} then gbrain sources refresh ${source} --resume.`,
    row.id);
  await engine.transaction(async tx => {
    if (row.state === 'syncing') {
      await tx.executeRaw('SELECT singleton FROM persistence_brain WHERE singleton=1 FOR UPDATE');
      if (workInFlight(await drainCounts(tx, row.worktree_id))) throw new WorkInFlight();
    }
    await transition(tx, row, ['draining', 'fenced', 'merged', 'syncing', 'recovery_required'], 'recovery_required', { ...refusalOutcome(error), observed_head: head });
  });
  return error;
}

interface Plan {
  binding: WorktreeBinding; root: string; members: string[]; upstreamRef: string; oldHead: string; targetHead: string;
  overlap: string[]; preserved: string[]; incoming: number; published?: WorktreeRefreshResult['published'];
}

/** #7686: publish a diverged checkout's local commits before the fast-forward. Unset means on when the worktree's Git durability is on; false turns it off; true publishes even with durability off. */
export const REFRESH_PUBLISH_DIVERGED_KEY = 'sources.refresh_publish_diverged';

/** GST-2250: the sources whose `sources.auto_reconcile.source.<id>` is false. Refresh and git-reconcile never publish their local commits; their sync and fast-forwards go on. */
export async function publishOptedOut(engine: Pick<BrainEngine, 'getConfig'>, sourceIds: readonly string[]): Promise<string[]> {
  const off: string[] = [];
  for (const id of sourceIds) {
    const value = (await engine.getConfig(`sources.auto_reconcile.source.${id}`))?.trim();
    if (value && !isTruthy(value)) off.push(id);
  }
  return off;
}

/** Steps 1.3/1: refusals before any database state; fetch moves only remote-tracking refs. */
async function precheck(engine: BrainEngine, git: Git, sourceId: string, fetchTimeoutMs: number, publishDiverged: false | 'default' | 'explicit' = false, run?: RefreshRun): Promise<Plan> {
  if (!await managedPersistenceEnabled(engine)) throw refusal('refresh_not_managed',
    'This brain is not managed, so gbrain sync pulls the checkout itself; there is no worktree fence to coordinate.', `gbrain sync --source ${sourceId}`);
  const binding = await getWorktreeBinding(engine, sourceId, existingHostIdFor(engine));
  if (!binding) throw refusal('refresh_not_managed',
    `Source ${sourceId} has no claimed canonical worktree, so gbrain sync pulls it without a refresh.`, `gbrain sync --source ${sourceId}`);
  assertRefreshOwner(engine, binding, sourceId, 'move its checkout');
  const root = binding.local_path;
  const active = await readActiveRefresh(engine, binding.worktree_id);
  if (active?.state === 'recovery_required') {
    const stored = (active.outcome.refusal ?? {}) as { cause?: string; fix?: string };
    throw refusal('refresh_recovery_required', stored.cause ?? `Refresh ${active.id} could not verify the checkout HEAD, so no refresh recovers it on its own.`,
      stored.fix ?? `gbrain sources writer status ${sourceId}, then gbrain sources refresh ${sourceId} --resume`, active.id);
  }
  if (binding.state !== 'active' || await worktreeRecoveryPending(engine, binding)) throw refusal('refresh_recovery_required',
    'Publication or topology recovery is pending on this worktree; the checkout must not move until it is recovered.',
    `gbrain sources writer status ${sourceId}, let the owner finish recovery, then gbrain sources refresh ${sourceId}`);
  if (active) throw inProgress(`Refresh ${active.id} of this worktree is ${active.state}, held by ${describeHolder(holderOf(active))}; only one refresh per worktree runs at a time.`,
    sourceId, active.id);
  const members = (await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM persistence_source_bindings WHERE worktree_id=$1::uuid ORDER BY source_id',
    [binding.worktree_id])).map(row => row.source_id);
  await assertNoUnfinishedSync(engine, members);
  if (classifyGitCheckout(root) !== 'unknown' && !isOwnGitCheckoutRoot(root)) throw refusal('refresh_no_upstream',
    `The checkout ${root} is not a Git checkout, so there is no upstream to fast-forward to; gbrain never initializes Git on its own.`,
    'Nothing to refresh: only a Git checkout whose branch tracks an upstream can be fast-forwarded, and turning this directory into one is the user\'s call.');
  const read = async (args: string[], ...expected: number[]) => {
    const out = await git(['-C', root, ...args]);
    if (out.code === 0 || expected.includes(out.code)) return out;
    throw opError('git_unavailable', `git ${args.join(' ')} ${out.timedOut ? 'did not finish within its bound or could not start'
      : `failed (${out.stderr.trim().split('\n')[0] || `exit ${out.code}`})`}, so the checkout's branch, upstream and remote are unknown; nothing changed.`,
      `Check that git works in the checkout (git -C ${q(root)} status), then retry gbrain sources refresh ${sourceId}.`,
      { fix: readFix('Git prints why it cannot read this checkout; read-only.', { argv: ['git', '-C', root, 'status'] }) });
  };
  const branch = (await read(['symbolic-ref', '--quiet', '--short', 'HEAD'], 1)).stdout.trim();
  const upstream = branch ? await git(['-C', root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']) : null;
  if (!branch || !upstream || upstream.code !== 0) {
    const remote = (await read(['remote'])).stdout.split('\n').map(v => v.trim()).filter(Boolean)[0] ?? 'origin';
    throw refusal('refresh_no_upstream', `The checkout ${branch ? `branch ${branch}` : '(detached HEAD)'} has no upstream branch, so there is nothing to fast-forward to.`,
      branch ? `git -C ${q(root)} branch --set-upstream-to ${remote}/${branch}` : `git -C ${q(root)} switch <branch>, then git -C ${q(root)} branch --set-upstream-to ${remote}/<branch>`);
  }
  const upstreamRef = upstream.stdout.trim();
  const remote = (await read(['config', '--get', `branch.${branch}.remote`], 1)).stdout.trim();
  const merge = (await read(['config', '--get', `branch.${branch}.merge`], 1)).stdout.trim();
  const known = publishDiverged ? await upstreamInDatabase(engine, sourceId, `refs/remotes/${upstreamRef}`) : null;
  const before = known ? await upstreamBeforeFetch(read, [...(known.baseline ? [known.baseline] : []), ...known.taken]) : null;
  if (remote && remote !== '.') {
    const fetched = await timedPhase(run, 'fetch', () => git(['-C', root, '-c', 'core.logAllRefUpdates=true', 'fetch', '--no-tags', '--quiet', remote, merge || branch], fetchTimeoutMs));
    if (fetched.code !== 0) throw refusal('fetch_failed',
      fetched.timedOut ? `git fetch ${remote} did not finish within ${fetchTimeoutMs} ms; nothing changed.`
        : `git fetch ${remote} failed (${fetched.stderr.trim().split('\n')[0] || `exit ${fetched.code}`}); nothing changed.`,
      `Retry gbrain sources refresh ${sourceId}; for a slow remote raise the bound: gbrain sources refresh ${sourceId} --fetch-timeout-ms ${Math.min(Math.max(fetchTimeoutMs * 2, 120_000), 2 ** 31 - 1)} (or gbrain config set sources.refresh_fetch_timeout_ms <ms>).`);
  }
  const oldHead = await revParse(git, root, 'HEAD');
  const targetHead = await revParse(git, root, '@{upstream}');
  if (!oldHead || !targetHead) throw refusal('refresh_no_upstream', `The checkout HEAD or its upstream ${upstreamRef} does not resolve to a commit.`,
    `git -C ${q(root)} fetch ${remote || 'origin'}, then gbrain sources refresh ${sourceId}`);
  let behind = oldHead === targetHead || await isAncestor(git, root, oldHead, targetHead);
  if (!behind && remote && remote !== '.' && (await read(['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true') {
    // In a shallow clone the commits in between may only not be here; a fetch that fails leaves the refusal below.
    await timedPhase(run, 'fetch', () => git(['-C', root, 'fetch', '--no-tags', '--quiet', '--unshallow', remote, merge || branch], fetchTimeoutMs));
    behind = await isAncestor(git, root, oldHead, targetHead);
  }
  if (!behind) {
    if (!publishDiverged) throw await divergedRefusal(git, root, sourceId, upstreamRef, oldHead, targetHead);
    const optedOut = await publishOptedOut(engine, members);
    if (optedOut.length) throw await divergedRefusal(git, root, sourceId, upstreamRef, oldHead, targetHead,
      `Automatic publishing is off for ${optedOut.join(', ')} (sources.auto_reconcile.source.<id> false), so`);
    const rewrite = await upstreamRewrite(read, before!, { root, branch, remote, mergeRef: merge || `refs/heads/${branch}` }, targetHead, oldHead);
    if (rewrite) throw await divergedRefusal(git, root, sourceId, upstreamRef, oldHead, targetHead, rewrite.reason, undefined, rewrite.ways ?? null);
    const base = (await read(['merge-base', oldHead, targetHead], 1)).stdout.trim() || oldHead;
    const incoming = await overlapOnceCleared(git, root, base, targetHead);
    if (incoming.overlap.length) throw dirtyRefusal(sourceId, incoming.overlap);
    if (publishDiverged === 'default' && !(await gitDurabilityPolicy(binding, root)).durable) throw await divergedRefusal(git, root, sourceId, upstreamRef, oldHead, targetHead,
      'Git durability is not on for this worktree, so nothing leaves it through Git on its own.',
      ` To let every refresh publish it on its own, the user can turn Git durability on (gbrain sources writer git-durability ${sourceId} --enable) or run gbrain config set ${REFRESH_PUBLISH_DIVERGED_KEY} true.`);
    const localCommits = Number((await read(['rev-list', '--count', `${targetHead}..${oldHead}`])).stdout.trim()) || 0;
    const pushed = await publishInChild(root, sourceId, targetHead).catch(error => { throw error instanceof OperationError && error.reason === 'publish_lock_busy' ? unpublishedRefusal(sourceId, upstreamRef, localCommits, error) : error; });
    const published = { sha: pushed.sha ?? targetHead, local_commits: localCommits, integrated: pushed.integrated,
      ...(pushed.quarantined ? { quarantined: pushed.quarantined } : {}), ...(pushed.superseded_remote_paths ? { superseded_remote_paths: pushed.superseded_remote_paths } : {}) };
    const plan = await precheck(engine, git, sourceId, fetchTimeoutMs, false, run).catch(async error => { notePublished(error, published); throw error instanceof OperationError && error.code === 'refresh_diverged' && await revParse(git, root, 'HEAD') !== oldHead ? retryInTick(error) : error; });
    return { ...plan, published: { ...published, sha: pushed.sha ?? plan.targetHead } };
  }
  const dirt = await overlapOnceCleared(git, root, oldHead, targetHead);
  if (dirt.overlap.length) throw dirtyRefusal(sourceId, dirt.overlap);
  return { binding, root, members, upstreamRef, oldHead, targetHead, ...dirt };
}
/** #7686: the bound on the keep-checkout publish child (a fetch, an in-memory merge and a push, repeated while the remote keeps moving). */
const PUBLISH_TIMEOUT_MS = 600_000;

/**
 * #7686 (#7010's rule): run the keep-checkout publish in a bounded child `gbrain git commit-push --push-only --keep-checkout`,
 * bound with `--expect-remote` to the upstream this refresh checked for a rewrite, so a force-push after the check refuses.
 * The shared publish is synchronous (fetches, pushes and lock waits block for minutes), and a refresh delegated to a
 * PGLite owner runs inside the owner, where blocking would stall lease renewals; a busy publish lock fails at once.
 */
async function publishInChild(root: string, sourceId: string, checkedUpstream: string): Promise<{ sha: string | null; integrated: number; quarantined?: QuarantineEntry; superseded_remote_paths?: string[] }> {
  const { CHILD_ENV, resolveChildCliInvocation } = await import('../minions/job-isolation.ts');
  const cli = resolveChildCliInvocation(process.env, process.execPath, process.argv[1], () => null);
  if (!cli) throw opError('git_push_unavailable', `This process could not locate its own CLI executable to publish the diverged checkout ${root}; nothing was pushed.`,
    `Set ${CHILD_ENV.childCliOverride} to the path of the CLI executable and retry gbrain sources refresh ${sourceId}; or publish by hand with gbrain git commit-push --push-only --keep-checkout --scan-secrets --path ${q(root)}.`);
  const child = await execFileBounded(cli.cmd, [...cli.argsPrefix, 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', root, '--expect-remote', checkedUpstream, '--json'], {
    timeout: PUBLISH_TIMEOUT_MS, termGraceMs: 10_000, maxBuffer: 1024 * 1024, killTree: true,
    env: { ...process.env, GBRAIN_PUBLISH_LOCK_WAIT_SECONDS: '0', GBRAIN_PUSH_LOCK_WAIT_SECONDS: '0' },
  });
  let doc: Record<string, unknown> | null = null;
  try { doc = JSON.parse(child.stdout.trim()); } catch { /* reported below */ }
  if (!child.error && doc?.outcome === 'pushed') return doc as { sha: string | null; integrated: number; quarantined?: QuarantineEntry; superseded_remote_paths?: string[] };
  if (doc && typeof doc.code === 'string' && typeof doc.message === 'string') {
    throw opError(doc.code as Parameters<typeof opError>[0], doc.message, typeof doc.suggestion === 'string' ? doc.suggestion : '',
      { ...(typeof doc.detail === 'string' ? { detail: doc.detail } : {}), ...(doc.fix ? { fix: doc.fix as Action } : {}), ...(typeof doc.reason === 'string' ? { reason: doc.reason } : {}), retryable: doc.retryable === true });
  }
  throw opError('push_unconfirmed', `The publish of the diverged checkout ${root} did not report a push (${child.error ? `exit ${String(child.error.code ?? child.error.signal ?? 'unknown')}` : `outcome ${String(doc?.outcome ?? 'unreadable')}`}: ${child.stderr.trim().slice(0, 300) || 'no detail'}); the refresh stopped before fencing anything, and the remote may already hold the merge.`,
    `Check gbrain sources writer status --source ${sourceId} --json, then retry gbrain sources refresh ${sourceId}.`, { retryable: true });
}
/**
 * Q1: a diverged checkout is reconciled without moving it: `gbrain git commit-push --push-only --keep-checkout` merges the
 * upstream into HEAD in memory and pushes the merge (refusing on a conflict, never touching the checkout), after which HEAD
 * is an ancestor of the upstream and the refresh fast-forwards. It publishes the local commits, so the user decides.
 */
async function divergedRefusal(git: Git, root: string, sourceId: string, upstreamRef: string, oldHead: string, targetHead: string, rewrite?: string, hint?: string, ways?: OperationError | null): Promise<OperationError> {
  const count = Number((await git(['-C', root, 'rev-list', '--count', `${targetHead}..${oldHead}`])).stdout.trim()) || 0;
  const local = count ? `${count} local commit(s)` : 'the local commits';
  const argv = ['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', root, ...(ways === undefined ? [] : ['--expect-remote', targetHead]), '--json'];
  const error = refusal('refresh_diverged',
    `The checkout HEAD ${oldHead} is not an ancestor of ${upstreamRef} (${targetHead}); a fast-forward is impossible and nothing changed.${rewrite ? ` ${rewrite} ${REFRESH_PUBLISH_DIVERGED_KEY} does not publish it on its own.` : ''}`,
    `${ways ? `${ways.suggestion} Then retry gbrain sources refresh ${sourceId}. The second way` : `Publish ${local} merged with ${upstreamRef}: ${argv.map(q).join(' ')} (it merges in memory, refuses on a conflict and never moves the checkout), then retry gbrain sources refresh ${sourceId}. Ask the user first, because it`} pushes those commits (git -C ${q(root)} log --stat ${upstreamRef}..HEAD lists them). gbrain sources reclone ${sourceId} replaces the checkout instead, but only when its files match the remote's and no other work exists only there; it drops the local commits and deletes the files Git ignores, such as .env.${hint ?? (rewrite ? '' : ` To let every refresh publish a diverged checkout this way on its own, the user can run gbrain config set ${REFRESH_PUBLISH_DIVERGED_KEY} true.`)}`);
  const settle = ways?.fix as Action | undefined;
  error.fix = settle ? { ...settle, user_message: `${settle.user_message} Afterwards run gbrain sources refresh ${sourceId}.` } : { argv, consent: [], actor: 'user', ask_user: true, requires_exclusive: false,
    why: `HEAD has ${local} that ${upstreamRef} lacks while ${upstreamRef} moved on; pushing HEAD merged with it makes HEAD an ancestor of the upstream, so the refresh can fast-forward.`,
    user_message: rewrite ? `The checkout of source ${sourceId} cannot be published on its own: ${rewrite} Push this checkout's history merged with the remote anyway, or replace the checkout with gbrain sources reclone ${sourceId}? Replacing it works only when its files match the remote's and no other work exists only there. It drops the local commits and deletes files Git ignores, such as .env.`
      : `The checkout of source ${sourceId} has ${local} that were never pushed while its remote moved on. Push them, merged with the remote, so gbrain can bring the checkout up to date? Conflicting files stop the push and change nothing.`,
    docs: 'docs/guides/write-refusals.md#refresh_diverged' };
  return error;
}
/**
 * GST-3497: the refresh's own publish of a diverged checkout found another publish holding the push lock, so it pushed
 * nothing and the checkout is still diverged: refuse refresh_diverged, as doctor git_convergence says, naming the holder.
 * It is retryable: the next refresh publishes again on its own.
 */
function unpublishedRefusal(sourceId: string, upstreamRef: string, localCommits: number, cause: OperationError): OperationError {
  const error = refusal('refresh_diverged',
    `The checkout has ${localCommits} local commit(s) that ${upstreamRef} lacks and cannot fast-forward, and this refresh's publish of them merged with the upstream did not run: ${cause.message} Nothing changed.`,
    `Retry gbrain sources refresh ${sourceId} once that publish ends; the next scheduled refresh does it on its own. The retry checks the upstream for a rewrite and the publishing setting again before it publishes.`);
  error.retryable = true;
  error.reason = 'publish_lock_busy';
  error.fix = { argv: ['gbrain', 'sources', 'refresh', sourceId], consent: [], actor: 'agent', requires_exclusive: false,
    why: 'Another publish held the push lock; a fresh refresh rechecks the upstream and the publishing setting, then publishes or fast-forwards.',
    docs: 'docs/guides/write-refusals.md#refresh_diverged' };
  return error;
}
/** #7686: a refusal after this run's publish says the remote already holds the local commits, so "nothing changed" is not misread. */
function notePublished(error: unknown, published: WorktreeRefreshResult['published']): unknown {
  if (published && error instanceof Error) error.message += ` This run had already published the checkout's ${published.local_commits} local commit(s) merged with the upstream as ${published.sha} (${REFRESH_PUBLISH_DIVERGED_KEY}), so the remote holds them.`;
  return error;
}
function dirtyRefusal(sourceId: string, overlap: string[], refreshId?: string): OperationError {
  const named = overlap.slice(0, 20).join(', ') + (overlap.length > 20 ? ` and ${overlap.length - 20} more` : '');
  return refusal('refresh_dirty', `Uncommitted, untracked or ignored paths overlap the incoming upstream changes: ${named}. Nothing changed.`,
    `Commit those paths, or move or rename them (check gbrain sources writer status ${sourceId} --json for pending git effects first), then retry gbrain sources refresh ${sourceId}.`, refreshId);
}
/**
 * Recovery no live execution will finish. A publisher holds the worktree native
 * lock from its claim until it clears its recovery record, and that clear runs
 * after the receipt commits (coordinator `completeWrite`, then
 * `clearResolvedRecovery`). So a request or effect record is in flight, and left
 * to the drain step, while it is under an unexpired running claim or while the
 * worktree lock is held; only a record still present while this probe holds
 * that lock (no live process can finish it) refuses.
 * Topology recovery always refuses.
 */
async function worktreeRecoveryPending(engine: BrainEngine, binding: WorktreeBinding): Promise<boolean> {
  const probe = async () => (await engine.executeRaw<{ publication: boolean; topology: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
      AND NOT (state='running' AND claim_expires_at > now()))
    OR EXISTS (SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
      AND NOT (state='running' AND claim_expires_at > now())) AS publication,
    EXISTS (SELECT 1 FROM persistence_topology_changes WHERE recovery IS NOT NULL AND recovery->>'worktreeId'=$1::text) AS topology`, [binding.worktree_id]))[0];
  const first = await probe();
  if (first?.topology === true) return true;
  if (first?.publication !== true || !binding.coordination_path) return first?.publication === true;
  const lock = await tryAcquireNativeLock(binding.coordination_path);
  if (!lock) return false;
  // Holding the lock, no publisher is mid-flight: a record that is still here has no live owner.
  try { const held = await probe(); return held?.publication === true || held?.topology === true; }
  finally { await lock.release(); }
}
/**
 * Never wait on a sync: an unexhausted cursor names its own resume command. #6712 PR 4b (design v3.2 §3.3): a
 * non-company source's pass is never stranded by a checkout move (it reconciles whatever HEAD it pins next), so only
 * cursors refuse: a company brain's, and a legacy one the first pass has not retired yet.
 */
async function assertNoUnfinishedSync(engine: BrainEngine, members: string[]): Promise<void> {
  const [cursor] = await engine.executeRaw<{ source_id: string; header: Record<string, unknown> }>(`SELECT c.completed_keys->0->>'sourceId' AS source_id,
    c.completed_keys->0 AS header
    FROM op_checkpoints c WHERE c.op='managed-sync' AND COALESCE(c.completed_keys->0->>'done','false')<>'true'
    AND c.completed_keys->0->>'sourceId'=ANY($1::text[]) ORDER BY c.updated_at LIMIT 1`, [members]);
  if (!cursor) return;
  const header = cursor.header as { processingOptions?: Record<string, boolean>; syncOptions?: Parameters<typeof checkpointRetryCommand>[0]['syncOptions'] };
  const resume = checkpointRetryCommand({ sourceId: cursor.source_id, processingOptions: header.processingOptions, syncOptions: header.syncOptions ?? null });
  throw refusal('sync_in_progress', `Source ${cursor.source_id} has an unfinished managed sync cursor; moving the checkout now would strand it.`,
    `${resume}, then retry the refresh.`);
}

interface DrainCounts { requests: number; effects: number; running_effects: number; recovery: number }
async function drainCounts(engine: BrainEngine, worktreeId: string): Promise<DrainCounts> {
  const [row] = await engine.executeRaw<DrainCounts>(`SELECT
    (SELECT count(*) FROM persistence_requests r WHERE r.worktree_id=$1::uuid AND (r.state IN ('queued','running','recovering') OR ${RELEASED_DEFERRED('r')}))::int AS requests,
    (SELECT count(*) FROM persistence_effects WHERE worktree_id=$1::uuid AND kind IN ${CHECKOUT_EFFECT_KINDS_SQL} AND state IN ('queued','running'))::int AS effects,
    (SELECT count(*) FROM persistence_effects WHERE worktree_id=$1::uuid AND kind IN ${CHECKOUT_EFFECT_KINDS_SQL} AND state='running')::int AS running_effects,
    ((SELECT count(*) FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL)
      +(SELECT count(*) FROM persistence_effects WHERE worktree_id=$1::uuid AND recovery IS NOT NULL))::int AS recovery`, [worktreeId]);
  return { requests: Number(row.requests), effects: Number(row.effects), running_effects: Number(row.running_effects), recovery: Number(row.recovery) };
}
/** The drain without queued Git work: from a checkout that left the merge its push can keep failing, and the fence keeps it unclaimed. */
const workInFlight = (counts: DrainCounts) => counts.requests + counts.running_effects + counts.recovery > 0;

async function headOf(git: Git, root: string): Promise<string | null> { return revParse(git, root, 'HEAD'); }

/** Step 5: `merged` and the lane B upstream observation, then `syncing`, in one transaction. */
async function bookkeeping(engine: BrainEngine, row: WorktreeRefreshRow): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
    if (!await transition(tx, row, ['fenced', 'merged', 'recovery_required'], 'merged')) {
      throw opError('source_changed', 'The refresh record changed under its own lock.',
        `Another process moved refresh ${row.id} for ${row.source_ids.join(', ')} while this one held its lock, so this run stopped after the merge without recording it. Check the writer status, then converge with gbrain sources refresh ${row.source_ids[0]} --resume, which adopts only a HEAD it can verify.`,
        { fix: writerStatusFix(`Shows refresh ${row.id}'s state and the member sources' heads, read-only.`, row.source_ids[0]) });
    }
    await tx.executeRaw(`UPDATE sources SET upstream_checked_at=now(),upstream_commit=$2,upstream_behind=0 WHERE id=ANY($1::text[])`, [row.source_ids, row.target_head]);
    await transition(tx, row, ['merged'], 'syncing');
  });
}

/** #6712: a member has synced the refresh once its `last_commit` is the target or a descendant of it (a commit landed on top of the target). */
async function reachedTarget(git: Git, root: string, row: WorktreeRefreshRow, commit: string | null): Promise<boolean> {
  return commit === row.target_head || (!!commit && commit !== row.old_head && await isAncestor(git, root, row.target_head, commit));
}

/** Steps 6-7: the managed `--no-pull` sync per member, then completion when every member reached target_head (or a descendant). */
async function syncMembers(engine: BrainEngine, git: Git, row: WorktreeRefreshRow, root: string, budgetMs: number, hooks?: RefreshHooks, run?: RefreshRun): Promise<{ synced: RefreshMemberSync[]; blocked: RefreshSyncBlocked[]; atTarget: boolean }> {
  const sync = await boundedMemberSync(budgetMs, run);
  const synced: RefreshMemberSync[] = [], blocked: RefreshSyncBlocked[] = [];
  for (const [index, sourceId] of row.source_ids.entries()) {
    let status = 'up_to_date';
    for (let pass = 0; pass < MAX_MEMBER_SYNC_PASSES; pass++) {
      if (await reachedTarget(git, root, row, await lastCommit(engine, sourceId))) break;
      if (sync.spent()) { status = 'deferred'; break; }
      let result: MemberSync;
      try { result = await sync.member(engine, sourceId, row.source_ids.length - index); }
      catch (error) {
        const failure = error instanceof OperationError ? error : opError('storage_error', error instanceof Error ? error.message : String(error),
          `The managed sync of source ${sourceId} failed during refresh ${row.id}. Check its writer status, fix the cause, then resume with gbrain sync --source ${sourceId} --no-pull.`);
        blocked.push({ source_id: sourceId, code: failure.code, message: redact(failure.message), resume: `gbrain sync --source ${sourceId} --no-pull` });
        status = 'blocked';
        break;
      }
      status = result.status;
      if (result.blocked) { blocked.push(result.blocked); break; }
      if (status === 'deferred') break;
      if (status === 'partial') await new Promise(resolve => setTimeout(resolve, DRAIN_POLL_MS));
    }
    await recordUpstreamObservation(engine, sourceId);
    const last_commit = await lastCommit(engine, sourceId);
    // #14006: another sync holds the member's drain lease, or its own stopped early: that sync or the next one imports the target.
    if (status === 'partial' && !await reachedTarget(git, root, row, last_commit)) status = 'deferred';
    synced.push({ source_id: sourceId, status, last_commit });
  }
  let atTarget = true;
  for (const member of synced) if (!await reachedTarget(git, root, row, member.last_commit)) { atTarget = false; break; }
  // #8072: a deferred member completes the refresh too: the checkout is at the target and the member's next sync resumes from
  // its last_commit, while a row left syncing would refuse the next refresh and every sync of its members until then.
  const deferred = synced.filter(member => member.status === 'deferred').map(member => member.source_id);
  await hooks?.boundary?.('synced', row);
  if (atTarget || blocked.length || deferred.length) await engine.transaction(tx => transition(tx, row, ['syncing'], 'completed',
    { synced, ...(blocked.length ? { sync_blocked: blocked } : {}), ...(deferred.length ? { sync_deferred: deferred } : {}) }));
  return { synced, blocked, atTarget };
}
type MemberSync = { status: string; blocked?: RefreshSyncBlocked };
/**
 * #8072: the member syncs of one refresh run through the governed drain (sync-drain.ts) under each source's drain lease, as
 * `gbrain sync` and a conversion's strict pass do, within one budget: each member gets an equal share of what is left, so no
 * pass outlives its share by more than the drain's grace and a member that never settles cannot starve the ones after it.
 * A member the deadline stopped after it moved, or whose drain lease another sync kept, is `deferred`; one that committed nothing in its share is blocked
 * `refresh_sync_timeout`, naming the write it waited on, as is a drain its own rules blocked (`drain_stalled` and the
 * rest). Either way the refresh completes and releases its lock, and the member's next sync resumes from its last_commit.
 */
async function boundedMemberSync(budgetMs: number, run?: RefreshRun) {
  const [{ drainManagedSync, engineStallProbe }, { headBlockerText }, { withDrainLease, leaseHeldResult, readDrainHolder }, { withSyncTail }, { LockUnavailableError, syncLockId }] = await Promise.all([
    import('./sync-drain.ts'), import('./head-blocker.ts'), import('./sync-lease.ts'), import('./sync-tail.ts'), import('../db-lock.ts')]);
  const deadlineAtMs = Date.now() + budgetMs;
  const drain = async (engine: BrainEngine, sourceId: string, memberDeadlineAtMs: number): Promise<SyncResult> => {
    const opts = { sourceId, noPull: true, deadlineAtMs: memberDeadlineAtMs };
    try {
      const drained = await timedPhase(run, 'sync', () => withDrainLease(engine, sourceId, { holder: { kind: 'refresh', id: null }, remote: false },
        signal => drainManagedSync(engine, signal ? { ...opts, signal } : opts, false)));
      return noteBacklog(run, sourceId, await timedPhase(run, 'tail', () => withSyncTail(engine, sourceId, drained, { deadlineAtMs: memberDeadlineAtMs, deferBacklog: run !== undefined })));
    } catch (error) {
      if (!(error instanceof LockUnavailableError) || error.lockId !== syncLockId(sourceId)) throw error;
      return leaseHeldResult(sourceId, await readDrainHolder(engine, sourceId).catch(() => null));
    }
  };
  return {
    spent: () => Date.now() >= deadlineAtMs,
    /** `left`: the members not yet synced, this one included; each gets an equal share of what remains, so one that never settles cannot starve the rest. */
    member: async (engine: BrainEngine, sourceId: string, left: number): Promise<MemberSync> => {
      const resume = `gbrain sync --source ${sourceId} --no-pull`;
      const shareMs = Math.max(0, Math.floor((deadlineAtMs - Date.now()) / Math.max(1, left)));
      const before = await lastCommit(engine, sourceId);
      const result = await drain(engine, sourceId, Date.now() + shareMs);
      if (result.status === 'blocked_by_failures') return { status: result.status, blocked: { source_id: sourceId, resume,
        code: result.managedWrite?.write_error ?? result.failureCodes?.[0]?.code ?? 'sync_blocked', message: result.managedWrite?.message ?? 'The managed sync is blocked by a failed write.' } };
      const report = result.drain;
      if (report?.outcome === 'blocked') {
        const stall = report.stall;
        return { status: 'blocked', blocked: { source_id: sourceId, resume, code: report.stop_reason ?? 'sync_blocked',
          message: `The managed sync stopped ${report.stop_reason ?? 'blocked'}${stall ? ` on write request ${stall.request_id} (${stall.state}${stall.cause ? `, ${stall.cause}` : ''}, ${stall.stalled_seconds}s without progress)` : ''}; the refresh completed with this source behind its target.` } };
      }
      if (report?.outcome !== 'resumable' || report.stop_reason !== 'deadline') return { status: result.status };
      if (report.passes === 0 || report.processed > 0 || await lastCommit(engine, sourceId) !== before) return { status: 'deferred' };
      const head = await engineStallProbe(engine, sourceId).head?.().catch(() => null) ?? null;
      const waiting = head ? `; its oldest unfinished write request ${head.write_request_id ?? head.request_id ?? 'unknown'} is ${head.head_state}${head.blocked_by ? `, blocked by ${headBlockerText(head.blocked_by)}` : ''}${head.consumer ? `, consumer ${head.consumer}` : ''}` : '';
      return { status: 'blocked', blocked: { source_id: sourceId, resume, code: 'refresh_sync_timeout',
        message: `The managed sync committed nothing within its ${shareMs} ms share of the refresh's sync budget${waiting}. The refresh completed with this source behind its target; its next sync continues it.` } };
    },
  };
}
async function lastCommit(engine: BrainEngine, sourceId: string): Promise<string | null> {
  const [row] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [sourceId]);
  return row?.last_commit ?? null;
}

function finished(row: WorktreeRefreshRow, sync: { synced: RefreshMemberSync[]; blocked: RefreshSyncBlocked[]; atTarget: boolean }, preserved = row.preserved_uncommitted): WorktreeRefreshResult {
  const deferred = sync.synced.some(member => member.status === 'deferred');
  const status = sync.blocked.length ? 'sync_blocked' : sync.atTarget ? 'completed' : deferred ? 'sync_deferred' : 'syncing';
  return { status, refresh_id: row.id, worktree_id: row.worktree_id, source_ids: row.source_ids, old_head: row.old_head, target_head: row.target_head,
    upstream_ref: row.upstream_ref, preserved_uncommitted: preserved, synced: sync.synced,
    ...(sync.blocked.length ? { sync_blocked: sync.blocked, next: sync.blocked.map(item => item.resume).join(' ; ') } : {}),
    ...(status === 'sync_deferred' ? { next: `gbrain sources refresh ${row.source_ids[0]}` } : {}),
    ...(status === 'syncing' ? { next: `gbrain sources refresh ${row.source_ids[0]} --resume` } : {}) };
}

/**
 * `gbrain sources refresh <source>`. Trusted local CLI on the registered owner
 * host only; refusals throw catalogue errors (`code`, cause, literal fix, docs). Callers omit `run`, the record of one run (GST-3107).
 */
export async function refreshWorktree(engine: BrainEngine, sourceId: string, opts: RefreshOptions = {}, run?: RefreshRun): Promise<WorktreeRefreshResult> {
  if (!run) return withRefreshRun(engine, { beforeDrain: opts.hooks?.backlog, redact }, next => refreshWorktree(engine, sourceId, opts, next));
  let result: WorktreeRefreshResult;
  try { result = await runRefresh(engine, sourceId, opts, run); }
  catch (error) {
    if (!(error instanceof OperationError) && classifyPgAccessError(error).reason !== 'unknown') throw error;
    const failure = error instanceof OperationError ? error : await unexpectedRefreshFailure(engine, sourceId, opts, error);
    const owed = opts.dryRun || NO_OWED_SYNC_AFTER.has(failure.code) ? NO_OWED_SYNC
      : await syncAfterUnfinishedRefresh(engine, sourceId, opts, new Set(), run).catch(owedSyncFailed(sourceId));
    if (owed.synced.length) failure.message += ` ${owedSyncNote(owed)}`;
    await replayRefusedFacts(engine, owed.synced);
    throw failure;
  }
  if (opts.dryRun) return result;
  const done = new Set([...result.synced, ...(result.sync_blocked ?? [])].map(member => member.source_id));
  const owed = await syncAfterUnfinishedRefresh(engine, sourceId, opts, done, run).catch(owedSyncFailed(sourceId));
  await replayRefusedFacts(engine, [...result.synced, ...owed.synced]);
  if (!owed.synced.length) return result;
  const blocked = [...(result.sync_blocked ?? []), ...owed.blocked];
  const next = [result.next, ...owed.resume].filter(Boolean).join(' ; ');
  const status = blocked.length ? 'sync_blocked' : owed.resume.length ? 'sync_deferred' : result.status;
  return { ...result, status, ...(status !== result.status ? { refresh_status: result.status } : {}),
    synced: [...result.synced, ...owed.synced], ...(blocked.length ? { sync_blocked: blocked } : {}), ...(next ? { next } : {}) };
}

/**
 * GST-1853: a refresh that ended without completing (aborted in its run, abandoned, or rolled back by recovery) never ran
 * the member syncs its fence refused, so a write held for an import on a member (import-deferral.ts) would wait for some
 * later sync, indefinitely while the checkout stays diverged. While the worktree's newest refresh is `aborted`, every
 * refresh run on the owner host therefore ends, after its own locks are released, by running the managed `--no-pull`
 * sync of each member whose last_commit is not the checkout HEAD and that the run did not sync itself (`done`), within the
 * sync budget, so those writes are prepared again against the checkout as it is. A refusal of the run's own arguments, a
 * live refresh or an unexpected failure skips it. Best effort: a member it leaves behind HEAD is named with its resume
 * command and waits for the next run or sync, and its held writes stay bound by the wait limit (`pending_import_expired`).
 */
async function syncAfterUnfinishedRefresh(engine: BrainEngine, sourceId: string, opts: RefreshOptions, done: ReadonlySet<string>, run?: RefreshRun): Promise<OwedSync> {
  const hostId = existingHostIdFor(engine);
  if (!hostId || !await managedPersistenceEnabled(engine)) return NO_OWED_SYNC;
  const binding = await getWorktreeBinding(engine, sourceId, hostId);
  if (!binding || binding.owner_host_id !== hostId || !binding.local_path) return NO_OWED_SYNC;
  const root = binding.local_path;
  const [newest] = await engine.executeRaw<Pick<WorktreeRefreshRow, 'state' | 'source_ids'>>(
    'SELECT state,source_ids FROM persistence_worktree_refreshes WHERE worktree_id=$1::uuid ORDER BY created_at DESC LIMIT 1', [binding.worktree_id]);
  if (newest?.state !== 'aborted') return NO_OWED_SYNC;
  const head = await withGit(git => headOf(git, root));
  if (!head) return NO_OWED_SYNC;
  const lagging: string[] = [];
  for (const member of newest.source_ids) if (!done.has(member) && await lastCommit(engine, member) !== head) lagging.push(member);
  if (!lagging.length) return NO_OWED_SYNC;
  startPersistenceConsumer(engine, consumerConfig(engine));
  const sync = await boundedMemberSync(await configuredMs(engine, opts.syncBudgetMs, 'GBRAIN_REFRESH_SYNC_BUDGET_MS', 'sources.refresh_sync_budget_ms', SYNC_BUDGET_MS), run);
  const owed: OwedSync = { synced: [], blocked: [], resume: [] };
  for (const [index, member] of lagging.entries()) {
    const resume = `gbrain sync --source ${member} --no-pull`;
    const result = await sync.member(engine, member, lagging.length - index).catch((error): MemberSync => ({ status: 'blocked', blocked: { source_id: member,
      code: error instanceof OperationError ? error.code : 'storage_error', message: redact(error instanceof Error ? error.message : String(error)), resume } }));
    const commit = await lastCommit(engine, member);
    owed.synced.push({ source_id: member, status: result.status, last_commit: commit });
    if (result.blocked) owed.blocked.push(result.blocked);
    if (commit !== head) owed.resume.push(resume);
  }
  return owed;
}
/** GBRA-2454: a `remember` saved beside the import of a change to its page is refused and kept (`pending_import`); the run that imported the page saves it, as `gbrain sync` does, once the refresh has let go of its locks. */
async function replayRefusedFacts(engine: BrainEngine, synced: RefreshMemberSync[]): Promise<void> {
  if (!synced.length) return;
  const { replayRemembersAfterImport } = await import('../repair/failed-writes.ts');
  for (const member of synced) await replayRemembersAfterImport(engine, member.source_id, '[refresh]');
}
type OwedSync = { synced: RefreshMemberSync[]; blocked: RefreshSyncBlocked[]; resume: string[] };
const NO_OWED_SYNC: OwedSync = { synced: [], blocked: [], resume: [] };
const NO_OWED_SYNC_AFTER = new Set(['invalid_params', 'refresh_in_progress', 'internal_error']);
const owedSyncFailed = (sourceId: string) => (error: unknown): OwedSync => {
  console.error(redact(`[gbrain] the sync owed after an unfinished refresh of ${sourceId} failed (${error instanceof Error ? error.message : String(error)}); its members' next sync or refresh run retries it.`));
  return NO_OWED_SYNC;
};
const consumerConfig = (engine: BrainEngine) => loadConfig() ?? { engine: engine.kind };
const owedSyncNote = (owed: OwedSync) => `The worktree's last refresh ended without completing, so this run then ran the managed sync of ${owed.synced
  .map(member => `${member.source_id} (${member.status})`).join(', ')} at the checkout HEAD, for writes held for that import.${owed.resume.length
  ? ` To finish it, run ${owed.resume.join(' ; ')}.` : ''}`;

const redact = (text: string) => {
  const home = homedir();
  const ownHome = new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'g');
  return redactConnectionInfo(redactUrlsInText(home.length > 1 ? text.replace(ownHome, '~') : text));
};
const LOOKUP_MS = 3_000;
/**
 * A best-effort diagnostic read on a refusal path, bounded at LOOKUP_MS: each raw statement (the writer binding's too, not its typed
 * member, which would run past the bound on the engine's own connection) runs under a transaction-local statement_timeout and a
 * signal that cancels it at the bound, so neither the refusal nor a pooled connection waits on it. A read pending at the bound resolves null.
 */
async function boundedLookup<T>(engine: BrainEngine, read: (engine: BrainEngine) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  const deadlineAt = Date.now() + LOOKUP_MS;
  const bounded: BrainEngine = new Proxy(engine, { get(target, key) {
    if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: object) =>
      target.executeRaw(sql, params, { ...opts, signal: controller.signal, timeoutMs: LOOKUP_MS, deadlineAt });
    if (key === 'getWorktreeBinding') return (sourceId: string, hostId: string | null) => bounded.executeRaw<WorktreeBinding>(WORKTREE_BINDING_SQL, [sourceId, hostId]).then(([row]) => row ?? null);
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, LOOKUP_MS); });
  return Promise.race([Promise.resolve().then(() => read(bounded)), timedOut]).catch(() => null).finally(() => clearTimeout(timer));
}
const TRANSIENT_SQLSTATES = new Set(['40P01', '40001', '57014', '55P03']);

/**
 * GBRA-250: an untyped throw (a statement error, a TypeError) leaves the refresh where it stood, so a fenced or syncing row
 * resumes on the next run. The refusal names that row and carries the stack in `why`, so a failure seen once leaves a trace.
 * A database access error the classifier recognizes (connection refused, a missing table) is rethrown unchanged, so the CLI
 * keeps its own repair fix for it.
 */
async function unexpectedRefreshFailure(engine: BrainEngine, sourceId: string, opts: RefreshOptions, error: unknown): Promise<OperationError> {
  const thrown = error instanceof Error ? error : new Error(String(error));
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : null;
  const lookup = await boundedLookup(engine, async reads => {
    const binding = await getWorktreeBinding(reads, sourceId, existingHostIdFor(reads));
    return { active: binding ? await readActiveRefresh(reads, binding.worktree_id) : null };
  });
  const command = `gbrain sources refresh ${sourceId}${opts.dryRun ? ' --dry-run' : ''}${opts.abandon ? ' --abandon' : opts.resume ? ' --resume' : ''}`
    + `${opts.waitDrainMs !== undefined ? ` --wait-drain ${opts.waitDrainMs / 1000}` : ''}${opts.fetchTimeoutMs !== undefined ? ` --fetch-timeout-ms ${opts.fetchTimeoutMs}` : ''}`;
  const left = !lookup ? 'The refresh row could not be read, so a fenced or syncing refresh may still be active.'
    : lookup.active ? `Refresh ${lookup.active.id} stays ${lookup.active.state}${opts.abandon ? '.' : `, and the next gbrain sources refresh ${sourceId} resumes it.`}` : 'No refresh row was left active.';
  const failure = opError('internal_error', redact(`The refresh of source ${sourceId} failed unexpectedly: ${thrown.name}${code ? ` (${code})` : ''}: ${thrown.message}`),
    `${left} Run ${command} again; if it fails the same way, report this output (why holds the stack) with gbrain doctor --json.`,
    { why: redact(thrown.stack ?? `${thrown.name}: ${thrown.message}`) });
  if (code && TRANSIENT_SQLSTATES.has(code)) failure.retryable = true;
  return failure;
}

async function runRefresh(engine: BrainEngine, sourceId: string, opts: RefreshOptions, run?: RefreshRun): Promise<WorktreeRefreshResult> {
  const syncBudgetMs = await configuredMs(engine, opts.syncBudgetMs, 'GBRAIN_REFRESH_SYNC_BUDGET_MS', 'sources.refresh_sync_budget_ms', SYNC_BUDGET_MS);
  if (opts.resume || opts.abandon) return resumeOrAbandon(engine, sourceId, opts, syncBudgetMs, run);
  const fetchTimeoutMs = await configuredMs(engine, opts.fetchTimeoutMs, 'GBRAIN_REFRESH_FETCH_TIMEOUT_MS', 'sources.refresh_fetch_timeout_ms', 120_000, 2 ** 31 - 1);
  const waitDrainMs = await configuredMs(engine, opts.waitDrainMs, 'GBRAIN_REFRESH_DRAIN_WAIT_MS', 'sources.refresh_drain_wait_ms', 60_000);
  const recovered = opts.dryRun ? null : await adoptOrphanedRefresh(engine, sourceId, syncBudgetMs, run);
  if (recovered && recovered.status !== 'completed' && recovered.status !== 'abandoned') return recovered;
  const once = () => refreshOnce(engine, sourceId, opts, fetchTimeoutMs, waitDrainMs, syncBudgetMs, run);
  const tick = () => once().catch(error => {
    if (!(RETRY_IN_TICK in error)) throw error;
    return once().catch(again => {
      error.message += ` A retry in the same run was refused too (${again instanceof OperationError ? again.code : 'internal_error'}): ${redact(again instanceof Error ? again.message : String(again))}`;
      throw error;
    });
  });
  if (!recovered?.recovered) return tick();
  const { refresh_id, status, previous_holder } = recovered.recovered;
  const result = await tick().catch(async error => {
    // #7712: the recovery this run already made stays on record when its own refresh then refuses.
    if (error instanceof OperationError) error.message += ` Before that, this run finished orphaned refresh ${refresh_id} (${status}; previous holder: ${describeHolder(previous_holder)}).`;
    await replayRefusedFacts(engine, recovered.synced);
    throw error;
  });
  return { ...result, recovered: recovered.recovered };
}

async function refreshOnce(engine: BrainEngine, sourceId: string, opts: RefreshOptions, fetchTimeoutMs: number, waitDrainMs: number, syncBudgetMs: number, run?: RefreshRun): Promise<WorktreeRefreshResult> {
  let published: WorktreeRefreshResult['published'];
  return withGit<WorktreeRefreshResult>(async git => {
    const configured = opts.dryRun ? 'false' : await engine.getConfig(REFRESH_PUBLISH_DIVERGED_KEY);
    const publishDiverged = configured === null || configured === undefined || configured.trim() === '' ? 'default' : isTruthy(configured) ? 'explicit' : false;
    const plan = await timedPhase(run, 'precheck', () => precheck(engine, git, sourceId, fetchTimeoutMs, publishDiverged, run));
    published = plan.published;
    const base = { refresh_id: null, worktree_id: plan.binding.worktree_id, source_ids: plan.members, old_head: plan.oldHead,
      target_head: plan.targetHead, upstream_ref: plan.upstreamRef, preserved_uncommitted: plan.preserved, incoming_files: plan.incoming,
      ...(plan.published ? { published: plan.published } : {}) };
    if (opts.dryRun) return { ...base, status: 'dry_run', synced: [],
      next: plan.oldHead === plan.targetHead ? `Already at ${plan.upstreamRef}; nothing to fast-forward.` : `gbrain sources refresh ${sourceId}` };
    if (plan.oldHead === plan.targetHead) {
      const synced: RefreshMemberSync[] = [], blocked: RefreshSyncBlocked[] = [];
      const sync = await boundedMemberSync(syncBudgetMs, run);
      for (const [index, member] of plan.members.entries()) {
        await recordUpstreamObservation(engine, member);
        const commit = await lastCommit(engine, member);
        if (commit === plan.oldHead) { synced.push({ source_id: member, status: 'up_to_date', last_commit: plan.oldHead }); continue; }
        if (sync.spent()) { synced.push({ source_id: member, status: 'deferred', last_commit: commit }); continue; }
        try {
          const result = await sync.member(engine, member, plan.members.length - index);
          if (result.blocked) blocked.push(result.blocked);
          const after = await lastCommit(engine, member);
          synced.push({ source_id: member, status: result.status === 'partial' && after !== plan.oldHead ? 'deferred' : result.status, last_commit: after });
        } catch (error) {
          blocked.push({ source_id: member, code: error instanceof OperationError ? error.code : 'storage_error', message: redact(error instanceof Error ? error.message : String(error)),
            resume: `gbrain sync --source ${member} --no-pull` });
        }
      }
      const deferred = synced.some(member => member.status === 'deferred');
      return { ...base, status: blocked.length ? 'sync_blocked' : deferred ? 'sync_deferred' : 'already_current', synced, ...(blocked.length ? { sync_blocked: blocked, next: blocked.map(b => b.resume).join(' ; ') }
        : deferred ? { next: `gbrain sources refresh ${sourceId}` } : {}) };
    }
    const refreshLock = timedLock(run, await acquireNativeLock(refreshLockPath(plan.binding.worktree_id), { timeoutMs: 1000 }));
    if (!refreshLock) throw inProgress('Another process is refreshing this worktree right now.', sourceId);
    try {
      const principal = await topologyPrincipal(engine);
      const row = await fenceDraining(engine, sourceId, plan, principal);
      const config = consumerConfig(engine);
      // The owner keeps claiming what is already queued; this process may be that owner.
      startPersistenceConsumer(engine, config);
      const deadline = performance.now() + waitDrainMs;
      for (;;) {
        const counts = await drainCounts(engine, row.worktree_id);
        if (counts.requests + counts.effects + counts.recovery === 0) break;
        if (performance.now() >= deadline) {
          await abort(engine, row, ['draining'], refusal('refresh_drain_timeout',
            `The worktree queue did not drain within ${waitDrainMs} ms (${counts.requests} request(s), ${counts.effects} checkout effect(s), ${counts.recovery} recovery record(s) pending); the fence was lifted and nothing moved.`,
            `Retry gbrain sources refresh ${sourceId}, or wait longer: gbrain sources refresh ${sourceId} --wait-drain ${Math.ceil(Math.max(waitDrainMs * 2, 120_000) / 1000)}. Inspect the queue with gbrain sources writer status ${sourceId} --json.`), { counts });
        }
        await new Promise(resolve => setTimeout(resolve, DRAIN_POLL_MS));
      }
      notePhase(run, 'drain', performance.now() - deadline + waitDrainMs);
      await opts.hooks?.boundary?.('drained', row);
      let unlocked = false;
      try {
        const merged = await timedPhase(run, 'merge', () => fenceAndMerge(engine, git, sourceId, plan, row, () => { unlocked = true; }, opts.hooks));
        await opts.hooks?.boundary?.('syncing', merged);
        const sync = await syncMembers(engine, git, merged, plan.root, syncBudgetMs, opts.hooks, run);
        return { ...finished(await readRefresh(engine, row.id), sync, plan.preserved), ...(plan.published ? { published: plan.published } : {}) };
      } finally { if (unlocked) await retryIndexLockParks(engine, row.worktree_id); }
    } finally { await refreshLock.release(); }
  }).catch(error => { throw notePublished(error, published); });
}

/** Step 2: native topology + worktree locks, then one transaction inserting the `draining` row. */
async function fenceDraining(engine: BrainEngine, sourceId: string, plan: Plan, principal: string): Promise<WorktreeRefreshRow> {
  return withTopologyLocks(engine, sourceId, async bindings => engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','5s',true)");
    await lockTopologyPrincipal(tx, principal);
    const sources = await lockTopologyRows(tx, sourceId, bindings);
    const current = bindings.find(binding => binding.worktree_id === plan.binding.worktree_id);
    if (!current || String(current.owner_epoch) !== String(plan.binding.owner_epoch) || String(current.topology_generation) !== String(plan.binding.topology_generation)
      || sources.join(',') !== plan.members.join(',')) {
      throw refusal('refresh_source_changed', 'The worktree ownership or source membership changed after the refresh precheck; nothing moved.', `Retry gbrain sources refresh ${sourceId}`);
    }
    const [row] = await tx.executeRaw<WorktreeRefreshRow>(`INSERT INTO persistence_worktree_refreshes
      (worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref,preserved_uncommitted,outcome,barrier_sequence)
      VALUES($1::uuid,$2::text[],$3::uuid,$4,$5,'draining',$6,$7,$8,$9::text[],$10::text::jsonb,(SELECT max(sequence) FROM persistence_requests)) RETURNING *`,
    [plan.binding.worktree_id, plan.members, principal, String(current.owner_epoch), String(current.topology_generation),
      plan.oldHead, plan.targetHead, plan.upstreamRef, plan.preserved, JSON.stringify({ holder: refreshHolder(engine) })]);
    return row;
  })).catch(async error => {
    if ((error as { code?: string }).code === '23505' && !classifyOriginUniqueViolation(error)) throw inProgress('Another refresh of this worktree started first.', sourceId);
    if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) throw await lockTimeoutRefusal(engine, sourceId);
    throw error;
  });
}

const LOCK_NOT_AVAILABLE = '55P03';
/**
 * GBRA-250: a fence transaction that waited past its lock_timeout for a row another transaction holds (Postgres 55P03) is a
 * typed refusal naming the oldest open transactions that hold locks on the fenced tables (candidates: pg_locks cannot show
 * which row each one holds), instead of an untyped internal_error.
 */
async function lockTimeoutRefusal(engine: BrainEngine, sourceId: string, refreshId?: string): Promise<OperationError> {
  const holders = engine.kind !== 'postgres' ? [] : await boundedLookup(engine, reads => reads.executeRaw<{ pid: number; application_name: string; state: string | null; open_seconds: number }>(
    `SELECT a.pid, a.application_name, a.state, extract(epoch FROM now() - a.xact_start)::int AS open_seconds
       FROM pg_stat_activity a
      WHERE a.pid <> pg_backend_pid() AND a.xact_start IS NOT NULL AND a.datname = current_database()
        AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.granted AND l.mode <> 'AccessShareLock'
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.relation IN ('persistence_brain'::regclass, 'persistence_worktrees'::regclass, 'sources'::regclass, 'persistence_worktree_refreshes'::regclass))
      ORDER BY a.xact_start LIMIT 5`));
  const error = refusal('refresh_lock_timeout', `The refresh fence of source ${sourceId} waited past its 5 s lock timeout for a brain, worktree, source or refresh row another database transaction holds; nothing moved.`,
    `Retry gbrain sources refresh ${sourceId}. If it repeats, a transaction holding one of those rows is stuck: why lists the oldest candidates, which may not include it, so confirm the blocker on the brain host before ending any transaction.`, refreshId);
  error.why = holders === null ? 'The lookup of open transactions holding those rows failed or took longer than 3 s.'
    : holders.length ? redact(`The oldest open transactions holding locks on those tables, at most five; the one blocking the fence may not be listed: ${holders.map(h => `pid ${h.pid} (${h.application_name || 'no application name'}, ${h.state ?? 'unknown state'}, open ${h.open_seconds} s)`).join('; ')}`)
    : 'No open transaction holding a lock on those tables was visible to this database role.';
  return error;
}

/** A fence transaction past its lock timeout; fenceAndMerge builds the refusal after the native locks are released. */
class FenceLockTimeout extends Error {}

/** Steps 3-5 under the worktree native lock: recheck drained, fence, verify HEAD, ff-only merge, bookkeeping. */
async function fenceAndMerge(engine: BrainEngine, git: Git, sourceId: string, plan: Plan, row: WorktreeRefreshRow, unlocked: () => void, hooks?: RefreshHooks): Promise<WorktreeRefreshRow> {
  let fenced: WorktreeRefreshRow;
  try {
    fenced = await withTopologyLocks(engine, sourceId, async (bindings, writerLocks) => {
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','5s',true)");
        const sources = await lockTopologyRows(tx, sourceId, bindings, row.id);
        const current = bindings.find(binding => binding.worktree_id === row.worktree_id);
        if (!current || String(current.owner_epoch) !== String(row.owner_epoch) || String(current.topology_generation) !== String(row.topology_generation)
          || sources.join(',') !== row.source_ids.join(',')) {
          throw refusal('refresh_source_changed', 'The worktree ownership or source membership changed while the refresh drained; nothing moved.', `Retry gbrain sources refresh ${sourceId}`, row.id);
        }
        const counts = await drainCounts(tx, row.worktree_id);
        if (counts.requests + counts.effects + counts.recovery > 0) throw retryInTick(refusal('refresh_source_changed',
          `Work reached the worktree after the drain check (${counts.requests} request(s), ${counts.effects} checkout effect(s), ${counts.recovery} recovery record(s)); nothing moved.`,
          `Retry gbrain sources refresh ${sourceId}`, row.id));
        if (!await transition(tx, row, ['draining'], 'fenced', { merge_started: false })) throw refusal('refresh_source_changed', 'The refresh record was moved by recovery while draining.', `gbrain sources refresh ${sourceId} --resume`, row.id);
      }).catch(error => { throw (error as { code?: string }).code === LOCK_NOT_AVAILABLE ? new FenceLockTimeout() : error; });
      let current = await readRefresh(engine, row.id);
      await hooks?.boundary?.('fenced', current);
      // #8117: `gbrain git commit-push` serializes on the checkout's commit lock, not on the refresh fence, so the HEAD check
      // through the merge runs under that lock too: a door commit can neither move HEAD nor hold .git/index.lock in between.
      const { acquireCommitLockAsync } = await import('../git/commit-push.ts');
      const commitLock = await acquireCommitLockAsync(plan.root).catch(error => abort(engine, current, ['fenced'], error instanceof OperationError ? error
        : opError('commit_lock_busy', `The checkout's commit lock could not be taken (${error instanceof Error ? error.message : String(error)}); nothing moved.`, `Retry gbrain sources refresh ${sourceId}.`, { retryable: true })));
      try {
        const head = await headOf(git, plan.root);
        const replanned = head !== row.old_head && head !== null ? await replanOnOwnCommits(engine, git, plan.root, current, head) : null;
        if (replanned) row = current = replanned;
        if (head !== row.old_head) {
          if (head === null) throw await markRecoveryRequired(engine, current, head, plan.root);
          await abort(engine, current, ['fenced'], retryInTick(refusal('refresh_source_changed',
            `The checkout HEAD moved from ${row.old_head} to ${head} after the precheck (${await ownCommits(git, plan.root, row.old_head, head) ? OWN_COMMITS : 'a commit or checkout gbrain did not make'}); nothing was merged.`, `Retry gbrain sources refresh ${sourceId}`)));
        }
        const dirt = await dirtyOverlap(git, plan.root, row.old_head, row.target_head);
        if (dirt.overlap.length) await abort(engine, current, ['fenced'], dirtyRefusal(sourceId, dirt.overlap));
        // #14114: the merge writes the files first and moves the branch last, so a branch lock is met before it.
        if (await clearCheckoutLocks(plan.root, writerLocks.get(row.worktree_id)!).catch(error => {
          if (!(error instanceof OperationError)) throw error;
          return abort(engine, current, ['fenced'], opError(error.code === 'git_index_locked' ? 'git_index_locked' : 'git_index_stale', `${error.message} Nothing moved.`, error.detail ? `If no git command is running in that checkout, remove ${error.detail}, then retry gbrain sources refresh ${sourceId}.`
            : `Retry gbrain sources refresh ${sourceId} once the other git exits.`, { detail: error.detail, fix: error.fix, retryable: error.code === 'git_index_locked' }));
        })) unlocked();
        const settle = await (async () => startMove(plan.root, row.target_head))().catch(error => abort(engine, current, ['fenced'], error));
        // GST-1623: the merge runs only when this marked the row; a row recovery moved off `fenced` meanwhile is not merged over.
        const marked = await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
          return tx.executeRaw<{ id: string }>(`UPDATE persistence_worktree_refreshes SET outcome=outcome||jsonb_build_object('merge_started',true,'merge_started_at',$2::bigint),updated_at=now() WHERE id=$1::uuid AND state='fenced' RETURNING id`, [row.id, Date.now()]);
        }).catch(error => { settle(); throw error; });
        if (!marked.length) settle();
        if (!marked.length) throw refusal('refresh_source_changed', 'The refresh record was moved by recovery before the merge; nothing was merged.', `gbrain sources refresh ${sourceId} --resume`, row.id);
        const move = () => git(['-C', plan.root, ...FAST_FORWARD, '--no-edit', '--quiet', row.target_head], 120_000);
        const done = await inTurns(holdMovedPages(plan.root, row.target_head));
        let merge: Awaited<ReturnType<typeof move>>, after: string | null, unfinished: Unfinished | null = null;
        try {
          merge = await move();
          after = await headOf(git, plan.root);
          for (let attempt = 1; attempt < INDEX_LOCK_ATTEMPTS && merge.code !== 0 && after === row.old_head && INDEX_LOCKED.test(merge.stderr); attempt++) {
            await new Promise(resolve => setTimeout(resolve, INDEX_LOCK_RETRY_MS * attempt));
            merge = await move();
            after = await headOf(git, plan.root);
          }
          const undo = merge.code !== 0 && after === row.old_head ? adoptSameContent(plan.root, merge.stderr, row.target_head) : null;
          if (undo) {
            merge = await move();
            after = await headOf(git, plan.root);
            if (merge.code !== 0 && after === row.old_head) undo();
          }
        } finally { try { unfinished = settle(); } finally { await inTurns(done()); } }
        if (merge.code !== 0 || after !== row.target_head) {
          const refused = merge.stderr.trim().split('\n')[0] || `exit ${merge.code}`;
          if (after === row.old_head && INDEX_LOCKED.test(merge.stderr)) await abort(engine, current, ['fenced'], opError('git_index_locked',
            `git merge --ff-only could not take the checkout's index lock (${refused}); HEAD is unchanged at ${row.old_head}.`,
            `A git process outside gbrain's commit lock holds .git/index.lock. Retry gbrain sources refresh ${sourceId} once it exits; nothing moved.`, { retryable: true }));
          const blocked = after === row.old_head ? blockedFiles(plan.root, merge.stderr, row.target_head) : null;
          if (blocked) await abort(engine, current, ['fenced'], dirtyRefusal(sourceId, [...blocked.local_only, ...blocked.edited]));
          if (unfinished) await abort(engine, current, ['fenced'], opError('storage_error', `git merge --ff-only failed (${refused}); HEAD is unchanged at ${row.old_head}. ${unfinished.message}`,
            `Fix what Git names (make room on the disk, or make the attachment's download work), then retry gbrain sources refresh ${sourceId}. There is nothing to commit or discard.`));
          if (after === row.old_head) await abort(engine, current, ['fenced'], refusal('refresh_dirty',
            `git merge --ff-only refused (${refused}); HEAD is unchanged at ${row.old_head}.`,
            `Commit or discard the paths git names (check gbrain sources writer status ${sourceId} --json for pending git effects), then retry gbrain sources refresh ${sourceId}.`));
          // GST-1674: a plain-git commit (which takes no commit lock) can land on old_head between the HEAD check and the merge; git
          // then refuses the fast-forward and HEAD holds only that commit, so nothing was merged and the refresh aborts and retries.
          if (merge.code !== 0 && after !== null && await ancestry(git, plan.root, row.old_head, after) === true
            && await ancestry(git, plan.root, row.target_head, after) === false) {
            await abort(engine, current, ['fenced'], retryInTick(refusal('refresh_source_changed',
              `The checkout HEAD moved from ${row.old_head} to ${after} right before the merge (${await ownCommits(git, plan.root, row.old_head, after) ? OWN_COMMITS : 'a commit gbrain did not make'}); git refused the fast-forward and nothing was merged.`, `Retry gbrain sources refresh ${sourceId}`)));
          }
          // GBEV-44 seed 355: a plain-git commit can land on the target between the merge and this read; the merge happened, so record it.
          const landedOnTarget = merge.code === 0 && after !== null && await ancestry(git, plan.root, row.target_head, after) === true
            && !await memberOutsideHead(engine, git, plan.root, current, after);
          if (!landedOnTarget) throw await markRecoveryRequired(engine, current, after, plan.root);
        }
      } finally { await commitLock.release(); }
      await hooks?.boundary?.('merged', current);
      await bookkeeping(engine, current);
      return readRefresh(engine, row.id);
    }, undefined, 30_000);
  } catch (thrown) {
    const error = thrown instanceof FenceLockTimeout ? await lockTimeoutRefusal(engine, sourceId, row.id) : thrown;
    const stored = await readRefresh(engine, row.id);
    if (stored.state === 'draining' && error instanceof OperationError) {
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('lock_timeout','5s',true)");
        await transition(tx, stored, ['draining'], 'aborted', refusalOutcome(error));
      }).catch(abortError => {
        if ((abortError as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw abortError;
        error.message = `${error.message} Refresh ${row.id} stays draining, and the next gbrain sources refresh ${sourceId} resumes it.`;
      });
      error.detail ??= `refresh_id=${row.id}`;
    }
    throw error;
  }
  return fenced;
}

async function hostRoot(engine: BrainEngine, worktreeId: string, hostId = hostIdFor(engine)): Promise<string | null> {
  const [row] = await engine.executeRaw<{ local_path: string | null }>(
    'SELECT local_path FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid', [worktreeId, hostId]);
  return row?.local_path ?? null;
}

/**
 * Section 1.5: deterministic, bounded convergence of one interrupted refresh.
 * The caller holds the refresh lock. Returns the row after the step.
 */
async function recoverOne(engine: BrainEngine, git: Git, row: WorktreeRefreshRow, root: string, unattended = false): Promise<WorktreeRefreshRow> {
  const head = await headOf(git, root);
  if (head === null && unattended && row.state !== 'draining') throw inProgress(`Refresh ${row.id} is orphaned, but the checkout HEAD could not be read, so it stays ${row.state}; once git can read HEAD again, the next refresh retries it.`, row.source_ids[0], row.id);
  if (row.state === 'draining') {
    await engine.transaction(tx => transition(tx, row, ['draining'], 'aborted', { refusal: { code: 'refresh_interrupted', cause: 'The refreshing process stopped while draining; no merge was started.' } }));
  } else if (row.state === 'fenced' && head === row.old_head) {
    await engine.transaction(tx => transition(tx, row, ['fenced'], 'aborted', { refusal: { code: 'refresh_interrupted', cause: 'The refreshing process stopped before merging; HEAD is unchanged.' } }));
  } else if (await movedBeforeMerge(engine, git, root, row, head)) {
    const by = await ownCommits(git, root, row.old_head, head!) ? OWN_COMMITS : 'a commit or checkout gbrain did not make';
    const cause = `The refreshing process stopped before merging; HEAD moved from ${row.old_head} to ${head} (${by}) and nothing was merged.`;
    await engine.transaction(tx => transition(tx, row, ['fenced'], 'aborted', { refusal: { code: 'refresh_interrupted', cause }, observed_head: head }));
  } else if (await refusedBeforeAbort(engine, git, root, row, head)) {
    const by = await ownCommits(git, root, row.old_head, head!) ? OWN_COMMITS : 'a commit gbrain did not make';
    const cause = `The refreshing process stopped at its merge: HEAD moved from ${row.old_head} to ${head} (${by}) right before it, so git refused the fast-forward (or never ran it), and nothing was merged.`;
    await engine.transaction(tx => transition(tx, row, ['fenced'], 'aborted', { refusal: { code: 'refresh_interrupted', cause }, observed_head: head }));
  } else if (['fenced', 'merged', 'recovery_required'].includes(row.state) && await adoptsHead(engine, git, root, row, head)) {
    await bookkeeping(engine, row);
  } else if (row.state === 'syncing' && head !== null && (head === row.target_head || await isAncestor(git, root, row.target_head, head)) && !await leavesSaveBehind(git, root, row, head)) {
    // stays syncing; the member syncs run from --resume or any later cycle sync.
  } else if (row.state !== 'recovery_required') {
    await markRecoveryRequired(engine, row, head, root);
  }
  return readRefresh(engine, row.id);
}

/**
 * Orphaned `syncing` rows the scan could not complete, keyed by refresh id, with the member `last_commit`s it saw and when: one whose
 * members lag behind the target, or whose HEAD is not the target or a descendant of it (#7731). The scan re-checks it once a member moves,
 * or after LAGGING_RECHECK_MS (a git failure reads as lagging, so a cached verdict never outlives a transient one). Each scan drops the
 * ids it no longer lists, so a long-lived owner keeps no entry for a refresh that settled.
 */
const laggingSyncing = new Map<string, { commits: string; at: number }>();
const LAGGING_RECHECK_MS = 60_000;
/** #7731: when the scan last logged that an orphan's checkout HEAD is unreadable, so it says so once in a while instead of every tick. */
const unreadableHeadLogged = new Map<string, number>();
const UNREADABLE_HEAD_LOG_MS = 15 * 60_000;
/** @internal tests only: how many refresh ids the owner scan's caches hold. */
export const _refreshScanCacheSizeForTests = () => laggingSyncing.size + unreadableHeadLogged.size;

/**
 * Owner recovery (the consumer's topology scan): every interrupted refresh on
 * this host's worktrees whose refreshing process has exited (its refresh lock
 * is free) is converged one step, so the scan finds nothing on the next tick.
 * Member syncs are not run here. #7679: an orphaned `syncing` row whose members
 * all synced to the target or a descendant of it (a later cycle sync caught
 * them up) and whose HEAD is still at the target is completed here (a lagging one is re-checked after a member moves or a minute passes); one whose members lag is finished by the next
 * plain `gbrain sources refresh`, which runs the `--resume` path, or by `--resume`. #7712: member progress is checked before the refresh
 * lock is taken, so a lagging row never holds it.
 */
export async function resumeWorktreeRefreshes(engine: BrainEngine, opts: { hostId?: string } = {}): Promise<number> {
  const host = opts.hostId ?? hostIdFor(engine);
  const budgetMs = await configuredMs(engine, undefined, 'GBRAIN_REFRESH_SYNC_BUDGET_MS', 'sources.refresh_sync_budget_ms', SYNC_BUDGET_MS).catch(() => SYNC_BUDGET_MS);
  // #9649: a syncing row that has not moved for a whole sync budget is listed even while its members lag (completeSyncedOrphan).
  const rows = await engine.executeRaw<WorktreeRefreshRow & { stale: boolean }>(`SELECT f.*,f.updated_at<now()-($2::double precision*interval '1 millisecond') AS stale FROM persistence_worktree_refreshes f
    JOIN persistence_worktrees w ON w.id=f.worktree_id WHERE w.owner_host_id=$1::uuid AND f.state IN ('draining','fenced','merged','syncing') AND (f.state<>'syncing'
      OR f.updated_at<now()-($2::double precision*interval '1 millisecond') OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=ANY(f.source_ids) AND (s.last_commit IS NULL OR s.last_commit=f.old_head)))
    ORDER BY f.state='syncing', f.created_at LIMIT 16`, [host, budgetMs]);
  const listed = new Set(rows.map(row => row.id));
  for (const cache of [laggingSyncing, unreadableHeadLogged]) for (const id of cache.keys()) if (!listed.has(id)) cache.delete(id);
  let moved = 0;
  for (const row of rows) {
    const root = await hostRoot(engine, row.worktree_id, host);
    if (!root) continue;
    const commits = row.state === 'syncing' ? (await engine.executeRaw<{ last_commit: string | null }>(
      'SELECT last_commit FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [row.source_ids])).map(source => source.last_commit ?? '').join(',') : null;
    const lagging = commits === null || row.stale ? undefined : laggingSyncing.get(row.id);
    if (lagging?.commits === commits && Date.now() - lagging.at < LAGGING_RECHECK_MS) continue;
    try {
      await withGit(async git => {
        if (commits !== null && !row.stale && !await membersAtTarget(engine, git, row, root)) { laggingSyncing.set(row.id, { commits, at: Date.now() }); return; }
        const lock = await tryAcquireNativeLock(refreshLockPath(row.worktree_id));
        if (!lock) return;
        try {
          const after = await withTopologyLocks(engine, row.source_ids[0], async () => {
            const current = await readRefresh(engine, row.id);
            return current.state === 'syncing' ? completeSyncedOrphan(engine, git, current, root, row.stale ? budgetMs : null) : recoverOne(engine, git, current, root, true);
          }, undefined, 0);
          if (after.state !== row.state) moved++;
          else if (commits !== null) laggingSyncing.set(row.id, { commits, at: Date.now() });
        } finally { await lock.release(); }
      });
    } catch (error) {
      if (error instanceof OperationError && error.code === 'refresh_in_progress' && row.state !== 'draining') {
        // #7731: recoverOne refuses an unattended step on an unreadable HEAD; the fence stays, so say so now and then, not on every tick.
        const logged = unreadableHeadLogged.get(row.id);
        if (logged === undefined || Date.now() - logged >= UNREADABLE_HEAD_LOG_MS) {
          unreadableHeadLogged.set(row.id, Date.now());
          console.error(`[gbrain] worktree refresh ${row.id} (${row.source_ids.join(', ')}) is orphaned in ${row.state}, but git cannot read the checkout HEAD in ${root}, so the owner's topology scan leaves it${row.state === 'syncing' ? '' : ' and writes to its sources stay refused'}. Check git -C ${q(root)} status, then gbrain sources refresh ${row.source_ids[0]} --resume.`);
        }
        continue;
      }
      // GBRA-130 A-34: one refresh's unexpected failure leaves that row for the next topology scan and never stops the others or the scan.
      if (!(error instanceof OperationError && ['write_pending', 'recovery_required', 'owner_marker_missing', 'refresh_recovery_required', 'owner_unavailable'].includes(error.code))) {
        console.error(`[gbrain] worktree refresh ${row.id} (${row.source_ids.join(', ')}) did not converge in the owner's topology scan (${String((error as { code?: unknown } | null)?.code ?? (error as Error)?.name ?? 'error')}); it stays ${row.state} and the owner's next topology scan retries it. Check it with gbrain sources writer status ${row.source_ids[0]}.`);
      }
    }
  }
  return moved;
}

/**
 * #7679: an orphaned `syncing` row completes once every member's `last_commit` reached the target (or a descendant) and the
 * checkout HEAD is still the target or a descendant of it; otherwise it is left as it is (an unrelated or unreadable HEAD
 * waits for an attended --resume, which names both ways out; so does one that leaves a saved page without its file).
 */
async function completeSyncedOrphan(engine: BrainEngine, git: Git, row: WorktreeRefreshRow, root: string, staleAfterMs: number | null = null): Promise<WorktreeRefreshRow> {
  const synced = await membersAtTarget(engine, git, row, root);
  if (!synced && staleAfterMs === null) return row;
  const head = await headOf(git, root);
  if (head === null || (head !== row.target_head && !await isAncestor(git, root, row.target_head, head)) || await leavesSaveBehind(git, root, row, head)) return row;
  // #9649: its process is gone (the caller holds its lock) and the row has not moved for a whole sync budget, so it completes as a run whose
  // budget ran out with members behind does (#8072): the checkout is at the target and each lagging member's next sync imports it.
  const members = synced ?? await Promise.all(row.source_ids.map(async source_id => {
    const last_commit = await lastCommit(engine, source_id);
    return { source_id, last_commit, status: await reachedTarget(git, root, row, last_commit) ? 'up_to_date' : 'deferred' };
  }));
  await engine.transaction(tx => transition(tx, row, ['syncing'], 'completed', synced ? { synced, completed_by: 'owner_recovery' } : { synced: members,
    sync_deferred: members.filter(member => member.status === 'deferred').map(member => member.source_id), completed_by: 'owner_reclaim', reclaimed: { idle_limit_ms: staleAfterMs } }));
  return readRefresh(engine, row.id);
}

/** Every member's sync at the target (or a descendant), or null while one lags. Read-only, so the scan checks it before taking any topology lock. */
async function membersAtTarget(engine: BrainEngine, git: Git, row: WorktreeRefreshRow, root: string): Promise<RefreshMemberSync[] | null> {
  const synced: RefreshMemberSync[] = [];
  for (const sourceId of row.source_ids) {
    const commit = await lastCommit(engine, sourceId);
    if (!await reachedTarget(git, root, row, commit)) return null;
    synced.push({ source_id: sourceId, status: 'up_to_date', last_commit: commit });
  }
  return synced;
}

/**
 * GST-1465: runs `work` holding every member's drain lease, so no sync pass is in flight while --abandon checks the members and lifts the
 * fence; a pass that pinned the target while the row was syncing would otherwise import or stamp it after the fence lifts. A lease a live
 * pass holds refuses sync_drain_lease_held and changes nothing; an expired one is taken over, which fences its holder's later writes out.
 */
async function underMemberLeases<T>(engine: BrainEngine, row: WorktreeRefreshRow, work: () => Promise<T>, members: string[] = row.source_ids): Promise<T> {
  const [member, ...rest] = members;
  if (!member) return work();
  const [{ withDrainLease, readDrainHolder }, { LockUnavailableError, syncLockId }] = await Promise.all([import('./sync-lease.ts'), import('../db-lock.ts')]);
  const held = async (how: string) => {
    const holder = await readDrainHolder(engine, member).catch(() => null);
    const error = refusal('sync_drain_lease_held', `Refresh ${row.id} was not abandoned: ${how} (${holder ? `${holder.kind} pid ${holder.pid ?? 'unknown'} on ${holder.host ?? 'an unknown host'}` : 'holder unknown'}), and a pass in flight may still import or stamp the commit it pinned, so lifting the fence now could leave the database ahead of git. Nothing was changed.`,
      `Wait for that sync pass to finish (gbrain sources writer status --source ${member} --json shows its drain lease holder), then retry gbrain sources refresh ${row.source_ids[0]} --abandon.`, row.id);
    error.fix = writerStatusFix(`Shows who holds ${member}'s drain lease, read-only; once that pass ends, gbrain sources refresh ${row.source_ids[0]} --abandon checks the members again.`, member);
    return error;
  };
  const box: { done: boolean; value?: T } = { done: false };
  try {
    await withDrainLease(engine, member, { holder: { kind: 'refresh', id: row.id }, remote: false }, async () => {
      box.value = await underMemberLeases(engine, row, work, rest);
      box.done = true;
      return { status: 'up_to_date' } as SyncResult;
    });
  } catch (error) {
    if (!(error instanceof LockUnavailableError) || error.lockId !== syncLockId(member)) throw error;
    throw await held(`a sync pass of ${member} holds its drain lease`);
  }
  if (!box.done) throw await held(`${member}'s drain lease moved to another process while the members were checked`);
  return box.value as T;
}

async function resumeOrAbandon(engine: BrainEngine, sourceId: string, opts: RefreshOptions, syncBudgetMs: number, run?: RefreshRun): Promise<WorktreeRefreshResult> {
  const binding = await getWorktreeBinding(engine, sourceId, existingHostIdFor(engine));
  if (!await managedPersistenceEnabled(engine) || !binding) throw refusal('refresh_not_managed',
    `Source ${sourceId} has no claimed canonical worktree on a managed brain, so there is no refresh to resume.`, `gbrain sync --source ${sourceId}`);
  assertRefreshOwner(engine, binding, sourceId, 'resume its refresh');
  const root = binding.local_path;
  const active = await readActiveRefresh(engine, binding.worktree_id);
  const empty: WorktreeRefreshResult = { status: 'nothing_to_resume', refresh_id: null, worktree_id: binding.worktree_id, source_ids: [sourceId],
    old_head: null, target_head: null, upstream_ref: null, preserved_uncommitted: [], synced: [], next: `gbrain sources refresh ${sourceId}` };
  if (!active) return empty;
  const lock = timedLock(run, await acquireNativeLock(refreshLockPath(binding.worktree_id), { timeoutMs: 1000 }).catch(() => null as NativeLockHandle | null));
  if (!lock) throw inProgress(`Refresh ${active.id} is still running in another process (${describeHolder(holderOf(active))}).`, sourceId, active.id);
  try {
    return await withGit(async git => {
      const head = await headOf(git, root);
      if (opts.abandon) {
        const row = await readRefresh(engine, active.id);
        if (row.state === 'syncing') throw refusal('refresh_in_progress', 'The checkout already holds the upstream commit; abandoning now would leave files ahead of the database.',
          `gbrain sources refresh ${sourceId} --resume`, row.id);
        if (row.state !== 'draining' && head !== row.old_head && !await movedBeforeMerge(engine, git, root, row, head) && !await refusedBeforeAbort(engine, git, root, row, head)) {
          if (await adoptsHead(engine, git, root, row, head)) throw refusal('refresh_in_progress', head === row.target_head ? `The checkout is at the refresh target ${row.target_head}; finish it instead of abandoning.`
            : `The checkout HEAD ${head} descends from the refresh target ${row.target_head}, so --resume records the merge and finishes the refresh; finish it instead of abandoning.`,
          `gbrain sources refresh ${sourceId} --resume`, row.id);
          if (head !== row.target_head) throw await markRecoveryRequired(engine, row, head, root);
          throw await membersSyncedRefusal(engine, row, root, await membersPastStart(engine, row, root), `Refresh ${row.id} was not abandoned: the checkout is at the refresh target ${row.target_head}, but a member synced a commit it does not hold, so --resume cannot finish it there either. Nothing was changed.`);
        }
        const abandon = async (): Promise<WorktreeRefreshResult> => {
          const moved = row.state === 'recovery_required' ? await membersPastStart(engine, row, root) : [];
          if (moved.length) throw await membersSyncedRefusal(engine, row, root, moved, `Refresh ${row.id} was not abandoned: the checkout is back at the pre-refresh commit ${row.old_head}, but ${moved.join(', ')} already synced past it, so lifting the fence would leave those pages ahead of git or let the next sync soft-delete what that sync added. Nothing was changed.`);
          await engine.transaction(tx => transition(tx, row, ['draining', 'fenced', 'merged', 'recovery_required'], 'aborted',
            { refusal: { code: 'refresh_abandoned', cause: `The operator abandoned the refresh with HEAD at ${head}.` } }));
          return { ...empty, status: 'abandoned', refresh_id: row.id, source_ids: row.source_ids, old_head: row.old_head, target_head: row.target_head,
            upstream_ref: row.upstream_ref, preserved_uncommitted: row.preserved_uncommitted, next: `gbrain sources refresh ${sourceId}` };
        };
        // GST-1465: a syncing row's members may have a pass in flight; the check and the abort hold every member's drain lease.
        return row.state === 'recovery_required' ? withTopologyLocks(engine, sourceId, () => underMemberLeases(engine, row, abandon), undefined, 30_000) : abandon();
      }
      return resumeHeld(engine, git, sourceId, active.id, root, head, empty, syncBudgetMs, false, run);
    });
  } finally { await lock.release(); }
}

/**
 * `--resume` under the refresh lock the caller holds: one recovery step, then the member syncs of a `syncing` row.
 * #7679: the caller becomes the row's holder; `previous_holder` keeps the first holder replaced (the refresher that died), so a refused --resume never hides it.
 */
async function resumeHeld(engine: BrainEngine, git: Git, sourceId: string, refreshId: string, root: string, head: string | null, empty: WorktreeRefreshResult, syncBudgetMs: number, unattended = false, run?: RefreshRun): Promise<WorktreeRefreshResult> {
  await engine.executeRaw(`UPDATE persistence_worktree_refreshes SET outcome=outcome||jsonb_build_object('holder',$2::text::jsonb,'previous_holder',COALESCE(outcome->'previous_holder',outcome->'holder'))
    WHERE id=$1::uuid AND state IN ${ACTIVE_REFRESH_STATES_SQL}`, [refreshId, JSON.stringify(refreshHolder(engine))]);
  const recover = () => withTopologyLocks(engine, sourceId, async () => recoverOne(engine, git, await readRefresh(engine, refreshId), root, unattended), undefined, 30_000);
  const deadline = performance.now() + IN_FLIGHT_WAIT_MS;
  let stepped: WorktreeRefreshRow | null = null;
  while (!stepped) {
    try { stepped = await recover(); }
    catch (error) {
      if (!(error instanceof WorkInFlight)) throw error;
      startPersistenceConsumer(engine, consumerConfig(engine));
      const { worktree_id } = await readRefresh(engine, refreshId);
      // Waited for without the worktree lock, which that work needs to finish.
      do {
        if (performance.now() >= deadline) throw inProgress(`The checkout HEAD left the commit refresh ${refreshId} merged, and saves or Git work on the checkout did not pause within ${IN_FLIGHT_WAIT_MS / 1000} s, so nothing was changed. Retry gbrain sources refresh ${sourceId} --resume.`, sourceId, refreshId);
        await new Promise(resolve => setTimeout(resolve, DRAIN_POLL_MS));
      } while (workInFlight(await drainCounts(engine, worktree_id)));
    }
  }
  let row = stepped;
  if (row.state === 'recovery_required' && head !== null) {
    const moved = await membersPastStart(engine, row, root);
    if (moved.length) throw await membersSyncedRefusal(engine, row, root, moved, head === row.old_head
      ? `The checkout is back at the pre-refresh commit ${row.old_head}, but ${moved.join(', ')} already synced past it, so --resume cannot finish refresh ${row.id} from here and --abandon would let the next sync soft-delete the pages that sync added.`
      : `The checkout HEAD ${head} does not hold every commit ${moved.join(', ')} synced past the pre-refresh commit ${row.old_head}, so --resume cannot finish refresh ${row.id} there.`);
    if (head === row.old_head) throw refusal('refresh_recovery_required',
      `The checkout is back at the pre-refresh commit ${row.old_head}; nothing remains to resume.`, `gbrain sources refresh ${sourceId} --abandon`, row.id);
  }
  if (row.state === 'recovery_required') {
    const stored = (row.outcome.refusal ?? {}) as { cause?: string; fix?: string };
    throw refusal('refresh_recovery_required', stored.cause ?? 'The refresh could not verify the checkout HEAD.',
      stored.fix ?? `gbrain sources writer status ${sourceId}, then gbrain sources refresh ${sourceId} --resume`, row.id);
  }
  const recovered = { refresh_id: row.id, state: row.state, previous_holder: (row.outcome.previous_holder as RefreshHolder | null | undefined) ?? null };
  if (row.state !== 'syncing') return { ...empty, status: 'abandoned', refresh_id: row.id, source_ids: row.source_ids, old_head: row.old_head,
    target_head: row.target_head, upstream_ref: row.upstream_ref,
    recovered: { ...recovered, status: 'abandoned' } };
  startPersistenceConsumer(engine, consumerConfig(engine));
  const sync = await syncMembers(engine, git, row, root, syncBudgetMs, undefined, run);
  row = await readRefresh(engine, row.id);
  const result = finished(row, sync);
  return { ...result, recovered: { ...recovered, state: row.state, status: result.status } };
}

/**
 * #7679: a plain `gbrain sources refresh` that finds an active refresh whose lock no process holds (its refresher died,
 * for example a container replaced mid-refresh) finishes it through the `--resume` path instead of refusing
 * `refresh_in_progress` on every scheduled run. Returns null when there is nothing to adopt: no active row, a
 * `recovery_required` row (the user decides how to reset), publication or topology recovery pending on the worktree,
 * a live holder (the lock stays busy for a second), a caller that is not the owner, or a checkout HEAD git cannot read
 * (an unattended run never escalates on it); the precheck then refuses each case by name.
 */
async function adoptOrphanedRefresh(engine: BrainEngine, sourceId: string, syncBudgetMs: number, run?: RefreshRun): Promise<WorktreeRefreshResult | null> {
  if (!await managedPersistenceEnabled(engine)) return null;
  const hostId = existingHostIdFor(engine);
  const binding = await getWorktreeBinding(engine, sourceId, hostId);
  if (!binding || !hostId || binding.owner_host_id !== hostId || !binding.local_path) return null;
  const active = await readActiveRefresh(engine, binding.worktree_id);
  if (!active || active.state === 'recovery_required') return null;
  if (binding.state !== 'active' || await worktreeRecoveryPending(engine, binding)) return null;
  // A holder recorded on another host is never adopted: this host's lock cannot say whether it is alive.
  if ((holderOf(active)?.host_id ?? hostId) !== hostId) return null;
  // #7728: a lock this process cannot read says nothing about the holder, so it is not adopted; the precheck refuses refresh_in_progress.
  const lock = timedLock(run, await acquireNativeLock(refreshLockPath(binding.worktree_id), { timeoutMs: 1000 }).catch(() => null as NativeLockHandle | null));
  if (!lock) return null;
  try {
    const orphan = await readActiveRefresh(engine, binding.worktree_id);
    if (!orphan || orphan.state === 'recovery_required' || (holderOf(orphan)?.host_id ?? hostId) !== hostId) return null;
    const root = binding.local_path;
    const empty: WorktreeRefreshResult = { status: 'nothing_to_resume', refresh_id: null, worktree_id: binding.worktree_id, source_ids: orphan.source_ids,
      old_head: null, target_head: null, upstream_ref: null, preserved_uncommitted: [], synced: [] };
    return await withGit(async git => {
      const head = await headOf(git, root);
      return head === null ? null : resumeHeld(engine, git, sourceId, orphan.id, root, head, empty, syncBudgetMs, true, run);
    });
  } finally { await lock.release(); }
}

/**
 * A managed sync started elsewhere (cycle, autopilot, `gbrain sync`) while a
 * refresh drains or holds the fence is refused before discovery, so it never
 * freezes a cursor against the pre-refresh HEAD; the next cycle retries.
 */
export async function assertManagedSyncAllowed(engine: BrainEngine, worktreeId: string, sourceId: string): Promise<void> {
  const [refresh] = await engine.executeRaw<{ id: string; state: string }>(`SELECT id,state FROM persistence_worktree_refreshes
    WHERE worktree_id=$1::uuid AND state IN ('draining','fenced','merged','recovery_required')`, [worktreeId]);
  if (!refresh) return;
  if (refresh.state === 'recovery_required') throw refusal('refresh_recovery_required',
    `Refresh ${refresh.id} could not verify the checkout HEAD of source ${sourceId}; sync stays fenced.`,
    `gbrain sources writer status ${sourceId}, then gbrain sources refresh ${sourceId} --resume`, refresh.id);
  const hint = await refreshRetryHint(engine, refresh, 'completed');
  const error = refusal('worktree_refreshing', `Source ${sourceId}'s checkout is being fast-forwarded by refresh ${refresh.id} (${refreshProgress(hint)}); this sync did not start. Retry in about ${seconds(hint.retryAfterMs)} s.`,
    `Retry after retry_after_ms: ${hint.retryAfterMs}; the refresh runs this sync itself. Check progress with gbrain sources writer status ${sourceId}.`);
  error.detail = `retry_after_ms=${hint.retryAfterMs}`;
  throw error;
}

/**
 * #7679: whether a process still holds an active refresh's lock. The lock lives on the host that ran the refresh (the
 * recorded holder's, else the worktree owner's), so only that host can tell; a free lock means the refresher exited.
 * The probe takes the lock for an instant and releases it; a refresh starting at that instant waits a second for it.
 */
export async function refreshLiveness(worktreeId: string, holderHostId: string | null, engine?: object): Promise<RefreshLiveness> {
  const local = existingHostIdFor(engine);
  if (!local || holderHostId !== local) return 'unknown';
  const lock = await tryAcquireNativeLock(refreshLockPath(worktreeId)).catch(() => undefined);
  if (lock === undefined) return 'unknown';
  if (!lock) return 'live';
  await lock.release();
  return 'orphaned';
}

/** #7679: the holder of an active refresh, whether it is orphaned, and the step that moves it on (`fix` names `--resume` whenever no process will). */
export async function refreshHolderReport(engine: BrainEngine, row: Pick<WorktreeRefreshRow, 'id' | 'created_at' | 'worktree_id' | 'state' | 'source_ids' | 'outcome' | 'old_head' | 'target_head'> & { owner_host_id: string | null }):
  Promise<{ holder: RefreshHolder | null; liveness: RefreshLiveness; orphaned: boolean | null; auto_recovery: 'next_refresh' | 'none' | 'unknown'; fix: Action | null }> {
  const holder = holderOf(row);
  const holderHost = holder?.host_id ?? row.owner_host_id;
  const liveness = await refreshLiveness(row.worktree_id, holderHost, engine);
  const source = row.source_ids[0];
  const resume = ['gbrain', 'sources', 'refresh', source, '--resume'];
  const verify = { argv: ['gbrain', 'sources', 'writer', 'status', '--source', source, '--json'] };
  const base = { holder, liveness, orphaned: liveness === 'unknown' ? null : liveness === 'orphaned' };
  const binding = liveness === 'unknown' ? null : await getWorktreeBinding(engine, source, holderHost);
  // #7712, #7731: what the next step does depends on the checkout HEAD, read on the host that holds the checkout.
  const head = binding?.local_path ? await withGit(git => headOf(git, binding.local_path!)).catch(() => null) : undefined;
  if (row.state === 'recovery_required') {
    // GST-1477: HEAD and the members' ancestry are read in the owner's checkout; without it nothing here can say which step is safe.
    if (!binding?.local_path) return { ...base, auto_recovery: 'none', fix: { argv: verify.argv, consent: [], actor: 'host_admin', requires_exclusive: false, verify,
      why: `Refresh ${row.id} stopped without verifying the checkout HEAD, and its checkout is on host ${holderHost ?? 'unknown'}, not this one. Whether --abandon is safe depends on that checkout's HEAD and on whether each member's last synced commit is an ancestor of the start commit ${row.old_head}, which only the owner host can check, so this host names no step. Run this on the owner host: it names --resume, --abandon or the way out that keeps the members' pages.` } };
    const root = binding.local_path;
    const way = await keepPagesWayOut(engine, row, root);
    const keep = way.kind === 'forward' ? way.head : null;
    if (head === row.target_head && keep === row.target_head) return { ...base, auto_recovery: 'none', fix: { argv: resume, consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Refresh ${row.id} stopped without verifying the checkout HEAD, which is now the refresh target ${row.target_head}, so --resume records the merge and finishes the refresh; nothing needs resetting.` } };
    const moved = await membersPastStart(engine, row, root);
    if (way.kind !== 'forward') return { ...base, auto_recovery: 'none', fix: { ...wayOutFix(row, root, way, moved),
      why: `Refresh ${row.id} stopped without verifying the checkout HEAD, and ${moved.join(', ')} already synced past the start commit ${row.old_head}, so --abandon refuses.${wayOutCause(way, root)} ${wayOutText(row, root, way)}` } };
    if (head === row.old_head && !moved.length) return { ...base, auto_recovery: 'none', fix: { argv: ['gbrain', 'sources', 'refresh', source, '--abandon'], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Refresh ${row.id} stopped without verifying the checkout HEAD, which is back at the pre-refresh commit ${row.old_head}, so --abandon lifts the fence and nothing moved; then gbrain sources refresh ${source} starts again.` } };
    if (head === row.old_head) return { ...base, auto_recovery: 'none', fix: { argv: resume, consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Refresh ${row.id} stopped with the checkout back at the pre-refresh commit ${row.old_head}, but ${moved.join(', ')} already synced past it, so --abandon refuses (the next sync would roll those pages back). --resume refuses too and names the one way out that keeps them: fast-forward the checkout to ${keep}, the commit those members synced toward (ask the user first), then --resume.` } };
    if (moved.length) return { ...base, auto_recovery: 'none', fix: { argv: resume, consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Refresh ${row.id} could not verify the checkout HEAD, and ${moved.join(', ')} already synced past the start commit ${row.old_head}, so nothing recovers it on its own and --abandon refuses. --resume finishes it once HEAD is ${keep} or descends from it, and until then prints the one way out that keeps those pages (move the checkout to ${keep}, then --resume); ask the user first.` } };
    return { ...base, auto_recovery: 'none', fix: { argv: resume, consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Refresh ${row.id} could not verify the checkout HEAD, so nothing recovers it on its own. --resume finishes it once HEAD is the refresh target or descends from it, and otherwise prints the ways out; ask the user first, and do not reset the checkout before reading them: a reset can discard saved pages' files.` } };
  }
  if (liveness === 'live') return { ...base, auto_recovery: 'none', fix: null };
  if (binding && (binding.state !== 'active' || await worktreeRecoveryPending(engine, binding))) return { ...base, auto_recovery: 'none', fix: { argv: verify.argv, consent: [], actor: 'agent', requires_exclusive: false, verify,
    why: `No process holds refresh ${row.id}'s lock, but publication or topology recovery is pending on its worktree, so no refresh adopts it until the owner finishes that recovery (this read shows it, read-only). Then the next gbrain sources refresh ${source} finishes the refresh on its own.` } };
  if (liveness === 'orphaned' && head === null && row.state !== 'draining') return { ...base, auto_recovery: 'none', fix: readFix(
    `No process holds refresh ${row.id}'s lock, but git cannot read the checkout HEAD in ${binding!.local_path}, so neither the owner nor the next gbrain sources refresh ${source} moves it${row.state === 'syncing' ? '' : ' and writes to its sources stay refused'}. Git prints why (read-only); once it reads HEAD again, gbrain sources refresh ${source} --resume finishes the refresh.`,
    { argv: ['git', '-C', binding!.local_path!, 'status'] }) };
  if (liveness === 'orphaned') return { ...base, auto_recovery: 'next_refresh', fix: { argv: resume, consent: [], actor: 'agent', requires_exclusive: false, verify,
    why: `No process holds refresh ${row.id}'s lock (recorded holder: ${describeHolder(holder)}), so it is orphaned. The next gbrain sources refresh ${source} finishes it on its own through the --resume path`
      + `${row.state === 'syncing' ? ', and the owner completes it once every member has synced to its target' : ''}; --resume finishes it now.` } };
  if (holderHost !== null && holderHost === existingHostIdFor(engine)) return { ...base, auto_recovery: 'unknown', fix: { argv: verify.argv, consent: [], actor: 'host_admin', requires_exclusive: false,
    why: `This host cannot read refresh ${row.id}'s lock file ${refreshLockPath(row.worktree_id)}, so whether ${describeHolder(holder)} is alive is unknown and no refresh adopts it. Make the file readable and writable by the account that runs gbrain, then run this again: an orphaned refresh then names gbrain sources refresh ${source} --resume.` } };
  return { ...base, auto_recovery: 'unknown', fix: { argv: verify.argv, consent: [], actor: 'host_admin', requires_exclusive: false,
    why: `Refresh ${row.id}'s lock lives on host ${holderHost ?? 'unknown'}, not this one, so only that host can tell whether ${describeHolder(holder)} is alive. Run this there; if it reports the refresh orphaned, or that host is gone for good, gbrain sources refresh ${source} --resume on the owner host finishes it (a plain refresh does not adopt another host's refresh).` } };
}

/** `gbrain sources writer status`: active refreshes (optionally of one source's worktree) with their holder and the command that moves each on. */
export async function activeWorktreeRefreshes(engine: BrainEngine, sourceId?: string): Promise<Array<import('./refresh-refusal-diagnosis.ts').ActiveWorktreeRefresh>> {
  const rows = await engine.executeRaw<WorktreeRefreshRow & { owner_host_id: string | null; holds_writes: boolean; deferred_count: number; deferred_oldest_ms: number | null; age_ms: number | string | null; idle_ms: number | string | null }>(`SELECT f.*,w.owner_host_id::text AS owner_host_id,(f.state<>'syncing' OR f.released_at IS NULL) AS holds_writes,
    GREATEST(0,(EXTRACT(EPOCH FROM now()-f.created_at)*1000)::bigint) AS age_ms,GREATEST(0,(EXTRACT(EPOCH FROM now()-f.updated_at)*1000)::bigint) AS idle_ms,
    (SELECT count(*)::int FROM persistence_requests d WHERE d.deferred_refresh_id=f.id AND d.state='deferred') AS deferred_count,
    (SELECT (EXTRACT(EPOCH FROM now()-min(d.created_at))*1000)::bigint FROM persistence_requests d WHERE d.deferred_refresh_id=f.id AND d.state='deferred') AS deferred_oldest_ms
    FROM persistence_worktree_refreshes f LEFT JOIN persistence_worktrees w ON w.id=f.worktree_id WHERE f.state IN ${ACTIVE_REFRESH_STATES_SQL}
    AND ($1::text IS NULL OR $1=ANY(f.source_ids)) ORDER BY f.created_at`, [sourceId ?? null]);
  return Promise.all(rows.map(async row => {
    const report = await refreshHolderReport(engine, row);
    return { refresh_id: row.id, worktree_id: row.worktree_id, state: row.state, holds_writes: Boolean(row.holds_writes), source_ids: row.source_ids,
      old_head: row.old_head, target_head: row.target_head, upstream_ref: row.upstream_ref, created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString(),
      age_ms: Number(row.age_ms ?? 0), idle_ms: Number(row.idle_ms ?? 0), owner_host_id: row.owner_host_id, ...(row.outcome.refusal ? { refusal: row.outcome.refusal } : {}), ...report,
      ...(Number(row.deferred_count) > 0 ? { deferred: { count: Number(row.deferred_count), oldest_age_ms: Number(row.deferred_oldest_ms ?? 0), refresh_id: row.id } } : {}),
      next: report.liveness === 'live' && row.state === 'draining' ? 'Writes to this worktree are refused while queued work drains; retry them after about a second.'
        : report.liveness === 'live' ? `Wait for it: ${describeHolder(report.holder)} holds the refresh lock and finishes it.`
        : report.liveness === 'unknown' && report.fix?.argv ? `On host ${report.holder?.hostname ?? 'unknown'} (${report.holder?.host_id ?? row.owner_host_id ?? 'unknown host id'}), which holds the refresh lock: ${report.fix.argv.map(q).join(' ')}`
        : report.fix?.argv?.map(q).join(' ') ?? `gbrain sources refresh ${q(row.source_ids[0])} --resume` };
  }));
}

/** Doctor `worktree_refresh_stuck`: active refreshes older than `minutes`. */
export async function stuckWorktreeRefreshes(engine: BrainEngine, minutes = 15): Promise<Array<Pick<WorktreeRefreshRow, 'id' | 'state' | 'source_ids' | 'updated_at'>>> {
  return engine.executeRaw(`SELECT id,state,source_ids,updated_at FROM persistence_worktree_refreshes
    WHERE state IN ${ACTIVE_REFRESH_STATES_SQL} AND created_at < now()-($1::double precision*interval '1 minute') ORDER BY created_at`, [minutes]);
}
