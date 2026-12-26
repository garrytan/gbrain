/**
 * The batch route's ledger (migration v346): batches, logical items, the
 * immutable attempt membership of each batch, and the owner's source grants.
 * Every statement is scoped by phase and source. Database only, so a
 * repo-less brain keeps the same record.
 */

import type { BrainEngine } from '../../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export type BatchPhase = 'extract_atoms';
export type OriginKind = 'page' | 'transcript';
export interface BatchOrigin { kind: OriginKind; key: string }

export type BatchState = 'preparing' | 'unknown_submission' | 'in_progress' | 'ended' | 'collected' | 'deleted' | 'canceled' | 'failed' | 'quarantined';
export type ItemState = 'queued' | 'in_batch' | 'succeeded' | 'publishing' | 'applied' | 'discarded' | 'superseded' | 'failed_config' | 'expired';

/** Batch states still holding money or provider data. */
export const OPEN_BATCH_STATES: readonly BatchState[] = ['preparing', 'unknown_submission', 'in_progress', 'ended', 'collected', 'quarantined'];

export interface BatchRow {
  id: string; provider_batch_id: string | null; phase: BatchPhase; source_id: string; source_incarnation: string | null; model: string;
  scope_fingerprint: string; state: BatchState; request_count: number; manifest_hash: string; reserved_usd: number; settled_usd: number;
  last_error: string | null; created_at: string; expires_at: string | null; ended_at: string | null; collected_at: string | null; deleted_at: string | null;
  /** JSON array of the spend-meter holds (mcp_spend_reservations) taken for the send, settled at the batch's actual cost when it settles. */
  spend_reservations: string | null;
}
export interface ItemRow {
  id: number; phase: BatchPhase; source_id: string; origin_kind: OriginKind; origin_key: string; request_hash: string; generation: number;
  state: ItemState; batch_attempts: number; result_body: string | null; publication_ref: string | null; updated_at: string;
}
export interface AttemptRow { batch_id: string; custom_id: string; item_id: number | null; request_hash: string; reserved_usd: number; outcome: string | null; settled_usd: number | null }

const num = (v: unknown): number => (v == null ? 0 : Number(v));
const batchRow = (r: Record<string, unknown>): BatchRow => ({ ...(r as unknown as BatchRow), request_count: num(r.request_count), reserved_usd: num(r.reserved_usd), settled_usd: num(r.settled_usd) });
const itemRow = (r: Record<string, unknown>): ItemRow => ({ ...(r as unknown as ItemRow), id: num(r.id), generation: num(r.generation), batch_attempts: num(r.batch_attempts) });

export async function getItem(db: Raw, phase: BatchPhase, sourceId: string, origin: BatchOrigin, requestHash: string): Promise<ItemRow | null> {
  const [row] = await db.executeRaw<Record<string, unknown>>(
    `SELECT * FROM model_batch_items WHERE phase=$1 AND source_id=$2 AND origin_kind=$3 AND origin_key=$4 AND request_hash=$5`,
    [phase, sourceId, origin.kind, origin.key, requestHash]);
  return row ? itemRow(row) : null;
}

export async function itemsInState(db: Raw, phase: BatchPhase, sourceId: string, states: readonly ItemState[]): Promise<ItemRow[]> {
  const rows = await db.executeRaw<Record<string, unknown>>(
    `SELECT * FROM model_batch_items WHERE phase=$1 AND source_id=$2 AND state = ANY($3::text[]) ORDER BY id`, [phase, sourceId, [...states]]);
  return rows.map(itemRow);
}

/**
 * Upsert the item for this exact request and attach it to a batch attempt.
 * An item that was applied, discarded, superseded or expired starts a new
 * generation with no answer (a forced rerun, or an answer scrubbed by age).
 * Other requests of the same origin that are not in flight are superseded.
 */
