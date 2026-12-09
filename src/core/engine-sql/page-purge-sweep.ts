import {dropPurgedCandidates,holdOwnedByDeletedPageSql,noteKeptHoldsCte} from '../write-gate-binding.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
import type { BrainEngine } from '../engine.ts';
import type { IntentRedactionTarget } from '../persistence/intent-redaction.ts';
import { stagingNeedsTextSql } from '../page-body/schema.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export async function deletePurgedPageTrustProposals(engine: Raw, sourceId: string, pageId: number, factIds: number[], takeIds: number[]): Promise<number> {
  return (await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id=$1 AND ((target_table='pages' AND target_id=$2) OR (related_table='pages' AND related_id=$2)
      OR (target_table='facts' AND target_id=ANY($3::bigint[])) OR (related_table='facts' AND related_id=ANY($3::bigint[]))
      OR (target_table='takes' AND target_id=ANY($4::bigint[])) OR (related_table='takes' AND related_id=ANY($4::bigint[]))) RETURNING 1`, [sourceId, pageId, factIds, takeIds])).length;
}

const byText=(a:string,b:string)=>a<b?-1:a>b?1:0;
export const byId = (a: string, b: string): number => a.length - b.length || byText(a, b);

export async function deletePurgedPageHolds(engine: Raw, sourceId: string, slug: string, pageId: number | null = null): Promise<string[]> {
  // The holds kept for another page are noted in the same statement (write-gate-binding.ts noteKeptHoldsCte), once the notes
  // table exists (a brain whose v337 migration has not run yet still purges).
  const [notes] = await engine.executeRaw<{ ok: boolean }>("SELECT pg_catalog.to_regclass('write_gate_hold_rechecks') IS NOT NULL AS ok");
  // The purged page's source, id and slug ride in one CTE, so the statement holds no hand-numbered placeholder.
  const noted = notes?.ok ? noteKeptHoldsSql(`, ${noteKeptHoldsCte('(SELECT src FROM d)', 'd.pid', 'd.slug', q => `${q}.id = (SELECT pid FROM d)`, 'FROM d')}`) : '';
  const { text, params } = renderFragment(sqlFragment`WITH d(src, pid, slug) AS (SELECT ${sourceId}::text, ${pageId}::bigint, ${slug}::text)${trustedSql(noted)}
    DELETE FROM write_gate_holds h USING d WHERE h.source_id = d.src AND ${trustedSql(holdOwnedByDeletedPageSql('h', 'd.pid', 'd.slug'))} RETURNING h.id::text AS id`);
  const rows = await engine.executeRaw<{ id: string }>(text, params);
  // A hold marked with candidate pages stays while a candidate survives; the purged page leaves its list (write-gate-binding.ts).
  rows.push(...(await dropPurgedCandidates(engine, sourceId, pageId === null ? [] : [{ id: pageId }])).map(id => ({ id })));
  return rows.map(h => h.id).sort(byId);
}
function noteKeptHoldsSql(text: string): string { return text; }

const P = { p1: '$1', p2: '$2', p3: '$3', p4: '$4' } as const;

export type PageTimelineReceiptRow = IntentRedactionTarget & { sequence: string; summary: string | null; source: string | null; bullet: string | null; diff: string | null };

export interface ClaimTextSweep { last: string | null; deleted: string[] }

export async function deletePurgedPageGateReceipts(engine: Raw, pageId: number, factIds: number[], takeIds: number[], holdIds: string[]): Promise<number> {
  return (await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE (target_table='pages' AND target_id=$1) OR (target_table='facts' AND target_id=ANY($2::text[]))
      OR (target_table='takes' AND target_id=ANY($3::text[])) OR (target_table='write_gate_holds' AND target_id=ANY($4::text[])) RETURNING 1`,
  [String(pageId), factIds.map(String), takeIds.map(String), holdIds])).length;
}

export async function deletePurgedPageFiles(engine: Raw, sourceId: string, slug: string, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ storage_path: string }>(`DELETE FROM files WHERE (page_id=$1 OR (page_id IS NULL AND page_slug=$2 AND (source_id=$3 OR source_id IS NULL)))
    RETURNING storage_path`, [pageId, slug, sourceId]);
  return rows.map(f => f.storage_path).sort(byText);
}

