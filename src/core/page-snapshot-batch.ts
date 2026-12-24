/**
 * Batched exact-key page snapshots for bulk walks (`gbrain extract --source db`).
 *
 * One statement returns, for a run of `(slug, sourceId)` refs, the same
 * `PageSnapshot` that `engine.readPageSnapshot(slug, { sourceId })` returns
 * for each (with `includeDeleted`, the one `{ sourceId, includeDeleted: true }`
 * returns: a soft-deleted row too, as the managed import reads it): tags, withdrawals and page-subject purges, the
 * source's '*' purge marker, source incarnation and the withdrawal overlay.
 * The projection mirrors `page-state/snapshot.ts` (pinned by
 * test/page-snapshot-batch.test.ts); the line fingerprints the overlay needs
 * are only computed for a page that has withdrawals, purges or a '*' purge
 * marker, because `overlayWithdrawalBody` ignores them otherwise.
 *
 * #9350: a source's '*' withdrawals (source-wide forgets, often thousands) are
 * read once per batch and carried on the first row of each source; each page
 * row carries only its own page-subject withdrawals, already merged with a
 * '*' row for the same claim at the earlier time. Read per page, the '*' ledger
 * cost a scan of fact_withdrawals and its whole JSON on every page, enough to
 * push a 39k-file source's sync past its 600 s deadline.
 *
 * Page bodies are unbounded, so a call covers the longest prefix of `refs`
 * whose bodies fit `maxBytes` (always at least one ref); `covered` says how
 * many refs the result answers. A ref the statement does not return is read
 * again through `readPageSnapshot`, so a caller never gets less than the
 * per-page read would give it; with `absentIsNull` (GBRA-75 wave 10, the managed
 * import, where most refs name new pages) the statement's own answer stands.
 * Engines run every statement on `query`, so
 * Postgres can bind the batch's sources for RLS (`engine.readPageSnapshotsBatch`).
 */
import { fenceClaimHashes, overlayWithdrawalBody } from './facts/withdrawal-overlay.ts';
import { ledgerMarksColumnSql } from './facts/withdrawal-schema.ts';
import { ledgerRowSql, mergeResolvedWithdrawals, parseGlobalMarker, readPageSnapshot } from './page-state/snapshot.ts';
import type { GlobalPurgeMarker, PageSnapshot, PageWithdrawal } from './page-state/types.ts';
import { REVISION_BACKFILL_PENDING } from './page-state/types.ts';
import type { ReadQuery } from './search/read-enrichment.ts';
import { isSegmentedPage } from './page-body/page-shape.ts';
import { pageHasMarkedTakeSql } from './eligibility/sql.ts';
import { rowToPage } from './utils.ts';

export const PAGE_SNAPSHOT_BATCH_MAX_BYTES = 32 * 1024 * 1024;

export const pageSnapshotKey = (sourceId: string, slug: string) => `${sourceId}\u0000${slug}`;

export interface PageSnapshotBatch {
  /** Keyed by `pageSnapshotKey(sourceId, slug)`; refs with no live page are absent. */
  snapshots: Map<string, PageSnapshot>;
  /** How many leading refs this batch answers. */
  covered: number;
}

async function resolveBatchGlobalRows(
  query: ReadQuery,
  table: 'fact_withdrawals' | 'fact_purges',
  hashesBySource: Map<string, Set<string>>,
): Promise<Map<string, PageWithdrawal[]>> {
  const out = new Map<string, PageWithdrawal[]>();
  for (const [sourceId, hashes] of hashesBySource) {
    if (!hashes.size) continue;
    const sql = table === 'fact_withdrawals'
      ? `SELECT ${ledgerRowSql()} AS w
          FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_withdrawals')} AS marks,min(withdrawn_at) AS at FROM fact_withdrawals WHERE source_id=$1 AND visibility IN ('private','world') AND subject='*' AND fact_hash=ANY($2::text[])
          GROUP BY 1,2,3) l ORDER BY visibility,fact_hash,marks`
      : `SELECT ${ledgerRowSql("'purged',true")} AS w
          FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_purges')} AS marks,min(purged_at) AS at FROM fact_purges WHERE source_id=$1 AND subject='*' AND fact_hash=ANY($2::text[])
          GROUP BY 1,2,3) l ORDER BY visibility,fact_hash,marks`;
    const rows = await query<{ w: PageWithdrawal }>(sql, [sourceId, [...hashes]]);
    out.set(sourceId, rows.map(r => typeof r.w === 'string' ? JSON.parse(r.w) as PageWithdrawal : r.w));
  }
  return out;
}