export async function enqueueItem(db: Raw, phase: BatchPhase, sourceId: string, origin: BatchOrigin, requestHash: string): Promise<number> {
  await db.executeRaw(
    `UPDATE model_batch_items SET state='superseded', result_body=NULL, updated_at=now()
      WHERE phase=$1 AND source_id=$2 AND origin_kind=$3 AND origin_key=$4 AND request_hash<>$5 AND state IN ('queued','succeeded','expired','failed_config')`,
    [phase, sourceId, origin.kind, origin.key, requestHash]);
  const [row] = await db.executeRaw<{ id: number }>(
    `INSERT INTO model_batch_items (phase, source_id, origin_kind, origin_key, request_hash, state)
       VALUES ($1,$2,$3,$4,$5,'queued')
     ON CONFLICT (phase, source_id, origin_kind, origin_key, request_hash) DO UPDATE SET
       generation = CASE WHEN model_batch_items.state IN ('applied','discarded','superseded','expired') THEN model_batch_items.generation + 1 ELSE model_batch_items.generation END,
       batch_attempts = CASE WHEN model_batch_items.state IN ('applied','discarded','superseded','expired') THEN 0 ELSE model_batch_items.batch_attempts END,
       state = 'queued', result_body = NULL, publication_ref = NULL, updated_at = now()
     RETURNING id`,
    [phase, sourceId, origin.kind, origin.key, requestHash]);
  return num(row!.id);
}

export async function insertBatch(db: Raw, b: Pick<BatchRow, 'id' | 'phase' | 'source_id' | 'source_incarnation' | 'model' | 'scope_fingerprint' | 'request_count' | 'manifest_hash' | 'reserved_usd'>): Promise<void> {
  await db.executeRaw(
    `INSERT INTO model_batches (id, phase, source_id, source_incarnation, model, scope_fingerprint, state, request_count, manifest_hash, reserved_usd)
     VALUES ($1,$2,$3,$4,$5,$6,'preparing',$7,$8,$9)`,
    [b.id, b.phase, b.source_id, b.source_incarnation, b.model, b.scope_fingerprint, b.request_count, b.manifest_hash, b.reserved_usd]);
}

export async function insertAttempt(db: Raw, a: Pick<AttemptRow, 'batch_id' | 'custom_id' | 'item_id' | 'request_hash' | 'reserved_usd'>): Promise<void> {
  await db.executeRaw(
    `INSERT INTO model_batch_attempts (batch_id, custom_id, item_id, request_hash, reserved_usd) VALUES ($1,$2,$3,$4,$5)`,
    [a.batch_id, a.custom_id, a.item_id, a.request_hash, a.reserved_usd]);
}

/**
 * Move a batch to `state` and apply `patch`; a null state keeps the current one (recording why a batch is held).
 * With `from`, only a batch still in one of those states changes (another pickup that moved it first wins); returns
 * whether the row changed. `settled_from_attempts` sets settled_usd to the sum of its settled attempts, read in the
 * same statement, so two overlapping collections cannot overwrite each other's total.
 */
export async function setBatchState(db: Raw, id: string, state: BatchState | null,
  patch: { provider_batch_id?: string; last_error?: string | null; expires_at?: string | null; ended_at?: string | null; settled_usd?: number; settled_from_attempts?: boolean; spend_reservations?: readonly string[] } = {},
  from?: readonly BatchState[]): Promise<boolean> {
  const rows = await db.executeRaw(
    `UPDATE model_batches SET state=COALESCE($2::text, state),
        provider_batch_id = COALESCE($3, provider_batch_id),
        last_error = CASE WHEN $4::boolean THEN $5 ELSE last_error END,
        expires_at = COALESCE($6::timestamptz, expires_at),
        ended_at = COALESCE($7::timestamptz, ended_at),
        settled_usd = CASE WHEN $9::boolean THEN (SELECT COALESCE(sum(a.settled_usd), 0) FROM model_batch_attempts a WHERE a.batch_id = $1)
          ELSE COALESCE($8::double precision, settled_usd) END,
        spend_reservations = COALESCE($10::text, spend_reservations),
        collected_at = CASE WHEN $2::text='collected' THEN now() ELSE collected_at END,
        deleted_at = CASE WHEN $2::text='deleted' THEN now() ELSE deleted_at END
      WHERE id=$1 AND ($11::text[] IS NULL OR state = ANY($11::text[])) RETURNING 1`,
    [id, state, patch.provider_batch_id ?? null, 'last_error' in patch, patch.last_error ?? null, patch.expires_at ?? null, patch.ended_at ?? null, patch.settled_usd ?? null,
      patch.settled_from_attempts === true, patch.spend_reservations ? JSON.stringify(patch.spend_reservations) : null, from ? [...from] : null]);
  return rows.length > 0;
}

