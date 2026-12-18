/** People-promotion receipts. Purge cleanup belongs to the lifecycle owner; source deletion cascades receipts. */
import { isMissingSchemaObject } from '../utils.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';

export interface PeoplePromotionReceipt {
  id: string; source_id: string; candidate_id: string; digest: string;
  mode: 'create' | 'into'; target_slug: string; state: 'pending' | 'committed' | 'undone' | 'invalidated';
  step: 'page' | 'moves' | 'done'; plan: Record<string, unknown>;
  page_request_id: string | null; move_request_id: string | null; page_revision: string | null;
  outcome: Record<string, unknown> | null; invalidated_reason: string | null; created_at: string; updated_at: string;
}
export interface PeoplePromotionQuery {
  id?: string; sourceId?: string; candidateId?: string; digest?: string; pendingOnly?: boolean; excludeInvalidated?: boolean; activeOnly?: boolean;
}
export type PeoplePromotionInsert = Pick<PeoplePromotionReceipt,
  'id' | 'source_id' | 'candidate_id' | 'digest' | 'mode' | 'target_slug' | 'plan'> & { source_incarnation: string };
export interface PeoplePromotionPatch {
  state?: PeoplePromotionReceipt['state']; step?: PeoplePromotionReceipt['step']; outcome?: Record<string, unknown>;
  page_revision?: string | null; page_request_id?: string; move_request_id?: string; onlyValid?: boolean;
}

export async function readPeoplePromotionReceipt(raw: EngineRawRead, q: PeoplePromotionQuery): Promise<PeoplePromotionReceipt | null> {
  const [row] = await raw<PeoplePromotionReceipt>(`SELECT id, source_id, candidate_id, digest, mode, target_slug, state, step, plan,
  page_request_id, move_request_id, page_revision, outcome, invalidated_reason, created_at::text, updated_at::text FROM people_promotion_receipts
    WHERE ($1::text IS NULL OR id = $1) AND ($2::text IS NULL OR source_id = $2)
      AND ($3::text IS NULL OR candidate_id = $3) AND ($4::text IS NULL OR digest = $4)
      AND (NOT $5::boolean OR state = 'pending') AND (NOT $6::boolean OR state <> 'invalidated') AND (NOT $7::boolean OR state IN ('pending', 'committed'))
    ORDER BY created_at DESC LIMIT 1`, [q.id ?? null, q.sourceId ?? null, q.candidateId ?? null, q.digest ?? null, q.pendingOnly ?? false, q.excludeInvalidated ?? false, q.activeOnly ?? false]);
  return row ?? null;
}
export async function listPendingPeoplePromotions(raw: EngineRawRead, sourceIds?: readonly string[]): Promise<PeoplePromotionReceipt[] | null> {
  try {
    return await raw<PeoplePromotionReceipt>(`SELECT id, source_id, candidate_id, digest, mode, target_slug, state, step, plan,
  page_request_id, move_request_id, page_revision, outcome, invalidated_reason, created_at::text, updated_at::text FROM people_promotion_receipts
    WHERE state = 'pending' AND ($1::text[] IS NULL OR source_id = ANY($1::text[])) ORDER BY updated_at, id COLLATE "C" LIMIT 50`, [sourceIds ?? null]);
  } catch (error) {
    if (isMissingSchemaObject(error, 'table', 'people_promotion_receipts')) return null;
    throw error;
  }
}
export async function insertPeoplePromotionReceipt(raw: EngineRawRead, r: PeoplePromotionInsert): Promise<boolean> {
  if (r.plan === null) {
    throw Object.assign(new Error('People promotion receipt plan must be an object.'), { code: 'invalid_argument' });
  }
  return (await raw(`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, step, plan)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 'page', $8::text::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
    [r.id, r.source_id, r.source_incarnation, r.candidate_id, r.digest, r.mode, r.target_slug, JSON.stringify(r.plan)])).length > 0;
}
export async function patchPeoplePromotionReceipt(raw: EngineRawRead, id: string, p: PeoplePromotionPatch): Promise<void> {
  await raw(`UPDATE people_promotion_receipts SET state = COALESCE($2, state), step = COALESCE($3, step),
    outcome = COALESCE($4::text::jsonb, outcome), page_revision = CASE WHEN $5::boolean THEN $6 ELSE page_revision END,
    page_request_id = COALESCE($7, page_request_id), move_request_id = COALESCE($8, move_request_id), updated_at = now()
    WHERE id = $1 AND (NOT $9::boolean OR state <> 'invalidated')`,
    [id, p.state ?? null, p.step ?? null, p.outcome ? JSON.stringify(p.outcome) : null, 'page_revision' in p, p.page_revision ?? null,
      p.page_request_id ?? null, p.move_request_id ?? null, p.onlyValid ?? false]);
}
export async function acquirePeoplePromotionLease(raw: EngineRawRead, id: string, holder: string): Promise<boolean> {
  return (await raw(`UPDATE people_promotion_receipts SET lease_until = now() + interval '15 minutes', lease_holder = $2
    WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING id`, [id, holder])).length > 0;
}
export async function releasePeoplePromotionLease(raw: EngineRawRead, id: string, holder: string): Promise<void> {
  await raw('UPDATE people_promotion_receipts SET lease_until = NULL, lease_holder = NULL WHERE id = $1 AND lease_holder = $2', [id, holder]);
}
