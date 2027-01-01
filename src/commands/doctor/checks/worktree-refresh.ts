import type { Action } from '../../../core/agent-output.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { activeWorktreeRefreshes, describeHolder } from '../../../core/persistence/worktree-refresh.ts';
import { readRefreshSyncBudgetMs, type ActiveWorktreeRefresh } from '../../../core/persistence/refresh-refusal-diagnosis.ts';
import { agentFix, checkError, doctorVerify } from '../check-fix.ts';
import type { Check } from '../../doctor.ts';

const STUCK_MINUTES = 15;
const STUCK_MS = STUCK_MINUTES * 60_000;
const DOCS = 'docs/guides/write-refusals.md#worktree_refreshing';

export type RefreshDoctorClassification =
  | 'recovery_required'
  | 'abandoned'
  | 'slow_active'
  | 'active'
  | 'unknown_liveness'
  | 'active_remote';

interface ClassifiedRefresh {
  row: ActiveWorktreeRefresh;
  classification: RefreshDoctorClassification;
  attention: boolean;
  priority: number;
  command: string;
  fix: Action;
}

const formatSeconds = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;
const quoteArg = (value: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
const commandFromArgv = (argv: string[]) => argv.map(quoteArg).join(' ');

function writerStatusAction(source: string, why: string, actor: 'agent' | 'host_admin' = 'agent'): Action {
  return {
    argv: ['gbrain', 'sources', 'writer', 'status', '--source', source, '--json'],
    consent: [],
    actor,
    requires_exclusive: false,
    why,
    verify: doctorVerify('worktree_refresh_stuck'),
    docs: DOCS,
  };
}

function classifyRefresh(row: ActiveWorktreeRefresh, slowThresholdMs: number): ClassifiedRefresh {
  const source = row.source_ids[0] ?? 'default';
  if (row.state === 'recovery_required') {
    const fix: Action = row.fix
      ? { ...row.fix, verify: doctorVerify('worktree_refresh_stuck'), docs: row.fix.docs ?? DOCS }
      : agentFix(['gbrain', 'sources', 'refresh', source, '--resume'],
        `Refresh ${row.refresh_id} could not verify the checkout HEAD; inspect and decide how to recover.`,
        'worktree_refresh_stuck', { docs: DOCS });
    return {
      row,
      classification: 'recovery_required',
      attention: true,
      priority: 0,
      command: fix.argv ? commandFromArgv(fix.argv) : `gbrain sources refresh ${quoteArg(source)} --resume`,
      fix,
    };
  }
  if (row.liveness === 'orphaned') {
    const fix: Action = row.fix
      ? { ...row.fix, verify: doctorVerify('worktree_refresh_stuck'), docs: row.fix.docs ?? DOCS }
      : agentFix(['gbrain', 'sources', 'refresh', source, '--resume'],
        `Refresh ${row.refresh_id} is abandoned: no live process holds its lock (recorded holder: ${describeHolder(row.holder)}). Run --resume to recover safely.`,
        'worktree_refresh_stuck', { docs: DOCS });
    return {
      row,
      classification: 'abandoned',
      attention: true,
      priority: 1,
      command: fix.argv ? commandFromArgv(fix.argv) : `gbrain sources refresh ${quoteArg(source)} --resume`,
      fix,
    };
  }
  if (row.liveness === 'live') {
    const slow = row.age_ms >= slowThresholdMs;
    const fix = writerStatusAction(
      source,
      `Refresh ${row.refresh_id} (${row.state}) is actively held by a live process (${describeHolder(row.holder)}); ${row.holds_writes ? 'wait for it to finish and retry writes after it clears' : 'it imports what it brought in, and saves go through meanwhile'}. Do not run refresh recovery while the holder is live.`,
      'agent',
    );
    return {
      row,
      classification: slow ? 'slow_active' : 'active',
      attention: slow,
      priority: slow ? 2 : 4,
      command: commandFromArgv(fix.argv!),
      fix,
    };
  }
  const stale = row.age_ms >= slowThresholdMs;
  const ownerHint = row.holder?.host_id ?? row.owner_host_id ?? 'unknown';
  const fix: Action = row.fix
    ? { ...row.fix, verify: doctorVerify('worktree_refresh_stuck'), docs: row.fix.docs ?? DOCS }
    : writerStatusAction(
      source,
      `Liveness of refresh ${row.refresh_id} (${row.state}) is unknown from this host (holder on host ${ownerHint}); do not infer abandonment from age alone. Inspect on the owner host first.`,
      'host_admin',
    );
  return {
    row,
    classification: stale ? 'unknown_liveness' : 'active_remote',
    attention: stale,
    priority: stale ? 3 : 5,
    command: fix.argv ? commandFromArgv(fix.argv) : `gbrain sources writer status --source ${quoteArg(source)} --json`,
    fix,
  };
}

function summarizeItem(item: ClassifiedRefresh): string {
  const { row, classification } = item;
  const age = formatSeconds(row.age_ms);
  const sources = row.source_ids.join(',');
  const holder = row.holder ? `pid ${row.holder.pid} on ${row.holder.hostname}` : 'unrecorded holder';
  if (classification === 'abandoned') {
    return `refresh ${row.refresh_id} (${row.state}, abandoned — no live process holds lock, recorded ${holder}, age ${age}, sources ${sources}; recover: ${item.command})`;
  }
  if (classification === 'recovery_required') {
    return `refresh ${row.refresh_id} (recovery_required, age ${age}, sources ${sources}; next: ${item.command})`;
  }
  if (classification === 'slow_active' || classification === 'active') {
    return `refresh ${row.refresh_id} (${row.state}, live ${holder}, age ${age}, sources ${sources}; wait for completion, inspect: ${item.command})`;
  }
  const host = row.holder?.host_id ?? row.owner_host_id ?? 'unknown';
  return `refresh ${row.refresh_id} (${row.state}, liveness unknown on this host — owner host ${host}, age ${age}, sources ${sources}; do not assume abandoned from age alone, inspect on owner host: ${item.command})`;
}

/**
 * F0: inspects active `gbrain sources refresh` rows and classifies
 * each one as live active/slow (wait & inspect, never --resume), provably
 * abandoned (dead owner + free lock on owner host, safe --resume),
 * recovery_required, or unknown liveness (remote host / unreadable lock, never
 * inferred abandoned from age alone).
 */
export async function checkWorktreeRefreshStuck(engine: BrainEngine): Promise<Check> {
  try {
    const active = await activeWorktreeRefreshes(engine);
    if (!active.length) {
      return { name: 'worktree_refresh_stuck', status: 'ok', message: 'No worktree refresh is stuck.', details: { refreshes: [] } };
    }
    const budgetMs = await readRefreshSyncBudgetMs(engine, process.env.GBRAIN_REFRESH_SYNC_BUDGET_MS);
    const slowThresholdMs = Math.max(1_000, Math.min(budgetMs, STUCK_MS));
    const sorted = active.map(row => classifyRefresh(row, slowThresholdMs)).sort((a, b) => a.priority - b.priority);
    const refreshes = sorted.map(item => ({
      id: item.row.refresh_id,
      refresh_id: item.row.refresh_id,
      state: item.row.state,
      holds_writes: item.row.holds_writes,
      source_ids: item.row.source_ids,
      classification: item.classification,
      liveness: item.row.liveness,
      orphaned: item.row.orphaned,
      holder: item.row.holder,
      age_ms: item.row.age_ms,
      idle_ms: item.row.idle_ms,
      created_at: item.row.created_at,
      updated_at: item.row.updated_at,
      auto_recovery: item.row.auto_recovery,
      command: item.command,
      next: item.row.next,
      ...(item.row.deferred ? { deferred: item.row.deferred } : {}),
    }));
    const primary = sorted[0]!;
    const attention = sorted.filter(item => item.attention);
    if (attention.length) {
      return {
        name: 'worktree_refresh_stuck',
        status: 'warn',
        details: { refreshes, slow_threshold_ms: slowThresholdMs },
        fix: primary.fix,
        message: `${attention.length} of ${sorted.length} active worktree refresh(es) need attention: ${sorted.map(summarizeItem).join(' | ')}.`,
      };
    }
    return {
      name: 'worktree_refresh_stuck',
      status: 'ok',
      severity: 'info',
      readiness_state: 'ok',
      details: { refreshes, slow_threshold_ms: slowThresholdMs },
      fix: primary.fix,
      message: `${sorted.length} worktree refresh(es) currently active; ${sorted.some(item => item.row.holds_writes) ? 'writes wait or are refused until the merge is done' : 'writes go through while it imports'}: ${sorted.map(summarizeItem).join(' | ')}.`,
    };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return checkError('worktree_refresh_stuck', 'read worktree refreshes', error, { details: { health: 'unknown' } });
  }
}
