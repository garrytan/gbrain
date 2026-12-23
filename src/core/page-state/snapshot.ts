import { fenceClaimHashes, overlayWithdrawalBody } from '../facts/withdrawal-overlay.ts';
import { ledgerMarksColumnSql } from '../facts/withdrawal-schema.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import type { ReadQuery } from '../search/read-enrichment.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { pageHasMarkedTakeSql } from '../eligibility/sql.ts';
import { rowToPage } from '../utils.ts';
import type { GlobalPurgeMarker, PageSnapshot, PageSnapshotOptions, PageWithdrawal } from './types.ts';
import { PageSnapshotAmbiguousError, REVISION_BACKFILL_PENDING } from './types.ts';

/** A PageWithdrawal as JSON from a ledger subquery's `visibility`, `fact_hash`, `marks` and `at`. A row that covers every spelling carries no marks, so its JSON is what it was before v361. */
export const ledgerRowSql = (extra = '') => `(jsonb_build_object('visibility',visibility,'fact_hash',fact_hash,'withdrawn_at',at${extra && `,${extra}`}) || CASE WHEN marks='*' THEN '{}'::jsonb ELSE jsonb_build_object('marks',marks) END)`;

/**
 * Subject-'*' fact purges that name a fence row of the given DB-normalized
 * text, as purge withdrawals. Snapshot reads carry only a marker for them
 * (GlobalPurgeMarker), because listing every '*' tombstone of a source made
 * each snapshot aggregate the whole ledger. The lookup runs on the caller's
 * `query`, so inside a transaction it reads that transaction's ledger; nothing
 * runs when the source has no '*' tombstone or the text has no fence row.
 * Purging only adds tombstones (unpurge removes a page's own, and changes the
 * marker), so a later read finds the same rows or more: a stale caller drops
 * at most fewer rows than a fresh one, and the import path re-checks the
 * ledger itself (facts/purge-overlay.ts) before anything is published.
 */
export async function resolveGlobalPurges(query: ReadQuery, sourceId: string, marker: GlobalPurgeMarker | undefined,
  normalizedTexts: readonly string[]): Promise<PageWithdrawal[]> {
  if (!marker || marker.count <= 0) return [];
  const hashes = fenceClaimHashes(normalizedTexts);
  if (!hashes.length) return [];
  const rows = await query<{ w: PageWithdrawal }>(`SELECT ${ledgerRowSql("'purged',true")} AS w
    FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_purges')} AS marks,min(purged_at) AS at FROM fact_purges WHERE source_id=$1 AND subject='*' AND fact_hash=ANY($2::text[]) ${marker.world_only ? "AND visibility='world'" : ''}
      GROUP BY 1,2,3) l ORDER BY visibility,fact_hash,marks`, [sourceId, hashes]);
  return rows.map(r => typeof r.w === 'string' ? JSON.parse(r.w) as PageWithdrawal : r.w);
}

/**
 * Subject-'*' fact withdrawals that name a fence row of the given DB-normalized
 * text. Mirrors `resolveGlobalPurges`: snapshots carry only a count/latest
 * marker for subject-'*' rows so a source with thousands of source-wide forgets
 * never serializes its entire ledger into every page snapshot.
 */
export async function resolveGlobalWithdrawals(query: ReadQuery, sourceId: string, marker: GlobalPurgeMarker | undefined,
  normalizedTexts: readonly string[]): Promise<PageWithdrawal[]> {
  if (!marker || marker.count <= 0) return [];
  const hashes = fenceClaimHashes(normalizedTexts);
  if (!hashes.length) return [];
  const rows = await query<{ w: PageWithdrawal }>(`SELECT ${ledgerRowSql()} AS w
    FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_withdrawals')} AS marks,min(withdrawn_at) AS at FROM fact_withdrawals WHERE source_id=$1 AND visibility IN (${marker.world_only ? "'world'" : "'private','world'"})
      AND subject='*' AND fact_hash=ANY($2::text[])
      GROUP BY 1,2,3) l ORDER BY visibility,fact_hash,marks`, [sourceId, hashes]);
  return rows.map(r => typeof r.w === 'string' ? JSON.parse(r.w) as PageWithdrawal : r.w);
}