/** Items of a batch move to in_batch when it is prepared (so no later run sends them again while it is unconfirmed); each counts one more batch attempt. */
export async function markItemsInBatch(db: Raw, batchId: string): Promise<void> {
  await db.executeRaw(
    `UPDATE model_batch_items i SET state='in_batch', batch_attempts=i.batch_attempts+1, updated_at=now()
       FROM model_batch_attempts a WHERE a.batch_id=$1 AND a.item_id=i.id AND i.state='queued' AND i.request_hash=a.request_hash`, [batchId]);
}

/**
 * Items of a batch that will never answer (refused, never received, released) go back to queued for the next run.
 * The attempt still counts, so a request that keeps failing reaches the normal route after MAX_BATCH_ATTEMPTS.
 */
export async function requeueItemsOfBatch(db: Raw, batchId: string): Promise<void> {
  await db.executeRaw(
    `UPDATE model_batch_items i SET state='queued', updated_at=now()
       FROM model_batch_attempts a WHERE a.batch_id=$1 AND a.item_id=i.id AND i.state IN ('queued','in_batch') AND i.request_hash=a.request_hash`, [batchId]);
}

/**
 * Open batches of a phase and source, plus those of a source since deleted (nothing else collects them, and Anthropic
 * still holds their text), and closed batches whose spend-meter holds have not settled yet.
 */
export async function openBatches(db: Raw, phase: BatchPhase | null, sourceId: string | null): Promise<BatchRow[]> {
  const rows = await db.executeRaw<Record<string, unknown>>(
    `SELECT * FROM model_batches b WHERE (state = ANY($1::text[]) OR COALESCE(spend_reservations, '[]') <> '[]') AND ($2::text IS NULL OR phase=$2)
        AND ($3::text IS NULL OR source_id=$3 OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = b.source_id)) ORDER BY created_at`,
    [[...OPEN_BATCH_STATES], phase, sourceId]);
  return rows.map(batchRow);
}

export async function getBatch(db: Raw, id: string): Promise<BatchRow | null> {
  const [row] = await db.executeRaw<Record<string, unknown>>(`SELECT * FROM model_batches WHERE id=$1 OR provider_batch_id=$1`, [id]);
  return row ? batchRow(row) : null;
}

export async function listBatches(db: Raw, opts: { sourceId?: string; limit?: number } = {}): Promise<BatchRow[]> {
  const rows = await db.executeRaw<Record<string, unknown>>(
    `SELECT * FROM model_batches WHERE ($1::text IS NULL OR source_id=$1) ORDER BY created_at DESC LIMIT $2`, [opts.sourceId ?? null, opts.limit ?? 50]);
  return rows.map(batchRow);
}

export async function attemptsOf(db: Raw, batchId: string): Promise<AttemptRow[]> {
  const rows = await db.executeRaw<Record<string, unknown>>(`SELECT * FROM model_batch_attempts WHERE batch_id=$1 ORDER BY custom_id`, [batchId]);
  return rows.map(r => ({ ...(r as unknown as AttemptRow), item_id: r.item_id == null ? null : num(r.item_id), reserved_usd: num(r.reserved_usd), settled_usd: r.settled_usd == null ? null : num(r.settled_usd) }));
}

/** Per-batch request outcome counts for status output. */
export async function attemptCounts(db: Raw, batchId: string): Promise<Record<string, number>> {
  const rows = await db.executeRaw<{ outcome: string | null; n: number }>(
    `SELECT COALESCE(outcome, 'pending') AS outcome, count(*)::int AS n FROM model_batch_attempts WHERE batch_id=$1 GROUP BY 1`, [batchId]);
  return Object.fromEntries(rows.map(r => [r.outcome ?? 'pending', num(r.n)]));
}

/** Record one attempt's outcome once; a second record for a settled attempt is ignored. Returns false when already settled. */
export async function settleAttempt(db: Raw, batchId: string, customId: string, outcome: string, usage: unknown, settledUsd: number): Promise<boolean> {
  const rows = await db.executeRaw(
    `UPDATE model_batch_attempts SET outcome=$3, usage=$4, settled_usd=$5 WHERE batch_id=$1 AND custom_id=$2 AND outcome IS NULL RETURNING 1`,
    [batchId, customId, outcome, usage == null ? null : JSON.stringify(usage), settledUsd]);
  return rows.length > 0;
}

/**
 * Apply one attempt's result to its item, only while the item is still this
 * attempt's request in flight: a discarded, superseded or newer item keeps
 * its state and never takes the returned text.
 */
