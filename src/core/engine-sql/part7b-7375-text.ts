/** Part 7b (7.3/7.5): the constant predicates of the purge and failed-write reads, written out as fragments so the dynamic-SQL guard sees only literal text; each equals what its master builder returns for the fixed aliases (pinned in part7b-7375-text-pin.test.ts). */
import { sqlFragment } from './fragment.ts';

/** isWithdrawnFactSql over the withdrawal subject of a fact and the fp / fp_v1 lateral columns. */
export const WITHDRAWN_FACT = sqlFragment`(EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp_v1))`;

/** notWithdrawnFactSql ('distinct' key match) over the same subject and columns. */
export const NOT_WITHDRAWN_FACT = sqlFragment`NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp_v1)`;

/** factFingerprintsLateralSql('f', 'fp'). */
export const FACT_FINGERPRINTS_LATERAL = sqlFragment`CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp`;

/** GUARD_REFUSAL_SQL('r'). */
export const GUARD_REFUSAL = sqlFragment`(r.state='failed' AND (r.error_code='writer_coordinator_required'
  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%')))`;

/** DRIFT_REFUSAL_SQL('r'). */
export const DRIFT_REFUSAL = sqlFragment`(r.state='conflict' AND r.error_code='source_changed')`;

/** supersessionSql('r', 'c'). */
export const SUPERSESSION = sqlFragment`(c.source_id=r.source_id AND c.slug=r.slug AND c.sequence>r.sequence AND (
    (c.digest=r.digest AND c.state IN ('committed','failed','queued','running','recovering'))
    OR (c.state IN ('committed','queued','running','recovering') AND (c.operation IN ('delete_page','purge_page') OR r.operation='put_page'))
    OR (r.slug='__managed_sync_checkpoint__' AND r.operation='submit_job' AND c.state='committed' AND c.operation='submit_job'
      AND COALESCE((SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id),'managed_sync_checkpoint')='managed_sync_checkpoint'
      AND COALESCE(c.intent->>'kind','managed_sync_checkpoint')='managed_sync_checkpoint')
    OR (r.operation='put_page' AND c.state='failed' AND c.operation='put_page' AND COALESCE(NOT (c.intent ? 'kind'), false))
    OR (r.operation='submit_job' AND c.state='committed'
      AND (c.operation IN ('put_page','edit_page','append_page','delete_page','purge_page') OR (c.operation='submit_job' AND c.worktree_id IS NOT NULL
        AND (r.slug<>'__managed_sync_checkpoint__' OR c.intent->>'kind' IN ('managed_sync_import','managed_sync_delete'))))
      AND (SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id) IN ('managed_sync_import','managed_sync_delete'))
    OR (r.operation='submit_job' AND c.operation='submit_job' AND c.state='committed' AND COALESCE(c.intent ? 'retryOf', false)
      AND EXISTS (SELECT 1 FROM persistence_requests k, persistence_requests cc WHERE k.id=r.id AND cc.sequence=c.sequence
        AND k.intent->>'kind' IN ('connector_v2_import','connector_v2_delete','connector_v2_checkpoint')
        AND cc.intent->>'kind'=k.intent->>'kind' AND cc.principal_kind=k.principal_kind AND cc.principal_id=k.principal_id
        AND cc.source_incarnation=k.source_incarnation
        AND EXISTS (WITH RECURSIVE lineage(request_id, sequence, intent, depth) AS (
            SELECT cc.request_id, cc.sequence, cc.intent, 0
            UNION ALL
            SELECT p.request_id, p.sequence, p.intent, l.depth+1 FROM lineage l JOIN persistence_requests p
              ON p.principal_kind=k.principal_kind AND p.principal_id=k.principal_id
              AND p.request_id=CASE WHEN l.intent->>'retryOf' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (l.intent->>'retryOf')::uuid END
            WHERE l.depth<32 AND p.sequence<l.sequence AND p.source_id=k.source_id
              AND p.source_incarnation=k.source_incarnation AND p.operation=k.operation AND p.slug=k.slug AND p.intent->>'kind'=k.intent->>'kind')
          SELECT 1 FROM lineage WHERE request_id=k.request_id)))))`;

/** supersessionOrderSql('r', 'c'). */
export const SUPERSESSION_ORDER = sqlFragment`(c.digest=r.digest AND c.state='committed') DESC, (c.digest=r.digest) DESC, c.sequence`;

/** syncDeleteOrigin('p'). */
export const SYNC_DELETE_ORIGIN = sqlFragment`(EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = 'sync-delete-tombstone'
      AND sdt.fingerprint = p.id::text AND p.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz)
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = p.source_id AND sdr.slug = p.slug AND sdr.page_id = p.id
      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'
      AND sdr.completed_at >= p.deleted_at))`;
