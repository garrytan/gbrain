/**
 * The write comparison rules of a managed brain (a brain whose writes go through the persistence journal and the Git
 * publication: core/persistence/managed-mode.ts). A managed page write runs inside a transaction with members a brain
 * that is not managed never calls, so the write sampler (write-capture.ts) judges it by these rules only when the
 * serving process read the brain as managed at attach (`readManagedMode`). A brain that is not managed never reaches
 * them, and its epoch inputs carry no `managed_compare_rules` (evidence-epoch.ts), so its epoch id stays as it was.
 * While write sampling is off inside transactions, these rules are dormant: a managed page write is booked uncomparable
 * `in_transaction` at its call, so a managed brain has no compared writes until in-transaction capture lands.
 *
 * Three kinds of member:
 * - replayed (`MANAGED_REPLAYED`): a write to a compared page field after the page write in the same transaction. The
 *   comparison replays the same call with the page write (WriteEvent.then), so the read-back is compared, never excused.
 * - judged by its statements (`managedMemberStatements`): a store whose calls run on the transaction unseen by the
 *   wrapper, judged bookkeeping when every statement it can send writes only bookkeeping tables (write-capture.ts
 *   `noComparedWrites`); anything else, or a list that cannot be told, leaves it an ordinary write (fails closed).
 * - a named loss (`MANAGED_NAMED_LOSSES`): a member whose own write is never compared, each with the reason. Its tables
 *   are machine-local in the Rust seed (the scratch store holds only sources, pages and links), or its calls are a
 *   store's the wrapper cannot see. `judged_bookkeeping` is true only for a member whose pinned statements write only
 *   bookkeeping tables: a sampled write in its transaction is still compared. Every other one, met in a sampled
 *   write's transaction, makes that sample uncomparable with a reason that names it (never a silent pass).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupPublishStoreStatements } from '../core/engine-sql/group-publish-store.ts';
import { setMemberAttributionIn } from '../core/persistence/context.ts';

/** Bumped when a rule below changes meaning; part of `managedCompareRules`. */
export const MANAGED_COMPARE_RULES_VERSION = 1;

/** Members that write a compared page field after the page write: replayed with it, by slug (a primary page id means nothing in the scratch store). */
export const MANAGED_REPLAYED: ReadonlySet<string> = new Set(['bindPageOrigin', 'stampPageIngest']);

/** The one statement a coordinated write passes to `setMemberSettings` (persistence/context.ts): the store sends the caller's text, so it is read from the caller. */
function memberSettingsStatements(): string[] {
  const sent: string[] = [];
  void setMemberAttributionIn({ setMemberSettings: async (sql: string) => { sent.push(sql); } }, { requestId: null, principal: { kind: 'local_cli', id: 'shadow' } }).catch(() => undefined);
  return sent;
}

let statementsMemo: ReadonlyMap<string, readonly string[]> | undefined;
/** Stores judged by every statement they can send, on a managed brain only. A store whose list cannot be told is absent (an ordinary write). */
export function managedMemberStatements(): ReadonlyMap<string, readonly string[]> {
  if (statementsMemo) return statementsMemo;
  const group = groupPublishStoreStatements(memberSettingsStatements());
  statementsMemo = new Map(group ? [['groupPublishStore', group] as const] : []);
  return statementsMemo;
}

export interface ManagedLoss {
  member: string;
  /** One line: why the member's own write is not compared. */
  reason: string;
  /** True only when the member's pinned statements write only bookkeeping tables, so a sampled write in its transaction is still compared. */
  judged_bookkeeping: boolean;
}

const LOCAL = 'machine-local in the Rust seed';
const loss = (member: string, writes: string, judged_bookkeeping = false): ManagedLoss => ({
  member, judged_bookkeeping,
  reason: writes === 'none' ? `writes no row (${judged_bookkeeping ? 'pinned read-only statements' : 'a lock, a cursor or a session setting'}); nothing to compare`
    : `writes ${writes}: ${LOCAL}, not in the scratch store`,
});

/**
 * Every managed-brain member whose own write is not compared, by name. The tables are the ones each member wrote in a
 * measured managed run (put, edit, link, delete, purge, Git effects and a Git sync, PGLite and Postgres).
 * `judged_bookkeeping` is pinned against write-capture.ts by test/shadow-managed-compare.test.ts.
 */