export async function readPageSnapshotsBatch(
  query: ReadQuery,
  refs: ReadonlyArray<{ slug: string; sourceId: string }>,
  opts: { maxBytes?: number; includeDeleted?: boolean; absentIsNull?: boolean } = {},
): Promise<PageSnapshotBatch> {
  const snapshots = new Map<string, PageSnapshot>();
  if (!refs.length) return { snapshots, covered: 0 };
  const rows = await query<Record<string, unknown>>(`WITH wanted AS (
    SELECT v.slug AS batch_slug, v.source_id AS batch_source_id, v.n AS batch_n, p.id AS batch_page_id,
      COALESCE(sum(octet_length(p.compiled_truth) + COALESCE(octet_length(p.timeline), 0))
        OVER (ORDER BY v.n ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS batch_prior_bytes
    FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS v(slug, source_id, n)
    LEFT JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND ($4::boolean OR p.deleted_at IS NULL)
  ), chosen AS (
    SELECT w.batch_n, w.batch_slug, w.batch_source_id, p.* FROM wanted w LEFT JOIN pages p ON p.id = w.batch_page_id
    WHERE w.batch_n = 1 OR w.batch_prior_bytes < $3
  ), source_markers AS MATERIALIZED (
    SELECT s.source_id,
      (SELECT jsonb_build_object('count',count(*),'latest',max(gw.withdrawn_at)) FROM fact_withdrawals gw
        WHERE gw.source_id=s.source_id AND gw.visibility IN ('private','world') AND gw.subject='*') AS snapshot_global_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(gp.purged_at)) FROM fact_purges gp
        WHERE gp.source_id=s.source_id AND gp.subject='*') AS snapshot_global_purges
    FROM (SELECT DISTINCT source_id FROM chosen WHERE id IS NOT NULL) s
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, sm.snapshot_global_withdrawals, sm.snapshot_global_purges,
    CASE WHEN strpos(COALESCE(p.compiled_truth, ''), 'gbrain:facts:begin') > 0
      AND (wd.snapshot_withdrawals <> '[]'::jsonb OR (sm.snapshot_global_withdrawals->>'count')::int > 0 OR (sm.snapshot_global_purges->>'count')::int > 0)
      THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
        FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN strpos(COALESCE(p.timeline, ''), 'gbrain:facts:begin') > 0
      AND (wd.snapshot_withdrawals <> '[]'::jsonb OR (sm.snapshot_global_withdrawals->>'count')::int > 0 OR (sm.snapshot_global_purges->>'count')::int > 0)
      THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
        FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    LEFT JOIN source_markers sm ON sm.source_id = p.source_id
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT jsonb_agg(${ledgerRowSql()}
      ORDER BY visibility,fact_hash,marks) FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_withdrawals')} AS marks,min(withdrawn_at) AS at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN ('private','world') AND subject=p.slug
        GROUP BY 1,2,3) l), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(${ledgerRowSql("'purged',true")}
        ORDER BY visibility,fact_hash,marks) FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_purges')} AS marks,min(purged_at) AS at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          GROUP BY 1,2,3) l), '[]'::jsonb) AS snapshot_withdrawals) wd
    ORDER BY p.batch_n`,
  [refs.map(r => r.slug), refs.map(r => r.sourceId), opts.maxBytes ?? PAGE_SNAPSHOT_BATCH_MAX_BYTES, opts.includeDeleted === true]);
  const weighedIds = rows
    .filter(r => r.id != null && (Number(r.emotional_weight ?? 0) !== 0 || r.salience_touched_at != null))
    .map(r => Number(r.id));
  let maskedIds: Set<number> | null = null;
  if (weighedIds.length > 0) {
    const marked = await query<{ page_id: number }>(
      `SELECT p.id AS page_id FROM pages p WHERE p.id = ANY($1::int[]) AND ${pageHasMarkedTakeSql('p')}`,
      [weighedIds],
    );
    if (marked.length > 0) maskedIds = new Set(marked.map(r => Number(r.page_id)));
  }
  const rowHashes = new Map<number, Set<string>>();
  const withdrawalHashesBySource = new Map<string, Set<string>>();
  const purgeHashesBySource = new Map<string, Set<string>>();
  const markersByRow = new Map<number, { globalWithdrawals: GlobalPurgeMarker; globalPurges: GlobalPurgeMarker }>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.id == null) continue;
    const globalWithdrawals = parseGlobalMarker(row.snapshot_global_withdrawals, false);
    const globalPurges = parseGlobalMarker(row.snapshot_global_purges, false);
    markersByRow.set(i, { globalWithdrawals, globalPurges });
    if (globalWithdrawals.count <= 0 && globalPurges.count <= 0) continue;
    const hashes = fenceClaimHashes([String(row.fingerprint_body ?? ''), String(row.fingerprint_timeline ?? '')]);
    if (!hashes.length) continue;
    rowHashes.set(i, new Set(hashes));
    const src = String(row.source_id);
    if (globalWithdrawals.count > 0) {
      let bucket = withdrawalHashesBySource.get(src);
      if (!bucket) { bucket = new Set(); withdrawalHashesBySource.set(src, bucket); }
      for (const h of hashes) bucket.add(h);
    }
    if (globalPurges.count > 0) {
      let bucket = purgeHashesBySource.get(src);
      if (!bucket) { bucket = new Set(); purgeHashesBySource.set(src, bucket); }
      for (const h of hashes) bucket.add(h);
    }
  }
  const [resolvedWithdrawalsBySource, resolvedPurgesBySource] = await Promise.all([
    resolveBatchGlobalRows(query, 'fact_withdrawals', withdrawalHashesBySource),
    resolveBatchGlobalRows(query, 'fact_purges', purgeHashesBySource),
  ]);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const key = pageSnapshotKey(String(row.batch_source_id), String(row.batch_slug));
    if (row.id == null) {
      if (opts.absentIsNull) continue;
      const snapshot = await readPageSnapshot(query, String(row.batch_slug), { sourceId: String(row.batch_source_id), ...(opts.includeDeleted ? { includeDeleted: true } : {}) });
      if (snapshot) snapshots.set(key, snapshot);
      continue;
    }
    const page = rowToPage(maskedIds?.has(Number(row.id)) ? { ...row, emotional_weight: 0, salience_touched_at: null } : row);
    const { globalWithdrawals, globalPurges } = markersByRow.get(i)!;
    const hashes = rowHashes.get(i);
    const pageGlobalW = hashes ? (resolvedWithdrawalsBySource.get(page.source_id) ?? []).filter(w => hashes.has(w.fact_hash)) : [];
    const pageGlobalP = hashes ? (resolvedPurgesBySource.get(page.source_id) ?? []).filter(w => hashes.has(w.fact_hash)) : [];
    const withdrawals = mergeResolvedWithdrawals(row.snapshot_withdrawals as PageWithdrawal[], pageGlobalW, pageGlobalP);
    if (!isSegmentedPage(page)) {
      page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), withdrawals);
      page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), withdrawals);
    }
    snapshots.set(key, { page, tags: row.snapshot_tags as string[], revision: row.knowledge_revision == null ? REVISION_BACKFILL_PENDING : String(row.knowledge_revision),
      sourceIncarnation: String(row.source_incarnation), withdrawals, ...(globalPurges.count > 0 ? { globalPurges } : {}),
      ...(globalWithdrawals.count > 0 ? { globalWithdrawals } : {}),
      ...(isSegmentedPage(page) ? { bodyGeneration: Number(row.body_generation) } : {}) });
  }
  return { snapshots, covered: rows.length };
}
