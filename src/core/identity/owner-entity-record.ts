import type { BrainEngine } from '../engine.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { type OwnerEntityBasis, type OwnerIdentity, RESERVED_OWNER_SLUG } from './owner.ts';

export const OWNER_ENTITY_RECORD_OP = 'owner-identity-entity';

export interface RecordedOwnerEntity {
  source_id: string;
  source_incarnation: string;
  member: string | null;
  entity_slug: string;
  basis: OwnerEntityBasis;
  recorded_at: string;
}

const READ_RECORDS = `SELECT c.completed_keys->0 AS choice
  FROM op_checkpoints c JOIN sources s ON s.id=c.fingerprint
    AND s.incarnation::text=c.completed_keys->0->>'source_incarnation'
  WHERE c.op=$1 AND s.archived IS NOT TRUE`;

export async function readRecordedOwnerEntity(engine: BrainEngine, sourceId: string): Promise<RecordedOwnerEntity | null> {
  const [row] = await engine.executeRaw<{ choice: RecordedOwnerEntity }>(`${READ_RECORDS} AND s.id=$2`, [OWNER_ENTITY_RECORD_OP, sourceId]);
  return row?.choice ?? null;
}

export async function listRecordedOwnerEntities(engine: BrainEngine): Promise<RecordedOwnerEntity[]> {
  const rows = await engine.executeRaw<{ choice: RecordedOwnerEntity }>(`${READ_RECORDS} ORDER BY s.id`, [OWNER_ENTITY_RECORD_OP]);
  return rows.map(row => row.choice);
}

export function ownerEntityBasis(identity: OwnerIdentity, sourceId: string, entitySlug: string): OwnerEntityBasis {
  if (entitySlug === identity.entity.slug && (!identity.entity.source_id || identity.entity.source_id === sourceId)) return identity.entity.basis;
  if (identity.pages.some(page => page.source_id === sourceId && page.slug === entitySlug)) return 'identifier_page';
  return entitySlug === RESERVED_OWNER_SLUG ? 'reserved_page' : 'member_page';
}

export async function recordOwnerEntityChoice(tx: BrainEngine, sourceId: string, identity: OwnerIdentity, entitySlug: string): Promise<void> {
  await tx.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys)
    SELECT $1, s.id, jsonb_build_array(jsonb_build_object('source_id', s.id, 'source_incarnation', s.incarnation,
      'member', $3::text, 'entity_slug', $4::text, 'basis', $5::text, 'recorded_at', now()))
    FROM sources s WHERE s.id=$2 AND s.archived IS NOT TRUE
    ON CONFLICT(op, fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()
    WHERE ((op_checkpoints.completed_keys->0) - 'recorded_at') IS DISTINCT FROM ((EXCLUDED.completed_keys->0) - 'recorded_at')
      AND (op_checkpoints.completed_keys->0->>'source_incarnation' IS DISTINCT FROM EXCLUDED.completed_keys->0->>'source_incarnation'
        OR op_checkpoints.completed_keys->0->>'member' IS DISTINCT FROM $3
        OR op_checkpoints.completed_keys->0->>'entity_slug' = $4
        OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=$2 AND f.entity_slug=op_checkpoints.completed_keys->0->>'entity_slug'
          AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
          AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source <> ALL($6::text[])))`,
    [OWNER_ENTITY_RECORD_OP, sourceId, identity.member, entitySlug, ownerEntityBasis(identity, sourceId, entitySlug), [...AUDIT_ROW_SOURCES]]);
}