export const MANAGED_NAMED_LOSSES: readonly ManagedLoss[] = [
  loss('advanceSyncCheckpoint', 'sources', true),
  loss('bumpSourcePurgeEpoch', 'sources'),
  loss('claimCoalescedGitEffects', 'persistence_effects'),
  loss('clearQueryCache', 'query_cache'),
  loss('completeEffectRow', 'persistence_effects', true),
  loss('completeWriteRow', 'persistence_requests, persistence_counters, config', true),
  loss('declarePersistence', 'none', true),
  loss('declareSyncImportPageCursor', 'none'),
  loss('deleteOriginHoldRows', 'op_checkpoints'),
  loss('deletePageStagings', 'page_body_stagings'),
  loss('deletePurgeDecideProposals', 'decide_proposals'),
  loss('deletePurgeReviewProposals', 'decide_review_proposals'),
  loss('deletePurgeReviewQueue', 'decide_review_queue'),
  loss('deletePurgedFeedbackRows', 'retrieval_event_pages, retrieval_event_links, retrieval_feedback, retrieval_weights, eval_candidates'),
  loss('deletePurgedNameStoreRows', 'context_volunteer_events, mention_gazetteer_entries'),
  loss('deletePurgedPageFacts', 'facts'),
  loss('deletePurgedPageFiles', 'files'),
  loss('deletePurgedPageGateReceipts', 'write_gate_receipts'),
  loss('deletePurgedPageHolds', 'write_gate_holds, write_gate_hold_rechecks'),
  loss('deletePurgedPageTrustProposals', 'trust_proposals'),
  loss('deletePurgedSlugStoreRows', 'take_proposals, open_loops, core_edit_notices, page_aliases, slug_aliases, slug_rename_history'),
  loss('deleteStalePageWriteGateReceipts', 'write_gate_receipts', true),
  loss('fetchSyncImportPageCursor', 'none'),
  loss('gitEffectStore', 'persistence_effects'),
  loss('groupPublishStore', 'persistence_requests, persistence_counters, op_checkpoints', true),
  loss('insertPageFactPurges', 'fact_purges'),
  loss('insertPublicationEffects', 'persistence_effects', true),
  loss('insertTakePurge', 'take_purges'),
  loss('insertWriteRequest', 'persistence_requests, persistence_counters'),
  loss('lockEffectGuard', 'none', true),
  loss('lockNoopEmbeddingWindow', 'none'),
  loss('lockPersistenceCounters', 'persistence_counters', true),
  loss('lockWriteRequest', 'none', true),
  loss('lockWriteRequestsById', 'none'),
  loss('persistenceUpkeepStore', 'persistence_requests, persistence_counters, persistence_effects'),
  loss('publicationJournalStore', 'persistence_requests, persistence_counters, persistence_effects', true),
  loss('redactWriteRequestRow', 'persistence_requests'),
  loss('refreshStore', 'persistence_worktree_refreshes, persistence_requests, sources'),
  loss('releaseDrainLeaseHolder', 'minion_jobs'),
  loss('releasePageEmbeddingLease', 'gbrain_cycle_locks'),
  loss('releaseTerminalBytes', 'persistence_counters'),
  loss('releaseUnpublishedClaim', 'persistence_requests'),
  loss('renewWriteClaim', 'persistence_requests'),
  loss('requeueEffectRow', 'persistence_effects'),
  loss('scrubGenerationPageRows', 'derived_generations, derived_generation_items'),
  loss('setPurgeProbeTimeout', 'none'),
  loss('stampEffectClaim', 'persistence_effects'),
  loss('stampWriteClaim', 'persistence_requests'),
  loss('takePageEmbeddingLease', 'gbrain_cycle_locks'),
  loss('upsertPagePurges', 'page_purges'),
  loss('writeDrainLeaseHolder', 'minion_jobs'),
  loss('writeOpCheckpointRecords', 'op_checkpoints', true),
  loss('writeSyncPassRow', 'op_checkpoints', true),
  // Not machine-local: a managed add_link / remove_link writes links and link_transitions through this store, whose calls the
  // wrapper cannot see, so no addLink / removeLink is sampled for it. Replaying it needs a store-level route.
  { member: 'manualLinkStore', reason: 'writes links, link_transitions through a store the wrapper cannot see: a managed add_link / remove_link is not sampled', judged_bookkeeping: false },
];

const NAMED: ReadonlyMap<string, ManagedLoss> = new Map(MANAGED_NAMED_LOSSES.map((l) => [l.member, l]));
/** The named loss of `member`, or undefined. */
export const managedLoss = (member: string): ManagedLoss | undefined => NAMED.get(member);

let rulesMemo: string | undefined;
/** A stable hash of every rule above: the epoch input of a managed brain, so a rule change opens a new epoch on managed brains only. */
export function managedCompareRules(): string {
  rulesMemo ??= createHash('sha256').update(JSON.stringify([
    MANAGED_COMPARE_RULES_VERSION, [...MANAGED_REPLAYED].sort(),
    [...managedMemberStatements()].sort(([a], [b]) => a.localeCompare(b)),
    MANAGED_NAMED_LOSSES.map((l) => [l.member, l.reason, l.judged_bookkeeping]),
  ])).digest('hex').slice(0, 16);
  return rulesMemo;
}

/**
 * The managed flag the serving process read at attach (`readManagedMode`), kept in the shadow directory so a child (and a
 * restarted one) opens its epoch with it. No file: not managed (a brain shadowed before this file existed keeps its epoch).
 * A file that cannot be read: null, and the child opens no epoch (its rows carry none; fails closed).
 */
export const managedModePath = (dir: string): string => join(dir, 'managed-mode.json');

export function readManagedModeFile(dir: string): boolean | null {
  let text: string;
  try { text = readFileSync(managedModePath(dir), 'utf8'); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null; }
  try {
    const m = JSON.parse(text) as { version?: unknown; managed?: unknown };
    return m?.version === 1 && typeof m.managed === 'boolean' ? m.managed : null;
  } catch { return null; } // silent-read-ok: a torn or foreign file is null, and the caller opens no epoch
}

/** Records the flag read at attach; written only when it changed, by rename, so a reader never sees half a file. */
export function writeManagedModeFile(dir: string, managed: boolean, now: number = Date.now()): void {
  if (readManagedModeFile(dir) === managed) return;
  mkdirSync(dir, { recursive: true });
  const tmp = `${managedModePath(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, managed, read_at: new Date(now).toISOString() }) + '\n', { mode: 0o600 });
  renameSync(tmp, managedModePath(dir));
}
