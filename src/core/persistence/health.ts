import { isTerminalWriteState, WRITE_HEALTH_REASONS, type WriteDiagnostic, type WriteReceipt, type WriteRequestState } from './types.ts';
import type { OwnerActivity } from './owner-activity.ts';
import type { WriteRequest } from './model.ts';
import type { WorktreeRefreshState } from './worktree-refresh-schema.ts';

export interface WriteHealthFacts {
  observed_at?: string;
  earlier_write?: boolean;
  recovery_required?: boolean;
  owner_unavailable?: boolean;
  inspect_owner?: boolean;
  refresh?: { state: WorktreeRefreshState; released: boolean; resumed: boolean };
  /** GBRA-248: the worktree owner's liveness and last activity (owner-activity.ts). */
  owner?: OwnerActivity;
}

export type WriteHealthRow = {
  root: string;
  sequence: string | null;
  started_sequence: string | null;
  started_unlaned: string | null;
  recovery_required: boolean;
  owner_unavailable: boolean;
  inspect_owner: boolean;
  refresh_id: string | null;
  refresh_state: WorktreeRefreshState | null;
  refresh_released: boolean;
  refresh_resumed: boolean | null;
};

export function matchWriteHealthFacts(pending: WriteRequest[], facts: WriteHealthRow[], owners: ReadonlyMap<string, OwnerActivity>, observed_at: string): Map<string, WriteHealthFacts> {
  const result = new Map<string, WriteHealthFacts>();
  const byRoot = new Map(facts.map(fact => [fact.root, fact]));
  const byRefresh = new Map(facts.map(fact => [fact.refresh_id, fact]));
  for (const row of pending) {
    const fact = byRoot.get(row.worktree_id ?? `db:${row.source_incarnation}`);
    if (!fact) continue;
    const linked = row.state === 'deferred' && row.deferred_refresh_id ? byRefresh.get(row.deferred_refresh_id) : undefined;
    const refresh = linked?.refresh_state && linked.root === row.worktree_id
      ? { state: linked.refresh_state, released: linked.refresh_released, resumed: linked.refresh_resumed === true }
      : undefined;
    // #5984 Phase 4.5: a foreground write publishing beside running lane groups (claimed sync jobs) is not waiting on them.
    // GST-6741: a deferred write behind an unreleased refresh waits on the barrier, not an earlier claim; once released
    // without an import hold, it waits behind fact.sequence like a queued row.
    const head = refresh?.released === false ? null
      : row.state === 'queued' || (refresh?.released === true && row.deferred_import_from == null) ? fact.sequence
      : row.worktree_id && row.operation !== 'submit_job' ? fact.started_unlaned : fact.started_sequence;
    const owner = row.worktree_id ? owners.get(row.worktree_id) : undefined;
    result.set(row.id, { observed_at, recovery_required: fact.recovery_required,
      owner_unavailable: fact.owner_unavailable,
      inspect_owner: fact.inspect_owner,
      earlier_write: head != null && BigInt(head) < BigInt(row.sequence),
      ...(refresh ? { refresh } : {}),
      ...(owner ? { owner } : {}) });
  }
  return result;
}

/** How long a receipt that needs an owner's inspection asks callers to wait; #6305: also how long a consumer holds a root it cannot lock. */
export const INSPECT_OWNER_RETRY_MS = 30_000;