export async function applyAttemptResult(db: Raw, itemId: number, requestHash: string, next: { state: ItemState; resultBody?: string | null }): Promise<boolean> {
  const rows = await db.executeRaw(
    `UPDATE model_batch_items SET state=$3, result_body=$4, updated_at=now() WHERE id=$1 AND request_hash=$2 AND state='in_batch' RETURNING 1`,
    [itemId, requestHash, next.state, next.resultBody ?? null]);
  return rows.length > 0;
}

/** The phase consumed a replayed answer: drop the text, keep the publication link. `pending` keeps it until the write commits. */
export async function markApplied(db: Raw, itemId: number, publicationRef: string | null, pending: boolean): Promise<void> {
  await db.executeRaw(
    `UPDATE model_batch_items SET state=$2, publication_ref=COALESCE($3, publication_ref),
        result_body = CASE WHEN $2='applied' THEN NULL ELSE result_body END,
        applied_at = CASE WHEN $2='applied' THEN now() ELSE applied_at END, updated_at=now()
      WHERE id=$1 AND state IN ('succeeded','publishing')`,
    [itemId, pending ? 'publishing' : 'applied', publicationRef]);
}

/** The item's origin is gone or changed (purge, edit, opt-out): scrub the text, keep a text-free marker. */
export async function discardOrigin(db: Raw, sourceId: string, origin: BatchOrigin): Promise<number> {
  const rows = await db.executeRaw(
    `UPDATE model_batch_items SET state=CASE WHEN state IN ('applied') THEN state ELSE 'discarded' END, result_body=NULL, updated_at=now()
      WHERE source_id=$1 AND origin_kind=$2 AND origin_key=$3 AND (result_body IS NOT NULL OR state IN ('queued','in_batch','succeeded','publishing')) RETURNING 1`,
    [sourceId, origin.kind, origin.key]);
  return rows.length;
}

/** Hard-deleted pages take their stored answers with them; a text-free marker keeps a batch attempt's accounting until its batch settles. */
export async function discardAnswersOfPages(db: Raw, sourceId: string, pageIds: readonly number[]): Promise<number> {
  if (!pageIds.length) return 0;
  return (await db.executeRaw(`UPDATE model_batch_items SET state=CASE WHEN state='applied' THEN state ELSE 'discarded' END, result_body=NULL, updated_at=now()
    WHERE source_id=$1 AND origin_kind='page' AND origin_key=ANY($2::text[]) AND (result_body IS NOT NULL OR state IN ('queued','in_batch','succeeded','publishing','asked')) RETURNING 1`,
  [sourceId, pageIds.map(String)])).length;
}

/**
 * A purged claim takes the stored answers of the pages that held it, and every stored answer quoting it, with it. A
 * timeline answer stays known as asked, so the page is not paid for again; `enrich` records hold no page text.
 */
export async function discardAnswersOfClaim(db: Raw, sourceId: string, claim: string, pageIds: readonly number[]): Promise<number> {
  if (!(await ledgerPresent(db))) return 0; // a restored archive from before v346
  const needle = claim.toLowerCase();
  return (await db.executeRaw(
    `UPDATE model_batch_items SET state=CASE WHEN state='applied' THEN state WHEN phase='chronicle' THEN 'asked' ELSE 'discarded' END, result_body=NULL, updated_at=now()
      WHERE source_id=$1 AND phase<>'enrich' AND ((origin_kind='page' AND origin_key=ANY($2::text[]) AND state IN ('queued','in_batch','succeeded','publishing'))
        OR ($3<>'' AND (strpos(lower(result_body), $3)>0 OR strpos(lower(result_body), $4)>0))) RETURNING 1`,
    [sourceId, pageIds.map(String), needle, JSON.stringify(needle).slice(1, -1)])).length;
}

/** Answers stored but unapplied for 7 days lose their text; the item is asked again later. */
export async function expireStaleAnswers(db: Raw, phase: BatchPhase, sourceId: string): Promise<number> {
  const rows = await db.executeRaw(
    `UPDATE model_batch_items SET state='expired', result_body=NULL, updated_at=now()
      WHERE phase=$1 AND source_id=$2 AND state='succeeded' AND updated_at < now() - interval '7 days' RETURNING 1`, [phase, sourceId]);
  return rows.length;
}

