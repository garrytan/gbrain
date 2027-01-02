import type {BrainEngine} from '../engine.ts';
import {renderFragment} from './fragment.ts';
import {projectionEligibleSql} from '../eligibility/sql.ts';
import {withEngineScope} from '../engine-scope.ts';
import {recordSchemaVersionIfKnown,schemaVersionSeen} from '../migrate-pending.ts';
import {openedFactRowSql} from '../persistence/context.ts';
import {factOriginAllowedOnSlugSql} from '../access/member-facts.ts';
import {withoutCallerAccess} from '../search/private-visibility.ts';
import {trustRankSql,type TrustTier} from '../trust/tier.ts';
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

/** `said_by`: the most the row's own note lets it be trusted (facts/claim-origin.ts). A writer that only reads the page doesn't raise it. */
export interface FenceRestatement { row_num: number; fact: string; entity: string | null; said_by?: TrustTier | null }

export interface TrustedPrivateCopy { row_num: number; id: number; visibility: string; trust_tier: string }

export async function listOccupiedFenceRowNums(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<number[]> {
  return (await raw.executeRaw<{ row_num: number }>(OCCUPIED_ROWS_SQL, [sourceId, slug])).map(r => Number(r.row_num));
}

export async function listTrustedPrivateCopies(raw: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, restated: readonly FenceRestatement[]): Promise<TrustedPrivateCopy[]> {
  if (!restated.length) return [];
  const payload = JSON.stringify(restated.map(r => ({ row_num: r.row_num, fact: r.fact, entity: r.entity ?? null, said_by: r.said_by ?? null })));
  const candFrag = renderFragment(sqlFragment`SELECT r.row_num, f.id, f.visibility, f.trust_tier, f.fact, f.entity_slug,
        (f.source_markdown_slug = ${slug}::text) AS same_page
      FROM jsonb_to_recordset(${payload}::text::jsonb) AS r(row_num integer, fact text, entity text, said_by text)
      JOIN facts f ON f.source_id = ${sourceId} AND f.expired_at IS NULL AND (f.source_markdown_slug = ${slug}::text OR f.entity_slug = r.entity)
        AND f.fact = r.fact AND f.visibility <> 'world' AND ${trustedSql(trustRankSql('f.trust_tier'))} > LEAST(${trustedSql(WRITER_RANK_SQL)}, CASE WHEN r.said_by IS NOT NULL THEN ${trustedSql(trustRankSql('r.said_by'))} END)
      WHERE f.source_markdown_slug = ${slug}::text
         OR (f.entity_slug = r.entity AND f.source_markdown_slug IS DISTINCT FROM ${slug}::text AND (f.valid_until IS NULL OR f.valid_until > now()))
      ORDER BY r.row_num, COALESCE(f.source_markdown_slug = ${slug}::text, false) DESC, f.id`);
  const candidates = await raw.executeRaw<{ row_num: number; id: number; visibility: string; trust_tier: string; fact: string; entity_slug: string | null; same_page: boolean }>(candFrag.text, candFrag.params);
  if (!candidates.length) return [];
  if ('kind' in raw && schemaVersionSeen(raw as BrainEngine) === undefined) await recordSchemaVersionIfKnown(raw as BrainEngine);
  const candPayload = JSON.stringify(candidates.map(c => ({ row_num: Number(c.row_num), id: Number(c.id), visibility: c.visibility, trust_tier: c.trust_tier, fact: c.fact, entity_slug: c.entity_slug ?? null, same_page: Boolean(c.same_page) })));
  const build = () => withoutCallerAccess(() => renderFragment(sqlFragment`SELECT DISTINCT ON (c.row_num) c.row_num, c.id, c.visibility, c.trust_tier
      FROM jsonb_to_recordset(${candPayload}::text::jsonb) AS c(row_num integer, id bigint, visibility text, trust_tier text, fact text, entity_slug text, same_page boolean)
      CROSS JOIN (SELECT ${slug}::text AS target_slug) tgt
      WHERE NOT EXISTS (
        SELECT 1 FROM facts w
        WHERE w.source_id = ${sourceId} AND w.expired_at IS NULL AND w.visibility = 'world' AND w.fact = c.fact
          AND ((c.same_page AND w.source_markdown_slug = tgt.target_slug)
            OR (NOT c.same_page AND w.entity_slug = c.entity_slug AND (w.valid_until IS NULL OR w.valid_until > now())))
          AND ${trustedSql(projectionEligibleSql('facts', 'w', undefined))}
          AND ${trustedSql(factOriginAllowedOnSlugSql('w', 'tgt.target_slug', true, { requireTargetNonPrivate: true, requireEntityWithinTarget: true }))}
      )
      ORDER BY c.row_num, c.same_page DESC, c.id`));
  const { text, params } = 'kind' in raw ? withEngineScope(raw as BrainEngine, build) : build();
  return raw.executeRaw<TrustedPrivateCopy>(text, params);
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

export type HeldTable = 'takes' | 'timeline_entries';

const OPEN_CONTEST_TAKES_SQL = `EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'forget'
  AND tp.target_table = 'takes' AND tp.target_id = x.id)`;

const OPEN_CONTEST_TIMELINE_SQL = `EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'forget'
  AND tp.target_table = 'timeline_entries' AND tp.target_id = x.id)`;

export interface HeldRowsQuery { table: HeldTable; pageId: number; ids: readonly number[]; writer?: string; pending?: boolean }

export async function listHeldRows(exec: LegacyUnscopedRead, q: HeldRowsQuery): Promise<Array<{ id: number; trust_tier: string }>> {
  if (q.table !== 'takes' && q.table !== 'timeline_entries') throw new Error(`listHeldRows: unknown table ${String(q.table)}`);
  if (!q.ids.length) return [];
  const table = trustedSql(q.table === 'takes' ? 'takes' : 'timeline_entries');
  const named = q.writer !== undefined;
  const writerFrom = named ? sqlFragment` CROSS JOIN (SELECT ${q.writer}::text AS writer) w` : sqlFragment``;
  const rank = trustedSql(trustRankSql('x.trust_tier'));
  const writer = named ? trustedSql(trustRankSql('w.writer')) : trustedSql(WRITER_RANK_SQL);
  const contest = !q.pending ? sqlFragment``
    : q.table === 'takes' ? sqlFragment` OR ${trustedSql(OPEN_CONTEST_TAKES_SQL)}` : sqlFragment` OR ${trustedSql(OPEN_CONTEST_TIMELINE_SQL)}`;
  const rows = (await exec.run<{ id: number | string; trust_tier: string }>(sqlFragment`SELECT x.id, x.trust_tier FROM ${table} x${writerFrom}
      WHERE x.page_id = ${q.pageId} AND x.id = ANY(${[...q.ids]}::bigint[]) AND (${rank} > ${writer}${contest}) ORDER BY x.id FOR UPDATE OF x`)).rows;
  return rows.map(r => ({ id: Number(r.id), trust_tier: r.trust_tier }));
}

export interface GuardedTakeRowsQuery {
  incoming: ReadonlyArray<{ page_id: number; row_num: number; claim: string; kind: string; holder: string; active: boolean }>;
  gone: ReadonlyArray<{ page_id: number; row_num: number }>;
  pending?: boolean;
}

export interface GuardedTakeRow { id: number; page_id: number; row_num: number; trust_tier: string; change: 'removed' | 'replaced' | 'deactivated' }

export async function listGuardedTakeRows(exec: LegacyUnscopedRead, q: GuardedTakeRowsQuery): Promise<GuardedTakeRow[]> {
  if (!q.incoming.length && !q.gone.length) return [];
  const rank = trustedSql(trustRankSql('x.trust_tier'));
  const writer = trustedSql(WRITER_RANK_SQL);
  const contest = q.pending ? sqlFragment` OR ${trustedSql(OPEN_CONTEST_TAKES_SQL)}` : sqlFragment``;
  const pageIds = [...new Set([...q.incoming, ...q.gone].map(r => r.page_id))];
  const rows = (await exec.run<{ id: number | string; page_id: number | string; row_num: number | string; trust_tier: string; change: GuardedTakeRow['change'] }>(sqlFragment`SELECT x.id, x.page_id, x.row_num, x.trust_tier,
      CASE WHEN n.row_num IS NULL THEN 'removed' WHEN (x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) THEN 'replaced'
        ELSE 'deactivated' END AS change
    FROM takes x
    LEFT JOIN jsonb_to_recordset(${JSON.stringify(q.incoming)}::text::jsonb) AS n(page_id integer, row_num integer, claim text, kind text, holder text, active boolean)
      ON n.page_id = x.page_id AND n.row_num = x.row_num
    LEFT JOIN jsonb_to_recordset(${JSON.stringify(q.gone)}::text::jsonb) AS g(page_id integer, row_num integer) ON g.page_id = x.page_id AND g.row_num = x.row_num
    WHERE x.page_id = ANY(${pageIds}::integer[]) AND (${rank} > ${writer}${contest})
      AND (g.row_num IS NOT NULL OR (n.row_num IS NOT NULL
        AND ((x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) OR (x.active AND NOT n.active))))
    ORDER BY x.page_id, x.row_num FOR UPDATE OF x`)).rows;
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), row_num: Number(r.row_num), trust_tier: r.trust_tier, change: r.change }));
}