function earlierTimestamp(a: string, b: string): string {
  const ta = Date.parse(a), tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta < tb ? a : b;
  return a <= b ? a : b;
}

/**
 * Merge a page's own withdrawals and purges with resolved subject-'*' rows,
 * keeping the earlier `withdrawn_at` when both page-scoped and '*'-scoped
 * withdrawals name the same `(visibility, fact_hash, marks)`, ordered by visibility,
 * fact_hash and marks with purge tombstones after withdrawals.
 */
export function mergeResolvedWithdrawals(own: PageWithdrawal[], globalWithdrawals: PageWithdrawal[], globalPurges: PageWithdrawal[]): PageWithdrawal[] {
  if (!globalWithdrawals.length) return globalPurges.length ? [...own, ...globalPurges] : own;
  const byKey = new Map<string, PageWithdrawal>();
  const ownPurged: PageWithdrawal[] = [];
  for (const w of own) {
    if (w.purged) { ownPurged.push(w); continue; }
    byKey.set(`${w.visibility}\u0000${w.fact_hash}\u0000${w.marks ?? '*'}`, w);
  }
  for (const gw of globalWithdrawals) {
    const key = `${gw.visibility}\u0000${gw.fact_hash}\u0000${gw.marks ?? '*'}`;
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...prev, withdrawn_at: earlierTimestamp(prev.withdrawn_at, gw.withdrawn_at) } : gw);
  }
  const merged = [...byKey.values()].sort((a, b) =>
    a.visibility < b.visibility ? -1 : a.visibility > b.visibility ? 1
      : a.fact_hash < b.fact_hash ? -1 : a.fact_hash > b.fact_hash ? 1
        : (a.marks ?? '*') < (b.marks ?? '*') ? -1 : (a.marks ?? '*') > (b.marks ?? '*') ? 1 : 0);
  return [...merged, ...ownPurged, ...globalPurges];
}

/** Parse a SQL count/latest JSONB marker into a GlobalPurgeMarker. */
export function parseGlobalMarker(raw: unknown, worldOnly: boolean): GlobalPurgeMarker {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { count?: unknown; latest?: unknown } | null;
  return { count: Number(parsed?.count ?? 0), latest: parsed?.latest == null ? null : String(parsed.latest), world_only: worldOnly };
}

/**
 * Normalize filesystem bytes with the exact ledger fingerprint rules before comparing them. `global` names the
 * snapshot's source and '*' purge/withdrawal markers, resolved against this text's fence rows (not the stored page's).
 */
export async function overlayCanonicalBodies(query: ReadQuery, body: string, timeline: string, withdrawals: PageWithdrawal[],
  global?: { sourceId: string; marker?: GlobalPurgeMarker; withdrawalMarker?: GlobalPurgeMarker }): Promise<{ compiled_truth: string; timeline: string }> {
  const pendingPurges = global?.marker && global.marker.count > 0 ? global.marker : undefined;
  const pendingWithdrawals = global?.withdrawalMarker && global.withdrawalMarker.count > 0 ? global.withdrawalMarker : undefined;
  if (!withdrawals.length && !pendingPurges && !pendingWithdrawals) return { compiled_truth: body, timeline };
  if (!body.includes('gbrain:facts:begin') && !timeline.includes('gbrain:facts:begin')) return { compiled_truth: body, timeline };
  const [normalized] = await query<{ body: string; timeline: string }>(`SELECT
    (SELECT string_agg(regexp_replace(lower(line),'[[:space:]]+',' ','g'),chr(10) ORDER BY ord)
      FROM unnest(string_to_array($1::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS body,
    (SELECT string_agg(regexp_replace(lower(line),'[[:space:]]+',' ','g'),chr(10) ORDER BY ord)
      FROM unnest(string_to_array($2::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS timeline`, [body, timeline]);
  const texts = [normalized.body ?? '', normalized.timeline ?? ''];
  const [resolvedWithdrawals, resolvedPurges] = await Promise.all([
    pendingWithdrawals ? resolveGlobalWithdrawals(query, global!.sourceId, pendingWithdrawals, texts) : Promise.resolve([]),
    pendingPurges ? resolveGlobalPurges(query, global!.sourceId, pendingPurges, texts) : Promise.resolve([]),
  ]);
  const all = mergeResolvedWithdrawals(withdrawals, resolvedWithdrawals, resolvedPurges);
  return { compiled_truth: overlayWithdrawalBody(body, normalized.body ?? '', all),
    timeline: overlayWithdrawalBody(timeline, normalized.timeline ?? '', all) };
}

