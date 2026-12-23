/**
 * #13989: synthesis children a checkout refresh stopped after a model was paid. They are held with their answers
 * (queue.holdPaidSynthesis), and the run that held them, or the source's next one, sends their saves again once the
 * refresh is over, with no second model call.
 */
import { basename } from 'node:path';
import type { MinionQueue } from '../minions/queue.ts';
import type { OperationError } from '../ops/contract.ts';
import type { RefreshWait } from '../persistence/refresh-hold.ts';
import type { PhaseResult } from '../cycle.ts';
import type { InlineDrainResult } from './inline-drain.ts';

export interface HeldSynthesis {
  queue: MinionQueue;
  /** The run's private queue and its lease owner. */
  queueName: string;
  owner: { jobId: number | null; token: string };
  /** `<source>/<incarnation>`, as in the children's idempotency keys. */
  identity: string;
  wait: RefreshWait;
  drain: () => Promise<InlineDrainResult>;
}

const keyPrefix = (identity: string) => `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;

export async function heldSynthesisCount(queue: MinionQueue, identity: string): Promise<number> {
  return (await queue.listHeldSynthesis(keyPrefix(identity))).length;
}

/**
 * Finish the children earlier runs left held; `files` limits it to an explicit run's own transcripts. Returns the refusal
 * when a refresh still holds the checkout, null once nothing is left waiting for one.
 */
export async function resumeHeldSynthesis(held: HeldSynthesis, files: readonly string[] | null): Promise<OperationError | null> {
  const prefix = keyPrefix(held.identity);
  const names = files && new Set(files.map(file => encodeURIComponent(basename(file))));
  const due = (await held.queue.listHeldSynthesis(prefix)).filter(job => !names || names.has(job.idempotency_key.slice(prefix.length).split(':')[0]!));
  if (!due.length) return null;
  return drainPastRefresh(held, due.map(job => job.id));
}

/** How often one run drains past a refresh; new refreshes that keep starting leave the rest to the next run. */
const MAX_DRAINS = 5;

/**
 * Drain the private queue; while a refresh stops it, wait for the refresh, take back the children held meanwhile and drain
 * again. `start` are children an earlier run left held. Returns the refusal that is still in the way, or null.
 */
export async function drainPastRefresh(held: HeldSynthesis, start: number[] = []): Promise<OperationError | null> {
  const listed = async () => (await held.queue.listHeldSynthesis(keyPrefix(held.identity))).map(job => job.id);
  const others = new Set((await listed()).filter(id => !start.includes(id)));
  let refusal = start.length ? await held.wait() : null;
  let ids = start;
  for (let drains = 0; !refusal; drains++) {
    if (ids.length) await held.queue.releaseHeldSynthesis(ids, held.queueName, held.owner);
    const { refreshHeld } = await held.drain();
    if (!refreshHeld) return null;
    refusal = drains + 1 < MAX_DRAINS ? await held.wait() : refreshHeld;
    ids = (await listed()).filter(id => !others.has(id));
  }
  return refusal;
}

const refreshDetails = (refusal: OperationError, held: number) => ({ reason: 'worktree_refreshing', refresh_hold: { message: refusal.message, suggestion: refusal.suggestion, held_children: held } });
const heldText = (held: number) => `${held} synthesis answer(s) already paid for are kept and saved by the next run after the refresh, without another model call`;

/** A run that stopped before its first paid call: the cooldown stays unstamped and the next run does the work. */
export function refreshPutOff(refusal: OperationError, held: number, details: Record<string, unknown>): PhaseResult {
  return { phase: 'synthesize', status: 'warn', duration_ms: 0,
    summary: `synthesis put off: ${refusal.message}${held ? ` ${heldText(held)}.` : ''}`,
    details: { transcripts_processed: 0, pages_written: 0, ...details, ...refreshDetails(refusal, held) } };
}

/** A run whose children a refresh stopped midway. */
export function withRefreshHold(refusal: OperationError | null, held: number, result: PhaseResult): PhaseResult {
  if (!refusal) return result;
  return { ...result, status: result.status === 'fail' ? 'fail' : 'warn',
    summary: `${result.summary}; ${refusal.message}${held ? ` ${heldText(held)}` : ''}`,
    details: { ...result.details, ...refreshDetails(refusal, held) } };
}
