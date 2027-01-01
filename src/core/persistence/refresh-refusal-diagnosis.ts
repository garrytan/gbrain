import type { Action } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { OperationError } from '../ops/contract.ts';
import { seconds } from './refresh-retry-hint.ts';
import type { RefreshHolder, RefreshLiveness } from './worktree-refresh.ts';
import type { WorktreeRefreshState } from './worktree-refresh-schema.ts';

export interface ActiveWorktreeRefresh extends Record<string, unknown> {
  refresh_id: string;
  worktree_id: string;
  state: WorktreeRefreshState;
  /** Whether saves to its sources wait or are refused; false once only the import is left. */
  holds_writes: boolean;
  source_ids: string[];
  old_head: string;
  target_head: string;
  upstream_ref: string;
  created_at: string;
  updated_at: string;
  age_ms: number;
  idle_ms: number;
  owner_host_id: string | null;
  refusal?: unknown;
  holder: RefreshHolder | null;
  liveness: RefreshLiveness;
  orphaned: boolean | null;
  auto_recovery: 'next_refresh' | 'none' | 'unknown';
  fix: Action | null;
  deferred?: { count: number; oldest_age_ms: number; refresh_id: string };
  next: string;
}

export interface RefreshRefusalContext {
  worktreeId: string;
  sourceId: string;
  refreshId: string;
  state: string;
  outcome: Record<string, unknown>;
  ownerHostId: string | null;
  requestId?: string;
  retryAfterMs: number;
  progress: string;
}

const REFRESH_REFUSAL_CONTEXT = Symbol('refresh_refusal_context');
const DEFAULT_REFRESH_SYNC_BUDGET_MS = 300_000;

/** Configured `sources.refresh_sync_budget_ms` (default 5 min), falling back safely on invalid config. */
export async function readRefreshSyncBudgetMs(engine: Pick<BrainEngine, 'getConfig'>, envOverride?: string): Promise<number> {
  if (envOverride !== undefined && envOverride !== '') {
    const parsed = Number(envOverride);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_REFRESH_SYNC_BUDGET_MS;
  }
  const { configuredMs } = await import('./worktree-refresh.ts');
  return configuredMs(engine as BrainEngine, undefined, 'GBRAIN_REFRESH_SYNC_BUDGET_MS', 'sources.refresh_sync_budget_ms', DEFAULT_REFRESH_SYNC_BUDGET_MS)
    .catch(error => { // silent-read-ok: unreadable or invalid optional sync budget falls back to 5 min default
      rethrowCapabilityRefusal(error);
      return DEFAULT_REFRESH_SYNC_BUDGET_MS;
    });
}

export function attachRefreshRefusalContext(error: OperationError, ctx: RefreshRefusalContext): void {
  Object.defineProperty(error, REFRESH_REFUSAL_CONTEXT, { enumerable: false, value: ctx });
}

/**
 * Non-blocking post-transaction diagnostic enrichment on a
 * `worktree_refreshing` refusal. Runs outside any DB transaction, never
 * replaces the original retryable refusal on diagnostic failure, never alters
 * recovery authority or write protection, and omits hostnames/host UUIDs so
 * HTTP callers never learn host metadata.
 */