/**
 * One MVCC statement binds content, tags, identity and withdrawals to one revision.
 * The normalized body and timeline fingerprints feed only the withdrawal overlay,
 * so the statement computes them only for a page with withdrawals (as the batch
 * reader in page-snapshot-batch.ts does): per-line regexp over the whole body
 * was most of the cost of every snapshot read. The withdrawals are read as
 * `visibility IN (...) AND subject IN ('*', slug)`, seeks on fact_withdrawals'
 * (source_id, visibility, subject, fact_hash) key; `subject='*' OR subject=slug`
 * scanned the table on every read (#9350).
 *
 * An alias-resolving read first runs the exact-slug statement: an exact match
 * outranks every alias match, so a hit is the row the alias statement would
 * pick. Only a miss runs the alias statement, a UNION ALL of the exact-slug
 * probe and an alias-join probe (#6281), both index lookups. An ambiguity check
 * counts alias matches too, so it always runs the alias statement.
 */
export async function readPageSnapshot(query: ReadQuery, slug: string, opts?: PageSnapshotOptions): Promise<PageSnapshot | null> {
  if (opts?.resolveAlias === true && opts.requireUnambiguous !== true) {
    const exact = await readSnapshotStatement(query, slug, { ...opts, resolveAlias: false });
    if (exact) return exact;
  }
  return readSnapshotStatement(query, slug, opts);
}

