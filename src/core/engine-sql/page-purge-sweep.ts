import {dropPurgedCandidates,holdOwnedByDeletedPageSql,noteKeptHoldsCte} from '../write-gate-binding.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
import type { BrainEngine } from '../engine.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export async function deletePurgedPageTrustProposals(engine: Raw, sourceId: string, pageId: number, factIds: number[], takeIds: number[]): Promise<number> {
  return (await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id=$1 AND ((target_table='pages' AND target_id=$2) OR (related_table='pages' AND related_id=$2)
      OR (target_table='facts' AND target_id=ANY($3::bigint[])) OR (related_table='facts' AND related_id=ANY($3::bigint[]))
      OR (target_table='takes' AND target_id=ANY($4::bigint[])) OR (related_table='takes' AND related_id=ANY($4::bigint[]))) RETURNING 1`, [sourceId, pageId, factIds, takeIds])).length;
}

const byText=(a:string,b:string)=>a<b?-1:a>b?1:0;
const byId = (a: string, b: string): number => a.length - b.length || byText(a, b);

export async function deletePurgedPageHolds(engine: Raw, sourceId: string, slug: string, pageId: number | null = null): Promise<string[]> {
  // The holds kept for another page are noted in the same statement (write-gate-binding.ts noteKeptHoldsCte), once the notes
  // table exists (a brain whose v337 migration has not run yet still purges).
  const [notes] = await engine.executeRaw<{ ok: boolean }>("SELECT pg_catalog.to_regclass('write_gate_hold_rechecks') IS NOT NULL AS ok");
  // The purged page's source, id and slug ride in one CTE, so the statement holds no hand-numbered placeholder.
  const noted = notes?.ok ? `, ${noteKeptHoldsCte('(SELECT src FROM d)', 'd.pid', 'd.slug', q => `${q}.id = (SELECT pid FROM d)`, 'FROM d')}` : '';
  const { text, params } = renderFragment(sqlFragment`WITH d(src, pid, slug) AS (SELECT ${sourceId}::text, ${pageId}::bigint, ${slug}::text)${trustedSql(noted)}
    DELETE FROM write_gate_holds h USING d WHERE h.source_id = d.src AND ${trustedSql(holdOwnedByDeletedPageSql('h', 'd.pid', 'd.slug'))} RETURNING h.id::text AS id`);
  const rows = await engine.executeRaw<{ id: string }>(text, params);
  // A hold marked with candidate pages stays while a candidate survives; the purged page leaves its list (write-gate-binding.ts).
  rows.push(...(await dropPurgedCandidates(engine, sourceId, pageId === null ? [] : [{ id: pageId }])).map(id => ({ id })));
  return rows.map(h => h.id).sort(byId);
}
