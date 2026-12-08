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