export async function listPageTimelineReceipts(engine: Raw, sourceId: string, slugs: readonly string[], limit: number, after: string, withDiffs: boolean): Promise<PageTimelineReceiptRow[]> {
  return engine.executeRaw<PageTimelineReceiptRow>(`SELECT id::text AS id, principal_kind, principal_id, sequence::text AS sequence, outcome->'entry'->>'summary' AS summary,
    outcome->'entry'->>'source' AS source, outcome->>'bullet' AS bullet, outcome->>'diff' AS diff FROM persistence_requests
    WHERE source_id=$1 AND slug=ANY($2::text[]) AND ((operation='add_timeline_entry' AND outcome ? 'entry') OR ($5::boolean AND operation='edit_page' AND outcome ? 'diff'))
    AND sequence > $4::bigint ORDER BY persistence_requests.sequence LIMIT $3`, [sourceId, [...slugs], limit, after, withDiffs]);
}

export async function listPageSegmentShas(engine: Raw, sourceId: string, slug: string, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ sha: string }>(`SELECT encode(sha256,'hex') AS sha FROM page_body_manifest WHERE page_id=$1
    UNION SELECT encode(r.sha256,'hex') FROM page_body_stagings s JOIN page_body_staging_texts r ON r.staging_id=s.id
      WHERE s.source_id=$2 AND (s.slug=$3 OR s.page_id=$1) AND r.source_id=$2`, [pageId, sourceId, slug]);
  return rows.map(r => r.sha).sort(byText);
}

export async function countPageManifestRows(engine: Raw, pageId: number): Promise<number> {
  return Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_body_manifest WHERE page_id=$1', [pageId]))[0]?.n ?? 0);
}

export async function deletePageStagings(engine: Raw, sourceId: string, slug: string, pageId: number): Promise<number> {
  return (await engine.executeRaw('DELETE FROM page_body_stagings WHERE source_id=$1 AND (slug=$2 OR page_id=$3) RETURNING 1', [sourceId, slug, pageId])).length;
}

export async function sweepPageTextsForClaims(engine: Raw, sourceId: string, cursor: string, forms: readonly string[], chunkBytes: number): Promise<ClaimTextSweep> {
  const { text } = renderFragment(sqlFragment`WITH chunk AS MATERIALIZED (
          SELECT u.sha256 FROM (SELECT t.sha256, sum(t.byte_len) OVER (ORDER BY t.sha256) - t.byte_len AS before
            FROM (SELECT t.sha256, t.byte_len FROM page_segment_texts t WHERE t.source_id=${trustedSql(P.p1)} AND t.sha256 > decode(${trustedSql(P.p2)},'hex')
              AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) ORDER BY t.sha256 LIMIT 4096) t) u
          WHERE u.before < ${trustedSql(P.p4)}),
        lowered AS MATERIALIZED (SELECT t.sha256, lower(convert_from(t.body,'UTF8')) AS body FROM page_segment_texts t
          WHERE t.source_id=${trustedSql(P.p1)} AND t.sha256 IN (SELECT sha256 FROM chunk)),
        gone AS (DELETE FROM page_segment_texts d WHERE d.source_id=${trustedSql(P.p1)}
            AND d.sha256 IN (SELECT l.sha256 FROM lowered l WHERE EXISTS (SELECT 1 FROM unnest(${trustedSql(P.p3)}::text[]) AS n WHERE strpos(l.body,n)>0))
            AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=d.source_id AND m.sha256=d.sha256) AND NOT ${trustedSql(stagingNeedsTextSql('d'))}
          RETURNING d.sha256)
        SELECT (SELECT encode(sha256,'hex') FROM chunk ORDER BY sha256 DESC LIMIT 1) AS last, ARRAY(SELECT encode(sha256,'hex') FROM gone) AS deleted`);
  const [swept] = await engine.executeRaw<{ last: string | null; deleted: string[] }>(text, [sourceId, cursor, [...forms], chunkBytes]);
  return { last: swept?.last ?? null, deleted: [...swept?.deleted ?? []].sort(byText) };
}
