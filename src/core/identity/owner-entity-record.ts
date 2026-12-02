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

export interface SourceOwnerRecord {
  source_id: string;
  source_incarnation: string;
  entries: RecordedOwnerEntity[];
}

function parseEntries(raw: unknown, sourceId: string, incarnation: string): RecordedOwnerEntity[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is RecordedOwnerEntity =>
    !!item && typeof item === 'object'
    && (item as RecordedOwnerEntity).source_id === sourceId
    && (item as RecordedOwnerEntity).source_incarnation === incarnation
    && typeof (item as RecordedOwnerEntity).entity_slug === 'string');
}

export async function listSourceOwnerRecords(engine: BrainEngine, sourceId?: string): Promise<SourceOwnerRecord[]> {
  const rows = await engine.executeRaw<{ source_id: string; source_incarnation: string; completed_keys: unknown }>(
    `SELECT s.id AS source_id, s.incarnation::text AS source_incarnation, c.completed_keys
     FROM sources s LEFT JOIN op_checkpoints c ON c.op=$1 AND c.fingerprint=s.id
     WHERE s.archived IS NOT TRUE${sourceId ? ' AND s.id=$2' : ''} ORDER BY s.id`,
    sourceId ? [OWNER_ENTITY_RECORD_OP, sourceId] : [OWNER_ENTITY_RECORD_OP],
  );
  return rows.map(row => ({
    source_id: row.source_id,
    source_incarnation: row.source_incarnation,
    entries: parseEntries(row.completed_keys, row.source_id, row.source_incarnation),
  }));
}

export async function readRecordedOwnerEntities(engine: BrainEngine, sourceId: string): Promise<RecordedOwnerEntity[]> {
  return (await listSourceOwnerRecords(engine, sourceId))[0]?.entries ?? [];
}

export async function readRecordedOwnerEntity(engine: BrainEngine, sourceId: string): Promise<RecordedOwnerEntity | null> {
  return (await readRecordedOwnerEntities(engine, sourceId))[0] ?? null;
}

export async function listRecordedOwnerEntities(engine: BrainEngine): Promise<RecordedOwnerEntity[]> {
  return (await listSourceOwnerRecords(engine)).flatMap(row => row.entries);
}

export async function activeDerivedOwnerEntities(engine: BrainEngine, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  if (!slugs.length) return [];
  const rows = await engine.executeRaw<{ entity_slug: string }>(
    `SELECT DISTINCT f.entity_slug FROM facts f
     WHERE f.source_id=$1 AND f.entity_slug=ANY($2::text[])
       AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
       AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source <> ALL($3::text[])
     ORDER BY f.entity_slug`,
    [sourceId, [...new Set(slugs)], [...AUDIT_ROW_SOURCES]],
  );
  return rows.map(row => row.entity_slug);
}

export function ownerEntityBasis(identity: OwnerIdentity, sourceId: string, entitySlug: string): OwnerEntityBasis {
  if (entitySlug === identity.entity.slug && (!identity.entity.source_id || identity.entity.source_id === sourceId)) return identity.entity.basis;
  if (identity.pages.some(page => page.source_id === sourceId && page.slug === entitySlug)) return 'identifier_page';
  return entitySlug === RESERVED_OWNER_SLUG ? 'reserved_page' : 'member_page';
}

export async function recordOwnerEntityChoice(tx: BrainEngine, sourceId: string, identity: OwnerIdentity, entitySlug: string): Promise<void> {
  const src = (await listSourceOwnerRecords(tx, sourceId))[0];
  if (!src) return;
  const basis = ownerEntityBasis(identity, sourceId, entitySlug);
  const sameMember = src.entries.filter(entry => entry.member === identity.member);
  const current = sameMember.find(entry => entry.entity_slug === entitySlug);
  const others = sameMember.filter(entry => entry.entity_slug !== entitySlug);
  const activeOthers = others.length ? new Set(await activeDerivedOwnerEntities(tx, sourceId, others.map(entry => entry.entity_slug))) : new Set<string>();
  if (current && current.basis === basis && activeOthers.size === others.length) return;
  const nextEntry: RecordedOwnerEntity = {
    source_id: src.source_id,
    source_incarnation: src.source_incarnation,
    member: identity.member,
    entity_slug: entitySlug,
    basis,
    recorded_at: new Date().toISOString(),
  };
  await tx.executeRaw(
    `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)
     ON CONFLICT(op, fingerprint) DO UPDATE SET completed_keys = COALESCE(
       (SELECT jsonb_agg(e) FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(op_checkpoints.completed_keys) = 'array' THEN op_checkpoints.completed_keys ELSE '[]'::jsonb END
       ) AS e
       WHERE (e->>'source_id') = $2 AND (e->>'source_incarnation') = $4
         AND (
           (e->>'member') IS DISTINCT FROM $5::text
           OR ((e->>'entity_slug') <> $6::text AND EXISTS (
             SELECT 1 FROM facts f
             WHERE f.source_id = $2 AND f.entity_slug = (e->>'entity_slug')
               AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
               AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source <> ALL($7::text[])
           ))
         )),
       '[]'::jsonb
     ) || $3::text::jsonb, updated_at = now()`,
    [OWNER_ENTITY_RECORD_OP, sourceId, JSON.stringify([nextEntry]), src.source_incarnation, identity.member, entitySlug, [...AUDIT_ROW_SOURCES]],
  );
}