export async function enrichWorktreeRefreshingError(engine: BrainEngine, error: unknown): Promise<void> {
  if (!(error instanceof OperationError) || error.code !== 'worktree_refreshing') return;
  const ctx = (error as unknown as Record<symbol, RefreshRefusalContext | undefined>)[REFRESH_REFUSAL_CONTEXT];
  if (!ctx?.worktreeId) return;
  try {
    const { holderOf, readActiveRefresh, refreshLiveness } = await import('./worktree-refresh.ts');
    const holder = holderOf({ outcome: ctx.outcome });
    if (!holder) return;
    const holderHost = holder.host_id ?? ctx.ownerHostId;
    const liveness = await refreshLiveness(ctx.worktreeId, holderHost, engine);
    const waitedMatch = /( This call waited \d+ ms for the refresh to finish\.)$/.exec(error.message);
    const waitedSuffix = waitedMatch ? waitedMatch[1] : '';
    const retryWith = ctx.requestId ? `Retry with request_id ${ctx.requestId}` : 'Retry the same call';
    const retryWithLower = ctx.requestId ? `retry with request_id ${ctx.requestId}` : 'retry the same call';
    const waitSec = seconds(ctx.retryAfterMs);
    const statusArgv = ['gbrain', 'sources', 'writer', 'status', '--source', ctx.sourceId, '--json'];
    if (liveness === 'live') {
      error.message = `This write was not saved: refresh ${ctx.refreshId} is actively fast-forwarding source ${ctx.sourceId}'s checkout (${ctx.progress}, live pid ${holder.pid}). ${retryWith} in about ${waitSec} s.${waitedSuffix}`;
      error.suggestion = `${retryWith} after retry_after_ms: ${ctx.retryAfterMs}. Refresh ${ctx.refreshId} is actively held by a live process (pid ${holder.pid}); wait for it to finish and inspect progress with gbrain sources writer status ${ctx.sourceId}.`;
      error.fix = {
        argv: statusArgv, consent: [], actor: 'provider', requires_exclusive: false,
        why: `Refresh ${ctx.refreshId} of source ${ctx.sourceId}'s checkout is actively running (live pid ${holder.pid}); this write was not recorded. Wait for it to finish and repeat the same call${ctx.requestId ? ` with request_id ${ctx.requestId}` : ''} after about ${waitSec} s (retry_after_ms=${ctx.retryAfterMs}); this read-only command shows progress.`,
      };
      return;
    }
    if (liveness === 'orphaned') {
      // Confirm the refresh row is still active after observing a free lock so a refresh that
      // completed between admission and the lock probe is never misreported as orphaned.
      const stillActive = await readActiveRefresh(engine, ctx.worktreeId);
      if (!stillActive || stillActive.id !== ctx.refreshId) {
        error.message = `This write was not saved: refresh ${ctx.refreshId} on source ${ctx.sourceId}'s checkout (${ctx.progress}) finished while this write was being checked. ${retryWith} now.${waitedSuffix}`;
        error.suggestion = `Refresh ${ctx.refreshId} has already finished; ${retryWithLower} now.`;
        error.fix = {
          argv: statusArgv, consent: [], actor: 'provider', requires_exclusive: false,
          why: `Refresh ${ctx.refreshId} on source ${ctx.sourceId}'s checkout finished after refusing this write; nothing was recorded, so repeat the same call${ctx.requestId ? ` with request_id ${ctx.requestId}` : ''} now.`,
        };
        return;
      }
      error.message = `This write was not saved: refresh ${ctx.refreshId} on source ${ctx.sourceId}'s checkout (${ctx.progress}) is orphaned — no live process holds its lock (recorded pid ${holder.pid}). On the owner host, inspect with gbrain sources writer status --source ${ctx.sourceId} --json, recover with gbrain sources refresh ${ctx.sourceId} --resume (or wait for owner reclaim), then ${retryWithLower} in about ${waitSec} s.${waitedSuffix}`;
      error.suggestion = `No live process holds refresh ${ctx.refreshId}'s lock (orphaned). On the owner host, check liveness with gbrain sources writer status ${ctx.sourceId}, run gbrain sources refresh ${ctx.sourceId} --resume to recover safely, then ${retryWithLower} (after retry_after_ms: ${ctx.retryAfterMs}).`;
      error.fix = {
        argv: statusArgv, consent: [], actor: 'provider', requires_exclusive: false,
        why: `Refresh ${ctx.refreshId} of source ${ctx.sourceId}'s checkout is orphaned (no live process holds its lock; recorded pid ${holder.pid}); this write was not recorded. This read-only command confirms liveness on the owner host and names gbrain sources refresh ${ctx.sourceId} --resume to recover safely, then repeat the same call${ctx.requestId ? ` with request_id ${ctx.requestId}` : ''} after about ${waitSec} s (retry_after_ms=${ctx.retryAfterMs}).`,
      };
      return;
    }
    error.message = `This write was not saved: refresh ${ctx.refreshId} is fencing source ${ctx.sourceId}'s checkout (${ctx.progress}); liveness is unknown on this host (do not assume abandoned from age alone). Check on the owner host with gbrain sources writer status --source ${ctx.sourceId} --json, then ${retryWithLower} in about ${waitSec} s.${waitedSuffix}`;
    error.suggestion = `Liveness of refresh ${ctx.refreshId} is unknown from this host; do not assume abandonment from age alone. Check gbrain sources writer status ${ctx.sourceId} on the owner host, then ${retryWithLower} after retry_after_ms: ${ctx.retryAfterMs}.`;
    error.fix = {
      argv: statusArgv, consent: [], actor: 'provider', requires_exclusive: false,
      why: `Refresh ${ctx.refreshId} of source ${ctx.sourceId}'s checkout has unknown liveness from this host; this write was not recorded and age alone does not prove abandonment. Inspect on the owner host with this read-only command, then repeat the same call${ctx.requestId ? ` with request_id ${ctx.requestId}` : ''} after about ${waitSec} s (retry_after_ms=${ctx.retryAfterMs}).`,
    };
  } catch (diagError) { // silent-read-ok: best-effort refusal enrichment must never replace retryable worktree_refreshing
    rethrowCapabilityRefusal(diagError);
  }
}