async function readSnapshotStatement(query: ReadQuery, slug: string, opts?: PageSnapshotOptions): Promise<PageSnapshot | null> {
  const params: unknown[] = [slug];
  const filters: string[] = [];
  if (opts?.sourceIds?.length) {
    params.push(opts.sourceIds);
    filters.push(`p.source_id=ANY($${params.length}::text[])`);
  } else if (opts?.sourceId) {
    params.push(opts.sourceId);
    filters.push(`p.source_id=$${params.length}`);
  }
  if (!opts?.includeDeleted) filters.push('p.deleted_at IS NULL');
  if (opts?.excludePrivate) filters.push(privatePagesFilterForCaller('p'));
  if (opts?.requireLiveSource) filters.push('EXISTS (SELECT 1 FROM sources s WHERE s.id=p.source_id AND NOT s.archived)');
  params.push(opts?.sourceIds?.[0] ?? 'default');
  const and = filters.map(filter => ` AND ${filter}`).join('');
  // Alias resolution is part of the statement text, not a parameter, so a cached plan for an exact-slug read keeps
  // using the slug index. #6281: the alias read is a UNION ALL of two indexable branches (the exact slug, and pages an
  // alias row names), never `slug=$1 OR EXISTS(alias)`, which scans every page; `p.slug<>$1` keeps the branches disjoint
  // so the ambiguity count still counts pages.
  const candidates = opts?.resolveAlias === true ? `(SELECT p.* FROM pages p WHERE p.slug=$1${and}
    UNION ALL
    SELECT p.* FROM slug_aliases a JOIN pages p ON p.source_id=a.source_id AND p.slug=a.canonical_slug
    WHERE a.alias_slug=$1 AND p.slug<>$1
      AND EXISTS (SELECT 1 FROM sources alias_source WHERE alias_source.id=a.source_id ${opts?.includeDeleted ? '' : 'AND NOT alias_source.archived'})
      ${opts?.preserveExactIdentity ? 'AND NOT EXISTS (SELECT 1 FROM pages exact_page WHERE exact_page.source_id=a.source_id AND exact_page.slug=$1)' : ''}${and}) p`
    : `pages p WHERE p.slug=$1${and}`;
  const rows = await query<Record<string, unknown>>(`WITH chosen AS (
    SELECT p.*${opts?.requireUnambiguous ? ', count(*) OVER () AS snapshot_matches' : ''} FROM ${candidates}
    ORDER BY (p.slug=$1) DESC, (p.source_id=$${params.length}) DESC, p.source_id ASC LIMIT 1
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, wd.snapshot_global_withdrawals, wd.snapshot_global_purges,
    CASE WHEN strpos(COALESCE(p.compiled_truth, ''), 'gbrain:facts:begin') > 0
      AND (wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_withdrawals->>'count')::int > 0 OR (wd.snapshot_global_purges->>'count')::int > 0)
      THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
        FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN strpos(COALESCE(p.timeline, ''), 'gbrain:facts:begin') > 0
      AND (wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_withdrawals->>'count')::int > 0 OR (wd.snapshot_global_purges->>'count')::int > 0)
      THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
        FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT jsonb_agg(${ledgerRowSql()}
      ORDER BY visibility,fact_hash,marks) FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_withdrawals')} AS marks,min(withdrawn_at) AS at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN (${opts?.excludePrivate ? "'world'" : "'private','world'"}) AND subject=p.slug
        GROUP BY 1,2,3) l), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(${ledgerRowSql("'purged',true")}
        ORDER BY visibility,fact_hash,marks) FROM (SELECT visibility,fact_hash,${ledgerMarksColumnSql('fact_purges')} AS marks,min(purged_at) AS at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          ${opts?.excludePrivate ? "AND visibility='world'" : ''} GROUP BY 1,2,3) l), '[]'::jsonb) AS snapshot_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(gw.withdrawn_at)) FROM fact_withdrawals gw WHERE gw.source_id=p.source_id
        AND gw.visibility IN (${opts?.excludePrivate ? "'world'" : "'private','world'"}) AND gw.subject='*') AS snapshot_global_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g WHERE g.source_id=p.source_id AND g.subject='*'
        ${opts?.excludePrivate ? "AND g.visibility='world'" : ''}) AS snapshot_global_purges) wd`, params);
  if (!rows.length) return null;
  const row = rows[0];
  if (opts?.requireUnambiguous && Number(row.snapshot_matches) > 1) throw new PageSnapshotAmbiguousError();
  const maskSalience = (Number(row.emotional_weight ?? 0) !== 0 || row.salience_touched_at != null)
    && (await query<{ has: boolean }>(`SELECT (${pageHasMarkedTakeSql('p')}) AS has FROM pages p WHERE p.id = $1`, [row.id]))[0]?.has === true;
  const page = rowToPage(maskSalience ? { ...row, emotional_weight: 0, salience_touched_at: null } : row);
  const worldOnly = opts?.excludePrivate === true;
  const globalWithdrawals = parseGlobalMarker(row.snapshot_global_withdrawals, worldOnly);
  const globalPurges = parseGlobalMarker(row.snapshot_global_purges, worldOnly);
  const normalizedTexts = [String(row.fingerprint_body ?? ''), String(row.fingerprint_timeline ?? '')];
  const [resolvedGlobalWithdrawals, resolvedGlobalPurges] = await Promise.all([
    resolveGlobalWithdrawals(query, page.source_id, globalWithdrawals, normalizedTexts),
    resolveGlobalPurges(query, page.source_id, globalPurges, normalizedTexts),
  ]);
  const withdrawals = mergeResolvedWithdrawals(row.snapshot_withdrawals as PageWithdrawal[], resolvedGlobalWithdrawals, resolvedGlobalPurges);
  if (!isSegmentedPage(page)) {
    page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), withdrawals);
    page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), withdrawals);
  }
  return { page, tags: row.snapshot_tags as string[], revision: row.knowledge_revision == null ? REVISION_BACKFILL_PENDING : String(row.knowledge_revision),
    sourceIncarnation: String(row.source_incarnation), withdrawals, ...(globalPurges.count > 0 ? { globalPurges } : {}),
    ...(globalWithdrawals.count > 0 ? { globalWithdrawals } : {}),
    ...(isSegmentedPage(page) ? { bodyGeneration: Number(row.body_generation) } : {}) };
}