export async function sourceIncarnation(db: Raw, sourceId: string): Promise<string | null> {
  const [row] = await db.executeRaw<{ incarnation: string | null }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id=$1`, [sourceId]);
  return row?.incarnation ?? null;
}

/** The owner's private-upload consent for this source, valid only for the source incarnation it was given for. */
export async function hasSourceGrant(db: Raw, sourceId: string): Promise<boolean> {
  const rows = await db.executeRaw(
    `SELECT 1 FROM model_batch_source_grants g JOIN sources s ON s.id=g.source_id
      WHERE g.source_id=$1 AND g.source_incarnation = s.incarnation::text`, [sourceId]);
  return rows.length > 0;
}

export async function setSourceGrant(db: Raw, sourceId: string, incarnation: string, warningVersion: number): Promise<void> {
  await db.executeRaw(
    `INSERT INTO model_batch_source_grants (source_id, source_incarnation, warning_version) VALUES ($1,$2,$3)
     ON CONFLICT (source_id) DO UPDATE SET source_incarnation=EXCLUDED.source_incarnation, warning_version=EXCLUDED.warning_version, granted_at=now()`,
    [sourceId, incarnation, warningVersion]);
}

export async function revokeSourceGrant(db: Raw, sourceId: string): Promise<boolean> {
  return (await db.executeRaw(`DELETE FROM model_batch_source_grants WHERE source_id=$1 RETURNING 1`, [sourceId])).length > 0;
}

/** Money still held by open batches (reserved minus settled), per source. */
export async function heldUsd(db: Raw, sourceId: string | null): Promise<number> {
  const [row] = await db.executeRaw<{ usd: number | null }>(
    `SELECT COALESCE(sum(GREATEST(reserved_usd - settled_usd, 0)), 0) AS usd FROM model_batches
      WHERE state = ANY($1::text[]) AND state <> 'collected' AND ($2::text IS NULL OR source_id=$2)`, [[...OPEN_BATCH_STATES], sourceId]);
  return num(row?.usd);
}

/** Whether migration v346's ledger tables exist (a brain not yet migrated has no batch route). */
export async function ledgerPresent(db: Raw): Promise<boolean> {
  const [row] = await db.executeRaw<{ present: boolean }>(`SELECT to_regclass('model_batch_items') IS NOT NULL AND to_regclass('model_batches') IS NOT NULL AS present`);
  return row?.present === true;
}

/** An answer whose origin settled elsewhere (its managed write committed) no longer keeps its text. */
export async function settlePublishingOrigin(db: Raw, phase: BatchPhase, sourceId: string, origin: BatchOrigin): Promise<void> {
  await db.executeRaw(
    `UPDATE model_batch_items SET state='applied', result_body=NULL, applied_at=now(), updated_at=now()
      WHERE phase=$1 AND source_id=$2 AND origin_kind=$3 AND origin_key=$4 AND state='publishing'`,
    [phase, sourceId, origin.kind, origin.key]);
}

/** Sources holding stored answers the phase has not applied yet. */
export async function sourcesWithAnswers(db: Raw, phase: BatchPhase): Promise<string[]> {
  return (await db.executeRaw<{ source_id: string }>(
    `SELECT DISTINCT source_id FROM model_batch_items WHERE phase=$1 AND state IN ('succeeded','publishing')`, [phase])).map(r => r.source_id);
}

/** Live page slugs for page ids of one source. */
export async function livePageSlugs(db: Raw, sourceId: string, pageIds: readonly number[]): Promise<string[]> {
  return (await db.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id=$1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL`, [sourceId, [...pageIds]])).map(r => r.slug);
}

/** What the model_batches_stuck doctor check reports: batches that need a person or a pickup, and answers left unapplied for 3 days. */
export async function stuckBatches(db: Raw): Promise<{ batches: BatchRow[]; unapplied: { source_id: string; items: number }[] }> {
  const batches = (await db.executeRaw<Record<string, unknown>>(
    `SELECT * FROM model_batches WHERE state IN ('unknown_submission','quarantined','preparing')
        OR (state IN ('in_progress','ended') AND expires_at IS NOT NULL AND expires_at < now())
      ORDER BY created_at`)).map(batchRow);
  const unapplied = (await db.executeRaw<{ source_id: string; items: number }>(
    `SELECT source_id, count(*)::int AS items FROM model_batch_items
      WHERE phase='extract_atoms' AND state IN ('succeeded','publishing') AND updated_at < now() - interval '3 days' GROUP BY source_id ORDER BY source_id`)).map(r => ({ source_id: r.source_id, items: num(r.items) }));
  return { batches, unapplied };
}
