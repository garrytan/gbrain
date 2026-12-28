import type {BrainEngine} from '../engine.ts';
import {quoteIdentifier} from '../search/embedding-column.ts';
import {chunkGenerationFilter} from '../search/safe-chunks.ts';
import {sqlFragment,trustedSql,renderFragment} from './fragment.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export async function listVectorlessChunkIndexes(engine: Raw, pageId: number, column: string): Promise<number[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT cc.chunk_index FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ${pageId} AND cc.${trustedSql(quoteIdentifier(column))} IS NULL AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}`);
  const rows = await engine.executeRaw<{ chunk_index: number }>(text, params);
  return rows.map(row => Number(row.chunk_index));
}
