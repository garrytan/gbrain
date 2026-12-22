/**
 * One paid model call about one page, asked at most once per input. The call is recorded before it is made, and its
 * answer is stored before anything else happens, so a retry reuses the answer instead of paying again, and a call whose
 * answer never reached the database stops as unknown until a person asks again.
 *
 * Rows live in `model_batch_items`, the ledger that keeps paid batch answers until they are applied. The stored text is
 * a copy of what the page says: purging the page or a claim it holds clears it, removing the source removes the row, no
 * read operation serves it, and an answer nothing used expires after 7 days (`sweepPaidCalls`).
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { isLostAnswer, throughConnectionLoss } from '../settled-transaction.ts';

export type PaidCallPhase = 'chronicle' | 'enrich';
export interface PaidCallKey {
  phase: PaidCallPhase;
  sourceId: string;
  pageId: number;
  /** Digest of what the question is about: another digest is another question. */
  inputHash: string;
}
export type PaidCall = { state: 'new' } | { state: 'unanswered'; askedAt: Date } | { state: 'answered'; answer: string };

const ITEM = `phase=$1 AND source_id=$2 AND origin_kind='page' AND origin_key=$3 AND request_hash=$4`;
const params = (key: PaidCallKey): unknown[] => [key.phase, key.sourceId, String(key.pageId), key.inputHash];

const ASK_AGAIN: Record<PaidCallPhase, string[]> = {
  chronicle: ['gbrain', 'chronicle-backfill', '--dry-run'],
  enrich: ['gbrain', 'enrich', '--thin', '--force'],
};

/** Whether the call was paid for is unknown: asking again could pay twice, so only a person starts it again. */
export function paidCallUnknown(key: PaidCallKey, slug: string): OperationError {
  const argv = ASK_AGAIN[key.phase];
  return opError('write_outcome_unknown', `The model was asked about ${slug}, but the result never reached the database, so whether the call was paid for is unknown.`,
    `gbrain does not ask again by itself, because that could pay twice. If the user agrees to one more paid call, run ${argv.join(' ')}.`,
    { reason: 'paid_call_unanswered', retryable: false,
      fix: { argv, consent: key.phase === 'enrich' ? ['paid'] : [], actor: 'agent', requires_exclusive: false,
        why: 'Asks the model again about pages whose earlier call has no known result, so the user agrees to that cost first.' } });
}

export async function readPaidCall(engine: BrainEngine, key: PaidCallKey): Promise<PaidCall> {
  const [row] = await engine.executeRaw<{ state: string; result_body: string | null; updated_at: string | Date }>(
    `SELECT state, result_body, updated_at FROM model_batch_items WHERE ${ITEM}`, params(key));
  if (row?.state === 'asked') return { state: 'unanswered', askedAt: new Date(row.updated_at) };
  return row?.state === 'succeeded' && row.result_body !== null ? { state: 'answered', answer: row.result_body } : { state: 'new' };
}

/** Records that the call is about to be made and returns its id, or null when another run recorded one first. */
export async function beginPaidCall(engine: BrainEngine, key: PaidCallKey): Promise<string | null> {
  const callId = randomUUID();
  await throughConnectionLoss(engine, async () => {
    // An answer to an earlier version of the page can never be used again.
    await engine.executeRaw(
      `DELETE FROM model_batch_items WHERE phase=$1 AND source_id=$2 AND origin_kind='page' AND origin_key=$3 AND request_hash<>$4 AND state<>'asked'`, params(key));
    await engine.executeRaw(
      `INSERT INTO model_batch_items (phase, source_id, origin_kind, origin_key, request_hash, state, publication_ref)
         VALUES ($1, $2, 'page', $3, $4, 'asked', $5)
       ON CONFLICT (phase, source_id, origin_kind, origin_key, request_hash) DO UPDATE SET state='asked', result_body=NULL,
         publication_ref=EXCLUDED.publication_ref, generation=model_batch_items.generation + 1, updated_at=now()
       WHERE model_batch_items.state NOT IN ('asked','succeeded')`, [...params(key), callId]);
  });
  const mine = await throughConnectionLoss(engine, () => engine.executeRaw(
    `SELECT 1 FROM model_batch_items WHERE ${ITEM} AND state='asked' AND publication_ref=$5`, [...params(key), callId]));
  return mine.length ? callId : null;
}

/** Stores the answer of the call this run made, with whatever `also` records about it (its cost), or ends as unknown. */
export async function savePaidAnswer(engine: BrainEngine, key: PaidCallKey, slug: string, callId: string, answer: string,
  also: (tx: BrainEngine) => Promise<void>): Promise<void> {
  try {
    await throughConnectionLoss(engine, () => engine.transaction(async tx => {
      await tx.executeRaw(`UPDATE model_batch_items SET state='succeeded', result_body=$6, updated_at=now() WHERE ${ITEM} AND publication_ref=$5 AND state='asked'`,
        [...params(key), callId, answer]);
      await also(tx);
    }));
  } catch (error) {
    throw isLostAnswer(error) ? paidCallUnknown(key, slug) : error;
  }
}

/**
 * The call's result is known and used up (applied, unusable or refused), so nothing of it is kept. A lost connection
 * leaves the record, which errs on the side of not paying again.
 */
export async function endPaidCall(engine: BrainEngine, key: PaidCallKey): Promise<void> {
  await throughConnectionLoss(engine, () => engine.executeRaw(`DELETE FROM model_batch_items WHERE ${ITEM}`, params(key)))
    .catch(error => { if (!isLostAnswer(error)) throw error; });
}

/** Whether an aborted call was given up on purpose (shutdown, cancel, timeout) and may be asked again; losing the job's lock is not. */
export function abortedOnPurpose(signal: AbortSignal | undefined): boolean {
  const reason: unknown = signal?.reason;
  return !(reason instanceof Error && /^lock-/.test(reason.message));
}

/** A person agreed to pay again: forget this page's calls with no known result. Stored answers stay and are used. */
export async function forgetUnansweredCalls(engine: BrainEngine, phase: PaidCallPhase, sourceId: string, pageId: number): Promise<void> {
  await engine.executeRaw(`DELETE FROM model_batch_items WHERE phase=$1 AND source_id=$2 AND origin_kind='page' AND origin_key=$3 AND state='asked'`,
    [phase, sourceId, String(pageId)]);
}

/** Drops answers nothing used for 7 days, and the records of pages that no longer exist. */
export async function sweepPaidCalls(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(
    `DELETE FROM model_batch_items i WHERE i.phase IN ('chronicle','enrich') AND ((i.state<>'asked' AND i.updated_at < now() - interval '7 days')
       OR NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=i.source_id AND p.id::text=i.origin_key))`);
}
