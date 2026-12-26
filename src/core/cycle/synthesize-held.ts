/**
 * #13989: synthesis children a checkout refresh stopped after a model was paid. They are held with their answers
 * (engine-sql/held-synthesis.ts), and the run that held them, or the source's next one, sends their saves again once the
 * refresh is over, with no second model call.
 */
import type { BrainEngine } from '../engine.ts';
import { finishedHeldSynthesis, giveBackHeldSynthesis, HELD_MARK, HELD_SYNTHESIS_QUEUE, listHeldSynthesis, markHandedOn, releaseHeldSynthesis, unfinishedJobIds, type HeldChild } from '../engine-sql/held-synthesis.ts';
import { DEFAULT_PRIVATE_QUEUE_LEASE_MS } from '../minions/queue-families.ts';
import type { MinionJob } from '../minions/types.ts';
import type { OperationError } from '../ops/contract.ts';
import type { MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { checkoutRefreshWait, type RefreshWait } from '../persistence/refresh-hold.ts';
import type { PhaseResult } from '../cycle.ts';
import { CYCLE_DEADLINE_RESERVE_MS } from './base-phase.ts';
import { runSubagentsInline } from './inline-drain.ts';
import { carryFinishedChildren } from './synthesize-postprocess.ts';

export interface HeldSynthesis {
  engine: BrainEngine;
  authority: MaintenanceAuthority;
  /** The run's private queue and its lease owner. */
  target: Parameters<typeof releaseHeldSynthesis>[2];
  /** What the source's children's idempotency keys start with. */
  prefix: string;
  wait: RefreshWait;
  drain: (concurrency: number) => ReturnType<typeof runSubagentsInline>;
}

/** What a managed brain's run needs to finish held children in its private queue. */
export function heldSynthesis(engine: BrainEngine, maintenance: MaintenanceAuthority, drain: HeldSynthesis['drain'],
  run: { queueName: string; ownerToken: string; privateQueueOwnerJobId?: number | null; signal?: AbortSignal; deadlineAtMs?: number | null; renew: () => Promise<void> }): HeldSynthesis {
  const { sourceId, sourceIncarnation } = maintenance.writer;
  return { engine, authority: maintenance, drain, prefix: `dream:synth-v2:${encodeURIComponent(`${sourceId}/${sourceIncarnation}`)}:filename:`,
    target: { queueName: run.queueName, ownerJobId: run.privateQueueOwnerJobId ?? null, ownerToken: run.ownerToken, leaseMs: DEFAULT_PRIVATE_QUEUE_LEASE_MS },
    wait: checkoutRefreshWait(engine, sourceId, 'synthesis', { signal: run.signal, onWait: run.renew,
      deadlineAtMs: run.deadlineAtMs != null ? run.deadlineAtMs - CYCLE_DEADLINE_RESERVE_MS : null }) };
}

const ownHeld = async (held: HeldSynthesis): Promise<HeldChild[]> => (await listHeldSynthesis(held.engine)).filter(child => child.key.startsWith(held.prefix));

/**
 * Finish the children earlier runs left held; `files` limits it to an explicit run's own transcripts. Returns the refusal
 * when a refresh still holds the checkout, null once nothing is left waiting for one.
 */
export async function resumeHeldSynthesis(held: HeldSynthesis, files: readonly string[] | null): Promise<OperationError | null> {
  const ids = (await ownHeld(held)).filter(child => !files || (child.raw_source !== null && files.includes(child.raw_source))).map(child => child.id);
  if (ids.length) return drainPastRefresh(held, 1, ids);
  await handOnFinished(held);
  return null;
}

/**
 * Hand the pages of finished held children to postprocessing. A child completes before this runs, so what a run that
 * stopped or died in between left is found again by the source's next run.
 */
async function handOnFinished(held: HeldSynthesis): Promise<void> {
  const finished = (await finishedHeldSynthesis(held.engine)).filter(child => child.key.startsWith(held.prefix));
  if (!finished.length) return;
  await carryFinishedChildren(held.engine, held.authority, finished);
  await markHandedOn(held.engine, finished.map(child => child.id));
}

/**
 * Take a held child this run's submission coalesced with into its private queue: one still held (an explicit run submits a
 * copy of its transcript under another path), or one a run that died was finishing (`abandoned`: its queue is dead).
 */
export async function adoptHeldChild(held: HeldSynthesis, child: MinionJob, abandoned: boolean): Promise<boolean> {
  if (!['waiting', 'paused'].includes(child.status) || !child.stacktrace.includes(HELD_MARK)) return false;
  if (child.queue !== HELD_SYNTHESIS_QUEUE) {
    if (!abandoned) return false;
    await giveBackHeldSynthesis(held.engine, child.queue);
  }
  await releaseHeldSynthesis(held.engine, [child.id], held.target);
  return true;
}

/** How often one run drains past a refresh; new refreshes that keep starting leave the rest to the next run. */
const MAX_DRAINS = 5;

/**
 * Drain the private queue; while a refresh stops it, wait for the refresh, take back the children held meanwhile and drain
 * again. `start` are children an earlier run left held. Returns the refusal that is still in the way, or null.
 */
export async function drainPastRefresh(held: HeldSynthesis, concurrency: number, start: number[] = []): Promise<OperationError | null> {
  const refusal = await drainRounds(held, concurrency, start);
  await handOnFinished(held);
  return refusal;
}

async function drainRounds(held: HeldSynthesis, concurrency: number, start: number[]): Promise<OperationError | null> {
  const listed = async () => (await ownHeld(held)).map(child => child.id);
  const others = new Set((await listed()).filter(id => !start.includes(id)));
  let refusal = start.length ? await held.wait() : null;
  let ids = start;
  for (let drains = 0; !refusal; drains++) {
    if (ids.length) await releaseHeldSynthesis(held.engine, ids, held.target);
    const { refreshHeld } = await held.drain(concurrency);
    if (!refreshHeld) return null;
    refusal = drains + 1 < MAX_DRAINS ? await held.wait() : refreshHeld;
    ids = (await listed()).filter(id => !others.has(id));
  }
  return refusal;
}

/**
 * The submitted children that end this run without an outcome: all a refresh or the spending hook stopped, and the once-held
 * ones the run's deadline left unclaimed, which go back to being held before the deadline pass cancels what is still queued.
 */
export async function childrenWithoutOutcome(engine: BrainEngine, queueName: string, refusal: Error | null, ids: number[]): Promise<Set<number>> {
  const givenBack = await giveBackHeldSynthesis(engine, queueName);
  return new Set(refusal ? await unfinishedJobIds(engine, ids) : givenBack.filter(id => ids.includes(id)));
}

const refreshDetails = (refusal: OperationError, held: number) => ({ reason: 'worktree_refreshing', refresh_hold: { message: refusal.message, suggestion: refusal.suggestion, held_children: held } });
const heldText = (held: number) => `${held} synthesis answer(s) already paid for are kept and saved by the next run after the refresh, without another model call`;

/** A run that stopped before its first paid call: the cooldown stays unstamped and the next run does the work. */
export async function refreshPutOff(refusal: OperationError, run: HeldSynthesis, details: Record<string, unknown>): Promise<PhaseResult> {
  const held = (await ownHeld(run)).length;
  return { phase: 'synthesize', status: 'warn', duration_ms: 0,
    summary: `synthesis put off: ${refusal.message}${held ? ` ${heldText(held)}.` : ''}`,
    details: { transcripts_processed: 0, pages_written: 0, ...details, ...refreshDetails(refusal, held) } };
}

/** A run whose children a refresh stopped midway. */
export async function withRefreshHold(refusal: OperationError | null, run: HeldSynthesis | null, result: PhaseResult): Promise<PhaseResult> {
  if (!refusal || !run) return result;
  const held = (await ownHeld(run)).length;
  return { ...result, status: result.status === 'fail' ? 'fail' : 'warn',
    summary: `${result.summary}; ${refusal.message}${held ? ` ${heldText(held)}` : ''}`,
    details: { ...result.details, ...refreshDetails(refusal, held) } };
}
