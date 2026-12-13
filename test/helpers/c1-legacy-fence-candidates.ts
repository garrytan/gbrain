/** Frozen inline candidate read from 5a3520754c for SQL differential proof. */
import type { BrainEngine } from '../../src/core/engine.ts';
import type { FactPreimage } from '../../src/core/generations/adapters/fact-rows.ts';
import { openedFactRowSql } from '../../src/core/persistence/context.ts';
const FACT_PREIMAGE_SQL = `jsonb_build_object('id', f.id, 'row_num', f.row_num, 'fact', f.fact, 'visibility', f.visibility, 'kind', f.kind,
  'entity_slug', f.entity_slug, 'source', f.source, 'expired_at', f.expired_at, 'valid_from', f.valid_from, 'valid_until', f.valid_until,
  'superseded_by', f.superseded_by, 'consolidated_at', f.consolidated_at, 'consolidated_into', f.consolidated_into, 'attributed_to', f.attributed_to)`;
export async function legacyFenceCandidates(tx:BrainEngine,input:{sourceId:string;slug:string;incoming:string}):Promise<FactPreimage[]>{
  return (await tx.executeRaw<{ preimage: FactPreimage }>(`SELECT ${FACT_PREIMAGE_SQL} AS preimage FROM facts f
      WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.row_num IS NOT NULL
        AND (COALESCE(f.source,'') NOT LIKE 'cli:extract-conversation-facts%'
          OR EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS c(row_num integer) WHERE c.row_num=f.row_num))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS n(row_num integer,fact text,visibility text)
          WHERE n.row_num=f.row_num AND n.fact=f.fact AND n.visibility=f.visibility)
        AND NOT ${openedFactRowSql('f', '$3')}
      ORDER BY f.row_num, f.id`, [input.sourceId, input.slug, input.incoming])).map(row => row.preimage);
}
