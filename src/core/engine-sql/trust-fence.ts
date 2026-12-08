import type {BrainEngine} from '../engine.ts';
import {renderFragment} from './fragment.ts';
import {openedFactRowSql} from '../persistence/context.ts';
import {trustRankSql} from '../trust/tier.ts';
import type {LegacyUnscopedRead} from './brands.ts';
import {sqlFragment,trustedSql} from './fragment.ts';
export const WRITER_RANK_SQL = trustRankSql(`COALESCE(NULLIF(current_setting('gbrain.write_trust_tier', true), ''), 'unknown')`);

export interface FenceRowsTarget { sourceId: string; slug: string; incoming: string }

export interface FenceFactRow { id: number; row_num: number; fact: string; visibility: string; trust_tier: string; above: boolean; opened: boolean }

export async function listFenceFactRows(exec: LegacyUnscopedRead, target: FenceRowsTarget): Promise<FenceFactRow[]> {
  // A contested row a widening proposal stored narrower (pending, rejected or undone) is held while the fence still asks for world at its position.
  const held = trustedSql(`f.visibility <> 'world' AND EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.action IN ('supersede_fact', 'confirm') AND tp.related_table = 'facts'
      AND tp.related_id = f.id AND tp.status IN ('pending', 'rejected', 'undone') AND tp.before_state->'visibility' IS NOT NULL)
    AND EXISTS (SELECT 1 FROM jsonb_to_recordset(v.incoming::text::jsonb) AS w(row_num integer, fact text, visibility text)
      WHERE w.row_num = f.row_num AND w.fact = f.fact AND w.visibility = 'world')`);
  const opened = trustedSql(openedFactRowSql('f', 'v.incoming'));
  const above = trustedSql(`${trustRankSql('f.trust_tier')} > ${WRITER_RANK_SQL}`);
  const rows = (await exec.run<FenceFactRow>(sqlFragment`SELECT f.id, f.row_num, f.fact, f.visibility, f.trust_tier, ${above} AS above, ${opened} AS opened FROM facts f
      CROSS JOIN (SELECT ${target.incoming}::text AS incoming) v
      WHERE f.source_id = ${target.sourceId} AND f.source_markdown_slug = ${target.slug} AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND (COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%'
          OR EXISTS (SELECT 1 FROM jsonb_to_recordset(v.incoming::text::jsonb) AS c(row_num integer) WHERE c.row_num = f.row_num))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(v.incoming::text::jsonb) AS n(row_num integer, fact text, visibility text)
          WHERE n.row_num = f.row_num AND n.fact = f.fact AND n.visibility = f.visibility)
        AND (${above} OR (${held}) OR ${opened})
      ORDER BY f.row_num FOR UPDATE OF f`)).rows;
  return rows;
}

const OCCUPIED_ROWS_SQL = 'SELECT row_num FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL AND expired_at IS NULL';

const LIVE_ROW_AT_SQL = `SELECT id, trust_tier FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = $3 AND expired_at IS NULL`;

export interface FenceRestatement { row_num: number; fact: string; entity: string | null }

export interface TrustedPrivateCopy { row_num: number; id: number; visibility: string; trust_tier: string }

export async function listOccupiedFenceRowNums(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<number[]> {
  return (await raw.executeRaw<{ row_num: number }>(OCCUPIED_ROWS_SQL, [sourceId, slug])).map(r => Number(r.row_num));
}

export async function listTrustedPrivateCopies(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, restated: readonly FenceRestatement[]): Promise<TrustedPrivateCopy[]> {
  const { text, params } = renderFragment(sqlFragment`${trustedSql(`SELECT DISTINCT ON (r.row_num) r.row_num, f.id, f.visibility, f.trust_tier
      FROM jsonb_to_recordset($3::text::jsonb) AS r(row_num integer, fact text, entity text)
      JOIN facts f ON f.source_id = $1 AND f.expired_at IS NULL AND (f.source_markdown_slug = $2 OR f.entity_slug = r.entity)
        AND f.fact = r.fact AND f.visibility <> 'world' AND `)}${trustedSql(trustRankSql('f.trust_tier'))}${trustedSql(' > ')}${trustedSql(WRITER_RANK_SQL)}${trustedSql(`
      WHERE (f.source_markdown_slug = $2
          AND NOT EXISTS (SELECT 1 FROM facts w WHERE w.source_id = $1 AND w.source_markdown_slug = $2 AND w.expired_at IS NULL AND w.visibility = 'world' AND w.fact = f.fact))
        OR (f.entity_slug = r.entity AND f.source_markdown_slug IS DISTINCT FROM $2 AND (f.valid_until IS NULL OR f.valid_until > now())
          AND NOT EXISTS (SELECT 1 FROM facts w WHERE w.source_id = $1 AND w.entity_slug = r.entity AND w.expired_at IS NULL AND w.visibility = 'world'
            AND w.fact = f.fact AND (w.valid_until IS NULL OR w.valid_until > now())))
      ORDER BY r.row_num, COALESCE(f.source_markdown_slug = $2, false) DESC, f.id`)}`);
  if (params.length) throw new Error('listTrustedPrivateCopies: the statement must bind no fragment values');
  return raw.executeRaw<TrustedPrivateCopy>(text, [sourceId, slug, JSON.stringify(restated.map(r => ({ row_num: r.row_num, fact: r.fact, entity: r.entity ?? null })))]);
}

export async function readLiveFenceFactAt(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, rowNum: number): Promise<{ id: number; trust_tier: string } | null> {
  return (await raw.executeRaw<{ id: number; trust_tier: string }>(LIVE_ROW_AT_SQL, [sourceId, slug, rowNum]))[0] ?? null;
}

export async function listFactsAboveWriter(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<Array<{ id: number; trust_tier: string }>> {
  const { text, params } = renderFragment(sqlFragment`${trustedSql(`SELECT id, trust_tier FROM facts WHERE source_id = $1 AND source_markdown_slug = $2
      AND row_num IS NOT NULL AND expired_at IS NULL AND `)}${trustedSql(trustRankSql('trust_tier'))}${trustedSql(' > ')}${trustedSql(WRITER_RANK_SQL)}`);
  if (params.length) throw new Error('listFactsAboveWriter: the statement must bind no fragment values');
  return raw.executeRaw<{ id: number; trust_tier: string }>(text, [sourceId, slug]);
}

const DETACH_FENCE_ROWS_SQL = 'UPDATE facts SET row_num = NULL WHERE id = ANY($1::bigint[])';

const MOVE_GUARDED_ROWS_SQL = `UPDATE facts f SET row_num = m.row_num, visibility = m.visibility FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num integer, visibility text)
    WHERE f.id = m.id`;

export interface FenceRowMove { id: number; row_num: number; visibility: string }

export async function detachFenceFactRows(raw: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<void> {
  await raw.executeRaw(DETACH_FENCE_ROWS_SQL, [`{${ids.join(',')}}`]);
}

export async function moveGuardedFenceRows(raw: Pick<BrainEngine, 'executeRaw'>, moves: readonly FenceRowMove[]): Promise<void> {
  await raw.executeRaw(MOVE_GUARDED_ROWS_SQL, [JSON.stringify(moves)]);
}