export function writeHealth(row: { state: WriteRequestState; created_at: Date | string; blocked_reason?: string | null },
  facts: WriteHealthFacts = {}, now = Date.now()): { retry_after_ms: number | null; diagnostic?: WriteDiagnostic } {
  if (isTerminalWriteState(row.state)) return { retry_after_ms: null };
  const created = new Date(row.created_at).getTime();
  const age = Number.isFinite(created) && Number.isFinite(now) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(now - created))) : 0;
  const raw = row.blocked_reason;
  const unexpected = raw === 'unexpected_file_bytes' || raw === 'unexpected_staging_bytes';
  let reason: WriteDiagnostic['reason'] = unexpected || facts.inspect_owner || facts.recovery_required || row.state === 'recovering'
    ? 'recovery_required' : facts.owner_unavailable || facts.owner?.stale ? 'owner_unavailable' : facts.earlier_write ? 'waiting_on_earlier_write'
    : raw ? (WRITE_HEALTH_REASONS as readonly string[]).includes(raw) ? raw as WriteDiagnostic['reason'] : 'cause_unknown' : 'pending';
  const aged = age >= 120_000;
  const refreshWait = reason === 'pending' && facts.refresh?.released === false;
  if (refreshWait) reason = 'writer_busy';
  const unknown = reason === 'pending' || reason === 'cause_unknown';
  if (aged && unknown) reason = 'cause_unknown';
  const inspect = aged || unexpected || facts.inspect_owner || ['writer_pool_capacity', 'owner_unavailable', 'writer_lock_unavailable'].includes(reason);
  const owner = facts.owner?.stale ? { last_active: facts.owner.last_active } : undefined;
  return { retry_after_ms: inspect ? INSPECT_OWNER_RETRY_MS : (unknown || refreshWait) && age < 30_000 ? 1000 : 5000,
    diagnostic: { age_ms: age, assessment: unknown ? aged ? 'stalled' : 'pending' : 'blocked', reason,
      next_action: inspect ? 'inspect_owner' : 'poll', ...(facts.observed_at ? { observed_at: facts.observed_at } : {}), ...(owner ? { owner } : {}) } };
}

/** The page writes that take `wait_ms`, whose pending hint names it. */
const WAITING_PAGE_WRITES: ReadonlySet<string> = new Set(['put_page', 'edit_page', 'append_page', 'capture', 'add_timeline_entry']);

/** What a pending save means for its caller, unless its owner needs a look. */
export const SAVE_IS_SAFE = 'The save is recorded and waits its turn: do not save it again. It is not on the page yet and can still be refused, for example when the page changed meanwhile, so check its result before you report it as saved.';

export function pendingWriteHint(receipt: WriteReceipt, operation?: string): string {
  const identity = `Use the same operation with the same arguments and request_id ${receipt.request_id}. Do not submit a new request_id for this write.`;
  const owner = receipt.diagnostic?.owner
    ? ` The worktree's owner host runs no consumer and was last active ${receipt.diagnostic.owner.last_active ?? 'at no recorded time'}; it may be asleep or gone, and this write publishes only when that host runs gbrain again or its ownership moves through an explicit operator step; gbrain doctor --only owner_host_stale names it.` : '';
  if (receipt.diagnostic?.next_action === 'inspect_owner') return `${identity}${owner} Ask the operator to inspect gbrain sources writer status --probe --json on the selected brain's existing owner. Do not claim, transfer, activate, or remove locks. Poll no faster than ${receipt.retry_after_ms ?? 30_000} ms; if receipt helpers are unavailable, replay the same verb only after inspection.`;
  const target = receipt.target?.slug ? ` Its fact goes to page ${receipt.target.slug}${receipt.target.entity_slug && receipt.target.entity_slug !== receipt.target.slug ? ` (entity ${receipt.target.entity_slug})` : ''}; get_write_request reports when it is saved there.` : '';
  return `${owner ? '' : `${SAVE_IS_SAFE} `}${identity}${target} To see its result, call get_write_request after ${receipt.retry_after_ms ?? 1000} ms (with applied: true, or gbrain write-request ${receipt.request_id} --applied --json, it also says whether search can find the write yet), or repeat the same call with that request_id if receipt helpers are unavailable.${operation && WAITING_PAGE_WRITES.has(operation) ? ` Next time pass wait_ms (up to 30000) so the reply waits for the commit${operation === 'put_page' ? ', and write more than 3 pages with put_pages' : ''}.` : ''}`;
}
