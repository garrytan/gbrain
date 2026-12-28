import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment,sqlFragment,trustedSql } from './fragment.ts';
import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
function rekeyConversationSlotSql(): string { return CONVERSATION_SLOT_SQL; }

export async function repointSupersededToKept(raw: EngineRawRead, ids: number[], keeps: number[]): Promise<void> {
  await raw(`UPDATE facts f SET superseded_by = CASE WHEN f.id = x.keep THEN NULL ELSE x.keep END
    FROM unnest($1::bigint[], $2::bigint[]) AS x(id, keep) WHERE f.superseded_by = x.id`, [ids, keeps]);
}

export async function clearOntologySlots(raw: EngineRawRead, ids: number[]): Promise<void> {
  const sql = renderFragment(sqlFragment`UPDATE facts SET dimension = NULL, value = NULL, value_hash = NULL, dim_status = NULL
    WHERE id = ANY(${ids}::bigint[]) AND ${trustedSql(rekeyConversationSlotSql())}`);
  await raw(sql.text, sql.params);
}

export async function deleteRekeyLosers(raw: EngineRawRead, ids: number[]): Promise<void> {
  await raw('DELETE FROM facts WHERE id = ANY($1::bigint[]) AND dimension IS NOT NULL', [ids]);
}

export const LIVE_FACT_SQL = 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';

export const UNBACKED_FACT_SQL = `${unbackedEntitySql('f')} AND ${LIVE_FACT_SQL}`;

export interface RekeyMove { where: string; entity: string; sms: string; params: [unknown, unknown] }

const REKEY_WHERE_BY_ID = 'f.id = $2::bigint AND ';

export const REKEY_WHERE_SHAPES: readonly string[] = [
  'f.entity_slug = $2 AND f.row_num IS NULL',
  REKEY_WHERE_BY_ID + UNBACKED_FACT_SQL,
  'f.entity_slug = $2 AND f.source_markdown_slug IS DISTINCT FROM $2',
  'f.entity_slug = $2',
  'f.source_markdown_slug = $2',
  'f.source_markdown_slug = $3 AND f.expired_at IS NULL',
  'f.id = ANY($2::bigint[])',
];

export const REKEY_ENTITY_SHAPES: readonly string[] = ['$3::text', 'f.entity_slug', '$2::text'];

export const REKEY_SMS_SHAPES: readonly string[] = ['f.source_markdown_slug', '$3::text', '$2::text'];

function rekeyMoveSql(text: string, shapes: readonly string[]): string {
  if (!shapes.includes(text)) throw new Error(`rekey move is not one of the supported shapes: ${text}`);
  return text;
}

const REKEY_LOSERS_1 = `WITH m AS (
      SELECT f.id, f.expired_at, `;

const REKEY_LOSERS_2 = ` AS e, `;

const REKEY_LOSERS_3 = ` AS s, f.dimension, f.value_hash, f.valid_from, f.source
        FROM facts f WHERE f.source_id = $1 AND f.dimension IS NOT NULL AND `;

const REKEY_LOSERS_4 = `),
    cand AS (
      SELECT m.id, m.expired_at, m.e, m.s, m.dimension, m.value_hash, m.valid_from, m.source, 1 AS moving FROM m
      UNION ALL
      SELECT t.id, t.expired_at, t.entity_slug, t.source_markdown_slug, t.dimension, t.value_hash, t.valid_from, t.source, 0 FROM facts t
       WHERE t.source_id = $1 AND t.dimension IS NOT NULL AND NOT EXISTS (SELECT 1 FROM m WHERE m.id = t.id)
         AND EXISTS (SELECT 1 FROM m WHERE m.e = t.entity_slug AND m.s = t.source_markdown_slug AND m.dimension = t.dimension
                       AND m.value_hash = t.value_hash AND m.valid_from = t.valid_from)),
    ranked AS (
      SELECT id, row_number() OVER w AS rn, first_value(id) OVER w AS keep FROM cand
       WHERE e IS NOT NULL AND s IS NOT NULL AND value_hash IS NOT NULL AND valid_from IS NOT NULL
      WINDOW w AS (PARTITION BY e, s, dimension, value_hash, valid_from ORDER BY `;

const REKEY_LOSERS_5 = `, (expired_at IS NULL) DESC, moving, id))
    SELECT id, keep FROM ranked WHERE rn > 1`;

export async function listRekeyLosers(raw: EngineRawRead, sourceId: string, move: RekeyMove): Promise<Array<{ id: number | string; keep: number | string }>> {
  const sql = renderFragment(sqlFragment`${trustedSql(REKEY_LOSERS_1)}${trustedSql(rekeyMoveSql(move.entity, REKEY_ENTITY_SHAPES))}${trustedSql(REKEY_LOSERS_2)}${
    trustedSql(rekeyMoveSql(move.sms, REKEY_SMS_SHAPES))}${trustedSql(REKEY_LOSERS_3)}${trustedSql(rekeyMoveSql(move.where, REKEY_WHERE_SHAPES))}${
    trustedSql(REKEY_LOSERS_4)}${trustedSql(rekeyConversationSlotSql())}${trustedSql(REKEY_LOSERS_5)}`);
  return raw<{ id: number | string; keep: number | string }>(sql.text, [sourceId, ...move.params]);
}
